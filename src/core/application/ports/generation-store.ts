import type {
  DependencyEdge,
  GraphEntity,
  SnapshotId
} from "../../domain/index.js";
import type {
  AtlasIndex,
  IndexPerformancePhase
} from "../atlas-engine.js";
import type { PublicReportSourceV1 } from "../public-report-source.js";
import type { ExtractorCachePort } from "./extractor-cache.js";
import type {
  CalibrationIdentity,
  WorkspaceCalibration
} from "../../calibration/index.js";
import type { RefreshFailureObserver } from
  "../refresh-failure-observer.js";

export interface GenerationLookup {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly canonicalRoot: string;
  readonly profiles: readonly string[];
  readonly analysisContextId?: string;
}

export type GenerationStatus = Pick<AtlasIndex, "scope" | "completeness" | "workspace" | "statistics" |
  "calibrationSummary" | "relationSites" | "relationDiagnostics" | "relationDiagnosticAvailability"> & {
  readonly snapshotId: SnapshotId;
  readonly catalogGraphCurrent: boolean;
};

export interface PageRequest {
  readonly limit: number;
  readonly cursor?: string;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

export interface RecoveryReport {
  readonly integrity: "ok" | "failed";
  readonly expiredLocksRemoved: number;
}

export interface GenerationCandidate extends AtlasIndex {
  readonly reportProjection?: PublicReportSourceV1;
}

export type PublicationStep =
  | "before_transaction"
  | "after_generation"
  | "after_entities"
  | "after_edges"
  | "before_projection_insert"
  | "after_projection_insert"
  | "before_calibration_upsert"
  | "after_calibration_upsert"
  | "after_calibration_receipt"
  | "before_current_pointer"
  | "during_current_pointer_update"
  | "before_commit";

export interface GenerationStore extends ExtractorCachePort {
  getSchemaVersion(): number;
  acquireProjectLock(
    projectId: string,
    ownerToken: string,
    ttlMs: number
  ): boolean;
  releaseProjectLock(projectId: string, ownerToken: string): void;
  publishGeneration(
    candidate: GenerationCandidate,
    ownerToken: string,
    observer?: RefreshFailureObserver,
    afterCommit?: (snapshotId: SnapshotId) => void,
    lockMode?: "lease" | "transaction"
  ): SnapshotId;
  publicationPerformance(): readonly IndexPerformancePhase[];
  readGeneration(snapshotId: SnapshotId): AtlasIndex | undefined;
  readGenerationStatus(snapshotId: SnapshotId): GenerationStatus | undefined;
  countGenerationEvidence(snapshotId: SnapshotId): number;
  readCurrentGeneration(lookup: GenerationLookup): AtlasIndex | undefined;
  readLatestCurrentSnapshotId(
    lookup: GenerationLookup
  ): SnapshotId | undefined;
  readLatestCurrentGeneration(lookup: GenerationLookup): AtlasIndex | undefined;
  readCalibration(identity: CalibrationIdentity): WorkspaceCalibration | undefined;
  listEntities(
    snapshotId: SnapshotId,
    request: PageRequest
  ): Page<GraphEntity>;
  listEdges(
    snapshotId: SnapshotId,
    request: PageRequest
  ): Page<DependencyEdge>;
  recover(): RecoveryReport;
  close(): void;
}
