import { describe, expect, it } from "vitest";

import {
  InMemoryGraphBuilder,
  discoverCalibrationModules,
  type DependencyEdge,
  type Evidence,
  type GitWorkspaceSnapshot,
  type GraphEntity,
  type ProjectGraph,
  type SnapshotId
} from "../../src/core/index.js";

const PROFILE = "node:test";
const REVISION = "revision:containment";
const POLICY = "ORIGIN_BOUND_ONE_CONTINUATION_IMPORTED_SYMBOL_WINDOW_V1";

type EdgeInput = Parameters<InMemoryGraphBuilder["addEdge"]>[0];

interface EvidenceOptions {
  readonly line?: number | null;
  readonly profile?: string;
  readonly revision?: string;
  readonly stale?: boolean;
  readonly kind?: Evidence["kind"];
  readonly confidence?: Evidence["confidence"];
  readonly provenance?: Evidence["provenance"];
  readonly duplicates?: number;
}

interface ScenarioOptions {
  readonly mode?: "direct" | "one" | "over" | "cycle";
  readonly binding?: EvidenceOptions;
  readonly origin?: EvidenceOptions;
  readonly continuationLine?: number;
  readonly exportLine?: number;
  readonly secondDefinition?: boolean;
  readonly secondOrigin?: boolean;
  readonly callRelation?: "calls" | "may_call" | "observed_call" | "references";
  readonly alternatives?: number;
  readonly reverseInsertion?: boolean;
}

interface Scenario {
  readonly graph: ProjectGraph;
  readonly workspace: GitWorkspaceSnapshot;
  readonly target: GraphEntity;
  readonly localSource: GraphEntity;
}

function sourceEvidence(options: EvidenceOptions = {}): readonly Evidence[] {
  const line = options.line === undefined ? 1 : options.line;
  const value: Evidence = {
    kind: options.kind ?? "resolved",
    confidence: options.confidence ?? "confirmed",
    extractorId: "generic-containment-fixture",
    extractorVersion: "1",
    revision: options.revision ?? REVISION,
    profile: options.profile ?? PROFILE,
    provenance: options.provenance ?? "static_source",
    validFrom: "2026-08-08T00:00:00.000Z",
    stale: options.stale ?? false,
    ...(line === null ? {} : {
      location: {
        path: "src/generic.ts",
        startLine: line,
        startColumn: 1,
        endLine: line,
        endColumn: 8
      }
    })
  };
  return Object.freeze(Array.from(
    { length: options.duplicates ?? 1 },
    () => Object.freeze({ ...value })
  ));
}

function workspace(): GitWorkspaceSnapshot {
  return {
    identity: {
      projectId: "project:containment",
      revision: REVISION,
      worktreeId: "worktree:containment",
      overlayId: "overlay:containment",
      stagedOverlayId: "staged:containment",
      unstagedOverlayId: "unstaged:containment",
      root: "C:/generic-containment-fixture",
      generatedAt: "2026-08-08T00:00:00.000Z"
    },
    inputs: [],
    excludedInputs: [],
    status: [],
    corpusAdmission: {
      policyVersion: "workspace-inputs-v3",
      reAdmittedDependencyStorePrefixes: []
    }
  };
}

