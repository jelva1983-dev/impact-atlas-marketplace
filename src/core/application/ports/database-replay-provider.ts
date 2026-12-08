import type {
  DatabaseAdapterIdentity,
  DatabaseCapability,
  DatabaseCoverage,
  DatabaseDiagnostic,
  DatabaseJsonValue,
  DatabaseObjectIdentity,
  DatabaseObjectSelector,
  DatabaseReplayDiagnostic,
  DatabaseReplayManifest,
  DatabaseReplayPreflightReceipt
} from "../../database/index.js";

export interface DatabaseReplayAttemptRequest {
  readonly ordinal: 1 | 2;
  readonly manifest: DatabaseReplayManifest;
  readonly preflight: DatabaseReplayPreflightReceipt;
}

export interface DatabaseReplayAttemptReference {
  readonly relation: string;
  readonly target: DatabaseObjectSelector;
}

/**
 * Neutral replay facts. Evidence and final replay context are synthesized by
 * the coordinator only after two clean, matching, cleaned attempts.
 */
export interface DatabaseReplayAttemptObject {
  readonly kind: string;
  readonly identity: DatabaseObjectIdentity;
  readonly attributes: Readonly<Record<string, DatabaseJsonValue>>;
  readonly references: readonly DatabaseReplayAttemptReference[];
}

export interface DatabaseReplayAttemptSnapshot {
  readonly formatVersion: 1;
  readonly payload: DatabaseJsonValue;
}

export interface DatabaseReplayRuntimeAttestation {
  readonly manifestId: string;
  readonly preflightId: string;
  readonly providerId: string;
  readonly providerVersion: string;
  readonly immutableReference: string;
  readonly sha256Digest: string;
  readonly engine: DatabaseReplayManifest["engine"];
  readonly engineFingerprint: string;
  readonly providerFingerprint: string;
  readonly sandboxFingerprint: string;
  readonly resourceSetFingerprint: string;
  readonly isolation: "verified";
  readonly initialState: "clean";
}

/**
 * A successful, sanitized provider response. Implementations must never add
 * subprocess output, SQL text, environment values, or exception messages.
 */
export interface DatabaseReplayProviderEnvelope {
  readonly formatVersion: 1;
  readonly attemptId: string;
  readonly attestation: DatabaseReplayRuntimeAttestation;
  readonly snapshot: DatabaseReplayAttemptSnapshot;
  readonly diagnostics: readonly DatabaseReplayDiagnostic[];
}

export interface DatabaseReplayCleanupEnvelope {
  readonly formatVersion: 1;
  readonly manifestId: string;
  readonly attemptId: string;
  readonly sandboxFingerprint: string;
  readonly resourceSetFingerprint: string;
  readonly status: "verified" | "failed";
  readonly quiescence: "verified" | "not_verified";
  readonly remainingResources: number;
}

/**
 * Adapter-owned publication metadata. The runtime provider cannot promote its
 * own capability, coverage, diagnostic, or timestamp claims.
 */
export interface DatabaseReplayCatalogPublicationPolicy {
  readonly adapter: DatabaseAdapterIdentity;
  readonly operation: {
    readonly operationId: string;
    readonly operationVersion: string;
  };
  readonly preflightPolicy: {
    readonly policyId: string;
    readonly policyVersion: string;
  };
  readonly capabilities: readonly DatabaseCapability[];
  readonly coverage: readonly DatabaseCoverage[];
  readonly diagnostics: readonly DatabaseDiagnostic[];
  readonly generatedAt: string;
  /**
   * Trusted adapter-owned code. This callback is never deserialized from
   * provider, repository, CLI, MCP, or persisted input.
   */
  project(
    payload: DatabaseJsonValue
  ): readonly DatabaseReplayAttemptObject[];
}

export interface DatabaseReplayProviderAttempt {
  readonly attemptId: string;
  run(signal: AbortSignal): Promise<DatabaseReplayProviderEnvelope>;
  cleanup(signal: AbortSignal): Promise<DatabaseReplayCleanupEnvelope>;
}

/**
 * The application port deliberately exposes no command, process, socket,
 * filesystem, credential, or network primitive.
 */
export interface DatabaseReplayProvider {
  readonly providerId: string;
  readonly providerVersion: string;
  /**
   * Must be pure and synchronous: it may only allocate an in-memory cleanup
   * handle. It must not start processes, open sockets, create sandboxes, stage
   * inputs, access credentials, or acquire any external resource. Only `run`
   * may provision after the cleanup handle already exists.
   */
  createAttempt(request: DatabaseReplayAttemptRequest):
  DatabaseReplayProviderAttempt;
}

export type DatabaseReplayWorkspaceFreshnessCheck = (
  manifest: DatabaseReplayManifest,
  signal: AbortSignal
) => Promise<boolean>;
