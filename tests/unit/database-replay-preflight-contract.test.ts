import { describe, expect, it } from "vitest";

import {
  createDatabaseReplayPreflightReceipt,
  type DatabaseReplayPreflightReceiptInput
} from "../../src/core/database/index.js";

const contentHash = "a".repeat(64);
const statementHash = "b".repeat(64);
const runtimeDigest = "c".repeat(64);

function input(): DatabaseReplayPreflightReceiptInput {
  return {
    manifestId: `dbreplaymanifest:${"d".repeat(24)}`,
    adapter: {
      adapterId: "impact-atlas.database.postgresql",
      adapterVersion: "1.0.0",
      family: "postgresql",
      dialect: "postgresql",
      flavor: "community"
    },
    operation: {
      operationId: "impact-atlas.database.postgresql.replay-preflight",
      operationVersion: "1.0.0"
    },
    engine: {
      version: "17.5",
      runtimeDigest
    },
    policy: {
      policyId: "impact-atlas.postgresql.default-deny",
      policyVersion: "1.0.0"
    },
    decision: "approved",
    status: "complete",
    migrations: [{
      ordinal: 1,
      path: "migrations/001.sql",
      contentHash,
      sizeBytes: 128,
      statements: [{
        ordinal: 1,
        fingerprint: statementHash,
        disposition: "allowed"
      }]
    }],
    findings: []
  };
}

describe("database replay preflight contract", () => {
  it("creates a canonical immutable executable receipt", () => {
    const first = createDatabaseReplayPreflightReceipt(input());
    const second = createDatabaseReplayPreflightReceipt(input());

    expect(second.receiptId).toBe(first.receiptId);
    expect(first).toMatchObject({
      formatVersion: 1,
      decision: "approved",
      status: "complete",
      executable: true,
      limits: {
        migrationCount: 1,
        statementCount: 1,
        findingCount: 0,
        totalMigrationBytes: 128,
        truncated: false
      }
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.migrations[0]?.statements)).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(
      /rawSql|message|timestamp|credential|password|secret/iu
    );
  });

  it("binds receipt identity to manifest, policy, runtime and ordered facts", () => {
    const baseline = createDatabaseReplayPreflightReceipt(input());
    const changedPolicy = input();
    const changedRuntime = input();
    const changedStatement = input();

    const policyReceipt = createDatabaseReplayPreflightReceipt({
      ...changedPolicy,
      policy: { ...changedPolicy.policy, policyVersion: "1.0.1" }
    });
    const runtimeReceipt = createDatabaseReplayPreflightReceipt({
      ...changedRuntime,
      engine: { ...changedRuntime.engine, runtimeDigest: "e".repeat(64) }
    });
    const statementReceipt = createDatabaseReplayPreflightReceipt({
      ...changedStatement,
      migrations: [{
        ...changedStatement.migrations[0]!,
        statements: [{
          ...changedStatement.migrations[0]!.statements[0]!,
          fingerprint: "f".repeat(64)
        }]
      }]
    });

    expect(policyReceipt.receiptId).not.toBe(baseline.receiptId);
    expect(runtimeReceipt.receiptId).not.toBe(baseline.receiptId);
    expect(statementReceipt.receiptId).not.toBe(baseline.receiptId);
  });

  it("never derives executable from rejected, unknown or incomplete facts", () => {
    const denied = input();
    const deniedReceipt = createDatabaseReplayPreflightReceipt({
      ...denied,
      decision: "rejected",
      migrations: [{
        ...denied.migrations[0]!,
        statements: [{
          ...denied.migrations[0]!.statements[0]!,
          disposition: "denied"
        }]
      }],
      findings: [{
        code: "EXTERNAL_IO",
        disposition: "denied",
        migrationOrdinal: 1,
        statementOrdinal: 1,
        statementFingerprint: statementHash,
        location: {
          path: "migrations/001.sql",
          startLine: 1,
          startColumn: 1
        }
      }]
    });
    const unknown = input();
    const unknownReceipt = createDatabaseReplayPreflightReceipt({
      ...unknown,
      decision: "indeterminate",
      status: "truncated",
      migrations: [{
        ...unknown.migrations[0]!,
        statements: [{
          ...unknown.migrations[0]!.statements[0]!,
          disposition: "unknown"
        }]
      }],
      findings: [{
        code: "LIMIT_EXCEEDED",
        disposition: "unknown",
        migrationOrdinal: 1
      }]
    });

    expect(deniedReceipt.executable).toBe(false);
    expect(unknownReceipt.executable).toBe(false);
    expect(unknownReceipt.limits.truncated).toBe(true);
  });

  it("rejects inconsistent decisions, findings and statement identities", () => {
    const denied = input();
    expect(() => createDatabaseReplayPreflightReceipt({
      ...denied,
      decision: "approved",
      migrations: [{
        ...denied.migrations[0]!,
        statements: [{
          ...denied.migrations[0]!.statements[0]!,
          disposition: "denied"
        }]
      }]
    })).toThrow(/inconsistent/);

    expect(() => createDatabaseReplayPreflightReceipt({
      ...denied,
      decision: "rejected",
      migrations: [{
        ...denied.migrations[0]!,
        statements: [{
          ...denied.migrations[0]!.statements[0]!,
          disposition: "denied"
        }]
      }],
      findings: [{
        code: "EXTERNAL_IO",
        disposition: "denied",
        migrationOrdinal: 1,
        statementOrdinal: 1,
        statementFingerprint: "0".repeat(64)
      }]
    })).toThrow(/inconsistent/);
  });

  it("rejects absolute paths, hidden fields and unbounded values", () => {
    const baseline = input();
    expect(() => createDatabaseReplayPreflightReceipt({
      ...baseline,
      migrations: [{
        ...baseline.migrations[0]!,
        path: "C:/outside.sql"
      }]
    })).toThrow(/workspace-relative/);

    expect(() => createDatabaseReplayPreflightReceipt({
      ...baseline,
      rawSql: "SELECT secret FROM credentials"
    } as DatabaseReplayPreflightReceiptInput)).toThrow(/unsupported field/);

    expect(() => createDatabaseReplayPreflightReceipt({
      ...baseline,
      migrations: [{
        ...baseline.migrations[0]!,
        sizeBytes: 16 * 1024 * 1024 + 1
      }]
    })).toThrow(/bound/);
  });
});
