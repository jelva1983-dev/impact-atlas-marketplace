import { describe, expect, it } from "vitest";

import {
  createPostgresCatalog
} from "../../src/adapters/database/postgresql/postgres-catalog.js";
import {
  mapPostgresCatalog
} from "../../src/adapters/database/postgresql/postgres-catalog-mapper.js";
import {
  supabaseDatabaseAdapter
} from "../../src/adapters/database/postgresql/supabase-database-adapter.js";
import type { Evidence } from "../../src/core/domain/index.js";

const evidence: Evidence = {
  kind: "resolved",
  confidence: "confirmed",
  extractorId: "postgresql-catalog-fixture",
  extractorVersion: "0.1.0",
  revision: "revision",
  profile: "node:test",
  provenance: "replayed_schema",
  validFrom: "2026-07-28T00:00:00.000Z",
  stale: false
};

function prototypeCatalog(
  provenance: "source_intent" | "replayed_schema" | "live_introspection" =
    "replayed_schema"
) {
  return createPostgresCatalog({
    provenance,
    serverVersion: "17",
    databaseNameFingerprint: "sha256-database-fixture",
    objects: [
      {
        kind: "table",
        schema: "public",
        name: "accounts",
        owner: "app_owner",
        rowLevelSecurity: true,
        forceRowLevelSecurity: false,
        columns: [{
          name: "id",
          ordinal: 1,
          dataType: "uuid",
          nullable: false
        }],
        primaryKey: ["id"]
      },
      {
        kind: "policy",
        schema: "public",
        tableName: "accounts",
        name: "owners_read",
        command: "select",
        permissive: true,
        roles: ["authenticated"],
        usingExpressionHash: "policy-hash"
      },
      {
        kind: "grant",
        target: {
          kind: "table",
          schema: "public",
          name: "accounts"
        },
        grantee: "authenticated",
        grantor: "app_owner",
        privileges: ["SELECT"],
        grantable: false
      }
    ]
  });
}

