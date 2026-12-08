import { describe, expect, it } from "vitest";

import {
  builtInDatabaseAdapters,
  createBuiltInDatabaseAdapterRegistry,
  postgresqlDatabaseAdapter,
  sqliteDatabaseAdapter,
  supabaseDatabaseAdapter
} from "../../src/adapters/database/index.js";
import type { Evidence } from "../../src/core/domain/evidence.js";
import type {
  DatabaseDetectionStream
} from "../../src/core/database/database-adapter.js";

function callerEvidence(detail: string): Evidence {
  return {
    kind: "extracted",
    confidence: "confirmed",
    extractorId: "static-database-signal-extractor",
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

function stream(
  streamId: string,
  signals: readonly string[],
  evidence: readonly Evidence[] = [callerEvidence(streamId)],
  path?: string
): DatabaseDetectionStream {
  return {
    streamId,
    kind: "migration",
    contentHash: `sha256-${streamId}`,
    signals,
    evidence,
    ...(path === undefined ? {} : { path })
  };
}

function capabilityStatus(
  adapter: typeof postgresqlDatabaseAdapter,
  capabilityId: string
) {
  return adapter.capabilities.find((capability) =>
    capability.capabilityId === capabilityId
  )?.status;
}

describe("built-in database detection adapters", () => {
  it("registers only the three explicitly trusted built-in adapters", () => {
    expect(builtInDatabaseAdapters.map((registration) => [
      registration.trust,
      registration.adapter.identity.adapterId
    ])).toEqual([
      ["built_in", "impact-atlas.database.postgresql"],
      ["built_in", "impact-atlas.database.sqlite"],
      ["built_in", "impact-atlas.database.supabase"]
    ]);
    expect(createBuiltInDatabaseAdapterRegistry().list()).toHaveLength(3);
  });

  it("versions PostgreSQL-family adapters for enum/type lifecycle semantics", () => {
    expect(postgresqlDatabaseAdapter.identity.adapterVersion).toBe("0.2.0");
    expect(supabaseDatabaseAdapter.identity.adapterVersion).toBe("0.2.0");
    expect(sqliteDatabaseAdapter.identity.adapterVersion).toBe("0.1.0");
  });

  it("keeps generic SQL equally ambiguous between PostgreSQL and SQLite", async () => {
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream("generic", ["sql.generic"])
    ]);
    const resolution = result.streams[0];

    expect(resolution?.status).toBe("ambiguous");
    expect(resolution?.candidates.map((candidate) => [
      candidate.adapter.adapterId,
      candidate.confidence
    ])).toEqual([
      ["impact-atlas.database.postgresql", 0.65],
      ["impact-atlas.database.sqlite", 0.65]
    ]);
  });

  it.each([
    [
      "PostgreSQL",
      "postgresql.create_extension",
      "impact-atlas.database.postgresql"
    ],
    [
      "SQLite",
      "sqlite.without_rowid",
      "impact-atlas.database.sqlite"
    ],
    [
      "Supabase",
      "supabase.auth_uid",
      "impact-atlas.database.supabase"
    ]
  ])("selects %s only from a dialect-exclusive signal", async (
    _name,
    signal,
    expectedAdapterId
  ) => {
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream("exclusive", [signal])
    ]);
    const resolution = result.streams[0];

    expect(resolution?.status).toBe("selected");
    expect(
      resolution?.status === "selected"
        ? resolution.adapter.adapterId
        : undefined
    ).toBe(expectedAdapterId);
  });

  it("does not infer Supabase from paths or generic PostgreSQL compatibility", async () => {
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream(
        "supabase-looking-path",
        ["sql.generic"],
        [callerEvidence("Only generic SQL was extracted.")],
        "supabase/migrations/001.sql"
      )
    ]);
    const resolution = result.streams[0];

    expect(resolution?.status).toBe("ambiguous");
    expect(resolution?.candidates.some((candidate) =>
      candidate.adapter.adapterId === "impact-atlas.database.supabase"
    )).toBe(false);
  });

  it("uses an explicit flavor refinement for mixed Supabase/PostgreSQL syntax", async () => {
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream("supabase-postgresql", [
        "postgresql.create_extension",
        "supabase.auth_uid"
      ])
    ]);
    const resolution = result.streams[0];

    expect(resolution?.status).toBe("selected");
    expect(resolution?.status === "selected"
      ? resolution.adapter.adapterId
      : undefined).toBe("impact-atlas.database.supabase");
    expect(resolution?.candidates).toHaveLength(2);
  });

  it("stays ambiguous when a refined base competes with another dialect", async () => {
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream("mixed-three-way", [
        "postgresql.create_extension",
        "sqlite.pragma",
        "supabase.auth_uid"
      ])
    ]);

    expect(result.streams[0]?.status).toBe("ambiguous");
    expect(result.streams[0]?.candidates).toHaveLength(3);
  });

  it("preserves caller-created evidence instead of fabricating scope metadata", async () => {
    const supplied = callerEvidence("SQLite PRAGMA was statically extracted.");
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream("sqlite-evidence", ["sqlite.pragma"], [supplied])
    ]);
    const candidate = result.streams[0]?.candidates[0];

    expect(candidate?.evidence).toEqual([supplied]);
    expect(candidate?.evidence[0]?.revision).toBe("0123456789abcdef");
    expect(candidate?.evidence[0]?.profile).toBe("node:test");
    expect(candidate?.evidence[0]?.validFrom).toBe(
      "2026-07-28T00:00:00.000Z"
    );
  });

  it("refuses to turn raw static signals into evidence", async () => {
    const result = await createBuiltInDatabaseAdapterRegistry().detect([
      stream("no-evidence", ["postgresql.plpgsql"], [])
    ]);

    expect(result.streams[0]?.status).toBe("unknown");
    expect(result.streams[0]?.candidates).toEqual([]);
  });

  it("identifies Supabase as a PostgreSQL flavor with separate security capabilities", () => {
    expect(supabaseDatabaseAdapter.identity).toMatchObject({
      family: "postgresql",
      dialect: "postgresql",
      flavor: "supabase"
    });
    expect(capabilityStatus(
      supabaseDatabaseAdapter,
      "security.grants"
    )).toBe("partial");
    expect(capabilityStatus(
      supabaseDatabaseAdapter,
      "security.row_level"
    )).toBe("partial");
  });

  it.each([
    ["PostgreSQL", postgresqlDatabaseAdapter],
    ["SQLite", sqliteDatabaseAdapter],
    ["Supabase", supabaseDatabaseAdapter]
  ])("reports current implementation truth for %s", (_name, adapter) => {
    expect(capabilityStatus(adapter, "detection.static")).toBe("supported");
    expect(capabilityStatus(adapter, "migration.parse")).toBe("partial");
    expect(capabilityStatus(adapter, "migration.replay")).toBe("unsupported");
    expect(capabilityStatus(
      adapter,
      "catalog.live_introspection"
    )).toBe("unsupported");
  });
});
