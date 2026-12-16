import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { DependencyEdge, GraphEntity, SnapshotId } from "../../core/domain/index.js";
import type {
  AtlasIndex,
  IndexPerformancePhase,
  IndexPerformancePhaseName
} from "../../core/application/atlas-engine.js";
import type { VerifiedSourceLink } from "../../core/application/verified-source-links.js";
import type { TestTrace } from "../../core/application/test-observations.js";
import type {
  GenerationCandidate, GenerationLookup, GenerationStatus, GenerationStore, Page, PageRequest,
  PublicationStep, RecoveryReport
} from "../../core/application/ports/generation-store.js";
import {
  PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES,
  type PublicReportSourceV1
} from "../../core/application/public-report-source.js";
import { semanticGraphHash } from "../../core/graph/in-memory-graph.js";
import { sha256 } from "../../core/infrastructure/hash.js";
import type {
  CalibrationIdentity,
  WorkspaceCalibration
} from "../../core/calibration/index.js";
import {
  CALIBRATION_LIMITS,
  calibrationSemanticRecordBytes
} from "../../core/calibration/index.js";
import { normalizeAnalysisContextId } from "../../core/application/analysis-context.js";
import { currentDatabaseCatalogEntities } from "../../core/application/database-graph-contributor.js";
import { sqliteMigrations } from "./migrations.js";
import { assertExistingGenerationMatches } from "./sqlite-generation-identity.js";
import {
  decodeCursor,
  decodeEdge,
  decodeEntity,
  decodeMetadata,
  encodeCursor,
  encodeJson,
  profilesKey,
  validateRelationDiagnosticPublication,
  rowInteger as integer,
  rowText as text,
  type SqliteRow
} from "./sqlite-codec.js";
import {
  MAX_LISTED_REPORT_PROJECTION_VERSIONS,
  SUPPORTED_REPORT_PROJECTION_VERSION,
  assertPreparedProjectionMatches,
  decodePersistedReportProjection,
  isBoundedReportProjectionVersion,
  prepareReportProjection,
  projectionParentFromGenerationRow,
  type PreparedReportProjection
} from "./sqlite-report-projection-codec.js";
import {
  decodeCalibrationRecord,
  prepareCalibrationRecord,
  type PreparedCalibrationRecord
} from "./sqlite-calibration-codec.js";
import {
  decodeExtractorCachePayload,
  prepareExtractorCachePayload
} from "./sqlite-extractor-cache-codec.js";
import type { ExtractorCacheEntry } from
  "../../core/application/ports/extractor-cache.js";
import {
  RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY
} from "../../core/application/relation-diagnostic-accumulator.js";
import type {
  FinalizedRelationDiagnostics
} from "../../core/domain/relation-diagnostics.js";
import {
  RELATION_DIAGNOSTIC_BOUNDS
} from "../../core/domain/relation-diagnostics.js";
import type {
  RefreshFailureObserver
} from "../../core/application/refresh-failure-observer.js";

export type ReportProjectionStatus =
  | {
    readonly state: "present";
    readonly projectionVersion: string;
    readonly projectionHash: string;
    readonly byteCount: number;
    readonly availableProjectionVersions: readonly string[];
    readonly availableProjectionVersionsTruncated: boolean;
  }
  | {
    readonly state: "absent";
    readonly reasonCode: "REPORT_PROJECTION_MISSING";
    readonly reindexRequired: true;
    readonly requestedProjectionVersion: string;
    readonly availableProjectionVersions: readonly string[];
    readonly availableProjectionVersionsTruncated: boolean;
  }
  | {
    readonly state: "unsupported";
    readonly reasonCode: "REPORT_PROJECTION_VERSION_UNSUPPORTED";
    readonly requestedProjectionVersion: string;
    readonly availableProjectionVersions: readonly string[];
    readonly availableProjectionVersionsTruncated: boolean;
  }
  | {
    readonly state: "corrupt";
    readonly reasonCode: "REPORT_PROJECTION_CORRUPT";
    readonly requestedProjectionVersion: string;
    readonly availableProjectionVersions: readonly string[];
    readonly availableProjectionVersionsTruncated: boolean;
  }
  | {
    readonly state: "generation_missing";
    readonly reasonCode: "GENERATION_NOT_FOUND";
    readonly requestedProjectionVersion: string;
  };

export type ReportProjectionReadResult =
  | {
    readonly state: "present";
    readonly projectionVersion: string;
    readonly projectionHash: string;
    readonly byteCount: number;
    readonly availableProjectionVersions: readonly string[];
    readonly availableProjectionVersionsTruncated: boolean;
    readonly projection: PublicReportSourceV1;
  }
  | Exclude<ReportProjectionStatus, { readonly state: "present" }>;

export type ReportProjectionVersionList =
  | {
    readonly state: "present";
    readonly versions: readonly string[];
    readonly truncated: boolean;
  }
  | {
    readonly state: "generation_missing";
    readonly reasonCode: "GENERATION_NOT_FOUND";
  }
  | {
    readonly state: "corrupt";
    readonly reasonCode: "REPORT_PROJECTION_CORRUPT";
  };

export interface SqliteAtlasStoreOptions {
  readonly clock?: () => number;
  readonly faultInjector?: (step: PublicationStep) => void;
  readonly readOnly?: boolean;
}

export class SqliteAtlasStore implements GenerationStore {
  readonly #database: DatabaseSync;
  readonly #clock: () => number;
  readonly #faultInjector: ((step: PublicationStep) => void) | undefined;
  readonly #readOnly: boolean;
  readonly #schemaVersion: number;
  #closed = false;
  #lastPublicationPerformance: readonly IndexPerformancePhase[] = [];
  #lastGenerationStatus: GenerationStatus | undefined;

