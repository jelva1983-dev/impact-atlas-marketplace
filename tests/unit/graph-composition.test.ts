import { describe, expect, it } from "vitest";

import {
  AtlasEngine,
  analysisContextIdForDatabaseCatalogs,
  createAnalysisContextId,
  createDatabaseCatalog,
  GraphEdgeConflictError,
  GraphEntityConflictError,
  InMemoryGraphBuilder,
  semanticGraphSignature,
  SOURCE_ONLY_ANALYSIS_CONTEXT_ID
} from "../../src/core/index.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseProfiles } from "../../src/core/domain/profile.js";
import { extractTypeScriptFile } from "../../src/core/extraction/typescript-extractor.js";
import { discoverGitWorkspace } from "../../src/core/workspace/git-workspace.js";
import { buildTypeScriptGraph } from "../../src/core/application/typescript-graph-builder.js";
import { createAnalysisGraphBuilder } from "../../src/core/application/project-graph-assembler.js";
import { semanticGraphHash } from "../../src/core/graph/in-memory-graph.js";
import { sha256 } from "../../src/core/infrastructure/hash.js";

function repository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-context-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(
    path.join(root, "src", "entry.ts"),
    "export const entry = true;\n",
    "utf8"
  );
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "atlas@example.test"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Impact Atlas Tests"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "fixture"], {
    cwd: root,
    stdio: "ignore"
  });
  return root;
}

