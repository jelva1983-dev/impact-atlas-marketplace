import { beginSites, finishSites, recordSite, type RelationSites } from "./relation-sites.js";
import { migrationReview } from "./migration-review.js";
import { archivedCopy, auxiliaryVersion, auxiliaryId, linkWorkspaceInputs } from "./workspace-inputs.js";
import { contributeJvmSources, JVM_SOURCE_ID, JVM_SOURCE_VERSION } from "./jvm-source-graph.js";
import type {
  AnalysisProfile,
  AnalysisScope,
  CompletenessReport,
  ExtractorCoverage,
  FinalizedRelationDiagnostics,
  ProjectGraph,
  RelationDiagnosticAggregate,
  RelationDiagnosticAvailability,
  RelationDiagnosticProducerId,
  SkippedInput
} from "../domain/index.js";
import { parseProfiles } from "../domain/profile.js";
import { createCommonJsInputClassifier } from "../extraction/typescript-commonjs-exports.js";
import {
  extractTypeScriptWorkspaceFile,
  isTypeScriptJavaScriptPath,
  TYPESCRIPT_EXTRACTOR_DIAGNOSTIC_PRODUCER_VERSION,
  TYPESCRIPT_EXTRACTOR_ID,
  TYPESCRIPT_EXTRACTOR_VERSION,
  type TypeScriptFileFacts
} from "../extraction/typescript-extractor.js";
import { readCachedTypeScriptFacts } from "../extraction/typescript-facts-cache.js";
import { sha256 } from "../infrastructure/hash.js";
import { semanticGraphSignature } from "../graph/in-memory-graph.js";
import {
  discoverGitWorkspace,
  discoverGitWorkspaceTopology,
  verifyGitWorkspaceFreshness,
  WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION,
  type GitWorkspaceSnapshot,
  type WorkspaceCorpusAdmissionPolicy,
  type WorkspaceInput
} from "../workspace/git-workspace.js";
import { evaluateCompleteness } from "./evaluate-completeness.js";
import { sourceInvocationKey } from "./graph-keys.js";
import { buildTypeScriptGraph } from "./typescript-graph-builder.js";
import { afterUnsupportedCallRecovery, applyTypeScriptExternalCallTargets } from "./typescript-call-targets.js";
import type { ExtractorCachePort } from "./ports/extractor-cache.js";
import type { ExtractorCacheEntry } from "./ports/extractor-cache.js";
import {
  analysisContextIdForDatabaseCatalogs,
  normalizeAnalysisContextId,
  SOURCE_ONLY_ANALYSIS_CONTEXT_ID
} from "./analysis-context.js";
import type {
  DatabaseAdapterRegistry,
  DatabaseCatalog
} from "../database/index.js";
import {
  contributeDatabaseCatalogs,
  DATABASE_CATALOG_GRAPH_DIAGNOSTIC_PRODUCER_VERSION,
  DATABASE_CATALOG_GRAPH_SNAPSHOT_KEY
} from "./database-graph-contributor.js";
import { createAnalysisGraphBuilder } from "./project-graph-assembler.js";
import { validateDatabaseCatalogScope } from "./database-catalog-scope.js";
import { databaseCompletenessInputs } from "./database-completeness.js";
import {
  analyzeApplicationQueries,
  APPLICATION_QUERY_ANALYSIS_VERSION,
  applicationQueryOperationSnapshotKeys
} from "./application-query-analysis.js";
import {
  APPLICATION_QUERY_DIAGNOSTIC_PRODUCER_VERSION,
  APPLICATION_QUERY_LINKER_VERSION,
  applicationQueryResolutionPolicyKey,
  type ApplicationQueryResolutionPolicy,
  linkApplicationQueries,
  validateApplicationQueryResolutionPolicy
} from "./application-query-linker.js";
import type { AtlasGraphExtension } from "./atlas-graph-extension.js";
import {
  buildWorkspaceCalibrationsDetailed,
  calibrationStatusSummary,
  type CalibrationExecutionReceipt,
  type CalibrationEntityEligibility,
  type CalibrationPhaseReceipt,
  type CalibrationStatusSummary,
  type WorkspaceCalibration
} from "../calibration/index.js";
import {
  createRelationDiagnosticAccumulator,
  RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY,
  RELATION_DIAGNOSTIC_DISABLED_GENERATION_PROVENANCE_KEY,
  RELATION_DIAGNOSTIC_GENERATION_PROVENANCE_KEY
} from "./relation-diagnostic-accumulator.js";
import type {
  RefreshFailureObserver
} from "./refresh-failure-observer.js";
import {
  typescriptExtractorCacheContext,
  verifiedTypeScriptLibraryVersion,
  typescriptExtractorCacheKey,
  type TypeScriptExtractorCacheContext
} from "./typescript-extraction-identity.js";

export type IndexMode = "full" | "incremental";

export type IndexPerformancePhaseName =
  | "built_in_database_discovery"
  | "application_source_read_hash"
  | "framework_module_discovery"
  | "postgresql_migration_parsing_reduction"
  | "framework_application_analysis"
  | "extractor_cache_lookup"
  | "typescript_extraction"
  | "extractor_cache_serialization_publication"
  | "application_query_extraction"
  | "typescript_graph_assembly"
  | "database_graph_assembly"
  | "application_database_linkage"
  | "framework_linkage_extraction"
  | "graph_finalization"
  | "workspace_freshness_verification"
  | "generation_serialization"
  | "sqlite_entity_publication"
  | "sqlite_edge_publication"
  | "sqlite_calibration_publication"
  | "sqlite_eligibility_publication"
  | "sqlite_current_pointer_publication"
  | "sqlite_transaction_total";

