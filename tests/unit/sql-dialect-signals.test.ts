import { describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  SqlDialectSignalError,
  extractSqlDialectSignals,
  type SqlDialectSignalInput
} from "../../src/adapters/database/index.js";
import type { Evidence } from "../../src/core/domain/evidence.js";

function evidence(detail = "Caller-provided static SQL evidence."): Evidence {
  return {
    kind: "extracted",
    confidence: "confirmed",
    extractorId: "sql-dialect-signals-test",
    extractorVersion: "0.1.0",
    revision: "0123456789abcdef",
    profile: "node:test",
    provenance: "static_source",
    validFrom: "2026-07-28T00:00:00.000Z",
    stale: false,
    location: {
      path: "migrations/001.sql",
      startLine: 1,
      startColumn: 1
    },
    detail
  };
}

function input(
  content: string,
  overrides: Partial<SqlDialectSignalInput> = {}
): SqlDialectSignalInput {
  return {
    content,
    streamId: "migration-stream",
    kind: "migration",
    contentHash: "sha256-content",
    evidence: [evidence()],
    path: "migrations/001.sql",
    mediaType: "application/sql",
    ...overrides
  };
}

describe("extractSqlDialectSignals", () => {
  it("keeps generic SQL ambiguous in the built-in registry", async () => {
    const stream = extractSqlDialectSignals(
      input("CREATE TABLE accounts (id integer);")
    );
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream
    ]);

    expect(stream.signals).toEqual(["sql.generic"]);
    expect(result.streams[0]?.status).toBe("ambiguous");
    expect(result.streams[0]?.candidates.map((candidate) =>
      candidate.adapter.adapterId
    )).toEqual([
      "impact-atlas.database.postgresql",
      "impact-atlas.database.sqlite"
    ]);
  });

  it.each([
    [
      "PostgreSQL",
      "CREATE EXTENSION pgcrypto;",
      "postgresql.create_extension",
      "impact-atlas.database.postgresql"
    ],
    [
      "SQLite",
      "PRAGMA foreign_keys = ON;",
      "sqlite.pragma",
      "impact-atlas.database.sqlite"
    ],
    [
      "Supabase",
      "CREATE POLICY own_rows ON accounts USING (auth.uid() = user_id);",
      "supabase.auth_uid",
      "impact-atlas.database.supabase"
    ]
  ])("selects %s from actual exclusive syntax", async (
    _name,
    content,
    signal,
    adapterId
  ) => {
    const stream = extractSqlDialectSignals(input(content));
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream
    ]);
    const resolution = result.streams[0];

    expect(stream.signals).toContain(signal);
    expect(resolution?.status).toBe("selected");
    expect(
      resolution?.status === "selected"
        ? resolution.adapter.adapterId
        : undefined
    ).toBe(adapterId);
  });

  it("emits only allowlisted PostgreSQL and SQLite syntax signals", () => {
    const postgres = extractSqlDialectSignals(input([
      "CREATE TABLE ids (a serial, b bigserial, c smallserial);",
      "CREATE FUNCTION f() RETURNS void SECURITY DEFINER",
      "LANGUAGE plpgsql AS 'omitted';",
      "SELECT value::text;"
    ].join("\n")));
    const sqlite = extractSqlDialectSignals(input([
      "CREATE VIRTUAL TABLE docs USING fts5(body);",
      "CREATE TABLE records (id INTEGER PRIMARY KEY AUTOINCREMENT) STRICT;",
      "CREATE TABLE compact (id INTEGER PRIMARY KEY) WITHOUT ROWID;"
    ].join("\n")));

    expect(postgres.signals).toEqual([
      "postgresql.cast",
      "postgresql.plpgsql",
      "postgresql.security_definer",
      "postgresql.serial",
      "sql.generic"
    ]);
    expect(sqlite.signals).toEqual([
      "sql.generic",
      "sqlite.autoincrement",
      "sqlite.strict_table",
      "sqlite.virtual_table",
      "sqlite.without_rowid"
    ]);
  });

  it("recognizes Supabase schemas only from actual SQL constructs", () => {
    const stream = extractSqlDialectSignals(input([
      "CREATE SCHEMA auth;",
      "SELECT auth.uid();",
      "SELECT * FROM storage.objects;",
      "GRANT USAGE ON SCHEMA realtime TO app;",
      "SELECT * FROM vault.secrets;"
    ].join("\n"), {
      path: "ordinary/migration.sql"
    }));
    const pathOnly = extractSqlDialectSignals(input(
      "CREATE TABLE accounts(id integer);",
      { path: "supabase/migrations/001.sql" }
    ));

    expect(stream.signals).toEqual([
      "sql.generic",
      "supabase.auth_schema",
      "supabase.auth_uid",
      "supabase.realtime_schema",
      "supabase.storage_schema",
      "supabase.vault_schema"
    ]);
    expect(pathOnly.signals).toEqual(["sql.generic"]);
  });

  it("lets Supabase flavor evidence refine its PostgreSQL base dialect", async () => {
    const stream = extractSqlDialectSignals(input([
      "CREATE FUNCTION owns_row() RETURNS boolean SECURITY DEFINER",
      "LANGUAGE plpgsql AS $$ SELECT true $$;",
      "CREATE POLICY own_rows ON accounts USING (auth.uid() = user_id);"
    ].join("\n")));
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream
    ]);
    const resolution = result.streams[0];

    expect(stream.signals).toEqual(expect.arrayContaining([
      "postgresql.dollar_quote",
      "postgresql.plpgsql",
      "postgresql.security_definer",
      "supabase.auth_uid"
    ]));
    expect(resolution?.status).toBe("selected");
    expect(
      resolution?.status === "selected"
        ? resolution.adapter.adapterId
        : undefined
    ).toBe("impact-atlas.database.supabase");
  });

  it("ignores keywords inside comments, literals and quoted identifiers", () => {
    const stream = extractSqlDialectSignals(input([
      "\uFEFF/* CREATE EXTENSION fake; /* PRAGMA nested; */ */",
      "SELECT 'auth.uid() LANGUAGE plpgsql WITHOUT ROWID';",
      "-- SECURITY DEFINER CREATE VIRTUAL TABLE",
      "SELECT \"serial\", `autoincrement`, [storage.objects];"
    ].join("\n")));
    const dollarBody = extractSqlDialectSignals(input(
      "DO $body$ PRAGMA x; auth.uid(); LANGUAGE plpgsql; $body$;"
    ));

    expect(stream.signals).toEqual(["sql.generic"]);
    expect(dollarBody.signals).toEqual(["postgresql.dollar_quote"]);
  });

  it("preserves caller evidence without inventing scope metadata", async () => {
    const supplied = evidence("Caller evidence must remain unchanged.");
    const stream = extractSqlDialectSignals(input(
      "PRAGMA foreign_keys = ON;",
      { evidence: [supplied] }
    ));
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream
    ]);

    expect(stream.evidence).toEqual([supplied]);
    expect(stream.evidence[0]).toBe(supplied);
    expect(result.streams[0]?.candidates[0]?.evidence).toEqual([supplied]);
  });

  it("fails closed on byte, token, diagnostic and malformed-input bounds", () => {
    const canary = "ATLAS_SECRET_CANARY_do-not-expose";
    const oversized = () => extractSqlDialectSignals(input(
      canary.repeat(20),
      { maxBytes: 64 }
    ));
    const tooManyTokens = () => extractSqlDialectSignals(input(
      `SELECT ${"unknown ".repeat(20)};`,
      { maxTokens: 5 }
    ));
    const invalidDiagnostics = () => extractSqlDialectSignals(input(
      "SELECT 1;",
      { maxDiagnostics: Number.POSITIVE_INFINITY }
    ));
    const malformed = () => extractSqlDialectSignals(input(
      `SELECT '${canary};`
    ));

    for (const operation of [
      oversized,
      tooManyTokens,
      invalidDiagnostics,
      malformed
    ]) {
      try {
        operation();
        throw new Error("Expected SQL signal extraction to fail.");
      } catch (error) {
        expect(error).toBeInstanceOf(SqlDialectSignalError);
        expect(String(error)).not.toContain(canary);
      }
    }
    expect(() => oversized()).toThrow(/byte limit/u);
    expect(() => tooManyTokens()).toThrow(/token/u);
    expect(() => invalidDiagnostics()).toThrow(/positive safe integer/u);
    expect(() => malformed()).toThrow(/unterminated lexical construct/u);
  });

  it("does not retain secret-bearing SQL in output", () => {
    const canary = "ATLAS_SECRET_CANARY_private-value";
    const stream = extractSqlDialectSignals(input(
      `INSERT INTO credentials(secret) VALUES ('${canary}');`
    ));

    expect(JSON.stringify(stream)).not.toContain(canary);
    expect(JSON.stringify(stream)).not.toContain("credentials");
    expect(stream.signals).toEqual(["sql.generic"]);
  });
});