function scenario(options: ScenarioOptions = {}): Scenario {
  const mode = options.mode ?? "direct";
  const builder = new InMemoryGraphBuilder("generic-import-containment-fixture");
  const routePath = "src/app/api/alpha/route.ts";
  const route = builder.addEntity({
    key: "route:alpha",
    kind: "route",
    name: "GET /api/alpha",
    attributes: {
      internalTemplate: "/api/alpha",
      path: routePath,
      entryKind: "nextjs_route_method"
    }
  });
  const sourceModule = builder.addEntity({
    key: "module:source",
    kind: "module",
    name: routePath,
    attributes: { path: routePath }
  });
  const localSource = builder.addEntity({
    key: "symbol:source",
    kind: "symbol",
    name: "sourceHandler",
    attributes: { path: routePath, exported: true }
  });
  const origin = mode === "direct"
    ? undefined
    : builder.addEntity({
        key: "module:origin",
        kind: "module",
        name: "src/origin.ts",
        attributes: { path: "src/origin.ts" }
      });
  const definingModule = mode === "cycle"
    ? sourceModule
    : builder.addEntity({
        key: "module:defining",
        kind: "module",
        name: "src/defining.ts",
        attributes: { path: "src/defining.ts" }
      });
  const target = builder.addEntity({
    key: "symbol:target",
    kind: "symbol",
    name: "boundedTarget",
    attributes: { path: definingModule.attributes.path!, exported: true }
  });
  const middle = mode === "over"
    ? builder.addEntity({
        key: "module:middle",
        kind: "module",
        name: "src/middle.ts",
        attributes: { path: "src/middle.ts" }
      })
    : undefined;
  const directOrigin = mode === "direct" ? definingModule : origin!;
  const edges: EdgeInput[] = [
    { source: localSource.id, target: route.id, relation: "exposes", evidence: sourceEvidence({ line: 2 }) },
    { source: sourceModule.id, target: localSource.id, relation: "contains", evidence: sourceEvidence({ line: 3 }) },
    { source: definingModule.id, target: target.id, relation: "contains", evidence: sourceEvidence({ line: 40 }) }
  ];
  const bindingOptions = options.binding ?? { line: 10 };
  const originOptions = options.origin ?? { line: 10 };
  if ((options.alternatives ?? 0) > 0) {
    const bindingEvidence = Array.from({ length: options.alternatives! }, (_, index) =>
      sourceEvidence({ ...bindingOptions, line: 100 + index })[0]!
    );
    const originEvidence = Array.from({ length: options.alternatives! }, (_, index) =>
      sourceEvidence({ ...originOptions, line: 100 + index })[0]!
    );
    edges.push(
      { source: sourceModule.id, target: target.id, relation: "imports", evidence: bindingEvidence },
      { source: sourceModule.id, target: directOrigin.id, relation: "imports", evidence: originEvidence }
    );
  } else {
    edges.push(
      { source: sourceModule.id, target: target.id, relation: "imports", evidence: sourceEvidence(bindingOptions) },
      { source: sourceModule.id, target: directOrigin.id, relation: "imports", evidence: sourceEvidence(originOptions) }
    );
  }
  edges.push({
    source: localSource.id,
    target: target.id,
    relation: options.callRelation ?? "calls",
    evidence: sourceEvidence({ line: 20 })
  });
  if (mode === "one" || mode === "cycle") {
    edges.push(
      {
        source: origin!.id,
        target: target.id,
        relation: "imports",
        evidence: sourceEvidence({ line: options.continuationLine ?? 30 })
      },
      {
        source: origin!.id,
        target: definingModule.id,
        relation: "imports",
        evidence: sourceEvidence({ line: options.continuationLine ?? 30 })
      },
      {
        source: target.id,
        target: origin!.id,
        relation: "exports",
        evidence: sourceEvidence({ line: options.exportLine ?? 30 })
      }
    );
  }
  if (mode === "over") {
    edges.push(
      { source: origin!.id, target: target.id, relation: "imports", evidence: sourceEvidence({ line: 30 }) },
      { source: origin!.id, target: middle!.id, relation: "imports", evidence: sourceEvidence({ line: 30 }) },
      { source: target.id, target: origin!.id, relation: "exports", evidence: sourceEvidence({ line: 30 }) },
      { source: middle!.id, target: target.id, relation: "imports", evidence: sourceEvidence({ line: 31 }) },
      { source: middle!.id, target: definingModule.id, relation: "imports", evidence: sourceEvidence({ line: 31 }) },
      { source: target.id, target: middle!.id, relation: "exports", evidence: sourceEvidence({ line: 31 }) }
    );
  }
  if (options.secondDefinition === true) {
    const second = builder.addEntity({
      key: "module:defining-second",
      kind: "module",
      name: "src/defining.ts",
      attributes: { path: "src/defining.ts" }
    });
    edges.push({ source: second.id, target: target.id, relation: "contains", evidence: sourceEvidence({ line: 41 }) });
  }
  if (options.secondOrigin === true) {
    const second = builder.addEntity({
      key: "module:origin-second",
      kind: "module",
      name: "src/origin-second.ts",
      attributes: { path: "src/origin-second.ts" }
    });
    edges.push({ source: sourceModule.id, target: second.id, relation: "imports", evidence: sourceEvidence(originOptions) });
  }
  for (const edge of options.reverseInsertion === true ? [...edges].reverse() : edges) {
    builder.addEdge(edge);
  }
  return { graph: builder.build(), workspace: workspace(), target, localSource };
}

