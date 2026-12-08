import ts from "typescript";

import type { DatabaseGraphObject } from
  "../../../core/application/database-graph-contributor.js";
import { canonicalDatabaseJson, compareCodePoints } from
  "../../../core/database/canonical-database-json.js";
import type { EntityId, Evidence, GraphEntity, SourceLocation } from
  "../../../core/domain/index.js";
import type { InMemoryGraphBuilder } from
  "../../../core/graph/in-memory-graph.js";
import type { GitWorkspaceSnapshot } from
  "../../../core/workspace/git-workspace.js";
import type {
  PostgresSourceCatalogTransition
} from "./postgres-source-intent-reducer.js";
import type {
  SupabaseGeneratedDatabaseTypeAnalysis,
  SupabaseGeneratedDatabaseTypeFact
} from "./supabase-generated-database-types.js";
import type {
  SupabaseApplicationLinkageResult,
  SupabaseApplicationSource
} from "./supabase-js-application-linkage-types.js";
import {
  isRedactedPostgresRelation,
  isSecretLikePostgresIdentifier,
  matchesPostgresRelationName,
  redactedPostgresIdentifier
} from "./postgres-redacted-identifiers.js";

export const POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID =
  "postgres-source-catalog-reconciliation";
export const POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION = "0.4.1";

export type SourceCatalogResultClass =
  | "CURRENT_SOURCE_CATALOG_OBJECT"
  | "OBSOLETE_SOURCE_REFERENCE"
  | "GENERATED_TYPE_CORROBORATION"
  | "SOURCE_CONTRACT_DRIFT"
  | "SOURCE_DEFINITION_MISSING"
  | "EXPLICIT_UNSUPPORTED"
  | "AMBIGUOUS_HISTORY";

interface SourceColumnReference {
  readonly schema: string;
  readonly table: string;
  readonly column: string;
  readonly operation: "read" | "write";
  readonly location: SourceLocation;
}

interface SourceRoutineCaller {
  readonly schema: string;
  readonly name: string;
  readonly observedArgumentCount?: number;
  readonly argumentShape: "static_template" | "dynamic";
  readonly argumentValueKinds: readonly string[];
  readonly location: SourceLocation;
  readonly ownerSymbolId?: string;
}

export interface PostgresSourceCatalogReconciliationAnalysis {
  readonly sourceColumnReferences: readonly SourceColumnReference[];
  readonly sqlRoutineCallers: readonly SourceRoutineCaller[];
  readonly truncated: boolean;
}

export interface SourceCatalogReconciliationReceipt {
  readonly identity: string;
  readonly resultClasses: readonly SourceCatalogResultClass[];
  readonly schema: string;
  readonly objectKind: string;
  readonly objectName: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly locations: readonly SourceLocation[];
  readonly targetEntityIds: readonly EntityId[];
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/u;

function location(sourceFile: ts.SourceFile, node: ts.Node, path: string): SourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    path,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function staticString(expression: ts.Expression | undefined): string | undefined {
  if (expression === undefined) return undefined;
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) expression = expression.expression;
  return ts.isStringLiteralLike(expression) ||
    ts.isNoSubstitutionTemplateLiteral(expression)
    ? expression.text
    : undefined;
}

function propertyName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name)
    ? IDENTIFIER.test(name.text) ? name.text : undefined
    : undefined;
}

function variableInitializers(sourceFile: ts.SourceFile): ReadonlyMap<string, ts.Expression> {
  const result = new Map<string, ts.Expression>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) result.set(node.name.text, node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return result;
}

