import { describe, expect, it } from "vitest";

import {
  createDatabaseCatalog,
  type DatabaseCatalogInput
} from "../../src/core/database/index.js";

function input(attributes: unknown): DatabaseCatalogInput {
  return {
    layer: "source_intent",
    context: {
      kind: "workspace",
      projectId: "project",
      revision: "revision",
      worktreeId: "worktree",
      overlayId: "overlay",
      profiles: ["node:test"]
    },
    adapter: {
      adapterId: "fixture",
      adapterVersion: "1",
      family: "fixture",
      dialect: "fixture"
    },
    capabilities: [{
      capabilityId: "catalog.objects",
      status: "supported"
    }],
    coverage: [{
      subject: "catalog.objects",
      status: "supported",
      extractorId: "fixture",
      extractorVersion: "1"
    }],
    diagnostics: [],
    objects: [{
      kind: "table",
      identity: { namespace: ["main"], name: "items" },
      attributes: attributes as never,
      references: [],
      evidence: [{
        kind: "extracted",
        confidence: "confirmed",
        extractorId: "fixture",
        extractorVersion: "1",
        revision: "revision",
        profile: "node:test",
        provenance: "static_source",
        validFrom: "2026-07-28T00:00:00.000Z",
        stale: false
      }]
    }],
    generatedAt: "2026-07-28T00:00:00.000Z"
  };
}

describe("database catalog adversarial limits", () => {
  it("rejects excessively deep dialect-independent attributes", () => {
    let nested: unknown = "leaf";
    for (let index = 0; index < 70; index += 1) {
      nested = { nested };
    }

    expect(() => createDatabaseCatalog(input(nested))).toThrow(
      /JSON depth limit/
    );
  });

  it("rejects an excessive namespace before canonicalization", () => {
    const catalog = input({});
    const object = catalog.objects[0];
    if (object === undefined) {
      throw new Error("Missing fixture object.");
    }
    const oversized = {
      ...catalog,
      objects: [{
        ...object,
        identity: {
          ...object.identity,
          namespace: Array.from({ length: 65 }, (_, index) => `n${index}`)
        }
      }]
    };

    expect(() => createDatabaseCatalog(oversized)).toThrow(
      /namespace exceeds/
    );
  });
});
