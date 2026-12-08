import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { asEntityId, asLineageId } from "../../src/core/graph/in-memory-graph.js";
import {
  AtlasEngine,
  InMemoryGraphBuilder,
  buildCapabilityMatrix,
  buildWorkspaceCalibrations,
  buildWorkspaceCalibrationsDetailed,
  calibrationSemanticRecordJson,
  classifyModuleEligibility,
  createCalibrationSemanticDigests,
  decodeCalibrationStorageRecord,
  detectCalibrationDrift,
  detectRepositoryTechnologies,
  discoverCalibrationModules,
  evaluateCalibrationReferenceRecall,
  evaluateCompleteness,
  projectScopedCompleteness,
  proposeCanonicalSeeds,
  recommendCalibrationProfiles,
  repairCalibrationSeed,
  validateGoldenPaths,
  type AnalysisScope,
  type AtlasIndex,
  type CalibrationComponentVersion,
  type DependencyEdge,
  type Evidence,
  type GitWorkspaceSnapshot,
  type GraphEntity,
  type SnapshotId,
  type WorkspaceCalibration
} from "../../src/core/index.js";

const temporaryDirectories: string[] = [];

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function repository(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-calibration-fixture-"));
  temporaryDirectories.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, ...relative.split("/"));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

function evidence(profile = "node:test"): readonly Evidence[] {
  return [{
    kind: "resolved",
    confidence: "confirmed",
    extractorId: "generic-fixture",
    extractorVersion: "1",
    revision: "revision:fixture",
    profile,
    provenance: "static_source",
    validFrom: "2026-08-03T00:00:00.000Z",
    stale: false
  }];
}

function addEdge(
  builder: InMemoryGraphBuilder,
  source: GraphEntity,
  target: GraphEntity,
  relation: DependencyEdge["relation"]
): void {
  builder.addEdge({ source: source.id, target: target.id, relation, evidence: evidence() });
}