function objectColumns(
  expression: ts.Expression | undefined,
  initializers: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>()
): readonly { readonly name: string; readonly node: ts.Node }[] {
  if (expression === undefined) return [];
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) expression = expression.expression;
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.flatMap((property) => {
      if (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) {
        const name = propertyName(property.name);
        return name === undefined ? [] : [{ name, node: property.name }];
      }
      return [];
    });
  }
  if (ts.isArrayLiteralExpression(expression)) {
    return expression.elements.flatMap((item) =>
      ts.isSpreadElement(item)
        ? []
        : objectColumns(item, initializers, new Set(seen))
    );
  }
  if (ts.isIdentifier(expression)) {
    if (seen.has(expression.text)) return [];
    const next = initializers.get(expression.text);
    if (next === undefined) return [];
    seen.add(expression.text);
    return objectColumns(next, initializers, seen);
  }
  if (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    expression.expression.name.text === "map"
  ) {
    const callback = expression.arguments[0];
    if (callback === undefined ||
      (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) return [];
    if (!ts.isBlock(callback.body)) {
      return objectColumns(callback.body, initializers, new Set(seen));
    }
    const returned: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        returned.push(node.expression);
        return;
      }
      if (node !== callback.body && ts.isFunctionLike(node)) return;
      ts.forEachChild(node, visit);
    };
    visit(callback.body);
    return returned.flatMap((item) =>
      objectColumns(item, initializers, new Set(seen))
    );
  }
  return [];
}

function chainAfterFrom(call: ts.CallExpression): readonly ts.CallExpression[] {
  const result: ts.CallExpression[] = [];
  let current: ts.Node = call;
  while (
    ts.isPropertyAccessExpression(current.parent) &&
    current.parent.expression === current &&
    ts.isCallExpression(current.parent.parent) &&
    current.parent.parent.expression === current.parent
  ) {
    const next = current.parent.parent;
    current = next;
    result.push(next);
  }
  return result;
}

function selectColumns(value: string): readonly string[] {
  const result: string[] = [];
  let depth = 0;
  let current = "";
  const admit = (): void => {
    const selected = current.trim();
    current = "";
    if (depth !== 0 || selected === "*" || selected.includes("(") || selected.includes(":")) {
      return;
    }
    const name = selected.split(".").at(-1) ?? "";
    if (IDENTIFIER.test(name)) result.push(name);
  };
  for (const character of value) {
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    if (character === "," && depth === 0) admit();
    else current += character;
  }
  admit();
  return result;
}

