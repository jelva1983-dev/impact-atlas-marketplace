import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  evaluateCompleteness,
  InMemoryGraphBuilder,
  pathQuery,
  parseProfiles,
  type AnalysisScope,
  type AtlasIndex,
  type Evidence,
  type GitWorkspaceSnapshot
} from "../../src/core/index.js";
import {
  createRelationDiagnosticAccumulator,
  validatePersistedRelationDiagnostics
} from "../../src/core/application/relation-diagnostic-accumulator.js";

const proof: readonly Evidence[] = [{
  kind: "resolved",
  confidence: "confirmed",
  extractorId: "phase-b-contract-fixture",
  extractorVersion: "1",
  revision: "fixture-revision",
  profile: "node:test",
  provenance: "static_source",
  sourceTruthClass: "SOURCE_STATIC_DERIVATION",
  validFrom: "2026-08-17T00:00:00.000Z",
  stale: false
}];

function legacyGeneratedTypesDiagnostics() {
  const binding = {
    projectId: "fixture-project",
    worktreeId: "fixture-worktree",
    profiles: ["node:test"],
    generationId: "snapshot:phase-b-contract-fixture"
  };
  const accumulator = createRelationDiagnosticAccumulator(binding);
  accumulator.admit({
    producerId: "supabase_generated_database_types",
    producerVersion: "0.3.0",
    primaryReasons: ["DB_REFERENCE_TARGET_ABSENT"],
    facets: {
      referenceFamily: "database_reference",
      originClass: "generated_input",
      languageFileFamily: "typescript_javascript",
      supportedBoundaryClass: "declared_partial",
      resolutionOutcome: "target_absent",
      completenessImpact: "preserves_existing_incomplete",
      safeLocationClass: "declaration",
      boundsState: "within_bounds"
    },
    exemplarSafe: true
  });
  const current = accumulator.finalize().summary;
  const {
    aggregateDigest: _aggregateDigest,
    byteCount: _byteCount,
    ...currentSemantic
  } = current;
  const semantic = {
    ...currentSemantic,
    taxonomyVersion: "mechanical-relation-taxonomy-v4",
    producerSetVersion: "built-in-relation-producers-v5",
    producerTotals: currentSemantic.producerTotals.map((item) =>
      item.producerId === "supabase_generated_database_types"
        ? { ...item, producerVersion: "0.2.0" }
        : item
    ),
    exemplars: currentSemantic.exemplars.map((item) =>
      item.producerId === "supabase_generated_database_types"
        ? { ...item, producerVersion: "0.2.0" }
        : item
    )
  };
  const bytes = Buffer.from(JSON.stringify(semantic), "utf8");
  const aggregateDigest = createHash("sha256")
    .update("impact-atlas.relation-diagnostics.aggregate.v1", "utf8")
    .update("\u0000", "utf8")
    .update(String(bytes.length), "ascii")
    .update("\u0000", "utf8")
    .update(bytes)
    .digest("hex");
  let byteCount = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const summary = { ...semantic, aggregateDigest, byteCount };
    const measured = Buffer.byteLength(JSON.stringify(summary), "utf8");
    if (measured === byteCount) {
      expect(() => validatePersistedRelationDiagnostics(summary, binding)).toThrow(/invalid/u);
      return {
        binding,
        diagnostics: validatePersistedRelationDiagnostics(summary, binding, { allowLegacyTaxonomy: true })
      };
    }
    byteCount = measured;
  }
  throw new Error("Legacy diagnostic fixture byte count did not converge.");
}

