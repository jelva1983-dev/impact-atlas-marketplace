import { describe, expect, it } from "vitest";

import {
  createPostgresReplayPreflightReceipt
} from "../../src/adapters/database/index.js";
import {
  scanPostgresSqlStatements
} from "../../src/adapters/database/postgresql/postgres-sql-statement-scanner.js";
import { replayFixture } from "./postgres-replay-preflight-fixture.js";

describe("PostgreSQL replay preflight", () => {
  it("approves only the narrow deterministic V1 allowlist", () => {
    const fixture = replayFixture(`
      -- deliberately limited replay vocabulary
      CREATE SCHEMA IF NOT EXISTS "atlas";
      CREATE TABLE public."accounts" (
        "id" BIGINT NOT NULL,
        "display_name" TEXT NULL,
        "metadata" JSONB
      );
      CREATE SEQUENCE public."account_ids";
      DROP SEQUENCE IF EXISTS public."account_ids";
      DROP TABLE IF EXISTS public."accounts";
      DROP SCHEMA IF EXISTS "atlas";
    `);

    const receipt = createPostgresReplayPreflightReceipt(fixture);

    expect(receipt).toMatchObject({
      decision: "approved",
      status: "complete",
      executable: true,
      limits: {
        migrationCount: 1,
        statementCount: 6,
        findingCount: 0,
        truncated: false
      }
    });
    expect(receipt.migrations[0]?.statements.every(
      (statement) => statement.disposition === "allowed"
    )).toBe(true);
  });

  it("is deterministic, immutable, and never persists source SQL", () => {
    const canary = "canary-secret-never-in-receipt";
    const fixture = replayFixture(
      `CREATE TABLE "${canary}" (id UUID NOT NULL);`
    );

    const first = createPostgresReplayPreflightReceipt(fixture);
    const second = createPostgresReplayPreflightReceipt(fixture);

    expect(second.receiptId).toBe(first.receiptId);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.migrations[0]?.statements)).toBe(true);
    expect(JSON.stringify(first)).not.toContain(canary);
    expect(JSON.stringify(first)).not.toMatch(/rawSql|message|literal/iu);
  });

  it("fails closed when source bytes change after manifest creation", () => {
    const fixture = replayFixture('CREATE TABLE "atlas" ("id" BIGINT);');
    const receipt = createPostgresReplayPreflightReceipt({
      manifest: fixture.manifest,
      sources: [{
        path: fixture.sources[0]!.path,
        sql: 'CREATE TABLE "atlas" ("id" TEXT);'
      }]
    });

    expect(receipt).toMatchObject({
      decision: "indeterminate",
      status: "failed",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("INPUT_CHANGED");
  });

  it("fails closed on source order and path mismatches", () => {
    const fixture = replayFixture([
      { path: "migrations/001.sql", sql: 'CREATE SCHEMA "atlas";' },
      { path: "migrations/002.sql", sql: 'CREATE TABLE "atlas" ("id" BIGINT);' }
    ]);
    const receipt = createPostgresReplayPreflightReceipt({
      manifest: fixture.manifest,
      sources: [...fixture.sources].reverse()
    });

    expect(receipt.status).toBe("failed");
    expect(receipt.executable).toBe(false);
    expect(receipt.findings.every(
      (finding) => finding.code === "INPUT_CHANGED"
    )).toBe(true);
  });

  it("fails closed when manifest statement identities disagree with bytes", () => {
    const sql = 'CREATE TABLE "atlas" ("id" BIGINT);';
    const fixture = replayFixture(sql, {
      statementFingerprints: [["f".repeat(64)]]
    });
    const receipt = createPostgresReplayPreflightReceipt(fixture);

    expect(receipt).toMatchObject({
      decision: "indeterminate",
      status: "failed",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("MANIFEST_MISMATCH");
  });

  it("does not mistake backslashes in comments for psql commands", () => {
    const fixture = replayFixture(`
      -- \\! this is inert comment text
      /* \\copy also inert */
      CREATE TABLE "atlas" ("id" BIGINT);
    `);

    const receipt = createPostgresReplayPreflightReceipt(fixture);

    expect(receipt.decision).toBe("approved");
    expect(receipt.findings).toEqual([]);
  });

  it("detects psql commands only at normal-state line starts", () => {
    const scan = scanPostgresSqlStatements(
      "SELECT '\\\\! inert';\n\\! echo unsafe\n",
      "migrations/001.sql",
      10
    );

    expect(scan.metaCommands).toHaveLength(1);
    expect(scan.metaCommands[0]).toMatchObject({
      path: "migrations/001.sql",
      startLine: 2,
      startColumn: 1
    });
  });

  it("supports standard strings and explicit E-string escaping", () => {
    const standard = scanPostgresSqlStatements(
      "SELECT 'slash\\'; CREATE TABLE \"safe\" (\"id\" BIGINT);",
      "migrations/001.sql",
      10
    );
    const escaped = scanPostgresSqlStatements(
      "SELECT E'slash\\''; CREATE TABLE \"safe\" (\"id\" BIGINT);",
      "migrations/001.sql",
      10
    );

    expect(standard.issues).toEqual([]);
    expect(standard.statements).toHaveLength(2);
    expect(escaped.issues).toEqual([]);
    expect(escaped.statements).toHaveLength(2);
  });

  it.each(["16.9", "17.", "18.0"])(
    "fails closed for unsupported PostgreSQL engine %s",
    (engineVersion) => {
      const fixture = replayFixture(
        'CREATE TABLE "atlas" ("id" BIGINT);',
        { engineVersion }
      );
      const receipt = createPostgresReplayPreflightReceipt(fixture);

      expect(receipt).toMatchObject({
        decision: "indeterminate",
        status: "failed",
        executable: false
      });
    }
  );

  it("fails closed for non-PostgreSQL adapters and source count drift", () => {
    const otherAdapter = replayFixture(
      'CREATE TABLE "atlas" ("id" BIGINT);',
      {
        adapter: {
          adapterId: "impact-atlas.database.fixture",
          adapterVersion: "0.1.0",
          family: "fixture",
          dialect: "fixture"
        }
      }
    );
    const empty = replayFixture([]);

    const wrongAdapterReceipt =
      createPostgresReplayPreflightReceipt(otherAdapter);
    const extraSourceReceipt = createPostgresReplayPreflightReceipt({
      manifest: empty.manifest,
      sources: [{ path: "migrations/extra.sql", sql: "SELECT 1;" }]
    });
    const expectedSource = replayFixture(
      'CREATE TABLE "atlas" ("id" BIGINT);'
    );
    const missingSourceReceipt = createPostgresReplayPreflightReceipt({
      manifest: expectedSource.manifest,
      sources: []
    });

    expect(wrongAdapterReceipt.status).toBe("failed");
    expect(wrongAdapterReceipt.executable).toBe(false);
    expect(extraSourceReceipt.status).toBe("failed");
    expect(extraSourceReceipt.executable).toBe(false);
    expect(missingSourceReceipt.status).toBe("failed");
    expect(missingSourceReceipt.executable).toBe(false);
  });

  it("rejects oversized changed source text before content hashing", () => {
    const fixture = replayFixture(
      'CREATE TABLE "atlas" ("id" BIGINT);'
    );
    const receipt = createPostgresReplayPreflightReceipt({
      manifest: fixture.manifest,
      sources: [{
        path: fixture.sources[0]!.path,
        sql: "x".repeat(16 * 1024 * 1024 + 1)
      }]
    });

    expect(receipt).toMatchObject({
      decision: "indeterminate",
      status: "failed",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("INPUT_CHANGED");
  });
});
