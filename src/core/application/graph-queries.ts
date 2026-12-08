import path from "node:path";

import type {
  AnalysisScope,
  CompletenessReport,
  DependencyEdge,
  EntityId,
  EntityKind,
  GraphEntity,
  ImpactResult,
  RelationKind,
  TraversalReport
} from "../domain/index.js";
import { evaluateCompleteness } from "./evaluate-completeness.js";
import type { AtlasIndex } from "./atlas-engine.js";
import {
  classifyActiveApplicationReachability,
  staticEvidenceConfidence,
  type ActiveReachabilityClass,
  type ActiveReachabilityReceipt,
  type StaticReachabilityCertainty
} from "./active-reachability.js";
import { stableId } from "../infrastructure/hash.js";
import {
  isTraversalEligibleEdge,
  traverseBoundedSimplePaths,
  type TraversalDirection
} from "./bounded-graph-traversal.js";
import {
  findGraphEntityById,
  getGraphEntityQueryIndex,
  getIncidentGraphEdges
} from "./graph-query-index.js";

export interface ExplainResult {
  readonly entity: GraphEntity;
  readonly incoming: readonly DependencyEdge[];
  readonly outgoing: readonly DependencyEdge[];
  readonly traversal: TraversalReport;
  readonly scope: AnalysisScope;
  readonly completeness: CompletenessReport;
}

export interface PathResult {
  readonly from: string;
  readonly to: string;
  readonly found: boolean;
  readonly entities: readonly EntityId[];
  readonly edges: readonly DependencyEdge[];
  readonly traversal: TraversalReport;
  readonly scope: AnalysisScope;
  readonly completeness: CompletenessReport;
  readonly receipt?: {
    readonly status: "matched" | "no_match" | "bounded";
    readonly missingStep?: {
      readonly kind: "source" | "required_intermediate" | "required_relation" | "target";
      readonly value: string;
      readonly afterEntityId?: EntityId;
    };
  };
  readonly pathContract: ApplicationDatabasePathContract;
}

export type ApplicationDatabasePathStatus =
  | "PATH_MATCHED"
  | "PATH_PARTIAL_WITH_EXACT_MISSING_HOP"
  | "PATH_UNSUPPORTED_WITH_EXACT_REASON"
  | "PATH_AMBIGUOUS_WITH_CANDIDATES";

export interface PathEndpointCandidate {
  readonly entityId: EntityId;
  readonly identity: string;
  readonly kind: EntityKind;
  readonly name: string;
  readonly path?: string;
  readonly activeReachability: ActiveReachabilityReceipt;
}

export interface OrderedPathNode extends PathEndpointCandidate {}

export interface OrderedPathEdge {
  readonly edgeId: string;
  readonly source: EntityId;
  readonly target: EntityId;
  readonly relation: RelationKind;
  readonly direction: "forward" | "reverse";
  readonly certainty: StaticReachabilityCertainty;
  readonly evidenceIdentities: readonly string[];
}

export interface ApplicationDatabasePathContract {
  readonly schemaVersion: "impact-atlas.application-database-path.v1";
  readonly status: ApplicationDatabasePathStatus;
  readonly requestedStart: string;
  readonly requestedEnd: string;
  readonly start?: PathEndpointCandidate;
  readonly end?: PathEndpointCandidate;
  readonly candidates: readonly PathEndpointCandidate[];
  readonly orderedNodes: readonly OrderedPathNode[];
  readonly orderedEdges: readonly OrderedPathEdge[];
  readonly direction: "forward" | "reverse";
  readonly certainty: StaticReachabilityCertainty;
  readonly evidenceIdentity: string;
  readonly activeReachabilityClass: ActiveReachabilityClass;
  readonly queryBounds: {
    readonly maxDepth: number;
    readonly maxResults: number;
    readonly stateBudget: number;
  };
  readonly truncation: {
    readonly truncated: boolean;
    readonly reason: "NONE" | "DEPTH_LIMIT" | "STATE_BUDGET" | "NODE_LIMIT";
  };
  readonly frontier: readonly {
    readonly entityId: EntityId;
    readonly depth: number;
    readonly candidateEdgeIds: readonly string[];
  }[];
  readonly exactStopReason: string;
  readonly runtimeExecutionClaimed: false;
}

export interface PathConstraints {
  readonly direction?: "forward" | "reverse" | undefined;
  readonly requiredIntermediates?: readonly string[] | undefined;
  readonly allowedRelations?: readonly RelationKind[] | undefined;
  readonly requiredRelations?: readonly RelationKind[] | undefined;
  readonly startKind?: EntityKind | undefined;
  readonly endKind?: EntityKind | undefined;
  readonly mustIncludeSymbol?: string | undefined;
  readonly excludedPathPrefixes?: readonly string[] | undefined;
  readonly preferCallable?: boolean | undefined;
}

function withTruncation(
  scope: AnalysisScope,
  truncated: boolean
): AnalysisScope {
  const result = scope.truncated || truncated;
  return result === scope.truncated
    ? scope
    : { ...scope, truncated: result };
}

function edgeMatchesProfiles(
  edge: DependencyEdge,
  profiles: ReadonlySet<string>
): boolean {
  return edge.evidence.some((item) => profiles.has(item.profile));
}

function normalizePostgresqlRoutine(name: string): string {
  const start = name.indexOf("(");
  if (start < 0 || !name.endsWith(")")) return name;
  return name.slice(0, start) + name.slice(start).replace(
    /"(?:""|[^"])*"|([(,]\s*)(timestamptz|timetz)(?=\s*(?:\[|[,)]))/giu,
    (match, prefix: string | undefined, alias: string | undefined) =>
      prefix === undefined || alias === undefined ? match :
        prefix + (alias.toLowerCase() === "timestamptz" ? "timestamp with time zone" : "time with time zone")
  );
}

const postgresSelectorIdentifier = String.raw`(?:"(?:[^"\u0000-\u001f\u007f]|"")+"|[\p{ID_Start}_][\p{ID_Continue}$]*)`;
const postgresMemberSelector = new RegExp(
  `^(${postgresSelectorIdentifier})\\.(${postgresSelectorIdentifier})\\.(${postgresSelectorIdentifier})$`, "u"
);