function discovery(value: Scenario) {
  return discoverCalibrationModules(value.graph, value.workspace, PROFILE);
}

function targetScore(value: ReturnType<typeof discovery>, target: GraphEntity): number | undefined {
  return [...(value.scoreByEntity.get(target.id)?.values() ?? [])][0]?.score;
}

function policyEvidence(value: ReturnType<typeof discovery>, target: GraphEntity) {
  return value.membershipEvidence.filter((item) =>
    item.sourceEntityId === target.id && item.explanation.includes(POLICY)
  );
}

function semanticProjection(value: ReturnType<typeof discovery>, target: GraphEntity): string {
  return JSON.stringify({
    modules: value.modules,
    membership: value.memberships.find((item) => item.entityId === target.id),
    evidence: policyEvidence(value, target),
    truncated: value.truncated
  });
}

describe("bounded imported-symbol containment", () => {
  it("admits exact direct origin and a static imported call without changing score 80", () => {
    const fixture = scenario();
    const result = discovery(fixture);
    expect(targetScore(result, fixture.target)).toBe(80);
    expect(result.memberships.find((item) => item.entityId === fixture.target.id)).toMatchObject({
      classification: "core",
      moduleIds: [expect.any(String)]
    });
    expect(policyEvidence(result, fixture.target).map((item) => item.category)).toEqual(
      expect.arrayContaining(["call", "exact_import"])
    );
    expect(policyEvidence(result, fixture.target).every((item) =>
      !item.explanation.includes("src/") && item.confidence === "confirmed"
    )).toBe(true);
  });

  it("admits exactly one location-corroborated continuation deterministically", () => {
    const ordinaryFixture = scenario({ mode: "one" });
    const repeated = discovery(ordinaryFixture);
    const ordinary = discovery(ordinaryFixture);
    const reversedFixture = scenario({ mode: "one", reverseInsertion: true });
    const reversed = discovery(reversedFixture);
    expect(targetScore(ordinary, ordinaryFixture.target)).toBe(80);
    expect(policyEvidence(ordinary, ordinaryFixture.target).every((item) =>
      item.explanation.includes("continuation=1")
    )).toBe(true);
    expect(semanticProjection(ordinary, ordinaryFixture.target)).toBe(
      semanticProjection(repeated, ordinaryFixture.target)
    );
    expect(semanticProjection(ordinary, ordinaryFixture.target)).toBe(
      semanticProjection(reversed, reversedFixture.target)
    );
  });

  it("rejects over-bound call, flattened import, and reverse export shortcuts", () => {
    const fixture = scenario({ mode: "over" });
    const result = discovery(fixture);
    expect(result.memberships.find((item) => item.entityId === fixture.target.id)).toMatchObject({
      classification: "unclassified",
      moduleIds: []
    });
    expect(targetScore(result, fixture.target)).toBeUndefined();
    expect(policyEvidence(result, fixture.target)).toEqual([]);
  });

  it("fails closed for missing or mismatched locations and ambiguous origins/definitions", () => {
    const cases: readonly [string, Scenario][] = [
      ["missing binding location", scenario({ mode: "one", binding: { line: null } })],
      ["mismatched L0", scenario({ mode: "one", binding: { line: 10 }, origin: { line: 11 } })],
      ["mismatched L1", scenario({ mode: "one", continuationLine: 30, exportLine: 31 })],
      ["multiple defining modules", scenario({ mode: "one", secondDefinition: true })],
      ["multiple origins", scenario({ mode: "one", secondOrigin: true })]
    ];
    for (const [label, fixture] of cases) {
      const result = discovery(fixture);
      expect(policyEvidence(result, fixture.target), label).toEqual([]);
      expect(targetScore(result, fixture.target), label).not.toBe(80);
    }
  });

  it("enforces freshness, generation, revision, profile, confidence, kind, and provenance", () => {
    const cases: readonly [string, Scenario][] = [
      ["stale", scenario({ mode: "one", binding: { line: 10, stale: true } })],
      ["wrong revision", scenario({ mode: "one", binding: { line: 10, revision: "revision:old" } })],
      ["wrong profile", scenario({ mode: "one", binding: { line: 10, profile: "node:production" } })],
      ["non-confirmed", scenario({ mode: "one", binding: { line: 10, confidence: "may" } })],
      ["non-resolved", scenario({ mode: "one", binding: { line: 10, kind: "inferred" } })],
      ["non-static provenance", scenario({ mode: "one", binding: { line: 10, provenance: "inference" } })]
    ];
    for (const [label, fixture] of cases) {
      const result = discovery(fixture);
      expect(policyEvidence(result, fixture.target), label).toEqual([]);
      expect(targetScore(result, fixture.target), label).not.toBe(80);
    }

    const wrongGeneration = scenario({ mode: "one" });
    const wrongSnapshot = "snapshot:old" as SnapshotId;
    const graph: ProjectGraph = {
      ...wrongGeneration.graph,
      entities: wrongGeneration.graph.entities.map((item) =>
        item.id === wrongGeneration.target.id ? { ...item, snapshotId: wrongSnapshot } : item
      )
    };
    const result = discovery({ ...wrongGeneration, graph });
    expect(policyEvidence(result, wrongGeneration.target)).toEqual([]);
    expect(targetScore(result, wrongGeneration.target)).not.toBe(80);
  });

  it("rejects may_call, observed_call, references, cycles, and repeated proof roles", () => {
    for (const relation of ["may_call", "observed_call", "references"] as const) {
      const fixture = scenario({ callRelation: relation });
      const result = discovery(fixture);
      const forbiddenCategory = relation === "references" ? "outbound_dependency" : "call";
      expect(policyEvidence(result, fixture.target).filter((item) =>
        item.category === forbiddenCategory
      ), relation).toEqual([]);
      expect(targetScore(result, fixture.target), relation).toBe(80);
    }
    const cycle = scenario({ mode: "cycle" });
    const cycleResult = discovery(cycle);
    expect(policyEvidence(cycleResult, cycle.target)).toEqual([]);
  });

  it("deduplicates proof paths and fails closed above eight alternatives", () => {
    const duplicate = scenario({
      mode: "one",
      binding: { line: 10, duplicates: 4 },
      origin: { line: 10, duplicates: 4 }
    });
    const duplicateResult = discovery(duplicate);
    expect(targetScore(duplicateResult, duplicate.target)).toBe(80);
    expect(new Set(policyEvidence(duplicateResult, duplicate.target).map((item) =>
      item.evidenceId
    )).size).toBe(policyEvidence(duplicateResult, duplicate.target).length);

    const exhausted = scenario({ alternatives: 9 });
    const exhaustedResult = discovery(exhausted);
    expect(exhaustedResult.truncated).toBe(true);
    expect(targetScore(exhaustedResult, exhausted.target)).not.toBe(80);
    expect(policyEvidence(exhaustedResult, exhausted.target)).toEqual([]);
  });

  it("bounds the proof cache at 2,048 keys and marks exhaustion truncated", () => {
    const builder = new InMemoryGraphBuilder("generic-containment-cache-bound");
    const targets: GraphEntity[] = [];
    const edges: EdgeInput[] = [];
    for (let group = 0; group < 12; group += 1) {
      const sourcePath = `src/app/api/group-${group}/route.ts`;
      const route = builder.addEntity({
        key: `route:${group}`,
        kind: "route",
        name: `GET /api/group-${group}`,
        attributes: {
          internalTemplate: `/api/group-${group}`,
          path: sourcePath,
          entryKind: "nextjs_route_method"
        }
      });
      const source = builder.addEntity({
        key: `module:source:${group}`,
        kind: "module",
        name: sourcePath,
        attributes: { path: sourcePath }
      });
      edges.push({ source: source.id, target: route.id, relation: "contains", evidence: sourceEvidence({ line: group + 1 }) });
      for (let item = 0; item < 300; item += 1) {
        const ordinal = group * 300 + item;
        const targetPath = `src/targets/target-${ordinal}.ts`;
        const defining = builder.addEntity({
          key: `module:defining:${ordinal}`,
          kind: "module",
          name: targetPath,
          attributes: { path: targetPath }
        });
        const target = builder.addEntity({
          key: `symbol:target:${ordinal}`,
          kind: "symbol",
          name: `target${ordinal}`,
          attributes: { path: targetPath, exported: true }
        });
        targets.push(target);
        const line = ordinal + 100;
        edges.push(
          { source: defining.id, target: target.id, relation: "contains", evidence: sourceEvidence({ line: line + 1 }) },
          { source: source.id, target: target.id, relation: "imports", evidence: sourceEvidence({ line }) },
          { source: source.id, target: defining.id, relation: "imports", evidence: sourceEvidence({ line }) }
        );
      }
    }
    for (const edge of edges) builder.addEdge(edge);
    const result = discoverCalibrationModules(builder.build(), workspace(), PROFILE);
    const score80 = targets.filter((target) =>
      [...(result.scoreByEntity.get(target.id)?.values() ?? [])].some((item) => item.score === 80)
    ).length;
    expect(score80).toBe(2_048);
    expect(result.truncated).toBe(true);
  }, 30_000);

  it("leaves local calls, non-symbol targets, ambiguity, and technical projection unchanged", () => {
    const builder = new InMemoryGraphBuilder("generic-containment-unrelated");
    const alpha = builder.addEntity({
      key: "route:alpha",
      kind: "route",
      name: "GET /api/alpha",
      attributes: { internalTemplate: "/api/alpha", path: "src/alpha.ts" }
    });
    const beta = builder.addEntity({
      key: "route:beta",
      kind: "route",
      name: "GET /api/beta",
      attributes: { internalTemplate: "/api/beta", path: "src/beta.ts" }
    });
    const local = builder.addEntity({
      key: "symbol:local",
      kind: "symbol",
      name: "localTarget",
      attributes: { path: "src/local.ts" }
    });
    const moduleTarget = builder.addEntity({
      key: "module:target",
      kind: "module",
      name: "src/target.ts",
      attributes: { path: "src/target.ts" }
    });
    builder.addEdge({ source: alpha.id, target: local.id, relation: "calls", evidence: sourceEvidence({ line: 1 }) });
    builder.addEdge({ source: beta.id, target: local.id, relation: "calls", evidence: sourceEvidence({ line: 2 }) });
    builder.addEdge({ source: alpha.id, target: moduleTarget.id, relation: "imports", evidence: sourceEvidence({ line: 3 }) });
    const result = discoverCalibrationModules(builder.build(), workspace(), PROFILE);
    expect(result.memberships.find((item) => item.entityId === local.id)).toMatchObject({
      classification: "ambiguous",
      moduleIds: [expect.any(String), expect.any(String)]
    });
    expect([...result.scoreByEntity.get(moduleTarget.id)!.values()][0]?.score).toBe(80);
    expect(result.modules.every((item) => item.candidateClass === "technical_endpoint")).toBe(true);
  });
});
