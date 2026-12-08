import { describe, expect, it } from "vitest";

import {
  APPLICATION_QUERY_DISCOVERY_VERSION,
  discoverApplicationQueries,
  type ApplicationQueryDiscoveryContext
} from "../../src/core/extraction/application-query-discovery.js";

function context(
  path = "src/data/accounts.ts"
): ApplicationQueryDiscoveryContext {
  return {
    path,
    evidence: {
      revision: "0123456789abcdef",
      profile: "node:test",
      validFrom: "2026-07-28T00:00:00.000Z",
      stale: false
    }
  };
}

describe("discoverApplicationQueries", () => {
  it("discovers only direct conservative SQL literals in recognized APIs", () => {
    const source = [
      "export function loadAccounts() {",
      "  client.query('SELECT * FROM accounts');",
      "  connection.execute(`UPDATE accounts SET active = true`);",
      "  logger.query('not a SQL statement');",
      "  log('SELECT * FROM ignored');",
      "}"
    ].join("\n");

    const result = discoverApplicationQueries(source, context());

    expect(result.complete).toBe(true);
    expect(result.uncertainties).toEqual([]);
    expect(result.staticQueries.map((query) => ({
      apiName: query.apiName,
      rawSql: query.rawSql,
      ownerSymbol: query.ownerSymbol,
      line: query.location.startLine
    }))).toEqual([
      {
        apiName: "query",
        rawSql: "SELECT * FROM accounts",
        ownerSymbol: "loadAccounts",
        line: 2
      },
      {
        apiName: "execute",
        rawSql: "UPDATE accounts SET active = true",
        ownerSymbol: "loadAccounts",
        line: 3
      }
    ]);
  });

  it("supports explicit tagged query APIs without evaluating tag code", () => {
    const result = discoverApplicationQueries(
      [
        "const first = prisma.$queryRaw`SELECT id FROM accounts`;",
        "const second = client['query']('EXPLAIN SELECT 1');"
      ].join("\n"),
      context()
    );

    expect(result.staticQueries.map((query) => [
      query.apiName,
      query.rawSql
    ])).toEqual([
      ["$queryRaw", "SELECT id FROM accounts"],
      ["query", "EXPLAIN SELECT 1"]
    ]);
  });

  it("folds closed string expressions passed as SQL while preserving template-tag parameters", () => {
    const result = discoverApplicationQueries([
      "client.query('SELECT id ' + 'FROM accounts');",
      "client.query(`SELECT * FROM ${'accounts'}`);",
      "prisma.$queryRaw`SELECT * FROM ${'accounts'}`;",
      "client.query('SELECT * FROM ' + getTable());"
    ].join("\n"), context());
    expect(result.staticQueries.map((item) => item.rawSql)).toEqual([
      "SELECT id FROM accounts",
      "SELECT * FROM accounts"
    ]);
    expect(result.uncertainties.map((item) => item.reason)).toEqual([
      "template_substitution",
      "concatenation"
    ]);
  });

  it("reports malformed SQL literals without retaining their content", () => {
    const result = discoverApplicationQueries(
      "client.query(\"SELECT * FROM accounts /* ATLAS_SECRET\");",
      context()
    );

    expect(result.staticQueries).toEqual([]);
    expect(result.uncertainties).toHaveLength(1);
    expect(result.uncertainties[0]?.reason).toBe("malformed_sql");
    expect(JSON.stringify(result.uncertainties)).not.toContain(
      "ATLAS_SECRET"
    );
  });

  it("reports interpolated, concatenated, nonliteral, and missing SQL as uncertainty", () => {
    const source = [
      "db.query(`SELECT * FROM ${tableName}`);",
      "db.query('SELECT * FROM ' + tableName);",
      "db.execute(prebuiltSql);",
      "db.query();",
      "db.query({ text: 'SELECT 1' });"
    ].join("\n");

    const result = discoverApplicationQueries(source, context());

    expect(result.staticQueries.map(item => item.rawSql)).toEqual(["SELECT 1"]);
    expect(result.uncertainties.map((item) => item.reason)).toEqual([
      "template_substitution",
      "concatenation",
      "nonliteral",
      "missing_argument"
    ]);
    expect(result.uncertainties.every((item) =>
      item.evidence.confidence === "unknown" &&
      item.evidence.kind === "ambiguous"
    )).toBe(true);
    expect(result.uncertainties.every((item) =>
      !("rawSql" in item)
    )).toBe(true);
  });

  it("extracts closed query configs and targetless transaction choices", () => {
    const result = discoverApplicationQueries([
      "db.query(mode ? 'BEGIN READ ONLY' : 'BEGIN READ WRITE');",
      "db.query({ text: 'SELECT id FROM accounts', values: [id] });",
      "db.query({ text: 'SELECT id FROM accounts', ...unknown });",
      "db.query(mode ? 'SELECT * FROM accounts' : 'SELECT * FROM users');"
    ].join("\n"), context());

    expect(result.staticQueries.map(query => query.rawSql)).toEqual([
      "BEGIN READ ONLY", "BEGIN READ WRITE", "SELECT id FROM accounts"
    ]);
    expect(result.uncertainties.map(query => query.reason)).toEqual(["nonliteral", "nonliteral"]);
  });

  it("honors proven build-profile guards at the query site", () => {
    const source = [
      "if (process.env.NODE_ENV === 'test') {",
      "  db.query('SELECT * FROM test_accounts');",
      "} else {",
      "  db.query('SELECT * FROM live_accounts');",
      "}"
    ].join("\n");
    const testContext: ApplicationQueryDiscoveryContext = {
      ...context(),
      profile: {
        id: "node:test",
        target: "node",
        mode: "test"
      }
    };
    const productionContext: ApplicationQueryDiscoveryContext = {
      path: testContext.path,
      profile: {
        id: "node:production",
        target: "node",
        mode: "production"
      },
      evidence: {
        ...testContext.evidence,
        profile: "node:production"
      }
    };

    expect(discoverApplicationQueries(
      source,
      testContext
    ).staticQueries.map((query) => query.rawSql)).toEqual([
      "SELECT * FROM test_accounts"
    ]);
    expect(discoverApplicationQueries(
      source,
      productionContext
    ).staticQueries.map((query) => query.rawSql)).toEqual([
      "SELECT * FROM live_accounts"
    ]);
  });

  it("reads an immutable local SQL string and preserves dynamic or shadowed expressions", () => {
    const source = [
      "const staticText = 'SELECT * FROM accounts';",
      "db.query(staticText);",
      "db.execute(makeSql());",
      "db.query(String.raw`SELECT 1`);",
      "function scoped(staticText: string) { db.query(staticText); }"
    ].join("\n");

    const result = discoverApplicationQueries(source, context());

    expect(result.staticQueries.map((item) => item.rawSql)).toEqual(["SELECT * FROM accounts"]);
    expect(result.uncertainties.map((item) => item.reason)).toEqual([
      "nonliteral",
      "nonliteral",
      "nonliteral"
    ]);
  });

  it("creates locations and Evidence only from caller scope metadata", () => {
    const result = discoverApplicationQueries(
      "\nclient.query('SELECT 1');",
      context("src\\data\\query.ts")
    );
    const query = result.staticQueries[0];

    expect(query?.location).toEqual({
      path: "src/data/query.ts",
      startLine: 2,
      startColumn: 14,
      endLine: 2,
      endColumn: 24
    });
    expect(query?.evidence).toMatchObject({
      extractorId: "typescript-application-query-discovery",
      extractorVersion: APPLICATION_QUERY_DISCOVERY_VERSION,
      revision: "0123456789abcdef",
      profile: "node:test",
      provenance: "static_source",
      validFrom: "2026-07-28T00:00:00.000Z",
      stale: false,
      location: query?.location
    });
    expect(query?.receiverName).toBe("client");
  });

  it("bounds SQL handoffs and never retains oversized raw SQL", () => {
    const result = discoverApplicationQueries(
      "db.query('SELECT 1234567890');",
      context(),
      { maxSqlBytes: 8 }
    );

    expect(result.staticQueries).toEqual([]);
    expect(result.uncertainties).toHaveLength(1);
    expect(result.uncertainties[0]?.reason).toBe("sql_too_large");
    expect("rawSql" in (result.uncertainties[0] ?? {})).toBe(false);
  });

  it("stops deterministically at finding and AST node limits", () => {
    const source = [
      "db.query('SELECT 1');",
      "db.query('SELECT 2');",
      "db.query('SELECT 3');"
    ].join("\n");
    const findingLimited = discoverApplicationQueries(
      source,
      context(),
      { maxFindings: 1 }
    );
    const nodeLimited = discoverApplicationQueries(
      source,
      context(),
      { maxAstNodes: 4 }
    );

    expect(findingLimited.staticQueries).toHaveLength(1);
    expect(findingLimited.truncated).toBe(true);
    expect(findingLimited.complete).toBe(false);
    expect(nodeLimited.visitedAstNodes).toBeLessThanOrEqual(4);
    expect(nodeLimited.truncated).toBe(true);
  });

  it("reports bounded parse failures instead of treating malformed source as complete", () => {
    const result = discoverApplicationQueries(
      "function broken( { db.query('SELECT 1');",
      context(),
      { maxParseFailures: 1 }
    );

    expect(result.parseFailures.length).toBeGreaterThan(0);
    expect(result.parseFailures.length).toBeLessThanOrEqual(1);
    expect(result.complete).toBe(false);
  });

  it("rejects unsafe paths, oversized source, and invalid limits", () => {
    expect(() =>
      discoverApplicationQueries(
        "db.query('SELECT 1')",
        context("../outside.ts")
      )
    ).toThrow(/workspace-relative/);
    expect(() =>
      discoverApplicationQueries(
        "db.query('SELECT 1')",
        context(),
        { maxSourceBytes: 4 }
      )
    ).toThrow(/maxSourceBytes/);
    expect(() =>
      discoverApplicationQueries(
        "",
        context(),
        { maxFindings: 0 }
      )
    ).toThrow(/maxFindings/);
  });
});
