import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { discoverPostgresMigrations } from "../../src/adapters/database/postgresql/postgres-migration-discovery.js";
import { parsePostgresMigration } from "../../src/adapters/database/postgresql/postgres-migration-parser.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryDirectories: string[] = [];
const context = {
  path: "supabase/migrations/001_schema.sql",
  revision: "revision-1",
  profile: "node:test",
  validFrom: "2026-07-28T00:00:00.000Z"
};

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function input(
  root: string,
  relativePath: string,
  content: string,
  state: "present" | "deleted" = "present"
) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  if (state === "present") {
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, "utf8");
  }
  return {
    path: relativePath,
    absolutePath,
    contentHash: hash(content),
    state
  } as const;
}

function discoveryOptions(root: string) {
  return {
    root,
    revision: context.revision,
    profile: context.profile,
    validFrom: context.validFrom
  };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("parsePostgresMigration", () => {
  it("splits and classifies through BOM, nested comments, quotes and dollar bodies", () => {
    const sql = [
      "\uFEFF-- header; ignored by classification",
      "/* outer ; /* nested ; */ done */",
      "CREATE TABLE \"odd;table\" (value text DEFAULT 'a;''b');",
      "CREATE FUNCTION f() RETURNS void AS $body$",
      "BEGIN",
      "  PERFORM ';';",
      "END;",
      "$body$ LANGUAGE plpgsql;",
      "INSERT INTO \"odd;table\" VALUES (E'c\\\\\\';d');",
      "-- comment-only tail"
    ].join("\n");

    const first = parsePostgresMigration(sql, context);
    const second = parsePostgresMigration(sql, context);

    expect(first.statements).toHaveLength(3);
    expect(first.statements.map((entry) => entry.category)).toEqual([
      "ddl",
      "ddl",
      "dml"
    ]);
    expect(first.statements.map((entry) => entry.fingerprint)).toEqual(
      second.statements.map((entry) => entry.fingerprint)
    );
    expect(first.statements[0]?.location).toMatchObject({
      path: context.path,
      startLine: 3,
      startColumn: 1
    });
    expect(first.statements[1]?.issues.map((issue) => issue.code)).toContain(
      "unsupported_construct"
    );
    expect(first.complete).toBe(false);
  });

  it("classifies statement families and security/destructive risks", () => {
    const result = parsePostgresMigration(
      [
        "CREATE TABLE accounts (id bigint);",
        "WITH source AS (SELECT 1) INSERT INTO accounts SELECT * FROM source;",
        "GRANT SELECT ON accounts TO app;",
        "ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;",
        "CREATE EXTENSION pgcrypto;",
        "BEGIN;",
        "DROP TABLE accounts CASCADE;"
      ].join("\n"),
      context
    );

    expect(result.statements.map((entry) => entry.category)).toEqual([
      "ddl",
      "dml",
      "privilege",
      "rls",
      "extension",
      "transaction",
      "ddl"
    ]);
    expect(result.statements.slice(2, 5).every(
      (entry) => entry.risk.privilegeSensitive
    )).toBe(true);
    expect(result.statements[6]?.risk.destructive).toBe(true);
    expect(result.statements[0]?.evidence).toMatchObject({
      confidence: "confirmed",
      provenance: "static_source",
      revision: context.revision,
      profile: context.profile
    });
  });

  it("keeps secrets and raw SQL out of public facts", () => {
    const canary = "ATLAS_SECRET_CANARY_super-private-password";
    const result = parsePostgresMigration(
      `INSERT INTO credentials(secret) VALUES ('${canary}');`,
      context
    );
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain("credentials(secret)");
    expect(result.statements[0]?.summary).toBe("DML INSERT");
    expect(result.statements[0]).not.toHaveProperty("sql");
  });

  it("does not expose or amplify an unknown leading SQL token", () => {
    const canary = `ATLAS_SECRET_CANARY_${"x".repeat(32_768)}`;
    const result = parsePostgresMigration(`${canary};`, context);
    const serialized = JSON.stringify(result);

    expect(result.statements[0]?.command).toBe("UNKNOWN");
    expect(result.statements[0]?.summary).toBe("UNKNOWN UNKNOWN");
    expect(serialized).not.toContain("ATLAS_SECRET_CANARY");
    expect(serialized.length).toBeLessThan(4_096);
    expect(result.complete).toBe(false);
  });

  it("marks procedural, dynamic, psql and external-I/O constructs incomplete", () => {
    const result = parsePostgresMigration(
      [
        "DO $$ BEGIN EXECUTE format('DROP TABLE %I', target); END $$;",
        String.raw`\! echo must-not-run`,
        "COPY accounts TO PROGRAM 'must-not-run';",
        "SELECT dblink_connect('host=127.0.0.1');",
        "VACUUM accounts;"
      ].join("\n"),
      context
    );

    expect(result.complete).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "dynamic_sql",
        "unsupported_construct",
        "unknown_statement"
      ])
    );
    expect(result.statements.some(
      (statement) => statement.evidence.confidence === "unknown"
    )).toBe(true);
  });

  it("does not infer dynamic execution from comments or string values", () => {
    const result = parsePostgresMigration(
      "INSERT INTO logs(value) VALUES ('EXECUTE format(''secret'') -- COPY TO PROGRAM');",
      context
    );

    expect(result.complete).toBe(true);
    expect(result.statements[0]?.issues).toEqual([]);
  });

  it("rejects lexical, statement and invalid caller bounds", () => {
    const tooLarge = parsePostgresMigration("CREATE TABLE oversized();", {
      ...context,
      maxBytes: 5
    });
    const tooMany = parsePostgresMigration("BEGIN; COMMIT;", {
      ...context,
      maxStatements: 1
    });
    const invalid = parsePostgresMigration("BEGIN;", {
      ...context,
      maxBytes: Number.POSITIVE_INFINITY
    });
    const unterminated = parsePostgresMigration(
      "CREATE TABLE broken (value text DEFAULT 'oops);",
      context
    );

    expect(tooLarge.issues[0]?.code).toBe("input_too_large");
    expect(tooMany.issues.map((issue) => issue.code)).toContain(
      "too_many_statements"
    );
    expect(invalid.issues[0]?.code).toBe("invalid_limit");
    expect(unterminated.issues.map((issue) => issue.code)).toContain(
      "unterminated_construct"
    );
  });
});

