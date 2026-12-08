import {
  canonicalDatabaseJson,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import type { DatabaseReplayManifest } from "./database-replay.js";
import {
  createDatabaseReplayPreflightReceipt,
  type DatabaseReplayPreflightReceipt
} from "./database-replay-preflight.js";

export interface DatabaseReplayPreflightPolicyIdentity {
  readonly policyId: string;
  readonly policyVersion: string;
}

function object(
  value: unknown,
  fields: readonly string[],
  label: string
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.includes(key))) {
    throw new TypeError(`${label} contains an unsupported field.`);
  }
  return record;
}

function sameCanonical(left: unknown, right: unknown): boolean {
  return canonicalDatabaseJson(left as DatabaseJsonValue) ===
    canonicalDatabaseJson(right as DatabaseJsonValue);
}

function reconstruct(
  receipt: DatabaseReplayPreflightReceipt
): DatabaseReplayPreflightReceipt {
  object(receipt, [
    "formatVersion", "receiptId", "manifestId", "adapter", "operation",
    "engine", "policy", "decision", "status", "migrations", "findings",
    "executable", "limits"
  ], "Database replay preflight receipt");
  if (receipt.formatVersion !== 1) {
    throw new TypeError("Preflight receipt format is unsupported.");
  }
  const canonical = createDatabaseReplayPreflightReceipt({
    manifestId: receipt.manifestId,
    adapter: receipt.adapter,
    operation: receipt.operation,
    engine: receipt.engine,
    policy: receipt.policy,
    decision: receipt.decision,
    status: receipt.status,
    migrations: receipt.migrations,
    findings: receipt.findings
  });
  if (!sameCanonical(canonical, receipt)) {
    throw new TypeError("Preflight receipt canonical identity is invalid.");
  }
  return canonical;
}

function verifyMigrations(
  receipt: DatabaseReplayPreflightReceipt,
  manifest: DatabaseReplayManifest
): void {
  if (receipt.migrations.length !== manifest.migrations.length) {
    throw new TypeError("Preflight migration count does not match manifest.");
  }
  for (let index = 0; index < manifest.migrations.length; index += 1) {
    const expected = manifest.migrations[index];
    const actual = receipt.migrations[index];
    if (
      expected === undefined ||
      actual === undefined ||
      actual.ordinal !== expected.ordinal ||
      actual.path !== expected.path ||
      actual.contentHash !== expected.contentHash ||
      actual.sizeBytes !== expected.sizeBytes ||
      actual.statements.length !== expected.statementFingerprints.length
    ) {
      throw new TypeError("Preflight migration facts do not match manifest.");
    }
    for (
      let statementIndex = 0;
      statementIndex < expected.statementFingerprints.length;
      statementIndex += 1
    ) {
      const fingerprint = expected.statementFingerprints[statementIndex];
      const statement = actual.statements[statementIndex];
      if (
        fingerprint === undefined ||
        statement === undefined ||
        statement.ordinal !== statementIndex + 1 ||
        statement.fingerprint !== fingerprint ||
        statement.disposition !== "allowed"
      ) {
        throw new TypeError(
          "Preflight statement facts do not match manifest."
        );
      }
    }
  }
}

/**
 * Reconstructs the receipt from its facts and binds it to the exact replay
 * manifest and trusted preflight policy. No raw SQL is accepted or returned.
 */
export function bindDatabaseReplayPreflightReceipt(
  receipt: DatabaseReplayPreflightReceipt,
  manifest: DatabaseReplayManifest,
  expectedPolicy: DatabaseReplayPreflightPolicyIdentity
): DatabaseReplayPreflightReceipt {
  object(expectedPolicy, [
    "policyId", "policyVersion"
  ], "Expected replay preflight policy");
  const canonical = reconstruct(receipt);
  if (
    canonical.manifestId !== manifest.manifestId ||
    canonical.decision !== "approved" ||
    canonical.status !== "complete" ||
    canonical.executable !== true ||
    canonical.findings.length !== 0 ||
    !sameCanonical(canonical.adapter, manifest.adapter) ||
    canonical.operation.operationId !== manifest.operation.operationId ||
    canonical.operation.operationVersion !==
      manifest.operation.operationVersion ||
    canonical.engine.version !== manifest.engine.version ||
    canonical.engine.runtimeDigest !== manifest.runtime.sha256Digest ||
    canonical.policy.policyId !== expectedPolicy.policyId ||
    canonical.policy.policyVersion !== expectedPolicy.policyVersion
  ) {
    throw new TypeError("Replay preflight receipt is not executable or bound.");
  }
  verifyMigrations(canonical, manifest);
  return canonical;
}