describe("composite graph and analysis context invariants", () => {
  it("hashes the canonical graph JSON exactly with stable ordering and Unicode evidence", () => {
    const builder = new InMemoryGraphBuilder("semantic-hash-fixture");
    const caller = builder.addEntity({ key: "caller", kind: "symbol", name: "Извикващ" });
    const first = builder.addEntity({ key: "first", kind: "symbol", name: "Първи" });
    const last = builder.addEntity({ key: "last", kind: "symbol", name: "Втори" });
    for (const target of [first, last]) {
      builder.addEdge({
        source: caller.id,
        target: target.id,
        relation: "calls",
        evidence: [{
          kind: "resolved", confidence: "confirmed", extractorId: "fixture",
          extractorVersion: "1", revision: "revision:fixture", profile: "node:development",
          provenance: "static_source", validFrom: "2026-12-04T00:00:00Z", stale: false,
          detail: "Наблюдавана стойност 🧪"
        }]
      });
    }

    const graph = builder.build();
    const expected = sha256(semanticGraphSignature(graph));
    expect(semanticGraphHash(graph)).toEqual(expected);
    expect(semanticGraphHash({
      ...graph,
      entities: [...graph.entities].reverse(),
      edges: [...graph.edges].reverse()
    })).toEqual(expected);
  });

  it("accepts identical entity facts and rejects conflicting contributors", () => {
    const builder = new InMemoryGraphBuilder("shared-snapshot");
    const first = builder.addEntity({
      key: "shared",
      kind: "database_object",
      name: "public.accounts",
      attributes: { dialect: "postgresql", objectKind: "table" }
    });
    const duplicate = builder.addEntity({
      key: "shared",
      kind: "database_object",
      name: "public.accounts",
      attributes: { objectKind: "table", dialect: "postgresql" }
    });

    expect(duplicate).toBe(first);
    expect(() =>
      builder.addEntity({
        key: "shared",
        kind: "database_object",
        name: "main.accounts",
        attributes: { dialect: "sqlite", objectKind: "table" }
      })
    ).toThrow(GraphEntityConflictError);
  });

  it("never silently conflates edge evidence across analysis layers", () => {
    const builder = new InMemoryGraphBuilder("evidence-snapshot");
    const source = builder.addEntity({
      key: "source",
      kind: "symbol",
      name: "query"
    });
    const target = builder.addEntity({
      key: "target",
      kind: "database_object",
      name: "public.accounts"
    });
    const baseEvidence = {
      kind: "resolved" as const,
      confidence: "confirmed" as const,
      extractorId: "database-linker",
      extractorVersion: "0.1.0",
      revision: "revision",
      profile: "node:test",
      provenance: "static_source" as const,
      validFrom: "2026-07-28T00:00:00.000Z",
      stale: false
    };
    builder.addEdge({
      source: source.id,
      target: target.id,
      relation: "reads",
      evidence: [baseEvidence]
    });
    expect(() =>
      builder.addEdge({
        source: source.id,
        target: target.id,
        relation: "reads",
        evidence: [{ ...baseEvidence, confidence: "may" }]
      })
    ).toThrow(GraphEdgeConflictError);

    builder.addEdge({
      source: source.id,
      target: target.id,
      relation: "reads",
      evidence: [{
        ...baseEvidence,
        provenance: "live_introspection",
        confidence: "observed"
      }]
    });
    expect(builder.build().edges).toHaveLength(2);
  });

  it("normalizes and freezes edge evidence independently of caller order", () => {
    const builder = new InMemoryGraphBuilder("ordered-evidence");
    const source = builder.addEntity({
      key: "source",
      kind: "symbol",
      name: "query"
    });
    const target = builder.addEntity({
      key: "target",
      kind: "database_object",
      name: "public.accounts"
    });
    const first = {
      kind: "resolved" as const,
      confidence: "confirmed" as const,
      extractorId: "z-extractor",
      extractorVersion: "0.1.0",
      revision: "revision",
      profile: "node:test",
      provenance: "static_source" as const,
      validFrom: "2026-07-28T00:00:00.000Z",
      stale: false
    };
    const second = { ...first, extractorId: "a-extractor" };
    const callerEvidence = [first, second];
    const edge = builder.addEdge({
      source: source.id,
      target: target.id,
      relation: "reads",
      evidence: callerEvidence
    });

    callerEvidence.reverse();
    expect(edge.evidence.map((item) => item.extractorId)).toEqual([
      "a-extractor",
      "z-extractor"
    ]);
    expect(Object.isFrozen(edge.evidence)).toBe(true);
    expect(Object.isFrozen(edge.evidence[0])).toBe(true);
  });

  it("deduplicates evidence, rejects evidence-free edges, and freezes graphs", () => {
    const builder = new InMemoryGraphBuilder("immutable-graph");
    const attributes = { path: "src/query.ts" };
    const source = builder.addEntity({
      key: "source",
      kind: "symbol",
      name: "query",
      attributes
    });
    const target = builder.addEntity({
      key: "target",
      kind: "database_object",
      name: "public.accounts"
    });
    const proof = {
      kind: "resolved" as const,
      confidence: "confirmed" as const,
      extractorId: "linker",
      extractorVersion: "1",
      revision: "revision",
      profile: "node:test",
      provenance: "static_source" as const,
      validFrom: "2026-07-28T00:00:00.000Z",
      stale: false
    };
    const edge = builder.addEdge({
      source: source.id,
      target: target.id,
      relation: "reads",
      evidence: [proof, proof]
    });
    attributes.path = "mutated";
    const graph = builder.build();

    expect(edge.evidence).toHaveLength(1);
    expect(source.attributes.path).toBe("src/query.ts");
    expect(Object.isFrozen(graph)).toBe(true);
    expect(Object.isFrozen(graph.entities)).toBe(true);
    expect(Object.isFrozen(graph.edges[0])).toBe(true);
    expect(() => builder.addEdge({
      source: source.id,
      target: target.id,
      relation: "reads",
      evidence: []
    })).toThrow(/require between 1 and 256/);
  });

  it("derives deterministic context IDs and separates graph snapshots", () => {
    const root = repository();
    try {
      const context = createAnalysisContextId({
        layers: ["live", "source_intent"],
        databaseContexts: ["environment:staging", "postgresql:17"]
      });
      const reordered = createAnalysisContextId({
        layers: ["source_intent", "live"],
        databaseContexts: ["postgresql:17", "environment:staging"]
      });
      expect(reordered).toBe(context);
      expect(() =>
        createAnalysisContextId({
          layers: ["invalid" as "live"],
          databaseContexts: []
        })
      ).toThrow("unsupported");
      expect(() =>
        createAnalysisContextId({
          layers: ["live"],
          databaseContexts: ["environment:\nsecret"]
        })
      ).toThrow("invalid");

      const source = new AtlasEngine().index(
        root,
        ["node:test"],
        "full"
      );
      const contextual = new AtlasEngine().index(
        root,
        ["node:test"],
        "full",
        context
      );

      expect(contextual.scope.analysisContextId).toBe(context);
      expect(contextual.graph.snapshotId).not.toBe(source.graph.snapshotId);
      expect(semanticGraphSignature(contextual.graph)).toBe(
        semanticGraphSignature(source.graph)
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects an injected builder from another analysis context", () => {
    const root = repository();
    try {
      const workspace = discoverGitWorkspace(root);
      const inputs = workspace.inputs.filter(
        (input) => input.state === "present"
      );
      const profiles = parseProfiles(["node:test"]);
      const facts = inputs.map(extractTypeScriptFile);
      const wrongBuilder = createAnalysisGraphBuilder(
        workspace,
        profiles,
        "db-context:wrong"
      );

      expect(() =>
        buildTypeScriptGraph(workspace, profiles, inputs, facts, {
          analysisContextId: "db-context:expected",
          builder: wrongBuilder
        })
      ).toThrow("different analysis context");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("publishes database facts into the same graph and keeps partial coverage incomplete", () => {
    const root = repository();
    try {
      writeFileSync(
        path.join(root, "schema.sql"),
        "create table accounts(id integer);",
        "utf8"
      );
      execFileSync("git", ["add", "schema.sql"], { cwd: root });
      execFileSync("git", ["commit", "-m", "schema"], {
        cwd: root,
        stdio: "ignore"
      });
      const workspace = discoverGitWorkspace(root);
      const sqlInput = workspace.inputs.find((input) =>
        input.path === "schema.sql"
      );
      if (sqlInput === undefined) {
        throw new Error("Missing SQL fixture input.");
      }
      const catalog = createDatabaseCatalog({
        layer: "source_intent",
        context: {
          kind: "workspace",
          projectId: workspace.identity.projectId,
          revision: workspace.identity.revision,
          worktreeId: workspace.identity.worktreeId,
          overlayId: workspace.identity.overlayId,
          profiles: ["node:test"]
        },
        adapter: {
          adapterId: "fixture.postgresql",
          adapterVersion: "1",
          family: "postgresql",
          dialect: "postgresql"
        },
        capabilities: [{
          capabilityId: "catalog.objects",
          status: "partial",
          reason: "Static fixture covers tables only."
        }],
        coverage: [{
          subject: "PostgreSQL source schema",
          status: "supported",
          extractorId: "fixture",
          extractorVersion: "1",
        }],
        diagnostics: [],
        objects: [{
          kind: "table",
          identity: { namespace: ["public"], name: "accounts" },
          attributes: {},
          references: [],
          evidence: [{
            kind: "extracted",
            confidence: "confirmed",
            extractorId: "fixture",
            extractorVersion: "1",
            revision: workspace.identity.revision,
            profile: "node:test",
            provenance: "static_source",
            validFrom: workspace.identity.generatedAt,
            stale: false,
            location: {
              path: sqlInput.path,
              startLine: 1,
              startColumn: 1
            }
          }]
        }],
        generatedAt: workspace.identity.generatedAt
      });
      const context = analysisContextIdForDatabaseCatalogs([catalog]);
      const result = new AtlasEngine().index(
        root,
        ["node:test"],
        "full",
        context,
        [catalog]
      );

      expect(result.graph.entities.some((entity) =>
        entity.kind === "database_object" &&
        entity.name === "public.accounts"
      )).toBe(true);
      expect(result.scope.skippedInputs.some((input) =>
        input.path === "schema.sql"
      )).toBe(false);
      expect(result.completeness.state).toBe("incomplete");
      expect(result.completeness.blockingReasons.some((reason) =>
        reason.code === "EXTRACTOR_PARTIAL" &&
        reason.subject === "database catalog object visibility"
      )).toBe(true);
      expect(() =>
        new AtlasEngine().index(
          root,
          ["node:test"],
          "full",
          SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
          [catalog]
        )
      ).toThrow(/do not match the requested analysis context/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
