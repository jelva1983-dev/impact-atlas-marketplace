import { recordSite } from "./relation-sites.js";
import type {
  DatabaseAdapterRegistry,
  DatabaseCatalog,
  SqlQueryTarget,
  SqlQueryTargetAnalysis
} from "../database/index.js";
import type {
  AnalysisProfile,
  Evidence,
  RelationDiagnosticAggregate,
  RelationDiagnosticFacets,
  RelationDiagnosticPrimaryReason,
  SourceLocation
} from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import { stableId } from "../infrastructure/hash.js";
import type { DynamicSqlReason } from
  "../extraction/application-query-discovery-types.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import {
  buildApplicationQueryDatabaseIndex,
  type ApplicationQueryDatabaseIndex
} from "./application-query-link-index.js";
import type {
  DatabaseGraphObject
} from "./database-graph-contributor.js";
import { moduleKey, symbolKey } from "./graph-keys.js";

export const APPLICATION_QUERY_LINKER_ID = "application-query-linker";
export const APPLICATION_QUERY_LINKER_VERSION = "0.2.1";
export const APPLICATION_QUERY_DIAGNOSTIC_PRODUCER_VERSION = "2";
const MAX_BINDINGS = 256;
const MAX_TEXT = 512;
const MAX_NAMESPACE_PARTS = 16;
const MAX_LINKS = 4_096;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

export interface ApplicationQueryLinkInput {
  readonly path: string;
  readonly apiName: string;
  readonly queryId: string;
  readonly profileId: string;
  readonly location: SourceLocation;
  readonly receiverName?: string;
  readonly ownerSymbol?: string;
  readonly inferredCatalogId?: string;
  readonly inferredDefaultNamespace?: readonly string[];
  readonly analysis: SqlQueryTargetAnalysis;
}

export interface ApplicationQueryUncertaintyInput {
  readonly path: string;
  readonly apiName: string;
  readonly queryId: string;
  readonly profileId: string;
  readonly reason: DynamicSqlReason;
  readonly location: SourceLocation;
  readonly callLocation?: SourceLocation;
  readonly receiverName?: string;
  readonly ownerSymbol?: string;
}

export interface ApplicationQueryResolutionBinding {
  /** Exact sanitized query-site identity; never a receiver-name wildcard. */
  readonly queryId: string;
  readonly profileId: string;
  readonly catalogId: string;
  readonly defaultNamespace?: readonly string[];
}
export type ApplicationQueryConnectionCatalog = Pick<ApplicationQueryResolutionBinding, "catalogId" | "defaultNamespace">;

export interface ApplicationQueryResolutionPolicy {
  readonly bindings: readonly ApplicationQueryResolutionBinding[];
}

export interface ApplicationQueryLinkResult {
  readonly linkedTargets: number;
  readonly unresolvedQueries: number;
  readonly relationDiagnostics: readonly RelationDiagnosticAggregate[];
  readonly truncated: boolean;
}

export function applicationQueryUncertaintyDiagnosticReason(
  reason: DynamicSqlReason
): RelationDiagnosticPrimaryReason {
  switch (reason) {
    case "template_substitution":
      return "AQ_DYNAMIC_TEMPLATE_SUBSTITUTION";
    case "concatenation":
      return "AQ_DYNAMIC_CONCATENATION";
    case "nonliteral":
      return "AQ_DYNAMIC_NONLITERAL";
    case "missing_argument":
      return "AQ_MISSING_ARGUMENT";
    case "sql_too_large":
      return "AQ_SQL_TOO_LARGE";
    case "malformed_sql":
      return "AQ_MALFORMED_SQL";
  }
}

export function applicationQueryAdmissionDiagnosticReason(input: {
  readonly sourcePresent: boolean;
  readonly profilePresent: boolean;
  readonly bindingPresent: boolean;
  readonly analysisSupported: boolean;
  readonly indexTruncated: boolean;
}): RelationDiagnosticPrimaryReason | undefined {
  return !input.sourcePresent
    ? "AQ_STATIC_SOURCE_ENTITY_ABSENT"
    : !input.profilePresent
      ? "AQ_PROFILE_ABSENT"
      : !input.bindingPresent
        ? "AQ_POLICY_BINDING_ABSENT"
        : !input.analysisSupported
          ? "AQ_ANALYSIS_STATUS_UNSUPPORTED"
          : input.indexTruncated
            ? "AQ_DATABASE_INDEX_TRUNCATED"
            : undefined;
}

