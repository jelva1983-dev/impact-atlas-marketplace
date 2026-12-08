import { describe, expect, it } from "vitest";

import {
  extractSqlQueryTargets,
  SqlQueryTargetError,
  type SqlQueryTargetAnalysis,
  type SqlQueryTargetInput
} from "../../src/core/database/sql-query-targets.js";
import type { Evidence } from "../../src/core/domain/evidence.js";

function evidence(): Evidence {
  return {
    kind: "extracted",
    confidence: "confirmed",
    extractorId: "sql-query-target-test",
    extractorVersion: "0.1.0",
    revision: "revision-1",
    profile: "test",
    provenance: "static_source",
    validFrom: "2026-07-28T00:00:00.000Z",
    stale: false,
    location: {
      path: "src/queries.sql",
      startLine: 1,
      startColumn: 1
    },
    detail: "Static query evidence."
  };
}

function input(
  content: string,
  overrides: Partial<SqlQueryTargetInput> = {}
): SqlQueryTargetInput {
  return {
    content,
    contentHash: "sha256-query",
    evidence: [evidence()],
    path: "src/queries.sql",
    ...overrides
  };
}

function names(analysis: SqlQueryTargetAnalysis): string[] {
  return analysis.targets.map((target) =>
    target.identifier.parts.map((part) => part.value).join(".")
  );
}

