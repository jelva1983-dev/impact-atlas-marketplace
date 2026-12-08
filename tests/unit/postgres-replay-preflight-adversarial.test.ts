import { describe, expect, it } from "vitest";

import {
  createPostgresReplayPreflightReceipt
} from "../../src/adapters/database/index.js";
import type {
  DatabaseReplayPreflightFindingCode
} from "../../src/core/database/index.js";
import { replayFixture } from "./postgres-replay-preflight-fixture.js";

const denied: readonly [string, DatabaseReplayPreflightFindingCode, string][] = [
  ["COPY file input", "EXTERNAL_IO", "COPY accounts FROM '/etc/passwd';"],
  ["COPY stdout", "EXTERNAL_IO", "COPY accounts TO STDOUT;"],
  ["host file function", "HOST_FILE_ACCESS", "SELECT pg_read_binary_file('/x');"],
  ["large-object export", "HOST_FILE_ACCESS", "SELECT lo_export(1, '/x');"],
  ["foreign server", "NETWORK_ACCESS", "CREATE SERVER remote FOREIGN DATA WRAPPER postgres_fdw;"],
  ["foreign table", "NETWORK_ACCESS", "CREATE FOREIGN TABLE remote (id int) SERVER other;"],
  ["subscription", "NETWORK_ACCESS", "CREATE SUBSCRIPTION s CONNECTION 'secret';"],
  ["extension", "EXTENSION_NOT_ALLOWLISTED", "CREATE EXTENSION file_fdw;"],
  ["language", "LANGUAGE_NOT_ALLOWLISTED", "CREATE LANGUAGE plpython3u;"],
  ["procedural body", "DYNAMIC_EXECUTION", "DO $$ BEGIN EXECUTE 'SELECT 1'; END $$;"],
  ["function", "DYNAMIC_EXECUTION", "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;"],
  ["event trigger", "DYNAMIC_EXECUTION", "CREATE EVENT TRIGGER audit ON ddl_command_start EXECUTE FUNCTION f();"],
  ["grant", "ELEVATED_PRIVILEGE", "GRANT ALL ON TABLE accounts TO public;"],
  ["role", "ELEVATED_PRIVILEGE", "CREATE ROLE administrator SUPERUSER;"],
  ["ownership", "ELEVATED_PRIVILEGE", "ALTER TABLE accounts OWNER TO administrator;"],
  ["system setting", "RUNTIME_CONFIGURATION", "ALTER SYSTEM SET shared_preload_libraries = 'x';"],
  ["session setting", "RUNTIME_CONFIGURATION", "SET statement_timeout = 0;"],
  ["tablespace", "HOST_FILE_ACCESS", "CREATE TABLESPACE x LOCATION '/tmp';"],
  ["transaction control", "NONTRANSACTIONAL", "BEGIN;"],
  ["concurrent DDL", "NONTRANSACTIONAL", "CREATE INDEX CONCURRENTLY ix ON accounts(id);"],
  ["vacuum", "NONTRANSACTIONAL", "VACUUM accounts;"],
  ["clock function", "NONDETERMINISTIC", "SELECT now();"],
  ["random expression", "NONDETERMINISTIC", "CREATE TABLE x AS SELECT random();"],
  ["default clock", "NONDETERMINISTIC", "CREATE TABLE x (created_at DATE DEFAULT now());"]
];

describe("PostgreSQL replay preflight adversarial cases", () => {
  it.each(denied)("rejects %s", (_name, code, sql) => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(sql));

    expect(receipt).toMatchObject({
      decision: "rejected",
      status: "complete",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code)).toContain(code);
  });

  it.each([
    "INSERT INTO accounts(id) VALUES (1);",
    "CREATE VIEW public.accounts_view AS SELECT * FROM accounts;",
    "CREATE TABLE x (id BIGINT DEFAULT 1);",
    "DROP TABLE accounts CASCADE;",
    "WITH removed AS (DELETE FROM accounts RETURNING *) SELECT * FROM removed;",
    "EXPLAIN ANALYZE SELECT 1;"
  ])("classifies unsupported SQL as unknown: %s", (sql) => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(sql));

    expect(receipt).toMatchObject({
      decision: "indeterminate",
      status: "complete",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("UNKNOWN_CONSTRUCT");
  });

  it("never mistakes schema authorization syntax for an identifier", () => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(
      "CREATE SCHEMA AUTHORIZATION administrator;"
    ));

    expect(receipt.decision).toBe("rejected");
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("ELEVATED_PRIVILEGE");
  });

  it("rejects psql shell and copy meta-commands outside SQL statements", () => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(`
      CREATE TABLE "safe" ("id" BIGINT);
      \\! echo should-never-run
      \\copy safe TO '/tmp/out'
    `));

    expect(receipt).toMatchObject({
      decision: "rejected",
      status: "complete",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("CLIENT_META_COMMAND");
  });

  it("detects danger keywords split by comments and mixed case", () => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(
      "cOpY/* conceal */ accounts FrOm '/tmp/input';"
    ));

    expect(receipt.decision).toBe("rejected");
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("EXTERNAL_IO");
  });

  it("allows nested comments around an allowlisted statement", () => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(`
      /* outside /* nested */ still outside */
      CREATE TABLE IF NOT EXISTS public."safe" ("id" BIGINT NOT NULL);
    `));

    expect(receipt).toMatchObject({
      decision: "approved",
      status: "complete",
      executable: true
    });
  });

  it("fails closed on unterminated lexical constructs", () => {
    const receipt = createPostgresReplayPreflightReceipt(replayFixture(
      'CREATE TABLE "safe" ("id" BIGINT); /* never closed'
    ));

    expect(receipt).toMatchObject({
      decision: "indeterminate",
      status: "failed",
      executable: false
    });
    expect(receipt.findings.map((finding) => finding.code))
      .toContain("MALFORMED_INPUT");
  });
});
