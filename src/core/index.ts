export {
  AtlasEngine,
  normalizedSemanticManifest,
  withoutIndexPerformance,
  type AtlasIndex,
  type IndexMode,
  type IndexPerformancePhase,
  type IndexPerformancePhaseName,
  type IndexPerformanceReceipt,
  type IndexStatistics,
  type PublicIndexStatistics
} from "./application/atlas-engine.js";
export { evaluateCompleteness } from "./application/evaluate-completeness.js";
export {
  assertRelationDiagnosticSummaryByteLimit,
  createRelationDiagnosticAccumulator,
  RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS
} from "./application/relation-diagnostic-accumulator.js";
export {
  APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_IDENTITIES,
  APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_SCHEMA_VERSION,
  projectApplicationDatabaseReferenceDiagnostics
} from "./domain/relation-diagnostics.js";
export type {
  AtlasGraphExtension,
  AtlasGraphExtensionContext,
  AtlasGraphExtensionResult
} from "./application/atlas-graph-extension.js";
export {
  LocalAtlasDaemon,
  type LocalAtlasDaemonOptions,
  type PublishedIndex
} from "./application/local-atlas-daemon.js";
export {
  explainQuery,
  impactQuery,
  pathQuery,
  resolveEntityReference,
  type ExplainResult,
  type ApplicationDatabasePathContract,
  type ApplicationDatabasePathStatus,
  type OrderedPathEdge,
  type OrderedPathNode,
  type PathConstraints,
  type PathEndpointCandidate,
  type PathResult
} from "./application/graph-queries.js";
export {
  ACTIVE_APPLICATION_REACHABILITY_VERSION,
  classifyActiveApplicationReachability,
  type ActiveReachabilityClass,
  type ActiveReachabilityReceipt,
  type StaticReachabilityCertainty
} from "./application/active-reachability.js";
export {
  GraphEdgeConflictError,
  GraphEntityConflictError,
  InMemoryGraphBuilder,
  semanticGraphSignature
} from "./graph/in-memory-graph.js";
export {
  analysisContextIdForDatabaseCatalogs,
  createAnalysisContextId,
  normalizeAnalysisContextId,
  SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
  type AnalysisContextInput
} from "./application/analysis-context.js";
export {
  currentDatabaseCatalogGraph,
  contributeDatabaseCatalogs,
  DATABASE_CATALOG_GRAPH_DIAGNOSTIC_PRODUCER_VERSION,
  DATABASE_CATALOG_GRAPH_SNAPSHOT_KEY,
  DATABASE_CATALOG_GRAPH_VERSION,
  DATABASE_SEMANTIC_IDENTITY_VERSION,
  type DatabaseGraphContribution,
  type DatabaseGraphObject
} from "./application/database-graph-contributor.js";
export {
  APPLICATION_QUERY_LINKER_ID,
  APPLICATION_QUERY_LINKER_VERSION,
  applicationQueryResolutionPolicyKey,
  linkApplicationQueries,
  validateApplicationQueryResolutionPolicy,
  type ApplicationQueryLinkInput,
  type ApplicationQueryLinkResult,
  type ApplicationQueryResolutionBinding,
  type ApplicationQueryResolutionPolicy,
  type ApplicationQueryUncertaintyInput
} from "./application/application-query-linker.js";
export { parseProfile, parseProfiles } from "./domain/profile.js";
export {
  discoverGitWorkspace,
  discoverGitWorkspaceTopology,
  isDependencyStorePath,
  verifyGitWorkspaceFreshness,
  WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION,
  type GitWorkspaceSnapshot,
  type GitWorkspaceTopology,
  type WorkspaceCorpusAdmissionPolicy,
  type WorkspaceCorpusAdmissionReceipt,
  type WorkspaceExcludedInput,
  type WorkspaceIdentity,
  type WorkspaceInput,
  type WorkspaceInputKind
} from "./workspace/git-workspace.js";
export type * from "./domain/index.js";
export * from "./database/index.js";
export * from "./calibration/index.js";