describe("extractSqlQueryTargets", () => {
  it("extracts static SELECT FROM and JOIN targets with structured quoting", () => {
    const result = extractSqlQueryTargets(input(
      'SELECT a.id FROM app.accounts a JOIN "Audit"."Event Log" e ON e.id = a.id;'
    ));

    expect(result.status).toBe("supported");
    expect(result.uncertainty).toEqual([]);
    expect(result.targets.map((target) => target.operation)).toEqual([
      "reads",
      "reads"
    ]);
    expect(result.targets[0]?.identifier.parts).toEqual([
      { value: "app", quoted: false },
      { value: "accounts", quoted: false }
    ]);
    expect(result.targets[1]?.identifier.parts).toEqual([
      { value: "Audit", quoted: true },
      { value: "Event Log", quoted: true }
    ]);
    expect(result.targets[0]?.confidence).toBe("confirmed_syntax");
    expect(result.targets[0]?.location).toMatchObject({
      path: "src/queries.sql",
      startLine: 1
    });
  });

  it("distinguishes write targets from read targets for supported DML", () => {
    const inserted = extractSqlQueryTargets(input(
      "INSERT INTO app.archive (id) SELECT id FROM app.accounts;"
    ));
    const updated = extractSqlQueryTargets(input(
      "UPDATE app.accounts SET enabled = f.enabled FROM app.flags f;"
    ));
    const deleted = extractSqlQueryTargets(input(
      "DELETE FROM app.sessions WHERE expired = 1;"
    ));

    expect(inserted.targets.map((target) => [target.operation, names({
      ...inserted,
      targets: [target]
    })[0]])).toEqual([
      ["writes", "app.archive"],
      ["reads", "app.accounts"]
    ]);
    expect(updated.targets.map((target) => target.operation)).toEqual([
      "writes",
      "reads"
    ]);
    expect(names(updated)).toEqual(["app.accounts", "app.flags"]);
    expect(deleted.targets.map((target) => target.operation)).toEqual(["writes"]);
    expect(names(deleted)).toEqual(["app.sessions"]);
  });

  it("extracts a generic CALL target as syntactic execution", () => {
    const result = extractSqlQueryTargets(input(
      "CALL app.refresh_accounts();"
    ));

    expect(result.status).toBe("supported");
    expect(result.targets).toHaveLength(1);
    expect(result.targets[0]?.operation).toBe("executes");
    expect(names(result)).toEqual(["app.refresh_accounts"]);
  });

  it("distinguishes CALL from a function used in a SELECT expression", () => {
    const called = extractSqlQueryTargets(input("CALL app.refresh_accounts();"));
    const selected = extractSqlQueryTargets(input(
      "SELECT app.refresh_accounts();"
    ));
    const incompleteCall = extractSqlQueryTargets(input(
      "CALL app.refresh_accounts;"
    ));
    const trailingCall = extractSqlQueryTargets(input(
      "CALL app.refresh_accounts() FROM app.accounts;"
    ));

    expect(called.targets.map((target) => target.operation)).toEqual([
      "executes"
    ]);
    expect(selected.status).toBe("supported");
    expect(selected.targets).toEqual([]);
    expect(incompleteCall.status).toBe("partial");
    expect(incompleteCall.diagnostics[0]?.code).toBe("ambiguous_target");
    expect(trailingCall.status).toBe("partial");
    expect(names(trailingCall)).toEqual(["app.refresh_accounts"]);
  });

  it("does not interpret comments, literals, or dollar bodies as targets", () => {
    const secret = "CANARY_RAW_SQL_SECRET";
    const result = extractSqlQueryTargets(input(`
      SELECT 'FROM hidden_${secret}' AS note
      FROM app.visible
      /* JOIN block_hidden nested /* UPDATE deeper_hidden */ */
      WHERE body = $body$DELETE FROM dollar_hidden ${secret}$body$;
      -- JOIN line_hidden
    `));
    const serialized = JSON.stringify(result);

    expect(names(result)).toEqual(["app.visible"]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("hidden_");
    expect(serialized).not.toContain("DELETE FROM");
  });

  it("reports dynamic and callable targets without inventing facts", () => {
    const result = extractSqlQueryTargets(input(
      "SELECT * FROM ${table}; SELECT * FROM get_rows();"
    ));

    expect(result.targets).toEqual([]);
    expect(result.status).toBe("ambiguous");
    expect(result.uncertainty).toEqual(["ambiguous", "dynamic"]);
    expect(result.diagnostics.map((item) => item.code)).toEqual([
      "dynamic_target",
      "ambiguous_target"
    ]);
  });

  it("reads a nested static SELECT without treating its derived table as a target", () => {
    const result = extractSqlQueryTargets(input(
      "SELECT * FROM (SELECT * FROM app.inner_table) q;"
    ));

    expect(result.status).toBe("supported");
    expect(names(result)).toEqual(["app.inner_table"]);
  });

  it("does not confuse expression FROM keywords with relational clauses", () => {
    const result = extractSqlQueryTargets(input(
      "SELECT EXTRACT(YEAR FROM created_at) FROM app.events;"
    ));

    expect(names(result)).toEqual(["app.events"]);
    expect(result.diagnostics).toEqual([]);
  });

  it("extracts comma-separated FROM targets conservatively", () => {
    const result = extractSqlQueryTargets(input(
      "SELECT * FROM app.accounts a, app.teams t WHERE a.team_id = t.id;"
    ));

    expect(names(result)).toEqual(["app.accounts", "app.teams"]);
    expect(result.targets.every((target) => target.operation === "reads")).toBe(true);
  });

  it("extracts DELETE USING and joined read dependencies", () => {
    const result = extractSqlQueryTargets(input(
      "DELETE FROM app.accounts a USING app.flags f JOIN app.teams t ON t.id = f.team_id;"
    ));

    expect(result.status).toBe("supported");
    expect(result.targets.map((target) => target.operation)).toEqual([
      "writes",
      "reads",
      "reads"
    ]);
    expect(names(result)).toEqual([
      "app.accounts",
      "app.flags",
      "app.teams"
    ]);
  });

  it("fails closed for dynamic or unsupported DELETE sources", () => {
    const dynamic = extractSqlQueryTargets(input(
      "DELETE FROM app.accounts USING ${source};"
    ));
    const variant = extractSqlQueryTargets(input(
      "DELETE a FROM app.accounts a JOIN app.flags f ON f.id = a.id;"
    ));

    expect(dynamic.status).toBe("partial");
    expect(dynamic.diagnostics[0]?.code).toBe("dynamic_target");
    expect(variant.status).toBe("partial");
    expect(variant.diagnostics.some((item) =>
      item.code === "unsupported_statement"
    )).toBe(true);
    expect(names(variant)).toContain("app.flags");
  });

  it("does not silently support multiple DELETE write targets", () => {
    const result = extractSqlQueryTargets(input(
      "DELETE FROM app.accounts, app.flags WHERE active = 0;"
    ));

    expect(result.status).toBe("partial");
    expect(result.diagnostics[0]?.code).toBe("unsupported_statement");
  });

  it("keeps SELECT INTO target syntax but marks dialect semantics partial", () => {
    const result = extractSqlQueryTargets(input(
      "SELECT id INTO app.account_archive FROM app.accounts;"
    ));

    expect(result.status).toBe("partial");
    expect(result.targets.map((target) => target.operation)).toEqual([
      "writes",
      "reads"
    ]);
    expect(names(result)).toEqual([
      "app.account_archive",
      "app.accounts"
    ]);
    expect(result.diagnostics[0]?.code).toBe("unsupported_statement");
  });

  it("does not silently support UPDATE forms with omitted or multiple targets", () => {
    for (const content of [
      "UPDATE app.accounts",
      "UPDATE app.accounts, app.flags SET active = 1"
    ]) {
      const result = extractSqlQueryTargets(input(content));
      expect(result.status).toBe("partial");
      expect(result.diagnostics[0]?.code).toBe("unsupported_statement");
    }
  });

  it("extracts UPDATE FROM lists, joins, and nested SELECT reads", () => {
    const result = extractSqlQueryTargets(input(
      "UPDATE app.accounts SET active = (SELECT enabled FROM app.settings) FROM app.flags f, app.teams t JOIN app.orgs o ON o.id = t.org_id;"
    ));

    expect(result.status).toBe("supported");
    expect(names(result)).toEqual([
      "app.accounts",
      "app.settings",
      "app.flags",
      "app.teams",
      "app.orgs"
    ]);
  });

  it("aggregates mixed statements without promoting incomplete batches", () => {
    const targetless = extractSqlQueryTargets(input("SELECT 1;"));
    const mixed = extractSqlQueryTargets(input(
      "SELECT 1; CREATE TABLE app.hidden (id integer);"
    ));
    const mixedTargets = extractSqlQueryTargets(input(
      "SELECT * FROM app.accounts; SELECT * FROM ${table};"
    ));

    expect(targetless.status).toBe("supported");
    expect(targetless.targets).toEqual([]);
    expect(mixed.status).toBe("partial");
    expect(mixed.targets).toEqual([]);
    expect(mixedTargets.status).toBe("partial");
    expect(names(mixedTargets)).toEqual(["app.accounts"]);
  });

  it.each([
    ["SELECT * FROM", "ambiguous"],
    ["SELECT * FROM app.accounts JOIN", "partial"],
    ["INSERT INTO", "ambiguous"],
    ["UPDATE", "ambiguous"],
    ["DELETE FROM", "ambiguous"]
  ] as const)("reports a missing required target: %s", (content, expectedStatus) => {
    const result = extractSqlQueryTargets(input(content));

    expect(result.status).toBe(expectedStatus);
    expect(result.diagnostics.some((item) =>
      item.code === "ambiguous_target"
    )).toBe(true);
  });

  it.each([
    "MERGE INTO app.target USING app.source ON 1 = 1;",
    "CREATE TABLE app.created (id integer);"
  ])("fails closed for unsupported statement grammar: %s", (content) => {
    const result = extractSqlQueryTargets(input(content));

    expect(result.targets).toEqual([]);
    expect(result.status).toBe("unsupported");
    expect(result.uncertainty).toEqual(["unsupported"]);
    expect(result.diagnostics[0]?.code).toBe("unsupported_statement");
  });

  it("tracks physical relations within chained, recursive, and nested CTE scopes", () => {
    const query = extractSqlQueryTargets(input(
      'WITH RECURSIVE recent(id) AS (SELECT id FROM app.events UNION ALL SELECT id FROM recent), ' +
      '"SELECTED" AS (SELECT * FROM recent JOIN app.sessions ON true) ' +
      'SELECT * FROM "SELECTED" JOIN app.recent ON true WHERE EXISTS (' +
      'WITH recent AS (SELECT * FROM app.internal) SELECT * FROM recent);'
    ));
    expect(query.status).toBe("supported");
    expect(names(query)).toEqual(["app.events", "app.sessions", "app.recent", "app.internal"]);
  });

  it("finds lateral subquery tables and treats transaction control as targetless", () => {
    const query = extractSqlQueryTargets(input(
      "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; " +
      "SELECT * FROM app.accounts a LEFT JOIN LATERAL (SELECT * FROM app.events) e ON true; COMMIT;"
    ));
    expect(query.status).toBe("supported");
    expect(names(query)).toEqual(["app.accounts", "app.events"]);
  });

  it("identifies targets of privilege and trigger statements as structural references", () => {
    const result = extractSqlQueryTargets(input(
      'GRANT USAGE ON SCHEMA public, "Audit" TO worker; ' +
      'REVOKE SELECT ON ALL TABLES IN SCHEMA app FROM worker; ' +
      'GRANT SELECT ON TABLE app.events TO worker; ' +
      'ALTER TABLE ONLY app.ledger DISABLE TRIGGER USER;'
    ));

    expect(result.status).toBe("supported");
    expect(names(result)).toEqual(["public", "Audit", "app", "app.events", "app.ledger"]);
    expect(result.targets.map(target => [target.operation, target.targetKind])).toEqual([
      ["references", "schema"], ["references", "schema"], ["references", "schema"],
      ["references", "relation"], ["references", "table"]
    ]);
  });

  it("preserves caller evidence and stable source metadata", () => {
    const suppliedEvidence = evidence();
    const result = extractSqlQueryTargets(input(
      "SELECT * FROM app.accounts;",
      {
        contentHash: "hash-stable",
        path: "queries/accounts.sql",
        evidence: [suppliedEvidence]
      }
    ));

    expect(result.contentHash).toBe("hash-stable");
    expect(result.path).toBe("queries/accounts.sql");
    expect(result.targets[0]?.evidence[0]).toBe(suppliedEvidence);
    expect(result.targets[0]?.location.path).toBe("queries/accounts.sql");
    expect(result.truncated).toBe(false);
  });

  it.each([
    "SELECT * FROM 'unterminated",
    "SELECT * FROM app.visible /* unterminated",
    "SELECT * FROM $body$ app.visible",
    "SELECT * FROM (SELECT * FROM app.visible"
  ])("returns no partial facts for malformed SQL: %s", (content) => {
    const result = extractSqlQueryTargets(input(content));

    expect(result.targets).toEqual([]);
    expect(result.status).toBe("ambiguous");
    expect(result.diagnostics[0]?.code).toBe("malformed_sql");
    expect(JSON.stringify(result)).not.toContain(content);
  });

  it("is deterministic", () => {
    const supplied = input(
      'UPDATE "App".accounts SET active = 1 FROM app.flags;'
    );

    expect(extractSqlQueryTargets(supplied)).toEqual(
      extractSqlQueryTargets(supplied)
    );
  });

  it("fails closed with safe errors when resource limits are exceeded", () => {
    const cases: Array<[SqlQueryTargetInput, SqlQueryTargetError["code"]]> = [
      [input("SELECT * FROM app.accounts;", { maxBytes: 4 }), "INPUT_TOO_LARGE"],
      [input("SELECT * FROM app.accounts;", { maxTokens: 1 }), "TOKEN_LIMIT"],
      [
        input("SELECT * FROM app.a JOIN app.b ON 1 = 1;", { maxTargets: 1 }),
        "TARGET_LIMIT"
      ],
      [
        input("SELECT * FROM ${a}; SELECT * FROM ${b};", { maxDiagnostics: 1 }),
        "DIAGNOSTIC_LIMIT"
      ],
      [input("SELECT 1;", { maxTargets: 0 }), "INVALID_LIMIT"]
    ];

    for (const [supplied, code] of cases) {
      try {
        extractSqlQueryTargets(supplied);
        throw new Error("Expected extraction to fail.");
      } catch (error) {
        expect(error).toBeInstanceOf(SqlQueryTargetError);
        expect((error as SqlQueryTargetError).code).toBe(code);
        expect((error as Error).message).not.toContain(supplied.content);
      }
    }
  });

  it("bounds identifier size and qualification depth", () => {
    expect(() => extractSqlQueryTargets(input(
      `SELECT * FROM "${"x".repeat(513)}";`
    ))).toThrowError(expect.objectContaining({ code: "IDENTIFIER_LIMIT" }));
    expect(() => extractSqlQueryTargets(input(
      `SELECT * FROM ${Array.from({ length: 17 }, (_, index) => `p${index}`).join(".")};`
    ))).toThrowError(expect.objectContaining({ code: "IDENTIFIER_LIMIT" }));
  });

  it("reports empty and punctuation-only input as unsupported", () => {
    for (const content of ["", "  -- comment only", ";;;"]) {
      const result = extractSqlQueryTargets(input(content));
      expect(result.status).toBe("unsupported");
      expect(result.diagnostics[0]?.code).toBe("no_statements");
    }
  });
});