export interface IndexPerformancePhase {
  readonly phase: IndexPerformancePhaseName;
  readonly durationMs: number;
  readonly counts: Readonly<Record<string, number>>;
}

export interface IndexPerformanceReceipt {
  readonly schemaVersion: "1";
  readonly phases: readonly IndexPerformancePhase[];
}

export interface IndexStatistics {
  readonly workspaceInputs: number;
  readonly indexedFiles: number;
  readonly changedFiles: readonly string[];
  readonly reusedFiles: readonly string[];
  readonly removedFiles: readonly string[];
  readonly entities: number;
  readonly edges: number;
  readonly persistentCacheHits: number;
  readonly invalidation?: {
    readonly reason: "configuration_changed" | "extractor_schema_changed";
    readonly scope: "all_supported_inputs";
    readonly affectedFiles: number;
  };
  readonly generationCacheHit?: boolean;
  readonly performance?: IndexPerformanceReceipt;
}

export type PublicIndexStatistics = Omit<IndexStatistics, "performance">;

export function withoutIndexPerformance(
  statistics: IndexStatistics
): PublicIndexStatistics {
  return {
    workspaceInputs: statistics.workspaceInputs,
    indexedFiles: statistics.indexedFiles,
    changedFiles: statistics.changedFiles,
    reusedFiles: statistics.reusedFiles,
    removedFiles: statistics.removedFiles,
    entities: statistics.entities,
    edges: statistics.edges,
    persistentCacheHits: statistics.persistentCacheHits,
    ...(statistics.invalidation === undefined
      ? {}
      : { invalidation: statistics.invalidation }),
    ...(statistics.generationCacheHit === undefined
      ? {}
      : { generationCacheHit: statistics.generationCacheHit })
  };
}

export interface AtlasIndex {
  readonly graph: ProjectGraph;
  readonly scope: AnalysisScope;
  readonly completeness: CompletenessReport;
  readonly profiles: readonly AnalysisProfile[];
  readonly workspace: GitWorkspaceSnapshot;
  readonly statistics: IndexStatistics;
  readonly calibrations?: readonly WorkspaceCalibration[];
  readonly calibrationSummary?: CalibrationStatusSummary;
  readonly calibrationExecution?: CalibrationExecutionReceipt;
  readonly calibrationEligibility?: readonly CalibrationEntityEligibility[];
  readonly relationSites?: RelationSites;
  readonly relationDiagnostics?: FinalizedRelationDiagnostics;
  readonly relationDiagnosticAvailability?: RelationDiagnosticAvailability;
  readonly sourceLinkProjection?: string;
}

interface CachedFile {
  readonly contentHash: string;
  readonly facts: TypeScriptFileFacts;
}

export interface AtlasEngineOptions {
  readonly extractorCache?: ExtractorCachePort;
  readonly databaseAdapterRegistry?: DatabaseAdapterRegistry;
  readonly relationDiagnosticSummaryEnabled?: boolean;
  readonly workspaceCorpusAdmissionPolicy?: WorkspaceCorpusAdmissionPolicy;
}

function skippedInput(input: WorkspaceInput): SkippedInput {
  if (input.state === "deleted") {
    return {
      path: input.path,
      reason:
        "The tracked path is deleted; Phase 1 has no prior-generation tombstone for its impact.",
      impact: "unknown_impact"
    };
  }
  return {
    path: input.path,
    reason:
      "No active extractor claimed this input. It may affect build or runtime behavior.",
    impact: "unknown_impact"
  };
}

function skippedInputsFor(
  workspace: GitWorkspaceSnapshot,
  claimedPaths: ReadonlySet<string> = new Set()
): readonly SkippedInput[] {
  return [
    ...workspace.inputs
      .filter(
        (input) =>
          input.state === "deleted" ||
          (
            !isTypeScriptJavaScriptPath(input.path) &&
            !claimedPaths.has(input.path)
          )
      )
      .map(skippedInput),
    ...workspace.excludedInputs.map((input) => ({
      path: input.path,
      reason: `${input.reason} Generated provenance is not modeled in Phase 1.`,
      impact: "unknown_impact" as const
    }))
  ];
}

function exactUnknownRelationSum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) {
    if (
      !Number.isSafeInteger(value) || value < 0 ||
      total > Number.MAX_SAFE_INTEGER - value
    ) {
      throw new RangeError("Unknown relation total exceeds safe integer bounds.");
    }
    total += value;
  }
  return total;
}

export class AtlasEngine {
  readonly #cache = new Map<string, CachedFile>();
  readonly #extractorCache: ExtractorCachePort | undefined;
  readonly #databaseAdapterRegistry: DatabaseAdapterRegistry | undefined;
  readonly #relationDiagnosticSummaryEnabled: boolean;
  readonly #workspaceCorpusAdmissionPolicy: WorkspaceCorpusAdmissionPolicy;
  #lastInputPaths = new Set<string>();
  #lastExtractorContext: TypeScriptExtractorCacheContext | undefined;