function postgresSelectorName(identifier: string): string {
  return identifier.startsWith('"')
    ? identifier.slice(1, -1).replaceAll('""', '"')
    : identifier.replace(/[A-Z]/gu, (character) => character.toLowerCase());
}

function qualifiedDatabaseMemberCandidates(
  index: AtlasIndex,
  reference: string,
  expectedKind?: string
): readonly GraphEntity[] {
  const selector = postgresMemberSelector.exec(reference);
  if (selector === null) return [];
  const schema = postgresSelectorName(selector[1]!);
  const table = postgresSelectorName(selector[2]!);
  const member = postgresSelectorName(selector[3]!);
  const source = sourceDatabaseMemberCandidates(index, schema, table, member, expectedKind);
  if (expectedKind !== undefined) return source;
  const canonicalColumn = `postgresql://${schema}/table/${table}/column/${member}`;
  const generated = (getGraphEntityQueryIndex(index.graph).entitiesByName.get(`${schema}.${table}.${member}`) ?? [])
    .filter((entity) => entity.kind === "database_object" &&
      entity.attributes.objectKind === "generated_column_contract" &&
      entity.attributes.catalogIdentity === canonicalColumn);
  return [...source, ...generated];
}

function sourceDatabaseMemberCandidates(
  index: AtlasIndex,
  schema: string,
  table: string,
  member: string,
  expectedKind?: string
): readonly GraphEntity[] {
  const candidates = getGraphEntityQueryIndex(index.graph).entitiesByName.get(`${schema}.${member}`) ?? [];
  return candidates.filter((entity) => {
    const attributes = entity.attributes;
    if (entity.kind !== "database_object" || attributes.layer !== "source_intent" ||
      (attributes.objectKind !== "column" && attributes.objectKind !== "constraint") ||
      (expectedKind !== undefined && attributes.objectKind !== expectedKind) ||
      typeof attributes.databaseAttributes !== "string") return false;
    try {
      const metadata = JSON.parse(attributes.databaseAttributes) as {
        tableName?: unknown;
        tableSchema?: unknown;
      } | null;
      return metadata !== null && metadata.tableSchema === schema && metadata.tableName === table;
    } catch {
      return false;
    }
  });
}

function databaseReferenceCandidates(
  index: AtlasIndex,
  reference: string,
  match: RegExpExecArray
): readonly GraphEntity[] {
  const canonical = index.graph.entities.filter((entity) =>
    entity.kind === "database_object" && entity.attributes.catalogIdentity === reference
  );
  if (canonical.length > 0) {
    const receipt = uniqueCatalogReceipt(canonical);
    return receipt === undefined ? canonical : [receipt];
  }

  const schema = match[1]!;
  const objectKind = match[2]!;
  const terminal = match[3]!;
  const qualified = `${schema}.${terminal}`;
  if (objectKind === "table") {
    const member = /^([^/]+)\/column\/([^/]+)$/u.exec(terminal);
    if (member !== null) {
      return sourceDatabaseMemberCandidates(index, schema, member[1]!, member[2]!, "column");
    }
  }
  const routine = objectKind === "function" || objectKind === "procedure" ||
    objectKind === "routine" || objectKind === "aggregate";
  const target = routine ? normalizePostgresqlRoutine(qualified) : qualified;
  const exact = index.graph.entities.filter((entity) =>
    entity.kind === "database_object" &&
    entity.attributes.objectKind === objectKind &&
    (routine ? normalizePostgresqlRoutine(entity.name) : entity.name) === target
  );
  if (objectKind === "column" || objectKind === "constraint") {
    return [...new Map([...exact, ...qualifiedDatabaseMemberCandidates(index, qualified, objectKind)]
      .map((entity) => [entity.id, entity])).values()];
  }
  if (exact.length > 0) return exact;
  if (objectKind === "trigger" || objectKind === "policy") {
    const relationQualified = index.graph.entities.filter((entity) =>
      entity.kind === "database_object" &&
      entity.attributes.objectKind === objectKind &&
      entity.name.startsWith(`${schema}.`) && entity.name.endsWith(`.${terminal}`)
    );
    if (relationQualified.length > 0) return relationQualified;
  }
  if (objectKind !== "table") return exact;
  return index.graph.entities.filter((entity) =>
    entity.kind === "database_object" &&
    entity.attributes.objectKind === "relation_frontier" &&
    entity.name === `${schema}.${terminal}`
  );
}

function unqualifiedSourceIndexCandidates(
  index: AtlasIndex,
  reference: string
): readonly GraphEntity[] {
  if (!/^[A-Za-z_][A-Za-z0-9_$]{0,255}$/u.test(reference)) return [];
  return index.graph.entities.filter((entity) =>
    entity.kind === "database_object" &&
    entity.attributes.objectKind === "index" &&
    typeof entity.attributes.sourceCatalogIdentity === "string" &&
    entity.attributes.sourceCatalogIdentity.endsWith(`/index/${reference}`)
  );
}

function uniqueCatalogReceipt(
  entities: readonly GraphEntity[]
): GraphEntity | undefined {
  const receipts = entities.filter((entity) =>
    entity.attributes.objectKind === "catalog_receipt"
  );
  return receipts.length === 1 ? receipts[0] : undefined;
}

export class EntityNotFoundError extends Error {}

export class AmbiguousEntityReference extends Error {
  readonly candidates: readonly GraphEntity[];

  constructor(matches: readonly GraphEntity[]) {
    const candidates = [...matches].sort((a, b) => a.id.localeCompare(b.id)).slice(0, 16);
    super(`Entity reference is ambiguous; use an entity ID. Candidates: ${candidates.map(e => e.id).join(", ")}.`);
    this.candidates = candidates;
  }
}