describe("discoverPostgresMigrations", () => {
  it("uses Supabase or explicit evidence and never guesses generic dialects", () => {
    const root = createCanonicalTemporaryRoot("atlas-pg-dialect-");
    temporaryDirectories.push(root);
    const supabase = input(
      root,
      "supabase/migrations/001.sql",
      "CREATE TABLE pg_table(id bigint);"
    );
    const generic = input(
      root,
      "migrations/002.sql",
      "CREATE TABLE maybe_mysql(id bigint);"
    );
    const prisma = input(
      root,
      "prisma/migrations/003/migration.sql",
      "CREATE TABLE maybe_sqlite(id bigint);"
    );

    const ambiguous = discoverPostgresMigrations(
      [generic, prisma, supabase],
      discoveryOptions(root)
    );
    const explicit = discoverPostgresMigrations(
      [generic, prisma, supabase],
      {
        ...discoveryOptions(root),
        explicitPostgresPaths: [generic.path]
      }
    );

    expect(ambiguous.migrations.map((item) => item.path)).toEqual([
      supabase.path
    ]);
    expect(ambiguous.issues.filter(
      (issue) => issue.code === "ambiguous_dialect"
    )).toHaveLength(2);
    expect(ambiguous.complete).toBe(false);
    expect(explicit.migrations.map((item) => item.path)).toEqual([
      generic.path,
      supabase.path
    ]);
    expect(explicit.issues.map((issue) => issue.location?.path)).toContain(
      prisma.path
    );
  });

  it("reports deletion, code migrations and absent explicit inputs", () => {
    const root = createCanonicalTemporaryRoot("atlas-pg-unclaimed-");
    temporaryDirectories.push(root);
    const deleted = input(
      root,
      "supabase/migrations/deleted.sql",
      "",
      "deleted"
    );
    const codeMigration = input(
      root,
      "migrations/001.ts",
      "export async function up() {}"
    );
    const result = discoverPostgresMigrations(
      [deleted, codeMigration],
      {
        ...discoveryOptions(root),
        explicitPostgresPaths: ["migrations/missing.sql"]
      }
    );

    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "deleted_migration",
        "unclaimed_migration"
      ])
    );
    expect(result.complete).toBe(false);
  });

  it("checks declared path, content hash, regular files and optional symlinks", () => {
    const root = createCanonicalTemporaryRoot("atlas-pg-path-");
    temporaryDirectories.push(root);
    const valid = input(
      root,
      "supabase/migrations/001.sql",
      "CREATE TABLE safe_table(id bigint);"
    );
    const directoryPath = path.join(
      root,
      "supabase",
      "migrations",
      "directory.sql"
    );
    mkdirSync(directoryPath);
    const cases = [
      { ...valid, contentHash: hash("different") },
      {
        path: "supabase/migrations/mismatch.sql",
        absolutePath: valid.absolutePath,
        contentHash: valid.contentHash,
        state: "present" as const
      },
      {
        path: "supabase/migrations/directory.sql",
        absolutePath: directoryPath,
        contentHash: hash(""),
        state: "present" as const
      }
    ];
    const target = input(
      root,
      "supabase/migrations/target.sql",
      "CREATE TABLE target_table(id bigint);"
    );
    const linkPath = path.join(
      root,
      "supabase",
      "migrations",
      "link.sql"
    );
    try {
      symlinkSync(target.absolutePath, linkPath, "file");
      cases.push({
        path: "supabase/migrations/link.sql",
        absolutePath: linkPath,
        contentHash: target.contentHash,
        state: "present"
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
    }

    const result = discoverPostgresMigrations(
      cases,
      discoveryOptions(root)
    );

    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "content_changed",
        "unsafe_path",
        "not_regular_file"
      ])
    );
    if (existsSync(linkPath)) {
      expect(result.issues.map((issue) => issue.code)).toContain(
        "symlink_rejected"
      );
    }
  });

  it("enforces candidate, aggregate and file bounds before parsing", () => {
    const root = createCanonicalTemporaryRoot("atlas-pg-bounds-");
    temporaryDirectories.push(root);
    const first = input(
      root,
      "supabase/migrations/001.sql",
      "CREATE TABLE first_table();"
    );
    const second = input(
      root,
      "supabase/migrations/002.sql",
      "CREATE TABLE second_table();"
    );

    const candidateBound = discoverPostgresMigrations(
      [first, second],
      { ...discoveryOptions(root), maxCandidates: 1 }
    );
    const aggregateBound = discoverPostgresMigrations(
      [first, second],
      { ...discoveryOptions(root), maxTotalBytes: first.contentHash.length / 2 }
    );
    const invalidBound = discoverPostgresMigrations(
      [first],
      { ...discoveryOptions(root), maxCandidates: -1 }
    );

    expect(candidateBound.issues.map((issue) => issue.code)).toContain(
      "candidate_limit"
    );
    expect(aggregateBound.issues.map((issue) => issue.code)).toContain(
      "aggregate_size_limit"
    );
    expect(invalidBound.issues[0]?.code).toBe("invalid_limit");
  });

  it("does not execute commands or open database/network connections", async () => {
    const root = createCanonicalTemporaryRoot("atlas-pg-no-exec-");
    temporaryDirectories.push(root);
    const marker = path.join(root, "must-not-exist");
    let connections = 0;
    const server = createServer(() => {
      connections += 1;
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address !== null
      ? address.port
      : 1;
    const migration = input(
      root,
      "supabase/migrations/unsafe.sql",
      [
        `COPY accounts TO PROGRAM 'echo unsafe > ${marker}';`,
        `SELECT dblink_connect('host=127.0.0.1 port=${port}');`
      ].join("\n")
    );

    try {
      const result = discoverPostgresMigrations(
        [migration],
        discoveryOptions(root)
      );
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(existsSync(marker)).toBe(false);
      expect(connections).toBe(0);
      expect(result.migrations[0]?.complete).toBe(false);
      expect(JSON.stringify(result)).not.toContain(marker);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error === undefined ? resolve() : reject(error));
      });
    }
  });
});