function queryDiagnosticFacets(
  primaryReason: RelationDiagnosticPrimaryReason
): RelationDiagnosticFacets {
  const dynamic = primaryReason.startsWith("AQ_DYNAMIC_") ||
    primaryReason === "AQ_MISSING_ARGUMENT" ||
    primaryReason === "AQ_SQL_TOO_LARGE" ||
    primaryReason === "AQ_MALFORMED_SQL";
  return Object.freeze({
    referenceFamily: "application_query",
    originClass: "workspace_input",
    languageFileFamily: "typescript_javascript",
    supportedBoundaryClass: dynamic
      ? "declared_unsupported"
      : "declared_partial",
    resolutionOutcome: primaryReason === "AQ_STATIC_SOURCE_ENTITY_ABSENT"
      ? "source_absent"
      : primaryReason === "AQ_TARGET_MATCH_ABSENT"
        ? "target_absent"
        : "unresolved",
    completenessImpact: "blocks_complete",
    safeLocationClass: "call_site",
    boundsState: primaryReason === "AQ_LINK_BUDGET_EXHAUSTED" ||
        primaryReason === "AQ_DATABASE_INDEX_TRUNCATED"
      ? "producer_bounded"
      : "within_bounds"
  });
}

export function selectApplicationQueryStaticLinkDiagnosticReason(
  current: RelationDiagnosticPrimaryReason | undefined,
  candidate: RelationDiagnosticPrimaryReason
): RelationDiagnosticPrimaryReason {
  const priority: Readonly<Record<string, number>> = Object.freeze({
    AQ_TARGET_EVIDENCE_NOT_CURRENT: 1,
    AQ_TARGET_MATCH_ABSENT: 2,
    AQ_LINK_BUDGET_EXHAUSTED: 3
  });
  return (priority[candidate] ?? 0) > (priority[current ?? ""] ?? 0)
    ? candidate
    : current ?? candidate;
}

function validatePolicyShape(
  policy: ApplicationQueryResolutionPolicy
): void {
  if (
    policy === null ||
    typeof policy !== "object" ||
    !Array.isArray(policy.bindings) ||
    policy.bindings.length > MAX_BINDINGS
  ) {
    throw new RangeError(
      `Application query resolution bindings exceed ${MAX_BINDINGS}.`
    );
  }
  const keys = new Set<string>();
  for (const binding of policy.bindings) {
    if (binding === null || typeof binding !== "object") {
      throw new TypeError("Application query resolution binding is invalid.");
    }
    const values = [
      binding.queryId,
      binding.profileId,
      binding.catalogId,
      ...(binding.defaultNamespace ?? [])
    ];
    if (
      values.some((value) =>
        typeof value !== "string" ||
        value.trim() === "" ||
        value.length > MAX_TEXT ||
        CONTROL_CHARACTER.test(value)
      ) ||
      !Array.isArray(binding.defaultNamespace ?? []) ||
      (binding.defaultNamespace?.length ?? 0) > MAX_NAMESPACE_PARTS
    ) {
      throw new TypeError("Application query resolution binding is invalid.");
    }
    const key = `${binding.profileId}\u0000${binding.queryId}`;
    if (keys.has(key)) {
      throw new TypeError("Application query resolution binding is duplicated.");
    }
    keys.add(key);
  }
}

export function applicationQueryResolutionPolicyKey(
  policy: ApplicationQueryResolutionPolicy
): string {
  validatePolicyShape(policy);
  const serialized = policy.bindings.map((binding) => ({
    catalogId: binding.catalogId,
    defaultNamespace: binding.defaultNamespace ?? [],
    profileId: binding.profileId,
    queryId: binding.queryId
  })).map((binding) => JSON.stringify(binding)).sort();
  return stableId("application-query-policy", JSON.stringify(serialized));
}