describe("PostgreSQL neutral catalog mapping", () => {
  it("maps catalog objects and their security relationships", () => {
    const catalog = mapPostgresCatalog({
      catalog: prototypeCatalog(),
      layer: "replayed",
      context: {
        kind: "replay",
        formatVersion: 1,
        replayId: "replay-1",
        disposable: true,
        manifestId: "manifest-1",
        providerFingerprint: "provider-1",
        engineFingerprint: "postgresql-17-fixture",
        verification: "two_clean_runs",
        cleanup: "verified",
        workspace: {
          kind: "workspace",
          projectId: "project",
          revision: "revision",
          worktreeId: "worktree",
          overlayId: "overlay",
          profiles: ["node:test"]
        }
      },
      evidence: [evidence],
      generatedAt: "2026-07-28T00:00:00.000Z",
      engine: {
        version: "17",
        runtimeFingerprint: "postgresql-17-fixture"
      }
    });

    expect(catalog.adapter.family).toBe("postgresql");
    expect(catalog.coverage[0]?.status).toBe("partial");
    expect(new Set(catalog.objects.map((object) => object.kind))).toEqual(
      new Set(["grant", "policy", "table"])
    );
    expect(catalog.objects.find((object) =>
      object.kind === "policy"
    )?.references[0]?.relation).toBe("applies_to");
    expect(catalog.objects.find((object) =>
      object.kind === "grant"
    )?.references[0]?.relation).toBe("grants_on");
    expect(JSON.stringify(catalog)).not.toContain("databaseName");
  });

  it("keeps Supabase a PostgreSQL flavor without changing the IR", () => {
    const catalog = mapPostgresCatalog({
      catalog: prototypeCatalog("source_intent"),
      layer: "source_intent",
      context: {
        kind: "workspace",
        projectId: "project",
        revision: "revision",
        worktreeId: "worktree",
        overlayId: "overlay",
        profiles: ["node:test"]
      },
      evidence: [{ ...evidence, provenance: "static_source" }],
      generatedAt: "2026-07-28T00:00:00.000Z",
      adapter: supabaseDatabaseAdapter
    });

    expect(catalog.adapter).toMatchObject({
      family: "postgresql",
      dialect: "postgresql",
      flavor: "supabase"
    });
    expect(catalog.objects.some((object) => object.kind === "policy")).toBe(
      true
    );
    expect(new Map(catalog.capabilities.map((capability) => [
      capability.capabilityId,
      capability.status
    ]))).toEqual(new Map(
      supabaseDatabaseAdapter.capabilities.map((capability) => [
        capability.capabilityId,
        capability.status
      ])
    ));
  });

  it("keeps same-named policies and triggers distinct by owning relation", () => {
    const table = (name: string) => ({
      kind: "table" as const,
      schema: "public",
      name,
      owner: "app_owner",
      rowLevelSecurity: false,
      forceRowLevelSecurity: false,
      columns: [],
      primaryKey: []
    });
    const catalog = mapPostgresCatalog({
      catalog: createPostgresCatalog({
        provenance: "replayed_schema",
        serverVersion: "16",
        databaseNameFingerprint: "sha256-relation-scope-fixture",
        objects: [
          table("alpha"),
          table("beta"),
          {
            kind: "function",
            schema: "public",
            name: "touch_row",
            identityArguments: "fixture_arg",
            owner: "app_owner",
            resultType: "trigger",
            language: "plpgsql",
            volatility: "volatile",
            securityDefiner: false,
            bodyHash: "sha256-body"
          },
          ...["alpha", "beta"].flatMap((tableName) => [{
            kind: "policy" as const,
            schema: "public",
            tableName,
            name: "shared_access",
            command: "select" as const,
            permissive: true,
            roles: ["authenticated"],
            usingExpressionHash: "sha256-using"
          }, {
            kind: "trigger" as const,
            schema: "public",
            tableName,
            name: "shared_guard",
            timing: "before" as const,
            events: ["update" as const],
            functionSchema: "public",
            functionName: "touch_row",
            functionIdentityArguments: "fixture_arg",
            enabled: "origin" as const
          }])
        ]
      }),
      layer: "replayed",
      context: {
        kind: "replay",
        formatVersion: 1,
        replayId: "replay-relation-scope",
        disposable: true,
        manifestId: "manifest-relation-scope",
        providerFingerprint: "provider-relation-scope",
        engineFingerprint: "postgresql-16-fixture",
        verification: "two_clean_runs",
        cleanup: "verified",
        workspace: {
          kind: "workspace",
          projectId: "project",
          revision: "revision",
          worktreeId: "worktree",
          overlayId: "overlay",
          profiles: ["node:test"]
        }
      },
      evidence: [evidence],
      generatedAt: "2026-07-28T00:00:00.000Z",
      engine: {
        version: "16",
        runtimeFingerprint: "postgresql-16-fixture"
      }
    });
    const policies = catalog.objects.filter((object) =>
      object.kind === "policy"
    );
    const triggers = catalog.objects.filter((object) =>
      object.kind === "trigger"
    );

    expect(policies.map((object) => object.identity.namespace).sort())
      .toEqual([["public", "alpha"], ["public", "beta"]]);
    expect(new Set(policies.map((object) => object.identityKey)).size).toBe(2);
    expect(triggers.map((object) => object.identity.namespace).sort())
      .toEqual([["public", "alpha"], ["public", "beta"]]);
    expect(new Set(triggers.map((object) => object.identityKey)).size).toBe(2);
  });

  it("rejects catalog, layer, evidence, and freshness mismatches", () => {
    const base = {
      catalog: prototypeCatalog(),
      layer: "replayed" as const,
      context: {
        kind: "replay" as const,
        formatVersion: 1 as const,
        replayId: "replay-1",
        disposable: true as const,
        manifestId: "manifest-1",
        providerFingerprint: "provider-1",
        engineFingerprint: "postgresql-17-fixture",
        verification: "two_clean_runs" as const,
        cleanup: "verified" as const,
        workspace: {
          kind: "workspace" as const,
          projectId: "project",
          revision: "revision",
          worktreeId: "worktree",
          overlayId: "overlay",
          profiles: ["node:test"]
        }
      },
      evidence: [evidence],
      generatedAt: "2026-07-28T00:00:00.000Z",
      engine: {
        version: "17",
        runtimeFingerprint: "postgresql-17-fixture"
      }
    };

    expect(() => mapPostgresCatalog({
      ...base,
      catalog: prototypeCatalog("source_intent")
    })).toThrow(/requires replayed_schema catalog provenance/);
    expect(() => mapPostgresCatalog({
      ...base,
      evidence: [{ ...evidence, provenance: "static_source" }]
    })).toThrow(/requires current replayed_schema evidence/);
    expect(() => mapPostgresCatalog({
      ...base,
      evidence: [{ ...evidence, stale: true }]
    })).toThrow(/requires current replayed_schema evidence/);
    expect(() => mapPostgresCatalog({
      ...base,
      evidence: [{ ...evidence, revision: "another-revision" }]
    })).toThrow(/different workspace scope/);
    expect(() => mapPostgresCatalog({
      ...base,
      evidence: [{
        ...evidence,
        validFrom: "2026-07-29T00:00:00.000Z"
      }]
    })).toThrow(/not valid at catalog generation time/);
    expect(() => mapPostgresCatalog({
      ...base,
      engine: {
        version: "17",
        runtimeFingerprint: "another-runtime"
      }
    })).toThrow(/matching runtime fingerprint/);
  });

  it("binds live catalogs to the environment database fingerprint", () => {
    const liveEvidence = {
      ...evidence,
      provenance: "live_introspection" as const
    };
    const catalog = prototypeCatalog("live_introspection");

    expect(() => mapPostgresCatalog({
      catalog,
      layer: "live",
      context: {
        kind: "environment",
        environmentId: "production",
        endpointFingerprint: "sha256-endpoint",
        databaseNameFingerprint: "sha256-another-database",
        authorization: "explicit_read_only"
      },
      evidence: [liveEvidence],
      generatedAt: "2026-07-28T00:00:00.000Z"
    })).toThrow(/different database environment/);
  });
});