export function resolveEntityReference(
  index: AtlasIndex,
  reference: string
): GraphEntity {
  if (
    reference.trim() === "" ||
    reference.length > 4_096 ||
    /[\u0000-\u001f\u007f]/u.test(reference)
  ) {
    throw new Error("Entity reference is invalid.");
  }
  const identityReference = reference.startsWith("source://")
    ? reference.slice("source://".length)
    : reference;
  const pathCandidate = identityReference.replaceAll("\\", "/");
  const normalizedCandidate = path.posix.normalize(pathCandidate);
  if (
    path.posix.isAbsolute(pathCandidate) ||
    path.win32.isAbsolute(reference) ||
    normalizedCandidate === ".." ||
    normalizedCandidate.startsWith("../")
  ) {
    throw new Error("Entity reference is outside the workspace boundary.");
  }

  const exactId = reference.startsWith("entity:") ? findGraphEntityById(index.graph, reference as EntityId) : undefined;
  if (exactId !== undefined) {
    return exactId;
  }

  const databaseMatch = /^postgresql:\/\/([^/]+)\/([^/]+)\/(.+)$/u.exec(reference);
  if (databaseMatch !== null) {
    const matches = databaseReferenceCandidates(index, reference, databaseMatch);
    if (matches.length === 1) return matches[0] as GraphEntity;
    if (matches.length > 1) {
      throw new AmbiguousEntityReference(matches);
    }
  }

  const normalized = identityReference.replaceAll("\\", "/")
    .replace(/^\.\//, "");
  const queryIndex = getGraphEntityQueryIndex(index.graph);
  const symbolSeparator = normalized.lastIndexOf("#");
  if (symbolSeparator > 0 && symbolSeparator < normalized.length - 1) {
    const symbolPath = normalized.slice(0, symbolSeparator);
    const symbolName = normalized.slice(symbolSeparator + 1);
    const symbolMatches = (queryIndex.entitiesByPath.get(symbolPath) ?? [])
      .filter((entity) => {
      if (entity.kind !== "symbol" || entity.attributes.path !== symbolPath) {
        return false;
      }
      if (entity.name === symbolName) return true;
      if (typeof entity.attributes.exportedNames !== "string") return false;
      try {
        const aliases = JSON.parse(entity.attributes.exportedNames) as unknown;
        return Array.isArray(aliases) && aliases.includes(symbolName);
      } catch {
        return false;
      }
      });
    if (symbolMatches.length === 1) {
      return symbolMatches[0] as GraphEntity;
    }
    if (symbolMatches.length > 1) throw new AmbiguousEntityReference(symbolMatches);
  }
  const pathMatches = (queryIndex.entitiesByPath.get(normalized) ?? []).filter(
    (entity) => entity.attributes.path === normalized && entity.kind === "file"
  );
  if (pathMatches.length === 1) {
    return pathMatches[0] as GraphEntity;
  }

  const nameMatches = [
    ...(queryIndex.entitiesByName.get(reference) ?? []),
    ...unqualifiedSourceIndexCandidates(index, reference),
    ...qualifiedDatabaseMemberCandidates(index, reference)
  ].filter((entity, candidateIndex, candidates) =>
    candidates.findIndex((candidate) => candidate.id === entity.id) ===
      candidateIndex
  );
  if (nameMatches.length === 1) {
    return nameMatches[0] as GraphEntity;
  }
  if (nameMatches.length > 1 || pathMatches.length > 1) {
    const candidates = [...new Map(
      [...pathMatches, ...nameMatches].map((entity) => [entity.id, entity])
    ).values()];
    throw new AmbiguousEntityReference(candidates);
  }

  throw new EntityNotFoundError(`No indexed entity matches "${reference}".`);
}

interface PathEndpointResolution {
  readonly entity?: GraphEntity;
  readonly candidates: readonly GraphEntity[];
  readonly reason?: "NOT_INDEXED" | "AMBIGUOUS";
}

function pathEndpoint(
  index: AtlasIndex,
  reference: string,
  kind: EntityKind | undefined,
  preferCallable: boolean
): PathEndpointResolution {
  const sourceReference = reference.startsWith("source://")
    ? reference.slice("source://".length)
    : reference;
  const normalized = sourceReference.replaceAll("\\", "/").replace(/^\.\//, "");
  const separator = normalized.lastIndexOf("#");
  const symbolPath = separator > 0 ? normalized.slice(0, separator) : undefined;
  const symbolName = separator > 0 ? normalized.slice(separator + 1) : undefined;
  const databaseMatch = /^postgresql:\/\/([^/]+)\/([^/]+)\/(.+)$/u
    .exec(reference);
  const sourceCandidateIds = new Set(
    databaseMatch === null
      ? [
          ...unqualifiedSourceIndexCandidates(index, reference),
          ...qualifiedDatabaseMemberCandidates(index, reference)
        ].map((entity) => entity.id)
      : []
  );
  if (separator < 0 && databaseMatch === null && kind === undefined &&
    !preferCallable) {
    const file = index.graph.entities.find((entity) =>
      entity.kind === "file" && entity.attributes.path === normalized
    );
    if (file !== undefined) return { entity: file, candidates: [file] };
  }
  const candidates = (databaseMatch === null
    ? index.graph.entities.filter((entity) => {
    if (entity.id === reference || entity.name === reference) return true;
    if (sourceCandidateIds.has(entity.id)) return true;
    if (entity.attributes.path === normalized) return true;
    if (symbolPath !== undefined && entity.attributes.path === symbolPath) {
      if (entity.kind === "route") {
        return entity.attributes.method === symbolName;
      }
      if (entity.kind === "symbol") {
        if (entity.name === symbolName) return true;
        if (typeof entity.attributes.exportedNames !== "string") return false;
        try {
          const aliases = JSON.parse(entity.attributes.exportedNames) as unknown;
          return Array.isArray(aliases) && aliases.includes(symbolName);
        } catch {
          return false;
        }
      }
    }
    return false;
  })
    : databaseReferenceCandidates(index, reference, databaseMatch))
    .filter((entity) => kind === undefined || entity.kind === kind);
  const callable = preferCallable
    ? candidates.filter((entity) =>
        entity.kind === "route" ||
        entity.kind === "api_operation" ||
        (entity.kind === "symbol" && entity.attributes.exported === true)
      )
    : candidates;
  const selected = callable.length > 0 ? callable : candidates;
  if (preferCallable) {
    for (const preferredKind of ["route", "api_operation", "symbol"] as const) {
      const preferred = selected.filter((entity) => entity.kind === preferredKind);
      if (preferred.length === 1) {
        return { entity: preferred[0] as GraphEntity, candidates: preferred };
      }
      if (preferred.length > 1) break;
    }
  }
  if (selected.length === 1) {
    return { entity: selected[0] as GraphEntity, candidates: selected };
  }
  if (selected.length === 0) {
    return { candidates: [], reason: "NOT_INDEXED" };
  }
  return {
    candidates: selected.slice(0, 16).sort((left, right) =>
      left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    ),
    reason: "AMBIGUOUS"
  };
}

function validatePathConstraints(constraints: PathConstraints): void {
  const bounded = [
    constraints.requiredIntermediates,
    constraints.allowedRelations,
    constraints.requiredRelations,
    constraints.excludedPathPrefixes
  ];
  if (bounded.some((items) => items !== undefined && items.length > 32)) {
    throw new Error("Path constraint arrays may contain at most 32 items.");
  }
  if (constraints.allowedRelations?.length === 0) {
    throw new Error("allowedRelations must not be empty when provided.");
  }
  for (const prefix of constraints.excludedPathPrefixes ?? []) {
    const normalized = prefix.replaceAll("\\", "/");
    if (
      normalized.length === 0 ||
      path.posix.isAbsolute(normalized) ||
      path.win32.isAbsolute(prefix) ||
      normalized.split("/").includes("..")
    ) {
      throw new Error("Excluded path prefixes must be workspace-relative.");
    }
  }
}

export function impactQuery(
  index: AtlasIndex,
  references: readonly string[],
  maxDepth = 5,
  maxResults = 500,
  direction: TraversalDirection = "reverse",
  maxNodes = maxResults,
  maxPaths = Math.min(maxResults, 100)
): ImpactResult {
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 100) {
    throw new Error("maxDepth must be an integer between 0 and 100.");
  }
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10_000) {
    throw new Error("maxResults must be an integer between 1 and 10000.");
  }
  if (direction !== "forward" && direction !== "reverse") {
    throw new Error('direction must be either "forward" or "reverse".');
  }
  if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 5_000) {
    throw new Error("maxNodes must be an integer between 1 and 5000.");
  }
  if (!Number.isInteger(maxPaths) || maxPaths < 1 || maxPaths > 500) {
    throw new Error("maxPaths must be an integer between 1 and 500.");
  }
  if (references.length === 0) {
    throw new Error("At least one changed path or entity is required.");
  }

  const selected = references.map((reference) =>
    resolveEntityReference(index, reference)
  );
  const changed = new Set<EntityId>();
  for (const entity of selected) {
    changed.add(entity.id);
    if (entity.kind === "file") {
      const related = typeof entity.attributes.path === "string"
        ? getGraphEntityQueryIndex(index.graph).entitiesByPath.get(
            entity.attributes.path
          ) ?? []
        : [];
      for (const candidate of related) {
        if (
          candidate.kind !== "file" &&
          candidate.attributes.path === entity.attributes.path
        ) {
          changed.add(candidate.id);
        }
      }
    }
  }

  const traversed = traverseBoundedSimplePaths(
    index.graph,
    index.scope,
    [...changed],
    { direction, maxDepth, maxResults, maxNodes, maxPaths, distinctEntities: true }
  );
  const scope = withTruncation(index.scope, traversed.report.truncated);
  const impactedEntities = traversed.reachedEntities
    .filter((entityId) => !changed.has(entityId))
    .sort();
  const affectedFiles = new Set<string>();
  const evidenceLocations = new Set<string>();
  for (const edge of traversed.traversedEdges) {
    if (edge.relation === "contains") continue;
    for (const { location } of edge.evidence) {
      if (location) evidenceLocations.add(JSON.stringify([location.path, location.startLine, location.startColumn]));
    }
  }
  let entitiesWithoutFile = 0;
  for (const id of impactedEntities) {
    const file = findGraphEntityById(index.graph, id)?.attributes.path;
    if (typeof file === "string" && file.length > 0) affectedFiles.add(file);
    else entitiesWithoutFile++;
  }

  return {
    changedEntities: [...changed].sort(),
    summary: { affectedEntities: impactedEntities.length, affectedFiles: affectedFiles.size,
      evidenceLocations: evidenceLocations.size, entitiesWithoutFile, fileExamples: [...affectedFiles].sort().slice(0, 20) },
    impactedEntities,
    traversedEdges: traversed.traversedEdges,
    traversal: traversed.report,
    scope,
    completeness: evaluateCompleteness(scope)
  };
}