export function validateApplicationQueryResolutionPolicy(
  policy: ApplicationQueryResolutionPolicy,
  catalogs: readonly DatabaseCatalog[]
): ApplicationQueryResolutionPolicy {
  validatePolicyShape(policy);
  const ids = new Set(catalogs.map((catalog) => catalog.id));
  if (policy.bindings.some((binding) => !ids.has(binding.catalogId))) {
    throw new TypeError(
      "Application query resolution binding references an unknown catalog."
    );
  }
  return Object.freeze({
    bindings: Object.freeze(policy.bindings.map((binding) =>
      Object.freeze({
        queryId: binding.queryId,
        profileId: binding.profileId,
        catalogId: binding.catalogId,
        ...(binding.defaultNamespace === undefined
          ? {}
          : {
            defaultNamespace: Object.freeze([
              ...binding.defaultNamespace
            ])
          })
      })
    ))
  });
}

function resolutionEvidence(
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile,
  location: SourceLocation
): Evidence {
  return {
    kind: "resolved",
    confidence: "confirmed",
    extractorId: APPLICATION_QUERY_LINKER_ID,
    extractorVersion: APPLICATION_QUERY_LINKER_VERSION,
    revision: workspace.identity.revision,
    profile: profile.id,
    provenance: "static_source",
    validFrom: workspace.identity.generatedAt,
    stale: false,
    location,
    detail:
      "Exact query-site policy and adapter canonicalization resolved this target."
  };
}

function hasCurrentConfirmedEvidence(
  object: DatabaseGraphObject,
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile
): boolean {
  const context = object.catalog.context;
  if (
    object.catalog.layer !== "source_intent" ||
    context.kind !== "workspace" ||
    context.projectId !== workspace.identity.projectId ||
    context.revision !== workspace.identity.revision ||
    context.worktreeId !== workspace.identity.worktreeId ||
    context.overlayId !== workspace.identity.overlayId ||
    !context.profiles.includes(profile.id)
  ) {
    return false;
  }
  const generatedAt = Date.parse(workspace.identity.generatedAt);
  return Number.isFinite(generatedAt) && object.object.evidence.some((evidence) =>
    evidence.confidence === "confirmed" &&
    !evidence.stale &&
    evidence.revision === workspace.identity.revision &&
    evidence.profile === profile.id &&
    evidence.provenance === "static_source" &&
    Number.isFinite(Date.parse(evidence.validFrom)) &&
    Date.parse(evidence.validFrom) <= generatedAt &&
    (evidence.validTo === undefined || (
      Number.isFinite(Date.parse(evidence.validTo)) &&
      Date.parse(evidence.validTo) >= generatedAt
    ))
  );
}

function containsEvidence(
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile,
  location: SourceLocation,
  dynamic: boolean
): readonly Evidence[] {
  return [{
    ...resolutionEvidence(workspace, profile, location),
    kind: dynamic ? "ambiguous" : "extracted",
    confidence: dynamic ? "unknown" : "confirmed",
    detail: dynamic
      ? "Recognized dynamic application query call with unresolved targets."
      : "Recognized static application query call."
  }];
}

function queryEntity(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  query: ApplicationQueryLinkInput | ApplicationQueryUncertaintyInput,
  targetCount: number,
  status: "static" | "dynamic"
) {
  const analysis = "analysis" in query ? query.analysis : undefined;
  const reason = "reason" in query ? query.reason : undefined;
  return builder.addEntity({
    key: [
      workspace.identity.projectId,
      "query",
      query.queryId,
      query.profileId
    ].join(":"),
    kind: "query",
    name: `${query.path}:${query.location.startLine}:${query.apiName}`,
    attributes: {
      apiName: query.apiName,
      path: query.path,
      profileId: query.profileId,
      queryId: query.queryId,
      startColumn: query.location.startColumn,
      startLine: query.location.startLine,
      status,
      targetCount,
      ...(analysis === undefined
        ? {}
        : {
          analysisStatus: analysis.status,
          uncertainty: analysis.uncertainty.join(",")
        }),
      ...("inferredDefaultNamespace" in query && query.inferredDefaultNamespace !== undefined
        ? {catalogBinding: "declared_postgres_connection"} : {}),
      ...(reason === undefined ? {} : { dynamicReason: reason }),
      ...(query.receiverName === undefined
        ? {}
        : { receiverName: query.receiverName })
    }
  });
}

function sourceEntity(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  query: ApplicationQueryLinkInput | ApplicationQueryUncertaintyInput
) {
  const module = builder.findEntityByKey(
    moduleKey(workspace.identity.projectId, query.path)
  );
  if (query.ownerSymbol === undefined) {
    return module;
  }
  return builder.findEntityByKey(symbolKey(
    workspace.identity.projectId,
    query.path,
    query.ownerSymbol
  )) ?? module;
}

