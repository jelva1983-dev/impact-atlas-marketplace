import { randomUUID } from "node:crypto";

import { evaluateCompleteness } from "./evaluate-completeness.js";
import {
  AtlasEngine,
  type AtlasIndex,
  type IndexMode,
  type IndexPerformancePhase
} from "./atlas-engine.js";
import type { GenerationStatus, GenerationStore } from "./ports/generation-store.js";
import type { SnapshotId } from "../domain/index.js";
import { discoverGitWorkspace } from "../workspace/git-workspace.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import { parseProfiles } from "../domain/profile.js";
import { SOURCE_ONLY_ANALYSIS_CONTEXT_ID } from "./analysis-context.js";
import type {
  DatabaseAdapterRegistry,
  DatabaseCatalog
} from "../database/index.js";
import type {
  ApplicationQueryResolutionPolicy
} from "./application-query-linker.js";
import type { AtlasGraphExtension } from "./atlas-graph-extension.js";
import {
  CALIBRATION_SCHEMA_VERSION,
  LEGACY_CALIBRATION_SCHEMA_VERSION,
  buildWorkspaceCalibrationsDetailed,
  calibrationStatusSummary,
  reuseWorkspaceCalibrationsDetailed,
  type CalibrationExecutionReceipt,
  type CalibrationPhaseReceipt,
  type WorkspaceCalibration
} from "../calibration/index.js";
import { sha256 } from "../infrastructure/hash.js";
import {
  areRelationDiagnosticsCompatible,
  parseRelationDiagnosticMode,
  type RelationDiagnosticMode
} from "./relation-diagnostic-mode.js";
import type {
  RefreshFailureObserver
} from "./refresh-failure-observer.js";

export interface PublishedIndex {
  readonly index: AtlasIndex;
  readonly published: true;
}

export interface LocalAtlasDaemonOptions {
  readonly persistentExtractorCache?: boolean;
  readonly relationDiagnosticMode?: RelationDiagnosticMode;
}

export class LocalAtlasDaemon {
  readonly #store: GenerationStore;
  readonly #engine: AtlasEngine;
  readonly #relationDiagnosticMode: RelationDiagnosticMode;
  readonly #ownerToken = `daemon:${randomUUID()}`;
  #queue: Promise<void> = Promise.resolve();
  #latestPublishedIndex: AtlasIndex | undefined;

