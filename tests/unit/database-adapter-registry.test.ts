import { describe, expect, it } from "vitest";

import type { Evidence } from "../../src/core/domain/evidence.js";
import type {
  DatabaseAdapter,
  DatabaseDetectionClaim,
  DatabaseDetectionStream
} from "../../src/core/database/database-adapter.js";
import {
  DatabaseAdapterRegistry
} from "../../src/core/database/database-adapter-registry.js";
import {
  createDatabaseCatalog,
  databaseObjectIdentityKey,
  type DatabaseAdapterIdentity,
  type DatabaseCapability,
  type DatabaseCatalogInput,
  type DatabaseCatalogObjectInput
} from "../../src/core/database/database-ir.js";

function evidence(detail: string): Evidence {
  return {
    kind: "extracted",
    confidence: "confirmed",
    extractorId: "database-detection-test",
    extractorVersion: "0.1.0",
    revision: "0123456789abcdef",
    profile: "node:test",
    provenance: "static_source",
    validFrom: "2026-07-28T00:00:00.000Z",
    stale: false,
    detail
  };
}

const catalogCapability: DatabaseCapability = {
  capabilityId: "catalog.introspection",
  status: "supported"
};

function identity(
  adapterId: string,
  family: string,
  dialect: string,
  flavor?: string
): DatabaseAdapterIdentity {
  return {
    adapterId,
    adapterVersion: "0.1.0",
    family,
    dialect,
    ...(flavor === undefined ? {} : { flavor })
  };
}

function fakeAdapter(
  adapterIdentity: DatabaseAdapterIdentity,
  detector: (
    stream: DatabaseDetectionStream
  ) => DatabaseDetectionClaim | undefined
): DatabaseAdapter {
  return {
    identity: adapterIdentity,
    capabilities: [catalogCapability],
    detect: detector
  };
}

const postgresql = fakeAdapter(
  identity("postgresql.builtin", "postgresql", "postgresql-17", "community"),
  (stream) => {
    if (stream.signals.includes("postgresql")) {
      return {
        confidence: 0.98,
        evidence: stream.evidence,
        reason: "PostgreSQL-specific syntax was identified."
      };
    }
    if (stream.signals.includes("generic-sql")) {
      return {
        confidence: 0.7,
        evidence: stream.evidence,
        reason: "Generic SQL is compatible with PostgreSQL."
      };
    }
    return undefined;
  }
);

const sqlite = fakeAdapter(
  identity("sqlite.builtin", "sqlite", "sqlite-3"),
  (stream) => {
    if (stream.signals.includes("sqlite")) {
      return {
        confidence: 0.97,
        evidence: stream.evidence,
        reason: "SQLite-specific syntax was identified."
      };
    }
    if (stream.signals.includes("generic-sql")) {
      return {
        confidence: 0.7,
        evidence: stream.evidence,
        reason: "Generic SQL is compatible with SQLite."
      };
    }
    return undefined;
  }
);

function stream(
  streamId: string,
  signals: readonly string[]
): DatabaseDetectionStream {
  return {
    streamId,
    kind: "migration",
    contentHash: `hash-${streamId}`,
    signals,
    evidence: [evidence(`Caller evidence for ${streamId}.`)]
  };
}

function registry(...adapters: readonly DatabaseAdapter[]) {
  return new DatabaseAdapterRegistry(
    adapters.map((adapter) => ({ trust: "built_in" as const, adapter }))
  );
}

function workspaceCatalogInput(
  adapter: DatabaseAdapterIdentity,
  objects: readonly DatabaseCatalogObjectInput[]
): Extract<DatabaseCatalogInput, { readonly layer: "source_intent" }> {
  return {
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
    capabilities: [
      catalogCapability,
      {
        capabilityId: "security.row_level",
        status: adapter.family === "postgresql" ? "supported" : "not_applicable",
        ...(adapter.family === "postgresql"
          ? {}
          : { reason: "SQLite has no PostgreSQL-style row-level security." })
      }
    ],
    coverage: [{
      subject: "database.catalog",
      status: "supported",
      extractorId: adapter.adapterId,
      extractorVersion: adapter.adapterVersion
    }],
    diagnostics: [],
    objects,
    generatedAt: "2026-07-28T00:00:00.000Z"
  };
}

function tableObject(
  name: string,
  dialectDetail: DatabaseCatalogObjectInput["dialectDetail"]
): DatabaseCatalogObjectInput {
  return {
    kind: "table",
    identity: { namespace: ["main"], name },
    attributes: {
      columns: 2,
      writable: true
    },
    references: [],
    evidence: [evidence(`Catalog table ${name}.`)],
    ...(dialectDetail === undefined ? {} : { dialectDetail })
  };
}

