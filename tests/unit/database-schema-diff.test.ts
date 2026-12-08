import { describe, expect, it } from "vitest";

import type { Evidence } from "../../src/core/domain/evidence.js";
import {
  createDatabaseCatalog,
  type DatabaseAdapterIdentity,
  type DatabaseCatalog,
  type DatabaseCatalogObjectInput,
  type DatabaseCapabilityStatus
} from "../../src/core/database/database-ir.js";
import {
  diffDatabaseCatalogs,
  type DatabaseChangeAssessment,
  type DatabaseDialectClassifierInput,
  type TrustedDatabaseDialectClassifier
} from "../../src/core/database/database-schema-diff.js";

const POSTGRESQL: DatabaseAdapterIdentity = {
  adapterId: "impact-atlas.database.postgresql",
  adapterVersion: "0.1.0",
  family: "postgresql",
  dialect: "postgresql",
  flavor: "community"
};

const SQLITE: DatabaseAdapterIdentity = {
  adapterId: "impact-atlas.database.sqlite",
  adapterVersion: "0.1.0",
  family: "sqlite",
  dialect: "sqlite",
  flavor: "embedded"
};

function evidence(detail: string): Evidence {
  return {
    kind: "resolved",
    confidence: "confirmed",
    extractorId: "database-catalog-fixture",
    extractorVersion: "0.1.0",
    revision: "0123456789abcdef",
    profile: "node:test",
    provenance: "replayed_schema",
    validFrom: "2026-07-28T00:00:00.000Z",
    stale: false,
    detail
  };
}

function object(
  kind: string,
  name: string,
  attributes: DatabaseCatalogObjectInput["attributes"]
): DatabaseCatalogObjectInput {
  return {
    kind,
    identity: { namespace: ["public"], name },
    attributes,
    references: [],
    evidence: [evidence(`${kind} ${name}`)]
  };
}

function coverage(
  status: "supported" | "partial" | "unsupported" | "failed"
) {
  return [{
    subject: "database.catalog.objects",
    status,
    extractorId: "database-catalog-fixture",
    extractorVersion: "0.1.0",
    ...(status === "supported"
      ? {}
      : { detail: `Fixture visibility is ${status}.` })
  }] as const;
}

function capability(
  status: DatabaseCapabilityStatus
) {
  return [{
    capabilityId: "catalog.objects",
    status,
    ...(status === "supported"
      ? {}
      : { reason: `Object visibility is ${status}.` })
  }] as const;
}

function sourceCatalog(
  adapter: DatabaseAdapterIdentity,
  objects: readonly DatabaseCatalogObjectInput[],
  visibility: "supported" | "partial" | "unsupported" | "failed" = "supported"
): DatabaseCatalog {
  return createDatabaseCatalog({
    layer: "source_intent",
    context: {
      kind: "workspace",
      projectId: "impact-atlas",
      revision: "0123456789abcdef",
      worktreeId: "main",
      overlayId: "clean",
      profiles: ["node:test"]
    },
    adapter,
    capabilities: capability(visibility),
    coverage: coverage(visibility),
    diagnostics: [],
    objects,
    generatedAt: "2026-07-28T00:00:00.000Z"
  });
}

function liveCatalog(
  adapter: DatabaseAdapterIdentity,
  objects: readonly DatabaseCatalogObjectInput[],
  visibility: "supported" | "partial" | "unsupported" | "failed"
): DatabaseCatalog {
  return createDatabaseCatalog({
    layer: "live",
    context: {
      kind: "environment",
      environmentId: "staging",
      endpointFingerprint: "endpoint-hash",
      databaseNameFingerprint: "database-hash",
      authorization: "explicit_read_only",
      roleFingerprint: "read-only-role-hash"
    },
    adapter,
    capabilities: capability(visibility),
    coverage: coverage(visibility),
    diagnostics: [],
    objects,
    generatedAt: "2026-07-28T00:05:00.000Z"
  });
}

function classified(
  securityDirection: DatabaseChangeAssessment["securityDirection"],
  code: string
): DatabaseChangeAssessment {
  return {
    compatibilityImpact: "potentially_breaking",
    dataLossRisk: "none",
    securityDirection,
    operationalRisk: "medium",
    reversibility: "conditional",
    confidence: "confirmed",
    reasons: [{ code, message: `Classified ${securityDirection}.` }]
  };
}

const postgresSecurityClassifier: TrustedDatabaseDialectClassifier = {
  trust: "built_in",
  classifierId: "postgresql-security-fixture",
  classifierVersion: "0.1.0",
  family: "postgresql",
  dialect: "postgresql",
  classify(input: DatabaseDialectClassifierInput) {
    if (
      input.changeType !== "modify" ||
      input.before === undefined ||
      input.after === undefined
    ) {
      return undefined;
    }
    if (input.after.kind === "table") {
      const beforeRls = input.before.attributes["rowLevelSecurity"];
      const afterRls = input.after.attributes["rowLevelSecurity"];
      if (beforeRls === false && afterRls === true) {
        return classified("strengthen", "POSTGRES_RLS_ENABLED");
      }
    }
    if (input.after.kind === "grant") {
      const oldPrivileges = input.before.attributes["privileges"];
      const newPrivileges = input.after.attributes["privileges"];
      if (
        Array.isArray(oldPrivileges) &&
        Array.isArray(newPrivileges) &&
        newPrivileges.length > oldPrivileges.length
      ) {
        return classified("weaken", "POSTGRES_PRIVILEGE_EXPANDED");
      }
    }
    return undefined;
  }
};

