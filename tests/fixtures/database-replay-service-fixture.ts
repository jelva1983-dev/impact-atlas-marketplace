import {
  DatabaseReplayService
} from "../../src/core/application/database-replay-service.js";
import type {
  DatabaseReplayAttemptRequest,
  DatabaseReplayCatalogPublicationPolicy,
  DatabaseReplayProvider,
  DatabaseReplayProviderAttempt,
  DatabaseReplayProviderEnvelope
} from "../../src/core/application/ports/database-replay-provider.js";
import {
  createDatabaseReplayManifest,
  createDatabaseReplayPreflightReceipt,
  type DatabaseJsonValue,
  type DatabaseReplayManifestInput,
  type DatabaseReplayPreflightPolicyIdentity,
  type DatabaseReplayPreflightReceipt
} from "../../src/core/database/index.js";

export const DIGEST_A = "a".repeat(64);
export const DIGEST_B = "b".repeat(64);
export const DIGEST_C = "c".repeat(64);
const ENGINE_FINGERPRINT = "postgresql-17-atlas-runner";
const PROVIDER_FINGERPRINT = "fake-provider-build-1";

export function manifestInput(
  wallClockTimeoutMs = 1_000
): DatabaseReplayManifestInput {
  const stageTimeoutMs = Math.min(500, wallClockTimeoutMs);
  return {
    authorization: "explicit_replay",
    workspace: {
      kind: "workspace",
      projectId: "project-1",
      revision: "revision-1",
      worktreeId: "worktree-1",
      overlayId: "overlay-1",
      profiles: ["node:test"]
    },
    targetId: "database-main",
    adapter: {
      adapterId: "impact-atlas.database.postgresql",
      adapterVersion: "0.1.0",
      family: "postgresql",
      dialect: "postgresql",
      flavor: "community"
    },
    operation: {
      operationId: "postgresql.replay",
      operationVersion: "0.1.0"
    },
    provider: {
      providerId: "fake.replay-provider",
      providerVersion: "1.0.0"
    },
    runtime: {
      immutableReference: `atlas/postgres@sha256:${DIGEST_A}`,
      sha256Digest: DIGEST_A
    },
    engine: {
      version: "17.5",
      locale: "C",
      collation: "C",
      encoding: "UTF8",
      timezone: "UTC",
      settings: [{
        name: "statement_timeout",
        valueHash: DIGEST_B
      }],
      extensions: []
    },
    migrations: [{
      ordinal: 1,
      path: "migrations/001.sql",
      contentHash: DIGEST_B,
      sizeBytes: 42,
      statementFingerprints: [DIGEST_A]
    }, {
      ordinal: 2,
      path: "migrations/002.sql",
      contentHash: DIGEST_C,
      sizeBytes: 84,
      statementFingerprints: [DIGEST_B]
    }],
    isolation: {
      network: "none",
      hostEnvironment: "empty_allowlist",
      inputs: "copied_read_only",
      containerSocket: "absent",
      hostDatabaseAccess: "none",
      privileges: "unprivileged",
      filesystem: "ephemeral"
    },
    limits: {
      cpuTimeMs: wallClockTimeoutMs,
      memoryBytes: 128 * 1024 * 1024,
      processCount: 32,
      diskBytes: 256 * 1024 * 1024,
      statementTimeoutMs: stageTimeoutMs,
      startupTimeoutMs: stageTimeoutMs,
      wallClockTimeoutMs
    }
  };
}

export function publication(
  diagnosticMessage = "Replay catalog metadata was normalized."
): DatabaseReplayCatalogPublicationPolicy {
  return {
    adapter: manifestInput().adapter,
    operation: manifestInput().operation,
    preflightPolicy: {
      policyId: "postgresql.replay.preflight",
      policyVersion: "1.0.0"
    },
    capabilities: [{
      capabilityId: "migration.replay",
      status: "supported"
    }],
    coverage: [{
      subject: "migration.replay",
      status: "supported",
      extractorId: "postgresql.replay",
      extractorVersion: "0.1.0"
    }],
    diagnostics: [{
      code: "REPLAY_CATALOG_NORMALIZED",
      severity: "info",
      message: diagnosticMessage,
      adapterId: "impact-atlas.database.postgresql"
    }],
    generatedAt: "2026-07-28T00:00:00.000Z",
    project: (payload) => {
      if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
      ) {
        throw new TypeError("Invalid fake PostgreSQL replay payload.");
      }
      const record = payload as Readonly<Record<string, DatabaseJsonValue>>;
      if (!Array.isArray(record.tables)) {
        throw new TypeError("Invalid fake PostgreSQL replay payload.");
      }
      return record.tables.map((entry) => {
        if (
          typeof entry !== "object" ||
          entry === null ||
          Array.isArray(entry) ||
          !Array.isArray(entry.namespace) ||
          typeof entry.name !== "string" ||
          typeof entry.variantHash !== "string" ||
          !/^[a-f0-9]{64}$/u.test(entry.variantHash)
        ) {
          throw new TypeError("Invalid fake PostgreSQL replay table.");
        }
        return {
          kind: "table",
          identity: {
            namespace: entry.namespace as string[],
            name: entry.name
          },
          attributes: { variantHash: entry.variantHash },
          references: []
        };
      });
    }
  };
}

