import { describe, expect, it } from "vitest";

import {
  atlasGraphEdgeSchema,
  atlasGraphEntitySchema
} from "../../src/adapters/mcp/tool-schemas.js";

describe("MCP database graph schema parity", () => {
  it("accepts sanitized query entities and every database relation", () => {
    expect(atlasGraphEntitySchema.parse({
      id: "entity:query",
      lineageId: "lineage:query",
      snapshotId: "snapshot:test",
      kind: "query",
      name: "src/data.ts:4:query",
      attributes: {
        apiName: "query",
        path: "src/data.ts",
        startLine: 4,
        targetCount: 1
      }
    }).kind).toBe("query");

    for (const relation of [
      "references",
      "applies_to",
      "grants_on",
      "executes"
    ]) {
      expect(atlasGraphEdgeSchema.parse({
        id: `edge:${relation}`,
        source: "entity:source",
        target: "entity:target",
        relation,
        directed: true,
        evidence: [{
          kind: "resolved",
          confidence: "confirmed",
          extractorId: "fixture",
          extractorVersion: "1",
          revision: "revision",
          profile: "node:test",
          provenance: "static_source",
          validFrom: "2026-07-28T00:00:00.000Z",
          stale: false
        }]
      }).relation).toBe(relation);
    }
  });
});
