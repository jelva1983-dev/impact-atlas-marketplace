import { recordSite } from "../../../core/application/relation-sites.js";
import ts from "typescript";

import type { DatabaseJsonValue } from
  "../../../core/database/canonical-database-json.js";
import { canonicalDatabaseJson, compareCodePoints } from
  "../../../core/database/canonical-database-json.js";
import type {
  ExtractorCoverage,
  ParseFailure,
  RelationDiagnosticAggregate,
  SourceLocation
} from "../../../core/domain/index.js";
import type { InMemoryGraphBuilder } from
  "../../../core/graph/in-memory-graph.js";
import type { DatabaseGraphObject } from
  "../../../core/application/database-graph-contributor.js";
import type { GitWorkspaceSnapshot } from
  "../../../core/workspace/git-workspace.js";
import { generatedMemberUses } from "./generated-member-uses.js";
import {
  isAdmittedPostgresIdentifier,
  isRedactedPostgresRelation,
  isSecretLikePostgresIdentifier,
  matchesPostgresRelationName,
  redactedPostgresIdentifier
} from "./postgres-redacted-identifiers.js";
import { fileKey, symbolKey } from "../../../core/application/graph-keys.js";
import type { SupabaseApplicationSource } from
  "./supabase-js-application-linkage-types.js";

export const SUPABASE_GENERATED_DATABASE_TYPES_ID =
  "supabase-generated-database-types";
export const SUPABASE_GENERATED_DATABASE_TYPES_VERSION = "0.4.3";

const DEFAULT_MAX_SOURCES = 10_000;
const DEFAULT_MAX_FACTS = 100_000;
const DATABASE_OBJECT_FAMILIES = Object.freeze({
  Tables: Object.freeze(["table"]),
  Views: Object.freeze(["view", "materialized_view"]),
  Functions: Object.freeze(["function", "procedure"]),
  Enums: Object.freeze(["type"])
} as const);

export interface SupabaseGeneratedDatabaseTypeFact {
  readonly path: string;
  readonly schema: string;
  readonly name: string;
  readonly family: keyof typeof DATABASE_OBJECT_FAMILIES;
  readonly objectKinds: readonly string[];
  readonly columns: readonly SupabaseGeneratedTypeMember[];
  readonly arguments: readonly SupabaseGeneratedTypeMember[];
  readonly overloads?: readonly { readonly argumentNames: readonly string[]; readonly line: number }[];
  readonly returnIdentity?: string;
  readonly location: SourceLocation;
}

export interface SupabaseGeneratedTypeMember {
  readonly name: string;
  readonly typeIdentity: string;
  readonly optional: boolean;
}

export interface SupabaseGeneratedDatabaseTypeAnalysis {
  readonly facts: readonly SupabaseGeneratedDatabaseTypeFact[];
  readonly parseFailures: readonly ParseFailure[];
  readonly truncated: boolean;
}

export interface SupabaseGeneratedDatabaseTypeContribution {
  readonly linkedFacts: number;
  readonly unresolvedFacts: number;
  readonly relationDiagnostics: readonly RelationDiagnosticAggregate[];
}

function propertyName(node: ts.PropertyName): string | undefined {
  if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) return undefined;
  return node.text.length > 0 &&
    node.text.length <= 256 &&
    !/[\u0000-\u001F\u007F]/u.test(node.text)
    ? node.text
    : undefined;
}

function typeLiteral(
  member: ts.TypeElement | undefined
): ts.TypeLiteralNode | undefined {
  return member !== undefined &&
    ts.isPropertySignature(member) &&
    member.type !== undefined &&
    ts.isTypeLiteralNode(member.type)
    ? member.type
    : undefined;
}

function membersByName(
  members: ts.NodeArray<ts.TypeElement>
): ReadonlyMap<string, ts.TypeElement> {
  const result = new Map<string, ts.TypeElement>();
  for (const member of members) {
    if (!ts.isPropertySignature(member) || member.name === undefined) continue;
    const name = propertyName(member.name);
    if (name !== undefined && !result.has(name)) result.set(name, member);
  }
  return result;
}