describe("vendor-neutral database IR", () => {
  it("creates deterministic catalogs independent of input and key order", () => {
    const firstObject = tableObject("a.b", {
      rowLevelSecurity: true,
      owner: "app_owner"
    });
    const secondObject: DatabaseCatalogObjectInput = {
      ...tableObject("accounts", {
        owner: "app_owner",
        rowLevelSecurity: true
      }),
      attributes: {
        writable: true,
        columns: 2
      }
    };
    const first = createDatabaseCatalog(
      workspaceCatalogInput(postgresql.identity, [firstObject, secondObject])
    );
    const second = createDatabaseCatalog(
      workspaceCatalogInput(postgresql.identity, [secondObject, firstObject])
    );

    expect(first).toEqual(second);
    expect(first.contentId).toMatch(/^dbcontent:/);
    expect(first.objects.map((object) => object.identityKey)).toEqual(
      [...first.objects.map((object) => object.identityKey)].sort()
    );
  });

  it("keeps catalog identity independent of generation timestamps", () => {
    const input = workspaceCatalogInput(
      postgresql.identity,
      [tableObject("accounts", { rowLevelSecurity: true })]
    );
    const first = createDatabaseCatalog(input);
    const second = createDatabaseCatalog({
      ...input,
      generatedAt: "2026-07-29T00:00:00.000Z",
      objects: input.objects.map((object) => ({
        ...object,
        evidence: object.evidence.map((item) => ({
          ...item,
          validFrom: "2026-07-29T00:00:00.000Z"
        }))
      }))
    });

    expect(second.id).toBe(first.id);
    expect(second.contentId).toBe(first.contentId);
    expect(second.generatedAt).not.toBe(first.generatedAt);
  });

  it("uses unambiguous structured identity for quoted separator characters", () => {
    const dottedName = databaseObjectIdentityKey({
      family: "postgresql",
      dialect: "postgresql-17",
      kind: "table",
      identity: { namespace: ["a"], name: "b.c" }
    });
    const dottedNamespace = databaseObjectIdentityKey({
      family: "postgresql",
      dialect: "postgresql-17",
      kind: "table",
      identity: { namespace: ["a.b"], name: "c" }
    });

    expect(dottedName).not.toBe(dottedNamespace);
  });

  it("keeps PostgreSQL detail while SQLite reports it as not applicable", () => {
    const postgresCatalog = createDatabaseCatalog(workspaceCatalogInput(
      postgresql.identity,
      [tableObject("accounts", { rowLevelSecurity: true })]
    ));
    const sqliteCatalog = createDatabaseCatalog(workspaceCatalogInput(
      sqlite.identity,
      [tableObject("accounts", {
        strict: true,
        withoutRowId: false,
        typeAffinity: "TEXT"
      })]
    ));

    expect(postgresCatalog.adapter.family).toBe("postgresql");
    expect(postgresCatalog.objects[0]?.dialectDetail).toEqual({
      rowLevelSecurity: true
    });
    expect(sqliteCatalog.adapter.family).toBe("sqlite");
    expect(sqliteCatalog.capabilities.find((capability) =>
      capability.capabilityId === "security.row_level"
    )?.status).toBe("not_applicable");
    expect(sqliteCatalog.objects[0]?.dialectDetail).toEqual({
      strict: true,
      typeAffinity: "TEXT",
      withoutRowId: false
    });
  });

  it("supports open family and dialect IDs without changing the IR", () => {
    const custom = identity(
      "cockroach.builtin",
      "cockroachdb",
      "cockroachdb-25",
      "serverless"
    );
    const catalog = createDatabaseCatalog(
      workspaceCatalogInput(custom, [tableObject("ledger", { regional: true })])
    );

    expect(catalog.adapter).toEqual(custom);
  });

  it("snapshots and freezes adapter-owned input values", () => {
    const attributes = { columns: 2, writable: true };
    const object = {
      ...tableObject("accounts", undefined),
      attributes
    };
    const catalog = createDatabaseCatalog(
      workspaceCatalogInput(postgresql.identity, [object])
    );
    attributes.columns = 99;

    expect(catalog.objects[0]?.attributes.columns).toBe(2);
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.objects[0]?.attributes)).toBe(true);
  });

  it("requires reasons for incomplete or inapplicable capabilities", () => {
    const input = workspaceCatalogInput(postgresql.identity, []);
    expect(() => createDatabaseCatalog({
      ...input,
      capabilities: [{
        capabilityId: "security.roles",
        status: "partial"
      }]
    })).toThrow(/requires a reason/);
  });

  it("preserves distinct workspace, replay, live, and observed contexts", () => {
    const base = workspaceCatalogInput(postgresql.identity, []);
    const workspace = createDatabaseCatalog(base);
    const replay = createDatabaseCatalog({
      ...base,
      layer: "replayed",
      engine: {
        version: "17",
        runtimeFingerprint: "postgres-17-container"
      },
      context: {
        kind: "replay",
        formatVersion: 1,
        replayId: "replay-1",
        disposable: true,
        manifestId: "manifest-1",
        providerFingerprint: "provider-1",
        engineFingerprint: "postgres-17-container",
        verification: "two_clean_runs",
        cleanup: "verified",
        workspace: base.context
      }
    });
    const environment = {
      kind: "environment" as const,
      environmentId: "staging",
      endpointFingerprint: "endpoint-hash",
      databaseNameFingerprint: "database-hash",
      authorization: "explicit_read_only" as const
    };
    const live = createDatabaseCatalog({
      ...base,
      layer: "live",
      context: environment
    });
    const observed = createDatabaseCatalog({
      ...base,
      layer: "observed",
      context: {
        kind: "observation",
        environment,
        sourceId: "otel-import-1",
        windowStart: "2026-07-27T00:00:00.000Z",
        windowEnd: "2026-07-28T00:00:00.000Z"
      }
    });

    expect([
      workspace.context.kind,
      replay.context.kind,
      live.context.kind,
      observed.context.kind
    ]).toEqual(["workspace", "replay", "environment", "observation"]);
    expect(new Set([
      workspace.id, replay.id, live.id, observed.id
    ]).size).toBe(4);
    expect(replay.contentId).not.toBe(workspace.contentId);
    expect(new Set([
      workspace.contentId,
      live.contentId,
      observed.contentId
    ]).size).toBe(1);
  });
});