export function explainQuery(
  index: AtlasIndex,
  reference: string,
  maxEdges = 200
): ExplainResult {
  if (!Number.isInteger(maxEdges) || maxEdges < 1 || maxEdges > 10_000) {
    throw new Error("maxEdges must be an integer between 1 and 10000.");
  }
  const entity = resolveEntityReference(index, reference);
  const profiles = new Set(index.scope.profiles);
  const incident = getIncidentGraphEdges(index.graph, entity.id);
  const incomingAll = incident.incoming.filter(
    (edge) =>
      edge.target === entity.id && edgeMatchesProfiles(edge, profiles)
  );
  const outgoingAll = incident.outgoing.filter(
    (edge) =>
      edge.source === entity.id && edgeMatchesProfiles(edge, profiles)
  );
  const truncated = incomingAll.length + outgoingAll.length > maxEdges;
  const incoming = incomingAll.slice(0, maxEdges);
  const outgoing = outgoingAll.slice(
    0,
    Math.max(0, maxEdges - incoming.length)
  );
  const scope = withTruncation(index.scope, truncated);

  return {
    entity,
    incoming,
    outgoing,
    traversal: {
      maxDepth: 1,
      maxResults: maxEdges,
      reachedDepth: 1,
      resultCount: incoming.length + outgoing.length,
      truncated
    },
    scope,
    completeness: evaluateCompleteness(scope)
  };
}