function fixture(): {
  readonly index: AtlasIndex;
  readonly ids: Readonly<Record<string, string>>;
} {
  const builder = new InMemoryGraphBuilder("phase-b-contract-fixture");
  const file = builder.addEntity({
    key: "file:route",
    kind: "file",
    name: "src/app/api/items/route.ts",
    attributes: { path: "src/app/api/items/route.ts" }
  });
  const route = builder.addEntity({
    key: "route:items",
    kind: "route",
    name: "GET /api/items",
    attributes: {
      entryKind: "nextjs_route_method",
      method: "GET",
      path: "src/app/api/items/route.ts"
    }
  });
  const handler = builder.addEntity({
    key: "symbol:handler",
    kind: "symbol",
    name: "GET",
    attributes: {
      exported: true,
      exportedNames: JSON.stringify(["GET"]),
      path: "src/app/api/items/route.ts"
    }
  });
  const alternate = builder.addEntity({
    key: "symbol:alternate",
    kind: "symbol",
    name: "alternate",
    attributes: { path: "src/services/items.ts" }
  });
  const missing = builder.addEntity({
    key: "symbol:required-missing",
    kind: "symbol",
    name: "requiredMissing",
    attributes: { path: "src/services/missing.ts" }
  });
  const dynamic = builder.addEntity({
    key: "query:dynamic",
    kind: "query",
    name: "dynamic relation target",
    attributes: { dynamic: true, path: "src/services/dynamic.ts" }
  });
  const unsupported = builder.addEntity({
    key: "symbol:unsupported-wrapper",
    kind: "symbol",
    name: "unsupportedWrapper",
    attributes: { path: "src/services/unsupported.ts", supported: false }
  });
  const table = builder.addEntity({
    key: "database:items",
    kind: "database_object",
    name: "public.items",
    attributes: { objectKind: "table" }
  });
  const frontier = builder.addEntity({
    key: "database:frontier-items",
    kind: "database_object",
    name: "public.frontier_items",
    attributes: { objectKind: "relation_frontier" }
  });
  const routineWithCanonicalType = builder.addEntity({
    key: "database:touch-time",
    kind: "database_object",
    name: "public.touch_time(uuid,timestamp with time zone,text)",
    attributes: { objectKind: "function" }
  });
  const activeModule = builder.addEntity({
    key: "module:active",
    kind: "module",
    name: "src/services/active.ts",
    attributes: { path: "src/services/active.ts" }
  });
  const coarseImportFile = builder.addEntity({
    key: "file:coarse-import",
    kind: "file",
    name: "src/actions/coarse-import.ts",
    attributes: { path: "src/actions/coarse-import.ts" }
  });
  const coarseImportAction = builder.addEntity({
    key: "symbol:coarse-import",
    kind: "symbol",
    name: "coarseImportAction",
    attributes: {
      exported: true,
      exportedNames: JSON.stringify(["coarseImportAction"]),
      path: "src/actions/coarse-import.ts"
    }
  });
  const duplicateA = builder.addEntity({
    key: "symbol:duplicate-a",
    kind: "symbol",
    name: "duplicate",
    attributes: { path: "src/a.ts" }
  });
  const duplicateB = builder.addEntity({
    key: "symbol:duplicate-b",
    kind: "symbol",
    name: "duplicate",
    attributes: { path: "src/b.ts" }
  });
  const testOnly = builder.addEntity({
    key: "test:items",
    kind: "test",
    name: "tests/items.test.ts",
    attributes: { path: "tests/items.test.ts" }
  });
  const generated = builder.addEntity({
    key: "generated:types",
    kind: "generated_artifact",
    name: "src/generated/types.ts",
    attributes: { path: "src/generated/types.ts" }
  });
  builder.addEdge({ source: file.id, target: handler.id, relation: "contains", evidence: proof });
  builder.addEdge({ source: route.id, target: handler.id, relation: "calls", evidence: proof });
  builder.addEdge({ source: route.id, target: alternate.id, relation: "calls", evidence: proof });
  builder.addEdge({ source: alternate.id, target: table.id, relation: "reads", evidence: proof });
  builder.addEdge({ source: handler.id, target: table.id, relation: "reads", evidence: proof });
  builder.addEdge({ source: handler.id, target: route.id, relation: "calls", evidence: proof });
  builder.addEdge({ source: handler.id, target: frontier.id, relation: "reads", evidence: proof });
  builder.addEdge({ source: handler.id, target: routineWithCanonicalType.id, relation: "executes", evidence: proof });
  builder.addEdge({ source: route.id, target: activeModule.id, relation: "calls", evidence: proof });
  builder.addEdge({ source: activeModule.id, target: coarseImportFile.id, relation: "imports", evidence: proof });
  builder.addEdge({ source: coarseImportFile.id, target: coarseImportAction.id, relation: "contains", evidence: proof });
  builder.addEdge({ source: route.id, target: dynamic.id, relation: "calls", evidence: proof });
  builder.addEdge({ source: route.id, target: unsupported.id, relation: "calls", evidence: proof });
  const graph = builder.build();
  const scope: AnalysisScope = {
    projectId: "fixture-project",
    revision: "fixture-revision",
    worktreeId: "fixture-worktree",
    overlayId: "fixture-overlay",
    stagedOverlayId: "fixture-staged",
    unstagedOverlayId: "fixture-unstaged",
    overlayFreshness: "fresh",
    profiles: ["node:test"],
    extractors: [],
    parseFailures: [],
    skippedInputs: [],
    unknownRelations: 0,
    staleEvidence: 0,
    truncated: false,
    generatedAt: "2026-08-17T00:00:00.000Z"
  };
  const workspace: GitWorkspaceSnapshot = {
    identity: {
      projectId: scope.projectId,
      revision: scope.revision,
      worktreeId: scope.worktreeId,
      overlayId: scope.overlayId,
      stagedOverlayId: scope.stagedOverlayId,
      unstagedOverlayId: scope.unstagedOverlayId,
      root: "C:/fixture",
      generatedAt: scope.generatedAt
    },
    inputs: [],
    excludedInputs: [],
    status: [],
    corpusAdmission: {
      policyVersion: "workspace-inputs-v3",
      reAdmittedDependencyStorePrefixes: []
    }
  };
  return {
    index: {
      graph,
      scope,
      completeness: evaluateCompleteness(scope),
      profiles: parseProfiles(["node:test"]),
      workspace,
      statistics: {
        workspaceInputs: 0,
        indexedFiles: 0,
        changedFiles: [],
        reusedFiles: [],
        removedFiles: [],
        entities: graph.entities.length,
        edges: graph.edges.length,
        persistentCacheHits: 0
      }
    },
    ids: {
      file: file.id,
      route: route.id,
      handler: handler.id,
      alternate: alternate.id,
      missing: missing.id,
      dynamic: dynamic.id,
      unsupported: unsupported.id,
      table: table.id,
      frontier: frontier.id,
      routineWithCanonicalType: routineWithCanonicalType.id,
      coarseImportFile: coarseImportFile.id,
      duplicateA: duplicateA.id,
      duplicateB: duplicateB.id,
      testOnly: testOnly.id,
      generated: generated.id
    }
  };
}