describe("diffDatabaseCatalogs", () => {
  it.each([
    ["PostgreSQL", POSTGRESQL],
    ["SQLite", SQLITE]
  ])("compares common structural changes for %s", (_name, adapter) => {
    const before = sourceCatalog(adapter, [
      object("table", "accounts", { columns: 2 })
    ]);
    const after = sourceCatalog(adapter, [
      object("table", "accounts", { columns: 3 }),
      object("view", "account_summary", { materialized: false })
    ]);

    const diff = diffDatabaseCatalogs(before, after);

    expect(diff.comparison).toBe("comparable");
    expect(diff.changes.map((change) => [
      change.changeType,
      change.objectKind,
      change.confidence
    ])).toEqual([
      ["add", "view", "confirmed"],
      ["modify", "table", "confirmed"]
    ]);
    const modified = diff.changes.find((change) =>
      change.changeType === "modify"
    );
    expect(modified?.changeType === "modify" &&
      modified.changedPaths).toEqual(["/attributes/columns"]);
  });

  it("keeps source and partial live contexts separate and refuses a confirmed removal", () => {
    const accounts = object("table", "accounts", { columns: 2 });
    const hiddenAudit = object("table", "audit_log", { columns: 4 });
    const before = sourceCatalog(POSTGRESQL, [accounts, hiddenAudit]);
    const after = liveCatalog(POSTGRESQL, [accounts], "partial");

    const diff = diffDatabaseCatalogs(before, after);
    const missing = diff.changes.find((change) =>
      change.objectKind === "table" &&
      change.changeType === "remove"
    );

    expect(diff.comparison).toBe("incomplete");
    expect(diff.from.layer).toBe("source_intent");
    expect(diff.from.contextKind).toBe("workspace");
    expect(diff.to.layer).toBe("live");
    expect(diff.to.contextKind).toBe("environment");
    expect(missing?.confidence).toBe("unknown");
    expect(missing?.compatibilityImpact).toBe("unknown");
    expect(missing?.dataLossRisk).toBe("unknown");
    expect(missing?.reasons[0]?.code).toBe(
      "CATALOG_VISIBILITY_INCOMPLETE"
    );
  });

  it("uses a trusted dialect classifier for RLS and grant direction", () => {
    const before = sourceCatalog(POSTGRESQL, [
      object("table", "accounts", { rowLevelSecurity: false }),
      object("grant", "app_user_accounts", { privileges: ["SELECT"] })
    ]);
    const after = sourceCatalog(POSTGRESQL, [
      object("grant", "app_user_accounts", {
        privileges: ["SELECT", "UPDATE"]
      }),
      object("table", "accounts", { rowLevelSecurity: true })
    ]);

    const diff = diffDatabaseCatalogs(before, after, {
      classifier: postgresSecurityClassifier
    });
    const byKind = new Map(diff.changes.map((change) => [
      change.objectKind,
      change
    ]));

    expect(byKind.get("table")?.securityDirection).toBe("strengthen");
    expect(byKind.get("grant")?.securityDirection).toBe("weaken");
    expect(byKind.get("table")?.reasons[0]).toMatchObject({
      code: "POSTGRES_RLS_ENABLED",
      classifierId: "postgresql-security-fixture"
    });
  });

  it("orders identical diffs deterministically for permuted inputs", () => {
    const oldObjects = [
      object("table", "zeta", { columns: 1 }),
      object("table", "alpha", { columns: 1 })
    ];
    const newObjects = [
      object("table", "beta", { columns: 1 }),
      object("table", "alpha", { columns: 2 })
    ];
    const first = diffDatabaseCatalogs(
      sourceCatalog(SQLITE, oldObjects),
      sourceCatalog(SQLITE, newObjects)
    );
    const second = diffDatabaseCatalogs(
      sourceCatalog(SQLITE, [...oldObjects].reverse()),
      sourceCatalog(SQLITE, [...newObjects].reverse())
    );

    expect(first).toEqual(second);
  });

  it("returns an explicit incomparable result across database families", () => {
    const before = sourceCatalog(POSTGRESQL, [
      object("table", "accounts", { columns: 2 })
    ]);
    const after = sourceCatalog(SQLITE, [
      object("table", "accounts", { columns: 2 })
    ]);

    const diff = diffDatabaseCatalogs(before, after);

    expect(diff.comparison).toBe("incomparable");
    expect(diff.changes).toEqual([]);
    expect(diff.reasons[0]?.code).toBe("DATABASE_DIALECT_INCOMPARABLE");
    expect(diff.from.adapterFamily).toBe("postgresql");
    expect(diff.to.adapterFamily).toBe("sqlite");
  });

  it("fails closed when object and change bounds are reached", () => {
    const before = sourceCatalog(SQLITE, []);
    const after = sourceCatalog(SQLITE, [
      object("table", "alpha", { columns: 1 }),
      object("table", "beta", { columns: 1 })
    ]);

    const objectLimited = diffDatabaseCatalogs(before, after, {
      maxObjects: 1
    });
    const changeLimited = diffDatabaseCatalogs(before, after, {
      maxChanges: 1
    });

    expect(objectLimited).toMatchObject({
      comparison: "incomplete",
      changes: [],
      limits: { truncated: true, objectsConsidered: 0 }
    });
    expect(objectLimited.reasons.some((entry) =>
      entry.code === "DATABASE_OBJECT_LIMIT_EXCEEDED"
    )).toBe(true);
    expect(changeLimited).toMatchObject({
      comparison: "incomplete",
      limits: { truncated: true, changesReturned: 1 }
    });
    expect(changeLimited.changes).toHaveLength(1);
  });

  it("bounds changed field paths without hiding truncation", () => {
    const before = sourceCatalog(SQLITE, [
      object("table", "accounts", { a: 1, b: 1, c: 1 })
    ]);
    const after = sourceCatalog(SQLITE, [
      object("table", "accounts", { a: 2, b: 2, c: 2 })
    ]);

    const diff = diffDatabaseCatalogs(before, after, {
      maxFieldPaths: 1
    });
    const change = diff.changes[0];

    expect(diff.comparison).toBe("incomplete");
    expect(change?.changeType).toBe("modify");
    expect(change?.changeType === "modify" &&
      change.changedPaths).toEqual(["/attributes/a"]);
    expect(change?.changeType === "modify" &&
      change.fieldPathsTruncated).toBe(true);
  });

  it("requires explicit supported object visibility on both matching catalogs", () => {
    const accounts = object("table", "accounts", { columns: 2 });
    const before = sourceCatalog(SQLITE, [accounts]);
    const completeAfter = sourceCatalog(SQLITE, [accounts]);
    const after: DatabaseCatalog = {
      ...completeAfter,
      capabilities: []
    };

    const diff = diffDatabaseCatalogs(before, after);

    expect(diff.comparison).toBe("incomplete");
    expect(diff.changes).toEqual([]);
    expect(diff.reasons.some((entry) =>
      entry.code === "CATALOG_OBJECT_CAPABILITY_MISSING"
    )).toBe(true);
  });

  it("bounds evidence items and reports that evidence was truncated", () => {
    const afterObject: DatabaseCatalogObjectInput = {
      ...object("table", "accounts", { columns: 2 }),
      evidence: [
        evidence("first"),
        evidence("second"),
        evidence("third")
      ]
    };
    const diff = diffDatabaseCatalogs(
      sourceCatalog(SQLITE, []),
      sourceCatalog(SQLITE, [afterObject]),
      { maxEvidencePerChange: 1 }
    );

    expect(diff.changes[0]?.evidence).toHaveLength(1);
    expect(diff.changes[0]?.evidenceTruncated).toBe(true);
    expect(diff.comparison).toBe("incomplete");
    expect(diff.changes[0]?.reasons.some((entry) =>
      entry.code === "CHANGE_EVIDENCE_TRUNCATED"
    )).toBe(true);
  });

  it("bounds nested value traversal and final serialized output bytes", () => {
    const nestedBefore = { value: 1 };
    const nestedAfter = { value: 2 };
    const before = sourceCatalog(SQLITE, [
      object("table", "accounts", { nested: { nested: nestedBefore } })
    ]);
    const after = sourceCatalog(SQLITE, [{
      ...object("table", "accounts", {
        nested: { nested: nestedAfter }
      }),
      evidence: [evidence("x".repeat(3_000))]
    }]);

    const depthLimited = diffDatabaseCatalogs(before, after, {
      maxValueDepth: 1
    });
    const byteLimited = diffDatabaseCatalogs(before, after, {
      maxOutputBytes: 1_024
    });

    expect(depthLimited.changes[0]?.changeType).toBe("modify");
    expect(
      depthLimited.changes[0]?.changeType === "modify" &&
      depthLimited.changes[0].fieldPathsTruncated
    ).toBe(true);
    expect(byteLimited.comparison).toBe("incomplete");
    expect(byteLimited.changes).toEqual([]);
    expect(byteLimited.reasons[0]?.code).toBe(
      "DATABASE_OUTPUT_LIMIT_EXCEEDED"
    );
    expect(new TextEncoder().encode(JSON.stringify(byteLimited)).byteLength)
      .toBeLessThanOrEqual(1_024);
  });
});