function entityNameIdentity(name: ts.EntityName): string {
  return ts.isIdentifier(name)
    ? name.text
    : `${entityNameIdentity(name.left)}.${name.right.text}`;
}

function generatedTypeIdentity(node: ts.TypeNode | undefined): string {
  if (node === undefined) return "unknown";
  switch (node.kind) {
    case ts.SyntaxKind.StringKeyword: return "string";
    case ts.SyntaxKind.NumberKeyword: return "number";
    case ts.SyntaxKind.BooleanKeyword: return "boolean";
    case ts.SyntaxKind.NullKeyword: return "null";
    case ts.SyntaxKind.UnknownKeyword: return "unknown";
    case ts.SyntaxKind.AnyKeyword: return "any";
    case ts.SyntaxKind.NeverKeyword: return "never";
    case ts.SyntaxKind.VoidKeyword: return "void";
    case ts.SyntaxKind.UndefinedKeyword: return "undefined";
    default: break;
  }
  if (ts.isTypeReferenceNode(node)) {
    const base = entityNameIdentity(node.typeName);
    const parameters = node.typeArguments?.map(generatedTypeIdentity) ?? [];
    return parameters.length === 0 ? base : `${base}<${parameters.join(",")}>`;
  }
  if (ts.isUnionTypeNode(node)) {
    return node.types.map(generatedTypeIdentity).join("|");
  }
  if (ts.isIntersectionTypeNode(node)) {
    return node.types.map(generatedTypeIdentity).join("&");
  }
  if (ts.isArrayTypeNode(node)) return `${generatedTypeIdentity(node.elementType)}[]`;
  if (ts.isTupleTypeNode(node)) {
    return `[${node.elements.map(generatedTypeIdentity).join(",")}]`;
  }
  if (ts.isParenthesizedTypeNode(node)) {
    return generatedTypeIdentity(node.type);
  }
  if (ts.isLiteralTypeNode(node)) {
    return node.literal.kind === ts.SyntaxKind.NullKeyword
      ? "null"
      : ts.isStringLiteralLike(node.literal)
        ? "string_literal"
        : ts.isNumericLiteral(node.literal)
          ? "number_literal"
          : "literal";
  }
  if (ts.isTypeLiteralNode(node)) {
    const members = generatedTypeMembers(node);
    return `{${members.map((member) =>
      `${member.name}${member.optional ? "?" : ""}:${member.typeIdentity}`
    ).join(",")}}`;
  }
  return `syntax_${node.kind}`;
}

function generatedTypeMembers(
  node: ts.TypeLiteralNode | undefined
): readonly SupabaseGeneratedTypeMember[] {
  if (node === undefined) return [];
  const result: SupabaseGeneratedTypeMember[] = [];
  for (const member of node.members) {
    if (!ts.isPropertySignature(member) || member.name === undefined) continue;
    const name = propertyName(member.name);
    if (name === undefined) continue;
    result.push(Object.freeze({
      name,
      typeIdentity: generatedTypeIdentity(member.type),
      optional: member.questionToken !== undefined
    }));
  }
  return result;
}

function sourceLocation(
  sourceFile: ts.SourceFile,
  node: ts.Node,
  path: string
): SourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart());
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    path,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function databaseMembers(
  statement: ts.Statement
): ts.NodeArray<ts.TypeElement> | undefined {
  if (
    ts.isTypeAliasDeclaration(statement) &&
    statement.name.text === "Database" &&
    ts.isTypeLiteralNode(statement.type)
  ) return statement.type.members;
  return ts.isInterfaceDeclaration(statement) &&
    statement.name.text === "Database"
    ? statement.members
    : undefined;
}

