import { reserveRefresh } from "../sqlite/atlas-state-location.js";
import { sitePage } from "../../core/application/relation-sites.js";
import { functionPage } from "../../core/application/function-page.js";
import { inputCoverage } from "../../core/application/input-coverage.js";
import { readImpactBaseline } from "../../core/application/change-impact-comparison.js";
import type { ContextCheck } from "../../core/application/verified-context.js";
import { projectCoverage } from "../../core/application/project-coverage.js";
import { withKotlinReceiverEvidence } from "../../core/application/kotlin-receiver-evidence.js";
import { resolveEntityReference } from "../../core/application/graph-queries.js";
import { readVerifiedContext, saveVerifiedContext, readMapPin } from "../sqlite/verified-context-store.js";
import { verifyMapPin, type MapPin } from "../../core/application/change-mini-map.js";
import { bindTestTrace, checkTraceSyntax, spanKey, withTestTraces, type TestTrace } from "../../core/application/test-observations.js";
import { verifySourceLink, withVerifiedSourceLinks, type SourceLinkProposal, type SourceLinkResult } from
  "../../core/application/verified-source-links.js";
import type { GenerationLookup } from "../../core/application/ports/generation-store.js";
import { suggestImpactSymbol, withSymbolSearch, type SymbolSearch } from "../needle3/impact-symbol.js";
import {
  LocalAtlasDaemon,
  discoverGitWorkspace,
  evaluateCompleteness,
  explainQuery,
  impactQuery,
  parseProfiles,
  pathQuery,
  projectApplicationDatabaseReferenceDiagnostics,
  withoutIndexPerformance,
  type AnalysisScope,
  type CompletenessReport,
  type GraphEntity,
  type AtlasIndex
} from "../../core/index.js";
import {
  inspectAtlasStateLocation,
  prepareAtlasStateLocation,
  resolveAtlasStateLocation,
  SqliteAtlasStore,
  type AtlasStateLocation,
  type AtlasStateLocationOptions
} from "../sqlite/index.js";
import {
  createBuiltInDatabaseAdapterRegistry,
  isCompatibleBuiltInGeneration,
  isCompatibleBuiltInMetadata,
  isReusableBuiltInGeneration,
  prepareBuiltInSourceIntent
} from "../database/index.js";
import { isTypeScriptJavaScriptPath } from
  "../../core/extraction/typescript-extractor.js";
import {
  type ApplicationDatabaseReferenceDiagnosticVisibility,
  type RelationDiagnosticAvailability
} from "../../core/domain/relation-diagnostics.js";
import {
  parseRelationDiagnosticMode,
  type RelationDiagnosticMode
} from
  "../../core/application/relation-diagnostic-mode.js";
import type {
  RefreshFailureObserver
} from "../../core/application/refresh-failure-observer.js";
import {
  attachAtlasRefreshProvenance,
  atlasMcpError,
  normalizeAtlasMcpError,
  normalizeAtlasRefreshError,
  type AtlasRefreshFailureContext
} from "./mcp-errors.js";
import { RefreshProvenanceTracker } from "./refresh-provenance.js";
import {
  WorkspaceNotAuthorizedError,
  WorkspaceRootAuthorizer,
  type AuthorizedWorkspaceRoot
} from "./workspace-root-authorizer.js";
import {
  atlasToolNames,
  type AtlasCapabilities,
  type AtlasExplainInput,
  type AtlasImpactInput,
  type AtlasPathInput,
  type AtlasRefreshData,
  type AtlasRefreshInput,
  type AtlasStatusData,
  type AtlasStatusInput,
  type AtlasWorkspaceInput
} from "./tool-contracts.js";

export const atlasMcpLimits = {
  maxPaths: 100,
  maxDepth: 100,
  maxResults: 500,
  maxOutputBytes: 1_000_000
} as const;

const maxScopeReceiptItems = 128;