describe("DatabaseAdapterRegistry", () => {
  it("rejects duplicate built-in adapter IDs", () => {
    const duplicate = fakeAdapter(
      { ...sqlite.identity, family: "another-family" },
      () => undefined
    );

    expect(() => registry(sqlite, duplicate)).toThrow(
      /Duplicate database adapter ID/
    );
  });

  it("selects PostgreSQL and SQLite independently per stream", async () => {
    const result = await registry(sqlite, postgresql).detect([
      stream("sqlite-migration", ["sqlite"]),
      stream("postgres-migration", ["postgresql"])
    ]);

    expect(result.streams.map((resolution) => [
      resolution.streamId,
      resolution.status,
      resolution.status === "selected"
        ? resolution.adapter.adapterId
        : undefined
    ])).toEqual([
      ["postgres-migration", "selected", "postgresql.builtin"],
      ["sqlite-migration", "selected", "sqlite.builtin"]
    ]);
  });

  it("reports ambiguous generic migrations and never guesses", async () => {
    const result = await registry(postgresql, sqlite).detect([
      stream("generic", ["generic-sql"])
    ]);

    expect(result.streams[0]?.status).toBe("ambiguous");
    expect(result.streams[0]?.candidates.map((candidate) =>
      candidate.adapter.adapterId
    )).toEqual(["postgresql.builtin", "sqlite.builtin"]);
  });

  it("gives explicit selection precedence over automatic confidence", async () => {
    const result = await registry(postgresql, sqlite).detect(
      [stream("specific", ["postgresql"])],
      {
        explicitSelections: [{
          streamId: "specific",
          adapterId: "sqlite.builtin",
          reason: "Repository configuration explicitly selects SQLite."
        }]
      }
    );
    const resolution = result.streams[0];

    expect(resolution?.status).toBe("selected");
    expect(resolution?.status === "selected" &&
      resolution.source).toBe("explicit");
    expect(resolution?.status === "selected" &&
      resolution.adapter.adapterId).toBe("sqlite.builtin");
  });

  it("reports unknown streams when no evidence clears the threshold", async () => {
    const weak = fakeAdapter(
      identity("weak.builtin", "example", "example-sql"),
      (input) => ({
        confidence: 0.2,
        evidence: input.evidence,
        reason: "Weak filename hint."
      })
    );
    const result = await registry(weak).detect([stream("unknown", [])]);

    expect(result.streams[0]?.status).toBe("unknown");
    expect(result.streams[0]?.candidates).toHaveLength(1);
  });

  it("isolates failed detectors and records deterministic diagnostics", async () => {
    const failing = fakeAdapter(
      identity("failing.builtin", "broken", "broken-sql"),
      () => {
        throw new Error("Detector fixture failed.");
      }
    );
    const result = await registry(failing, sqlite).detect([
      stream("sqlite", ["sqlite"])
    ]);

    expect(result.streams[0]?.status).toBe("selected");
    expect(result.failures).toEqual([{
      streamId: "sqlite",
      adapterId: "failing.builtin",
      message: "Adapter detection failed."
    }]);
  });

  it("rejects evidence-free automatic claims", async () => {
    const unsupported = fakeAdapter(
      identity("unsafe.builtin", "unsafe", "unsafe-sql"),
      () => ({
        confidence: 1,
        evidence: [],
        reason: "Unsupported assertion without evidence."
      })
    );
    const result = await registry(unsupported).detect([
      stream("claim", ["unsafe"])
    ]);

    expect(result.streams[0]?.status).toBe("unknown");
    expect(result.failures[0]?.message).toBe("Adapter detection failed.");
  });
});