  constructor(
    store: GenerationStore,
    databaseAdapterRegistry?: DatabaseAdapterRegistry,
    options: LocalAtlasDaemonOptions = {}
  ) {
    this.#store = store;
    this.#relationDiagnosticMode = parseRelationDiagnosticMode(
      options.relationDiagnosticMode
    );
    this.#engine = new AtlasEngine({
      ...(options.persistentExtractorCache === false
        ? {}
        : { extractorCache: store }),
      ...(databaseAdapterRegistry === undefined
        ? {}
        : { databaseAdapterRegistry }),
      relationDiagnosticSummaryEnabled:
        this.#relationDiagnosticMode === "enabled"
    });
  }

  indexAndPublish(
    root: string,
    profiles: readonly string[] = ["node:development"],
    mode: IndexMode = "incremental",
    analysisContextId: string = SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
    databaseCatalogs: readonly DatabaseCatalog[] = [],
    applicationQueryPolicy: ApplicationQueryResolutionPolicy = {
      bindings: []
    },
    beforePublish?: (index: AtlasIndex) => void,
    graphExtensions: readonly AtlasGraphExtension[] = [],
    preparationDurationMs = 0,
    preparationPhases: readonly IndexPerformancePhase[] = [],
    observer?: RefreshFailureObserver,
    afterPublish?: (index: AtlasIndex) => void,
    preparedWorkspace?: GitWorkspaceSnapshot,
    postgresBaselineId?: string
  ): Promise<PublishedIndex> {
    return this.#serialized(() => {
      const operationStarted = performance.now();
      observer?.enter("generation_lookup", undefined, {
        generationState: "building",
        publishState: "candidate"
      });
      const lookupStarted = performance.now();
      // A caller that prepared source adapters already inventoried and hashed
      // the workspace. The engine still verifies it afresh before publication.
      const workspace = preparedWorkspace ?? discoverGitWorkspace(root);
      const prior = mode === "incremental"
        ? this.readLatestCurrentSnapshot(workspace, profiles)
        : undefined;
      const priorCalibrations = parseProfiles(profiles).map((profile) =>
        this.#readCalibrationVersioned(
          workspace.identity.projectId,
          workspace.identity.worktreeId,
          profile.id
        )
      ).filter((item): item is WorkspaceCalibration => item !== undefined);
      const lookupDuration = performance.now() - lookupStarted;
      observer?.complete("generation_lookup", {
        payloadSizeCounters: {
          priorCalibrationCount: priorCalibrations.length
        }
      });
      const index = this.#engine.index(
        root,
        profiles,
        mode,
        analysisContextId,
        databaseCatalogs,
        applicationQueryPolicy,
        graphExtensions,
        prior?.workspace,
        priorCalibrations,
        preparationPhases,
        observer,
        workspace,
        postgresBaselineId
      );
      observer?.update({
        generationId: index.graph.snapshotId,
        generationState: "built",
        processedEntityCount: index.graph.entities.length,
        processedEdgeCount: index.graph.edges.length
      });
      if (index.scope.overlayFreshness !== "fresh") {
        throw new Error("Refusing to publish a stale workspace overlay.");
      }
      try {
        observer?.enter("pre_publish_identity_validation", "daemon_callback");
        beforePublish?.(index);
        observer?.complete("pre_publish_identity_validation");
        const persistenceStarted = performance.now();
        this.#store.publishGeneration(
          index,
          this.#ownerToken,
          observer,
          () => afterPublish?.(index),
          "transaction"
        );
        const executionCompleted = this.#completePublishedExecution(
          index,
          lookupDuration,
          performance.now() - persistenceStarted,
          performance.now() - operationStarted,
          priorCalibrations.length,
          preparationDurationMs
        );
        const publicationPhases = this.#store.publicationPerformance();
        const completed: AtlasIndex = {
          ...executionCompleted,
          statistics: {
            ...executionCompleted.statistics,
            performance: {
              schemaVersion: "1",
              phases: Object.freeze([
                ...(executionCompleted.statistics.performance?.phases ?? []),
                ...publicationPhases
              ])
            }
          }
        };
        this.#latestPublishedIndex = completed;
        observer?.update({
          generationState: "persisted",
          publishState: "committed"
        });
        return { index: completed, published: true };
      } catch (error) {
        observer?.markFailedPhase();
        throw error;
      }
    });
  }

  recalibrateCurrentSnapshot(
    workspace: GitWorkspaceSnapshot,
    profiles: readonly string[] = ["node:development"]
  ): Promise<PublishedIndex | undefined> {
    return this.#serialized(() => {
      const started = performance.now();
      const lookup = {
        projectId: workspace.identity.projectId,
        worktreeId: workspace.identity.worktreeId,
        canonicalRoot: workspace.identity.root,
        profiles: parseProfiles(profiles).map((profile) => profile.id)
      };
      const currentSnapshotId = this.#store.readLatestCurrentSnapshotId(lookup);
      const cached = this.#latestPublishedIndex;
      const current = currentSnapshotId !== undefined &&
        cached?.graph.snapshotId === currentSnapshotId &&
        cached.workspace.identity.projectId === workspace.identity.projectId &&
        cached.workspace.identity.worktreeId === workspace.identity.worktreeId &&
        cached.workspace.identity.root === workspace.identity.root &&
        cached.scope.profiles.length === lookup.profiles.length &&
        cached.scope.profiles.every((profile, index) =>
          profile === lookup.profiles[index]
        )
        ? cached
        : this.#store.readLatestCurrentGeneration(lookup);
      if (current === undefined) return undefined;
      if (!this.relationDiagnosticsCompatible(current)) return undefined;
      const fresh = current.scope.revision === workspace.identity.revision &&
        current.scope.overlayId === workspace.identity.overlayId;
      if (!fresh) return undefined;
      const priorCalibrations = this.#readStoredCalibrations(workspace, profiles);
      const reused = reuseWorkspaceCalibrationsDetailed(
        current,
        priorCalibrations
      );
      const built = reused ?? buildWorkspaceCalibrationsDetailed(
        current,
        priorCalibrations
      );
      const reusable = reused !== undefined;
      const projectionStarted = performance.now();
      const calibrations = reusable ? priorCalibrations : built.calibrations;
      let execution = this.#completeReuseExecution(
        built.execution,
        current,
        performance.now() - started,
        0,
        reusable ? "reused" : "recomputed"
      );
      let candidate: AtlasIndex = {
        ...current,
        workspace,
        statistics: {
          ...current.statistics,
          changedFiles: [],
          reusedFiles: Object.freeze([...new Set([
            ...current.statistics.changedFiles,
            ...current.statistics.reusedFiles
          ])].sort()),
          removedFiles: [],
          generationCacheHit: true
        },
        calibrations,
        calibrationEligibility: built.eligibility,
        calibrationExecution: execution,
        calibrationSummary: calibrationStatusSummary(calibrations, execution)
      };
      const projectionDuration = performance.now() - projectionStarted;
      if (!reusable) {
        const persistenceStarted = performance.now();
        this.#store.publishGeneration(candidate, this.#ownerToken, undefined, undefined, "transaction");
        execution = this.#completeReuseExecution(
          built.execution,
          current,
          performance.now() - started,
          performance.now() - persistenceStarted,
          "recomputed",
          projectionDuration
        );
        candidate = {
          ...candidate,
          calibrationExecution: execution,
          calibrationSummary: calibrationStatusSummary(calibrations, execution)
        };
      }
      if (
        this.#store.readLatestCurrentSnapshotId(lookup) !==
        candidate.graph.snapshotId
      ) {
        return undefined;
      }
      this.#latestPublishedIndex = candidate;
      return { index: candidate, published: true };
    });
  }

  relationDiagnosticsCompatible(index: AtlasIndex): boolean {
    return areRelationDiagnosticsCompatible(index, this.#relationDiagnosticMode);
  }

  readCalibration(
    root: string,
    profile: string = "node:development"
  ): WorkspaceCalibration | undefined {
    const workspace = discoverGitWorkspace(root);
    const profileId = parseProfiles([profile])[0]?.id;
    if (profileId === undefined) return undefined;
    return this.#readCalibrationVersioned(
      workspace.identity.projectId,
      workspace.identity.worktreeId,
      profileId
    );
  }

  readCurrent(
    root: string,
    profiles: readonly string[] = ["node:development"],
    analysisContextId: string = SOURCE_ONLY_ANALYSIS_CONTEXT_ID
  ): AtlasIndex | undefined {
    const workspace = discoverGitWorkspace(root);
    return this.readCurrentSnapshot(
      workspace,
      profiles,
      analysisContextId
    );
  }

  readCurrentSnapshot(
    workspace: GitWorkspaceSnapshot,
    profiles: readonly string[] = ["node:development"],
    analysisContextId: string = SOURCE_ONLY_ANALYSIS_CONTEXT_ID
  ): AtlasIndex | undefined {
    const profileIds = parseProfiles(profiles).map((profile) => profile.id);
    const current = this.#store.readCurrentGeneration({
      projectId: workspace.identity.projectId,
      worktreeId: workspace.identity.worktreeId,
      canonicalRoot: workspace.identity.root,
      profiles: profileIds,
      analysisContextId
    });
    if (current === undefined) {
      return undefined;
    }
    const fresh =
      current.scope.revision === workspace.identity.revision &&
      current.scope.overlayId === workspace.identity.overlayId;
    const hydrated = this.#hydrateCalibrations(current, workspace, profiles);
    if (fresh) return hydrated;
    const scope = {
      ...hydrated.scope,
      overlayFreshness: "stale" as const,
      staleEvidence: hydrated.graph.edges.reduce(
        (total, edge) => total + edge.evidence.length,
        0
      )
    };
    return {
      ...hydrated,
      scope,
      completeness: evaluateCompleteness(scope)
    };
  }

  readLatestCurrent(
    root: string,
    profiles: readonly string[] = ["node:development"]
  ): AtlasIndex | undefined {
    return this.readLatestCurrentSnapshot(
      discoverGitWorkspace(root),
      profiles
    );
  }

  readLatestCurrentStatus(
    workspace: GitWorkspaceSnapshot, profiles: readonly string[]
  ): GenerationStatus | undefined {
    const profileIds = parseProfiles(profiles).map(profile => profile.id);
    const live = workspace.identity;
    const snapshotId = this.#store.readLatestCurrentSnapshotId({
      projectId: live.projectId, worktreeId: live.worktreeId, canonicalRoot: live.root, profiles: profileIds
    });
    if (snapshotId === undefined) return undefined;
    const current = this.#store.readGenerationStatus(snapshotId);
    if (!current) return undefined;
    const stored = current.workspace.identity;
    if (stored.projectId !== live.projectId || stored.worktreeId !== live.worktreeId || stored.root !== live.root ||
      current.scope.profiles.length !== profileIds.length ||
      !current.scope.profiles.every((profile, index) => profile === profileIds[index])) {
      throw new Error("Stored generation does not match the requested workspace identity.");
    }
    const calibrations = this.#validatedCalibrations(current.scope, snapshotId, workspace, profileIds);
    const hydrated = calibrations.length === 0 ? current : {
      ...current, calibrationSummary: calibrationStatusSummary(calibrations)
    };
    if (current.scope.revision === live.revision && current.scope.overlayId === live.overlayId) return hydrated;
    const scope = {
      ...hydrated.scope,
      overlayFreshness: "stale" as const,
      staleEvidence: this.#store.countGenerationEvidence(snapshotId)
    };
    return { ...hydrated, scope, completeness: evaluateCompleteness(scope) };
  }

  readLatestCurrentSnapshot(
    workspace: GitWorkspaceSnapshot,
    profiles: readonly string[] = ["node:development"]
  ): AtlasIndex | undefined {
    const profileIds = parseProfiles(profiles).map((profile) => profile.id);
    const lookup = {
      projectId: workspace.identity.projectId,
      worktreeId: workspace.identity.worktreeId,
      canonicalRoot: workspace.identity.root,
      profiles: profileIds
    };
    const snapshotId = this.#store.readLatestCurrentSnapshotId(lookup);
    if (snapshotId === undefined) return undefined;
    const cached = this.#latestPublishedIndex;
    const cacheMatches = cached?.graph.snapshotId === snapshotId &&
      cached.workspace.identity.projectId === workspace.identity.projectId &&
      cached.workspace.identity.worktreeId === workspace.identity.worktreeId &&
      cached.workspace.identity.root === workspace.identity.root &&
      cached.scope.profiles.length === profileIds.length &&
      cached.scope.profiles.every((profile, index) =>
        profile === profileIds[index]
      );
    const current = cacheMatches
      ? cached
      : this.#store.readGeneration(snapshotId);
    if (current === undefined) return undefined;
    if (
      current.workspace.identity.projectId !== workspace.identity.projectId ||
      current.workspace.identity.worktreeId !== workspace.identity.worktreeId ||
      current.workspace.identity.root !== workspace.identity.root ||
      current.scope.profiles.length !== profileIds.length ||
      !current.scope.profiles.every((profile, index) =>
        profile === profileIds[index]
      )
    ) {
      throw new Error("Stored generation does not match the requested workspace identity.");
    }
    this.#latestPublishedIndex = current;
    const hydrated = this.#hydrateCalibrations(current, workspace, profiles);
    const fresh =
      current.scope.revision === workspace.identity.revision &&
      current.scope.overlayId === workspace.identity.overlayId;
    if (fresh) return hydrated;
    const scope = {
      ...hydrated.scope,
      overlayFreshness: "stale" as const,
      staleEvidence: hydrated.graph.edges.reduce(
        (total, edge) => total + edge.evidence.length,
        0
      )
    };
    return {
      ...hydrated,
      scope,
      completeness: evaluateCompleteness(scope)
    };
  }

  #serialized<T>(operation: () => T): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  #readCalibrationVersioned(
    projectId: string,
    worktreeId: string,
    profileId: string
  ): WorkspaceCalibration | undefined {
    return this.#store.readCalibration({
      projectId,
      worktreeId,
      profileId,
      schemaVersion: CALIBRATION_SCHEMA_VERSION
    }) ?? this.#store.readCalibration({
      projectId,
      worktreeId,
      profileId,
      schemaVersion: LEGACY_CALIBRATION_SCHEMA_VERSION
    });
  }

  #readStoredCalibrations(
    workspace: GitWorkspaceSnapshot,
    profiles: readonly string[]
  ): readonly WorkspaceCalibration[] {
    return parseProfiles(profiles).map((profile) => this.#readCalibrationVersioned(
      workspace.identity.projectId,
      workspace.identity.worktreeId,
      profile.id
    )).filter((item): item is WorkspaceCalibration => item !== undefined);
  }

  #hydrateCalibrations(
    index: AtlasIndex,
    workspace: GitWorkspaceSnapshot,
    profiles: readonly string[]
  ): AtlasIndex {
    const calibrations = this.#validatedCalibrations(index.scope, index.graph.snapshotId, workspace, profiles);
    if (calibrations.length === 0) return index;
    return { ...index, calibrations, calibrationSummary: calibrationStatusSummary(calibrations) };
  }

  #validatedCalibrations(scope: AtlasIndex["scope"], snapshotId: SnapshotId,
    workspace: GitWorkspaceSnapshot, profiles: readonly string[]): readonly WorkspaceCalibration[] {
    const calibrations = this.#readStoredCalibrations(workspace, profiles);
    if (calibrations.some((calibration) =>
      calibration.identity.projectId !== scope.projectId ||
      calibration.identity.worktreeId !== scope.worktreeId ||
      !scope.profiles.includes(calibration.identity.profileId) ||
      calibration.validationReceipt.generation !== snapshotId ||
      calibration.validationReceipt.revision !== scope.revision
    )) {
      throw new Error("Stored calibration does not match its hydrated generation context.");
    }
    return calibrations;
  }

  #completeReuseExecution(
    base: CalibrationExecutionReceipt,
    index: AtlasIndex,
    totalDuration: number,
    persistenceDuration: number,
    persistenceState: CalibrationPhaseReceipt["state"],
    projectionDuration = 0
  ): CalibrationExecutionReceipt {
    const phase = (
      name: CalibrationPhaseReceipt["phase"],
      durationMs: number,
      state: CalibrationPhaseReceipt["state"],
      version: string,
      counts: Readonly<Record<string, number>>
    ): CalibrationPhaseReceipt => Object.freeze({
      phase: name,
      durationMs: Math.max(0, Math.round(durationMs * 1_000) / 1_000),
      state,
      inputGeneration: index.graph.snapshotId,
      versionDigest: sha256(version),
      counts: Object.freeze({ ...counts }),
      failureStatus: "ok"
    });
    const derivation = base.phases.filter((item) => item.phase !== "total");
    return Object.freeze({
      ...base,
      mode: persistenceState === "reused" ? "warm" : base.mode,
      phases: Object.freeze([
        phase("repository_inventory", 0, "reused", "git-workspace-v1", { inputs: index.workspace.inputs.length }),
        phase("generation_lookup", 0, "reused", "generation-store-v1", { generations: 1 }),
        phase("graph_refresh_extraction", 0, "skipped", "generation-reuse-v1", { entities: index.graph.entities.length, edges: index.graph.edges.length }),
        ...derivation,
        phase("persistence", persistenceDuration, persistenceState, "sqlite-calibration-v1", { calibrations: index.scope.profiles.length }),
        phase("status_report_projection", projectionDuration, "recomputed", "calibration-status-v2", { profiles: index.scope.profiles.length }),
        phase("total", totalDuration, persistenceState === "reused" ? "reused" : "recomputed", "calibration-execution-v1", { profiles: index.scope.profiles.length })
      ]),
      totalDurationMs: Math.max(0, Math.round(totalDuration * 1_000) / 1_000)
    });
  }

  #completePublishedExecution(
    index: AtlasIndex,
    lookupDuration: number,
    persistenceDuration: number,
    totalDuration: number,
    priorCalibrationCount: number,
    preparationDuration: number
  ): AtlasIndex {
    const current = index.calibrationExecution;
    if (current === undefined) return index;
    const rounded = (value: number): number => Math.max(0, Math.round(value * 1_000) / 1_000);
    const phases = current.phases.map((item): CalibrationPhaseReceipt => {
      if (item.phase === "generation_lookup") {
        return Object.freeze({
          ...item,
          durationMs: rounded(lookupDuration),
          state: priorCalibrationCount === 0 ? "skipped" : "reused",
          counts: Object.freeze({ priorCalibrations: priorCalibrationCount })
        });
      }
      if (item.phase === "persistence") {
        return Object.freeze({
          ...item,
          durationMs: rounded(persistenceDuration),
          state: "recomputed",
          counts: Object.freeze({ calibrations: index.calibrations?.length ?? 0 })
        });
      }
      if (item.phase === "graph_refresh_extraction") {
        return Object.freeze({
          ...item,
          durationMs: rounded(item.durationMs + preparationDuration),
          counts: Object.freeze({ ...item.counts, preparationIncluded: preparationDuration > 0 ? 1 : 0 })
        });
      }
      if (item.phase === "total") {
        return Object.freeze({ ...item, durationMs: rounded(totalDuration + preparationDuration) });
      }
      return item;
    });
    const execution: CalibrationExecutionReceipt = Object.freeze({
      ...current,
      phases: Object.freeze(phases),
      totalDurationMs: rounded(totalDuration + preparationDuration)
    });
    return {
      ...index,
      calibrationExecution: execution,
      ...(index.calibrations === undefined
        ? {}
        : { calibrationSummary: calibrationStatusSummary(index.calibrations, execution) })
    };
  }
}