function canonicalPathIdentity(entity: GraphEntity): string {
  const entityPath = typeof entity.attributes.path === "string"
    ? entity.attributes.path.replaceAll("\\", "/")
    : undefined;
  if (entity.kind === "database_object") {
    if (typeof entity.attributes.catalogIdentity === "string") {
      return entity.attributes.catalogIdentity;
    }
    const separator = entity.name.indexOf(".");
    const namespace = separator < 0 ? "public" : entity.name.slice(0, separator);
    const terminal = separator < 0 ? entity.name : entity.name.slice(separator + 1);
    const objectKind = typeof entity.attributes.objectKind === "string"
      ? entity.attributes.objectKind
      : "object";
    return `postgresql://${namespace}/${objectKind}/${terminal}`;
  }
  if (entityPath !== undefined) {
    if (entity.kind === "route" && typeof entity.attributes.method === "string") {
      return `source://${entityPath}#${entity.attributes.method}`;
    }
    if (entity.kind === "symbol") {
      let alias = entity.name;
      if (typeof entity.attributes.exportedNames === "string") {
        try {
          const aliases = JSON.parse(entity.attributes.exportedNames) as unknown;
          if (Array.isArray(aliases) && aliases.includes("default")) alias = "default";
        } catch {
          // The entity remains addressable by its declared symbol name.
        }
      }
      return `source://${entityPath}#${alias}`;
    }
    return `source://${entityPath}`;
  }
  return entity.id;
}

function endpointCandidate(
  entity: GraphEntity,
  reachability: ReadonlyMap<EntityId, ActiveReachabilityReceipt>
): PathEndpointCandidate {
  const pathValue = typeof entity.attributes.path === "string"
    ? entity.attributes.path
    : undefined;
  return {
    entityId: entity.id,
    identity: canonicalPathIdentity(entity),
    kind: entity.kind,
    name: entity.name,
    ...(pathValue === undefined ? {} : { path: pathValue }),
    activeReachability: reachability.get(entity.id) ?? {
      schemaVersion: "impact-atlas.active-reachability.v1",
      classification: "UNKNOWN",
      certainty: "unknown",
      rootEntityIds: [],
      rootEntityIdsTruncated: false,
      sourceTruthClass: "SOURCE_STATIC_DERIVATION",
      runtimeExecutionClaimed: false
    }
  };
}

function edgeEvidenceIdentities(edge: DependencyEdge, profile: string): readonly string[] {
  return edge.evidence.filter((item) => item.profile === profile).map((item) => stableId(
    "path-evidence",
    JSON.stringify({
      confidence: item.confidence,
      extractorId: item.extractorId,
      extractorVersion: item.extractorVersion,
      kind: item.kind,
      location: item.location ?? null,
      profile: item.profile,
      provenance: item.provenance,
      revision: item.revision,
      sourceTruthClass: item.sourceTruthClass ?? null,
      stale: item.stale
    })
  )).sort();
}

function edgeStaticCertainty(edge: DependencyEdge, profile: string): StaticReachabilityCertainty {
  if (edge.evidence.some((item) =>
    item.profile === profile && staticEvidenceConfidence(item.confidence, item.extractorId) === "confirmed"
  )) return "confirmed";
  if (edge.evidence.some((item) =>
    item.profile === profile && staticEvidenceConfidence(item.confidence, item.extractorId) === "may"
  )) return "may";
  return "unknown";
}

function pathStaticCertainty(
  edges: readonly DependencyEdge[],
  profile: string
): StaticReachabilityCertainty {
  if (edges.length === 0) return "unknown";
  const values = edges.map((edge) => edgeStaticCertainty(edge, profile));
  return values.includes("unknown")
    ? "unknown"
    : values.includes("may")
      ? "may"
      : "confirmed";
}

function orderedPathEdges(
  edges: readonly DependencyEdge[],
  direction: "forward" | "reverse",
  profile: string
): readonly OrderedPathEdge[] {
  return edges.map((edge) => ({
    edgeId: edge.id,
    source: direction === "forward" ? edge.source : edge.target,
    target: direction === "forward" ? edge.target : edge.source,
    relation: edge.relation,
    direction,
    certainty: edgeStaticCertainty(edge, profile),
    evidenceIdentities: edgeEvidenceIdentities(edge, profile)
  }));
}

function pathEvidenceIdentity(
  requestedStart: string,
  requestedEnd: string,
  direction: "forward" | "reverse",
  edges: readonly DependencyEdge[]
): string {
  return stableId("application-database-path", JSON.stringify({
    direction,
    edgeIds: edges.map((edge) => edge.id),
    requestedEnd,
    requestedStart
  }));
}

