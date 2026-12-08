import type { AtlasGraphExtensionContext } from "../../../core/application/atlas-graph-extension.js";
import { fileKey } from "../../../core/application/graph-keys.js";
import type { Evidence, GraphEntity, SourceLocation } from "../../../core/domain/index.js";
import { readBoundedWorkspaceUtf8 } from "../../../core/workspace/bounded-workspace-file.js";
import { applicationRoutineUses, pythonDefinitionOrder, type RoutineSourceUse } from "./routine-source-contracts.js";
import { parsePostgresSourceOperation, routineDefinitionLookups } from "./postgres-source-operation-parser.js";
import type { PostgresFunctionSourceOperation } from "./postgres-source-operation-types.js";
import { postgresSqlLexicalView, scanPostgresSqlStatements } from "./postgres-sql-statement-scanner.js";

export const standaloneRoutineVersion = "4";

type Declaration = {
  entity: GraphEntity;
  operation: PostgresFunctionSourceOperation;
  location: SourceLocation;
};

export function standaloneRoutineReferences(
  { builder, workspace, profiles, databaseObjects }: AtlasGraphExtensionContext,
  migrations: ReadonlySet<string>,
  applicationSources: readonly { path: string; content: string }[] = []
) {
  const targets = new Map<string, GraphEntity[]>();
  const catalogTargets = new Map<string, {entity: GraphEntity; min: number; max: number}[]>();
  const catalogNames = new Map<string, Set<string>>();
  const bySignature = new Map<string, GraphEntity[]>();
  const byName = new Map<string, GraphEntity[]>();
  for (const {catalog, object, entity} of databaseObjects) {
    if (catalog.layer !== "source_intent" || object.kind !== "function") continue;
    const parts = [...object.identity.namespace, object.identity.name];
    const name = JSON.stringify(parts);
    if (object.attributes.routineKind === "function") {
      const signature = bySignature.get(entity.name) ?? [];
      signature.push(entity);
      bySignature.set(entity.name, signature);
      for (const key of new Set([name, JSON.stringify([object.identity.name])])) {
        const list = byName.get(key) ?? [];
        list.push(entity);
        byName.set(key, list);
      }
    }
    const min = object.attributes.minPositionalArguments, max = object.attributes.maxPositionalArguments;
    if (object.attributes.routineKind === "function" && typeof min === "number" && typeof max === "number") {
      const options = catalogTargets.get(name) ?? [];
      options.push({entity, min, max});
      catalogTargets.set(name, options);
    }
    const key = JSON.stringify([name, object.identity.signature, object.attributes.routineKind]);
    const list = targets.get(key) ?? [];
    list.push(entity);
    targets.set(key, list);
    const keys = catalogNames.get(name) ?? new Set<string>();
    keys.add(key);
    catalogNames.set(name, keys);
  }
  const evidence = (location: SourceLocation, confirmed: boolean, detail: string): Evidence[] =>
    profiles.map(profile => ({ kind: confirmed ? "extracted" : "inferred", confidence: confirmed ? "confirmed" : "may",
      provenance: "static_source", sourceTruthClass: "SOURCE_STATIC_DERIVATION", profile: profile.id, stale: false,
      revision: workspace.identity.revision, validFrom: workspace.identity.generatedAt,
      extractorId: "postgres-standalone-routines", extractorVersion: standaloneRoutineVersion, location, detail }));
  const declarations = new Map<string, Declaration[]>();
  const fileFor = (path: string) => {
    const key = fileKey(workspace.identity.projectId, path);
    return builder.findEntityByKey(key) ?? builder.addEntity({key, kind:"file", name:path, attributes:{path}});
  };
  const recordUses = (path: string, uses: readonly RoutineSourceUse[]) => {
    for (const use of uses) {
      const key = JSON.stringify(use.name), candidates = byName.get(key);
      if (candidates?.length !== 1) continue;
      const target = candidates[0]!;
      const location = {path, startLine:use.line, startColumn:use.column};
      if (use.role === "static_query") {
        const arity = catalogTargets.get(key)?.find(item => item.entity.id === target.id);
        if (use.arity === undefined || !arity || use.arity < arity.min || use.arity > arity.max) continue;
        builder.addEdge({source:fileFor(path).id, target:target.id, relation:"executes",
          evidence:evidence(location, false, "Literal SELECT passed to query() calls this qualified routine with compatible arity. Driver and runtime are unverified.")});
      } else {
        const assertion = use.role !== "definition_order";
        builder.addEdge({source:fileFor(path).id, target:target.id, relation:assertion ? "tests" : "references",
          evidence:evidence(location, true, use.role === "definition_order" ? "Catalog definition sort order uses this unique routine name." :
            use.role === "negative_assertion" ? "Source contract asserts that this routine spelling is absent." :
            "Source contract asserts that this routine spelling is present.")});
      }
    }
  };
  if (byName.size) for (const source of applicationSources) {
    if (/\.[cm]?[jt]sx?$/iu.test(source.path)) recordUses(source.path, applicationRoutineUses(source.path, source.content));
  }
  let sqlBudget = 64 * 1024 * 1024, migrationBudget = 64 * 1024 * 1024, pythonBudget = 8 * 1024 * 1024;
  let truncated = false;
  const partialInputs: string[] = [];
  for (const input of workspace.inputs) {
    if (input.state !== "present") continue;
    if (byName.size && /\.py$/iu.test(input.path)) {
      const source = readBoundedWorkspaceUtf8(input, workspace.identity.root, Math.min(1024*1024, pythonBudget));
      if ("text" in source) { pythonBudget -= source.buffer.byteLength; recordUses(input.path, pythonDefinitionOrder(source.text)); }
      else truncated = true;
      continue;
    }
    if (!input.path.toLowerCase().endsWith(".sql")) continue;
    const migration = migrations.has(input.path);
    if (migration && !byName.size) continue;
    const budget = migration ? migrationBudget : sqlBudget;
    if (budget <= 0) { truncated = true; continue; }
    const source = readBoundedWorkspaceUtf8(input, workspace.identity.root, Math.min(16 * 1024 * 1024, budget));
    if (!("text" in source)) { truncated = true; continue; }
    if (migration) migrationBudget -= source.buffer.byteLength;
    else sqlBudget -= source.buffer.byteLength;
    if (!/\b(?:function|procedure|pg_get_functiondef)\b/iu.test(source.text)) continue;
    const scan = scanPostgresSqlStatements(source.text, input.path, source.buffer.byteLength > 1024*1024 ? 32768 : 2048);
    truncated ||= scan.issues.some(issue => issue.kind === "statement_limit");
    let linked = false;
    for (const statement of scan.statements) {
      if (bySignature.size && /pg_get_functiondef/iu.test(statement.source)) {
        // The scanner's location starts at the first executable character.
        const start = postgresSqlLexicalView(statement.source, false).executableOffset ?? 0;
        const sql = statement.source.slice(start);
        for (const lookup of routineDefinitionLookups(sql)) {
          const candidates = bySignature.get(lookup.signature);
          if (candidates?.length !== 1) continue;
          const locate = (offset: number) => {
            const lines = sql.slice(0, offset).split("\n");
            return {path:input.path, startLine:statement.location.startLine+lines.length-1,
              startColumn:lines.at(-1)!.length+(lines.length === 1 ? statement.location.startColumn : 1)};
          };
          const location = locate(lookup.offset);
          builder.addEdge({source:fileFor(input.path).id, target:candidates[0]!.id, relation:"references",
            evidence:evidence(location, true, "PostgreSQL definition lookup uses this exact regprocedure signature.")});
          for (const call of lookup.replacementCalls) {
            const key = JSON.stringify(call.name), group = catalogTargets.get(key) ?? [];
            if (group.length !== byName.get(key)?.length) continue;
            const choices = group.filter(item => call.arity >= item.min && call.arity <= item.max);
            if (choices.length === 1) builder.addEdge({source:candidates[0]!.id, target:choices[0]!.entity.id, relation:"may_call",
              evidence:evidence(locate(call.offset), false, "Static replacement text in an EXECUTE of the retrieved definition calls this overload. Application depends on migration guards.")});
          }
          linked = true;
        }
      }
      if (!/\b(?:FUNCTION|PROCEDURE)\b/iu.test(statement.source)) continue;
      const parsed = parsePostgresSourceOperation(statement.source);
      if (parsed.status !== "parsed") continue;
      for (const op of parsed.operations) {
        if (op.family !== "function" || op.object.parts.length !== 2 || op.identityArguments === undefined) continue;
        const parts = op.object.parts.map(part => part.value);
        const name = JSON.stringify(parts);
        const signatureKey = JSON.stringify([name, op.identityArguments, op.routineKind]);
        const candidates = targets.get(signatureKey) ?? [];
        const definition = op.action === "create" || op.action === "create_or_replace";
        if (migration) {
          if (definition && candidates.length === 1) builder.addEdge({source:fileFor(input.path).id, target:candidates[0]!.id, relation:"migrates",
            evidence:evidence(statement.location, true, "Migration declares or replaces this exact routine signature.")});
          continue;
        }
        if (!definition && candidates.length !== 1) continue;
        const key = fileKey(workspace.identity.projectId, input.path);
        const file = fileFor(input.path);
        if (candidates.length === 1) {
          builder.addEdge({ source: file.id, target: candidates[0]!.id, relation: "references",
            evidence: evidence(statement.location, false, "Standalone SQL names this exact catalog signature. Deployment is unverified.") });
        }
        linked = true;
        if (!definition) continue;
        const qualified = parts.join(".") + "(" + op.identityArguments + ")";
        const entity = builder.addEntity({ key: JSON.stringify([key, signatureKey, statement.location.startLine, statement.location.startColumn]),
          name: candidates.length ? "source " + qualified : qualified, kind: "symbol",
          attributes: { path: input.path, language: "sql", routineKind: op.routineKind,
            signature: op.identityArguments, qualifiedName: parts.join("."), origin: "standalone_sql" } });
        builder.addEdge({ source: file.id, target: entity.id, relation: "contains",
          evidence: evidence(statement.location, true, "Routine definition in this script.") });
        if (candidates.length === 1) builder.addEdge({source:entity.id, target:candidates[0]!.id, relation:"references",
          evidence:evidence(statement.location, false, "This source definition matches the catalog signature. It may be a historical revision; deployment is unverified.")});
        const list = declarations.get(name) ?? [];
        list.push({ entity, operation: op, location: statement.location });
        declarations.set(name, list);
      }
    }
    if (linked && !migration) partialInputs.push(input.path);
  }
  for (const group of declarations.values()) for (const {entity, operation, location} of group) {
    if (!["sql", "plpgsql"].includes(operation.language?.value ?? "")) continue;
    for (const dep of operation.dependencies ?? []) {
      if (dep.relation !== "executes" || dep.target.parts.length !== 2) continue;
      const name = JSON.stringify(dep.target.parts.map(part => part.value));
      const matches = declarations.get(name) ?? [];
      const local = matches.filter(candidate => candidate.location.path === location.path);
      const candidates = local.length ? local : matches;
      const script = candidates[0];
      const signatureKey = JSON.stringify([name, script?.operation.identityArguments, script?.operation.routineKind]);
      const signatures = catalogNames.get(name);
      let target: GraphEntity, min: number, max: number;
      if (script) {
        if (candidates.length !== 1 || matches.some(other =>
          other.operation.identityArguments !== script.operation.identityArguments ||
          other.operation.routineKind !== script.operation.routineKind) ||
          (signatures && [...signatures].some(key => key !== signatureKey)) ||
          script.operation.routineKind !== "function" || !script.operation.positionalArity) continue;
        target = script.entity;
        ({min, max} = script.operation.positionalArity);
      } else {
        const objects = catalogTargets.get(name);
        if (objects?.length !== 1 || signatures?.size !== 1) continue;
        ({entity: target, min, max} = objects[0]!);
      }
      for (const site of dep.callSites ?? []) {
        if (site.argumentCount < min || site.argumentCount > max) continue;
        builder.addEdge({source: entity.id, target: target.id, relation: "executes",
          evidence: evidence({path: location.path, startLine: location.startLine + site.lineOffset,
            startColumn: site.column + (site.lineOffset === 0 ? location.startColumn - 1 : 0)}, false,
            "Qualified static call matches a single source declaration and argument count. Deployment is unverified.") });
      }
    }
  }
  return { partialInputs, truncated };
}