function routineOverloads(member: ts.PropertySignature, file: ts.SourceFile) {
  if (!member.type || !ts.isUnionTypeNode(member.type)) return undefined;
  const branches = [];
  for (const branch of member.type.types) {
    if (!ts.isTypeLiteralNode(branch)) return undefined;
    const args = typeLiteral(membersByName(branch.members).get("Args"));
    if (!args) return undefined;
    const names = generatedTypeMembers(args).map(arg => arg.name).sort(compareCodePoints);
    if (names.length !== args.members.length) return undefined;
    branches.push({argumentNames: names, line: file.getLineAndCharacterOfPosition(branch.getStart(file)).line + 1});
  }
  return branches;
}

function factsFromSource(
  source: SupabaseApplicationSource,
  invalidIdentifier: () => void
): readonly SupabaseGeneratedDatabaseTypeFact[] {
  if (
    !/\.(?:[cm]?tsx?)$/iu.test(source.path) ||
    !/\b(?:type|interface)\s+Database\b/u.test(source.content) ||
    !/\b(?:Tables|Views|Functions|Enums)\b/u.test(source.content)
  ) return [];
  const sourceFile = ts.createSourceFile(
    source.path,
    source.content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const facts: SupabaseGeneratedDatabaseTypeFact[] = [];
  for (const statement of sourceFile.statements) {
    const rootMembers = databaseMembers(statement);
    if (rootMembers === undefined) continue;
    for (const schemaMember of rootMembers) {
      if (!ts.isPropertySignature(schemaMember) || schemaMember.name === undefined) {
        continue;
      }
      const schema = propertyName(schemaMember.name);
      const schemaType = typeLiteral(schemaMember);
      if (schema === undefined || schemaType === undefined || schema.startsWith("__")) {
        continue;
      }
      if (!isAdmittedPostgresIdentifier(schema)) {
        invalidIdentifier();
        continue;
      }
      const families = membersByName(schemaType.members);
      for (const [family, objectKinds] of Object.entries(
        DATABASE_OBJECT_FAMILIES
      )) {
        const familyType = typeLiteral(families.get(family));
        if (familyType === undefined) continue;
        for (const objectMember of familyType.members) {
          if (!ts.isPropertySignature(objectMember) || objectMember.name === undefined) {
            continue;
          }
          const name = propertyName(objectMember.name);
          if (name === undefined) continue;
          if (!isAdmittedPostgresIdentifier(name)) {
            invalidIdentifier();
            continue;
          }
          const objectType = typeLiteral(objectMember);
          const objectMembers = objectType === undefined
            ? new Map<string, ts.TypeElement>()
            : membersByName(objectType.members);
          const fields = family === "Tables"
            ? generatedTypeMembers(typeLiteral(objectMembers.get("Row")))
            : [];
          const columns = fields.filter(field => isAdmittedPostgresIdentifier(field.name));
          if (fields.length !== columns.length) invalidIdentifier();
          const argumentsValue = family === "Functions"
            ? generatedTypeMembers(typeLiteral(objectMembers.get("Args")))
            : [];
          const returnsMember = objectMembers.get("Returns");
          const returnIdentity = family === "Functions" &&
            returnsMember !== undefined &&
            ts.isPropertySignature(returnsMember)
            ? generatedTypeIdentity(returnsMember.type)
            : undefined;
          const overloads = family === "Functions" ? routineOverloads(objectMember, sourceFile) : undefined;
          facts.push(Object.freeze({
            ...(overloads ? {overloads} : {}),
            path: source.path,
            schema,
            name,
            family: family as keyof typeof DATABASE_OBJECT_FAMILIES,
            objectKinds: Object.freeze([...objectKinds]),
            columns: Object.freeze(columns),
            arguments: Object.freeze(argumentsValue),
            ...(returnIdentity === undefined ? {} : { returnIdentity }),
            location: Object.freeze(
              sourceLocation(sourceFile, objectMember.name, source.path)
            )
          }));
        }
      }
    }
  }
  return facts;
}

export function analyzeSupabaseGeneratedDatabaseTypes(
  sources: readonly SupabaseApplicationSource[],
  options: {
    readonly maxSources?: number;
    readonly maxFacts?: number;
  } = {}
): SupabaseGeneratedDatabaseTypeAnalysis {
  const maxSources = options.maxSources ?? DEFAULT_MAX_SOURCES;
  const maxFacts = options.maxFacts ?? DEFAULT_MAX_FACTS;
  if (
    !Number.isSafeInteger(maxSources) || maxSources < 1 ||
    !Number.isSafeInteger(maxFacts) || maxFacts < 1
  ) {
    throw new RangeError(
      "Generated database type limits must be positive safe integers."
    );
  }
  const ordered = [...sources].sort((left, right) =>
    compareCodePoints(left.path, right.path)
  );
  const failures: ParseFailure[] = [];
  const facts: SupabaseGeneratedDatabaseTypeFact[] = [];
  let truncated = ordered.length > maxSources;
  for (const source of ordered.slice(0, maxSources)) {
    let invalid = false;
    for (const fact of factsFromSource(source, () => { invalid = true; })) {
      if (facts.length >= maxFacts) {
        truncated = true;
        break;
      }
      facts.push(fact);
    }
    if (invalid) failures.push({
      path: source.path,
      extractorId: SUPABASE_GENERATED_DATABASE_TYPES_ID,
      message: "A generated schema, object or column name is outside the supported PostgreSQL identifier bounds."
    });
    if (facts.length >= maxFacts) break;
  }
  if (truncated) {
    failures.push({
      path: ".",
      extractorId: SUPABASE_GENERATED_DATABASE_TYPES_ID,
      message: "Generated database type analysis reached a configured bound."
    });
  }
  facts.sort((left, right) => compareCodePoints(
    canonicalDatabaseJson(left as unknown as DatabaseJsonValue),
    canonicalDatabaseJson(right as unknown as DatabaseJsonValue)
  ));
  return Object.freeze({
    facts: Object.freeze(facts),
    parseFailures: Object.freeze(failures),
    truncated
  });
}

export function contributeSupabaseGeneratedDatabaseTypes(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profileId: string,
  databaseObjects: readonly DatabaseGraphObject[],
  analysis: SupabaseGeneratedDatabaseTypeAnalysis,
  sources: readonly SupabaseApplicationSource[] = [],
  bindCatalog = true
): SupabaseGeneratedDatabaseTypeContribution {
  const byPath = new Map<string, SupabaseGeneratedDatabaseTypeFact[]>();
  for (const fact of analysis.facts) {
    const retained = byPath.get(fact.path) ?? [];
    retained.push(fact);
    byPath.set(fact.path, retained);
  }
  let linkedFacts = 0;
  let absent = 0;
  let ambiguous = 0;
  const graph = builder.build();
  const project = workspace.identity.projectId;
  const schemaSymbols = new Map([...byPath.keys()].map(path => {
    const symbol = builder.findEntityByKey(symbolKey(project, path, "Database"));
    return [path, symbol] as const;
  }));
  const schemas = new Map([...schemaSymbols].flatMap(([path, symbol]) =>
    symbol ? [[symbol.id, path] as const] : []));
  const uses = new Map<string, ReturnType<typeof generatedMemberUses>>();
  for (const use of generatedMemberUses(graph, sources, schemas)) {
    const key = JSON.stringify([use.schemaPath, ...use.keys.slice(0, 3)]);
    const list = uses.get(key) ?? [];
    list.push(use);
    uses.set(key, list);
  }
  const applicationQueries = graph.entities.filter((entity) =>
    entity.kind === "query" &&
    typeof entity.attributes.targetName === "string" &&
    typeof entity.attributes.fieldNames === "string"
  );
  for (const [path, facts] of [...byPath].sort(([left], [right]) =>
    compareCodePoints(left, right)
  )) {
    const artifact = builder.addEntity({
      key: [workspace.identity.projectId, "generated-database-types", path].join(":"),
      kind: "generated_artifact",
      name: path,
      attributes: {
        path,
        sourceTruthClass: "SOURCE_GENERATED_TYPE",
        declaredObjectCount: facts.length,
        analysisTruncated: analysis.truncated
      }
    });
    const databaseType = schemaSymbols.get(path);
    const contracts = facts.flatMap((fact): readonly {
      fact: SupabaseGeneratedDatabaseTypeFact;
      matchedObject?: DatabaseGraphObject;
      overloadLine: number;
    }[] => {
      if (!bindCatalog) {
        ambiguous++; recordSite(builder, "supabase_generated_database_types", "SUPABASE_REFERENCE_CONFIDENCE_MAY", fact.location);
        return [{ fact, overloadLine: 0 }];
      }
      const matches = databaseObjects.filter(({ catalog, object }) =>
        catalog.layer === "source_intent" &&
        (
          fact.objectKinds.includes(object.kind) ||
          (fact.family === "Tables" && object.kind === "relation_frontier")
        ) &&
        object.identity.namespace.length === 1 &&
        object.identity.namespace[0] === fact.schema &&
        matchesPostgresRelationName(object.identity.name, fact.name)
      );
      if (!fact.overloads && matches.length === 1)
        return [{fact, matchedObject: matches[0]!, overloadLine: 0}];
      if (!matches.length) { absent++; recordSite(builder, "supabase_generated_database_types", "DB_REFERENCE_TARGET_ABSENT", fact.location); return []; }
      if (!fact.overloads) { ambiguous++; recordSite(builder, "supabase_generated_database_types", "SUPABASE_REFERENCE_CONFIDENCE_MAY", fact.location); return []; }
      // Generated Args are alphabetic; PostgreSQL keeps declaration order.
      // Identical name sets across SQL overloads cannot establish an identity.
      return fact.overloads.flatMap(branch => {
        const candidates = matches.filter(({object}) => {
          const names = object.attributes.argumentNames;
          return Array.isArray(names) && names.every(n => typeof n === "string") &&
            JSON.stringify([...names].sort()) === JSON.stringify(branch.argumentNames);
        });
        if (candidates.length !== 1) { ambiguous++; recordSite(builder, "supabase_generated_database_types", "SUPABASE_REFERENCE_CONFIDENCE_MAY", fact.location); return []; }
        return [{fact, matchedObject: candidates[0]!, overloadLine: branch.line}];
      });
    });
    for (const {fact, matchedObject, overloadLine} of contracts) {
      const publicName = matchedObject?.object.identity.name ??
        redactedPostgresIdentifier(fact.name, "relation") ?? fact.name;
      const redacted = isRedactedPostgresRelation(publicName);
      const sourceEvidence = [{
        kind: matchedObject === undefined ? "extracted" as const : "resolved" as const,
        confidence: "confirmed" as const,
        extractorId: SUPABASE_GENERATED_DATABASE_TYPES_ID,
        extractorVersion: SUPABASE_GENERATED_DATABASE_TYPES_VERSION,
        revision: workspace.identity.revision,
        profile: profileId,
        provenance: "static_source" as const,
        sourceTruthClass: "SOURCE_GENERATED_TYPE" as const,
        validFrom: workspace.identity.generatedAt,
        stale: false,
        location: fact.location,
        detail: matchedObject === undefined
          ? "Generated type member declared in the source. Its database catalog association is unproven."
          : "Generated database type declaration corroborates an existing exact source-catalog identity; it is not deployed verification."
      }];
      if (matchedObject !== undefined) {
        builder.addEdge({
          source: artifact.id,
          target: matchedObject.entity.id,
          relation: "references",
          evidence: sourceEvidence
        });
      }
      const keys = [fact.schema, fact.family, fact.name];
      const memberKey = (keys: readonly string[]) => JSON.stringify([path, ...keys]);
      const addMember = (selection: readonly string[]) => {
        const visible = redacted ? selection.map((key, index) => index === 2 ? publicName : key) : selection;
        return builder.addEntity({
          key: project + ":generated-database-member:" + memberKey(matchedObject ? selection : visible) +
            (overloadLine && matchedObject ? ":" + matchedObject.entity.id : ""),
          kind: "database_object",
          name: "Database" + visible.map(key => "[" + JSON.stringify(key) + "]").join(""),
          attributes: { path, objectKind: "generated_type_member", selector: JSON.stringify(visible),
            ...(overloadLine && matchedObject ? { sqlOverload: matchedObject.entity.name } : {}),
            ...(matchedObject === undefined ? { catalogAssociation: "unproven" } : {}),
            sourceTruthClass: "SOURCE_GENERATED_TYPE" }
        });
      };
      const member = addMember(keys);
      if (matchedObject !== undefined) {
        builder.addEdge({source: member.id, target: matchedObject.entity.id, relation: "references", evidence: sourceEvidence});
      }
      for (const container of [artifact, databaseType]) {
        if (container) builder.addEdge({source: container.id, target: member.id, relation: "contains", evidence: sourceEvidence});
      }
      const consumers = uses.get(memberKey(keys)) ?? [];
      const selectedColumns = new Map<string, Set<typeof member.id>>();
      for (const use of consumers) {
        if (overloadLine && use.queryId && use.queryTarget !== matchedObject?.entity.id) continue;
        let selected = member;
        for (let size = 4; size <= use.keys.length; size++) {
          if ((redacted || matchedObject === undefined) &&
              size >= 5 && isSecretLikePostgresIdentifier(use.keys[4]!)) break;
          const child = addMember(use.keys.slice(0, size));
          builder.addEdge({source: child.id, target: selected.id, relation: "references", evidence: sourceEvidence});
          selected = child;
          if (size === 5 && ["Row", "Insert", "Update"].includes(use.keys[3]!)) {
            const name = use.keys[4]!;
            const fields = selectedColumns.get(name) ?? new Set<typeof member.id>();
            fields.add(selected.id);
            selectedColumns.set(name, fields);
          }
        }
        const owner = use.owner && builder.findEntityByKey(symbolKey(project, use.location.path, use.owner));
        const source = use.queryId || (owner || builder.findEntityByKey(fileKey(project, use.location.path)))?.id;
        if (source) builder.addEdge({source, target: selected.id, relation: "references",
          evidence: [{...sourceEvidence[0]!, sourceTruthClass: "SOURCE_APPLICATION_REFERENCE", location: use.location,
            detail: "Application selects this concrete member of the resolved generated Database type."}]});
      }
      if (matchedObject === undefined) continue;
      for (const column of fact.columns) {
        if (redacted && isSecretLikePostgresIdentifier(column.name)) continue;
        const columnMatches = databaseObjects.filter(({ catalog, object }) =>
          catalog.layer === "source_intent" &&
          object.kind === "column" &&
          object.identity.namespace[0] === fact.schema &&
          object.identity.name === column.name &&
          object.references.some((reference) =>
            ["table", "relation_frontier"].includes(reference.target.kind) &&
            reference.target.identity.namespace[0] === fact.schema &&
            reference.target.identity.name === publicName
          )
        );
        if (columnMatches.length > 1) {
          ambiguous++; recordSite(builder, "supabase_generated_database_types", "SUPABASE_REFERENCE_CONFIDENCE_MAY", fact.location);
          continue;
        }
        const columnEntity = builder.addEntity({
          key: [
            workspace.identity.projectId,
            "generated-database-column-contract",
            fact.schema,
            publicName,
            column.name
          ].join(":"),
          kind: "database_object",
          name: `${fact.schema}.${publicName}.${column.name}`,
          attributes: {
            catalogIdentity:
              `postgresql://${fact.schema}/table/${publicName}/column/${column.name}`,
            objectKind: "generated_column_contract",
            tableSchema: fact.schema,
            tableName: publicName,
            columnName: column.name,
            generatedTypeIdentity: column.typeIdentity,
            optional: column.optional,
            sourceTruthClass: "SOURCE_GENERATED_TYPE",
            deployedTruthClaimed: false,
            path
          }
        });
        builder.addEdge({
          source: matchedObject.entity.id,
          target: columnEntity.id,
          relation: "contains",
          evidence: sourceEvidence
        });
        builder.addEdge({
          source: artifact.id,
          target: columnEntity.id,
          relation: "references",
          evidence: sourceEvidence
        });
        if (columnMatches[0] !== undefined) {
          builder.addEdge({
            source: columnEntity.id,
            target: columnMatches[0].entity.id,
            relation: "references",
            evidence: sourceEvidence
          });
        }
        if (databaseType !== undefined) {
          builder.addEdge({
            source: databaseType.id,
            target: columnEntity.id,
            relation: "contains",
            evidence: sourceEvidence
          });
        }
        for (const selector of selectedColumns.get(column.name) ?? []) {
          builder.addEdge({source: selector, target: columnEntity.id, relation: "references", evidence: sourceEvidence});
        }
        for (const query of applicationQueries) {
          if (
            (query.attributes.targetName !== fact.name && query.attributes.targetName !== publicName) ||
            (query.attributes.targetSchema ?? "public") !== fact.schema
          ) continue;
          let fieldNames: unknown;
          try {
            fieldNames = JSON.parse(query.attributes.fieldNames as string);
          } catch {
            continue;
          }
          if (!Array.isArray(fieldNames) || !fieldNames.includes(column.name)) {
            continue;
          }
          const operation = query.attributes.operation;
          builder.addEdge({
            source: query.id,
            target: columnEntity.id,
            relation: operation === "reads" || operation === "writes"
              ? operation
              : "references",
            evidence: sourceEvidence
          });
        }
      }
      linkedFacts += 1;
    }
  }
  const diagnostics: RelationDiagnosticAggregate[] = [];
  const aggregate = (
    primaryReason: "DB_REFERENCE_TARGET_ABSENT" |
      "SUPABASE_REFERENCE_CONFIDENCE_MAY",
    count: number,
    outcome: "target_absent" | "unresolved"
  ): void => {
    if (count === 0) return;
    diagnostics.push(Object.freeze({
      primaryReason,
      count,
      facets: Object.freeze({
        referenceFamily: "database_reference" as const,
        originClass: "generated_input" as const,
        languageFileFamily: "typescript_javascript" as const,
        supportedBoundaryClass: "declared_partial" as const,
        resolutionOutcome: outcome,
        completenessImpact: "blocks_complete" as const,
        safeLocationClass: "declaration" as const,
        boundsState: analysis.truncated
          ? "analysis_truncated" as const
          : "within_bounds" as const
      })
    }));
  };
  aggregate("DB_REFERENCE_TARGET_ABSENT", absent, "target_absent");
  aggregate("SUPABASE_REFERENCE_CONFIDENCE_MAY", ambiguous, "unresolved");
  return Object.freeze({
    linkedFacts,
    unresolvedFacts: absent + ambiguous,
    relationDiagnostics: Object.freeze(diagnostics)
  });
}

export function supabaseGeneratedDatabaseTypeCoverage(
  analysis: SupabaseGeneratedDatabaseTypeAnalysis,
  bindCatalog = true
): ExtractorCoverage {
  const associationUnproven = !bindCatalog && analysis.facts.length > 0;
  return Object.freeze({
    extractorId: SUPABASE_GENERATED_DATABASE_TYPES_ID,
    extractorVersion: SUPABASE_GENERATED_DATABASE_TYPES_VERSION,
    subject:
      "Generated Supabase Database declarations corroborating exact source-catalog identities",
    status: analysis.truncated || associationUnproven ? "partial" : "supported",
    detail: analysis.truncated
      ? "Generated database type analysis reached a configured bound."
      : associationUnproven
        ? "Generated type declarations are indexed with no proven catalog association."
        : "Generated type evidence remains source corroboration and never deployed truth."
  });
}