export function pathQuery(
  index: AtlasIndex,
  fromReference: string,
  toReference: string,
  maxDepth = 10,
  maxResults = 500,
  constraints: PathConstraints = {},
  maxNodes?: number
): PathResult {
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 100) {
    throw new Error("maxDepth must be an integer between 0 and 100.");
  }
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10_000) {
    throw new Error("maxResults must be an integer between 1 and 10000.");
  }
  if (maxNodes !== undefined && (!Number.isInteger(maxNodes) || maxNodes < 1))
    throw new RangeError("maxNodes must be a positive integer.");
  validatePathConstraints(constraints);
  const direction = constraints.direction ?? "forward";
  const reachability = classifyActiveApplicationReachability(
    index.graph,
    index.scope.profiles
  );
  const fromResolution = pathEndpoint(
    index,
    fromReference,
    constraints.startKind,
    constraints.preferCallable === true
  );
  const toResolution = pathEndpoint(
    index,
    toReference,
    constraints.endKind,
    false
  );
  const earlyResult = (
    status: ApplicationDatabasePathStatus,
    exactStopReason: string,
    missingStep: NonNullable<NonNullable<PathResult["receipt"]>["missingStep"]>,
    candidates: readonly GraphEntity[] = []
  ): PathResult => {
    const scope = withTruncation(index.scope, false);
    const candidateReceipts = candidates.map((entity) =>
      endpointCandidate(entity, reachability)
    );
    const activeClass = fromResolution.entity === undefined
      ? "UNKNOWN"
      : reachability.get(fromResolution.entity.id)?.classification ?? "UNKNOWN";
    return {
      from: fromResolution.entity?.id ?? fromReference,
      to: toResolution.entity?.id ?? toReference,
      found: false,
      entities: [],
      edges: [],
      traversal: {
        maxDepth,
        maxResults,
        reachedDepth: 0,
        resultCount: 0,
        truncated: false
      },
      scope,
      completeness: evaluateCompleteness(scope),
      receipt: {
        status: "no_match",
        missingStep
      },
      pathContract: {
        schemaVersion: "impact-atlas.application-database-path.v1",
        status,
        requestedStart: fromReference,
        requestedEnd: toReference,
        ...(fromResolution.entity === undefined
          ? {}
          : { start: endpointCandidate(fromResolution.entity, reachability) }),
        ...(toResolution.entity === undefined
          ? {}
          : { end: endpointCandidate(toResolution.entity, reachability) }),
        candidates: candidateReceipts,
        orderedNodes: [],
        orderedEdges: [],
        direction,
        certainty: "unknown",
        evidenceIdentity: pathEvidenceIdentity(
          fromReference,
          toReference,
          direction,
          []
        ),
        activeReachabilityClass: activeClass,
        queryBounds: {
          maxDepth,
          maxResults,
          stateBudget: maxResults * Math.max(1, maxDepth + 1)
        },
        truncation: { truncated: false, reason: "NONE" },
        frontier: [],
        exactStopReason,
        runtimeExecutionClaimed: false
      }
    };
  };
  if (fromResolution.entity === undefined || toResolution.entity === undefined) {
    const startUnresolved = fromResolution.entity === undefined;
    const endpoint = startUnresolved ? fromResolution : toResolution;
    const ambiguous = endpoint.reason === "AMBIGUOUS";
    return earlyResult(
      ambiguous ? "PATH_AMBIGUOUS_WITH_CANDIDATES" : "PATH_UNSUPPORTED_WITH_EXACT_REASON",
      `${startUnresolved ? "START" : "END"}_IDENTITY_${ambiguous ? "AMBIGUOUS" : "NOT_INDEXED"}`,
      startUnresolved ? { kind: "source", value: fromReference } :
        { kind: "target", value: toReference, afterEntityId: fromResolution.entity!.id },
      endpoint.candidates
    );
  }
  const from = fromResolution.entity;
  const to = toResolution.entity;
  const requiredResolutions = [
    ...(constraints.requiredIntermediates ?? []),
    ...(constraints.mustIncludeSymbol === undefined
      ? []
      : [constraints.mustIncludeSymbol])
  ].map((reference) => ({
    reference,
    resolution: pathEndpoint(index, reference, undefined, false)
  }));
  const unresolvedRequired = requiredResolutions.find((item) =>
    item.resolution.entity === undefined
  );
  if (unresolvedRequired !== undefined) {
    const { reference, resolution } = unresolvedRequired;
    const ambiguous = resolution.reason === "AMBIGUOUS";
    return earlyResult(
      ambiguous ? "PATH_AMBIGUOUS_WITH_CANDIDATES" : "PATH_UNSUPPORTED_WITH_EXACT_REASON",
      `REQUIRED_INTERMEDIATE_${ambiguous ? "AMBIGUOUS" : "NOT_INDEXED"}:${reference}`,
      { kind: "required_intermediate", value: reference },
      resolution.candidates
    );
  }
  const requiredEntities = requiredResolutions.map((item) =>
    item.resolution.entity as GraphEntity
  );
  if (
    constraints.mustIncludeSymbol !== undefined &&
    requiredEntities.at(-1)?.kind !== "symbol"
  ) {
    throw new Error("mustIncludeSymbol must resolve to a symbol entity.");
  }
  const profiles = new Set(index.scope.profiles);
  const adjacency = new Map<EntityId, Array<{
    readonly edge: DependencyEdge;
    readonly target: EntityId;
  }>>();
  const allowedRelations = constraints.allowedRelations === undefined
    ? undefined
    : new Set<RelationKind>(constraints.allowedRelations);
  const excludedPrefixes = (constraints.excludedPathPrefixes ?? [])
    .map((item) => item.replaceAll("\\", "/").replace(/^\.\//, ""));
  const entityById = getGraphEntityQueryIndex(index.graph).entityById;
  const composedOwnerQueryPairs = new Set<string>();
  const clientIds = new Set(index.graph.entities.filter((entity) =>
    entity.attributes.entryKind === "supabase_client_provenance"
  ).map((entity) => entity.id));
  const ownersByClient = new Map<EntityId, EntityId[]>();
  const queriesByClient = new Map<EntityId, EntityId[]>();
  for (const edge of index.graph.edges) {
    if (edge.relation !== "calls") continue;
    if (clientIds.has(edge.target)) {
      const owners = ownersByClient.get(edge.target) ?? [];
      owners.push(edge.source);
      ownersByClient.set(edge.target, owners);
    }
    if (clientIds.has(edge.source) && entityById.get(edge.target)?.kind === "query") {
      const queries = queriesByClient.get(edge.source) ?? [];
      queries.push(edge.target);
      queriesByClient.set(edge.source, queries);
    }
  }
  for (const clientId of clientIds) {
    for (const ownerId of ownersByClient.get(clientId) ?? []) {
      for (const queryId of queriesByClient.get(clientId) ?? []) {
        composedOwnerQueryPairs.add(`${ownerId}\u0000${queryId}`);
      }
    }
  }
  const explicitStructuralTargets = new Set([
    to.id,
    ...requiredEntities.map((entity) => entity.id)
  ]);
  for (const edge of index.graph.edges) {
    if (
      edge.relation === "contains" &&
      composedOwnerQueryPairs.has(`${edge.source}\u0000${edge.target}`)
    ) {
      continue;
    }
    const directionalTarget = constraints.direction === "reverse"
      ? edge.source
      : edge.target;
    // A selected file is an entry point to its own declarations. Crossing an
    // imported file must never make unrelated declarations in it reachable.
    const fileEntry = direction === "forward" && from.kind === "file" && edge.source === from.id &&
      typeof from.attributes.path === "string" && entityById.get(edge.target)?.attributes.path === from.attributes.path;
    const explicitStructuralStep = edge.relation === "contains" &&
      (fileEntry || explicitStructuralTargets.has(directionalTarget));
    if (
      (!isTraversalEligibleEdge(edge, entityById) &&
        !explicitStructuralStep) ||
      edge.condition?.split("&&").some((part) => part.trim() === "type-only") ||
      !edgeMatchesProfiles(edge, profiles) ||
      (allowedRelations !== undefined && !allowedRelations.has(edge.relation))
    ) {
      continue;
    }
    const source = constraints.direction === "reverse" ? edge.target : edge.source;
    const target = constraints.direction === "reverse" ? edge.source : edge.target;
    const targetEntity = entityById.get(target);
    const targetPath = typeof targetEntity?.attributes.path === "string"
      ? targetEntity.attributes.path.replaceAll("\\", "/")
      : undefined;
    if (
      targetPath !== undefined &&
      excludedPrefixes.some((prefix) => targetPath.startsWith(prefix))
    ) {
      continue;
    }
    const list = adjacency.get(source) ?? [];
    list.push({ edge, target });
    adjacency.set(source, list);
  }
  for (const list of adjacency.values()) {
    list.sort((left, right) =>
      Number(left.edge.evidence[0]?.extractorId === "client-test-trace") -
      Number(right.edge.evidence[0]?.extractorId === "client-test-trace") ||
      (left.edge.id < right.edge.id ? -1 : left.edge.id > right.edge.id ? 1 : 0)
    );
  }

  const predecessors = new Map<EntityId, EntityId[]>();
  for (const [source, steps] of adjacency) {
    for (const step of steps) {
      const list = predecessors.get(step.target) ?? [];
      list.push(source);
      predecessors.set(step.target, list);
    }
  }
  const targetCorridor = new Set<EntityId>([to.id]);
  const distanceToTarget = new Map<EntityId, number>([[to.id, 0]]);
  const corridorQueue: EntityId[] = [to.id];
  for (let index = 0; index < corridorQueue.length; index += 1) {
    const current = corridorQueue[index];
    if (current === undefined) continue;
    for (const predecessor of predecessors.get(current) ?? []) {
      if (targetCorridor.has(predecessor)) continue;
      targetCorridor.add(predecessor);
      distanceToTarget.set(
        predecessor,
        (distanceToTarget.get(current) ?? 0) + 1
      );
      corridorQueue.push(predecessor);
    }
  }
  const requiredBoundary = requiredEntities.some((entity) =>
    entity.attributes.dynamic === true ||
    entity.attributes.terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED" ||
    entity.attributes.status === "EXPLICIT_DYNAMIC_UNSUPPORTED" ||
    entity.attributes.resolution === "unknown" ||
    entity.attributes.supported === false
  );
  const useTargetCorridor = targetCorridor.has(from.id) && !requiredBoundary;

  const requiredRelationValues = [...new Set(
    constraints.requiredRelations ?? []
  )].sort();
  const initialRequiredIndex = requiredEntities[0]?.id === from.id ? 1 : 0;
  interface PathState {
    readonly entity: EntityId;
    readonly entities: readonly EntityId[];
    readonly edges: readonly DependencyEdge[];
    readonly requiredIndex: number;
    readonly relations: ReadonlySet<RelationKind>;
    readonly profiles: readonly string[];
  }
  const queue: PathState[] = [{
    entity: from.id,
    entities: [from.id],
    edges: [],
    requiredIndex: initialRequiredIndex,
    relations: new Set(),
    profiles: [...profiles]
  }];
  const admitted = maxNodes === undefined ? undefined : new Set<EntityId>([from.id]);
  let nodeLimited = false;
  const visited = new Set<string>();
  const stateBudget = maxResults * Math.max(1, maxDepth + 1);
  let solution: PathState | undefined;
  let truncated = false;
  let depthLimited = false;
  let stateLimited = false;
  let best = queue[0] as PathState;

  const prioritizeTargetDistance = useTargetCorridor &&
    requiredEntities.length === 0;
  const compareTargetPriority = (left: PathState, right: PathState): number => {
    const leftEstimate = left.edges.length +
      (distanceToTarget.get(left.entity) ?? Number.MAX_SAFE_INTEGER);
    const rightEstimate = right.edges.length +
      (distanceToTarget.get(right.entity) ?? Number.MAX_SAFE_INTEGER);
    if (leftEstimate !== rightEstimate) return leftEstimate - rightEstimate;
    const leftRelationProgress = requiredRelationValues.filter((relation) =>
      left.relations.has(relation)
    ).length;
    const rightRelationProgress = requiredRelationValues.filter((relation) =>
      right.relations.has(relation)
    ).length;
    if (leftRelationProgress !== rightRelationProgress) {
      return rightRelationProgress - leftRelationProgress;
    }
    if (left.edges.length !== right.edges.length) {
      return left.edges.length - right.edges.length;
    }
    return left.entity < right.entity ? -1 : left.entity > right.entity ? 1 : 0;
  };

  while (queue.length > 0 && solution === undefined) {
    if (prioritizeTargetDistance && queue.length > 1) {
      queue.sort(compareTargetPriority);
    }
    const current = queue.shift();
    if (current === undefined) {
      break;
    }
    if (
      current.requiredIndex > best.requiredIndex ||
      (current.requiredIndex === best.requiredIndex &&
        (current.relations.size > best.relations.size ||
          (current.relations.size === best.relations.size &&
            current.edges.length > best.edges.length)))
    ) {
      best = current;
    }
    const allRelations = requiredRelationValues.every((relation) =>
      current.relations.has(relation)
    );
    if (
      current.entity === to.id &&
      current.requiredIndex === requiredEntities.length &&
      allRelations
    ) {
      solution = current;
      break;
    }
    if (current.edges.length >= maxDepth) {
      if ((adjacency.get(current.entity) ?? []).some((step) =>
        !current.entities.includes(step.target) && step.edge.evidence.some((item) => current.profiles.includes(item.profile))
      )) {
        truncated = true;
        depthLimited = true;
      }
      continue;
    }

    for (const step of adjacency.get(current.entity) ?? []) {
      if (useTargetCorridor && !targetCorridor.has(step.target)) {
        continue;
      }
      if (current.entities.includes(step.target)) {
        continue;
      }
      const requiredIndex = requiredEntities[current.requiredIndex]?.id ===
        step.target
        ? current.requiredIndex + 1
        : current.requiredIndex;
      const relations = new Set(current.relations);
      relations.add(step.edge.relation);
      const compatibleProfiles = current.profiles.filter((profile) =>
        step.edge.evidence.some((item) => item.profile === profile)
      );
      if (compatibleProfiles.length === 0) continue;
      const stateKey = `${step.target}|${requiredIndex}|${requiredRelationValues
        .filter((relation) => relations.has(relation)).join(",")}|${compatibleProfiles.join(",")}`;
      if (visited.has(stateKey)) continue;
      if (admitted && maxNodes !== undefined && !admitted.has(step.target)) {
        if (admitted.size >= maxNodes) {
          truncated = nodeLimited = true;
          continue;
        }
        admitted.add(step.target);
      }
      if (visited.size >= stateBudget) {
        truncated = true;
        stateLimited = true;
        queue.length = 0;
        break;
      }
      visited.add(stateKey);
      queue.push({
        entity: step.target,
        entities: [...current.entities, step.target],
        edges: [...current.edges, step.edge],
        requiredIndex,
        relations,
        profiles: compatibleProfiles
      });
    }
  }

  const selected = solution ?? best;
  const entities = selected.entities;
  const edges = selected.edges;
  const scope = withTruncation(index.scope, truncated);
  const missingIntermediate = requiredEntities[best.requiredIndex];
  const missingRelation = requiredRelationValues.find((relation) =>
    !best.relations.has(relation)
  );
  const receipt = solution !== undefined
    ? { status: "matched" as const }
    : {
        status: truncated ? "bounded" as const : "no_match" as const,
        missingStep: missingIntermediate !== undefined
          ? {
              kind: "required_intermediate" as const,
              value: missingIntermediate.id,
              afterEntityId: best.entity
            }
          : missingRelation !== undefined
            ? {
                kind: "required_relation" as const,
                value: missingRelation,
                afterEntityId: best.entity
              }
            : {
                kind: "target" as const,
                value: to.id,
                afterEntityId: best.entity
              }
      };
  const frontierEntity = selected.entity;
  const frontierEdges = (adjacency.get(frontierEntity) ?? [])
    .filter((step) => !selected.entities.includes(step.target) &&
      step.edge.evidence.some((item) => selected.profiles.includes(item.profile)))
    .map((step) => step.edge.id)
    .sort()
    .slice(0, 32);
  const frontierEntityValue = entityById.get(frontierEntity);
  const dynamicBoundary = frontierEntityValue?.attributes.dynamic === true ||
    frontierEntityValue?.attributes.terminalState ===
      "EXPLICIT_DYNAMIC_UNSUPPORTED" ||
    frontierEntityValue?.attributes.status === "EXPLICIT_DYNAMIC_UNSUPPORTED";
  const unsupportedBoundary = frontierEntityValue?.attributes.resolution ===
      "unknown" ||
    frontierEntityValue?.attributes.supported === false;
  const exactStopReason = solution !== undefined
    ? "TARGET_AND_ALL_REQUIRED_HOPS_MATCHED"
    : nodeLimited ? "NODE_BOUND_REACHED"
    : stateLimited
      ? "STATE_BUDGET_EXHAUSTED"
      : depthLimited
        ? "DEPTH_BOUND_REACHED"
        : dynamicBoundary
          ? `DYNAMIC_TARGET_BOUNDARY_AFTER:${frontierEntity}`
          : unsupportedBoundary
            ? `UNSUPPORTED_STATIC_BOUNDARY_AFTER:${frontierEntity}`
            : missingIntermediate !== undefined
              ? `MISSING_REQUIRED_INTERMEDIATE:${missingIntermediate.id}:AFTER:${best.entity}`
              : missingRelation !== undefined
                ? `MISSING_REQUIRED_RELATION:${missingRelation}:AFTER:${best.entity}`
                : `TARGET_UNREACHABLE_AFTER:${best.entity}:EXPECTED:${to.id}`;
  const pathStatus: ApplicationDatabasePathStatus = solution !== undefined
    ? "PATH_MATCHED"
    : dynamicBoundary || unsupportedBoundary
      ? "PATH_UNSUPPORTED_WITH_EXACT_REASON"
      : "PATH_PARTIAL_WITH_EXACT_MISSING_HOP";
  const orderedNodes = entities.map((entityId) =>
    endpointCandidate(entityById.get(entityId) as GraphEntity, reachability)
  );
  const certaintyRank = { confirmed: 0, may: 1, unknown: 2 } as const;
  let evidenceProfile = selected.profiles[0] ?? "";
  let certainty = pathStaticCertainty(edges, evidenceProfile);
  for (const profile of selected.profiles.slice(1)) {
    const candidate = pathStaticCertainty(edges, profile);
    if (certaintyRank[candidate] < certaintyRank[certainty]) {
      evidenceProfile = profile;
      certainty = candidate;
    }
  }
  const orderedEdges = orderedPathEdges(edges, direction, evidenceProfile);
  const activeClass = reachability.get(from.id)?.classification ?? "UNKNOWN";

  return {
    from: from.id,
    to: to.id,
    found: solution !== undefined,
    entities,
    edges,
    traversal: {
      maxDepth,
      maxResults,
      reachedDepth: edges.length,
      resultCount: entities.length,
      truncated
    },
    scope,
    completeness: evaluateCompleteness(scope),
    receipt,
    pathContract: {
      schemaVersion: "impact-atlas.application-database-path.v1",
      status: pathStatus,
      requestedStart: fromReference,
      requestedEnd: toReference,
      start: endpointCandidate(from, reachability),
      end: endpointCandidate(to, reachability),
      candidates: [],
      orderedNodes,
      orderedEdges,
      direction,
      certainty: solution === undefined ? "unknown" : certainty,
      evidenceIdentity: pathEvidenceIdentity(
        fromReference,
        toReference,
        direction,
        edges
      ),
      activeReachabilityClass: activeClass,
      queryBounds: { maxDepth, maxResults, stateBudget },
      truncation: {
        truncated,
        reason: nodeLimited ? "NODE_LIMIT" : stateLimited
          ? "STATE_BUDGET"
          : depthLimited
            ? "DEPTH_LIMIT"
            : "NONE"
      },
      frontier: solution !== undefined ? [] : [{
        entityId: frontierEntity,
        depth: selected.edges.length,
        candidateEdgeIds: frontierEdges
      }],
      exactStopReason,
      runtimeExecutionClaimed: false
    }
  };
}