describe("Phase-B structured path contract", () => {
  it("keeps a valid path query matched across the v6 generated-types producer version transition", () => {
    const { index, ids } = fixture();
    const legacy = legacyGeneratedTypesDiagnostics();
    expect(legacy.diagnostics.summary.taxonomyVersion).toBe("mechanical-relation-taxonomy-v4");
    expect(legacy.diagnostics.summary.producerSetVersion).toBe(
      "built-in-relation-producers-v6"
    );
    expect(legacy.diagnostics.summary.producerTotals).toContainEqual({
      producerId: "supabase_generated_database_types",
      producerVersion: "0.2.0",
      count: 1
    });
    expect(legacy.diagnostics.summary.exemplars).toContainEqual(
      expect.objectContaining({
        producerId: "supabase_generated_database_types",
        producerVersion: "0.2.0"
      })
    );
    const loaded = {
      ...index,
      relationDiagnostics: legacy.diagnostics,
      relationDiagnosticAvailability: {
        state: "available" as const,
        summary: legacy.diagnostics.summary
      }
    };

    const result = pathQuery(loaded, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.handler!]
    });

    expect(result.pathContract.status).toBe("PATH_MATCHED");
    expect(result.found).toBe(true);
  });

  it("is deterministic, cycle-safe, and preserves exact required hops", () => {
    const { index, ids } = fixture();
    const matched = pathQuery(index, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.handler!]
    });
    expect(matched.pathContract.status).toBe("PATH_MATCHED");
    expect(matched.pathContract.orderedNodes.map((node) => node.entityId)).toEqual([
      ids.route, ids.handler, ids.table
    ]);
    expect(matched).toEqual(pathQuery(index, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.handler!]
    }));

    const fileSeed = pathQuery(index, ids.file!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.handler!]
    });
    expect(fileSeed.pathContract.status).toBe("PATH_MATCHED");
    expect(fileSeed.pathContract.orderedNodes[1]?.kind).toBe("symbol");

    const frontierAlias = pathQuery(
      index,
      ids.handler!,
      "postgresql://public/table/frontier_items",
      6,
      50
    );
    expect(frontierAlias.pathContract.status).toBe("PATH_MATCHED");
    expect(frontierAlias.pathContract.end?.identity).toBe(
      "postgresql://public/relation_frontier/frontier_items"
    );

    const timestampAlias = pathQuery(
      index,
      ids.handler!,
      "postgresql://public/function/touch_time(uuid,timestamptz,text)",
      6,
      50
    );
    expect(timestampAlias.pathContract.status).toBe("PATH_MATCHED");
    expect(timestampAlias.pathContract.end?.identity).toBe(
      "postgresql://public/function/touch_time(uuid,timestamp with time zone,text)"
    );

    const coarseImport = pathQuery(index, ids.coarseImportFile!, ids.table!);
    expect(coarseImport.pathContract.start?.activeReachability.classification).toBe(
      "EXPORTED_BUT_UNPROVEN"
    );

    const missing = pathQuery(index, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.missing!]
    });
    expect(missing.pathContract.status).toBe(
      "PATH_PARTIAL_WITH_EXACT_MISSING_HOP"
    );
    expect(missing.pathContract.exactStopReason).toContain(
      `MISSING_REQUIRED_INTERMEDIATE:${ids.missing}`
    );
    expect(missing.pathContract.frontier).toHaveLength(1);
  });

  it("reports the unresolved start, end, or required intermediate in the receipt", () => {
    const { index, ids } = fixture();
    const absent = "unindexed.example";
    const source = pathQuery(index, absent, ids.table!);
    expect(source.pathContract.exactStopReason).toBe("START_IDENTITY_NOT_INDEXED");
    expect(source.receipt?.missingStep).toEqual({ kind: "source", value: absent });

    const target = pathQuery(index, ids.route!, absent);
    expect(target.pathContract.exactStopReason).toBe("END_IDENTITY_NOT_INDEXED");
    expect(target.receipt?.missingStep).toEqual({ kind: "target", value: absent, afterEntityId: ids.route });

    const intermediate = pathQuery(index, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [absent]
    });
    expect(intermediate.pathContract.exactStopReason).toBe(`REQUIRED_INTERMEDIATE_NOT_INDEXED:${absent}`);
    expect(intermediate.receipt?.missingStep).toEqual({ kind: "required_intermediate", value: absent });
  });

  it("reports dynamic, unsupported, ambiguous, and bounded frontiers", () => {
    const { index, ids } = fixture();
    const dynamic = pathQuery(index, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.dynamic!]
    });
    expect(dynamic.pathContract.status).toBe(
      "PATH_UNSUPPORTED_WITH_EXACT_REASON"
    );
    expect(dynamic.pathContract.exactStopReason).toContain("DYNAMIC_TARGET_BOUNDARY");

    const unsupported = pathQuery(index, ids.route!, ids.table!, 6, 50, {
      requiredIntermediates: [ids.unsupported!]
    });
    expect(unsupported.pathContract.status).toBe(
      "PATH_UNSUPPORTED_WITH_EXACT_REASON"
    );
    expect(unsupported.pathContract.exactStopReason).toContain(
      "UNSUPPORTED_STATIC_BOUNDARY"
    );

    const ambiguous = pathQuery(index, "duplicate", ids.table!);
    expect(ambiguous.pathContract.status).toBe(
      "PATH_AMBIGUOUS_WITH_CANDIDATES"
    );
    expect(ambiguous.pathContract.candidates.map((item) => item.entityId)).toEqual([
      ids.duplicateA,
      ids.duplicateB
    ].sort());

    const bounded = pathQuery(index, ids.route!, ids.table!, 1, 50, {
      requiredIntermediates: [ids.handler!]
    });
    expect(bounded.pathContract.status).toBe(
      "PATH_PARTIAL_WITH_EXACT_MISSING_HOP"
    );
    expect(bounded.pathContract.truncation).toEqual({
      truncated: true,
      reason: "DEPTH_LIMIT"
    });
    expect(bounded.pathContract.exactStopReason).toBe("DEPTH_BOUND_REACHED");

    expect(pathQuery(index, ids.testOnly!, ids.table!).pathContract.start
      ?.activeReachability.classification).toBe("TEST_ONLY");
    expect(pathQuery(index, ids.generated!, ids.table!).pathContract.start
      ?.activeReachability.classification).toBe("GENERATED");
  });

  it("uses the target-reachable corridor before consuming path state", () => {
    const { index, ids } = fixture();
    const result = pathQuery(index, ids.route!, ids.table!, 6, 1, {
      requiredIntermediates: [ids.handler!],
      requiredRelations: ["calls", "reads"]
    });

    expect(result.pathContract.status).toBe("PATH_MATCHED");
    expect(result.pathContract.truncation).toEqual({
      truncated: false,
      reason: "NONE"
    });
    expect(result.pathContract.orderedNodes.map((node) => node.entityId))
      .toEqual([ids.route, ids.handler, ids.table]);
  });

  it("prioritizes the shortest target route when no intermediate is required", () => {
    const { index, ids } = fixture();
    const result = pathQuery(index, ids.route!, ids.table!, 6, 1, {
      requiredRelations: ["reads"]
    });

    expect(result.pathContract.status).toBe("PATH_MATCHED");
    expect(result.pathContract.truncation).toEqual({
      truncated: false,
      reason: "NONE"
    });
    expect(result.pathContract.orderedEdges.map((edge) => edge.relation))
      .toContain("reads");
  });
});