const postgresPlatformRelations = new Set(["pg_database", "pg_roles"]);

function postgresSystemRelation(target: SqlQueryTarget): { name: string; qualified: boolean } | undefined {
  if (target.operation !== "reads") return undefined;
  const parts = target.identifier.parts.map(part => part.quoted ? part.value : part.value.toLowerCase());
  const name = parts.at(-1);
  if (!name || !postgresPlatformRelations.has(name)) return undefined;
  if (parts.length === 1) return { name: `pg_catalog.${name}`, qualified: false };
  if (parts.length === 2 && parts[0] === "pg_catalog") return { name: `pg_catalog.${name}`, qualified: true };
  return undefined;
}

function linkStaticQuery(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile,
  index: ApplicationQueryDatabaseIndex,
  query: ApplicationQueryLinkInput,
  binding: ApplicationQueryResolutionBinding,
  linkBudget: number,
  postgres: boolean
): {
  readonly linked: number;
  readonly primaryReason?: RelationDiagnosticPrimaryReason;
} {
  let linked = 0;
  let primaryReason: RelationDiagnosticPrimaryReason | undefined;
  const entity = queryEntity(
    builder, workspace, query, query.analysis.targets.length, "static"
  );
  for (const target of query.analysis.targets) {
    if (linked >= linkBudget) {
      return {
        linked,
        primaryReason: selectApplicationQueryStaticLinkDiagnosticReason(
          primaryReason,
          "AQ_LINK_BUDGET_EXHAUSTED"
        )
      };
    }
    const match = index.find(target, binding,
      query.inferredCatalogId !== undefined && query.inferredDefaultNamespace === undefined);
    if (match === undefined) {
      const system = postgres ? postgresSystemRelation(target) : undefined;
      if (system) {
        const external = builder.addEntity({
          key: [workspace.identity.projectId, "postgres-system-relation", system.name].join(":"),
          kind: "external_service", name: system.name,
          attributes: { adapterDialect: "postgresql", externalKind: "system_relation" }
        });
        builder.addEdge({ source: entity.id, target: external.id, relation: "reads", evidence: [{
          ...resolutionEvidence(workspace, profile, query.location),
          kind: "inferred", confidence: "may",
          detail: system.qualified
            ? "The SQL names a documented PostgreSQL system relation. The runtime server is unverified."
            : "PostgreSQL can resolve this name to its system catalog. The connection and search path are unverified."
        }] });
        linked++;
        if (system.qualified) continue;
      }
      primaryReason = selectApplicationQueryStaticLinkDiagnosticReason(
        primaryReason,
        "AQ_TARGET_MATCH_ABSENT"
      );
      continue;
    }
    if (!hasCurrentConfirmedEvidence(match, workspace, profile)) {
      primaryReason = selectApplicationQueryStaticLinkDiagnosticReason(
        primaryReason,
        "AQ_TARGET_EVIDENCE_NOT_CURRENT"
      );
      continue;
    }
    builder.addEdge({
      source: entity.id,
      target: match.entity.id,
      relation: target.operation,
      // Catalog evidence is a trust predicate only. Its arbitrary detail must
      // never be copied into persisted query edges or MCP responses.
      evidence: [{
        ...resolutionEvidence(workspace, profile, query.location),
        ...(query.inferredCatalogId === undefined ? {} : {
          confidence: "may" as const,
          kind: "inferred" as const,
           detail: query.inferredDefaultNamespace === undefined
             ? "SQL references this object in the in-repository schema. The runtime connection and search path are unverified."
             : "The local PostgreSQL driver and the declared connection and namespace identify this source catalog object."
        })
      }]
    });
    linked += 1;
  }
  return { linked, ...(primaryReason === undefined ? {} : { primaryReason }) };
}