  constructor(options: AtlasEngineOptions = {}) {
    this.#extractorCache = options.extractorCache;
    this.#databaseAdapterRegistry = options.databaseAdapterRegistry;
    this.#relationDiagnosticSummaryEnabled =
      options.relationDiagnosticSummaryEnabled ?? true;
    this.#workspaceCorpusAdmissionPolicy = Object.freeze({
      reAdmittedDependencyStorePrefixes: Object.freeze([
        ...(options.workspaceCorpusAdmissionPolicy
          ?.reAdmittedDependencyStorePrefixes ?? [])
      ])
    });
  }

  index(
    requestedRoot: string,
    profileValues: readonly string[] = ["node:development"],
    mode: IndexMode = "incremental",
    requestedAnalysisContextId: string = SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
    databaseCatalogs: readonly DatabaseCatalog[] = [],
    applicationQueryPolicy: ApplicationQueryResolutionPolicy = {
      bindings: []
    },
    graphExtensions: readonly AtlasGraphExtension[] = [],
    priorWorkspace?: GitWorkspaceSnapshot,
    priorCalibrations: readonly WorkspaceCalibration[] = [],
    preparationPhases: readonly IndexPerformancePhase[] = [],
    observer?: RefreshFailureObserver,
    preparedWorkspace?: GitWorkspaceSnapshot,
    postgresBaselineId?: string
  ): AtlasIndex {
    const indexStarted = performance.now();
    const validatedApplicationQueryPolicy =
      validateApplicationQueryResolutionPolicy(
        applicationQueryPolicy,
        databaseCatalogs
      );
    const analysisContextId = normalizeAnalysisContextId(
      requestedAnalysisContextId
    );
    const profiles = parseProfiles(profileValues);
    observer?.enter("workspace_inventory");
    const inventoryStarted = performance.now();
    if (preparedWorkspace !== undefined) {
      const topology = discoverGitWorkspaceTopology(requestedRoot);
      if (topology.root !== preparedWorkspace.identity.root ||
          topology.projectId !== preparedWorkspace.identity.projectId ||
          topology.worktreeId !== preparedWorkspace.identity.worktreeId) {
        throw new Error("Prepared workspace does not match the requested Git worktree.");
      }
    }
    const workspace = preparedWorkspace ?? discoverGitWorkspace(
      requestedRoot,
      this.#workspaceCorpusAdmissionPolicy
    );
    const inventoryDurationMs = Math.max(0, Math.round((performance.now() - inventoryStarted) * 1_000) / 1_000);
    observer?.complete("workspace_inventory", {
      projectId: workspace.identity.projectId,
      worktreeId: workspace.identity.worktreeId,
      overlayId: workspace.identity.overlayId,
      profileId: profiles.map((profile) => profile.id).join(","),
      processedInputCount: 0,
      payloadSizeCounters: {
        workspaceInputCount: workspace.inputs.length,
        workspaceExcludedInputCount: workspace.excludedInputs.length
      }
    });
    const graphStarted = performance.now();
    const cacheContext = typescriptExtractorCacheContext(
      workspace,
      profiles.map((profile) => profile.id)
    );
    if (this.#lastExtractorContext === undefined && priorWorkspace !== undefined) {
      this.#lastExtractorContext = typescriptExtractorCacheContext(
        priorWorkspace,
        profiles.map((profile) => profile.id)
      );
      this.#lastInputPaths = new Set(priorWorkspace.inputs
        .filter((input) =>
          input.state === "present" && isTypeScriptJavaScriptPath(input.path)
        )
        .map((input) => input.path));
    }
    const expectedDatabaseContextId =
      analysisContextIdForDatabaseCatalogs(databaseCatalogs);
    if (databaseCatalogs.length > 0 &&
      analysisContextId !== expectedDatabaseContextId) {
      throw new TypeError(
        "Database catalogs do not match the requested analysis context."
      );
    }
    const claimedDatabasePaths = new Set<string>();
    for (const catalog of databaseCatalogs) {
      for (const claimedPath of validateDatabaseCatalogScope(
        catalog,
        workspace,
        profiles
      )) {
        claimedDatabasePaths.add(claimedPath);
      }
    }
    for (const extension of graphExtensions) {
      for (const claimedPath of extension.claimedPaths ?? []) {
        claimedDatabasePaths.add(claimedPath);
      }
    }
    const supportedInputs = workspace.inputs.filter(
      (input) =>
        input.state === "present" &&
        isTypeScriptJavaScriptPath(input.path)
    );
    const currentPaths = new Set(supportedInputs.map((input) => input.path));
    const changedFiles: string[] = [];
    const reusedFiles: string[] = [];
    const removedFiles = [...this.#lastInputPaths].filter(
      (filePath) => !currentPaths.has(filePath)
    );
    let persistentCacheHits = 0;
    const invalidation = this.#lastExtractorContext === undefined
      ? undefined
      : this.#lastExtractorContext.extractorFingerprint !==
          cacheContext.extractorFingerprint
        ? {
            reason: "extractor_schema_changed" as const,
            scope: "all_supported_inputs" as const,
            affectedFiles: supportedInputs.length
          }
        : this.#lastExtractorContext.configurationFingerprint !==
            cacheContext.configurationFingerprint
          ? {
              reason: "configuration_changed" as const,
              scope: "all_supported_inputs" as const,
              affectedFiles: supportedInputs.length
            }
          : undefined;

    if (mode === "full" || invalidation !== undefined || this.#lastExtractorContext?.cacheNamespace !== cacheContext.cacheNamespace) {
      this.#cache.clear();
    }
    for (const removed of removedFiles) {
      this.#cache.delete(removed);
    }
    const cacheKeyByPath = new Map<string, string>();
    for (const input of supportedInputs) {
      const cached = this.#cache.get(input.path);
      if (
        mode === "incremental" &&
        cached?.contentHash === input.contentHash
      ) {
        continue;
      }
      cacheKeyByPath.set(
        input.path,
        typescriptExtractorCacheKey(cacheContext, input)
      );
    }
    observer?.enter("extractor_cache_lookup");
    const cacheLookupStarted = performance.now();
    const persistedByKey = this.#extractorCache?.getMany(
      [...cacheKeyByPath.values()]
    ) ?? new Map<string, unknown>();
    const cacheLookupDurationMs = performance.now() - cacheLookupStarted;
    observer?.complete("extractor_cache_lookup", {
      payloadSizeCounters: {
        extractorCacheRequested: cacheKeyByPath.size,
        extractorCacheHits: persistedByKey.size
      }
    });
    const pendingCacheEntries: ExtractorCacheEntry[] = [];
    let typescriptExtractionDurationMs = 0;
    const isCommonJs = createCommonJsInputClassifier(workspace);
    const includeNodeGuards = profiles.some(profile => profile.target === "node");
    observer?.enter("typescript_extraction");
    for (const [ordinal, input] of supportedInputs.entries()) {
      observer?.update({
        currentInputDigest: input.contentHash,
        operationKind: "typescript_extraction",
        objectKind: "workspace_input",
        batchOrdinal: ordinal,
        processedInputCount: ordinal
      });
      const cached = this.#cache.get(input.path);
      if (
        mode === "incremental" &&
        cached?.contentHash === input.contentHash
      ) {
        reusedFiles.push(input.path);
      } else {
        const cacheKey = cacheKeyByPath.get(input.path);
        if (cacheKey === undefined) {
          throw new Error("Extractor cache key preparation is inconsistent.");
        }
        const persisted = readCachedTypeScriptFacts(
          persistedByKey.get(cacheKey),
          input
        );
        let facts = persisted;
        if (facts === undefined) {
          const extractionStarted = performance.now();
          facts = extractTypeScriptWorkspaceFile(input, workspace.identity.root, isCommonJs(input), includeNodeGuards);
          typescriptExtractionDurationMs += performance.now() - extractionStarted;
        }
        if (persisted === undefined) {
          // A resource failure must be retried on another machine/process.
          if (!facts.parseFailures.length) pendingCacheEntries.push({ cacheKey, payload: facts });
          changedFiles.push(input.path);
        } else {
          persistentCacheHits += 1;
          reusedFiles.push(input.path);
        }
        this.#cache.set(input.path, {
          contentHash: input.contentHash,
          facts
        });
      }
      observer?.update({
        lastSuccessfulInputDigest: input.contentHash,
        processedInputCount: ordinal + 1
      });
    }
    observer?.complete("typescript_extraction", {
      processedInputCount: supportedInputs.length,
      payloadSizeCounters: {
        typescriptSupportedInputCount: supportedInputs.length,
        changedTypeScriptInputCount: changedFiles.length,
        reusedTypeScriptInputCount: reusedFiles.length
      }
    });
    observer?.enter("extractor_cache_publication");
    const cachePublicationStarted = performance.now();
    this.#extractorCache?.putMany(pendingCacheEntries);
    const cachePublicationDurationMs =
      performance.now() - cachePublicationStarted;
    observer?.complete("extractor_cache_publication", {
      cacheRowsWritten: pendingCacheEntries.length
    });
    this.#lastInputPaths = currentPaths;
    this.#lastExtractorContext = cacheContext;

    const extractedFacts = supportedInputs
      .map((input) => this.#cache.get(input.path)?.facts)
      .filter((item): item is TypeScriptFileFacts => item !== undefined);
    const facts = applyTypeScriptExternalCallTargets(extractedFacts, profiles,
      graphExtensions.flatMap((extension) => extension.externalTypeScriptCalls ?? []));
    observer?.enter("application_linkage", "application_query_analysis");
    const applicationQueryStarted = performance.now();
    const inferredCatalogIds = [...new Set(graphExtensions.flatMap(extension =>
      extension.inferredApplicationQueryCatalogId === undefined ? [] : [extension.inferredApplicationQueryCatalogId]))];
    const connectionCatalogs = graphExtensions.flatMap(extension =>
      extension.applicationQueryConnectionCatalogs === undefined ? [] : [extension.applicationQueryConnectionCatalogs]);
    const applicationQueries = databaseCatalogs.length === 0
      ? undefined
      : analyzeApplicationQueries(
        supportedInputs,
        workspace,
        profiles,
        databaseCatalogs,
        validatedApplicationQueryPolicy,
        this.#databaseAdapterRegistry,
        connectionCatalogs.length === 0 && inferredCatalogIds.length === 1 ? inferredCatalogIds[0] : undefined,
        connectionCatalogs.length === 1 ? connectionCatalogs[0] : undefined
      );
    const applicationQueryDurationMs =
      performance.now() - applicationQueryStarted;
    observer?.complete("application_linkage", {
      payloadSizeCounters: {
        applicationQueryCount: applicationQueries?.queries.length ?? 0
      }
    });
    const jvmInputs = workspace.inputs.filter((item) => item.state === "present" && !archivedCopy(item.path) && /\.(?:kt|java)$/u.test(item.path));
    const compilerLibraryVersion = verifiedTypeScriptLibraryVersion();
    const databaseSnapshotKeys = [
      "typescript-receiver-flow@1",
      auxiliaryId+"@"+auxiliaryVersion,
      `typescript-compiler-libraries:${compilerLibraryVersion}`,
      ...(jvmInputs.length ? [`${JVM_SOURCE_ID}@${JVM_SOURCE_VERSION}`] : []),
      ...(postgresBaselineId === undefined ? [] : [`postgres-baseline:${postgresBaselineId}`]),
      `workspace-corpus-admission:${WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION}`,
      `typescript-extractor:${TYPESCRIPT_EXTRACTOR_ID}@${TYPESCRIPT_EXTRACTOR_VERSION}`,
      `typescript-extractor-semantics:${cacheContext.extractorFingerprint}`,
      DATABASE_CATALOG_GRAPH_SNAPSHOT_KEY,
      this.#relationDiagnosticSummaryEnabled
        ? RELATION_DIAGNOSTIC_GENERATION_PROVENANCE_KEY
        : RELATION_DIAGNOSTIC_DISABLED_GENERATION_PROVENANCE_KEY,
      ...databaseCatalogs.map((catalog) => catalog.id),
      ...graphExtensions.flatMap((extension) => extension.snapshotKeys),
      ...(databaseCatalogs.length === 0
        ? []
        : [
          `application-query-analysis:${APPLICATION_QUERY_ANALYSIS_VERSION}`,
          `application-query-linker:${APPLICATION_QUERY_LINKER_VERSION}`,
          applicationQueryResolutionPolicyKey(
            validatedApplicationQueryPolicy
          ),
          ...applicationQueryOperationSnapshotKeys(
            databaseCatalogs,
            this.#databaseAdapterRegistry
          )
        ])
    ];
    observer?.enter("graph_assembly", "typescript_and_database_graph");
    const builder = createAnalysisGraphBuilder(
      workspace,
      profiles,
      analysisContextId,
      databaseSnapshotKeys
    );
    if (this.#relationDiagnosticSummaryEnabled) beginSites(builder, workspace.inputs);
    const relationDiagnostics = createRelationDiagnosticAccumulator({
      projectId: workspace.identity.projectId,
      worktreeId: workspace.identity.worktreeId,
      profiles: profiles.map((profile) => profile.id),
      generationId: builder.snapshotId
    });
    const admitAggregates = (
      producerId: RelationDiagnosticProducerId,
      producerVersion: string,
      aggregates: readonly RelationDiagnosticAggregate[]
    ): void => {
      for (const aggregate of aggregates) {
        relationDiagnostics.admitCount({
          producerId,
          producerVersion,
          ...aggregate
        });
      }
    };
    const graphBuilderDiagnosticStart = relationDiagnostics.totalAttempts;
    const sqlDispatchCandidates = new Set(applicationQueries?.uncertainties.flatMap(query =>
      query.apiName === "execute" && query.callLocation
        ? [sourceInvocationKey(query.callLocation, query.profileId)] : []));
    const typescriptGraphStarted = performance.now();
    const jvm = contributeJvmSources(builder, workspace, jvmInputs, profiles);
    const buildResult = buildTypeScriptGraph(
      workspace,
      profiles,
      supportedInputs,
      facts,
      {
        analysisContextId,
        builder,
        sqlDispatchCandidates,
        additionalSnapshotKeys: databaseSnapshotKeys,
        relationDiagnostics
      }
    );
    if (
      relationDiagnostics.totalAttempts - graphBuilderDiagnosticStart !==
        buildResult.unknownRelations
    ) {
      throw new Error(
        "TypeScript graph-builder relation diagnostic reconciliation failed."
      );
    }
    for (const path of jvm.claimed) claimedDatabasePaths.add(path);
    for (const file of facts) for (const site of file.unresolvedSyntax ?? [])
      recordSite(builder, "typescript_extractor", site.reason, site.location);
    const remainingExtractorFacts = facts.map((file) =>
      afterUnsupportedCallRecovery(file, buildResult.recoveredUnsupportedCalls.get(file.path) ?? 0)
    );
    const extractorUnknownRelations = exactUnknownRelationSum(
      remainingExtractorFacts.map((item) => item.unknownRelations)
    );
    const extractorRelationDiagnostics = remainingExtractorFacts.flatMap(
      (item) => item.unknownRelationDiagnostics
    );
    if (exactUnknownRelationSum(extractorRelationDiagnostics.map((item) => item.count)) !== extractorUnknownRelations) {
      throw new Error("TypeScript extractor relation diagnostic reconciliation failed.");
    }
    admitAggregates("typescript_extractor", TYPESCRIPT_EXTRACTOR_DIAGNOSTIC_PRODUCER_VERSION, extractorRelationDiagnostics);
    const typescriptGraphDurationMs = performance.now() - typescriptGraphStarted;
    const databaseGraphStarted = performance.now();
    const databaseContribution = contributeDatabaseCatalogs(
      builder,
      databaseCatalogs
    );
    const databaseGraphDurationMs = performance.now() - databaseGraphStarted;
    observer?.complete("graph_assembly", {
      payloadSizeCounters: {
        databaseCatalogCount: databaseCatalogs.length,
        databaseObjectCount: databaseContribution.objects.length
      }
    });
    observer?.enter("application_linkage", "application_and_framework_linkage");
    const applicationLinkageStarted = performance.now();
    const applicationQueryLinks = applicationQueries === undefined
      ? {
        linkedTargets: 0,
        unresolvedQueries: 0,
        relationDiagnostics: Object.freeze([]),
        truncated: false
      }
      : linkApplicationQueries(
        builder,
        workspace,
        profiles,
        databaseCatalogs,
        databaseContribution.objects,
        applicationQueries.queries,
        applicationQueries.uncertainties.filter(query => query.apiName !== "execute" || !query.callLocation ||
          !buildResult.nonSqlDispatchSites.has(sourceInvocationKey(query.callLocation, query.profileId))),
        validatedApplicationQueryPolicy,
        this.#databaseAdapterRegistry
      );
    const applicationLinkageDurationMs =
      performance.now() - applicationLinkageStarted;
    const frameworkLinkageStarted = performance.now();
    const extensionResults = graphExtensions.map((extension) =>
      extension.contribute({
        builder,
        workspace,
        profiles,
        databaseObjects: databaseContribution.objects
      })
    );
    jvm.linkHttpRoutes();
    if (
      exactUnknownRelationSum(
        databaseContribution.relationDiagnostics.map((item) => item.count)
      ) !== databaseContribution.unknownRelations
    ) {
      throw new Error(
        "Database catalog relation diagnostic reconciliation failed."
      );
    }
    admitAggregates(
      "database_catalog_graph",
      DATABASE_CATALOG_GRAPH_DIAGNOSTIC_PRODUCER_VERSION,
      databaseContribution.relationDiagnostics
    );
    if (
      exactUnknownRelationSum(
        applicationQueryLinks.relationDiagnostics.map((item) => item.count)
      ) !== applicationQueryLinks.unresolvedQueries
    ) {
      throw new Error(
        "Application query relation diagnostic reconciliation failed."
      );
    }
    admitAggregates(
      "application_query_linker",
      APPLICATION_QUERY_DIAGNOSTIC_PRODUCER_VERSION,
      applicationQueryLinks.relationDiagnostics
    );
    const extensionUnknownRelations: number[] = [];
    for (const result of extensionResults) {
      const declaredTotal = result.unknownRelations ?? 0;
      const contributions = result.unknownRelationContributions ?? [];
      const contributionTotal = exactUnknownRelationSum(
        contributions.map((item) => item.count)
      );
      if (declaredTotal !== contributionTotal) {
        throw new Error(
          "Graph extension relation diagnostic reconciliation failed."
        );
      }
      for (const contribution of contributions) {
        relationDiagnostics.admitCount(contribution);
      }
      extensionUnknownRelations.push(declaredTotal);
    }
    const unknownRelations = exactUnknownRelationSum([
      extractorUnknownRelations,
      buildResult.unknownRelations,
      databaseContribution.unknownRelations,
      applicationQueryLinks.unresolvedQueries,
      ...extensionUnknownRelations
    ]);
    const finalizedRelationDiagnostics = relationDiagnostics.finalize();
    if (
      finalizedRelationDiagnostics.summary.totalAttempts !== unknownRelations
    ) {
      throw new Error("Global relation diagnostic reconciliation failed.");
    }
    const frameworkLinkageDurationMs =
      performance.now() - frameworkLinkageStarted;
    observer?.complete("application_linkage", {
      payloadSizeCounters: {
        applicationLinkedTargetCount: applicationQueryLinks.linkedTargets,
        applicationUnresolvedQueryCount: applicationQueryLinks.unresolvedQueries,
        graphExtensionCount: graphExtensions.length,
        relationDiagnosticAttemptCount:
          finalizedRelationDiagnostics.summary.totalAttempts
      }
    });
    observer?.enter("graph_finalization");
    const graphFinalizationStarted = performance.now();
    const auxiliary = linkWorkspaceInputs(builder,workspace,profiles);
    const graph = builder.build();
    const graphFinalizationDurationMs =
      performance.now() - graphFinalizationStarted;
    observer?.complete("graph_finalization", {
      generationId: graph.snapshotId,
      generationState: "built",
      processedEntityCount: graph.entities.length,
      processedEdgeCount: graph.edges.length,
      payloadSizeCounters: {
        entityCount: graph.entities.length,
        edgeCount: graph.edges.length
      }
    });
    const extractorCoverage: ExtractorCoverage = {
      extractorId: TYPESCRIPT_EXTRACTOR_ID,
      extractorVersion: TYPESCRIPT_EXTRACTOR_VERSION,
      semanticIdentity: cacheContext.extractorFingerprint,
      compilerLibraryVersion,
      subject:
        "TypeScript and JavaScript AST, imports, exports, and proven direct calls",
      status: "supported"
    };
    const databaseCompleteness = databaseCompletenessInputs(databaseCatalogs);
    const freshnessStarted = performance.now();
    const overlayFreshness = verifyGitWorkspaceFreshness(workspace);
    const freshnessDurationMs = performance.now() - freshnessStarted;
    const partialInputs = new Map(extensionResults.flatMap(r => r.partialInputs ?? []).map(item => [item.path, item]));
    const scope: AnalysisScope = {
      projectId: workspace.identity.projectId,
      revision: workspace.identity.revision,
      worktreeId: workspace.identity.worktreeId,
      analysisContextId,
      ...(postgresBaselineId === undefined ? {} : { postgresBaselineId }),
      overlayId: workspace.identity.overlayId,
      stagedOverlayId: workspace.identity.stagedOverlayId,
      unstagedOverlayId: workspace.identity.unstagedOverlayId,
      overlayFreshness,
      profiles: profiles.map((profile) => profile.id),
      extractors: [
        extractorCoverage,
        ...auxiliary.coverage,
        ...(jvmInputs.length === 0 ? [] : [{
          extractorId: JVM_SOURCE_ID, extractorVersion: JVM_SOURCE_VERSION, status: "partial" as const,
          subject: "Kotlin and Java declarations, imports, source-set tests and selected type and call references",
          detail: `${jvm.claimed.size} of ${jvmInputs.length} source files parsed. Classpath, overload and runtime dispatch coverage is partial.`
        }]),
        ...databaseCompleteness.extractors,
        ...(applicationQueries === undefined
          ? []
          : [applicationQueries.coverage]),
        ...extensionResults.flatMap((result) => result.extractors ?? [])
      ],
      parseFailures: [
        ...facts.flatMap((item) => item.parseFailures),
        ...jvm.failures,
        ...migrationReview(databaseCompleteness.parseFailures,workspace),
        ...(applicationQueries?.parseFailures ?? []),
        ...extensionResults.flatMap((result) => result.parseFailures ?? [])
      ],
      skippedInputs: skippedInputsFor(
        workspace,
        new Set([...claimedDatabasePaths, ...buildResult.jsonModulePaths])
      ).map(item => partialInputs.get(item.path) ?? auxiliary.partial.get(item.path) ?? (archivedCopy(item.path) ? {...item,reason:"Archived source snapshot. Verify whether build inputs include this copy."} : item)),
      unknownRelations,
      staleEvidence: databaseCatalogs.reduce(
        (total, catalog) =>
          total + catalog.objects.reduce(
            (objectTotal, object) =>
              objectTotal +
              object.evidence.filter((item) => item.stale).length +
              object.references.reduce(
                (referenceTotal, reference) =>
                  referenceTotal +
                  reference.evidence.filter((item) => item.stale).length,
                0
              ),
            0
          ),
        0
      ),
      truncated:
        auxiliary.truncated || jvm.truncated || (applicationQueries?.truncated ?? false) ||
        applicationQueryLinks.truncated ||
        extensionResults.some((result) => result.truncated === true),
      generatedAt: workspace.identity.generatedAt
    };

    const performancePhase = (
      phaseName: IndexPerformancePhaseName,
      durationMs: number,
      counts: Readonly<Record<string, number>> = {}
    ): IndexPerformancePhase => Object.freeze({
      phase: phaseName,
      durationMs: Math.max(0, Math.round(durationMs * 1_000) / 1_000),
      counts: Object.freeze({ ...counts })
    });
    const performanceReceipt: IndexPerformanceReceipt = Object.freeze({
      schemaVersion: "1",
      phases: Object.freeze([
        ...preparationPhases,
        performancePhase("extractor_cache_lookup", cacheLookupDurationMs, {
          requested: cacheKeyByPath.size,
          hits: persistentCacheHits
        }),
        performancePhase("typescript_extraction", typescriptExtractionDurationMs, {
          files: changedFiles.length
        }),
        performancePhase(
          "extractor_cache_serialization_publication",
          cachePublicationDurationMs,
          { entries: pendingCacheEntries.length }
        ),
        performancePhase("application_query_extraction", applicationQueryDurationMs, {
          catalogs: databaseCatalogs.length,
          queries: applicationQueries?.queries.length ?? 0
        }),
        performancePhase("typescript_graph_assembly", typescriptGraphDurationMs, {
          files: supportedInputs.length
        }),
        performancePhase("database_graph_assembly", databaseGraphDurationMs, {
          catalogs: databaseCatalogs.length,
          objects: databaseContribution.objects.length
        }),
        performancePhase("application_database_linkage", applicationLinkageDurationMs, {
          linkedTargets: applicationQueryLinks.linkedTargets
        }),
        performancePhase("framework_linkage_extraction", frameworkLinkageDurationMs, {
          extensions: graphExtensions.length
        }),
        performancePhase("graph_finalization", graphFinalizationDurationMs, {
          entities: graph.entities.length,
          edges: graph.edges.length
        }),
        performancePhase("workspace_freshness_verification", freshnessDurationMs, {
          inputs: workspace.inputs.length
        })
      ])
    });
    const base = {
      graph,
      scope,
      completeness: evaluateCompleteness(scope),
      profiles,
      workspace,
      ...(this.#relationDiagnosticSummaryEnabled
        ? {
            relationSites: finishSites(builder, finalizedRelationDiagnostics.summary.primaryReasonTotals)!,
            relationDiagnostics: finalizedRelationDiagnostics,
            relationDiagnosticAvailability: {
              state: "available" as const,
              summary: finalizedRelationDiagnostics.summary
            }
          }
        : {
            relationDiagnosticAvailability:
              RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY
          }),
      statistics: {
        workspaceInputs: workspace.inputs.length,
        indexedFiles: supportedInputs.length + jvm.claimed.size,
        changedFiles: changedFiles.sort(),
        reusedFiles: reusedFiles.sort(),
        removedFiles: removedFiles.sort(),
        entities: graph.entities.length,
        edges: graph.edges.length,
        persistentCacheHits,
        performance: performanceReceipt,
        ...(invalidation === undefined ? {} : { invalidation })
      }
    };
    const graphDurationMs = Math.max(0, Math.round((performance.now() - graphStarted) * 1_000) / 1_000);
    observer?.enter("calibration_derivation");
    const calibrationResult = buildWorkspaceCalibrationsDetailed(base, priorCalibrations);
    observer?.complete("calibration_derivation", {
      payloadSizeCounters: {
        calibrationCount: calibrationResult.calibrations.length,
        eligibilityDecisionCount: calibrationResult.eligibility.length,
        calibrationModuleCount: calibrationResult.calibrations.reduce(
          (total, item) => total + item.modules.length,
          0
        ),
        calibrationMembershipCount: calibrationResult.calibrations.reduce(
          (total, item) => total + item.memberships.length,
          0
        ),
        calibrationSeedCount: calibrationResult.calibrations.reduce(
          (total, item) => total + item.seeds.length,
          0
        ),
        calibrationCompletenessCount: calibrationResult.calibrations.reduce(
          (total, item) => total + item.scopedCompleteness.length,
          0
        ),
        calibrationTestMappingCount: calibrationResult.calibrations.reduce(
          (total, item) => total + item.testMappings.length,
          0
        )
      }
    });
    observer?.enter("projection_derivation", "calibration_status_summary");
    const projectionStarted = performance.now();
    const calibrationSummary = calibrationStatusSummary(calibrationResult.calibrations, calibrationResult.execution);
    const projectionDurationMs = Math.max(0, Math.round((performance.now() - projectionStarted) * 1_000) / 1_000);
    observer?.complete("projection_derivation", {
      payloadSizeCounters: {
        calibrationStatusProjectionBytes:
          Buffer.byteLength(JSON.stringify(calibrationSummary), "utf8")
      }
    });
    const phase = (
      phaseName: CalibrationPhaseReceipt["phase"],
      durationMs: number,
      state: CalibrationPhaseReceipt["state"],
      version: string,
      counts: Readonly<Record<string, number>>
    ): CalibrationPhaseReceipt => Object.freeze({
      phase: phaseName,
      durationMs,
      state,
      inputGeneration: graph.snapshotId,
      versionDigest: sha256(version),
      counts: Object.freeze({ ...counts }),
      failureStatus: "ok"
    });
    const derivationPhases = calibrationResult.execution.phases.filter((item) => item.phase !== "total");
    const totalDurationMs = Math.max(0, Math.round((performance.now() - indexStarted) * 1_000) / 1_000);
    const calibrationExecution: CalibrationExecutionReceipt = Object.freeze({
      ...calibrationResult.execution,
      phases: Object.freeze([
        phase("repository_inventory", inventoryDurationMs, "recomputed", "git-workspace-v1", { inputs: workspace.inputs.length }),
        phase("generation_lookup", 0, priorCalibrations.length > 0 ? "reused" : "skipped", "generation-store-v1", { priorCalibrations: priorCalibrations.length }),
        phase("graph_refresh_extraction", graphDurationMs, "recomputed", `${TYPESCRIPT_EXTRACTOR_ID}@${TYPESCRIPT_EXTRACTOR_VERSION}`, { changedFiles: changedFiles.length, reusedFiles: reusedFiles.length, entities: graph.entities.length, edges: graph.edges.length }),
        ...derivationPhases,
        phase("persistence", 0, "skipped", "sqlite-publication-v1", { records: 0 }),
        phase("status_report_projection", projectionDurationMs, "recomputed", "calibration-status-v2", { profiles: calibrationResult.calibrations.length }),
        phase("total", totalDurationMs, "recomputed", "calibration-execution-v1", { profiles: calibrationResult.calibrations.length })
      ]),
      totalDurationMs
    });
    return {
      ...base,
      calibrations: calibrationResult.calibrations,
      calibrationSummary,
      calibrationExecution,
      calibrationEligibility: calibrationResult.eligibility
    };
  }
}

export function normalizedSemanticManifest(index: AtlasIndex): string {
  return JSON.stringify({
    formatVersion: 1,
    scope: {
      projectId: index.scope.projectId,
      revision: index.scope.revision,
      worktreeId: index.scope.worktreeId,
      analysisContextId: index.scope.analysisContextId,
      postgresBaselineId: index.scope.postgresBaselineId,
      overlayId: index.scope.overlayId,
      stagedOverlayId: index.scope.stagedOverlayId,
      unstagedOverlayId: index.scope.unstagedOverlayId,
      profiles: [...index.scope.profiles],
      extractors: [...index.scope.extractors].sort((left, right) => {
        const leftKey = `${left.extractorId}\u0000${left.extractorVersion}`;
        const rightKey = `${right.extractorId}\u0000${right.extractorVersion}`;
        return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
      })
    },
    graph: {
      snapshotId: index.graph.snapshotId,
      semantic: JSON.parse(semanticGraphSignature(index.graph)) as unknown
    }
  });
}
