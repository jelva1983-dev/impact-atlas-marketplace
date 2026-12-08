import { describe, expect, it } from "vitest";

import { traverseBoundedSimplePaths } from
  "../../src/core/application/bounded-graph-traversal.js";
import type { AnalysisScope, Evidence, GraphEntity } from
  "../../src/core/domain/index.js";
import { InMemoryGraphBuilder } from "../../src/core/graph/in-memory-graph.js";

const evidence = (confidence: Evidence["confidence"] = "confirmed") => [{
  kind: confidence === "confirmed" ? "resolved" as const : "inferred" as const,
  confidence,
  extractorId: "bounded-traversal-fixture",
  extractorVersion: "1.0.0",
  revision: "revision",
  profile: "node:test",
  provenance: "static_source" as const,
  validFrom: "2026-08-02T00:00:00.000Z",
  stale: false
}];

const scope: AnalysisScope = {
  projectId: "project",
  revision: "revision",
  worktreeId: "worktree",
  overlayId: "overlay",
  stagedOverlayId: "staged",
  unstagedOverlayId: "unstaged",
  overlayFreshness: "fresh",
  profiles: ["node:test"],
  extractors: [{
    extractorId: "bounded-traversal-fixture",
    extractorVersion: "1.0.0",
    subject: "fixture",
    status: "supported"
  }],
  parseFailures: [],
  skippedInputs: [],
  unknownRelations: 0,
  staleEvidence: 0,
  truncated: false,
  generatedAt: "2026-08-02T00:00:00.000Z"
};

function fixture() {
  const builder = new InMemoryGraphBuilder("bounded-traversal");
  const entities = new Map<string, GraphEntity>();
  const entity = (
    name: string,
    kind: GraphEntity["kind"] = "symbol",
    attributes: GraphEntity["attributes"] = {}
  ) => {
    const added = builder.addEntity({ key: name, kind, name, attributes });
    entities.set(name, added);
    return added;
  };
  const edge = (
    from: string,
    to: string,
    confidence: Evidence["confidence"] = "confirmed"
  ) => builder.addEdge({
    source: entities.get(from)!.id,
    target: entities.get(to)!.id,
    relation: confidence === "may" ? "may_call" : "calls",
    evidence: evidence(confidence)
  });
  return { builder, entities, entity, edge };
}