function databaseReferenceDiagnosticReceipt(
  availability: RelationDiagnosticAvailability | undefined
): { readonly databaseReferenceDiagnostics:
ApplicationDatabaseReferenceDiagnosticVisibility } | Record<string, never> {
  const projection = projectApplicationDatabaseReferenceDiagnostics(
    availability
  );
  return projection === undefined
    ? {}
    : { databaseReferenceDiagnostics: projection };
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function boundedReceiptScope(scope: AnalysisScope): AnalysisScope {
  const receiptTruncated =
    scope.parseFailures.length > maxScopeReceiptItems ||
    scope.skippedInputs.length > maxScopeReceiptItems;
  const parseFailures = (receiptTruncated
    ? [...scope.parseFailures]
    .sort((left, right) => compareCodePoints(
      JSON.stringify(left),
      JSON.stringify(right)
    ))
    .slice(0, maxScopeReceiptItems)
    : scope.parseFailures);
  const skippedInputs = (receiptTruncated
    ? [...scope.skippedInputs]
    .sort((left, right) => compareCodePoints(
      JSON.stringify(left),
      JSON.stringify(right)
    ))
    .slice(0, maxScopeReceiptItems)
    : scope.skippedInputs);
  return {
    projectId: scope.projectId,
    revision: scope.revision,
    worktreeId: scope.worktreeId,
    ...(scope.analysisContextId === undefined
      ? {}
      : { analysisContextId: scope.analysisContextId }),
    ...(scope.postgresBaselineId === undefined ? {} : { postgresBaselineId: scope.postgresBaselineId }),
    overlayId: scope.overlayId,
    stagedOverlayId: scope.stagedOverlayId,
    unstagedOverlayId: scope.unstagedOverlayId,
    overlayFreshness: scope.overlayFreshness,
    profiles: scope.profiles,
    extractors: scope.extractors.map((extractor) => ({
      extractorId: extractor.extractorId,
      extractorVersion: extractor.extractorVersion,
      subject: extractor.subject,
      status: extractor.status,
      ...(extractor.detail === undefined ? {} : { detail: extractor.detail })
    })),
    parseFailures,
    skippedInputs,
    unknownRelations: scope.unknownRelations,
    staleEvidence: scope.staleEvidence,
    truncated: scope.truncated || receiptTruncated,
    generatedAt: scope.generatedAt
  };
}

export function projectBoundedMcpReceipt<
  T extends {
    readonly scope: AnalysisScope;
    readonly completeness: CompletenessReport;
  }
>(receipt: T): T {
  const scope = boundedReceiptScope(receipt.scope);
  return {
    ...receipt,
    scope,
    completeness: evaluateCompleteness(scope)
  };
}

import { runningExtractorVersions } from "../database/built-in-generation-reuse.js";

export const atlasMcpCapabilities: AtlasCapabilities = {
  apiVersion: "1",
  extractorVersions: runningExtractorVersions,
  transport: "stdio",
  persistence: "sqlite-immutable-generations",
  tools: atlasToolNames,
  profiles: [
    "node:development",
    "node:test",
    "node:production",
    "browser:development",
    "browser:test",
    "browser:production",
    "edge:development",
    "edge:test",
    "edge:production"
  ],
  limits: atlasMcpLimits,
  hooksRequired: false
};

interface AtlasMcpSession {
  readonly store: SqliteAtlasStore;
  readonly daemon: LocalAtlasDaemon;
  readonly mode: "read" | "write";
}

interface ResolvedWorkspace {
  readonly root: string;
  readonly profiles: readonly string[];
  readonly session?: AtlasMcpSession;
  readonly authorized: AuthorizedWorkspaceRoot;
  readonly workspace?: ReturnType<typeof discoverGitWorkspace>;
}

export interface AtlasMcpServiceOptions {
  readonly authorizedRoots?: readonly string[];
  readonly stateLocation?: AtlasStateLocationOptions;
  readonly relationDiagnosticMode?: RelationDiagnosticMode;
  readonly refreshFailureObserverFactory?: () => RefreshFailureObserver;
}

import { compactFileInventory, compactVerifiedPlan, diagnoseFiles, diagnoseLocators, summarizeImpact, verifiedContextPlan } from "../../core/application/change-workflow.js";
import type { WorkspaceFileHashCache } from "../../core/workspace/bounded-workspace-file.js";
import { releaseReadiness } from "../../core/application/release-readiness.js";
import { reviewCommits } from "../review/commit-review.js";

export class AtlasMcpService {
  readonly #sessions = new Map<string, AtlasMcpSession>();
  readonly #fileHashes = new Map<string, WorkspaceFileHashCache>();
  readonly #authorizer: WorkspaceRootAuthorizer;
  readonly #stateLocation: AtlasStateLocationOptions;
  readonly #relationDiagnosticMode: RelationDiagnosticMode;
  readonly #refreshFailureObserverFactory:
    | (() => RefreshFailureObserver)
    | undefined;
  #closed = false;

  constructor(
    options: AtlasMcpServiceOptions = {},
    authorizer = new WorkspaceRootAuthorizer(options.authorizedRoots ?? [])
  ) {
    this.#authorizer = authorizer;
    this.#stateLocation = options.stateLocation ?? {};
    this.#relationDiagnosticMode = parseRelationDiagnosticMode(
      options.relationDiagnosticMode,
    );
    this.#refreshFailureObserverFactory = options.refreshFailureObserverFactory;
  }

  replaceProtocolRoots(roots: readonly string[]): void {
    this.#authorizer.replaceProtocolRoots(roots);
  }

  status(input: AtlasStatusInput): AtlasStatusData {
    const resolved = this.#resolve(input, "read");
    const workspace = resolved.workspace;
    if (workspace === undefined) {
      throw atlasMcpError("INTERNAL_ERROR", "Workspace discovery failed.");
    }
    if (resolved.session === undefined) {
      const scope = missingGenerationScope(
        workspace.identity,
        resolved.profiles,
      );
      return this.#bounded({
        indexed: false,
        generationCompatibility: "not_indexed",
        workspace: workspace.identity,
        scope,
        completeness: evaluateCompleteness(scope),
        projectCoverage: projectCoverage(workspace),
        capabilities: atlasMcpCapabilities,
      });
    }
    const current = resolved.session.daemon.readLatestCurrentStatus(
      workspace,
      resolved.profiles,
    );
    this.#revalidate(resolved);
    if (current === undefined) {
      const scope = missingGenerationScope(
        workspace.identity,
        resolved.profiles,
      );
      return this.#bounded({
        indexed: false,
        generationCompatibility: "not_indexed",
        workspace: workspace.identity,
        scope,
        completeness: evaluateCompleteness(scope),
        projectCoverage: projectCoverage(workspace),
        capabilities: atlasMcpCapabilities,
      });
    }
    const scope = input.compact ? boundedReceiptScope({
      ...current.scope,
      parseFailures: current.scope.parseFailures.slice(0, 3),
      skippedInputs: current.scope.skippedInputs.slice(0, 3)
    }) : boundedReceiptScope(current.scope);
    const counts = inputCoverage(current.scope,current.relationDiagnosticAvailability);
    const compatible = current.catalogGraphCurrent && isCompatibleBuiltInMetadata(current, this.#relationDiagnosticMode);
    const request = input.relationPage ?? input.functionPage;
    if (input.relationPage && input.functionPage) throw atlasMcpError("INVALID_ARGUMENT", "Select one inventory per page.");
    if (request && (!compatible || request.snapshotId !== current.snapshotId || current.scope.overlayFreshness !== "fresh"))
      throw atlasMcpError("STALE_WORKSPACE", "Select the current compatible fresh generation before paging.", true);
    if (input.relationPage && !current.relationSites)
      throw atlasMcpError("INVALID_ARGUMENT", "No relation sites in this generation.");
    const inventory = input.functionPage ? this.#readCurrent(resolved) : undefined;
    if (inventory && (inventory.graph.snapshotId !== current.snapshotId || inventory.scope.overlayFreshness !== "fresh"))
      throw atlasMcpError("STALE_WORKSPACE", "Generation changed while loading functions.", true);
    const completeness = input.compact ? {
      ...current.completeness,
      blockingReasons: [...new Map(current.completeness.blockingReasons.map(reason => [reason.code, reason])).values()],
      advisoryReasons: [...new Map(current.completeness.advisoryReasons.map(reason => [reason.code, reason])).values()]
    } : scope === current.scope ? current.completeness : evaluateCompleteness(scope);
    return this.#bounded({
      indexed: true,
      ...(current.relationSites ? {relationSummary: {located: current.relationSites.rows.length,
        unlocated: current.relationSites.total - current.relationSites.rows.length}} : {}),
      ...(input.relationPage ? {relationPage: sitePage(current.relationSites, current.snapshotId, input.relationPage)} : {}),
      ...(inventory && input.functionPage ? {functionPage: functionPage(inventory, input.functionPage)} : {}),
      inputCoverage: counts,
      projectCoverage: projectCoverage(workspace, {
        snapshotId: current.snapshotId, scope: current.scope, indexedFiles: current.statistics.indexedFiles
      }),
      testObservations: current.scope.overlayFreshness === "fresh" && compatible
        ? resolved.session.store.testTraceTotals(current.snapshotId) : {runs:0,pairs:0},
      generationCompatibility: compatible ? "compatible" : "incompatible",
      snapshotId: current.snapshotId,
      workspace: workspace.identity,
      scope,
      completeness,
      ...(input.compact ? { totals: {
        indexedFiles: current.statistics.indexedFiles, entities: current.statistics.entities,
        edges: current.statistics.edges, parseFailures: current.scope.parseFailures.length,
        skippedInputs: current.scope.skippedInputs.length
      } } : { statistics: withoutIndexPerformance(current.statistics) }),
      capabilities: atlasMcpCapabilities,
      ...databaseReferenceDiagnosticReceipt(
        current.relationDiagnosticAvailability,
      ),
      ...(current.calibrationSummary === undefined
        ? {}
        : { calibration: current.calibrationSummary }),
    });
  }

  workflow(input: AtlasImpactInput) {
    const options = input.workflow;
    if (!options || input.needleScope)
      throw atlasMcpError("INVALID_ARGUMENT", "Choose a single workflow.");
    const inspection = options.kind === "diagnose" || options.kind === "files" || options.kind === "summary";
    const resolved = this.#resolve(input, "read");
    const persisted = this.#readCurrent(resolved);
    const current = inspection ? this.#withCurrentEvidence(persisted, resolved.session!) : persisted;
    if (current.scope.overlayFreshness !== "fresh")
      throw atlasMcpError("STALE_WORKSPACE", "Refresh the selected workspace.");
    const workspace = {
      root: current.workspace.identity.root, worktreeId: current.scope.worktreeId,
      revision: current.scope.revision, overlay: current.scope.overlayId,
      profiles: current.scope.profiles
    };
    if (options.kind === "context") {
      if (input.paths.length !== 1 || input.direction === "forward" || input.maxDepth !== undefined ||
        input.maxNodes !== undefined || input.maxResults !== undefined || input.maxPaths !== undefined)
        throw atlasMcpError("INVALID_ARGUMENT", "Context accepts one exact locator using the normal reverse impact bounds.");
      if (options.atGeneration !== undefined && options.atGeneration !== current.graph.snapshotId)
        throw atlasMcpError("STALE_WORKSPACE", "The requested context belongs to a different generation.", true);
      const {retained, storage} = this.#contextState(current, options.forceRead);
      try {
        const plan = verifiedContextPlan(current, input.paths[0]!, options.files,
          retained, options.includeSources, options.cursor);
        return this.#bounded({ workflow: options.kind, snapshotId: current.graph.snapshotId, workspace,
          report: options.compact ? compactVerifiedPlan(plan, storage) : { ...plan.report, storage } });
      } catch (error) {
        if (error instanceof RangeError) throw atlasMcpError("INVALID_ARGUMENT", error.message);
        throw error;
      }
    }
    if (options.kind === "files" && options.atGeneration !== undefined && options.atGeneration !== current.graph.snapshotId)
      throw atlasMcpError("STALE_WORKSPACE", "The requested impact report belongs to a different generation.");
    let report;
    if (inspection) {
      if (!input.paths.length || input.paths.length > 4 || (input.maxDepth ?? 0) > 20 || (input.maxNodes ?? input.maxResults ?? 0) > 1000)
        throw atlasMcpError(
          "INVALID_ARGUMENT",
          "Diagnosis accepts one to four locators, up to 20 levels and 1000 entities.",
        );
      try {
        if (options.kind === "files" && input.paths.length !== 1) throw new RangeError("File diagnosis accepts one locator.");
        if (options.kind === "files" && (options.inspectFiles || options.inspectSiteOffset !== undefined) && !options.inspect)
          throw new RangeError("Inspection options require an inspection mode.");
        if (options.kind === "files" && options.compact && options.inspect)
          throw new RangeError("Compact inventory and site inspection are separate views.");
        if (options.kind !== "diagnose" && input.direction === "forward") throw new RangeError("File impact requires reverse direction.");
        const limit = input.maxNodes ?? input.maxResults;
        if (options.kind === "summary" && options.includeTargetContext &&
            (!options.miniMap || options.mapCursor || options.verificationCursor))
          throw new RangeError("Request target context only with the first miniMap page.");
        report = options.kind === "files"
          ? options.compact
            ? compactFileInventory(current, input.paths[0]!, input.maxDepth, limit, options.cursor, options.changed)
            : diagnoseFiles(current, input.paths[0]!, input.maxDepth, limit, options.cursor, options.changed,
              options.inspect, options.inspectFiles, options.inspectSiteOffset)
          : options.kind === "summary"
            ? summarizeImpact(current, input.paths, input.maxDepth, limit, options.changed,
              { ...options, readPin: key => readMapPin(this.#contextDirectory(current), key),
                targetContext: options.includeTargetContext ? file => {
                  // Context acknowledgements must match the persisted generation used by recordContextCheck.
                  const { retained, storage } = this.#contextState(persisted);
                  return compactVerifiedPlan(verifiedContextPlan(persisted, input.paths[0]!, [file], retained, true), storage);
                } : undefined },
              options.baselineGeneration === undefined ? undefined : {
                current: persisted,
                baseline: readImpactBaseline(resolved.session!.store, persisted, options.baselineGeneration,
                  index => isCompatibleBuiltInGeneration(index, this.#relationDiagnosticMode))
              })
            : diagnoseLocators(current, input.paths, input.maxDepth, limit, options.cursor, input.direction, options.traceSteps);
      } catch (error) {
        if (error instanceof RangeError) throw atlasMcpError("INVALID_ARGUMENT", error.message);
        throw error;
      }
    } else if (options.kind === "review") {
      if (input.paths.length !== 2)
        throw atlasMcpError(
          "INVALID_ARGUMENT",
          "Review requires two full commit IDs.",
        );
      const location = resolveAtlasStateLocation(
        current.workspace.identity,
        this.#stateLocation,
      );
      report = reviewCommits(
        current.workspace.identity.root,
        input.paths[0]!,
        input.paths[1]!,
        current.scope.profiles,
        location.stateRoot,
        current,
      );
    } else {
      report = releaseReadiness(
        {
          projectId: current.scope.projectId,
          revision: current.scope.revision,
          environment: options.environment,
          deployment: options.deployment,
        },
        options.evidence,
        process.env.IMPACT_ATLAS_RELEASE_PUBLIC_KEY,
        options.stages,
        Date.now(),
        undefined,
        process.env.IMPACT_ATLAS_RELEASE_RECEIPT_SHA256,
        options.requirements,
      );
    }
    return this.#bounded({
      workflow: options.kind,
      report,
      workspace,
      snapshotId: current.graph.snapshotId,
    });
  }

  impact(
    input: AtlasImpactInput & { needleScope?: undefined },
  ): ReturnType<typeof impactQuery>;
  impact(
    input: AtlasImpactInput,
  ):
    | ReturnType<typeof withSymbolSearch>
    | Promise<ReturnType<typeof withSymbolSearch>>;
  impact(input: AtlasImpactInput) {
    const current = this.#current(input);
    const traverse = (search?: SymbolSearch) => {
      if (
        search &&
        this.#current(input).graph.snapshotId !== current.graph.snapshotId
      ) {
        throw atlasMcpError(
          "STALE_WORKSPACE",
          "The generation changed during symbol lookup. Retry impact.",
          true,
        );
      }
      const result = impactQuery(
        current,
        search ? [search.candidates[0]!.id] : input.paths,
        input.maxDepth ?? 5,
        input.maxResults ?? 200,
        input.direction ?? "reverse",
        input.maxNodes ?? input.maxResults ?? 200,
        input.maxPaths ?? atlasMcpLimits.maxPaths,
      );
      return this.#bounded(
        withSymbolSearch(projectBoundedMcpReceipt(result), search),
      );
    };
    if (input.needleScope === undefined) return traverse();
    const location = resolveAtlasStateLocation(
      current.workspace.identity,
      this.#stateLocation,
    );
    return suggestImpactSymbol(
      current,
      input.paths,
      input.needleScope,
      location.stateRoot,
    ).then(traverse);
  }

  explain(input: AtlasExplainInput) {
    const current = this.#current(input);
    const target = resolveEntityReference(current, input.entityId);
    return this.#bounded(
      projectBoundedMcpReceipt(
        explainQuery(withKotlinReceiverEvidence(current, [target]), target.id, input.maxResults ?? 200),
      ),
    );
  }

  path(input: AtlasPathInput) {
    const current = this.#current(input);
    const address = input.constraints?.direction === "reverse" ? input.from : input.to;
    let target: GraphEntity | undefined;
    try { target = resolveEntityReference(current, address); }
    catch { /* Path constraints can disambiguate endpoints independently. */ }
    return this.#bounded(
      projectBoundedMcpReceipt(
        pathQuery(
          target ? withKotlinReceiverEvidence(current, [target]) : current,
          input.from,
          input.to,
          input.maxDepth ?? 10,
          input.maxResults ?? 200,
          input.constraints ?? {},
        ),
      ),
    );
  }

  async refresh(input: AtlasRefreshInput): Promise<AtlasRefreshData> {
    const mode = input.mode ?? "incremental";
    const provenance = new RefreshProvenanceTracker(mode);
    const observer = this.#refreshFailureObserverFactory?.();
    observer?.begin({
      operation: "atlas_refresh",
      operationKind: mode,
      requestCorrelationId: provenance.requestCorrelationId,
      requestProcessId: provenance.processInstanceId,
    });
    let resolved: ResolvedWorkspace;
    try {
      resolved = this.#resolve(input, "write", observer);
    } catch (error) {
      const code = normalizeAtlasMcpError(error).code;
      const receipt = provenance.failure("resolve_workspace", code);
      observer?.update({
        requestCorrelationId: provenance.requestCorrelationId,
        requestProcessId: provenance.processInstanceId,
        failureStage: "resolve_workspace",
        failureCode: code,
        terminalState: "failed",
      });
      observer?.captureFailure(error);
      throw attachAtlasRefreshProvenance(error, receipt);
    }
    if (resolved.session === undefined) {
      const error = atlasMcpError(
        "STATE_UNAVAILABLE",
        "Impact Atlas could not open its application-owned state.",
      );
      const receipt = provenance.failure(
        "resolve_workspace",
        "STATE_UNAVAILABLE",
      );
      observer?.update({
        failureStage: "resolve_workspace",
        failureCode: "STATE_UNAVAILABLE",
        terminalState: "failed",
      });
      observer?.captureFailure(error);
      throw attachAtlasRefreshProvenance(error, receipt);
    }
    if (resolved.workspace === undefined) {
      const error = atlasMcpError(
        "INTERNAL_ERROR",
        "Workspace discovery failed.",
      );
      const receipt = provenance.failure("resolve_workspace", "INTERNAL_ERROR");
      observer?.update({
        failureStage: "resolve_workspace",
        failureCode: "INTERNAL_ERROR",
        terminalState: "failed",
      });
      observer?.captureFailure(error);
      throw attachAtlasRefreshProvenance(error, receipt);
    }
    provenance.requested({
      projectId: resolved.workspace.identity.projectId,
      worktreeId: resolved.workspace.identity.worktreeId,
      overlayId: resolved.workspace.identity.overlayId,
      profiles: resolved.profiles,
    });
    observer?.update({
      projectId: resolved.workspace.identity.projectId,
      worktreeId: resolved.workspace.identity.worktreeId,
      overlayId: resolved.workspace.identity.overlayId,
      profileId: resolved.profiles.join(","),
    });
    if (mode === "incremental") {
      const current = resolved.session.daemon.readLatestCurrentSnapshot(
        resolved.workspace,
        resolved.profiles,
      );
      if (
        current !== undefined &&
        isReusableBuiltInGeneration(current, this.#relationDiagnosticMode)
      ) {
        const recalibrated =
          await resolved.session.daemon.recalibrateCurrentSnapshot(
            resolved.workspace,
            resolved.profiles,
          );
        const effective = recalibrated?.index ?? current;
        provenance.candidate(effective.graph.snapshotId);
        this.#revalidate(resolved);
        const currentSnapshotId =
          resolved.session.daemon.readLatestCurrentSnapshot(
            resolved.workspace,
            resolved.profiles,
          )?.graph.snapshotId;
        const refreshProvenance = provenance.success(
          effective.graph.snapshotId,
          currentSnapshotId,
          "reused_current_generation",
        );
        observer?.update({
          generationId: effective.graph.snapshotId,
          publishedSnapshotId: effective.graph.snapshotId,
          currentPointerResult: refreshProvenance.currentPointerResult,
          terminalState: "reused_current_generation",
          anotherPublisherWon: refreshProvenance.anotherPublisherWon,
          superseded: refreshProvenance.superseded,
        });
        const jvmFiles = new Set(
          effective.graph.entities
            .filter(
              (entity) =>
                entity.kind === "file" &&
                (entity.attributes.language === "kotlin" ||
                  entity.attributes.language === "java"),
            )
            .map((entity) => entity.attributes.path),
        );
        const reusedFiles = resolved.workspace.inputs
          .filter(
            (item) =>
              item.state === "present" &&
              (isTypeScriptJavaScriptPath(item.path) ||
                jvmFiles.has(item.path)),
          )
          .map((item) => item.path)
          .sort(compareCodePoints);
        const scope = boundedReceiptScope(effective.scope);
        return this.#bounded({
          published: true,
          snapshotId: effective.graph.snapshotId,
          inputCoverage: inputCoverage(effective.scope),
          scope,
          completeness:
            scope === effective.scope
              ? effective.completeness
              : evaluateCompleteness(scope),
          statistics: {
            workspaceInputs: resolved.workspace.inputs.length,
            indexedFiles: reusedFiles.length,
            changedFiles: [],
            reusedFiles,
            removedFiles: [],
            entities: effective.graph.entities.length,
            edges: effective.graph.edges.length,
            persistentCacheHits: 0,
            generationCacheHit: true,
          },
          refreshProvenance,
          ...databaseReferenceDiagnosticReceipt(
            effective.relationDiagnosticAvailability,
          ),
          ...(effective.calibrationSummary === undefined
            ? {}
            : { calibration: effective.calibrationSummary }),
        });
      }
    }
    let failureStage: AtlasRefreshFailureContext["failureStage"] =
      "prepare_source_intent";
    let release: (() => void) | undefined;
    try {
      release = reserveRefresh(resolveAtlasStateLocation(resolved.workspace.identity, this.#stateLocation));
      if (!release)
        throw atlasMcpError("PROJECT_LOCKED", "An Atlas refresh is already running for this worktree. Check status again after it completes.", true);
      observer?.enter("source_intent_preparation");
      const preparationStarted = performance.now();
      const prepared = prepareBuiltInSourceIntent(
        resolved.workspace,
        resolved.profiles,
        observer,
      );
      const preparationDurationMs = performance.now() - preparationStarted;
      failureStage = "pre_publish_revalidation";
      observer?.enter("pre_publish_identity_validation");
      this.#revalidate(resolved);
      observer?.complete("pre_publish_identity_validation");
      failureStage = "index_and_publish";
      const published = await resolved.session.daemon.indexAndPublish(
        resolved.root,
        resolved.profiles,
        mode,
        prepared.analysisContextId,
        prepared.catalogs,
        undefined,
        (candidate) => {
          provenance.candidate(candidate.graph.snapshotId);
          this.#revalidate(resolved);
        },
        prepared.graphExtensions,
        preparationDurationMs,
        prepared.performance,
        observer,
        (committed) => provenance.published(committed.graph.snapshotId),
        resolved.workspace,
        prepared.postgresBaselineId,
      );
      failureStage = "post_publish_revalidation";
      observer?.enter("post_publish_identity_validation");
      this.#revalidate(resolved);
      observer?.complete("post_publish_identity_validation");
      failureStage = "bound_receipt";
      observer?.enter("public_receipt_projection");
      const currentSnapshotId =
        resolved.session.daemon.readLatestCurrentSnapshot(
          resolved.workspace,
          resolved.profiles,
        )?.graph.snapshotId;
      const refreshProvenance = provenance.success(
        published.index.graph.snapshotId,
        currentSnapshotId,
        "published",
      );
      observer?.update({
        publishedSnapshotId: published.index.graph.snapshotId,
        publisherProcessId: provenance.processInstanceId,
        currentPointerResult: refreshProvenance.currentPointerResult,
        terminalState: "published",
        anotherPublisherWon: refreshProvenance.anotherPublisherWon,
        superseded: refreshProvenance.superseded,
      });
      const scope = boundedReceiptScope(published.index.scope);
      const result = this.#bounded({
        published: true as const,
        snapshotId: published.index.graph.snapshotId,
        inputCoverage: inputCoverage(published.index.scope,published.index.relationDiagnosticAvailability),
        scope,
        completeness:
          scope === published.index.scope
            ? published.index.completeness
            : evaluateCompleteness(scope),
        statistics: withoutIndexPerformance(published.index.statistics),
        refreshProvenance,
        ...databaseReferenceDiagnosticReceipt(
          published.index.relationDiagnosticAvailability,
        ),
        ...(published.index.calibrationSummary === undefined
          ? {}
          : { calibration: published.index.calibrationSummary }),
      });
      observer?.complete("public_receipt_projection");
      return result;
    } catch (error) {
      const code = normalizeAtlasMcpError(error).code;
      let currentSnapshotId: string | undefined;
      try {
        currentSnapshotId = resolved.session.daemon.readLatestCurrentSnapshot(
          resolved.workspace,
          resolved.profiles,
        )?.graph.snapshotId;
      } catch {
        // Publication provenance must not replace the original refresh error.
      }
      const receipt = provenance.failure(failureStage, code, currentSnapshotId);
      observer?.update({
        requestCorrelationId: provenance.requestCorrelationId,
        requestProcessId: provenance.processInstanceId,
        publisherProcessId: provenance.processInstanceId,
        publishedSnapshotId: receipt.publishedSnapshotId,
        currentPointerResult: receipt.currentPointerResult,
        failureStage,
        failureCode: code,
        terminalState: "failed",
        anotherPublisherWon: receipt.anotherPublisherWon,
        superseded: receipt.superseded,
      });
      observer?.captureFailure(error);
      const workspace = resolved.workspace.identity;
      throw normalizeAtlasRefreshError(
        error,
        {
          failureStage,
          canonicalRoot: resolved.root,
          projectId: workspace.projectId,
          worktreeId: workspace.worktreeId,
          revision: workspace.revision,
          overlayId: workspace.overlayId,
          profiles: resolved.profiles,
          mode,
        },
        receipt,
      );
    } finally {
      release?.();
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const session of this.#sessions.values()) {
      session.store.close();
    }
    this.#sessions.clear();
    this.#fileHashes.clear();
  }

  recordTestTrace(input: AtlasWorkspaceInput, trace: TestTrace) {
    const resolved = this.#resolve(input, "write");
    const current = this.#readCurrent(resolved);
    if (current.scope.overlayFreshness !== "fresh" || current.graph.snapshotId !== trace.generation)
      throw atlasMcpError("STALE_WORKSPACE", "Test trace requires its fresh generation.", true);
    const bound = bindTestTrace(current,trace);
    if (!bound || !checkTraceSyntax(current,trace))
      throw atlasMcpError("INVALID_ARGUMENT", "Expected an indexed test, matching profile, TS/JS call and executable body within source limits.");
    const calls = [...new Map(trace.calls.map(p => [JSON.stringify([spanKey(p.site),spanKey(p.target)]),p])).values()];
    this.#revalidate(resolved);
    const state = resolved.session!.store.recordTestTrace(this.#sourceLinkLookup(current), {...trace,calls});
    if (state === "stale") throw atlasMcpError("STALE_WORKSPACE", "Generation changed while recording test trace.", true);
    if (state === "limit") throw atlasMcpError("INVALID_ARGUMENT", "Test observation budget exceeded.");
    return { snapshotId: current.graph.snapshotId, testTrace: {state,pairs:bound.calls.length,confidence:"observed" as const} };
  }

  recordSourceLink(input: AtlasWorkspaceInput, proposal: SourceLinkProposal): SourceLinkResult {
    const resolved = this.#resolve(input, "write");
    const current = this.#readCurrent(resolved);
    if (current.scope.overlayFreshness !== "fresh" || current.graph.snapshotId !== proposal.generation) {
      throw atlasMcpError("STALE_WORKSPACE", "Verify the source link against the fresh current generation.", true);
    }
    const { result, link } = verifySourceLink(current, proposal);
    if (link !== undefined && !resolved.session!.store.recordVerifiedSourceLink(
      this.#sourceLinkLookup(current), current.graph.snapshotId, link
    )) {
      throw atlasMcpError("STALE_WORKSPACE", "The current generation changed during source-link verification.", true);
    }
    return this.#bounded(result);
  }

  recordContextCheck(input: AtlasWorkspaceInput, check: ContextCheck) {
    const resolved = this.#resolve(input, "read");
    const current = this.#readCurrent(resolved);
    if (current.scope.overlayFreshness !== "fresh" || current.graph.snapshotId !== check.generation)
      throw atlasMcpError("STALE_WORKSPACE", "Confirm context against its original fresh generation.", true);
    let plan;
    try {
      plan = verifiedContextPlan(current, check.target, check.files, new Set(), true, check.cursor);
    } catch (error) {
      if (error instanceof RangeError) throw atlasMcpError("INVALID_ARGUMENT", error.message);
      throw error;
    }
    let pin: MapPin | undefined;
    if (check.mapProof !== undefined) {
      try {
        pin = verifyMapPin(current, resolveEntityReference(current, check.target), plan.report.target.path, check.mapProof);
      } catch (error) {
        if (error instanceof RangeError) throw atlasMcpError("INVALID_ARGUMENT", error.message);
        throw error;
      }
    }
    const receipts = check.receipts;
    if (check.pageProof !== undefined) {
      if (receipts !== undefined || check.pageProof !== plan.pageProof)
        throw atlasMcpError("INVALID_ARGUMENT", "The page proof must match the verified source on this context page.");
    } else {
      const proofs = new Map(plan.receipts.map(item => [item.id, item.proof]));
      if (!receipts?.length || receipts.some(receipt => proofs.get(receipt.id) !== receipt.proof))
        throw atlasMcpError("INVALID_ARGUMENT", "Each receipt must match current source and a site in the selected context.");
    }
    this.#revalidate(resolved);
    if (resolved.session!.store.readLatestCurrentSnapshotId(this.#sourceLinkLookup(current)) !== check.generation)
      throw atlasMcpError("STALE_WORKSPACE", "Generation changed while confirming context.", true);
    const ids = [...new Set((receipts ?? plan.receipts).map(receipt => receipt.id))];
    try {
      saveVerifiedContext(this.#contextDirectory(current), ids, pin);
    } catch {
      throw atlasMcpError("STATE_UNAVAILABLE", "The local verified context could not be saved.", true);
    }
    return { snapshotId: current.graph.snapshotId, contextCheck: { acknowledged: ids.length, ...(pin ? { mapPinned: true } : {}) } };
  }

  #contextState(index: AtlasIndex, forceRead = false) {
    try {
      return { retained: forceRead ? new Set<string>() : readVerifiedContext(this.#contextDirectory(index)),
        storage: "available" as const };
    } catch {
      return { retained: new Set<string>(), storage: "unavailable" as const };
    }
  }

  #contextDirectory(index: AtlasIndex): string {
    return resolveAtlasStateLocation(index.workspace.identity, this.#stateLocation).workspaceDirectory;
  }

  #sourceLinkLookup(index: AtlasIndex): GenerationLookup {
    return { projectId: index.scope.projectId, worktreeId: index.scope.worktreeId,
      canonicalRoot: index.workspace.identity.root, profiles: index.scope.profiles };
  }

  #current(input: AtlasWorkspaceInput, includeSourceLinks = true): AtlasIndex {
    const resolved = this.#resolve(input, "read");
    const current = this.#readCurrent(resolved);
    return includeSourceLinks ? this.#withCurrentEvidence(current, resolved.session!) : current;
  }

  #withCurrentEvidence(current: AtlasIndex, session: AtlasMcpSession): AtlasIndex {
    if (current.scope.overlayFreshness !== "fresh") return current;
    const store = session.store;
    return withTestTraces(withVerifiedSourceLinks(current, store.readVerifiedSourceLinks(this.#sourceLinkLookup(current))),
      store.readTestTraces(current.graph.snapshotId));
  }

  #readCurrent(resolved: ResolvedWorkspace): AtlasIndex {
    if (resolved.workspace === undefined) {
      throw atlasMcpError("INTERNAL_ERROR", "Workspace discovery failed.");
    }
    if (resolved.session === undefined) {
      throw atlasMcpError(
        "NOT_INDEXED",
        "No persisted generation exists for this worktree and profile. Call atlas_refresh first.",
        true,
      );
    }
    const current = resolved.session.daemon.readLatestCurrentSnapshot(
      resolved.workspace,
      resolved.profiles,
    );
    this.#revalidate(resolved);
    if (current === undefined) {
      throw atlasMcpError(
        "NOT_INDEXED",
        "No persisted generation exists for this worktree and profile. Call atlas_refresh first.",
        true,
      );
    }
    if (!isCompatibleBuiltInGeneration(current, this.#relationDiagnosticMode)) {
      throw atlasMcpError(
        "GENERATION_INCOMPATIBLE",
        "The stored generation is incompatible with this analyzer. Call atlas_refresh for this worktree and profile.",
        true,
        { snapshotId: current.graph.snapshotId },
      );
    }
    return current;
  }

  #resolve(
    input: AtlasWorkspaceInput,
    access: "read" | "write",
    observer?: RefreshFailureObserver,
  ): ResolvedWorkspace {
    if (this.#closed) {
      throw atlasMcpError(
        "INTERNAL_ERROR",
        "The Impact Atlas MCP service is closed.",
      );
    }
    let authorized: AuthorizedWorkspaceRoot;
    observer?.enter("root_project_resolution", "authorize_root");
    try {
      authorized = this.#authorizer.authorize(input.root);
    } catch (error) {
      if (error instanceof WorkspaceNotAuthorizedError) {
        throw atlasMcpError("WORKSPACE_NOT_AUTHORIZED", error.message);
      }
      throw error;
    }
    observer?.complete("root_project_resolution", {
      projectId: authorized.projectId,
      worktreeId: authorized.worktreeId,
    });
    const root = authorized.canonicalRoot;
    const profiles = parseProfiles(input.profiles ?? ["node:development"]).map(
      (profile) => profile.id,
    );
    const workspaceIdentity = {
      root,
      projectId: authorized.projectId,
      worktreeId: authorized.worktreeId,
    };
    let location: AtlasStateLocation | undefined;
    observer?.enter("state_resolution");
    try {
      const expected = resolveAtlasStateLocation(
        workspaceIdentity,
        this.#stateLocation,
      );
      const existing = this.#sessions.get(expected.databasePath);
      location =
        existing !== undefined &&
        (access === "read" || existing.mode === "write")
          ? expected
          : access === "write"
            ? prepareAtlasStateLocation(workspaceIdentity, this.#stateLocation)
            : inspectAtlasStateLocation(workspaceIdentity, this.#stateLocation);
    } catch {
      throw atlasMcpError(
        "STATE_UNAVAILABLE",
        "Impact Atlas application-owned state is unavailable or unsafe.",
      );
    }
    observer?.complete("state_resolution");
    const session =
      location === undefined ? undefined : this.#session(location, access);
    observer?.enter("root_project_resolution", "workspace_snapshot");
    let hashes: WorkspaceFileHashCache | undefined;
    if (access === "read") {
      hashes = this.#fileHashes.get(root) ?? new Map();
      this.#fileHashes.delete(root);
      this.#fileHashes.set(root, hashes);
      if (this.#fileHashes.size > 2) this.#fileHashes.delete(this.#fileHashes.keys().next().value!);
    }
    const workspace = discoverGitWorkspace(root, {}, hashes);
    try {
      this.#authorizer.assertWorkspace(authorized, workspace);
    } catch (error) {
      if (error instanceof WorkspaceNotAuthorizedError) {
        throw atlasMcpError("WORKSPACE_NOT_AUTHORIZED", error.message);
      }
      throw error;
    }
    observer?.complete("root_project_resolution", {
      projectId: workspace.identity.projectId,
      worktreeId: workspace.identity.worktreeId,
      overlayId: workspace.identity.overlayId,
      profileId: profiles.join(","),
    });
    return {
      root,
      profiles,
      ...(session === undefined ? {} : { session }),
      authorized,
      workspace,
    };
  }

  #session(
    location: AtlasStateLocation,
    access: "read" | "write",
  ): AtlasMcpSession {
    let session = this.#sessions.get(location.databasePath);
    if (
      session !== undefined &&
      access === "write" &&
      session.mode === "read"
    ) {
      session.store.close();
      this.#sessions.delete(location.databasePath);
      session = undefined;
    }
    if (session !== undefined) {
      return session;
    }
    try {
      const store = new SqliteAtlasStore(location.databasePath, {
        readOnly: access === "read",
      });
      session = {
        store,
        daemon: new LocalAtlasDaemon(
          store,
          createBuiltInDatabaseAdapterRegistry(),
          { relationDiagnosticMode: this.#relationDiagnosticMode },
        ),
        mode: access,
      };
      this.#sessions.set(location.databasePath, session);
      return session;
    } catch {
      throw atlasMcpError(
        "STATE_UNAVAILABLE",
        "Impact Atlas application-owned state is unavailable or unsafe.",
      );
    }
  }

  #revalidate(resolved: ResolvedWorkspace): void {
    try {
      this.#authorizer.revalidate(resolved.authorized);
    } catch (error) {
      if (error instanceof WorkspaceNotAuthorizedError) {
        throw atlasMcpError("WORKSPACE_NOT_AUTHORIZED", error.message);
      }
      throw error;
    }
  }

  #bounded<T>(data: T): T {
    const size = Buffer.byteLength(JSON.stringify(data), "utf8");
    if (size > atlasMcpLimits.maxOutputBytes) {
      throw atlasMcpError(
        "RESULT_TOO_LARGE",
        "The bounded MCP result exceeds 1,000,000 bytes. Retry with smaller maxResults or maxDepth.",
        true,
        { outputBytes: size, limitBytes: atlasMcpLimits.maxOutputBytes },
      );
    }
    return data;
  }
}

function missingGenerationScope(
  identity: ReturnType<typeof discoverGitWorkspace>["identity"],
  profiles: readonly string[]
): AnalysisScope {
  return {
    projectId: identity.projectId,
    revision: identity.revision,
    worktreeId: identity.worktreeId,
    overlayId: identity.overlayId,
    stagedOverlayId: identity.stagedOverlayId,
    unstagedOverlayId: identity.unstagedOverlayId,
    overlayFreshness: "fresh",
    profiles,
    extractors: [
      {
        extractorId: "typescript-ast",
        extractorVersion: "unavailable",
        subject: "Persisted TypeScript and JavaScript project generation",
        status: "unsupported",
        detail: "No persisted generation exists for this worktree and profile."
      }
    ],
    parseFailures: [],
    skippedInputs: [],
    unknownRelations: 0,
    staleEvidence: 0,
    truncated: false,
    generatedAt: identity.generatedAt
  };
}
