export type RefreshDiagnosticPhase =
  | "root_project_resolution"
  | "state_resolution"
  | "source_intent_preparation"
  | "source_intent_reduction"
  | "generation_lookup"
  | "workspace_inventory"
  | "extractor_cache_lookup"
  | "typescript_extraction"
  | "extractor_cache_publication"
  | "graph_assembly"
  | "application_linkage"
  | "graph_finalization"
  | "calibration_derivation"
  | "projection_derivation"
  | "pre_publish_identity_validation"
  | "generation_serialization"
  | "sqlite_transaction_begin"
  | "generation_insert"
  | "entity_insert"
  | "edge_insert"
  | "projection_insert"
  | "calibration_insert"
  | "receipt_insert"
  | "eligibility_insert"
  | "current_pointer_update"
  | "sqlite_transaction_commit"
  | "sqlite_rollback"
  | "cleanup"
  | "post_publish_identity_validation"
  | "public_receipt_projection";

export type RefreshTransactionState =
  | "not_started"
  | "active"
  | "committed"
  | "rolled_back"
  | "rollback_failed";

export type RefreshGenerationState =
  | "not_started"
  | "building"
  | "built"
  | "serializing"
  | "persisting"
  | "persisted"
  | "failed";

export type RefreshPublishState =
  | "not_started"
  | "candidate"
  | "transaction_active"
  | "current_pointer_updated"
  | "committed"
  | "rolled_back"
  | "failed";

export type RefreshProvenanceTerminalState =
  | "in_progress"
  | "published"
  | "reused_current_generation"
  | "failed";

export type RefreshCurrentPointerResult =
  | "not_confirmed"
  | "published_snapshot_current"
  | "published_snapshot_superseded";

export interface RefreshFailureOperationContext {
  readonly operation: "atlas_refresh";
  readonly operationKind: "full" | "incremental";
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly overlayId?: string;
  readonly profileId?: string;
  readonly generationId?: string;
  readonly requestCorrelationId?: string;
  readonly requestProcessId?: string;
}

export interface RefreshFailureStateUpdate {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly overlayId?: string;
  readonly profileId?: string;
  readonly generationId?: string;
  readonly requestCorrelationId?: string;
  readonly requestProcessId?: string;
  readonly publishedSnapshotId?: string;
  readonly publisherProcessId?: string;
  readonly currentPointerResult?: RefreshCurrentPointerResult;
  readonly failureStage?: string;
  readonly failureCode?: string;
  readonly terminalState?: RefreshProvenanceTerminalState;
  readonly anotherPublisherWon?: boolean;
  readonly superseded?: boolean;
  readonly transactionState?: RefreshTransactionState;
  readonly generationState?: RefreshGenerationState;
  readonly publishState?: RefreshPublishState;
  readonly currentInputDigest?: string;
  readonly lastSuccessfulInputDigest?: string;
  readonly operationKind?: string;
  readonly objectKind?: string;
  readonly relationKind?: string;
  readonly batchOrdinal?: number;
  readonly processedInputCount?: number;
  readonly processedEntityCount?: number;
  readonly processedEdgeCount?: number;
  readonly cacheRowsWritten?: number;
  readonly payloadSizeCounters?: Readonly<Record<string, number>>;
  readonly configuredHardBounds?: Readonly<Record<string, number>>;
}

export interface RefreshFailureObserver {
  begin(context: RefreshFailureOperationContext): void;
  enter(
    phase: RefreshDiagnosticPhase,
    subphase?: string,
    update?: RefreshFailureStateUpdate
  ): void;
  complete(
    phase: RefreshDiagnosticPhase,
    update?: RefreshFailureStateUpdate
  ): void;
  update(update: RefreshFailureStateUpdate): void;
  markFailedPhase(): void;
  captureFailure(error: unknown): boolean;
}