export function approvedPreflight(
  input: DatabaseReplayManifestInput,
  policy: DatabaseReplayPreflightPolicyIdentity = publication().preflightPolicy
): DatabaseReplayPreflightReceipt {
  const manifest = createDatabaseReplayManifest(input);
  return createDatabaseReplayPreflightReceipt({
    manifestId: manifest.manifestId,
    adapter: manifest.adapter,
    operation: manifest.operation,
    engine: {
      version: manifest.engine.version,
      runtimeDigest: manifest.runtime.sha256Digest
    },
    policy,
    decision: "approved",
    status: "complete",
    migrations: manifest.migrations.map((migration) => ({
      ordinal: migration.ordinal,
      path: migration.path,
      contentHash: migration.contentHash,
      sizeBytes: migration.sizeBytes,
      statements: migration.statementFingerprints.map((
        fingerprint,
        index
      ) => ({
        ordinal: index + 1,
        fingerprint,
        disposition: "allowed"
      }))
    })),
    findings: []
  });
}

export type FakeMode =
  | "success"
  | "cleanup_failure"
  | "identity_mismatch"
  | "preflight_mismatch"
  | "nondeterministic"
  | "same_sandbox"
  | "same_resource_set"
  | "settings_mismatch"
  | "raw_secret"
  | "late_not_quiesced"
  | "sync_throw";

export class FakeProvider implements DatabaseReplayProvider {
  readonly providerId = "fake.replay-provider";
  readonly providerVersion = "1.0.0";
  readonly attempts: number[] = [];
  readonly cleanups: string[] = [];
  runs = 0;

  constructor(readonly mode: FakeMode = "success") {}

  createAttempt(
    request: DatabaseReplayAttemptRequest
  ): DatabaseReplayProviderAttempt {
    this.attempts.push(request.ordinal);
    const attemptId = `attempt-${request.ordinal}`;
    const sandboxFingerprint = this.mode === "same_sandbox"
      ? "sandbox-shared"
      : `sandbox-${request.ordinal}`;
    const resourceSetFingerprint = this.mode === "same_resource_set"
      ? "resources-shared"
      : `resources-${request.ordinal}`;
    return {
      attemptId,
      run: (): Promise<DatabaseReplayProviderEnvelope> => {
        this.runs += 1;
        if (this.mode === "sync_throw") {
          throw new Error(
            "ATLAS_SECRET_CANARY provider stderr super-private-password"
          );
        }
        if (this.mode === "late_not_quiesced") {
          return new Promise(() => undefined);
        }
        const engine = this.mode === "settings_mismatch"
          ? { ...request.manifest.engine, timezone: "Europe/Sofia" }
          : request.manifest.engine;
        const variantHash = this.mode === "nondeterministic" &&
          request.ordinal === 2 ? DIGEST_B : DIGEST_A;
        const envelope = {
          formatVersion: 1 as const,
          attemptId,
          attestation: {
            manifestId: request.manifest.manifestId,
            preflightId: this.mode === "preflight_mismatch"
              ? "dbreplaypreflight:000000000000000000000000"
              : request.preflight.receiptId,
            providerId: request.manifest.provider.providerId,
            providerVersion: request.manifest.provider.providerVersion,
            immutableReference: request.manifest.runtime.immutableReference,
            sha256Digest: this.mode === "identity_mismatch"
              ? DIGEST_B
              : request.manifest.runtime.sha256Digest,
            engine,
            engineFingerprint: ENGINE_FINGERPRINT,
            providerFingerprint: PROVIDER_FINGERPRINT,
            sandboxFingerprint,
            resourceSetFingerprint,
            isolation: "verified" as const,
            initialState: "clean" as const
          },
          snapshot: {
            formatVersion: 1 as const,
            payload: {
              tables: [{
                namespace: ["public"],
                name: "accounts",
                variantHash
              }]
            }
          },
          diagnostics: []
        };
        if (this.mode === "raw_secret") {
          return Promise.resolve({
            ...envelope,
            snapshot: {
              ...envelope.snapshot,
              payload: {
                raw_sql: "SELECT secret FROM credentials",
                queryText: "DELETE FROM users",
                log: "-----BEGIN PRIVATE KEY-----",
                connectionString: "postgres://user:password@localhost/db",
                jwt:
                  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhdGxhcyJ9.signature_padding_12345",
                canary:
                  "ATLAS_SECRET_CANARY password=super-private-password"
              }
            }
          });
        }
        return Promise.resolve(envelope);
      },
      cleanup: () => {
        this.cleanups.push(attemptId);
        return Promise.resolve({
          formatVersion: 1 as const,
          manifestId: request.manifest.manifestId,
          attemptId,
          sandboxFingerprint,
          resourceSetFingerprint,
          status: this.mode === "cleanup_failure"
            ? "failed" as const
            : "verified" as const,
          quiescence: this.mode === "late_not_quiesced"
            ? "not_verified" as const
            : "verified" as const,
          remainingResources: this.mode === "cleanup_failure" ? 1 : 0
        });
      }
    };
  }
}

export function freshness(values: readonly boolean[] = [true, true, true]) {
  let calls = 0;
  return {
    get calls(): number {
      return calls;
    },
    check: async (): Promise<boolean> => {
      const value = values[calls] ?? false;
      calls += 1;
      return value;
    }
  };
}

export async function replay(
  provider: DatabaseReplayProvider,
  fresh = freshness(),
  input = manifestInput(),
  policy = publication()
) {
  return new DatabaseReplayService(provider, fresh.check).replay(
    input,
    approvedPreflight(input, policy.preflightPolicy),
    policy
  );
}