export function linkApplicationQueries(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  catalogs: readonly DatabaseCatalog[],
  databaseObjects: readonly DatabaseGraphObject[],
  queries: readonly ApplicationQueryLinkInput[],
  uncertainties: readonly ApplicationQueryUncertaintyInput[] = [],
  policy: ApplicationQueryResolutionPolicy = { bindings: [] },
  registry?: DatabaseAdapterRegistry
): ApplicationQueryLinkResult {
  const validatedPolicy = validateApplicationQueryResolutionPolicy(
    policy,
    catalogs
  );
  const postgresCatalogs = new Set(catalogs.filter(catalog => catalog.adapter.dialect === "postgresql")
    .map(catalog => catalog.id));
  const profileById = new Map<string, AnalysisProfile>(
    profiles.map((profile) => [profile.id, profile])
  );
  const index = buildApplicationQueryDatabaseIndex(
    databaseObjects,
    registry,
    new Set(queries.flatMap(query => query.inferredCatalogId === undefined ? [] : [query.inferredCatalogId]))
  );
  let linkedTargets = 0;
  let unresolvedQueries = 0;
  const diagnosticCounts = new Map<RelationDiagnosticPrimaryReason, number>();
  const recordUnknown = (
    primaryReason: RelationDiagnosticPrimaryReason, query: ApplicationQueryLinkInput | ApplicationQueryUncertaintyInput, caller?: string
  ): void => {
    recordSite(builder, "application_query_linker", primaryReason, query.location, caller);
    unresolvedQueries += 1;
    diagnosticCounts.set(
      primaryReason,
      (diagnosticCounts.get(primaryReason) ?? 0) + 1
    );
  };
  let truncated = index.truncated;

  for (const query of queries) {
    const source = sourceEntity(builder, workspace, query);
    const profile = profileById.get(query.profileId);
    const entity = queryEntity(
      builder, workspace, query, query.analysis.targets.length, "static"
    );
    if (source !== undefined && profile !== undefined) {
      builder.addEdge({
        source: source.id,
        target: entity.id,
        relation: "contains",
        evidence: containsEvidence(workspace, profile, query.location, false)
      });
    }
    if (
      query.analysis.status === "supported" &&
      query.analysis.targets.length === 0
    ) {
      continue;
    }
    const explicit = validatedPolicy.bindings.find((item) =>
      item.queryId === query.queryId &&
      item.profileId === query.profileId
    );
    const binding = explicit ?? (query.inferredCatalogId === undefined ? undefined : {
      queryId: query.queryId, profileId: query.profileId, catalogId: query.inferredCatalogId,
      ...(query.inferredDefaultNamespace === undefined ? {} : {defaultNamespace: query.inferredDefaultNamespace})
    });
    const admissionReason = applicationQueryAdmissionDiagnosticReason({
      sourcePresent: source !== undefined,
      profilePresent: profile !== undefined,
      bindingPresent: binding !== undefined,
      analysisSupported: query.analysis.status === "supported",
      indexTruncated: index.truncated
    });
    if (admissionReason !== undefined) {
      recordUnknown(admissionReason, query, source?.id);
      continue;
    }
    const admittedProfile = profile!;
    const admittedBinding = binding!;
    const remaining = MAX_LINKS - linkedTargets;
    if (remaining <= 0) {
      truncated = true;
      recordUnknown("AQ_LINK_BUDGET_EXHAUSTED", query, source?.id);
      continue;
    }
    const result = linkStaticQuery(
      builder,
      workspace,
      admittedProfile,
      index,
      query,
      admittedBinding,
      remaining,
      postgresCatalogs.has(admittedBinding.catalogId)
    );
    linkedTargets += result.linked;
    if (result.primaryReason !== undefined) {
      recordUnknown(result.primaryReason, query, source?.id);
      if (result.linked >= remaining) truncated = true;
    }
  }

  for (const query of uncertainties) {
    const source = sourceEntity(builder, workspace, query);
    const profile = profileById.get(query.profileId);
    const entity = queryEntity(builder, workspace, query, 0, "dynamic");
    if (source !== undefined && profile !== undefined) {
      builder.addEdge({
        source: source.id,
        target: entity.id,
        relation: "contains",
        evidence: containsEvidence(workspace, profile, query.location, true)
      });
    }
    recordUnknown(applicationQueryUncertaintyDiagnosticReason(query.reason), query, source?.id);
  }

  return {
    linkedTargets,
    unresolvedQueries,
    relationDiagnostics: Object.freeze(
      [...diagnosticCounts]
        .map(([primaryReason, count]) => Object.freeze({
          primaryReason,
          count,
          facets: queryDiagnosticFacets(primaryReason)
        }))
        .sort((left, right) =>
          left.primaryReason < right.primaryReason
            ? -1
            : left.primaryReason > right.primaryReason
              ? 1
              : 0
        )
    ),
    truncated
  };
}