describe("bounded cycle-safe graph traversal", () => {
  it("explores each impacted entity once even when only one evidence path is requested", () => {
    const graph = fixture();
    for (const name of ["seed", "left", "right", "join", "one", "two", "leaf", "unrelated"]) graph.entity(name);
    graph.edge("left", "seed");
    graph.edge("right", "seed", "may");
    graph.edge("join", "left");
    graph.edge("join", "right");
    graph.edge("one", "join");
    graph.edge("two", "join");
    graph.edge("leaf", "two");
    const result = traverseBoundedSimplePaths(graph.builder.build(), scope, [graph.entities.get("seed")!.id],
      { direction: "reverse", maxDepth: 5, maxResults: 50, maxNodes: 20, maxPaths: 1, distinctEntities: true }
    );
    expect(result.reachedEntities).toContain(graph.entities.get("leaf")!.id);
    expect(result.reachedEntities).not.toContain(graph.entities.get("unrelated")!.id);
    expect(result.report.exploredPaths).toBe(7);
    expect(result.report.deepestPaths).toHaveLength(1);
    expect(result.report.deepestPaths?.[0]?.depth).toBe(4);
    expect(result.report.truncated).toBe(false);
  });

  it("reports deterministic deepest simple paths for linear depth 2/4/8/12", () => {
    for (const depth of [2, 4, 8, 12]) {
      const graph = fixture();
      for (let index = 0; index <= depth; index += 1) {
        graph.entity(`n${index}`);
        if (index > 0) graph.edge(`n${index - 1}`, `n${index}`);
      }
      const result = traverseBoundedSimplePaths(
        graph.builder.build(),
        scope,
        [graph.entities.get("n0")!.id],
        { direction: "forward", maxDepth: 12, maxResults: 100, maxNodes: 100, maxPaths: 10 }
      );
      expect(result.report.reachedDepth).toBe(depth);
      expect(result.report.deepestPaths?.[0]?.depth).toBe(depth);
      expect(result.report.deepestPaths?.[0]?.stopReason).toBe("terminal");
      expect(result.report.truncated).toBe(false);
    }
  });

  it("retains branches, diamonds, mixed certainty, and reverse direction", () => {
    const graph = fixture();
    for (const name of ["root", "left", "right", "join", "terminal"]) {
      graph.entity(name);
    }
    graph.edge("root", "left");
    graph.edge("root", "right", "may");
    graph.edge("left", "join");
    graph.edge("right", "join");
    graph.edge("join", "terminal");
    const built = graph.builder.build();
    const forward = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      { direction: "forward", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );
    const reverse = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("terminal")!.id],
      { direction: "reverse", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );
    expect(forward.report.deepestPaths).toHaveLength(2);
    expect(forward.traversedEdges.some((edge) =>
      edge.evidence[0]?.confidence === "may"
    )).toBe(true);
    expect(reverse.reachedEntities).toContain(graph.entities.get("root")!.id);
    expect(reverse.report.direction).toBe("reverse");
  });

  it("emits cycle and external-frontier receipts without duplicate paths", () => {
    const graph = fixture();
    graph.entity("a");
    graph.entity("b");
    graph.entity("external", "external_service");
    graph.edge("a", "b");
    graph.edge("b", "a");
    graph.edge("b", "external");
    const result = traverseBoundedSimplePaths(
      graph.builder.build(),
      scope,
      [graph.entities.get("a")!.id],
      { direction: "forward", maxDepth: 12, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );
    expect(result.report.cycles).toHaveLength(1);
    expect(result.report.frontiers?.map((item) => item.reason)).toEqual(
      expect.arrayContaining(["cycle", "external-frontier"])
    );
    expect(new Set(result.report.deepestPaths?.map((item) =>
      JSON.stringify(item)
    )).size).toBe(result.report.deepestPaths?.length);
  });

  it("distinguishes depth, node, and path bounds with continuation receipts", () => {
    const graph = fixture();
    for (const name of ["root", "a", "b", "c", "d"]) graph.entity(name);
    graph.edge("root", "a");
    graph.edge("root", "b");
    graph.edge("a", "c");
    graph.edge("b", "d");
    const built = graph.builder.build();
    const depth = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      { direction: "forward", maxDepth: 1, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );
    const nodes = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      { direction: "forward", maxDepth: 8, maxResults: 20, maxNodes: 2, maxPaths: 20 }
    );
    const paths = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      { direction: "forward", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 1 }
    );
    const results = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      { direction: "forward", maxDepth: 8, maxResults: 1, maxNodes: 20, maxPaths: 20 }
    );
    expect(depth.report.frontiers?.some((item) =>
      item.reason === "depth-limit" && item.continuation !== undefined
    )).toBe(true);
    expect(nodes.report.frontiers?.some((item) => item.reason === "node-limit"))
      .toBe(true);
    expect(nodes.report.frontiers?.filter((item) =>
      item.reason === "node-limit"
    ).every((item) => item.entityId !== graph.entities.get("root")!.id)).toBe(
      true
    );
    expect(paths.report.frontiers?.some((item) => item.reason === "path-limit"))
      .toBe(true);
    expect(results.report.frontiers?.some((item) =>
      item.reason === "result-limit" && item.continuation !== undefined
    )).toBe(true);
    expect(depth.report.status).toBe("incomplete");
    expect(nodes.report.truncated).toBe(true);
    expect(paths.report.truncated).toBe(true);
    expect(results.report.truncated).toBe(true);
  });

  it("returns every known pending frontier and deduplicated visited identity", () => {
    const graph = fixture();
    graph.entity("root");
    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      graph.entity(name);
      graph.edge("root", name);
    }
    const built = graph.builder.build();
    const options = {
      direction: "forward" as const,
      maxDepth: 8,
      maxResults: 2,
      maxNodes: 20,
      maxPaths: 20
    };
    const first = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      options
    );
    const second = traverseBoundedSimplePaths(
      built,
      scope,
      [graph.entities.get("root")!.id],
      options
    );

    expect(first).toEqual(second);
    expect(first.report.frontierCount).toBe(first.report.frontiers?.length);
    expect(first.report.frontiers?.filter((item) =>
      item.reason === "result-limit"
    )).toHaveLength(3);
    expect(first.report.currentDepth).toBe(
      Math.max(...first.report.frontiers!.map((item) => item.depth))
    );
    expect(first.report.visitedEntities).toEqual(
      [...new Set(first.report.visitedEntities)].sort()
    );
    expect(first.report.visitedNodes).toBe(
      first.report.visitedEntities?.length
    );
    expect(first.reachedEntities).toHaveLength(
      new Set(first.reachedEntities).size
    );
    expect(first.traversedEdges).toHaveLength(
      new Set(first.traversedEdges.map((edge) => edge.id)).size
    );
    expect(first.report.frontiers?.every((frontier) =>
      built.entities.some((entity) => entity.id === frontier.entityId)
    )).toBe(true);
  });

  it("reports profile-excluded dependencies instead of a false terminal", () => {
    const graph = fixture();
    graph.entity("root");
    graph.entity("production-only");
    graph.builder.addEdge({
      source: graph.entities.get("root")!.id,
      target: graph.entities.get("production-only")!.id,
      relation: "calls",
      evidence: [{ ...evidence()[0]!, profile: "node:production" }]
    });

    const result = traverseBoundedSimplePaths(
      graph.builder.build(),
      scope,
      [graph.entities.get("root")!.id],
      { direction: "forward", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );

    expect(result.report.frontiers).toEqual([
      expect.objectContaining({
        entityId: graph.entities.get("root")!.id,
        reason: "profile-excluded"
      })
    ]);
    expect(result.report.status).toBe("incomplete");
  });

  it("rejects a traversal start identity from another graph", () => {
    const local = fixture();
    local.entity("local");
    const foreign = fixture();
    foreign.entity("foreign");

    expect(() => traverseBoundedSimplePaths(
      local.builder.build(),
      scope,
      [foreign.entities.get("foreign")!.id],
      { direction: "reverse", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    )).toThrow("does not belong to this graph");
  });

  it("does not treat structural membership and publication as dependency flow", () => {
    const graph = fixture();
    graph.entity("module", "module");
    graph.entity("symbol");
    graph.entity("callee");
    graph.builder.addEdge({
      source: graph.entities.get("module")!.id,
      target: graph.entities.get("symbol")!.id,
      relation: "contains",
      evidence: evidence()
    });
    graph.builder.addEdge({
      source: graph.entities.get("symbol")!.id,
      target: graph.entities.get("module")!.id,
      relation: "exports",
      evidence: evidence()
    });
    graph.edge("symbol", "callee");
    const result = traverseBoundedSimplePaths(
      graph.builder.build(),
      scope,
      [graph.entities.get("symbol")!.id],
      { direction: "forward", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );
    expect(result.report.cycles).toHaveLength(0);
    expect(result.reachedEntities).toEqual([
      graph.entities.get("callee")!.id,
      graph.entities.get("symbol")!.id
    ].sort());

    const reverse = traverseBoundedSimplePaths(
      graph.builder.build(),
      scope,
      [graph.entities.get("symbol")!.id],
      { direction: "reverse", maxDepth: 8, maxResults: 20, maxNodes: 20, maxPaths: 20 }
    );
    expect(reverse.reachedEntities).toContain(graph.entities.get("module")!.id);
  });

  it("prioritizes direct test relevance inside a bounded reverse traversal", () => {
    const graph = fixture();
    graph.entity("changed", "module");
    graph.entity("direct-test", "test");
    for (let index = 0; index < 12; index += 1) {
      graph.entity(`consumer-${index}`);
      graph.builder.addEdge({
        source: graph.entities.get(`consumer-${index}`)!.id,
        target: graph.entities.get("changed")!.id,
        relation: "calls",
        evidence: evidence()
      });
    }
    graph.builder.addEdge({
      source: graph.entities.get("direct-test")!.id,
      target: graph.entities.get("changed")!.id,
      relation: "tests",
      evidence: evidence()
    });

    const result = traverseBoundedSimplePaths(
      graph.builder.build(),
      scope,
      [graph.entities.get("changed")!.id],
      { direction: "reverse", maxDepth: 2, maxResults: 2, maxNodes: 2, maxPaths: 2 }
    );
    expect(result.reachedEntities).toContain(graph.entities.get("direct-test")!.id);
  });

  it("is stable across entity and edge insertion order", () => {
    const build = (reverse: boolean) => {
      const graph = fixture();
      const names = reverse ? ["c", "b", "a"] : ["a", "b", "c"];
      for (const name of names) graph.entity(name);
      const pairs = reverse
        ? [["b", "c"], ["a", "b"]]
        : [["a", "b"], ["b", "c"]];
      for (const [from, to] of pairs) graph.edge(from!, to!);
      return { graph: graph.builder.build(), start: graph.entities.get("a")!.id };
    };
    const first = build(false);
    const second = build(true);
    const options = {
      direction: "forward" as const,
      maxDepth: 8,
      maxResults: 20,
      maxNodes: 20,
      maxPaths: 20
    };
    expect(traverseBoundedSimplePaths(first.graph, scope, [first.start], options))
      .toEqual(traverseBoundedSimplePaths(second.graph, scope, [second.start], options));
  });
});