  constructor(databasePath: string, options: SqliteAtlasStoreOptions = {}) {
    const readOnly = options.readOnly ?? false;
    if (databasePath !== ":memory:" && !readOnly) {
      mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
    }
    this.#clock = options.clock ?? Date.now;
    this.#faultInjector = options.faultInjector;
    this.#readOnly = readOnly;
    // Keep public state paths canonical. Only SQLite needs the extended path
    // so Windows can open the database and its rollback journal.
    const sqlitePath = process.platform === "win32" && databasePath !== ":memory:"
      ? path.toNamespacedPath(path.resolve(databasePath))
      : databasePath;
    this.#database = new DatabaseSync(sqlitePath, {
      allowExtension: false,
      enableForeignKeyConstraints: true,
      readOnly
    });
    if (readOnly) {
      this.#database.exec(`
        PRAGMA query_only = ON;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA trusted_schema = OFF;
        PRAGMA temp_store = MEMORY;
      `);
      this.#schemaVersion = this.getSchemaVersion();
      return;
    }
    this.#database.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA trusted_schema = OFF;
        PRAGMA temp_store = MEMORY;
    `);
    const journalMode = this.#database
      .prepare("PRAGMA journal_mode = DELETE")
      .get() as SqliteRow;
    if (text(journalMode, "journal_mode").toLowerCase() !== "delete") {
      this.#database.close();
      throw new Error(
        "Impact Atlas state could not enter rollback-journal mode."
      );
    }
    try {
      this.#database.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          description TEXT NOT NULL,
          applied_at TEXT NOT NULL
        ) STRICT;
      `);
      this.#migrate();
      this.#schemaVersion = this.getSchemaVersion();
    } catch (error) {
      this.#database.close();
      this.#closed = true;
      throw error;
    }
  }

  #migrate(): void {
    const current = this.getSchemaVersion();
    for (const migration of sqliteMigrations) {
      if (migration.version <= current) {
        continue;
      }
      this.#transaction(() => {
        if (migration.version <= this.getSchemaVersion()) return;
        this.#database.exec(migration.sql);
        this.#database
          .prepare(
            `INSERT INTO schema_migrations(version, description, applied_at)
             VALUES (?, ?, ?)`
          )
          .run(
            migration.version,
            migration.description,
            new Date(this.#clock()).toISOString()
          );
        this.#database.exec(`PRAGMA user_version = ${migration.version}`);
      });
    }
  }

  #transaction<T>(
    operation: () => T,
    observer?: RefreshFailureObserver,
    afterCommit?: () => void
  ): T {
    observer?.enter("sqlite_transaction_begin", undefined, {
      transactionState: "not_started",
      publishState: "not_started"
    });
    this.#database.exec("BEGIN IMMEDIATE");
    observer?.complete("sqlite_transaction_begin", {
      transactionState: "active",
      publishState: "transaction_active"
    });
    let committed = false;
    try {
      const result = operation();
      observer?.enter("sqlite_transaction_commit");
      this.#database.exec("COMMIT");
      committed = true;
      afterCommit?.();
      observer?.complete("sqlite_transaction_commit", {
        transactionState: "committed",
        publishState: "committed",
        generationState: "persisted"
      });
      return result;
    } catch (error) {
      if (committed) {
        try {
          observer?.markFailedPhase();
        } catch {
          // Diagnostics must not replace the original post-commit failure.
        }
        throw error;
      }
      observer?.markFailedPhase();
      observer?.enter("sqlite_rollback");
      try {
        // Some SQLite errors abort the transaction before control returns to Node.
        if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
        observer?.complete("sqlite_rollback", {
          transactionState: "rolled_back",
          publishState: "rolled_back"
        });
      } catch (rollbackError) {
        observer?.update({
          transactionState: "rollback_failed",
          publishState: "failed"
        });
        throw rollbackError;
      }
      throw error;
    }
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("SQLite Atlas store is closed.");
    }
  }

  getSchemaVersion(): number {
    this.#assertOpen();
    const row = this.#database
      .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
      .get() as SqliteRow;
    return integer(row, "version");
  }

  acquireProjectLock(
    projectId: string,
    ownerToken: string,
    ttlMs: number
  ): boolean {
    this.#assertOpen();
    if (
      projectId.trim() === "" ||
      ownerToken.trim() === "" ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 1 ||
      ttlMs > 300_000
    ) {
      throw new Error("Project lock input is invalid.");
    }
    const now = this.#clock();
    return this.#transaction(() => {
      this.#database
        .prepare("DELETE FROM project_locks WHERE expires_at <= ?")
        .run(now);
      const result = this.#database
        .prepare(
          `INSERT INTO project_locks(project_id, owner_token, expires_at)
           VALUES (?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             owner_token = excluded.owner_token,
             expires_at = excluded.expires_at
           WHERE project_locks.owner_token = excluded.owner_token`
        )
        .run(projectId, ownerToken, now + ttlMs);
      return Number(result.changes) === 1;
    });
  }

  releaseProjectLock(projectId: string, ownerToken: string): void {
    this.#assertOpen();
    this.#database
      .prepare(
        "DELETE FROM project_locks WHERE project_id = ? AND owner_token = ?"
      )
      .run(projectId, ownerToken);
  }

  #assertProjectLock(
    projectId: string,
    ownerToken: string,
    lockMode: "lease" | "transaction"
  ): void {
    const row = this.#database
      .prepare(
        `SELECT owner_token, expires_at
         FROM project_locks
         WHERE project_id = ?`
      )
      .get(projectId) as SqliteRow | undefined;
    const active = row !== undefined && integer(row, "expires_at") > this.#clock();
    const owned = active && text(row, "owner_token") === ownerToken;
    if (lockMode === "transaction" && active && !owned) {
      throw new Error("Another Atlas writer holds the project lock.");
    }
    if (lockMode === "lease" && !owned) {
      throw new Error("Project lock is not held by this writer.");
    }
  }

  #assertOrBindWorkspace(
    projectId: string,
    worktreeId: string,
    canonicalRoot: string
  ): void {
    const row = this.#database
      .prepare(
        `SELECT canonical_root
         FROM workspace_identity_bindings
         WHERE project_id = ? AND worktree_id = ?`
      )
      .get(projectId, worktreeId) as SqliteRow | undefined;
    if (row === undefined) {
      this.#database
        .prepare(
          `INSERT INTO workspace_identity_bindings(
             project_id, worktree_id, canonical_root
           ) VALUES (?, ?, ?)`
        )
        .run(projectId, worktreeId, canonicalRoot);
      return;
    }
    const boundRoot = text(row, "canonical_root");
    this.#assertSameCanonicalRoot(boundRoot, canonicalRoot);
  }

  publishGeneration(
    candidate: GenerationCandidate,
    ownerToken: string,
    observer?: RefreshFailureObserver,
    afterCommit?: (snapshotId: SnapshotId) => void,
    lockMode: "lease" | "transaction" = "lease"
  ): SnapshotId {
    this.#assertOpen();
    this.#lastPublicationPerformance = [];
    observer?.enter("generation_serialization", undefined, {
      generationId: candidate.graph.snapshotId,
      generationState: "serializing",
      publishState: "candidate",
      processedEntityCount: candidate.graph.entities.length,
      processedEdgeCount: candidate.graph.edges.length,
      configuredHardBounds: {
        calibrationRecordBytes: CALIBRATION_LIMITS.recordBytes,
        calibrationReceiptBytes: CALIBRATION_LIMITS.receiptBytes,
        publicProjectionBytes: PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES,
        relationDiagnosticSummaryBytes:
          RELATION_DIAGNOSTIC_BOUNDS.maxSummaryBytes
      },
      payloadSizeCounters: {
        entityCount: candidate.graph.entities.length,
        edgeCount: candidate.graph.edges.length,
        eligibilityDecisionCount:
          candidate.calibrationEligibility?.length ?? 0
      }
    });
    const serializationStarted = performance.now();
    const index: AtlasIndex = candidate;
    const snapshotId = index.graph.snapshotId;
    const preparedDiagnosticPublication =
      validateRelationDiagnosticPublication(index);
    const preparedRelationDiagnostics =
      preparedDiagnosticPublication.diagnostics;
    const preparedDiagnosticAvailability =
      preparedDiagnosticPublication.state;
    const preparedProjection = candidate.reportProjection === undefined
      ? undefined
      : prepareReportProjection(candidate.reportProjection, index);
    const preparedCalibrations: PreparedCalibrationRecord[] = [];
    for (const [ordinal, calibration] of
      (candidate.calibrations ?? []).entries()) {
      const logicalBytes = calibrationSemanticRecordBytes(calibration);
      const receiptBytes = Buffer.byteLength(
        JSON.stringify(calibration.validationReceipt),
        "utf8"
      );
      observer?.update({
        batchOrdinal: ordinal,
        objectKind: "calibration",
        payloadSizeCounters: {
          [`calibrationLogicalBytes${ordinal}`]: logicalBytes,
          [`calibrationReceiptBytes${ordinal}`]: receiptBytes
        }
      });
      const prepared = prepareCalibrationRecord(calibration);
      preparedCalibrations.push(prepared);
      observer?.update({
        payloadSizeCounters: {
          [`calibrationStoredBytes${ordinal}`]: prepared.storageBytes
        }
      });
    }
    const calibrationEntityIds = new Set(candidate.graph.entities.map((entity) => entity.id));
    const preparedEligibility = (candidate.calibrationEligibility ?? []).map((decision) => {
      const calibration = candidate.calibrations?.find((item) => item.identity.profileId === decision.profileId);
      if (
        calibration === undefined || decision.generation !== snapshotId ||
        !calibrationEntityIds.has(decision.entityId)
      ) {
        throw new TypeError("Calibration eligibility does not match its generation identity.");
      }
      const decisionJson = encodeJson(decision);
      return {
        decision,
        identity: calibration.identity,
        eligibilityPolicyVersion: calibration.policyVersions.eligibility,
        evidenceJson: encodeJson(decision.evidence),
        decisionHash: sha256(decisionJson)
      };
    });
    const publishedAt = preparedProjection?.createdAt ??
      new Date(this.#clock()).toISOString();
    const metadata = encodeJson({
      metadataVersion: 2,
      scope: index.scope,
      completeness: index.completeness,
      profiles: index.profiles,
      workspace: index.workspace,
      statistics: index.statistics,
      ...(preparedRelationDiagnostics === undefined
        ? preparedDiagnosticAvailability === "diagnostics_disabled"
          ? {
              relationDiagnosticAvailability:
                RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY
            }
          : {}
        : { relationDiagnostics: preparedRelationDiagnostics.summary,
            ...(index.relationSites ? {relationSites: index.relationSites} : {}) }),
      ...(index.calibrationSummary === undefined
        ? {}
        : { calibrationSummary: index.calibrationSummary }),
      ...(preparedProjection === undefined
        ? {}
        : {
          reportProjection: {
            projectionVersion: preparedProjection.version,
            projectionHash: preparedProjection.hash,
            analysisIds: preparedProjection.projection.identity.analysisIds,
            catalogIds: preparedProjection.projection.identity.catalogIds
          }
        })
    });
    observer?.complete("generation_serialization", {
      generationState: "persisting",
      payloadSizeCounters: {
        generationMetadataBytes: Buffer.byteLength(metadata, "utf8"),
        relationDiagnosticSummaryBytes:
          preparedRelationDiagnostics?.byteCount ?? 0,
        publicProjectionBytes: preparedProjection?.byteCount ?? 0,
        calibrationCount: preparedCalibrations.length,
        calibrationModuleCount: (candidate.calibrations ?? []).reduce(
          (total, item) => total + item.modules.length,
          0
        ),
        calibrationMembershipCount: (candidate.calibrations ?? []).reduce(
          (total, item) => total + item.memberships.length,
          0
        ),
        calibrationSeedCount: (candidate.calibrations ?? []).reduce(
          (total, item) => total + item.seeds.length,
          0
        ),
        calibrationCompletenessCount: (candidate.calibrations ?? []).reduce(
          (total, item) => total + item.scopedCompleteness.length,
          0
        ),
        calibrationTestMappingCount: (candidate.calibrations ?? []).reduce(
          (total, item) => total + item.testMappings.length,
          0
        )
      }
    });
    const semanticHash = semanticGraphHash(index.graph);
    const key = profilesKey(index.scope.profiles);
    const analysisContextId = normalizeAnalysisContextId(
      index.scope.analysisContextId
    );
    const serializationDurationMs = performance.now() - serializationStarted;
    let entityDurationMs = 0;
    let edgeDurationMs = 0;
    let calibrationDurationMs = 0;
    let eligibilityDurationMs = 0;
    let currentPointerDurationMs = 0;

    this.#faultInjector?.("before_transaction");
    const transactionStarted = performance.now();
    this.#transaction(() => {
      // BEGIN IMMEDIATE serializes writers after the candidate has been prepared.
      // Transaction-scoped publication still honors an existing explicit lease.
      this.#assertProjectLock(index.scope.projectId, ownerToken, lockMode);
      this.#assertOrBindWorkspace(
        index.scope.projectId,
        index.scope.worktreeId,
        index.workspace.identity.root
      );
      if (preparedProjection !== undefined) {
        assertPreparedProjectionMatches(preparedProjection, index);
      }
      observer?.enter("generation_insert", undefined, {
        generationState: "persisting",
        publishState: "transaction_active"
      });
      const inserted = this.#database
        .prepare(
          `INSERT OR IGNORE INTO generations(
             snapshot_id, project_id, worktree_id, revision, overlay_id,
             profiles_key, analysis_context_id, metadata_json, semantic_hash,
             entity_count, edge_count, published_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          snapshotId,
          index.scope.projectId,
          index.scope.worktreeId,
          index.scope.revision,
          index.scope.overlayId,
          key,
          analysisContextId,
          metadata,
          semanticHash,
          index.graph.entities.length,
          index.graph.edges.length,
          publishedAt
        );
      observer?.complete("generation_insert");
      const isNew = Number(inserted.changes) === 1;
      if (isNew) {
        this.#faultInjector?.("after_generation");
        observer?.enter("entity_insert", undefined, {
          objectKind: "entity",
          batchOrdinal: 0,
          processedEntityCount: 0
        });
        const entityStarted = performance.now();
        const insertEntity = this.#database.prepare(
          `INSERT INTO generation_entities(
             snapshot_id, ordinal, entity_id, entity_json
           ) VALUES (?, ?, ?, ?)`
        );
        index.graph.entities.forEach((entity, ordinal) => {
          insertEntity.run(snapshotId, ordinal, entity.id, encodeJson(entity));
          observer?.update({
            batchOrdinal: ordinal,
            processedEntityCount: ordinal + 1
          });
        });
        entityDurationMs = performance.now() - entityStarted;
        observer?.complete("entity_insert", {
          processedEntityCount: index.graph.entities.length
        });
        this.#faultInjector?.("after_entities");
        observer?.enter("edge_insert", undefined, {
          objectKind: "edge",
          relationKind: "dependency_edge",
          batchOrdinal: 0,
          processedEdgeCount: 0
        });
        const edgeStarted = performance.now();
        const insertEdge = this.#database.prepare(
          `INSERT INTO generation_edges(
             snapshot_id, ordinal, edge_id, edge_json
           ) VALUES (?, ?, ?, ?)`
        );
        index.graph.edges.forEach((edge, ordinal) => {
          insertEdge.run(snapshotId, ordinal, edge.id, encodeJson(edge));
          observer?.update({
            batchOrdinal: ordinal,
            processedEdgeCount: ordinal + 1
          });
        });
        edgeDurationMs = performance.now() - edgeStarted;
        observer?.complete("edge_insert", {
          processedEdgeCount: index.graph.edges.length
        });
        this.#faultInjector?.("after_edges");
        if (preparedProjection !== undefined) {
          this.#faultInjector?.("before_projection_insert");
          observer?.enter("projection_insert", undefined, {
            objectKind: "report_projection"
          });
          this.#insertProjection(snapshotId, preparedProjection);
          observer?.complete("projection_insert");
          this.#faultInjector?.("after_projection_insert");
        }
      } else {
        assertExistingGenerationMatches(
          this.#database,
          index,
          semanticHash
        );
        this.#assertExistingRelationDiagnosticsMatch(
          snapshotId,
          preparedRelationDiagnostics,
          preparedDiagnosticAvailability
        );
        if (preparedProjection !== undefined) {
          this.#assertExistingProjectionMatches(
            snapshotId,
            preparedProjection
          );
        }
      }
      const calibrationStarted = performance.now();
      for (const [ordinal, calibration] of preparedCalibrations.entries()) {
        this.#faultInjector?.("before_calibration_upsert");
        this.#upsertCalibration(calibration, index, observer, ordinal);
        this.#faultInjector?.("after_calibration_upsert");
      }
      calibrationDurationMs = performance.now() - calibrationStarted;
      if (preparedEligibility.length > 0) {
        observer?.enter("eligibility_insert", undefined, {
          objectKind: "calibration_eligibility",
          batchOrdinal: 0
        });
        const eligibilityStarted = performance.now();
        const insertEligibility = this.#database.prepare(
          `INSERT OR IGNORE INTO calibration_entity_eligibility(
             project_id, worktree_id, profile_id, calibration_schema_version,
             eligibility_policy_version, generation, entity_id,
             eligibility_class, module_eligible,
             reason, evidence_json, decision_hash
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        const readEligibility = this.#database.prepare(
          `SELECT decision_hash FROM calibration_entity_eligibility
           WHERE project_id = ? AND worktree_id = ? AND profile_id = ?
             AND calibration_schema_version = ? AND eligibility_policy_version = ?
             AND generation = ? AND entity_id = ?`
        );
        for (const [ordinal, prepared] of preparedEligibility.entries()) {
          const identity = prepared.identity;
          const decision = prepared.decision;
          const insertedEligibility = insertEligibility.run(
            identity.projectId, identity.worktreeId, identity.profileId,
            identity.schemaVersion, prepared.eligibilityPolicyVersion,
            decision.generation, decision.entityId,
            decision.eligibilityClass, decision.moduleEligible ? 1 : 0,
            decision.reason, prepared.evidenceJson, prepared.decisionHash
          );
          if (Number(insertedEligibility.changes) === 0) {
            const row = readEligibility.get(
              identity.projectId, identity.worktreeId, identity.profileId,
              identity.schemaVersion, prepared.eligibilityPolicyVersion,
              decision.generation, decision.entityId
            ) as SqliteRow | undefined;
            if (row === undefined || text(row, "decision_hash") !== prepared.decisionHash) {
              throw new Error("Calibration eligibility identity collision detected.");
            }
          }
          observer?.update({ batchOrdinal: ordinal });
        }
        eligibilityDurationMs = performance.now() - eligibilityStarted;
        observer?.complete("eligibility_insert");
      }
      this.#faultInjector?.("before_current_pointer");
      observer?.enter("current_pointer_update");
      const currentPointerStarted = performance.now();
      this.#database
        .prepare(
          `INSERT INTO current_generations(
             project_id, worktree_id, profiles_key, analysis_context_id,
             snapshot_id
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(
             project_id, worktree_id, profiles_key, analysis_context_id
           )
           DO UPDATE SET snapshot_id = excluded.snapshot_id`
        )
        .run(
          index.scope.projectId,
          index.scope.worktreeId,
          key,
          analysisContextId,
          snapshotId
        );
      currentPointerDurationMs = performance.now() - currentPointerStarted;
      observer?.complete("current_pointer_update", {
        publishState: "current_pointer_updated"
      });
      this.#faultInjector?.("during_current_pointer_update");
      this.#faultInjector?.("before_commit");
    }, observer, () => afterCommit?.(snapshotId));
    const transactionDurationMs = performance.now() - transactionStarted;
    const phase = (
      name: IndexPerformancePhaseName,
      durationMs: number,
      counts: Readonly<Record<string, number>>
    ): IndexPerformancePhase => Object.freeze({
      phase: name,
      durationMs: Math.max(0, Math.round(durationMs * 1_000) / 1_000),
      counts: Object.freeze({ ...counts })
    });
    this.#lastPublicationPerformance = Object.freeze([
      phase("generation_serialization", serializationDurationMs, {
        entities: index.graph.entities.length,
        edges: index.graph.edges.length,
        calibrations: preparedCalibrations.length,
        eligibility: preparedEligibility.length
      }),
      phase("sqlite_entity_publication", entityDurationMs, {
        rows: entityDurationMs === 0 ? 0 : index.graph.entities.length
      }),
      phase("sqlite_edge_publication", edgeDurationMs, {
        rows: edgeDurationMs === 0 ? 0 : index.graph.edges.length
      }),
      phase("sqlite_calibration_publication", calibrationDurationMs, {
        rows: preparedCalibrations.length
      }),
      phase("sqlite_eligibility_publication", eligibilityDurationMs, {
        rows: preparedEligibility.length
      }),
      phase("sqlite_current_pointer_publication", currentPointerDurationMs, {
        rows: 1
      }),
      phase("sqlite_transaction_total", transactionDurationMs, {
        generations: 1
      })
    ]);
    return snapshotId;
  }

  publicationPerformance(): readonly IndexPerformancePhase[] {
    return this.#lastPublicationPerformance;
  }

  #assertExistingRelationDiagnosticsMatch(
    snapshotId: SnapshotId,
    prepared: FinalizedRelationDiagnostics | undefined,
    preparedAvailability:
      | "available"
      | "diagnostics_disabled"
  ): void {
    const row = this.#database.prepare(
      "SELECT metadata_json FROM generations WHERE snapshot_id = ?"
    ).get(snapshotId) as SqliteRow | undefined;
    if (row === undefined) {
      throw new Error("Existing generation metadata is missing.");
    }
    const existingMetadata = decodeMetadata(
      text(row, "metadata_json"),
      snapshotId
    );
    const existing = existingMetadata.relationDiagnostics;
    if (
      existingMetadata.relationDiagnosticAvailability.state !==
        preparedAvailability
    ) {
      throw new Error(
        "Snapshot identity collision with different relation diagnostic availability."
      );
    }
    if (existing === undefined || prepared === undefined) {
      return;
    }
    const existingVersionTuple = [
      existing.summary.schemaVersion,
      existing.summary.taxonomyVersion,
      existing.summary.producerSetVersion,
      existing.summary.boundsVersion
    ];
    const preparedVersionTuple = [
      prepared.summary.schemaVersion,
      prepared.summary.taxonomyVersion,
      prepared.summary.producerSetVersion,
      prepared.summary.boundsVersion
    ];
    if (
      existing.canonicalJson !== prepared.canonicalJson ||
      existing.aggregateDigest !== prepared.aggregateDigest ||
      existing.byteCount !== prepared.byteCount ||
      JSON.stringify(existingVersionTuple) !== JSON.stringify(preparedVersionTuple)
    ) {
      throw new Error(
        "Snapshot identity collision with different relation diagnostics."
      );
    }
  }

  #upsertCalibration(
    prepared: PreparedCalibrationRecord,
    index: AtlasIndex,
    observer?: RefreshFailureObserver,
    ordinal = 0
  ): void {
    const calibration = prepared.calibration;
    const identity = calibration.identity;
    const receipt = calibration.validationReceipt;
    if (
      identity.projectId !== index.scope.projectId ||
      identity.worktreeId !== index.scope.worktreeId ||
      !index.scope.profiles.includes(identity.profileId) ||
      receipt.generation !== index.graph.snapshotId ||
      receipt.revision !== index.scope.revision ||
      receipt.overlayId !== index.scope.overlayId
    ) {
      throw new TypeError("Calibration does not match its generation identity.");
    }
    const existing = this.#database.prepare(
      `SELECT validation_sequence, record_json, record_hash
       FROM workspace_calibrations
       WHERE project_id = ? AND worktree_id = ? AND profile_id = ?
         AND calibration_schema_version = ?`
    ).get(
      identity.projectId,
      identity.worktreeId,
      identity.profileId,
      identity.schemaVersion
    ) as SqliteRow | undefined;
    if (
      existing !== undefined &&
      integer(existing, "validation_sequence") === receipt.validationSequence &&
      text(existing, "record_hash") !== prepared.recordHash
    ) {
      let prior: WorkspaceCalibration;
      try {
        prior = decodeCalibrationRecord(
          text(existing, "record_json"),
          text(existing, "record_hash"),
          identity
        );
      } catch {
        throw new Error("Calibration validation sequence collides with different content.");
      }
      if (
        prior.semanticDigest === undefined ||
        prior.semanticDigest !== calibration.semanticDigest
      ) {
        throw new Error("Calibration validation sequence collides with different content.");
      }
    }
    observer?.enter("calibration_insert", undefined, {
      objectKind: "calibration",
      batchOrdinal: ordinal
    });
    this.#database.prepare(
      `INSERT INTO workspace_calibrations(
         project_id, worktree_id, profile_id, calibration_schema_version,
         record_json, record_hash, byte_count, validation_sequence,
         current_generation, current_revision, current_overlay_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(
         project_id, worktree_id, profile_id, calibration_schema_version
       ) DO UPDATE SET
         record_json = excluded.record_json,
         record_hash = excluded.record_hash,
         byte_count = excluded.byte_count,
         validation_sequence = excluded.validation_sequence,
         current_generation = excluded.current_generation,
         current_revision = excluded.current_revision,
         current_overlay_id = excluded.current_overlay_id,
         updated_at = excluded.updated_at
       WHERE excluded.validation_sequence >= workspace_calibrations.validation_sequence`
    ).run(
      identity.projectId,
      identity.worktreeId,
      identity.profileId,
      identity.schemaVersion,
      prepared.recordJson,
      prepared.recordHash,
      prepared.storageBytes,
      receipt.validationSequence,
      receipt.generation,
      receipt.revision,
      receipt.overlayId,
      receipt.validatedAt
    );
    observer?.complete("calibration_insert");
    observer?.enter("receipt_insert", undefined, {
      objectKind: "calibration_validation_receipt",
      batchOrdinal: ordinal
    });
    const inserted = this.#database.prepare(
      `INSERT OR IGNORE INTO calibration_validation_receipts(
         receipt_id, project_id, worktree_id, profile_id,
         calibration_schema_version, validation_sequence, generation,
         receipt_json, receipt_hash, byte_count, validated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      receipt.receiptId,
      identity.projectId,
      identity.worktreeId,
      identity.profileId,
      identity.schemaVersion,
      receipt.validationSequence,
      receipt.generation,
      prepared.receiptJson,
      prepared.receiptHash,
      prepared.receiptBytes,
      receipt.validatedAt
    );
    if (Number(inserted.changes) === 0) {
      const row = this.#database.prepare(
        `SELECT receipt_hash FROM calibration_validation_receipts
         WHERE receipt_id = ?`
      ).get(receipt.receiptId) as SqliteRow | undefined;
      if (row === undefined || text(row, "receipt_hash") !== prepared.receiptHash) {
        throw new Error("Calibration receipt identity collision detected.");
      }
    }
    observer?.complete("receipt_insert");
    this.#faultInjector?.("after_calibration_receipt");
  }

  readCalibration(
    identity: CalibrationIdentity
  ): WorkspaceCalibration | undefined {
    this.#assertOpen();
    if (this.#schemaVersion < 5) return undefined;
    const row = this.#database.prepare(
      `SELECT record_json, record_hash, byte_count, validation_sequence
       FROM workspace_calibrations
       WHERE project_id = ? AND worktree_id = ? AND profile_id = ?
         AND calibration_schema_version = ?`
    ).get(
      identity.projectId,
      identity.worktreeId,
      identity.profileId,
      identity.schemaVersion
    ) as SqliteRow | undefined;
    if (row === undefined) return undefined;
    const recordJson = text(row, "record_json");
    if (Buffer.byteLength(recordJson, "utf8") !== integer(row, "byte_count")) {
      throw new Error("Stored calibration byte count is inconsistent.");
    }
    const calibration = decodeCalibrationRecord(
      recordJson,
      text(row, "record_hash"),
      identity
    );
    if (
      calibration.validationReceipt.validationSequence !==
      integer(row, "validation_sequence")
    ) {
      throw new Error("Stored calibration sequence is inconsistent.");
    }
    return calibration;
  }

  #insertProjection(
    snapshotId: SnapshotId,
    prepared: PreparedReportProjection
  ): void {
    this.#database
      .prepare(
        `INSERT INTO generation_report_projections(
           snapshot_id, projection_version, projection_hash, projection_json,
           byte_count, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        snapshotId,
        prepared.version,
        prepared.hash,
        prepared.json,
        prepared.byteCount,
        prepared.createdAt
      );
  }

  #assertExistingProjectionMatches(
    snapshotId: SnapshotId,
    prepared: PreparedReportProjection
  ): void {
    const row = this.#projectionRow(snapshotId, prepared.version);
    if (row === undefined) {
      throw new Error(
        "Existing generation cannot be backfilled with a report projection."
      );
    }
    const projection = decodePersistedReportProjection(
      row,
      projectionParentFromGenerationRow(row)
    );
    if (
      projection.projectionHash !== prepared.hash ||
      text(row, "projection_json") !== prepared.json
    ) {
      throw new Error(
        "Snapshot identity collision with a different report projection."
      );
    }
  }

  #readGenerationHeader(snapshotId: SnapshotId): SqliteRow | undefined {
    this.#assertOpen();
    return this.#database
      .prepare(
        this.#schemaVersion === 1
          ? `SELECT metadata_json, entity_count, edge_count
             FROM generations WHERE snapshot_id = ?`
          : `SELECT metadata_json, analysis_context_id, entity_count, edge_count
             FROM generations WHERE snapshot_id = ?`
      )
      .get(snapshotId) as SqliteRow | undefined;
  }

  #decodeGenerationHeader(row: SqliteRow, snapshotId: SnapshotId) {
    const metadata = decodeMetadata(text(row, "metadata_json"), snapshotId);
    if (this.#schemaVersion >= 2 &&
      normalizeAnalysisContextId(metadata.scope.analysisContextId) !== text(row, "analysis_context_id")) {
      throw new Error("Stored generation analysis context is inconsistent.");
    }
    return metadata;
  }

  readGenerationStatus(snapshotId: SnapshotId): GenerationStatus | undefined {
    this.#assertOpen();
    if (this.#lastGenerationStatus?.snapshotId === snapshotId) return this.#lastGenerationStatus;
    const row = this.#readGenerationHeader(snapshotId);
    if (!row) return undefined;
    const counts = this.#database.prepare(`
      SELECT
        (SELECT count(*) FROM generation_entities WHERE snapshot_id = ?) AS entities,
        (SELECT count(*) FROM generation_edges WHERE snapshot_id = ?) AS edges
    `).get(snapshotId, snapshotId)!;
    if (integer(counts, "entities") !== integer(row, "entity_count") ||
      integer(counts, "edges") !== integer(row, "edge_count")) {
      throw new Error("Stored generation is incomplete.");
    }
    const catalogs = this.#database.prepare(`
      SELECT entity_json FROM generation_entities WHERE snapshot_id = ?
      AND json_extract(entity_json, '$.kind') = 'database_object'
      AND json_type(entity_json, '$.attributes.catalogId') = 'text'
    `).all(snapshotId);
    const status = {
      ...this.#decodeGenerationHeader(row, snapshotId),
      snapshotId,
      catalogGraphCurrent: currentDatabaseCatalogEntities(catalogs.map(item => decodeEntity(text(item, "entity_json"))))
    };
    this.#lastGenerationStatus = status;
    return status;
  }

  countGenerationEvidence(snapshotId: SnapshotId): number {
    this.#assertOpen();
    const count = this.#database.prepare(`
      SELECT coalesce(sum(json_array_length(edge_json, '$.evidence')), 0) AS evidence
      FROM generation_edges WHERE snapshot_id = ?
    `).get(snapshotId)!;
    return integer(count, "evidence");
  }

  readGeneration(snapshotId: SnapshotId): AtlasIndex | undefined {
    const row = this.#readGenerationHeader(snapshotId);
    if (row === undefined) {
      return undefined;
    }
    const hydrationBatchSize = 8_192;
    const entities: GraphEntity[] = [];
    const entityStatement = this.#database.prepare(
      `SELECT ordinal, entity_json FROM generation_entities
       WHERE snapshot_id = ? AND ordinal > ?
       ORDER BY ordinal LIMIT ?`
    );
    let entityOrdinal = -1;
    while (true) {
      const rows = entityStatement.all(
        snapshotId,
        entityOrdinal,
        hydrationBatchSize
      ) as SqliteRow[];
      for (const item of rows) {
        entities.push(decodeEntity(text(item, "entity_json")));
      }
      const last = rows.at(-1);
      if (last === undefined || rows.length < hydrationBatchSize) break;
      entityOrdinal = integer(last, "ordinal");
    }
    const edges: DependencyEdge[] = [];
    const edgeStatement = this.#database.prepare(
      `SELECT ordinal, edge_json FROM generation_edges
       WHERE snapshot_id = ? AND ordinal > ?
       ORDER BY ordinal LIMIT ?`
    );
    let edgeOrdinal = -1;
    while (true) {
      const rows = edgeStatement.all(
        snapshotId,
        edgeOrdinal,
        hydrationBatchSize
      ) as SqliteRow[];
      for (const item of rows) {
        edges.push(decodeEdge(text(item, "edge_json")));
      }
      const last = rows.at(-1);
      if (last === undefined || rows.length < hydrationBatchSize) break;
      edgeOrdinal = integer(last, "ordinal");
    }
    if (
      entities.length !== integer(row, "entity_count") ||
      edges.length !== integer(row, "edge_count")
    ) {
      throw new Error("Stored generation is incomplete.");
    }
    return {
      ...this.#decodeGenerationHeader(row, snapshotId),
      graph: { snapshotId, entities, edges }
    };
  }

  readCurrentGeneration(lookup: GenerationLookup): AtlasIndex | undefined {
    this.#assertOpen();
    if (this.#schemaVersion >= 3) {
      const binding = this.#database
        .prepare(
          `SELECT canonical_root
           FROM workspace_identity_bindings
           WHERE project_id = ? AND worktree_id = ?`
        )
        .get(
          lookup.projectId,
          lookup.worktreeId
        ) as SqliteRow | undefined;
      if (binding !== undefined) {
        this.#assertSameCanonicalRoot(
          text(binding, "canonical_root"),
          lookup.canonicalRoot
        );
      }
    }
    const analysisContextId = normalizeAnalysisContextId(
      lookup.analysisContextId
    );
    if (this.#schemaVersion === 1 && analysisContextId !== "source-only-v1") {
      return undefined;
    }
    const row = this.#database
      .prepare(
        this.#schemaVersion === 1
          ? `SELECT c.snapshot_id
             FROM current_generations AS c
             INNER JOIN generations AS g
               ON g.snapshot_id = c.snapshot_id
              AND g.project_id = c.project_id
              AND g.worktree_id = c.worktree_id
              AND g.profiles_key = c.profiles_key
             WHERE c.project_id = ?
               AND c.worktree_id = ?
               AND c.profiles_key = ?`
          : `SELECT c.snapshot_id
             FROM current_generations AS c
             INNER JOIN generations AS g
               ON g.snapshot_id = c.snapshot_id
              AND g.project_id = c.project_id
              AND g.worktree_id = c.worktree_id
              AND g.profiles_key = c.profiles_key
              AND g.analysis_context_id = c.analysis_context_id
             WHERE c.project_id = ?
               AND c.worktree_id = ?
               AND c.profiles_key = ?
               AND c.analysis_context_id = ?`
      )
      .get(
        lookup.projectId,
        lookup.worktreeId,
        profilesKey(lookup.profiles),
        ...(this.#schemaVersion === 1 ? [] : [analysisContextId])
      ) as SqliteRow | undefined;
    if (row === undefined) {
      return undefined;
    }
    const current = this.readGeneration(
      text(row, "snapshot_id") as SnapshotId
    );
    if (current !== undefined) {
      this.#assertSameCanonicalRoot(
        current.workspace.identity.root,
        lookup.canonicalRoot
      );
    }
    return current;
  }

  testTraceTotals(generation: SnapshotId) {
    this.#assertOpen();
    if (this.#schemaVersion < 8 && this.getSchemaVersion() < 8) return {runs:0,pairs:0};
    const row = this.#database.prepare(
      "SELECT count(*) AS runs, coalesce(sum(pairs),0) AS pairs FROM test_traces WHERE snapshot_id=?"
    ).get(generation)!;
    return {runs:integer(row,"runs"), pairs:integer(row,"pairs")};
  }

  readTestTraces(generation: SnapshotId): TestTrace[] {
    this.#assertOpen();
    if (this.#schemaVersion < 8 && this.getSchemaVersion() < 8) return [];
    return this.#database.prepare(`SELECT trace_json FROM test_traces WHERE snapshot_id = ?
      ORDER BY profile, test_path, run_id`).all(generation)
      .map(row => JSON.parse(text(row, "trace_json")) as TestTrace);
  }

  recordTestTrace(lookup: GenerationLookup, trace: TestTrace): "stale" | "limit" | "recorded" | "removed" {
    return this.#transaction(() => {
      if (this.readLatestCurrentSnapshotId(lookup) !== trace.generation) return "stale";
      const key = [trace.generation,trace.profile,trace.testPath,trace.runId];
      const payload = JSON.stringify(trace);
      const totals = this.#database.prepare(`SELECT coalesce(sum(pairs),0) AS n,
        coalesce(sum(length(cast(trace_json AS blob))),0) AS bytes FROM test_traces
        WHERE snapshot_id=? AND NOT (profile=? AND test_path=? AND run_id=?)`).get(...key)!;
      if (trace.calls.length && (integer(totals,"n") + trace.calls.length > 4096 ||
          integer(totals,"bytes") + Buffer.byteLength(payload) > 2 * 1024 * 1024)) return "limit";
      this.#database.prepare("DELETE FROM test_traces WHERE snapshot_id=? AND profile=? AND test_path=? AND run_id=?").run(...key);
      if (!trace.calls.length) return "removed";
      this.#database.prepare("INSERT INTO test_traces VALUES (?,?,?,?,?,?)").run(...key,trace.calls.length,payload);
      return "recorded";
    });
  }

  readVerifiedSourceLinks(lookup: GenerationLookup): readonly VerifiedSourceLink[] {
    this.#assertOpen();
    if (this.#schemaVersion < 7 && this.getSchemaVersion() < 7) return [];
    return this.#database.prepare(`SELECT source_id, target_id, test_hash, target_hash, target_path, read_line
      FROM verified_source_links WHERE project_id = ? AND worktree_id = ? AND profiles_key = ?
      ORDER BY source_id, target_id`).all(lookup.projectId, lookup.worktreeId, profilesKey(lookup.profiles))
      .map(row => ({ source: text(row, "source_id") as VerifiedSourceLink["source"],
        target: text(row, "target_id") as VerifiedSourceLink["target"],
        testHash: text(row, "test_hash"), targetHash: text(row, "target_hash"),
        targetPath: text(row, "target_path"), readLine: integer(row, "read_line") }));
  }

  recordVerifiedSourceLink(lookup: GenerationLookup, generation: SnapshotId, link: VerifiedSourceLink): boolean {
    return this.#transaction(() => {
      if (this.readLatestCurrentSnapshotId(lookup) !== generation) return false;
      this.#database.prepare(`INSERT INTO verified_source_links
        (project_id, worktree_id, profiles_key, source_id, target_id, test_hash, target_hash, target_path,
          read_line, verified_snapshot_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, worktree_id, profiles_key, source_id, target_id) DO UPDATE SET
          test_hash = excluded.test_hash, target_hash = excluded.target_hash, target_path = excluded.target_path,
          read_line = excluded.read_line, verified_snapshot_id = excluded.verified_snapshot_id`)
        .run(lookup.projectId, lookup.worktreeId, profilesKey(lookup.profiles), link.source, link.target,
          link.testHash, link.targetHash, link.targetPath, link.readLine, generation);
      return true;
    });
  }

  readLatestCurrentGeneration(
    lookup: GenerationLookup
  ): AtlasIndex | undefined {
    const snapshotId = this.readLatestCurrentSnapshotId(lookup);
    if (snapshotId === undefined) return undefined;
    const current = this.readGeneration(snapshotId);
    if (current !== undefined) {
      this.#assertSameCanonicalRoot(
        current.workspace.identity.root,
        lookup.canonicalRoot
      );
    }
    return current;
  }

  readLatestCurrentSnapshotId(
    lookup: GenerationLookup
  ): SnapshotId | undefined {
    this.#assertOpen();
    if (this.#schemaVersion >= 3) {
      const binding = this.#database
        .prepare(
          `SELECT canonical_root
           FROM workspace_identity_bindings
           WHERE project_id = ? AND worktree_id = ?`
        )
        .get(lookup.projectId, lookup.worktreeId) as SqliteRow | undefined;
      if (binding !== undefined) {
        this.#assertSameCanonicalRoot(
          text(binding, "canonical_root"),
          lookup.canonicalRoot
        );
      }
    }
    const row = this.#database.prepare(
      `SELECT c.snapshot_id
       FROM current_generations AS c
       INNER JOIN generations AS g
         ON g.snapshot_id = c.snapshot_id
        AND g.project_id = c.project_id
        AND g.worktree_id = c.worktree_id
        AND g.profiles_key = c.profiles_key
       WHERE c.project_id = ?
         AND c.worktree_id = ?
         AND c.profiles_key = ?
       ORDER BY g.published_at DESC, c.snapshot_id DESC
       LIMIT 1`
    ).get(
      lookup.projectId,
      lookup.worktreeId,
      profilesKey(lookup.profiles)
    ) as SqliteRow | undefined;
    if (row === undefined) return undefined;
    return text(row, "snapshot_id") as SnapshotId;
  }

  listReportProjectionVersions(
    snapshotId: SnapshotId
  ): ReportProjectionVersionList {
    this.#assertOpen();
    if (!this.#generationExists(snapshotId)) {
      return {
        state: "generation_missing",
        reasonCode: "GENERATION_NOT_FOUND"
      };
    }
    if (this.#schemaVersion < 4) {
      return { state: "present", versions: [], truncated: false };
    }
    const invalidVersion = this.#database
      .prepare(
        `SELECT 1 AS invalid
         FROM generation_report_projections
         WHERE snapshot_id = ?
           AND length(CAST(projection_version AS BLOB)) > 64
         LIMIT 1`
      )
      .get(snapshotId);
    if (invalidVersion !== undefined) {
      return {
        state: "corrupt",
        reasonCode: "REPORT_PROJECTION_CORRUPT"
      };
    }
    const rows = this.#database
      .prepare(
        `SELECT projection_version
         FROM generation_report_projections
         WHERE snapshot_id = ?
         ORDER BY projection_version
         LIMIT ?`
      )
      .all(
        snapshotId,
        MAX_LISTED_REPORT_PROJECTION_VERSIONS + 1
      ) as SqliteRow[];
    const truncated =
      rows.length > MAX_LISTED_REPORT_PROJECTION_VERSIONS;
    const versions = rows.slice(0, MAX_LISTED_REPORT_PROJECTION_VERSIONS)
      .map((row) => text(row, "projection_version"));
    if (versions.some((version) =>
      !isBoundedReportProjectionVersion(version)
    )) {
      return {
        state: "corrupt",
        reasonCode: "REPORT_PROJECTION_CORRUPT"
      };
    }
    return {
      state: "present",
      versions: Object.freeze(versions),
      truncated
    };
  }

  getReportProjectionStatus(
    snapshotId: SnapshotId,
    projectionVersion: string = SUPPORTED_REPORT_PROJECTION_VERSION
  ): ReportProjectionStatus {
    const result = this.readReportProjection(snapshotId, projectionVersion);
    if (result.state !== "present") {
      return result;
    }
    return {
      state: "present",
      projectionVersion: result.projectionVersion,
      projectionHash: result.projectionHash,
      byteCount: result.byteCount,
      availableProjectionVersions: result.availableProjectionVersions,
      availableProjectionVersionsTruncated:
        result.availableProjectionVersionsTruncated
    };
  }

  readReportProjection(
    snapshotId: SnapshotId,
    projectionVersion: string = SUPPORTED_REPORT_PROJECTION_VERSION
  ): ReportProjectionReadResult {
    this.#assertOpen();
    if (!isBoundedReportProjectionVersion(projectionVersion)) {
      throw new TypeError("Report projection version is invalid.");
    }
    const listed = this.listReportProjectionVersions(snapshotId);
    if (listed.state === "generation_missing") {
      return {
        state: "generation_missing",
        reasonCode: "GENERATION_NOT_FOUND",
        requestedProjectionVersion: projectionVersion
      };
    }
    if (listed.state === "corrupt") {
      return {
        state: "corrupt",
        reasonCode: "REPORT_PROJECTION_CORRUPT",
        requestedProjectionVersion: projectionVersion,
        availableProjectionVersions: [],
        availableProjectionVersionsTruncated: false
      };
    }
    const availableProjectionVersions = listed.versions;
    const availableProjectionVersionsTruncated = listed.truncated;
    if (projectionVersion !== SUPPORTED_REPORT_PROJECTION_VERSION) {
      return {
        state: "unsupported",
        reasonCode: "REPORT_PROJECTION_VERSION_UNSUPPORTED",
        requestedProjectionVersion: projectionVersion,
        availableProjectionVersions,
        availableProjectionVersionsTruncated
      };
    }
    if (this.#schemaVersion < 4) {
      return {
        state: "absent",
        reasonCode: "REPORT_PROJECTION_MISSING",
        reindexRequired: true,
        requestedProjectionVersion: projectionVersion,
        availableProjectionVersions,
        availableProjectionVersionsTruncated
      };
    }
    let row: SqliteRow | undefined;
    try {
      row = this.#projectionRow(snapshotId, projectionVersion);
    } catch {
      return {
        state: "corrupt",
        reasonCode: "REPORT_PROJECTION_CORRUPT",
        requestedProjectionVersion: projectionVersion,
        availableProjectionVersions,
        availableProjectionVersionsTruncated
      };
    }
    if (row === undefined) {
      return {
        state: "absent",
        reasonCode: "REPORT_PROJECTION_MISSING",
        reindexRequired: true,
        requestedProjectionVersion: projectionVersion,
        availableProjectionVersions,
        availableProjectionVersionsTruncated
      };
    }
    try {
      const projection = decodePersistedReportProjection(
        row,
        projectionParentFromGenerationRow(row)
      );
      return {
        state: "present",
        projectionVersion,
        projectionHash: projection.projectionHash,
        byteCount: projection.byteCount,
        availableProjectionVersions,
        availableProjectionVersionsTruncated,
        projection
      };
    } catch {
      return {
        state: "corrupt",
        reasonCode: "REPORT_PROJECTION_CORRUPT",
        requestedProjectionVersion: projectionVersion,
        availableProjectionVersions,
        availableProjectionVersionsTruncated
      };
    }
  }

  #generationExists(snapshotId: SnapshotId): boolean {
    return this.#database
      .prepare("SELECT 1 AS found FROM generations WHERE snapshot_id = ?")
      .get(snapshotId) !== undefined;
  }

  #projectionRow(
    snapshotId: SnapshotId,
    projectionVersion: string
  ): SqliteRow | undefined {
    const size = this.#database
      .prepare(
        `SELECT
           length(CAST(p.projection_json AS BLOB)) AS stored_json_bytes,
           length(CAST(g.metadata_json AS BLOB)) AS stored_metadata_bytes
         FROM generation_report_projections AS p
         INNER JOIN generations AS g ON g.snapshot_id = p.snapshot_id
         WHERE p.snapshot_id = ? AND p.projection_version = ?`
      )
      .get(snapshotId, projectionVersion) as SqliteRow | undefined;
    if (size === undefined) {
      return undefined;
    }
    if (
      integer(size, "stored_json_bytes") >
      PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES ||
      integer(size, "stored_metadata_bytes") >
      PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES
    ) {
      throw new TypeError("Stored report projection exceeds its byte bound.");
    }
    return this.#database
      .prepare(
        `SELECT
           p.projection_version, p.projection_hash, p.projection_json,
           p.byte_count, p.created_at,
           g.snapshot_id, g.project_id, g.worktree_id, g.revision,
           g.overlay_id, g.profiles_key, g.analysis_context_id,
           g.metadata_json, g.published_at
         FROM generation_report_projections AS p
         INNER JOIN generations AS g ON g.snapshot_id = p.snapshot_id
         WHERE p.snapshot_id = ? AND p.projection_version = ?`
      )
      .get(snapshotId, projectionVersion) as SqliteRow | undefined;
  }

  #assertSameCanonicalRoot(left: string, right: string): void {
    const matches =
      process.platform === "win32"
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
    if (!matches) {
      throw new Error(
        "Atlas state is bound to a different canonical worktree. Use separate state."
      );
    }
  }

  listEntities(
    snapshotId: SnapshotId,
    request: PageRequest
  ): Page<GraphEntity> {
    const page = this.#pageRows(snapshotId, request, "entity");
    return {
      items: page.rows.map((row) =>
        decodeEntity(text(row, "item_json"))
      ),
      ...(page.nextCursor === undefined
        ? {}
        : { nextCursor: page.nextCursor })
    };
  }

  listEdges(
    snapshotId: SnapshotId,
    request: PageRequest
  ): Page<DependencyEdge> {
    const page = this.#pageRows(snapshotId, request, "edge");
    return {
      items: page.rows.map((row) => decodeEdge(text(row, "item_json"))),
      ...(page.nextCursor === undefined
        ? {}
        : { nextCursor: page.nextCursor })
    };
  }

  #pageRows(
    snapshotId: SnapshotId,
    request: PageRequest,
    kind: "entity" | "edge"
  ): {
    readonly rows: readonly SqliteRow[];
    readonly nextCursor?: string;
  } {
    this.#assertOpen();
    if (
      !Number.isSafeInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > 500
    ) {
      throw new Error("Pagination limit must be between 1 and 500.");
    }
    const after =
      request.cursor === undefined
        ? -1
        : decodeCursor(request.cursor, snapshotId, kind);
    const table =
      kind === "entity" ? "generation_entities" : "generation_edges";
    const jsonColumn = kind === "entity" ? "entity_json" : "edge_json";
    const rows = this.#database
      .prepare(
        `SELECT ordinal, ${jsonColumn} AS item_json
         FROM ${table}
         WHERE snapshot_id = ? AND ordinal > ?
         ORDER BY ordinal LIMIT ?`
      )
      .all(snapshotId, after, request.limit + 1) as SqliteRow[];
    const hasMore = rows.length > request.limit;
    const selected = rows.slice(0, request.limit);
    const last = selected.at(-1);
    const nextCursor =
      hasMore && last !== undefined
        ? encodeCursor({
            snapshotId,
            kind,
            ordinal: integer(last, "ordinal")
          })
        : undefined;
    return {
      rows: selected,
      ...(nextCursor === undefined ? {} : { nextCursor })
    };
  }

  get(cacheKey: string): unknown | undefined {
    return this.getMany([cacheKey]).get(cacheKey);
  }

  getMany(cacheKeys: readonly string[]): ReadonlyMap<string, unknown> {
    this.#assertOpen();
    const result = new Map<string, unknown>();
    const touched: string[] = [];
    const read = this.#database.prepare(
      "SELECT payload_json, payload_hash FROM extractor_cache WHERE cache_key = ?"
    );
    for (const cacheKey of [...new Set(cacheKeys)]) {
      const row = read.get(cacheKey) as SqliteRow | undefined;
      if (row === undefined) continue;
      const payload = text(row, "payload_json");
      if (sha256(payload) !== text(row, "payload_hash")) continue;
      try {
        result.set(cacheKey, decodeExtractorCachePayload(payload));
        touched.push(cacheKey);
      } catch {
        continue;
      }
    }
    if (!this.#readOnly && touched.length > 0) {
      const now = this.#clock();
      this.#transaction(() => {
        const update = this.#database.prepare(
          "UPDATE extractor_cache SET last_used_at = ? WHERE cache_key = ?"
        );
        for (const cacheKey of touched) update.run(now, cacheKey);
      });
    }
    return result;
  }

  put(cacheKey: string, payload: unknown): void {
    this.putMany([{ cacheKey, payload }]);
  }

  putMany(entries: readonly ExtractorCacheEntry[]): void {
    this.#assertOpen();
    const uniqueEntries = new Map<string, unknown>();
    for (const entry of entries) {
      if (uniqueEntries.has(entry.cacheKey)) {
        throw new Error("Extractor cache batch contains an identity collision.");
      }
      uniqueEntries.set(entry.cacheKey, entry.payload);
    }
    if (uniqueEntries.size === 0) return;
    const now = this.#clock();
    this.#transaction(() => {
      const insert = this.#database.prepare(
        `INSERT INTO extractor_cache(
           cache_key, payload_json, payload_hash, created_at, last_used_at
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO NOTHING`
      );
      const read = this.#database.prepare(
        "SELECT payload_json, payload_hash FROM extractor_cache WHERE cache_key = ?"
      );
      const replace = this.#database.prepare(
        `UPDATE extractor_cache
         SET payload_json = ?, payload_hash = ?, last_used_at = ?
         WHERE cache_key = ?`
      );
      for (const [cacheKey, payload] of uniqueEntries) {
        const prepared = prepareExtractorCachePayload(payload);
        if (prepared === undefined) continue;
        const inserted = insert.run(
          cacheKey,
          prepared.encoded,
          prepared.encodedHash,
          now,
          now
        );
        if (Number(inserted.changes) === 1) continue;
        const row = read.get(cacheKey) as SqliteRow | undefined;
        if (row === undefined) {
          throw new Error("Extractor cache conflict row disappeared.");
        }
        const existingPayload = text(row, "payload_json");
        const existingHash = text(row, "payload_hash");
        if (sha256(existingPayload) !== existingHash) {
          throw new Error("Extractor cache identity collision detected.");
        }
        let existingDecoded: unknown;
        try {
          existingDecoded = decodeExtractorCachePayload(existingPayload);
        } catch {
          throw new Error("Extractor cache identity collision detected.");
        }
        if (encodeJson(existingDecoded) !== prepared.decodedJson) {
          throw new Error("Extractor cache identity collision detected.");
        }
        if (existingHash !== prepared.encodedHash) {
          replace.run(
            prepared.encoded,
            prepared.encodedHash,
            now,
            cacheKey
          );
        }
      }
    });
  }

  recover(): RecoveryReport {
    this.#assertOpen();
    const expiredLocksRemoved = this.#transaction(() => {
      const result = this.#database
        .prepare("DELETE FROM project_locks WHERE expires_at <= ?")
        .run(this.#clock());
      return Number(result.changes);
    });
    const check = this.#database.prepare("PRAGMA quick_check").get() as SqliteRow;
    const foreignKeyViolation = this.#database
      .prepare("PRAGMA foreign_key_check")
      .get() as SqliteRow | undefined;
    const countMismatch = this.#database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM generations g
         WHERE g.entity_count != (
           SELECT COUNT(*) FROM generation_entities e
           WHERE e.snapshot_id = g.snapshot_id
         ) OR g.edge_count != (
           SELECT COUNT(*) FROM generation_edges d
           WHERE d.snapshot_id = g.snapshot_id
         )`
      )
      .get() as SqliteRow;
    return {
      integrity:
        text(check, "quick_check") === "ok" &&
        foreignKeyViolation === undefined &&
        integer(countMismatch, "count") === 0
          ? "ok"
          : "failed",
      expiredLocksRemoved
    };
  }

  close(): void {
    if (!this.#closed) {
      this.#database.close();
      this.#closed = true;
    }
  }
}
