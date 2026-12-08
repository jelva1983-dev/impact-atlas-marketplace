import { describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry
} from "../../src/adapters/database/index.js";
import type {
  DatabaseAdapter,
  DatabaseApplicationQueryTargetOperation
} from "../../src/core/database/database-adapter.js";
import {
  DatabaseAdapterRegistry
} from "../../src/core/database/database-adapter-registry.js";
import {
  extractSqlQueryTargets
} from "../../src/core/database/sql-query-targets.js";
import type {
  Evidence
} from "../../src/core/domain/evidence.js";

function evidence(): Evidence {
  return {
    kind: "extracted",
    confidence: "confirmed",
    extractorId: "database-query-operation-test",
    extractorVersion: "0.1.0",
    revision: "revision-1",
    profile: "node:test",
    provenance: "static_source",
    validFrom: "2026-07-28T00:00:00.000Z",
    stale: false
  };
}

function input(content: string) {
  return {
    content,
    contentHash: "query-shape-hash",
    evidence: [evidence()],
    path: "src/query.ts"
  };
}

const operation: DatabaseApplicationQueryTargetOperation = {
  operationId: "fixture.application-query-targets",
  operationVersion: "1.0.0",
  extractTargets: extractSqlQueryTargets,
  resolveIdentifier: (identifier) => ({
    canonicalValue: identifier.value,
    comparison: "exact",
    quoted: identifier.quoted
  })
};

function fixtureAdapter(
  capabilityStatus:
    | "partial"
    | "unsupported"
    | undefined,
  suppliedOperation:
    | DatabaseApplicationQueryTargetOperation
    | undefined
): DatabaseAdapter {
  return {
    identity: {
      adapterId: "fixture.database",
      adapterVersion: "1.0.0",
      family: "fixture",
      dialect: "fixture-sql"
    },
    capabilities: capabilityStatus === undefined
      ? []
      : [{
        capabilityId: "application_query.static_targets",
        status: capabilityStatus,
        reason: "Fixture capability state."
      }],
    ...(suppliedOperation === undefined
      ? {}
      : { applicationQueryTargets: suppliedOperation }),
    detect: () => undefined
  };
}

describe("database adapter application-query operations", () => {
  it("registers a versioned callable operation for every capable built-in", () => {
    const adapters = createBuiltInDatabaseAdapterRegistry().list();

    expect(adapters.map((adapter) => [
      adapter.identity.adapterId,
      adapter.applicationQueryTargets?.operationId,
      adapter.applicationQueryTargets?.operationVersion
    ])).toEqual([
      [
        "impact-atlas.database.postgresql",
        "impact-atlas.database.postgresql.application-query-targets",
        "0.1.0"
      ],
      [
        "impact-atlas.database.sqlite",
        "impact-atlas.database.sqlite.application-query-targets",
        "0.1.0"
      ],
      [
        "impact-atlas.database.supabase",
        "impact-atlas.database.supabase.application-query-targets",
        "0.1.0"
      ]
    ]);
  });

  it("dispatches sanitized PostgreSQL extraction through the registry", () => {
    const registry = createBuiltInDatabaseAdapterRegistry();
    const secret = "ATLAS_ADAPTER_QUERY_SECRET";
    const result = registry.extractApplicationQueryTargets(
      "impact-atlas.database.postgresql",
      input(
        `SELECT * FROM Public.Accounts WHERE token = '${secret}';`
      )
    );

    expect(result.status).toBe("supported");
    expect(result.targets[0]?.identifier.parts.map((part) =>
      part.value
    )).toEqual(["Public", "Accounts"]);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("uses adapter-owned PostgreSQL identifier folding", () => {
    const registry = createBuiltInDatabaseAdapterRegistry();

    expect(registry.resolveApplicationQueryIdentifier(
      "impact-atlas.database.postgresql",
      { value: "Accounts", quoted: false }
    )).toEqual({
      canonicalValue: "accounts",
      comparison: "exact",
      quoted: false
    });
    expect(registry.resolveApplicationQueryIdentifier(
      "impact-atlas.database.postgresql",
      { value: "Accounts", quoted: true }
    )).toEqual({
      canonicalValue: "Accounts",
      comparison: "exact",
      quoted: true
    });
  });

  it("keeps SQLite comparison explicit and rejects CALL extraction", () => {
    const registry = createBuiltInDatabaseAdapterRegistry();
    const identifier = registry.resolveApplicationQueryIdentifier(
      "impact-atlas.database.sqlite",
      { value: "Accounts", quoted: true }
    );
    const result = registry.extractApplicationQueryTargets(
      "impact-atlas.database.sqlite",
      input("CALL app.refresh_accounts();")
    );

    expect(identifier).toEqual({
      canonicalValue: "accounts",
      comparison: "ascii_case_insensitive",
      quoted: true
    });
    expect(result.status).toBe("unsupported");
    expect(result.targets).toEqual([]);
    expect(result.diagnostics[0]?.message).not.toContain(
      "refresh_accounts"
    );
  });

  it("requires capability and callable operation to agree", () => {
    for (const adapter of [
      fixtureAdapter("partial", undefined),
      fixtureAdapter(undefined, operation),
      fixtureAdapter("unsupported", operation)
    ]) {
      expect(() => new DatabaseAdapterRegistry([{
        trust: "built_in",
        adapter
      }])).toThrow(/capability does not agree/u);
    }
  });

  it("fails closed when an adapter has no callable query operation", () => {
    const registry = new DatabaseAdapterRegistry([{
      trust: "built_in",
      adapter: fixtureAdapter(undefined, undefined)
    }]);

    expect(() => registry.extractApplicationQueryTargets(
      "fixture.database",
      input("SELECT * FROM app.accounts;")
    )).toThrow(/no static query-target operation/u);
  });
});