function moduleIndex(options: {
  readonly parseFailures?: AnalysisScope["parseFailures"];
  readonly skippedInputs?: AnalysisScope["skippedInputs"];
  readonly extractorStatus?: "supported" | "partial" | "unsupported" | "failed";
} = {}): AtlasIndex & { readonly fixture: Readonly<Record<string, GraphEntity>> } {
  const builder = new InMemoryGraphBuilder("generic-calibration-module-fixture");
  const routeOrders = builder.addEntity({
    key: "route:orders", kind: "route", name: "POST /api/orders",
    attributes: { internalTemplate: "/api/orders", path: "src/app/api/orders/route.ts", entryKind: "nextjs_route_method" }
  });
  const routeAccounts = builder.addEntity({
    key: "route:accounts", kind: "route", name: "GET /api/accounts",
    attributes: { internalTemplate: "/api/accounts", path: "src/app/api/accounts/route.ts", entryKind: "nextjs_route_method" }
  });
  const routeTechnical = builder.addEntity({
    key: "route:technical", kind: "route", name: "GET /api/probe",
    attributes: { internalTemplate: "/api/probe", path: "src/app/api/probe/route.ts", entryKind: "nextjs_route_method" }
  });
  const routeUploads = builder.addEntity({
    key: "route:uploads", kind: "route", name: "POST /api/uploads",
    attributes: { internalTemplate: "/api/uploads", path: "src/app/api/uploads/route.ts", entryKind: "nextjs_route_method" }
  });
  const routeAudit = builder.addEntity({
    key: "route:audit", kind: "route", name: "GET /api/audit",
    attributes: { internalTemplate: "/api/audit", path: "src/app/api/audit/route.ts", entryKind: "nextjs_route_method" }
  });
  const ordersFile = builder.addEntity({
    key: "file:orders", kind: "file", name: "src/modules/orders.ts",
    attributes: { path: "src/modules/orders.ts", language: "typescript-javascript" }
  });
  const ordersHandler = builder.addEntity({
    key: "symbol:orders", kind: "symbol", name: "createOrder",
    attributes: { path: "src/modules/orders.ts", exported: true }
  });
  const ordersAction = builder.addEntity({
    key: "action:orders", kind: "api_operation", name: "createOrderAction",
    attributes: { path: "src/actions/orders.ts", entryKind: "nextjs_server_action" }
  });
  const accountsHandler = builder.addEntity({
    key: "symbol:accounts", kind: "symbol", name: "readAccount",
    attributes: { path: "src/modules/accounts.ts", exported: true }
  });
  const accountsService = builder.addEntity({
    key: "symbol:accounts-service", kind: "symbol", name: "accountService",
    attributes: { path: "src/services/accounts.ts", exported: true }
  });
  const uploadHandler = builder.addEntity({
    key: "symbol:uploads", kind: "symbol", name: "storeUpload",
    attributes: { path: "src/modules/uploads.ts", exported: true }
  });
  const auditHandler = builder.addEntity({
    key: "symbol:audit", kind: "symbol", name: "readAudit",
    attributes: { path: "src/modules/audit.ts", exported: true }
  });
  const shared = builder.addEntity({
    key: "symbol:shared", kind: "symbol", name: "authorizeRequest",
    attributes: { path: "src/platform/authorization.ts", exported: true }
  });
  const ambiguous = builder.addEntity({
    key: "symbol:ambiguous", kind: "symbol", name: "dispatch",
    attributes: { path: "src/dispatch.ts", exported: true }
  });
  const crossQuery = builder.addEntity({
    key: "query:cross", kind: "query", name: "cross-module-query",
    attributes: { path: "src/data/query.ts", apiName: "from" }
  });
  const ordersTable = builder.addEntity({
    key: "db:orders", kind: "database_object", name: "public.orders",
    attributes: { objectKind: "table", family: "postgresql" }
  });
  const authorizationPolicy = builder.addEntity({
    key: "db:orders-policy", kind: "database_object", name: "public.orders_policy",
    attributes: { objectKind: "policy", family: "postgresql" }
  });
  const auditTable = builder.addEntity({
    key: "db:audit", kind: "database_object", name: "public.audit_log",
    attributes: { objectKind: "table", family: "postgresql" }
  });
  const storageService = builder.addEntity({
    key: "service:storage", kind: "external_service", name: "object storage",
    attributes: { serviceKind: "storage" }
  });
  const test = builder.addEntity({
    key: "test:orders", kind: "test", name: "tests/orders.test.ts",
    attributes: { path: "tests/orders.test.ts" }
  });
  const orphan = builder.addEntity({
    key: "file:orphan", kind: "file", name: "src/orphan.ts",
    attributes: { path: "src/orphan.ts" }
  });
  const legacy = builder.addEntity({
    key: "file:legacy", kind: "file", name: "src/archive/old.ts",
    attributes: { path: "src/archive/old.ts" }
  });
  const generated = builder.addEntity({
    key: "generated:bundle", kind: "generated_artifact", name: "dist/bundle.js",
    attributes: { path: "dist/bundle.js" }
  });
  const migration = builder.addEntity({
    key: "migration:orders", kind: "migration", name: "create orders",
    attributes: { path: "migrations/001_orders.sql" }
  });
  const repositoryEntity = builder.addEntity({
    key: "repository:fixture", kind: "repository", name: "fixture",
    attributes: {}
  });
  addEdge(builder, routeOrders, ordersAction, "calls");
  addEdge(builder, routeOrders, ordersHandler, "calls");
  addEdge(builder, ordersAction, ordersHandler, "calls");
  addEdge(builder, ordersFile, ordersHandler, "contains");
  addEdge(builder, ordersHandler, shared, "calls");
  addEdge(builder, routeAccounts, accountsHandler, "calls");
  addEdge(builder, accountsHandler, accountsService, "calls");
  addEdge(builder, accountsService, shared, "calls");
  addEdge(builder, routeOrders, ambiguous, "calls");
  addEdge(builder, routeAccounts, ambiguous, "calls");
  addEdge(builder, routeOrders, crossQuery, "reads");
  addEdge(builder, accountsHandler, crossQuery, "reads");
  addEdge(builder, crossQuery, ordersTable, "reads");
  addEdge(builder, ordersHandler, ordersTable, "writes");
  addEdge(builder, ordersHandler, authorizationPolicy, "applies_to");
  addEdge(builder, routeUploads, uploadHandler, "calls");
  addEdge(builder, uploadHandler, storageService, "writes");
  addEdge(builder, routeAudit, auditHandler, "calls");
  addEdge(builder, auditHandler, auditTable, "reads");
  addEdge(builder, test, ordersHandler, "tests");
  const graph = builder.build();
  const scope: AnalysisScope = {
    projectId: "project:generic",
    revision: "revision:fixture",
    worktreeId: "worktree:generic",
    analysisContextId: "source-only-v1",
    overlayId: "overlay:fixture",
    stagedOverlayId: "staged:fixture",
    unstagedOverlayId: "unstaged:fixture",
    overlayFreshness: "fresh",
    profiles: ["node:test"],
    extractors: [{
      extractorId: "typescript-ast",
      extractorVersion: "1",
      subject: "TypeScript fixture",
      status: options.extractorStatus ?? "supported"
    }],
    parseFailures: options.parseFailures ?? [],
    skippedInputs: options.skippedInputs ?? [],
    unknownRelations: 0,
    staleEvidence: 0,
    truncated: false,
    generatedAt: "2026-08-03T00:00:00.000Z"
  };
  const workspace: GitWorkspaceSnapshot = {
    identity: {
      projectId: scope.projectId,
      revision: scope.revision,
      worktreeId: scope.worktreeId,
      overlayId: scope.overlayId,
      stagedOverlayId: scope.stagedOverlayId,
      unstagedOverlayId: scope.unstagedOverlayId,
      root: "C:/generic-fixture",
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
    graph,
    scope,
    completeness: evaluateCompleteness(scope),
    profiles: [{ id: "node:test", target: "node", mode: "test" }],
    workspace,
    statistics: {
      workspaceInputs: 0, indexedFiles: 0, changedFiles: [], reusedFiles: [],
      removedFiles: [], entities: graph.entities.length, edges: graph.edges.length,
      persistentCacheHits: 0
    },
    fixture: {
      routeOrders, routeAccounts, routeTechnical, routeUploads, routeAudit,
      ordersFile, ordersHandler, ordersAction, accountsHandler, accountsService, uploadHandler,
      auditHandler, shared, ambiguous, crossQuery, ordersTable, authorizationPolicy,
      auditTable, storageService, test, orphan,
      legacy, generated, migration, repositoryEntity
    }
  };
}

describe("generic workspace calibration", () => {
  it("detects technologies and evidence-based Node, Browser, Edge, test, and production profiles without a nine-profile sweep", () => {
    const root = repository({
      "package.json": JSON.stringify({
        name: "generic-web", dependencies: { next: "16.0.0", react: "19.0.0" }
      }),
      "src/app.tsx": "export const App = () => null;\n",
      "middleware.ts": "export function middleware() {}\n",
      "tests/app.test.ts": "export const testValue = true;\n",
      "vercel.json": "{}\n",
      "worker.py": "print('unsupported')\n"
    });
    const index = new AtlasEngine().index(root, ["node:development"], "full");
    const technologies = detectRepositoryTechnologies(index);
    expect(technologies.map((item) => item.name)).toEqual(expect.arrayContaining([
      "TypeScript", "Node.js", "React", "Next.js", "Browser", "Edge",
      "Test sources", "Unsupported source extensions: .py"
    ]));
    const recommendations = recommendCalibrationProfiles(index, technologies);
    expect(recommendations.map((item) => item.profileId)).toEqual([
      "browser:development", "edge:development", "edge:production",
      "node:development", "node:test"
    ]);
    expect(recommendations).toHaveLength(5);
    expect(recommendations.find((item) => item.profileId === "browser:development")?.generationAvailability).toEqual({ state: "unavailable", checked: "not_checked" });
    expect(recommendations.find((item) => item.profileId === "node:development")?.generationAvailability.state).toBe("available");
  });

  it("does not promote dependency or generated package entrypoints to workspace modules", () => {
    const root = repository({
      "package.json": JSON.stringify({ name: "generic-workspace", main: "src/index.ts" }),
      "src/index.ts": "export const entry = true;\n",
      "node_modules/dependency/package.json": JSON.stringify({ name: "dependency", main: "index.js" }),
      "node_modules/dependency/index.js": "module.exports = {};\n",
      "dist/package.json": JSON.stringify({ name: "generated-copy", main: "index.js" }),
      "dist/index.js": "module.exports = {};\n"
    });
    const index = new AtlasEngine().index(root, ["node:development"], "full");
    const discovery = discoverCalibrationModules(index.graph, index.workspace, "node:development");
    expect(discovery.modules.map((item) => item.label)).toContain("generic-workspace");
    expect(discovery.modules.map((item) => item.label)).not.toEqual(expect.arrayContaining([
      "dependency", "generated-copy"
    ]));
  });

  it("reports supported, partial, unsupported, failed, and not_checked capabilities honestly", () => {
    const root = repository({ "worker.py": "print('unsupported')\n" });
    const unsupportedIndex = new AtlasEngine().index(root, ["node:test"], "full");
    const unsupportedTechnologies = detectRepositoryTechnologies(unsupportedIndex);
    expect(buildCapabilityMatrix(unsupportedIndex, unsupportedTechnologies, "node:test").find((item) => item.capabilityId === "parsing")?.status).toBe("unsupported");

    const supported = moduleIndex();
    const technologies = [{
      technologyId: "technology:typescript", category: "language" as const,
      name: "TypeScript", status: "detected" as const,
      confidence: "confirmed" as const, evidence: []
    }, {
      technologyId: "technology:next", category: "framework" as const,
      name: "Next.js", status: "detected" as const,
      confidence: "confirmed" as const, evidence: []
    }, {
      technologyId: "technology:postgres", category: "database" as const,
      name: "PostgreSQL", status: "detected" as const,
      confidence: "confirmed" as const, evidence: []
    }];
    const matrix = buildCapabilityMatrix(supported, technologies, "node:test");
    expect(matrix.find((item) => item.capabilityId === "imports")?.status).toBe("supported");
    expect(matrix.find((item) => item.capabilityId === "dynamic_sql")?.status).toBe("partial");
    expect(matrix.find((item) => item.capabilityId === "runtime_evidence")?.status).toBe("not_checked");
    const failed = moduleIndex({ extractorStatus: "failed" });
    expect(buildCapabilityMatrix(failed, technologies, "node:test").find((item) => item.capabilityId === "parsing")?.status).toBe("failed");
  });

  it("discovers deterministic route modules from exact calls, imports, database use, tests, and multiple-membership evidence", () => {
    const index = moduleIndex();
    const first = discoverCalibrationModules(index.graph, index.workspace, "node:test");
    const second = discoverCalibrationModules(index.graph, index.workspace, "node:test");
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.modules.map((item) => item.key)).toEqual([
      "route:accounts", "route:audit", "route:orders", "route:probe", "route:uploads"
    ]);
    expect(first.membershipEvidence.map((item) => item.category)).toEqual(expect.arrayContaining([
      "explicit_route", "call", "exact_file", "database_usage", "test"
    ]));
    const membership = (entity: GraphEntity) => first.memberships.find((item) => item.entityId === entity.id);
    expect(membership(index.fixture.shared!)?.classification).toBe("shared");
    expect(membership(index.fixture.ambiguous!)?.classification).toBe("ambiguous");
    expect(membership(index.fixture.crossQuery!)?.classification).toBe("cross_module");
    expect(membership(index.fixture.crossQuery!)?.moduleIds).toHaveLength(2);
    expect(membership(index.fixture.orphan!)?.classification).toBe("unclassified");
    expect(membership(index.fixture.legacy!)?.classification).toBe("legacy_archive");
  });

  it("proposes and validates stable IDs plus exact file, exported-symbol, route, database, and test seeds without guessed directories", () => {
    const index = moduleIndex();
    const discovery = discoverCalibrationModules(index.graph, index.workspace, "node:test");
    const seeds = proposeCanonicalSeeds(index.graph, discovery.modules, discovery, "node:test", index.scope.revision);
    expect(seeds.every((seed) => seed.validationStatus === "valid")).toBe(true);
    expect(seeds.some((seed) => seed.locator === "src/modules/orders.ts")).toBe(true);
    expect(seeds.some((seed) => seed.locator === "src/modules/orders.ts#createOrder")).toBe(true);
    expect(seeds.some((seed) => seed.locator === "POST /api/orders")).toBe(true);
    expect(seeds.some((seed) => seed.locator === "public.orders")).toBe(true);
    expect(seeds.some((seed) => seed.locator === "tests/orders.test.ts")).toBe(true);
    expect(seeds.some((seed) => seed.locator === index.fixture.ordersHandler!.id)).toBe(true);
    expect(seeds.some((seed) => seed.locator === "src/modules/orders")).toBe(false);
  });

  it("repairs caller locators within three unique attempts and never weakens fatal engine handling", () => {
    const index = moduleIndex();
    const repaired = repairCalibrationSeed(index.graph, "src/modules/orders", [
      "src/missing.ts", "src/missing.ts", "src/modules/orders.ts", "src/other.ts"
    ]);
    expect(repaired).toMatchObject({
      status: "CALLER_INPUT_ERROR_REPAIRED",
      repairedLocator: "src/modules/orders.ts",
      attempts: 2
    });
    const exhausted = repairCalibrationSeed(index.graph, "missing", [
      "one.ts", "two.ts", "three.ts", "four.ts"
    ]);
    expect(exhausted).toMatchObject({
      status: "ENTITY_SEED_RESOLUTION_FAILED",
      attempts: 3
    });
    expect(() => buildWorkspaceCalibrations(moduleIndex({ extractorStatus: "failed" }))).not.toThrow();
    expect(buildWorkspaceCalibrations(moduleIndex({ extractorStatus: "failed" }))[0]?.lifecycleState).toBe("partially_calibrated");
  });

  it("excludes irrelevant global failures from module completeness and includes intersecting failures", () => {
    const index = moduleIndex({
      parseFailures: [
        { path: "src/orphan.ts", extractorId: "fixture", message: "irrelevant parse failure" },
        { path: "src/modules/orders.ts", extractorId: "fixture", message: "intersecting parse failure" }
      ],
      skippedInputs: [{ path: "docs/global.md", reason: "global documentation", impact: "unknown_impact" }]
    });
    const discovery = discoverCalibrationModules(index.graph, index.workspace, "node:test");
    const capabilities = buildCapabilityMatrix(index, [{
      technologyId: "technology:typescript", category: "language",
      name: "TypeScript", status: "detected", confidence: "confirmed", evidence: []
    }], "node:test");
    const projections = projectScopedCompleteness(index, discovery.modules, discovery.memberships, capabilities, "node:test");
    const ordersModule = discovery.modules.find((item) => item.key === "route:orders");
    const scoped = projections.find((item) => item.scopeId === ordersModule?.moduleId);
    expect(scoped?.boundaries.some((item) => item.subject === "src/modules/orders.ts")).toBe(true);
    expect(scoped?.boundaries.some((item) => item.subject === "src/orphan.ts")).toBe(false);
    expect(scoped?.irrelevantGlobalBoundaryCount).toBeGreaterThan(0);
  });

  it("keeps golden paths proposed and detects selective seed, route, profile, test, path, and component drift", () => {
    const index = moduleIndex();
    const previous = buildWorkspaceCalibrations(index)[0] as WorkspaceCalibration;
    expect(previous.goldenPaths.some((item) => item.validationState === "proposed")).toBe(true);
    expect(previous.goldenPaths.some((item) => item.validationState === "validated")).toBe(true);
    const components: readonly CalibrationComponentVersion[] = previous.validationReceipt.componentVersions.map((item) =>
      item.role === "extractor" ? { ...item, componentVersion: `${item.componentVersion}-changed` } : item
    );
    const currentGraph = {
      ...index.graph,
      entities: index.graph.entities.filter((entity) =>
        entity.id !== previous.seeds.find((seed) => seed.stableEntityId !== undefined)?.stableEntityId
      )
    };
    const drift = detectCalibrationDrift(previous, {
      identity: previous.identity,
      graph: currentGraph,
      modules: previous.modules.slice(1),
      memberships: previous.memberships.slice(1),
      seeds: previous.seeds.slice(1),
      profileRecommendations: previous.profileRecommendations.filter((item) => item.profileId !== "node:test"),
      testMappings: [],
      goldenPaths: previous.goldenPaths,
      componentVersions: components
    });
    expect(drift.map((item) => item.reason)).toEqual(expect.arrayContaining([
      "stable_entity_missing", "route_changed", "module_membership_changed",
      "profile_evidence_changed", "test_mapping_changed",
      "extractor_version_changed"
    ]));
    expect(new Set(drift.map((item) => item.area)).size).toBeGreaterThan(3);
  });

  it("produces byte-bounded, deterministic repeated calibration output", () => {
    const index = moduleIndex();
    const first = buildWorkspaceCalibrations(index);
    const second = buildWorkspaceCalibrations(index);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(Buffer.byteLength(JSON.stringify(first[0]), "utf8")).toBeLessThan(4 * 1024 * 1024);
  });

  it("retains every eligibility decision for a graph larger than the JavaScript argument limit", () => {
    const index = moduleIndex();
    const entities: GraphEntity[] = [...index.graph.entities];
    for (let position = 0; position < 150_000; position++) {
      const suffix = String(position).padStart(24, "0");
      entities.push({
        id: asEntityId(`entity:${suffix}`),
        lineageId: asLineageId(`lineage:${suffix}`),
        snapshotId: index.graph.snapshotId,
        kind: "database_object",
        name: `object_${position}`,
        attributes: {}
      });
    }

    const result = buildWorkspaceCalibrationsDetailed({
      ...index,
      graph: { ...index.graph, entities }
    });

    expect(result.eligibility).toHaveLength(entities.length);
    expect(result.calibrations[0]?.eligibility).toHaveLength(2_048);
    expect(result.calibrations[0]?.truncated).toBe(true);
  });

  it("keeps volatile phase timing outside the stable semantic digest and reports every phase", () => {
    const index = moduleIndex();
    let now = 0;
    const first = buildWorkspaceCalibrationsDetailed(index, [], { clock: () => now += 1 });
    now = 100;
    const second = buildWorkspaceCalibrationsDetailed(index, [], { clock: () => now += 7 });
    expect(first.execution.totalDurationMs).not.toBe(second.execution.totalDurationMs);
    expect(first.execution.semanticDigest).toBe(second.execution.semanticDigest);
    expect(first.calibrations[0]?.semanticDigest).toBe(second.calibrations[0]?.semanticDigest);
    expect(JSON.stringify(first.calibrations)).toBe(JSON.stringify(second.calibrations));
    expect(first.execution.phases.map((item) => item.phase)).toEqual(expect.arrayContaining([
      "capability_derivation", "module_discovery", "seed_proposal", "seed_validation",
      "profile_recommendation", "scoped_completeness",
      "golden_path_proposal_validation", "drift_evaluation", "total"
    ]));
  });

  it("finishes validation current, reuses ordinary revisions, and never stales its own receipt", () => {
    const index = moduleIndex();
    const first = buildWorkspaceCalibrationsDetailed(index);
    const warm = buildWorkspaceCalibrationsDetailed(index, first.calibrations);
    expect(warm.execution.mode).toBe("warm");
    expect(warm.calibrations[0]?.semanticDigest).toBe(first.calibrations[0]?.semanticDigest);
    expect(warm.calibrations[0]?.validationReceipt.driftStatus).toBe("current");
    expect(warm.calibrations[0]?.drift).toEqual([]);
    expect(warm.calibrations[0]?.lifecycleState).toBe("partially_calibrated");

    const revised = {
      ...index,
      scope: { ...index.scope, revision: "revision:ordinary", generatedAt: "2026-08-03T00:00:01.000Z" },
      workspace: { ...index.workspace, identity: { ...index.workspace.identity, revision: "revision:ordinary", generatedAt: "2026-08-03T00:00:01.000Z" } }
    };
    const ordinary = buildWorkspaceCalibrationsDetailed(revised, first.calibrations);
    expect(ordinary.calibrations[0]?.semanticDigest).toBe(first.calibrations[0]?.semanticDigest);
    expect(ordinary.calibrations[0]?.validationReceipt.revision).toBe("revision:ordinary");
    expect(ordinary.calibrations[0]?.validationReceipt.driftStatus).toBe("current");
  });

  it("selectively recomputes policy and extractor affected sections and records resolved observations", () => {
    const index = moduleIndex();
    const original = buildWorkspaceCalibrations(index)[0] as WorkspaceCalibration;
    const modulePolicyPrior = {
      ...original,
      policyVersions: { ...original.policyVersions, modules: "deterministic-modules-v1" },
      validationReceipt: {
        ...original.validationReceipt,
        componentVersions: original.validationReceipt.componentVersions.map((item) =>
          item.componentId === "workspace-calibration-modules"
            ? { ...item, componentVersion: "deterministic-modules-v1" }
            : item
        )
      }
    } as unknown as WorkspaceCalibration;
    const selective = buildWorkspaceCalibrationsDetailed(index, [modulePolicyPrior]);
    expect(selective.execution.reusedSections).toContain("capabilities");
    expect(selective.execution.recomputedSections).toEqual(expect.arrayContaining(["modules", "seeds", "scoped_completeness", "golden_paths"]));
    expect(selective.calibrations[0]?.validationReceipt.observedDrift.some((item) => item.reason === "policy_version_changed" && item.area === "module_evidence")).toBe(true);
    expect(selective.calibrations[0]?.validationReceipt.driftStatus).toBe("current");

    const extractorPrior = {
      ...original,
      validationReceipt: {
        ...original.validationReceipt,
        componentVersions: original.validationReceipt.componentVersions.map((item) =>
          item.role === "extractor" ? { ...item, componentVersion: "0" } : item
        )
      }
    } as WorkspaceCalibration;
    const extractor = buildWorkspaceCalibrationsDetailed(index, [extractorPrior]);
    expect(extractor.execution.recomputedSections).toEqual(expect.arrayContaining(["capabilities", "modules"]));
    expect(extractor.calibrations[0]?.validationReceipt.observedDrift.some((item) => item.reason === "extractor_version_changed")).toBe(true);
  });

  it("classifies eligibility separately from membership without hiding eligible ambiguity or unclassified entities", () => {
    const index = moduleIndex();
    const eligibility = classifyModuleEligibility(index.graph, "node:test");
    const decision = (entity: GraphEntity) => eligibility.find((item) => item.entityId === entity.id);
    expect(decision(index.fixture.routeOrders!)?.eligibilityClass).toBe("module_anchor");
    expect(decision(index.fixture.ordersHandler!)?.eligibilityClass).toBe("module_member");
    expect(decision(index.fixture.ordersAction!)?.eligibilityClass).toBe("module_member");
    expect(decision(index.fixture.storageService!)?.eligibilityClass).toBe("shared_platform");
    expect(decision(index.fixture.generated!)?.eligibilityClass).toBe("generated");
    expect(decision(index.fixture.test!)?.eligibilityClass).toBe("test_only");
    expect(decision(index.fixture.migration!)?.eligibilityClass).toBe("technical_internal");
    expect(decision(index.fixture.legacy!)?.eligibilityClass).toBe("archive_legacy");
    expect(decision(index.fixture.repositoryEntity!)?.eligibilityClass).toBe("non_module_eligible");
    expect(eligibility.every((item) => item.reason.length > 0 && item.evidence.length > 0 && item.profileId === "node:test" && item.generation === index.graph.snapshotId)).toBe(true);

    const discovery = discoverCalibrationModules(index.graph, index.workspace, "node:test");
    expect(discovery.moduleQuality.moduleEligibleEntities).toBe(
      discovery.moduleQuality.classifiedEligibleEntities +
      discovery.moduleQuality.unclassifiedEligibleEntities +
      discovery.moduleQuality.ambiguousEligibleEntities
    );
    expect(discovery.moduleQuality.nonEligibleEntities).toBeGreaterThan(0);
    expect(discovery.memberships.find((item) => item.entityId === index.fixture.generated!.id)?.moduleIds).toEqual([]);
    expect(discovery.memberships.find((item) => item.entityId === index.fixture.ambiguous!.id)?.classification).toBe("ambiguous");
    expect(discovery.memberships.find((item) => item.entityId === index.fixture.orphan!.id)?.classification).toBe("unclassified");
  });

  it("distinguishes route-only technical candidates from stronger multi-layer modules and evaluates an oracle only after discovery", () => {
    const index = moduleIndex();
    const discovery = discoverCalibrationModules(index.graph, index.workspace, "node:test");
    const technical = discovery.modules.find((item) => item.key === "route:probe");
    const domain = discovery.modules.find((item) => item.key === "route:orders");
    expect(technical).toMatchObject({ routeOnly: true, candidateClass: "technical_endpoint", confidence: "may" });
    expect(domain?.routeOnly).toBe(false);
    expect(domain?.evidenceLayerCount).toBeGreaterThanOrEqual(3);
    const recall = evaluateCalibrationReferenceRecall(discovery.modules, [
      { areaId: "orders", aliases: ["orders"] },
      { areaId: "accounts", aliases: ["accounts"] },
      { areaId: "uploads", aliases: ["uploads"] },
      { areaId: "missing", aliases: ["not-present"] }
    ]);
    expect(recall.represented).toBe(3);
    expect(recall.results.find((item) => item.areaId === "missing")?.status).toBe("missing");
  });

  it("bounds modules after grouping repeated anchors and treats Server Actions as members", () => {
    const base = moduleIndex();
    const builder = new InMemoryGraphBuilder("grouped-module-anchor-fixture");
    for (let index = 0; index < 129; index += 1) {
      builder.addEntity({
        key: `route:alpha:${index}`,
        kind: "route",
        name: `GET /api/alpha/${index}`,
        attributes: {
          internalTemplate: `/api/alpha/${index}`,
          path: `src/app/api/alpha/${index}/route.ts`,
          entryKind: "nextjs_route_method"
        }
      });
    }
    builder.addEntity({
      key: "route:zeta",
      kind: "route",
      name: "GET /api/zeta",
      attributes: {
        internalTemplate: "/api/zeta",
        path: "src/app/api/zeta/route.ts",
        entryKind: "nextjs_route_method"
      }
    });
    const action = builder.addEntity({
      key: "action:zeta",
      kind: "api_operation",
      name: "updateZeta",
      attributes: {
        path: "src/actions/zeta.ts",
        entryKind: "nextjs_server_action"
      }
    });
    const graph = builder.build();
    const discovery = discoverCalibrationModules(graph, base.workspace, "node:test");
    expect(discovery.modules.map((item) => item.label)).toEqual(["alpha", "zeta"]);
    expect(classifyModuleEligibility(graph, "node:test").find((item) =>
      item.entityId === action.id
    )?.eligibilityClass).toBe("module_member");
  });

  it("validates a bounded deterministic mix of forward, reverse, cross-module, authorization, storage and linked-test paths", () => {
    const index = moduleIndex();
    const calibration = buildWorkspaceCalibrations(index)[0] as WorkspaceCalibration;
    const validated = calibration.goldenPaths.filter((item) => item.validationState === "validated");
    const entityById = new Map(index.graph.entities.map((item) => [item.id, item]));
    expect(validated.length).toBeGreaterThanOrEqual(6);
    expect(new Set(validated.flatMap((item) => item.moduleIds)).size).toBeGreaterThanOrEqual(4);
    expect(validated.some((item) => item.direction === "forward")).toBe(true);
    expect(validated.some((item) => item.direction === "reverse")).toBe(true);
    expect(validated.some((item) => item.direction === "forward" &&
      item.entityIds.includes(index.fixture.ordersAction!.id) &&
      item.entityIds.some((id) => entityById.get(id)?.kind === "database_object")
    )).toBe(true);
    expect(validated.some((item) => item.direction === "reverse" &&
      item.entityIds.includes(index.fixture.ordersAction!.id) &&
      item.entityIds.some((id) => entityById.get(id)?.kind === "database_object")
    )).toBe(true);
    expect(validated.some((item) => item.moduleIds.length > 1)).toBe(true);
    expect(validated.some((item) => item.requiredEdges.includes("applies_to"))).toBe(true);
    expect(validated.some((item) => item.entityIds.includes(index.fixture.storageService!.id))).toBe(true);
    expect(validated.every((item) => item.completeness?.state === "complete" && item.validationEvidenceIds.length > 0)).toBe(true);
    expect(calibration.goldenPaths.some((item) => item.validationState === "proposed")).toBe(true);
    const validatedWithoutGeneration = {
      ...calibration,
      goldenPaths: calibration.goldenPaths.map((item, pathIndex) =>
        pathIndex === calibration.goldenPaths.indexOf(validated[0]!)
          ? (({ lastSuccessfulGeneration: _generation, ...withoutGeneration }) =>
              withoutGeneration)(item)
          : item
      )
    };
    expect(() => calibrationSemanticRecordJson(validatedWithoutGeneration))
      .toThrow(/Validated golden path generation/u);

    const proposedIndex = calibration.goldenPaths.findIndex((item) =>
      item.validationState === "proposed"
    );
    const historicalGeneration = "snapshot:historical" as SnapshotId;
    const historicalProvisional = {
      ...calibration,
      goldenPaths: calibration.goldenPaths.map((item, pathIndex) =>
        pathIndex === proposedIndex
          ? { ...item, lastSuccessfulGeneration: historicalGeneration }
          : item
      ),
      semanticDigest: ""
    };
    const historical = {
      ...historicalProvisional,
      ...createCalibrationSemanticDigests(historicalProvisional)
    };
    const historicalRoundTrip = decodeCalibrationStorageRecord(
      calibrationSemanticRecordJson(historical)
    ) as WorkspaceCalibration;
    expect(historicalRoundTrip.goldenPaths[proposedIndex]?.lastSuccessfulGeneration)
      .toBe(historicalGeneration);
    const incomplete = validateGoldenPaths(index, [{
      ...validated[0]!, validationState: "proposed", driftState: "not_checked",
      uncertaintyBoundaries: ["dynamic-sql"], validationEvidenceIds: []
    }], 1);
    expect(incomplete[0]?.validationState).toBe("proposed");
    expect(incomplete[0]?.failureReason).toMatch(/completeness|source evidence/u);
    expect(calibration.goldenPaths.map((item) => item.pathId)).toEqual([...calibration.goldenPaths.map((item) => item.pathId)].sort());
    const repeated = buildWorkspaceCalibrations(index)[0] as WorkspaceCalibration;
    expect(repeated.seeds.map((item) => item.seedId)).toEqual(calibration.seeds.map((item) => item.seedId));
    expect(repeated.profileRecommendations.map((item) => item.profileId)).toEqual(calibration.profileRecommendations.map((item) => item.profileId));
  });
});
