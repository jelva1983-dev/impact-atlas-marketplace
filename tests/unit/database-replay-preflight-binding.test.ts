import { describe, expect, it } from "vitest";

import {
  DatabaseReplayService
} from "../../src/core/application/database-replay-service.js";
import {
  bindDatabaseReplayPreflightReceipt,
  createDatabaseReplayManifest,
  createDatabaseReplayPreflightReceipt,
  type DatabaseReplayPreflightMigration,
  type DatabaseReplayPreflightReceipt,
  type DatabaseReplayPreflightReceiptInput
} from "../../src/core/database/index.js";
import {
  approvedPreflight,
  DIGEST_A,
  DIGEST_B,
  FakeProvider,
  freshness,
  manifestInput,
  publication
} from "../fixtures/database-replay-service-fixture.js";

function inputOf(
  receipt: DatabaseReplayPreflightReceipt
): DatabaseReplayPreflightReceiptInput {
  return {
    manifestId: receipt.manifestId,
    adapter: receipt.adapter,
    operation: receipt.operation,
    engine: receipt.engine,
    policy: receipt.policy,
    decision: receipt.decision,
    status: receipt.status,
    migrations: receipt.migrations,
    findings: receipt.findings
  };
}

function approvedWith(
  change: Partial<DatabaseReplayPreflightReceiptInput>
): DatabaseReplayPreflightReceipt {
  const input = manifestInput();
  const receipt = approvedPreflight(input);
  return createDatabaseReplayPreflightReceipt({
    ...inputOf(receipt),
    ...change
  });
}

function reorderedMigrations(
  receipt: DatabaseReplayPreflightReceipt
): readonly DatabaseReplayPreflightMigration[] {
  return [...receipt.migrations].reverse().map((migration, index) => ({
    ...migration,
    ordinal: index + 1
  }));
}

function rejectedReceipt(): DatabaseReplayPreflightReceipt {
  const approved = approvedPreflight(manifestInput());
  const migrations = approved.migrations.map((migration, migrationIndex) => ({
    ...migration,
    statements: migration.statements.map((statement, statementIndex) => ({
      ...statement,
      disposition: migrationIndex === 0 && statementIndex === 0
        ? "denied" as const
        : "allowed" as const
    }))
  }));
  const first = migrations[0]?.statements[0];
  if (first === undefined) {
    throw new TypeError("Expected a preflight statement fixture.");
  }
  return createDatabaseReplayPreflightReceipt({
    ...inputOf(approved),
    decision: "rejected",
    migrations,
    findings: [{
      code: "EXTERNAL_IO",
      disposition: "denied",
      migrationOrdinal: 1,
      statementOrdinal: 1,
      statementFingerprint: first.fingerprint
    }]
  });
}

describe("database replay preflight binding", () => {
  it("reconstructs and binds an approved canonical receipt", () => {
    const input = manifestInput();
    const manifest = createDatabaseReplayManifest(input);
    const receipt = approvedPreflight(input);
    const bound = bindDatabaseReplayPreflightReceipt(
      receipt,
      manifest,
      publication().preflightPolicy
    );

    expect(bound.receiptId).toBe(receipt.receiptId);
    expect(bound.executable).toBe(true);
  });

  it("rejects a forged receipt identity", () => {
    const input = manifestInput();
    const receipt = approvedPreflight(input);
    const forged = {
      ...receipt,
      receiptId: "dbreplaypreflight:000000000000000000000000"
    } as DatabaseReplayPreflightReceipt;

    expect(() => bindDatabaseReplayPreflightReceipt(
      forged,
      createDatabaseReplayManifest(input),
      publication().preflightPolicy
    )).toThrow(/canonical identity/u);
  });

  it.each([
    ["adapter", () => approvedWith({
      adapter: { ...manifestInput().adapter, adapterId: "other.adapter" }
    })],
    ["operation", () => approvedWith({
      operation: { ...manifestInput().operation, operationVersion: "2.0.0" }
    })],
    ["engine", () => approvedWith({
      engine: { version: "16.0", runtimeDigest: DIGEST_A }
    })],
    ["runtime", () => approvedWith({
      engine: { version: "17.5", runtimeDigest: DIGEST_B }
    })],
    ["policy", () => approvedWith({
      policy: { policyId: "other.policy", policyVersion: "1.0.0" }
    })]
  ] as const)("rejects mismatched %s identity", (_label, receipt) => {
    const input = manifestInput();
    expect(() => bindDatabaseReplayPreflightReceipt(
      receipt(),
      createDatabaseReplayManifest(input),
      publication().preflightPolicy
    )).toThrow(/not executable or bound/u);
  });

  it.each([
    ["reordered", (receipt: DatabaseReplayPreflightReceipt) =>
      reorderedMigrations(receipt)],
    ["path", (receipt: DatabaseReplayPreflightReceipt) =>
      receipt.migrations.map((migration, index) => index === 0
        ? { ...migration, path: "migrations/changed.sql" }
        : migration)],
    ["hash", (receipt: DatabaseReplayPreflightReceipt) =>
      receipt.migrations.map((migration, index) => index === 0
        ? { ...migration, contentHash: DIGEST_A }
        : migration)],
    ["size", (receipt: DatabaseReplayPreflightReceipt) =>
      receipt.migrations.map((migration, index) => index === 0
        ? { ...migration, sizeBytes: migration.sizeBytes + 1 }
        : migration)],
    ["statement", (receipt: DatabaseReplayPreflightReceipt) =>
      receipt.migrations.map((migration, index) => index === 0
        ? {
          ...migration,
          statements: migration.statements.map((statement) => ({
            ...statement,
            fingerprint: DIGEST_B
          }))
        }
        : migration)]
  ] as const)("rejects %s migration facts", (_label, mutate) => {
    const input = manifestInput();
    const approved = approvedPreflight(input);
    const receipt = createDatabaseReplayPreflightReceipt({
      ...inputOf(approved),
      migrations: mutate(approved)
    });
    expect(() => bindDatabaseReplayPreflightReceipt(
      receipt,
      createDatabaseReplayManifest(input),
      publication().preflightPolicy
    )).toThrow(/facts do not match/u);
  });

  it("rejects non-executable decisions", () => {
    const input = manifestInput();
    expect(() => bindDatabaseReplayPreflightReceipt(
      rejectedReceipt(),
      createDatabaseReplayManifest(input),
      publication().preflightPolicy
    )).toThrow(/not executable or bound/u);
  });

  it("blocks provider creation and execution for every invalid receipt", async () => {
    const input = manifestInput();
    const approved = approvedPreflight(input);
    const invalid: readonly DatabaseReplayPreflightReceipt[] = [
      rejectedReceipt(),
      {
        ...approved,
        receiptId: "dbreplaypreflight:000000000000000000000000"
      } as DatabaseReplayPreflightReceipt,
      createDatabaseReplayPreflightReceipt({
        ...inputOf(approved),
        migrations: reorderedMigrations(approved)
      }),
      approvedWith({
        policy: { policyId: "other.policy", policyVersion: "1.0.0" }
      })
    ];
    for (const receipt of invalid) {
      const provider = new FakeProvider();
      const output = await new DatabaseReplayService(
        provider,
        freshness().check
      ).replay(input, receipt, publication());
      expect(output.result.diagnostics[0]?.code)
        .toBe("REPLAY_PREFLIGHT_REJECTED");
      expect(provider.attempts).toEqual([]);
      expect(provider.runs).toBe(0);
    }
  });
});