function sourceReferences(
  sources: readonly SupabaseApplicationSource[]
): { readonly columns: SourceColumnReference[]; readonly routines: SourceRoutineCaller[] } {
  const columns: SourceColumnReference[] = [];
  const routines: SourceRoutineCaller[] = [];
  for (const source of sources) {
    if (!/\.(?:[cm]?tsx?)$/iu.test(source.path)) continue;
    const sourceFile = ts.createSourceFile(
      source.path,
      source.content,
      ts.ScriptTarget.Latest,
      true,
      source.path.toLowerCase().endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const initializers = variableInitializers(sourceFile);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "from"
      ) {
        const table = staticString(node.arguments[0]);
        if (table !== undefined && IDENTIFIER.test(table)) {
          for (const chained of chainAfterFrom(node)) {
            if (!ts.isPropertyAccessExpression(chained.expression)) continue;
            const operation = chained.expression.name.text;
            if (operation === "select") {
              const selection = staticString(chained.arguments[0]);
              if (selection === undefined) continue;
              for (const column of selectColumns(selection)) {
                columns.push({
                  schema: "public",
                  table,
                  column,
                  operation: "read",
                  location: location(sourceFile, chained.arguments[0] as ts.Expression, source.path)
                });
              }
            } else if (["insert", "update", "upsert"].includes(operation)) {
              for (const column of objectColumns(chained.arguments[0], initializers)) {
                columns.push({
                  schema: "public",
                  table,
                  column: column.name,
                  operation: "write",
                  location: location(sourceFile, column.node, source.path)
                });
              }
            }
          }
        }
      }
      if (ts.isTaggedTemplateExpression(node)) {
        const tag = ts.isIdentifier(node.tag)
          ? node.tag.text
          : ts.isPropertyAccessExpression(node.tag) ? node.tag.name.text : "";
        if (tag === "sql") {
          const template = node.template;
          const spans = ts.isTemplateExpression(template) ? template.templateSpans : [];
          const text = ts.isTemplateExpression(template)
            ? template.head.text + spans.map((span) => `?${span.literal.text}`).join("")
            : template.text;
          const match = /\b(?:select|call)\s+(?:(?<schema>[A-Za-z_][A-Za-z0-9_$]*)\.)?(?<name>[A-Za-z_][A-Za-z0-9_$]*)\s*\((?<args>[^)]*)\)/iu.exec(text);
          const name = match?.groups?.name;
          if (name !== undefined) {
            const argumentText = match?.groups?.args ?? "";
            const observedArgumentCount = argumentText.trim() === ""
              ? 0
              : (argumentText.match(/\?/gu) ?? []).length ||
                argumentText.split(",").length;
            routines.push({
              schema: match?.groups?.schema ?? "public",
              name,
              observedArgumentCount,
              argumentShape: spans.length === observedArgumentCount
                ? "static_template"
                : "dynamic",
              argumentValueKinds: spans.map(() => "expression"),
              location: location(sourceFile, node, source.path)
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { columns, routines };
}

function historyIdentity(
  kind: string,
  schema: string,
  name: string,
  parent?: string,
  signature?: string
): string {
  if (kind === "column" && parent !== undefined) {
    return `postgresql://${schema}/table/${parent}/column/${name}`;
  }
  return `postgresql://${schema}/${kind}/${name}${
    signature === undefined ? "" : `(${signature})`
  }`;
}

export function analyzePostgresSourceCatalogReconciliation(
  sources: readonly SupabaseApplicationSource[]
): PostgresSourceCatalogReconciliationAnalysis {
  const references = sourceReferences(sources);
  return Object.freeze({
    sourceColumnReferences: Object.freeze(references.columns),
    sqlRoutineCallers: Object.freeze(references.routines),
    truncated: false
  });
}

function objectMatches(
  entry: DatabaseGraphObject,
  schema: string,
  name: string,
  kinds: readonly string[]
): boolean {
  return entry.catalog.layer === "source_intent" &&
    kinds.includes(entry.object.kind) &&
    entry.object.identity.namespace.length === 1 &&
    entry.object.identity.namespace[0] === schema &&
    matchesPostgresRelationName(entry.object.identity.name, name);
}

function columnMatches(
  entry: DatabaseGraphObject,
  schema: string,
  table: string,
  column: string
): boolean {
  return entry.catalog.layer === "source_intent" &&
    entry.object.kind === "column" &&
    entry.object.identity.namespace[0] === schema &&
    entry.object.identity.name === column &&
    entry.object.references.some((reference) =>
      ["table", "relation_frontier"].includes(reference.target.kind) &&
      reference.target.identity.namespace[0] === schema &&
      matchesPostgresRelationName(reference.target.identity.name, table)
    );
}

function catalogIdentityTargetIndex(
  databaseObjects: readonly DatabaseGraphObject[]
): ReadonlyMap<string, readonly EntityId[]> {
  const index = new Map<string, EntityId[]>();
  const add = (identity: string, entityId: EntityId): void => {
    const retained = index.get(identity) ?? [];
    if (!retained.includes(entityId)) retained.push(entityId);
    index.set(identity, retained);
  };
  for (const entry of databaseObjects) {
    if (entry.catalog.layer !== "source_intent") continue;
    const schema = entry.object.identity.namespace[0] ?? "public";
    if (entry.object.kind === "column") {
      for (const reference of entry.object.references) {
        if (!["table", "relation_frontier"].includes(reference.target.kind)) continue;
        const tableSchema = reference.target.identity.namespace[0] ?? schema;
        add(historyIdentity(
          "column",
          tableSchema,
          entry.object.identity.name,
          reference.target.identity.name
        ), entry.entity.id);
      }
      continue;
    }
    const kind = entry.object.kind === "relation_frontier"
      ? "table"
      : entry.object.kind;
    add(historyIdentity(
      kind,
      schema,
      entry.object.identity.name,
      undefined,
      entry.object.identity.signature
    ), entry.entity.id);
  }
  return index;
}

function splitIdentity(identity: string): {
  readonly schema: string;
  readonly kind: string;
  readonly name: string;
} {
  const match = /^postgresql:\/\/([^/]+)\/([^/]+)\/(.+)$/u.exec(identity);
  return {
    schema: match?.[1] ?? "public",
    kind: match?.[2] ?? "object",
    name: match?.[3] ?? identity
  };
}

function receipt(
  identity: string,
  resultClasses: readonly SourceCatalogResultClass[],
  locations: readonly SourceLocation[],
  targetEntityIds: readonly EntityId[],
  attributes: Readonly<Record<string, string | number | boolean>> = {}
): SourceCatalogReconciliationReceipt {
  const parsed = splitIdentity(identity);
  const orderedLocations = [...new Map(locations.map((item) => [
    `${item.path}\u0000${item.startLine}\u0000${item.startColumn}\u0000${item.endLine ?? 0}\u0000${item.endColumn ?? 0}`,
    item
  ])).entries()].sort(([left], [right]) => compareCodePoints(left, right))
    .map((entry) => entry[1]);
  return Object.freeze({
    identity,
    resultClasses: Object.freeze([...new Set(resultClasses)]),
    schema: parsed.schema,
    objectKind: parsed.kind,
    objectName: parsed.name,
    attributes: Object.freeze({ ...attributes }),
    locations: Object.freeze(orderedLocations),
    targetEntityIds: Object.freeze([...new Set(targetEntityIds)].sort(compareCodePoints))
  });
}

export function buildSourceCatalogReconciliationReceipts(input: {
  readonly analysis: PostgresSourceCatalogReconciliationAnalysis;
  readonly generatedTypes: SupabaseGeneratedDatabaseTypeAnalysis;
  readonly applications: readonly SupabaseApplicationLinkageResult[];
  readonly databaseObjects: readonly DatabaseGraphObject[];
  readonly sourceCatalogTransitions:
    readonly PostgresSourceCatalogTransition[];
}): readonly SourceCatalogReconciliationReceipt[] {
  const receipts: SourceCatalogReconciliationReceipt[] = [];
  const catalogTargets = catalogIdentityTargetIndex(input.databaseObjects);
  const transitionByIdentity = new Map(
    input.sourceCatalogTransitions.map((transition) => [
      transition.identity,
      transition
    ])
  );
  const generatedTables = new Map<string, SupabaseGeneratedDatabaseTypeFact>();
  const generatedFunctions = new Map<string, SupabaseGeneratedDatabaseTypeFact>();
  for (const fact of input.generatedTypes.facts) {
    const key = `${fact.schema}\u0000${fact.name}`;
    if (fact.family === "Tables") generatedTables.set(key, fact);
    if (fact.family === "Functions") generatedFunctions.set(key, fact);
  }
  for (const fact of generatedTables.values()) {
    const matches = input.databaseObjects.filter((entry) =>
      objectMatches(entry, fact.schema, fact.name, ["table", "relation_frontier"])
    );
    const publicName = matches.length === 1 ? matches[0]!.object.identity.name : fact.name;
    const columns = isRedactedPostgresRelation(publicName)
      ? fact.columns.filter((column) => !isSecretLikePostgresIdentifier(column.name))
      : fact.columns;
    if (matches.length === 1) {
      receipts.push(receipt(
        `postgresql://${fact.schema}/table/${publicName}`,
        ["CURRENT_SOURCE_CATALOG_OBJECT", "GENERATED_TYPE_CORROBORATION"],
        [fact.location],
        matches.map((entry) => entry.entity.id),
        {
          generatedColumns: canonicalDatabaseJson(columns.map((column) => column.name)),
          generatedColumnCount: columns.length,
          currentLocalDefinition: true,
          deployedTruthClaimed: false
        }
      ));
    }
    for (const column of columns) {
      const columnObjects = input.databaseObjects.filter((entry) =>
        columnMatches(entry, fact.schema, fact.name, column.name)
      );
      if (columnObjects.length === 1) {
        receipts.push(receipt(
          `postgresql://${fact.schema}/table/${publicName}/column/${column.name}`,
          ["CURRENT_SOURCE_CATALOG_OBJECT", "GENERATED_TYPE_CORROBORATION"],
          [fact.location],
          columnObjects.map((entry) => entry.entity.id),
          {
            generatedTypeIdentity: column.typeIdentity,
            currentLocalDefinition: true,
            deployedTruthClaimed: false
          }
        ));
      }
    }
  }

  const staleByIdentity = new Map<string, SourceColumnReference[]>();
  for (const reference of input.analysis.sourceColumnReferences) {
    const table = generatedTables.get(`${reference.schema}\u0000${reference.table}`);
    const hidden = redactedPostgresIdentifier(reference.table, "relation");
    if (hidden !== undefined && isSecretLikePostgresIdentifier(reference.column)) continue;
    const parentIdentity = `postgresql://${reference.schema}/table/${hidden ?? reference.table}`;
    const identity = `${parentIdentity}/column/${reference.column}`;
    const parentTargets = catalogTargets.get(parentIdentity) ?? [];
    const columnTargets = catalogTargets.get(identity) ?? [];
    const transition = transitionByIdentity.get(identity);
    const generatedTypeCorroborated =
      table !== undefined &&
      !table.columns.some((column) => column.name === reference.column) &&
      parentTargets.length === 1 &&
      columnTargets.length === 0 &&
      transition?.action !== "create";
    const canonicalDropCorroborated =
      transition?.action === "drop" && columnTargets.length === 0;
    if (!generatedTypeCorroborated && !canonicalDropCorroborated) continue;
    const retained = staleByIdentity.get(identity) ?? [];
    retained.push(reference);
    staleByIdentity.set(identity, retained);
  }
  for (const [identity, references] of staleByIdentity) {
    const first = references[0]!;
    const tableName = redactedPostgresIdentifier(first.table, "relation") ?? first.table;
    const parentTargets = catalogTargets.get(
      `postgresql://${first.schema}/table/${tableName}`
    ) ?? [];
    const columnTargets = catalogTargets.get(identity) ?? [];
    const transition = transitionByIdentity.get(identity);
    const generatedTable = generatedTables.get(
      `${first.schema}\u0000${first.table}`
    );
    const generatedTypeCorroborated =
      generatedTable !== undefined &&
      !generatedTable.columns.some((column) => column.name === first.column) &&
      parentTargets.length === 1 &&
      columnTargets.length === 0;
    receipts.push(receipt(
      identity,
      [
        "OBSOLETE_SOURCE_REFERENCE",
        ...(generatedTypeCorroborated
          ? ["GENERATED_TYPE_CORROBORATION" as const]
          : []),
        ...(transition?.ambiguous === true
          ? ["AMBIGUOUS_HISTORY" as const]
          : [])
      ],
      [
        ...references.map((reference) => reference.location),
        ...(generatedTypeCorroborated && generatedTable !== undefined
          ? [generatedTable.location]
          : []),
        ...(transition?.evidence.flatMap((item) =>
          item.location === undefined ? [] : [item.location]
        ) ?? [])
      ],
      parentTargets,
      {
        referenceCount: references.length,
        operations: canonicalDatabaseJson([...new Set(references.map((item) => item.operation))]),
        canonicalParentTargetCount: parentTargets.length,
        canonicalColumnTargetCount: columnTargets.length,
        generatedTypeCorroborated,
        canonicalReducerTransition: transition?.action === "drop",
        currentLocalDefinition: false,
        deployedTruthClaimed: false
      }
    ));
  }

  const callers = [
    ...input.analysis.sqlRoutineCallers,
    ...input.applications.flatMap((application) =>
      application.databaseReferences.flatMap((reference): SourceRoutineCaller[] =>
        reference.apiName !== "rpc" || reference.name === undefined
          ? []
          : [{
              schema: reference.schema ?? "public",
              name: reference.name,
              ...(reference.observedArgumentCount === undefined
                ? {}
                : { observedArgumentCount: reference.observedArgumentCount }),
              argumentShape: reference.argumentShape === "static_object"
                ? "static_template" as const
                : "dynamic" as const,
              argumentValueKinds: reference.argumentValueKinds ?? [],
              location: reference.location,
              ...(reference.ownerSymbolId === undefined
                ? {}
                : { ownerSymbolId: reference.ownerSymbolId })
            }]
      )
    )
  ];
  const callersByRoutine = new Map<string, SourceRoutineCaller[]>();
  for (const caller of callers) {
    const key = `${caller.schema}\u0000${caller.name}`;
    const retained = callersByRoutine.get(key) ?? [];
    retained.push(caller);
    callersByRoutine.set(key, retained);
  }
  for (const [key, routineCallers] of callersByRoutine) {
    const generated = generatedFunctions.get(key);
    if (generated === undefined) continue;
    const [schema, name] = key.split("\u0000") as [string, string];
    const definitions = input.databaseObjects.filter((entry) =>
      objectMatches(entry, schema, name, ["function", "procedure"])
    );
    if (definitions.length > 0) continue;
    const counts = routineCallers.flatMap((caller) =>
      caller.observedArgumentCount === undefined ? [] : [caller.observedArgumentCount]
    );
    const drift = counts.some((count) => count !== generated.arguments.length);
    receipts.push(receipt(
      `postgresql://${schema}/function/${name}(unknown)`,
      [
        "GENERATED_TYPE_CORROBORATION",
        "SOURCE_DEFINITION_MISSING",
        ...(drift ? ["SOURCE_CONTRACT_DRIFT" as const] : [])
      ],
      [generated.location, ...routineCallers.map((caller) => caller.location)],
      [],
      {
        generatedContractArity: generated.arguments.length,
        generatedArguments: canonicalDatabaseJson(generated.arguments.map((argument) =>
          `${argument.name} ${argument.typeIdentity}`
        )),
        generatedReturnIdentity: generated.returnIdentity ?? "unknown",
        observedArities: canonicalDatabaseJson([...new Set(counts)].sort((a, b) => a - b)),
        observedArgumentShapes: canonicalDatabaseJson([...new Set(
          routineCallers.map((caller) => caller.argumentShape)
        )].sort(compareCodePoints)),
        observedArgumentValueKinds: canonicalDatabaseJson([...new Set(
          routineCallers.flatMap((caller) => caller.argumentValueKinds)
        )].sort(compareCodePoints)),
        callerCount: routineCallers.length,
        canonicalDefinitionTargetCount: definitions.length,
        staticCallerOwnerCount: new Set(routineCallers.flatMap((caller) =>
          caller.ownerSymbolId === undefined ? [] : [caller.ownerSymbolId]
        )).size,
        currentLocalDefinition: false,
        deployedTruthClaimed: false
      }
    ));
  }

  for (const transition of input.sourceCatalogTransitions) {
    const transitionLocations = transition.evidence.flatMap((item) =>
      item.location === undefined ? [] : [item.location]
    );
    if (transition.action === "create") {
      const targets = catalogTargets.get(transition.identity) ?? [];
      if (targets.length === 0) {
        const redacted = isRedactedPostgresRelation(splitIdentity(transition.identity).name);
        receipts.push(receipt(
          transition.identity,
          [redacted ? "SOURCE_DEFINITION_MISSING" : "CURRENT_SOURCE_CATALOG_OBJECT", "AMBIGUOUS_HISTORY"],
          transitionLocations,
          [],
          {
            historyEventCount: transition.eventCount,
            finalHistoryAction: "create",
            canonicalReducerTransition: true,
            canonicalTargetCount: 0,
            ...(transition.parentIdentity === undefined
              ? {}
              : { parentCatalogIdentity: transition.parentIdentity }),
            currentLocalDefinition: !redacted,
            deployedTruthClaimed: false
          }
        ));
      }
      continue;
    }
    const targets = catalogTargets.get(transition.identity) ?? [];
    if (targets.length > 0) {
      receipts.push(receipt(
        transition.identity,
        ["CURRENT_SOURCE_CATALOG_OBJECT", "AMBIGUOUS_HISTORY"],
        transitionLocations,
        targets,
        {
          historyEventCount: transition.eventCount,
          finalHistoryAction: "drop",
          canonicalReducerTransition: true,
          canonicalTargetCount: targets.length,
          ...(transition.parentIdentity === undefined
            ? {}
            : { parentCatalogIdentity: transition.parentIdentity }),
          currentLocalDefinition: true,
          deployedTruthClaimed: false
        }
      ));
      continue;
    }
    receipts.push(receipt(
      transition.identity,
      [
        "OBSOLETE_SOURCE_REFERENCE",
        ...(transition.ambiguous
          ? ["AMBIGUOUS_HISTORY" as const]
          : [])
      ],
      transitionLocations,
      [],
      {
        historyEventCount: transition.eventCount,
        finalHistoryAction: "drop",
        canonicalReducerTransition: true,
        canonicalTargetCount: 0,
        ...(transition.parentIdentity === undefined
          ? {}
          : { parentCatalogIdentity: transition.parentIdentity }),
        currentLocalDefinition: false,
        deployedTruthClaimed: false
      }
    ));
  }
  const classOrder: readonly SourceCatalogResultClass[] = [
    "CURRENT_SOURCE_CATALOG_OBJECT",
    "OBSOLETE_SOURCE_REFERENCE",
    "GENERATED_TYPE_CORROBORATION",
    "SOURCE_CONTRACT_DRIFT",
    "SOURCE_DEFINITION_MISSING",
    "EXPLICIT_UNSUPPORTED",
    "AMBIGUOUS_HISTORY"
  ];
  const merged = new Map<string, SourceCatalogReconciliationReceipt>();
  for (const current of receipts) {
    const prior = merged.get(current.identity);
    if (prior === undefined) {
      merged.set(current.identity, current);
      continue;
    }
    const classes = classOrder.filter((candidate) =>
      prior.resultClasses.includes(candidate) || current.resultClasses.includes(candidate)
    );
    merged.set(current.identity, receipt(
      current.identity,
      classes,
      [...prior.locations, ...current.locations],
      [...prior.targetEntityIds, ...current.targetEntityIds],
      { ...prior.attributes, ...current.attributes }
    ));
  }
  return Object.freeze([...merged.values()].sort((left, right) =>
    compareCodePoints(left.identity, right.identity)
  ));
}

function reconciliationEvidence(
  workspace: GitWorkspaceSnapshot,
  profileId: string,
  receiptValue: SourceCatalogReconciliationReceipt
): readonly Evidence[] {
  const locations = receiptValue.locations.length === 0
    ? [undefined]
    : receiptValue.locations.slice(0, 32);
  return locations.map((locationValue) => ({
    kind: receiptValue.resultClasses.includes("AMBIGUOUS_HISTORY")
      ? "ambiguous" as const
      : "resolved" as const,
    confidence: receiptValue.resultClasses.includes("AMBIGUOUS_HISTORY")
      ? "may" as const
      : "confirmed" as const,
    extractorId: POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
    extractorVersion: POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION,
    revision: workspace.identity.revision,
    profile: profileId,
    provenance: "static_source" as const,
    sourceTruthClass: "SOURCE_STATIC_DERIVATION",
    validFrom: workspace.identity.generatedAt,
    stale: false,
    ...(locationValue === undefined ? {} : { location: locationValue }),
    detail:
      "Reconciled bounded source catalog, generated declarations, and static caller evidence; deployed truth is not claimed."
  }));
}

export function contributePostgresSourceCatalogReconciliation(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profileId: string,
  receipts: readonly SourceCatalogReconciliationReceipt[]
): void {
  const graph = builder.build();
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const entitiesByPath = new Map<string, GraphEntity[]>();
  for (const entity of graph.entities) {
    const path = entity.attributes.path;
    if (typeof path !== "string") continue;
    const normalized = path.replaceAll("\\", "/");
    const retained = entitiesByPath.get(normalized) ?? [];
    retained.push(entity);
    entitiesByPath.set(normalized, retained);
  }
  const workspaceInputByPath = new Map(workspace.inputs.map((input) => [
    input.path.replaceAll("\\", "/"),
    input
  ]));
  for (const receiptValue of receipts) {
    if (receiptValue.locations.length === 0) continue;
    const evidence = reconciliationEvidence(workspace, profileId, receiptValue);
    const targetIds = new Set<EntityId>();
    for (const targetId of receiptValue.targetEntityIds) {
      if (entityById.has(targetId)) targetIds.add(targetId);
    }
    for (const locationValue of receiptValue.locations) {
      const path = locationValue.path.replaceAll("\\", "/");
      const pathEntities = entitiesByPath.get(path) ?? [];
      const sourceEntity =
        pathEntities.find((entity) => entity.kind === "module") ??
        pathEntities.find((entity) => entity.kind === "file") ??
        pathEntities.find((entity) => entity.kind === "migration");
      if (sourceEntity !== undefined) {
        targetIds.add(sourceEntity.id);
        continue;
      }
      const workspaceInput = workspaceInputByPath.get(path);
      if (
        workspaceInput?.state !== "present" ||
        !path.toLowerCase().endsWith(".sql")
      ) {
        continue;
      }
      const migration = builder.addEntity({
        key: [
          workspace.identity.projectId,
          POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
          "migration_evidence",
          path,
          workspaceInput.contentHash
        ].join(":"),
        lineageKey: [
          workspace.identity.projectId,
          POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
          "migration_evidence",
          path
        ].join(":"),
        kind: "migration",
        name: path,
        attributes: {
          path,
          contentHash: workspaceInput.contentHash,
          sourceTruthClass: "SOURCE_MIGRATION"
        }
      });
      entityById.set(migration.id, migration);
      entitiesByPath.set(path, [migration]);
      targetIds.add(migration.id);
    }
    if (targetIds.size === 0) continue;
    const parentCatalogIdentity = receiptValue.attributes.parentCatalogIdentity;
    if (
      receiptValue.objectKind === "index" &&
      receiptValue.resultClasses.includes("CURRENT_SOURCE_CATALOG_OBJECT") &&
      receiptValue.attributes.canonicalTargetCount === 0 &&
      typeof parentCatalogIdentity === "string"
    ) {
      const parent = splitIdentity(parentCatalogIdentity);
      const parentEntity = graph.entities.find((candidate) =>
        candidate.kind === "database_object" &&
        candidate.name === `${parent.schema}.${parent.name}` &&
        ["table", "relation_frontier"].includes(
          String(candidate.attributes.objectKind ?? "")
        )
      );
      if (parentEntity !== undefined) {
        const projected = builder.addEntity({
          key: [
            workspace.identity.projectId,
            POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
            "current_source_projection",
            receiptValue.identity
          ].join(":"),
          kind: "database_object",
          name: `${receiptValue.schema}.${receiptValue.objectName}`,
          attributes: {
            sourceCatalogIdentity: receiptValue.identity,
            objectKind: receiptValue.objectKind,
            sourceTruthClass: "SOURCE_STATIC_DERIVATION",
            reconciliationVersion: POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION,
            currentLocalDefinition: true,
            ambiguousHistory: receiptValue.resultClasses.includes(
              "AMBIGUOUS_HISTORY"
            ),
            deployedTruthClaimed: false
          }
        });
        entityById.set(projected.id, projected);
        targetIds.add(projected.id);
        builder.addEdge({
          source: parentEntity.id,
          target: projected.id,
          relation: "applies_to",
          evidence
        });
      }
    }
    const entity = builder.addEntity({
      key: [
        workspace.identity.projectId,
        POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
        receiptValue.identity
      ].join(":"),
      kind: "database_object",
      name:
        `${receiptValue.schema}.catalog_receipt:` +
        `${receiptValue.objectKind}:${receiptValue.objectName}`,
      attributes: {
        catalogIdentity: receiptValue.identity,
        objectKind: "catalog_receipt",
        reconciledObjectKind: receiptValue.objectKind,
        resultClasses: canonicalDatabaseJson(receiptValue.resultClasses),
        truthClass: receiptValue.resultClasses[0] ?? "EXPLICIT_UNSUPPORTED",
        sourceTruthClass: "SOURCE_STATIC_DERIVATION",
        reconciliationVersion: POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION,
        ...receiptValue.attributes
      }
    });
    for (const targetId of targetIds) {
      const target = entityById.get(targetId);
      if (target === undefined) continue;
      builder.addEdge({
        source: target.id,
        target: entity.id,
        relation: "references",
        evidence
      });
      builder.addEdge({
        source: entity.id,
        target: target.id,
        relation: "references",
        evidence
      });
    }
  }
}
