import { extractTypeScriptFile } from "../../src/core/extraction/typescript-extractor.js";
import { prepareBuiltInSourceIntent, createBuiltInDatabaseAdapterRegistry } from "../../src/adapters/database/index.js";
import { discoverGitWorkspace } from "../../src/core/workspace/git-workspace.js";
import { inputCoverage } from "../../src/core/application/input-coverage.js";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  renameSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { AtlasEngine } from "../../src/core/application/atlas-engine.js";
import {
  compactFileInventory, diagnose, diagnoseFiles, diagnoseLocators,
  entryPoints,
  reviewImpact, summarizeImpact,
} from "../../src/core/application/change-workflow.js";
import type { DependencyEdge, EntityId, GraphEntity } from "../../src/core/domain/index.js";
import { pathQuery, resolveEntityReference } from "../../src/core/application/graph-queries.js";
import { reviewCommits } from "../../src/adapters/review/commit-review.js";
import { releaseReadiness } from "../../src/core/application/release-readiness.js";

const dirs: string[] = [];
const tmp = () => {
  const p = mkdtempSync(path.join(os.tmpdir(), "atlas-review-test-"));
  dirs.push(p);
  return p;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
import { androidServiceAssociations } from "../../src/core/application/android-service-association.js";

function fixture() {
  const root = tmp(),
    scratch = tmp();
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const save = (file: string, data: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), data);
  };
  git("init");
  git("config", "user.name", "Atlas");
  git("config", "user.email", "qa@example.invalid");
  git("config", "core.autocrlf", "false");
  save(
    "src/cost.ts",
    "export function computeTotal(n:number) {\n  return n + 1;\n}\n",
  );
  save(
    "src/cart.ts",
    "import { computeTotal } from './cost';\nexport function cartTotal() { return computeTotal(2); }\n",
  );
  save(
    "tests/cart.test.ts",
    "import { test } from 'node:test';\nimport { cartTotal } from '../src/cart';\ntest('cart total', () => cartTotal());\n",
  );
  save("docs.md", "text");
  git("add", ".");
  git("commit", "-m", "first");
  return { root, scratch, git, save };
}

it("finds a stack frame and keeps partial or ambiguous selections explicit", () => {
  const f = fixture();
  const i = new AtlasEngine().index(f.root, ["node:test"]);
  expect(
    entryPoints(i, "Error\n    at computeTotal (src/cost.ts:2:4)")[0],
  ).toMatchObject({ name: "computeTotal", path: "src/cost.ts" });
  expect(diagnose(i, "compute total").selection).toBe("choose_candidate");
  expect(diagnose(i, "doesnotexistxyz").selection).toBe("no_match");
  const result = reviewImpact(i, [
    resolveEntityReference(i, "src/cost.ts#computeTotal"),
  ]);
  expect(result.consumers.some((c) => c.name === "cartTotal")).toBe(true);
  expect(
    result.tests.some(
      (t) =>
        t.test.path === "tests/cart.test.ts" &&
        t.chain.some((e) => e.relation === "tests"),
    ),
  ).toBe(true);
  expect(
    reviewImpact(i, [resolveEntityReference(i, "src/cost.ts#computeTotal")], 0)
      .truncated,
  ).toBe(true);
});

it("ranks described declarations above mocks, result types and unrelated test names", () => {
  const f = fixture();
  f.save("src/delivery.ts", [
    "export interface ReplayQueuedDeliveryEventResult { received: boolean }",
    "export function replayQueuedDeliveryEvent(): ReplayQueuedDeliveryEventResult { return {received:true}; }",
    "export function replayDeliveryEvent() { return false; }"
  ].join("\n"));
  f.save("tests/delivery.test.ts", "export const mockReplayQueuedDeliveryEvent = () => ({ received: true });");
  f.save("tests/navigation.test.ts", "export function acceptsOnlyTheExactMainFrameAndReturnsOnlyToThePackagedShell() {}");
  f.save("src/billing/lookup.ts", "export function lookup() { return 'billing'; }");
  f.save("src/tenant/settings.ts", "export function lookup() { return 'settings'; }");
  const index = new AtlasEngine().index(f.root, ["node:test"]);
  const description = "Find the function we use to replay a queued delivery event and show the callers and tests affected by changing what it returns.";
  expect(entryPoints(index, description)[0]).toMatchObject({
    name: "replayQueuedDeliveryEvent", path: "src/delivery.ts", reason: "identifier_words"
  });
  expect(diagnose(index, description).selection).toBe("choose_candidate");
  expect(entryPoints(index, "Find the function that replays queued delivery events.")[0]?.name)
    .toBe("replayQueuedDeliveryEvent");
  expect(entryPoints(index, "Find the interface for the result of a queued delivery event replay.")[0]?.name)
    .toBe("ReplayQueuedDeliveryEventResult");
  expect(entryPoints(index, "Find the lookup function for tenant settings.")[0]?.path).toBe("src/tenant/settings.ts");
  expect(entryPoints(index, "src/delivery.ts#replayDeliveryEvent")[0]?.reason).toBe("exact_locator");
});

it("ranks Kotlin methods by their own names and uses the owner to disambiguate them", () => {
  const f = fixture();
  f.save("app/src/main/kotlin/demo/AppLanguage.kt", "package demo\nenum class AppLanguage { English }");
  f.save("app/src/main/kotlin/demo/UserSessionManager.kt", [
    "package demo",
    "class UserSessionManager {",
    "  fun saveAppLanguage(language: AppLanguage) = Unit",
    "  fun clear() = Unit",
    "}",
    "class BillingCache { fun clear() = Unit }",
  ].join("\n"));
  const index = new AtlasEngine().index(f.root, ["node:development"]);
  expect(entryPoints(index, "Find the method that saves the app language preference.")[0]?.name)
    .toBe("UserSessionManager.saveAppLanguage");
  expect(entryPoints(index, "Find the method that clears the billing cache.")[0]?.name)
    .toBe("BillingCache.clear");
});

it("follows imported Kotlin receiver annotations through members, parameters and lexical shadowing", () => {
  const f = fixture();
  const source = "app/src/main/kotlin";
  const targetFile = source + "/data/Session.kt";
  const fieldFile = source + "/ui/Screen.kt";
  const parameterFile = source + "/ui/Rendering.kt";
  const shadowFile = source + "/ui/Unrelated.kt";
  f.save(targetFile, "package data\nclass Session { fun save() = Unit }");
  f.save(fieldFile, [
    "package ui", "import data.Session", "interface Handler { fun notifyReady() }", "class Screen {",
    "  private lateinit var holder: Session",
    "  fun onRender() { callback(object : Handler { override fun notifyReady() { holder.save() } }) }", "}"
  ].join("\n"));
  f.save(parameterFile, [
    "package ui", "import data.Session as ImportedSession",
    "fun draw(holder: ImportedSession) { holder.save() }"
  ].join("\n"));
  f.save(shadowFile, [
    "package ui", "import data.Session", "class Other { fun save() = Unit }",
    "fun mock(holder: Session) { callback { holder -> holder.save() } }",
    "fun shadow(holder: Session) { val holder = Other(); holder.save() }"
  ].join("\n"));
  const index = new AtlasEngine().index(f.root, ["node:development"]);
  const target = targetFile + "#Session.save";
  const report = diagnoseFiles(index, target).impact!;
  expect(report.files.map(item => item.path)).toEqual([parameterFile, fieldFile].sort());
  expect(summarizeImpact(index, [target]).reports[0]).toMatchObject({
    counts: { locations: { directPossible: 2 } }
  });
  expect(index.graph.edges.some(edge => edge.condition === "kotlin-typed-receiver")).toBe(false);
});

it("includes source-text tests only when a verified read and assertion reach the selected declaration", () => {
  const f = fixture();
  f.save("src/dispatch.ts", [
    "export function dispatchEvent() { return guardEventBeforeDispatch(); }",
    "function guardEventBeforeDispatch() { return 'guarded'; }",
    "export function unrelated() { return 'other'; }"
  ].join("\n"));
  const reader = [
    "import { readFileSync } from 'node:fs';",
    "import path from 'node:path';",
    "const root = process.cwd();",
    "function read(p: string) { return readFileSync(path.join(root, p), 'utf8'); }",
    "const source = read('src/dispatch.ts');"
  ];
  f.save("tests/guard.test.ts", [...reader,
    "test('source contract', () => expect(source).toContain('guardEventBeforeDispatch'));"].join("\n"));
  f.save("tests/transformed.test.ts", [...reader.slice(0, 3),
    "function read(p: string) { return readFileSync(path.join(root, p), 'utf8').slice(0, 4); }",
    ...reader.slice(4), "test('other text', () => expect(source).toContain('guardEventBeforeDispatch'));"].join("\n"));
  f.save("tests/shadowed.test.ts", [...reader,
    "function expect(_: string) { return { toContain(_: string) {} }; }",
    "test('other assertion', () => expect(source).toContain('guardEventBeforeDispatch'));"].join("\n"));
  f.save("tests/negative.test.ts", [...reader,
    "test('no text', () => expect(source).not.toContain('guardEventBeforeDispatch'));"].join("\n"));
  f.git("add", ".");
  f.git("commit", "-m", "add source contracts");
  const index = new AtlasEngine().index(f.root, ["node:development"]);
  const target = "src/dispatch.ts#dispatchEvent";
  const report = diagnose(index, target).impact!;
  expect(report.tests.map(row => row.test.path)).toEqual(["tests/guard.test.ts"]);
  expect(report.tests[0]?.chain[0]).toMatchObject({
    relation: "tests", confidence: "may", location: { path: "tests/guard.test.ts", startLine: 6 }
  });
  expect(diagnoseFiles(index, target).impact?.files.map(row => row.path)).toContain("tests/guard.test.ts");
  expect(diagnose(index, "src/dispatch.ts#unrelated").impact?.tests).toEqual([]);
  expect(diagnose(index, target, 0).impact?.tests).toEqual([]);
  f.save("tests/guard.test.ts", "test('changed since indexing', () => {});");
  expect(diagnose(index, target).impact?.tests).toEqual([]);
});

it("follows declarations selected by file and narrows a staged and unstaged diff to changed declarations", () => {
  const f = fixture();
  const target = "src/cost.ts";
  const original = [
    "export function computeTotal(n: number) {",
    "  return n + 1;",
    "}",
    "export function computeRebate(n: number) {",
    "  return n - 1;",
    "}",
    ""
  ].join("\n");
  f.save(target, original);
  f.save("src/rebates.ts", "import { computeRebate } from './cost';\nexport const rebate = computeRebate(10);\n");
  f.git("add", ".");
  f.git("commit", "-m", "add independent symbol");
  f.save(target, original.replace("n + 1", "n + 2"));
  f.git("add", target);
  f.save(target, original.replace("n + 1", "n + 3"));

  const index = new AtlasEngine().index(f.root, ["node:test"]);
  const full = diagnoseFiles(index, target).impact!;
  expect(full.files.map(row => row.path)).toEqual(expect.arrayContaining(["src/cart.ts", "src/rebates.ts"]));
  const scoped = diagnoseFiles(index, target, undefined, undefined, undefined, true).impact!;
  expect(scoped.search.changes).toMatchObject({ scope: "changed_declarations", ranges: 1, baselineReviewNeeded: true });
  expect(scoped.files.map(row => row.path)).toContain("src/cart.ts");
  expect(scoped.files.map(row => row.path)).not.toContain("src/rebates.ts");
  const [summary] = summarizeImpact(index, [target], undefined, undefined, true).reports;
  expect(summary).toMatchObject({ counts: { files: scoped.page.totalFiles, tests: scoped.totalTests },
    followUp: { paths: [target], workflow: { kind: "files", changed: true } } });
  expect(summary?.firstRead?.length).toBeLessThanOrEqual(5);

  f.save(target, "// module-level edit\n" + original);
  const outsideDeclaration = new AtlasEngine().index(f.root, ["node:test"]);
  expect(diagnoseFiles(outsideDeclaration, target, undefined, undefined, undefined, true).impact?.search.changes)
    .toMatchObject({ scope: "whole_file" });
});

it("ranks signature witnesses, retains re-exports, and checks a saved plan against the working copy", () => {
  const f = fixture();
  f.save("src/public.ts", "export { computeTotal as total } from './cost';\n");
  f.git("add", "src/public.ts");
  f.git("commit", "-m", "expose total");
  f.save("src/cart.ts", "import { computeTotal } from './cost';\nexport function cartTotal() { return computeTotal(5); }\n");
  f.save("src/extra.ts", "export const extra = 1;\n");
  const index = new AtlasEngine().index(f.root, ["node:test"]);
  const target = "src/cost.ts#computeTotal";
  const details = () => summarizeImpact(index, [target], undefined, undefined, false,
    {intent: "signature", includeExcerpt: true, plannedFiles: ["src/cart.ts"]});
  const summary = details();
  expect(summary.planComparison).toMatchObject({state:"compared", outsidePlan:1, insidePlan:1, examplesOutsidePlan:["src/extra.ts"]});
  const report = summary.reports[0]!;
  expect(report.firstRead).toEqual(expect.arrayContaining([
    expect.objectContaining({path:"src/cart.ts", line:2, range:{startLine:1,endLine:2}, excerptState:"verified",
      excerpt:expect.stringContaining("computeTotal(5)"), witness:expect.objectContaining({hops:1})}),
    expect.objectContaining({path:"src/public.ts", reason:"exports", line:1}),
    expect.objectContaining({path:"tests/cart.test.ts", test:true})
  ]));
  expect(report.coverage).toHaveProperty("examinedScope.frontierNeighbors");
  expect(report).toMatchObject({ targetRead:{ path:"src/cost.ts", reason:"declaration" } });
  expect(summarizeImpact(index,[target]).reports[0]?.firstRead?.every(row => !("excerpt" in row))).toBe(true);
  f.save("src/cart.ts", "export const changed = true;\n");
  expect(details().reports[0]!.firstRead?.find(row => row.path === "src/cart.ts")?.excerpt).toBeUndefined();
  expect(details().reports[0]!.firstRead?.find(row => row.path === "src/cart.ts")?.excerptState).toBe("stale");
});

it("offers a scoped next check when traversal stops or a reached input failed analysis", () => {
  const f = fixture();
  const index = new AtlasEngine().index(f.root, ["node:test"]);
  const target = "src/cost.ts#computeTotal";
  expect(summarizeImpact(index, [target], 0).reports[0]).toMatchObject({
    completeness: "incomplete",
    nextChecks: [expect.objectContaining({ kind: "follow_frontier", path: "src/cart.ts", reason: "depth" })]
  });
  const partial = { ...index, scope: { ...index.scope, parseFailures: [
    { path: "src/cart.ts", extractorId: "test-extractor", message: "Selected input failed" },
    { path: "src/unrelated.ts", extractorId: "test-extractor", message: "Unrelated input failed" }
  ] } };
  expect(summarizeImpact(partial, [target]).reports[0]?.nextChecks).toEqual([
    expect.objectContaining({ kind: "inspect_input", path: "src/cart.ts", reason: "Selected input failed" })
  ]);
});

it("compares indexed dependencies across an overlay, pages rechecks and keeps moved evidence stable", () => {
  const f = fixture();
  const target = "src/cost.ts#computeTotal";
  f.save("src/preexisting.ts", "export const preexisting = true;");
  f.save("src/drop.ts", "import { computeTotal } from './cost'; export const drop = computeTotal(1);");
  const baseline = new AtlasEngine().index(f.root, ["node:test"]);
  rmSync(path.join(f.root, "src/drop.ts"));
  f.save("src/cart.ts", "\nimport { computeTotal } from './cost';\nexport function cartTotal() { return computeTotal(2); }\n");
  for (let i = 0; i < 13; i++) {
    f.save(`src/new-${i}.ts`, `import { computeTotal } from './cost'; export const value${i} = computeTotal(${i});`);
  }
  const current = new AtlasEngine().index(f.root, ["node:test"]);
  const run = (verificationCursor?: string, depth?: number) => summarizeImpact(current, [target], depth, undefined,
    false, { plannedFiles: ["src/cart.ts"], verificationCursor }, { baseline, current });
  const summary = run();
  expect(summary.planComparison).toMatchObject({ changedFiles: 15, insidePlan: 1, outsidePlan: 14 });
  expect(summary.reports[0]).toMatchObject({
    firstRead: expect.arrayContaining([expect.objectContaining({ path: "src/cart.ts", sourceChange: "modified" })]),
    comparison: {
      state: "compared", fileDelta: { added: 13, removed: 1 },
      relations: { counts: { added: expect.any(Number), removed: expect.any(Number) } },
      verifyAgain: { total: expect.any(Number), nextCursor: expect.any(String) }
    }
  });
  const delta = summary.reports[0]!.comparison!;
  if (delta.state !== "compared") throw new Error("Missing comparison");
  const next = delta.verifyAgain.nextCursor!;
  const second = run(next).reports[0]!.comparison!;
  if (second.state !== "compared") throw new Error("Missing comparison page");
  const verified = [...delta.verifyAgain.files, ...second.verifyAgain.files];
  expect(new Set(verified.map(file => file.path)).size).toBe(delta.verifyAgain.total);
  expect(verified).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "src/drop.ts", membership: "left", readFrom: "baseline_graph" })
  ]));
  expect(delta.relations.examples.some(edge => edge.from === "cartTotal" || edge.to === "cartTotal")).toBe(false);
  expect(() => run(next, 1)).toThrow("Invalid verification cursor");

  f.save("src/cost.ts", "export const replacement = true;");
  const removed = new AtlasEngine().index(f.root, ["node:test"]);
  expect(summarizeImpact(removed, [target], undefined, undefined, false, {}, { baseline, current: removed })
    .reports[0]?.comparison).toMatchObject({ state: "compared", completeness: "incomplete",
    selection: { before: "resolved", after: "no_match" } });
});

it("traces plain Node HTTP routes, manifest tests, and a source-proven PostgreSQL migration loader", () => {
  const f = fixture();
  f.save("package.json", JSON.stringify({ scripts: {
    "test:integration": "tsx scripts/check-server.ts",
    "test:unsafe-shape": "echo x && node scripts/unrelated.ts"
  } }));
  f.save("src/server.ts", [
    "import { createServer } from 'node:http';",
    "function overview() { return 'ok'; }",
    "declare const db: { query(sql: string): Promise<unknown> };",
    "export const server = createServer(async (req, res) => {",
    "  const url = new URL(req.url ?? '/', 'http://localhost');",
    "  const pathname = url.pathname;",
    "  if (req.method === 'GET' && pathname === '/overview') {",
    "    await db.query('SELECT * FROM runtime_events');",
    "    res.end(overview());",
    "  }",
    "});"
  ].join("\n"));
  f.save("src/ui.ts", [
    "async function api(url: string, body?: unknown) {",
    "  return fetch(url, { method: body === undefined ? 'GET' : 'POST' });",
    "}",
    "export const response = api('/overview');",
    "fetch('https://unrelated.example/overview');"
  ].join("\n"));
  f.save("scripts/check-server.ts", [
    "const port = 4318;",
    "const base = 'http://127.0.0.1:' + port;",
    "await fetch(base + '/overview');"
  ].join("\n"));
  f.save("scripts/unrelated.ts", "fetch('https://unrelated.example/overview');");
  f.save("scripts/overview-probe.ts", [
    "export async function inspect(base: string) {",
    "  return fetch(`${base}/overview`, { method: 'GET' });",
    "}",
    "export async function change(base: string) {",
    "  return fetch(`${base}/overview`, { method: 'POST' });",
    "}"
  ].join("\n"));
  f.save("src/store.ts", [
    "import pg from 'pg';",
    "import { readdir, readFile } from 'node:fs/promises';",
    "export async function migrate(client: pg.Client) {",
    "  const files = (await readdir('store/schema')).filter(name => name.endsWith('.sql')).sort();",
    "  for (const file of files) {",
    "    const sql = await readFile('store/schema/' + file, 'utf8');",
    "    await client.query(sql);",
    "  }",
    "}"
  ].join("\n"));
  f.save("store/schema/001_initial.sql", "CREATE TABLE public.runtime_events (id bigint PRIMARY KEY);");
  f.save("unrelated/migrations/001.sql", "CREATE TABLE public.unrelated (id bigint);");
  const profiles = ["node:development"];
  const prep = prepareBuiltInSourceIntent(discoverGitWorkspace(f.root), profiles);
  expect(prep.catalogs, JSON.stringify({
    projects: prep.discovery.projects.map(project => [project.rootPath, project.migrations.length, project.issues]),
    reductions: prep.reductions.map(result => result.diagnostics.map(item => [item.code, item.message]))
  })).toHaveLength(1);
  expect(prep.catalogs[0]?.adapter.dialect).toBe("postgresql");
  const index = new AtlasEngine({ databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry() })
    .index(f.root, profiles, "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const route = resolveEntityReference(index, "GET /overview");
  expect(route.kind).toBe("route");
  const report = diagnoseFiles(index, "GET /overview").impact!;
  expect(report.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "src/ui.ts" }),
    expect.objectContaining({ path: "scripts/check-server.ts", isTest: true })
  ]));
  expect(report.files.map(item => item.path)).not.toContain("scripts/unrelated.ts");
  const summary = summarizeImpact(index, ["GET /overview"], undefined, undefined, false, { incomingHttp: true });
  expect(summary.reports[0]?.coverage).toMatchObject({
    incomingHttp: { matches: 1, candidates: [
      { path: "scripts/overview-probe.ts", line: 2, method: "GET", requestPath: "/overview",
        reason: "runtime_base_url_unverified", matchingRoutes: 1 }
    ] }
  });
  expect(report.files.map(item => item.path)).not.toContain("scripts/overview-probe.ts");
  const table = resolveEntityReference(index, "public.runtime_events");
  const allowedRelations = ["contains", "executes", "migrates"] as const;
  const fromFile = pathQuery(index, "src/store.ts", table.id, 8, 500, {allowedRelations});
  expect(fromFile.found).toBe(true);
  expect(fromFile.edges.map(edge => edge.relation)).toEqual(["contains", "executes", "migrates"]);
  expect(pathQuery(index, "src/store.ts", table.id, 8, 500, {allowedRelations:["executes","migrates"]}).found).toBe(false);
  expect(pathQuery(index, "src/ui.ts", table.id, 8, 500, {allowedRelations}).found).toBe(false);
  const routeToTable = index.graph.edges.find(edge => edge.source === route.id &&
    edge.target === table.id && edge.relation === "reads");
  expect(routeToTable?.evidence).toContainEqual(expect.objectContaining({ confidence: "may",
    location: expect.objectContaining({ path: "src/server.ts", startLine: 8 }) }));
  expect(index.graph.entities.some(entity => entity.name === "public.unrelated")).toBe(false);
  expect(index.scope.skippedInputs.map(input => input.path)).not.toContain("store/schema/001_initial.sql");
});

it("keeps an indexed method reachable through an awaited fixture's constructed member", () => {
  const f = fixture();
  f.save("src/kernel.ts", "export class DemoKernel { overview() { return 1; } }");
  f.save("src/fixture.ts", [
    "import { DemoKernel } from './kernel.js';",
    "export async function makeFixture(): Promise<{ kernel: any }> {",
    "  const kernel = new DemoKernel();",
    "  kernel.overview();",
    "  return { kernel };",
    "}",
  ].join("\n"));
  f.save("tests/kernel.test.ts", [
    "import { makeFixture } from '../src/fixture.js';",
    "const fixture = await makeFixture();",
    "fixture.kernel.overview();"
  ].join("\n"));
  const index = new AtlasEngine().index(f.root, ["node:development"]);
  const method = index.graph.entities.find(entity =>
    entity.kind === "symbol" && entity.attributes.path === "src/kernel.ts" &&
    (entity.name === "overview" || entity.name.endsWith(".overview")));
  expect(method).toBeDefined();
  expect(index.graph.edges).toContainEqual(expect.objectContaining({
    relation: "may_call", target: method!.id,
    evidence: expect.arrayContaining([expect.objectContaining({
      location: expect.objectContaining({ path: "tests/kernel.test.ts", startLine: 3 })
    })])
  }));
});

it("follows node-postgres transaction callbacks and excludes proven non-SQL execute arguments", () => {
  const f = fixture();
  f.save("src/database.ts", [
    "import pg from 'pg';",
    "import { readdir, readFile } from 'node:fs/promises';",
    "export async function migrate(client: pg.Client) {",
    "  const files = (await readdir('store/schema')).filter(name => name.endsWith('.sql')).sort();",
    "  for (const file of files) {",
    "    const sql = await readFile('store/schema/' + file, 'utf8');",
    "    await client.query(sql);",
    "  }",
    "}",
    "export class DB {",
    "  readonly pool = new pg.Pool();",
    "  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>) {",
    "    const c = await this.pool.connect();",
    "    return fn(c);",
    "  }",
    "}"
  ].join("\n"));
  f.save("src/consumer.ts", [
    "import { DB } from './database.js';",
    "class Runner { execute(args: string[]) { return args.length; } }",
    "class Terminal { execute(actor: { role: 'owner' }) { return actor.role; } }",
    "class SqlWrapper { execute(sql: { text: string }) { return sql.text; } }",
    "new Runner().execute(['inspect', 'local']);",
    "new Terminal().execute({ role: 'owner' });",
    "const prepared = { text: (globalThis as any).sql };",
    "new SqlWrapper().execute(prepared);",
    "export const result = await new DB().transaction(async c => c.query('SELECT * FROM events'));",
    "export const system = await new DB().transaction(async c => c.query('SELECT * FROM pg_catalog.pg_roles'));",
    "export const uncertain = await new DB().transaction(async c => c.query('SELECT * FROM pg_database'));",
    "export const other = await new DB().transaction(async c => c.query('SELECT * FROM app.pg_roles'));"
  ].join("\n"));
  f.save("store/schema/001_initial.sql", "CREATE TABLE public.events (id bigint PRIMARY KEY);");
  const profiles = ["node:development"];
  const prep = prepareBuiltInSourceIntent(discoverGitWorkspace(f.root), profiles);
  const index = new AtlasEngine({ databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry() })
    .index(f.root, profiles, "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const pg = index.graph.entities.find(entity => entity.kind === "external_service" && entity.name === "pg");
  expect(pg).toBeDefined();
  expect(index.graph.edges).toContainEqual(expect.objectContaining({
    target: pg!.id,
    evidence: expect.arrayContaining([expect.objectContaining({
      location: expect.objectContaining({ path: "src/consumer.ts", startLine: 9 })
    })])
  }));
  const migration = index.graph.entities.find(entity => entity.kind === "migration" &&
    entity.name === "store/schema/001_initial.sql");
  const events = index.graph.entities.find(entity => entity.kind === "database_object" &&
    entity.name === "public.events");
  expect(migration).toBeDefined();
  expect(events).toBeDefined();
  expect(index.graph.edges.filter(edge => edge.target === migration!.id)).toContainEqual(expect.objectContaining({
    relation: "executes",
    evidence: expect.arrayContaining([expect.objectContaining({
      confidence: "may",
      location: expect.objectContaining({ path: "src/database.ts", startLine: 7 })
    })])
  }));
  expect(index.graph.edges.filter(edge => edge.source === migration!.id)).toContainEqual(expect.objectContaining({
    target: events!.id,
    relation: "migrates"
  }));
  const migrationQuery = index.graph.entities.find(entity => entity.kind === "query" &&
    entity.attributes.path === "src/database.ts" && entity.attributes.dynamicReason === "nonliteral");
  expect(migrationQuery).toBeDefined();
  expect(index.graph.edges.filter(edge => edge.source === migrationQuery!.id)).toContainEqual(expect.objectContaining({
    relation: "executes", target: migration!.id
  }));
  const systemRelations = index.graph.entities.filter(entity => entity.kind === "external_service" &&
    entity.attributes.externalKind === "system_relation");
  expect(systemRelations.map(entity => entity.name).sort()).toEqual(["pg_catalog.pg_database", "pg_catalog.pg_roles"]);
  const platformReads = index.graph.edges.filter(edge => edge.relation === "reads" &&
    systemRelations.some(entity => entity.id === edge.target)).flatMap(edge => edge.evidence);
  expect(platformReads.map(item => [item.confidence, item.location?.startLine]).sort()).toEqual([["may", 10], ["may", 11]]);
  const uncertaintySites = index.graph.entities.filter(entity => entity.kind === "query" &&
    entity.attributes.path === "src/consumer.ts" && entity.attributes.dynamicReason).map(entity => entity.id);
  expect(uncertaintySites).toHaveLength(1);
  expect(index.graph.edges).toContainEqual(expect.objectContaining({
    target: uncertaintySites[0], evidence: expect.arrayContaining([expect.objectContaining({
      location: expect.objectContaining({ startLine: 8 })
    })])
  }));
});

it("keeps the executable test chain visible when broad references exhaust the entity budget", () => {
  const f = fixture();
  for (let i = 0; i < 12; i++) {
    f.save(`src/alias-${i}.ts`, `import {computeTotal} from './cost'; export const alias${i} = computeTotal;`);
  }
  const index = new AtlasEngine().index(f.root, ["node:test"]);
  const result = diagnose(index, "src/cost.ts#computeTotal", 5, 6).impact!;
  expect(result.tests.some(t => t.test.path === "tests/cart.test.ts")).toBe(true);
  expect(result.bounds.entities).toBeGreaterThan(0);
  expect(result.directConsumers + result.indirectConsumers + result.tests.length).toBeLessThanOrEqual(6);
});

it("reports the stopped reverse edge, file format totals and literal resource tests", () => {
  const f = fixture();
  f.save("schema/check.sql", "select 1;");
  f.save("schema/other.sql", "select 2;");
  f.save("schema/normalized.sql", "select 3;");
  f.save("schema/parsed.sql", "select 4;");
  f.save("schema/imported-cwd.sql", "select 5;");
  f.save("tests/schema.test.ts", [
    "import {readFileSync as read} from 'node:fs'; import {join} from 'node:path';",
    "read(join(process.cwd(), 'schema/check.sql'), 'utf8');",
    "import {cwd as current} from 'node:process'; read(join(current(), 'schema/imported-cwd.sql'));",
    "const norm = (file: string) => read(join(process.cwd(), 'schema', file), 'utf8').trim();",
    "function parse(file: string) { const content = read(join(process.cwd(), file), 'utf8'); return content.length; }",
    "norm('normalized.sql'); parse('schema/parsed.sql');",
    "function conditional(file: string) { if (false) read(join(process.cwd(), file)); }",
    "conditional('schema/other.sql');",
    "function shadow(read: Function) { read(join(process.cwd(), 'schema/other.sql')); }",
    "read(join(process.cwd(), 'schema/other.sql', 'extra'));"
  ].join("\n"));
  const ix = new AtlasEngine().index(f.root, ["node:test"]);
  const full = diagnose(ix, "schema/check.sql");
  expect(full.impact?.tests.map(t => t.test.path)).toContain("tests/schema.test.ts");
  for (const file of ["schema/normalized.sql", "schema/parsed.sql", "schema/imported-cwd.sql"]) {
    expect(diagnose(ix, file).impact?.tests.map(t => t.test.path)).toContain("tests/schema.test.ts");
  }
  expect(ix.graph.entities.find(e => e.name === "schema/other.sql")).toBeUndefined();
  const stopped = diagnose(ix, "schema/check.sql", 0).impact;
  expect(stopped?.bounds.depth).toBeGreaterThan(0);
  expect(stopped?.frontier[0]).toMatchObject({ reason: "depth", relation: "tests" });
  const locators = ["src/cart.ts#cartTotal","schema/check.sql"];
  expect(diagnoseLocators(ix, locators)).toEqual({reports: locators.map(loc => diagnose(ix, loc))});
  expect(diagnoseLocators(ix, [locators[0]!])).toEqual(diagnose(ix, locators[0]!));
  const cover = inputCoverage(ix.scope);
  expect(cover.groups.reduce((n, g) => n + g.count, cover.otherInputs)).toBe(cover.skipped);
  expect(cover.groups.some(g => g.format === "sql" && g.role === "code_or_build")).toBe(true);
});

it("keeps exact file-reading contract tests visible when diagnosing a Next.js route", () => {
  const f = fixture();
  const checkout = "src/app/api/checkout/route.ts";
  const health = "src/app/api/health/route.ts";
  const contract = "tests/request-bounds.test.ts";
  f.save("package.json", JSON.stringify({ dependencies: { next: "15.0.0" } }));
  f.save("package-lock.json", JSON.stringify({ lockfileVersion: 3,
    packages: { "node_modules/next": { version: "15.0.0" } } }));
  f.save(checkout, "export function POST() { return Response.json({ accepted: true }); }");
  f.save(health, "export function GET() { return Response.json({ healthy: true }); }");
  f.save(contract, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');",
    `const cases = [{file: ${JSON.stringify(checkout)}, label: 'request'}]`,
    "  .map(({file, ...checks}) => ({ source: read(file), ...checks }));",
    "export const lengths = cases.map(test => test.source.length);"
  ].join("\n"));
  const workspace = discoverGitWorkspace(f.root);
  const profiles = ["node:test"];
  const prep = prepareBuiltInSourceIntent(workspace, profiles);
  const index = new AtlasEngine({ databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry() })
    .index(f.root, profiles, "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);

  const selected = diagnose(index, "POST /api/checkout");
  expect(selected.selection).toBe("resolved");
  expect(selected.impact?.tests).toContainEqual(expect.objectContaining({
    test: expect.objectContaining({ path: contract }),
    chain: [expect.objectContaining({ relation: "tests", confidence: "may",
      location: expect.objectContaining({ path: contract }) })]
  }));
  expect(diagnoseFiles(index, "POST /api/checkout").impact?.files).toContainEqual(
    expect.objectContaining({ path: contract, isTest: true })
  );
  expect(diagnoseFiles(index, "GET /api/health").impact?.files.map(row => row.path)).not.toContain(contract);
});

it("matches standalone release DDL with exact signatures while preserving uncertain deployment", () => {
  const f = fixture();
  const ddl = "CREATE FUNCTION public.quote(p integer) RETURNS integer LANGUAGE sql AS $$ SELECT p $$;";
  f.save("supabase/config.toml", 'project_id = "store"');
  f.save("supabase/migrations/20260101000000_catalog.sql", [
    ddl,
    "CREATE FUNCTION public.twice(p integer) RETURNS integer LANGUAGE sql AS $$",
    "SELECT public.quote(p) +",
    "       public.quote(p); $$;"
  ].join("\n"));
  f.save("releases/proposed.sql", ddl.replace("SELECT p", "SELECT p+1"));
  f.save("releases/other.sql", ddl.replace("p integer", "p text"));
  const ws = discoverGitWorkspace(f.root);
  const prep = prepareBuiltInSourceIntent(ws, ["node:test"]);
  const ix = new AtlasEngine({databaseAdapterRegistry:createBuiltInDatabaseAdapterRegistry()})
    .index(f.root, ["node:test"], "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const diagnosis = diagnose(ix, "public.quote(integer)");
  const callerId = diagnose(ix, "public.twice(integer)").candidates[0]?.id;
  expect(diagnosis.incomingSites?.filter(site => site.caller === callerId && site.confidence === "confirmed")
    .map(site => site.location.startLine).sort()).toEqual([3, 4]);
  const caller = diagnosis.impact?.consumers.find(c => c.path === "releases/proposed.sql");
  expect(caller?.chain[0]).toMatchObject({relation:"references", confidence:"may"});
  expect(diagnoseFiles(ix, "supabase/migrations/20260101000000_catalog.sql").impact?.files.map(row => row.path))
    .toContain("releases/proposed.sql");
  expect(diagnose(ix, "public.quote(integer)").impact?.consumers.some(c => c.path === "releases/other.sql")).toBe(false);
  expect(ix.scope.skippedInputs.find(i => i.path === "releases/proposed.sql")?.reason).toContain("remaining statements");
});

it("traverses routine source contracts and disjoint overloads in an independent project", () => {
  const f = fixture();
  const migration = "supabase/migrations/20260101000000_pricing.sql";
  f.save("supabase/config.toml", 'project_id = "pricing"');
  f.save(migration, [
    "CREATE TABLE public.prices (amount integer);",
    "CREATE FUNCTION public.price(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$;",
    "CREATE FUNCTION public.price(a integer,b integer) RETURNS integer LANGUAGE sql AS $$ SELECT a+b $$;",
    "CREATE FUNCTION public.quote() RETURNS integer LANGUAGE sql AS $$",
    "SELECT coalesce(public.price(p.amount,1),0) FROM public.prices p $$;"
  ].join("\n"));
  f.save("scripts/quote.mjs", "db.query('SELECT * FROM public.quote()');");
  f.save("tests/price.test.ts", "expect(source).not.toContain('quote(');");
  f.save("tools/order.py", "order=['quote']\nrows.sort(key=lambda x:order.index(x['name']))\n");
  const lookup = "supabase/migrations/20260102000000_update.sql";
  f.save(lookup, "DO $$ BEGIN SELECT pg_get_functiondef('public.quote()'::regprocedure) INTO ddl; END $$;");
  const ws = discoverGitWorkspace(f.root);
  const prep = prepareBuiltInSourceIntent(ws, ["node:test"]);
  const ix = new AtlasEngine({databaseAdapterRegistry:createBuiltInDatabaseAdapterRegistry()})
    .index(f.root, ["node:test"], "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const seed = resolveEntityReference(ix, "public.quote()");
  const target = resolveEntityReference(ix, "public.price(integer,integer)");
  expect(ix.graph.edges.find(e => e.source === seed.id && e.target === target.id && e.relation === "executes")?.evidence)
    .toContainEqual(expect.objectContaining({confidence:"confirmed",location:expect.objectContaining({path:migration,startLine:5,startColumn:17})}));
  expect(ix.graph.edges.some(e => e.source === seed.id && e.target === resolveEntityReference(ix, "public.price(integer)").id)).toBe(false);
  for (const [file, relation] of [[migration,"migrates"],[lookup,"references"],["scripts/quote.mjs","executes"],
    ["tests/price.test.ts","tests"],["tools/order.py","references"]] as const) {
    expect(ix.graph.edges.some(e => e.target === seed.id && e.relation === relation && e.evidence.some(v => v.location?.path === file))).toBe(true);
    expect(diagnoseFiles(ix,seed.id).impact?.files.map(row=>row.path)).toContain(file);
  }
});

it("updates catalog call arity when a replacement adds a default", () => {
  const f = fixture();
  const ddl = "CREATE FUNCTION public.cost(p integer) RETURNS integer LANGUAGE sql AS $$ SELECT p $$;";
  f.save("supabase/config.toml", 'project_id = "store"');
  f.save("supabase/migrations/20260101000000_catalog.sql", ddl+"\n"+ddl.replace("CREATE FUNCTION","CREATE OR REPLACE FUNCTION").replace("p integer","p integer DEFAULT 1"));
  f.save("supabase/migrations/20260102000000_call.sql","CREATE FUNCTION public.report() RETURNS integer LANGUAGE sql AS $$ SELECT public.cost(); $$;");
  f.save("release/report.sql","CREATE FUNCTION app.total() RETURNS integer LANGUAGE sql AS $$ SELECT public.cost(); $$;");
  const ws = discoverGitWorkspace(f.root);
  const prep = prepareBuiltInSourceIntent(ws, ["node:test"]);
  const ix = new AtlasEngine({databaseAdapterRegistry:createBuiltInDatabaseAdapterRegistry()})
    .index(f.root, ["node:test"], "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const cost = prep.catalogs.flatMap(catalog => catalog.objects).find(object => object.identity.name==="cost");
  expect(cost?.attributes).toMatchObject({argumentNames:["p"],requiredArgumentNames:[],minPositionalArguments:0,maxPositionalArguments:1});
  expect(diagnose(ix,"public.cost(integer)").incomingSites).toContainEqual(expect.objectContaining({relation:"executes",
    confidence:"confirmed", location:expect.objectContaining({path:"supabase/migrations/20260102000000_call.sql"})}));
  expect(diagnose(ix,"public.cost(integer)").incomingSites).toContainEqual(expect.objectContaining({
    relation:"executes", location:expect.objectContaining({path:"release/report.sql"})}));
});

it("indexes source-only routines and qualified calls without a catalog", () => {
  const f = fixture();
  f.save("scripts/a.sql", "CREATE FUNCTION app.cost(p integer DEFAULT 1) RETURNS integer LANGUAGE sql AS $$ SELECT p $$;");
  f.save("scripts/b.sql", "CREATE FUNCTION app.total() RETURNS integer LANGUAGE sql AS $$ SELECT app.cost(); $$;");
  f.save("scripts/unnamed.sql", "CREATE FUNCTION app.scale(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$;");
  f.save("scripts/use.sql", "CREATE FUNCTION app.use() RETURNS integer LANGUAGE sql AS $$ SELECT app.scale(1) + app.total(); $$;");
  f.save("scripts/other.sql", "CREATE FUNCTION other.cost() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;");
  const ws = discoverGitWorkspace(f.root);
  const prep = prepareBuiltInSourceIntent(ws, ["node:test"]);
  const ix = new AtlasEngine({databaseAdapterRegistry:createBuiltInDatabaseAdapterRegistry()})
    .index(f.root, ["node:test"], "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const target = diagnose(ix, "app.cost(integer)");
  expect(target.candidates[0]).toMatchObject({path:"scripts/a.sql",line:1});
  expect(target.incomingSites).toContainEqual(expect.objectContaining({relation:"executes",confidence:"may",
    location:expect.objectContaining({path:"scripts/b.sql",startLine:1})}));
  expect(diagnose(ix, "other.cost()").incomingSites).toEqual([]);
  for (const seed of ["app.total()", "app.scale(integer)"])
    expect(diagnose(ix, seed).incomingSites).toContainEqual(expect.objectContaining({relation:"executes",
      location:expect.objectContaining({path:"scripts/use.sql"})}));
});

it("pages consumers, tests and the traversal boundary with generation-bound cursors", () => {
  const f = fixture();
  for (let n = 0; n < 16; n++) {
    f.save("src/use"+n+".ts", "import {computeTotal} from './cost'; export function use(){return computeTotal(1)}");
    f.save("tests/use"+n+".test.ts", "import {test} from 'node:test'; import {use} from '../src/use"+n+"'; test('use',()=>use());");
  }
  const ix = new AtlasEngine().index(f.root, ["node:test"]);
  const seed = "src/cost.ts#computeTotal";
  const first = diagnose(ix, seed).impact!;
  expect(first.tests).toHaveLength(12);
  const second = diagnose(ix, seed, 7, 150, first.page.nextCursor!).impact!;
  expect(new Set([...first.tests,...second.tests].map(t=>t.test.id)).size).toBe(first.page.totalTests);
  expect(() => diagnose(ix, "src/cart.ts#cartTotal", 7, 150, first.page.nextCursor!)).toThrow(/cursor/i);
  const stopped = diagnose(ix, seed, 0).impact!;
  expect(stopped.page.totalFrontier).toBeGreaterThan(12);
  const more = diagnose(ix, seed, 0, 150, stopped.page.nextCursor!).impact!;
  expect(more.frontier.length).toBeGreaterThan(0);
  expect(diagnose(ix, more.frontier[0]!.next).selection).toBe("resolved");
});

it("retains confirmed call paths alongside shorter imports and separate physical SQL evidence", () => {
  const f = fixture();
  const ix = new AtlasEngine().index(f.root, ["node:test"]);
  const seed = resolveEntityReference(ix, "src/cost.ts#computeTotal");
  const entity = (name: string): GraphEntity => ({...seed, name, id: ("symbol:" + name) as EntityId, attributes: {path: name + ".ts"}});
  const [a, b, x, test, weak, acl] = ["a","b","x","feature","weak","acl"].map(entity) as
    [GraphEntity, GraphEntity, GraphEntity, GraphEntity, GraphEntity, GraphEntity];
  const edge = (from: GraphEntity, to: GraphEntity, relation: DependencyEdge["relation"], file: string,
    confidence: "confirmed" | "may" = "confirmed", stale = false): DependencyEdge => ({
    id: [from.id,to.id,file].join("/"), source: from.id, target: to.id, relation, directed: true,
    evidence: [{...ix.graph.edges[0]!.evidence[0]!, confidence, stale, location: {path:file, startLine:1, startColumn:1}}]
  });
  const graph = {...ix.graph, entities: [seed,a,b,x,test,weak,acl], edges: [
    edge(x,seed,"imports","x.ts"), edge(test,x,"tests","feature.ts"),
    edge(b,seed,"calls","b.ts"), edge(a,b,"calls","a.ts","may"), edge(a,b,"calls","a.ts"),
    edge(test,a,"tests","feature.ts"), edge(weak,a,"tests","weak.ts","may"),
    edge(acl,seed,"grants_on","grant.sql"), edge(acl,seed,"grants_on","stale.sql","confirmed",true)
  ]};
  const result = diagnoseFiles({...ix,graph}, seed.id).impact!;
  expect(result.files).toContainEqual(expect.objectContaining({path:"feature.ts", isTest:true, onConfirmedTestChain:true}));
  expect(result.files).toContainEqual(expect.objectContaining({path:"a.ts", onConfirmedTestChain:true}));
  expect(result.files).toContainEqual(expect.objectContaining({path:"weak.ts", isTest:true, verifyFirst:false}));
  expect(result.files).toContainEqual(expect.objectContaining({path:"grant.sql", directRelations:["grants_on"]}));
  expect(result.files.map(row => row.path)).not.toContain("stale.sql");
  expect(diagnoseFiles({...ix,graph}, seed.id, 2).impact!.files.find(row => row.path === "feature.ts")?.onConfirmedTestChain).toBe(false);

  const noRoom = diagnoseFiles({...ix,graph},seed.id,0).impact!;
  expect(noRoom).toMatchObject({completeness:"incomplete",traversalTruncated:true,verificationStrategy:"no_files_in_scope"});
  expect(noRoom.gaps).toContain("no_test_in_examined_scope");

  const browserOnlyTest = edge(test,a,"tests","feature.ts");
  const mixed = {...ix, scope: {...ix.scope,profiles:["node:test","browser:test"]}, graph: {...graph, edges:[
    edge(b,seed,"calls","b.ts"), edge(a,b,"calls","registry.ts"),
    {...browserOnlyTest,evidence:browserOnlyTest.evidence.map(ev=>({...ev,profile:"browser:test"}))}
  ]}};
  const mixedFiles = diagnoseFiles(mixed,seed.id).impact!.files;
  expect(mixedFiles).toContainEqual(expect.objectContaining({path:"feature.ts",isTest:true,verifyFirst:false}));
  expect(mixedFiles).toContainEqual(expect.objectContaining({path:"registry.ts",onConfirmedTestChain:false}));
  const uncertain = diagnoseFiles({...ix,graph:{...graph,edges:[edge(a,seed,"may_call","a.ts","may")]}},seed.id).impact!;
  expect(uncertain.verificationStrategy).toBe("all_files");
  expect(uncertain.files).toContainEqual(expect.objectContaining({path:"a.ts",verifyFirst:true}));

  const many = Array.from({length:101}, (_,i) => entity("consumer"+i));
  const wide = {...ix,graph:{...graph, entities:[seed,...many], edges:many.map(item=>edge(item,seed,"calls",String(item.attributes.path)))}};
  const first = diagnoseFiles(wide,seed.id).impact!;
  const more = diagnoseFiles(wide,seed.id,7,150,first.page.nextCursor!).impact!;
  expect(new Set([...first.files,...more.files].map(row=>row.path)).size).toBe(101);
  expect(more.page.nextCursor).toBeNull();
  const compact = compactFileInventory(wide, seed.id).impact!;
  const remaining = compactFileInventory(wide, seed.id, 7, 150, compact.page.nextCursor!).impact!;
  expect(compact.page).toEqual(first.page);
  expect(remaining.page).toEqual(more.page);
  expect([...compact.files, ...remaining.files].map(row => row.path))
    .toEqual([...first.files, ...more.files].map(row => row.path));
  expect(() => compactFileInventory(wide, seed.id, 6, 150, compact.page.nextCursor!)).toThrow(/cursor/i);
  expect(() => diagnoseFiles(wide,seed.id,6,150,first.page.nextCursor!)).toThrow(/cursor/i);
  expect(() => diagnoseFiles(wide,many[0]!.id,7,150,first.page.nextCursor!)).toThrow(/cursor/i);
  expect(() => diagnoseFiles(wide,"missingxyz",7,150,first.page.nextCursor!)).toThrow(/cursor/i);
});

it("reserves direct references before indirect executable consumers and identifies both frontiers", () => {
  const f = fixture();
  const ix = new AtlasEngine().index(f.root, ["node:test"]);
  const seed = resolveEntityReference(ix, "src/cost.ts#computeTotal");
  const node = (name: string): GraphEntity => ({ ...seed, id: ("symbol:"+name) as EntityId, name, attributes: { path: name+".ts" } });
  const caller = node("caller"), indirect = node("indirect"), direct = node("direct");
  const edge = (source: GraphEntity, target: GraphEntity, relation: "calls" | "references"): DependencyEdge =>
    ({ id: source.id + target.id, source: source.id, target: target.id, relation, directed: true,
      evidence: [{ ...ix.graph.edges[0]!.evidence[0]!, stale: false, location: {path: source.name+".ts", startLine: 7, startColumn: 1} }] });
  const graph = { ...ix.graph, entities:[seed, caller, indirect, direct],
    edges:[edge(caller,seed,"calls"), edge(direct,seed,"references"), edge(indirect,caller,"calls")] };
  for (const [depth, nodes, reason] of [[5,3,"entities"],[1,10,"depth"]] as const) {
    const report = diagnoseFiles({...ix,graph}, seed.id, depth, nodes).impact!;
    expect(report.files.map(row => row.path)).toEqual(expect.arrayContaining(["direct.ts","caller.ts"]));
    expect(report.files.map(row => row.path)).not.toContain("indirect.ts");
    expect(report.frontier.examplesByLimit[reason]).toMatchObject({at:caller.id, next:indirect.id, reason, nextDepth:2,
      current:{path:"caller.ts"}, neighbor:{path:"indirect.ts"},location:{path:"indirect.ts",startLine:7}});
  }
  const aggregate = node("GeneratedSchema"), importer = node("schemaImporter");
  const declaration = edge(aggregate,caller,"references");
  const generated = {...declaration,evidence:declaration.evidence.map(e=>({...e,sourceTruthClass:"SOURCE_GENERATED_TYPE" as const}))};
  const schemaGraph = {...graph,entities:[seed,caller,indirect,direct,aggregate,importer],
    edges:[edge(caller,seed,"calls"),generated,edge(indirect,caller,"references"),edge(direct,indirect,"references"),
      edge(importer,aggregate,"references")]};
  const focused = diagnoseFiles({...ix,graph:schemaGraph},seed.id,8,4).impact!;
  expect(focused.files.map(f=>f.path)).toContain("direct.ts");
  expect(focused.files.map(f=>f.path)).not.toContain("GeneratedSchema.ts");
  const inclusive = diagnoseFiles({...ix,graph:schemaGraph},seed.id,8,20).impact!;
  expect(inclusive.files.find(f=>f.path==="schemaImporter.ts")?.onlyViaAggregateSchema).toBe(true);
  expect(inclusive.files.find(f=>f.path==="direct.ts")?.onlyViaAggregateSchema).toBe(false);
  const receipt: GraphEntity = {...node("receipt"),kind:"database_object",attributes:{objectKind:"catalog_receipt"}};
  const metadataGraph = {...graph,entities:[seed,caller,receipt,indirect],
    edges:[edge(caller,seed,"calls"),edge(receipt,seed,"references"),edge(indirect,receipt,"references")]};
  const withoutMetadata = diagnoseFiles({...ix,graph:metadataGraph},seed.id).impact!;
  expect(withoutMetadata.catalogEvidence).toMatchObject({receiptCount:1,examples:[{id:receipt.id}]});
  expect(withoutMetadata.totalConsumers).toBe(1);
  expect(withoutMetadata.files.map(f=>f.path)).not.toContain("indirect.ts");

  const many = Array.from({length:160}, (_,i)=>node("reader"+i));
  const large = {...ix,graph:{...graph,entities:[seed,...many],edges:many.map(reader=>edge(reader,seed,"calls"))}};
  const first = diagnoseFiles(large,seed.id).impact!;
  expect(first.search).toMatchObject({expanded:true,initialBounds:{maxEntities:150,entityStops:11}});
  expect(first.page.totalFiles).toBe(160);
  expect(first.traversalTruncated).toBe(false);
  const rest = diagnoseFiles(large,seed.id,undefined,undefined,first.page.nextCursor!).impact!;
  expect(new Set([...first.files,...rest.files].map(row=>row.path)).size).toBe(160);
  for (const [depth,entities] of [[7,undefined],[undefined,150]] as const) {
    const bounded = diagnoseFiles(large,seed.id,depth,entities).impact!;
    expect(bounded.search.expanded).toBe(false);
    expect(bounded.page.totalFiles).toBe(149);
    expect(bounded.traversalTruncated).toBe(true);
  }
});

it("finds snapshot-verified PostgreSQL source mentions without treating a test string as a graph edge", () => {
  const f = fixture();
  f.save("checks/contract.sql", "SELECT pg_get_functiondef('private.atlas_cost(uuid, integer)'::regprocedure);");
  f.save("checks/consumer.mjs", 'const query = "select * from private.atlas_cost($1, $2)";');
  writeFileSync(path.join(f.root, "checks/encoded.mjs"), Buffer.from(
    '\uFEFFconst query = "select * from private.atlas_cost($1, $2)";', "utf16le"));
  f.save("checks/negative.py", 'assert "atlas_cost" not in request');
  f.save("checks/unrelated.sql", "select private.atlas_cost_old();");
  f.save("checks/notes.md", "private.atlas_cost(uuid,integer)");
  const ix = new AtlasEngine().index(f.root, ["node:test"]);
  const template = resolveEntityReference(ix, "src/cost.ts#computeTotal");
  const seed: GraphEntity = {...template,kind:"database_object",name:"private.atlas_cost(uuid,integer)",
    attributes:{dialect:"postgresql",objectKind:"function"}};
  const result = diagnoseFiles({...ix,graph:{...ix.graph,entities:[seed],edges:[]}},seed.id).impact!;
  expect(result.files).toHaveLength(0);
  const other = {...seed, name:"private.unmentioned_uuid_lookup(uuid)"};
  const empty = diagnoseFiles({...ix,graph:{...ix.graph,entities:[other],edges:[]}},other.id).impact!;
  expect(empty.sourceVerification).toMatchObject({ matches: [], uncheckedFiles: 0 });
  expect(result.sourceVerification?.uncheckedFiles).toBe(0);
  expect(result.sourceVerification?.matches.map(m=>[m.path,m.sites[0]?.spelling])).toEqual([
    ["checks/consumer.mjs","qualified_name"],["checks/contract.sql","signature"],
    ["checks/negative.py","identifier"],["checks/encoded.mjs","qualified_name"]
  ]);
});

it("keeps native Date results separate from rewritten or shadowed methods", () => {
  const f = fixture();
  f.save("src/native.js","const d = new Date(); const iso = d.toISOString(); iso.split('T'); new Date().toISOString().slice(0,10);");
  f.save("src/replaced.js","const d = new Date(); const copy = d; copy.toISOString = () => ({split(){}}); d.toISOString().split('T');");
  f.save("src/proto.js","Date.prototype.toISOString = () => ({split(){}}); new Date().toISOString().split('T');");
  f.save("src/shadow.js","class Date {toISOString(){return {split(){}}}} new Date().toISOString().split('T');");
  f.save("src/factory.js","Array.from = () => ({map(){}}); Array.from([]).map(x=>x);");
  const files = discoverGitWorkspace(f.root).inputs;
  function runtime(file: string) {
    return extractTypeScriptFile(files.find(input => input.path === "src/"+file+".js")!)
      .calls.filter(call => call.runtimeBoundary === "ecmascript").map(call => call.calleeName);
  }
  expect(runtime("native")).toEqual(expect.arrayContaining(["split","slice"]));
  for (const file of ["shadow","replaced","proto"]) expect(runtime(file)).not.toContain("split");
  expect(runtime("factory")).not.toContain("map");
});

it("maps module-scoped Node process calls only to a matching runtime profile", () => {
  const f = fixture();
  f.save("src/tool.mjs","process.exit(1);\nprocess.stdout.write('x');\nfunction fake(process){ process.exit = () => 0; }");
  f.save("src/local.mjs","const process = { exit(){}, stdout:{write(){}} }; process.exit(); process.stdout.write('x');");
  f.save("src/patched.mjs","process.exit = () => {}; process.exit(1);");
  for (const profile of ["node:development","browser:development","edge:development"]) {
    const ix = new AtlasEngine().index(f.root,[profile]);
    const target = ix.graph.entities.find(entity => entity.name === "runtime:node");
    const sites = ix.graph.edges.filter(edge => edge.target === target?.id).flatMap(edge => edge.evidence.map(e=>e.location));
    const hits = sites.filter(site=>site?.path==="src/tool.mjs").map(site=>site!.startLine);
    expect(hits.sort()).toEqual(profile.startsWith("node:") ? [1,2] : []);
    expect(sites.some(site=>site?.path==="src/local.mjs" || site?.path==="src/patched.mjs")).toBe(false);
  }
});

it("follows a configured Android POST to the database and reports the first unproven process transition", () => {
  const f = fixture();
  const android = "mobile/src/main/kotlin/demo/";
  const src = android + "Delivery.kt";
  f.save("package.json", JSON.stringify({name:"warehouse", dependencies:{next:"15.0.0","@supabase/supabase-js":"2.0.0"}}));
  f.save("package-lock.json", JSON.stringify({lockfileVersion:3,packages:{
    "":{dependencies:{next:"15.0.0","@supabase/supabase-js":"2.0.0"}},
    "node_modules/next":{version:"15.0.0"},"node_modules/@supabase/supabase-js":{version:"2.0.0"}
  }}));
  f.save("supabase/config.toml", 'project_id = "warehouse"');
  f.save("supabase/migrations/20260101000000_bins.sql", [
    "CREATE TABLE public.bins (id integer);",
    "CREATE FUNCTION public.count_bins() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM public.bins; $$;"
  ].join("\n"));
  f.save("src/app/api/warehouse/count/route.ts", [
    "import {createClient} from '@supabase/supabase-js';",
    "export async function POST() { const db = createClient('https://example.invalid','fixture');",
    "return Response.json(await db.rpc('count_bins')); }"
  ].join("\n"));
  f.save("public/.well-known/assetlinks.json", JSON.stringify([{relation:["delegate_permission/common.handle_all_urls"],
    target:{namespace:"android_app",package_name:"demo.mobile",sha256_cert_fingerprints:[Array(32).fill("AA").join(":")]}}]));
  f.save("mobile/build.gradle", [
    'android {','namespace "demo"', 'defaultConfig {', 'applicationId "demo.mobile"',
    "def apiBase = System.getenv('WAREHOUSE_ORIGIN')", "buildConfigField 'String', 'BASE', apiBase",'}','}'
  ].join("\n"));
  f.save(src, [
    "package demo","import java.net.URL","import java.net.HttpURLConnection",
    'private const val DEST = "/api/warehouse/count"',
    "class Transport {",
    'fun retry(path: String): Int { return send(path) }',
    'fun send(path: String): Int = dispatch("POST", path)',
    'fun fetch(path: String): Int = dispatch("GET", path)',
    "private fun dispatch(verb: String, route: String): Int {",
    "val origin = BuildConfig.BASE","val url = URL(origin + route)",
    "val conn = url.openConnection() as HttpURLConnection","conn.requestMethod = verb",
    "return conn.responseCode","}","}",
    'object Endpoints { const val SAVE = "/api/warehouse/count" }',
    "class Delivery(private val remote: Transport, private val substitute: ((String) -> Int)? = null) {",
    'companion object { fun choose(code: Int): Int { val path = when(code) { 1 -> Endpoints.SAVE; else -> "/warehouse/missing" }; return Transport().send(path) } }',
    'fun template(q: String): Int = remote.send("$DEST?q=$q")',
    'fun count(): Int = remote.send("/api/warehouse/count")',
    'fun injected(): Int = substitute?.invoke("/api/warehouse/count") ?: remote.send("/api/warehouse/count")',
    'fun different(): Int = substitute?.invoke("/api/warehouse/not-the-same") ?: remote.send("/api/warehouse/count")',
    'fun wrong(): Int = remote.fetch("/api/warehouse/count")',
    'fun dead(): Int { if (false) return remote.send("/api/warehouse/count"); return 0 }',
    'fun foreign(): Int = remote.send("https://other.invalid/api/warehouse/count")',
    "private val lazyApi by lazy { Transport() }",
    'fun recover(): Int = lazyApi.retry(DEST)',
    'fun search(q: String): Int = Transport().retry("/api/warehouse/count?q=$q")',
    'fun dynamic(path: String): Int = lazyApi.retry(path)',
    'fun missing(): Int = remote.send("/warehouse/absent")',
    'fun shadow(remote: String): String = remote.trim()',"}"
  ].join("\n"));
  const test = "mobile/src/test/kotlin/demo/DeliveryTest.kt";
  const otherApp = "other/src/test/kotlin/demo/DeliveryTest.kt";
  const mockContract = [
    "package demo", "import org.junit.Test", "import org.junit.Assert.assertEquals",
    "class DeliveryTest { @Test fun count() { review() }", "private fun review() {",
    'val client = Delivery(Transport(), substitute = { path -> assertEquals("/api/warehouse/count", path); 1 })',
    "client.injected()", "} }"
  ].join("\n");
  f.save(test, mockContract);
  f.save(otherApp, mockContract);
  f.save("mobile/src/test/kotlin/demo/OtherPathTest.kt", mockContract
    .replace("class DeliveryTest", "class OtherPathTest").replace("/api/warehouse/count", "/api/warehouse/not-the-same"));
  f.git("add", ".");
  f.git("commit", "-m", "warehouse mobile and server");
  const ws = discoverGitWorkspace(f.root);
  const prep = prepareBuiltInSourceIntent(ws, ["node:development"]);
  const index = new AtlasEngine({databaseAdapterRegistry:createBuiltInDatabaseAdapterRegistry()})
    .index(f.root, ["node:development"], "full", prep.analysisContextId, prep.catalogs, undefined, prep.graphExtensions);
  const lookup = (name: string) => index.graph.entities.find(e=>e.name===name)!;
  const endpoint = lookup("POST /api/warehouse/count");
  expect(endpoint).toBeDefined();
  expect(androidServiceAssociations(ws)("mobile", "BASE", "demo")).toBe("");
  const http = index.graph.edges.filter(e=>e.relation==="may_call" && e.target===endpoint.id && e.evidence.some(v=>v.extractorId==="jvm-source"));
  expect(http.map(e=>e.source).sort()).toEqual(["Delivery.count","Delivery.injected","Delivery.different","Delivery.recover","Delivery.search","Delivery.Companion.choose","Delivery.template"].map(s=>lookup(s).id).sort());
  const contractEdges = index.graph.edges.filter(e=>e.relation==="tests" && e.target===endpoint.id &&
    e.condition==="Android HTTP contract via substituted transport");
  expect(contractEdges).toHaveLength(1);
  expect(contractEdges[0]?.evidence[0]).toMatchObject({confidence:"may",location:{path:test,startLine:6}});
  expect(diagnoseFiles(index,endpoint.id).impact?.files).toContainEqual(expect.objectContaining({
    path:test,isTest:true,httpContractTest:true,verifyFirst:true
  }));
  expect(http.every(e=>e.relation==="may_call")).toBe(true);
  for (const [name,reason] of [["dynamic","path_argument_not_statically_bound"],["missing","route_method_or_path_missing"]] as const) {
    expect(diagnoseLocators(index,[lookup("Delivery."+name).id],1,8,undefined,"forward")).toMatchObject({
      androidHttp:{sites:expect.arrayContaining([expect.objectContaining({status:"stopped",reason})])}
    });
  }
  expect(http[0]!.evidence[0]).toMatchObject({confidence:"may",provenance:"static_source"});
  const route = "src/app/api/warehouse/count/route.ts#POST";
  const path = pathQuery(index,lookup("Delivery.count").id,lookup("public.bins").id,12,500,
    {requiredIntermediates:[endpoint.id,lookup("public.count_bins()").id]});
  expect(path.found).toBe(true);
  const trace = diagnoseLocators(index,[lookup("Delivery.count").id,endpoint.id,lookup("Delivery.foreign").id],8,100,undefined,"forward",true);
  expect(trace).toMatchObject({processTrace:{firstUnprovenTransition:2,runtimeExecutionClaimed:false,
    transitions:[{status:"dependency_path",certainty:"may"},{status:"no_indexed_path"}]}});
  const bounded = diagnoseLocators(index,[lookup("Delivery.count").id,endpoint.id],8,1,undefined,"forward",true);
  expect(bounded).toMatchObject({processTrace:{firstUnprovenTransition:1,transitions:[{status:"search_truncated",reason:"NODE_BOUND_REACHED"}]}});
  const forward = diagnoseLocators(index,[route],3,30,undefined,"forward");
  expect(forward).toMatchObject({direction:"forward",impact:null,forward:{runtimeExecutionClaimed:false}});
  expect(() => diagnoseLocators(index,[route],3,30,"page:000000000000000000000000.12","forward")).toThrow(/cursor/u);
}, 60_000);

it("preserves locations through Kotlin labeled trailing lambdas and reports unrelated syntax failures", () => {
  const f = fixture();
  f.save("app/Target.kt","package app\nobject Target { fun hit() {} }");
  f.save("app/Consumer.kt",[
    "package app", "object Consumer {", "fun run() {",
    "  optional(Unit) operation@{ Target.hit() }", "}", "fun run(x: Int) {}", "}"
  ].join("\n"));
  f.save("app/Broken.kt","package app\nobject Broken { fun broken( }");
  const ix = new AtlasEngine().index(f.root, ["node:test"]);
  expect(ix.scope.parseFailures.some(item=>item.path==="app/Consumer.kt")).toBe(false);
  expect(ix.scope.parseFailures.some(item=>item.path==="app/Broken.kt")).toBe(true);
  const target = ix.graph.entities.find(item=>item.name==="Target.hit")!;
  expect(ix.graph.edges.some(edge=>edge.target===target.id && edge.relation==="may_call" &&
    edge.evidence.some(item=>item.location?.path==="app/Consumer.kt" && item.location.startLine===4))).toBe(true);
});

it("resolves pg query receivers and array methods with a separate same-named local client", () => {
  const f = fixture();
  f.save("src/query.ts", [
    "import {Pool} from 'pg'; const pool = new Pool();",
    "export async function getRows() { const client = await pool.connect();",
    "return (await client.query('SELECT 1')).rows.map(row => row); }",
    "class Local { query() { return 3; } }",
    "export function shadow() { return new Local().query(); }"
  ].join("\n"));
  const ix = new AtlasEngine().index(f.root, ["node:development"]);
  const deps = (name: string) => diagnose(ix, "src/query.ts#" + name).dependencies;
  expect(deps("getRows").map(e => e.name)).toContain("pg");
  expect(deps("getRows").map(e => e.name)).toContain("runtime:ecmascript");
  expect(deps("shadow").map(e => e.name)).not.toContain("pg");
});

it("reviews both Git trees, renames, deleted consumers and uncommitted overlay isolation", () => {
  const f = fixture();
  const base = f.git("rev-parse", "HEAD");
  renameSync(
    path.join(f.root, "src/cost.ts"),
    path.join(f.root, "src/price.ts"),
  );
  f.git("rm", "src/cart.ts");
  f.save(
    "src/order.ts",
    "import { computeTotal } from './price';\nexport const order = computeTotal(3);\n",
  );
  f.save("docs.md", "updated");
  f.git("add", ".");
  f.git("commit", "-m", "change");
  const head = f.git("rev-parse", "HEAD");
  f.save("src/price.ts", "export const dirtyOverlay = 1;");
  const dirty = f.git("status", "--porcelain");
  const r = reviewCommits(f.root, base, head, ["node:test"], f.scratch);
  expect(
    r.changes.some(
      (c) =>
        c.status === "R" &&
        c.before === "src/cost.ts" &&
        c.after === "src/price.ts",
    ),
  ).toBe(true);
  expect(r.changes.some((c) => c.after === "docs.md")).toBe(false);
  expect(
    r.before?.selected.flatMap((s) => s.symbols.map((i) => i.name)),
  ).toContain("cartTotal");
  expect(
    r.after?.selected.flatMap((s) => s.symbols.map((i) => i.name)),
  ).toContain("computeTotal");
  expect(JSON.stringify(r)).not.toContain("dirtyOverlay");
  expect(f.git("status", "--porcelain")).toBe(dirty);
  expect(() =>
    reviewCommits(f.root, "--invalid", head, ["node:test"], f.scratch),
  ).toThrow();
});

it("verifies signed release and correlated runtime evidence and rejects the wrong target", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "pem" }).toString();
  const target = {
    projectId: "project:fixture",
    revision: "a".repeat(40),
    environment: "TEST",
    deployment: "build-10",
  };
  const now = Date.parse("2026-01-01T01:00:00Z");
  const stages = ["capture", "finalize", "publish"];
  const observations = [
    "schema",
    "migrations",
    "configuration",
    "client_versions",
    ...stages,
  ].map((check, i) => ({
    check,
    result: "pass",
    source: "test-observer",
    observedAt: new Date(now - (8 - i) * 1000).toISOString(),
    correlationId: "job-1",
  }));
  const pack = (events: typeof observations) => {
    const bytes = Buffer.from(
      JSON.stringify({ version: 1, ...target, observations: events }),
    );
    return {
      payload: bytes.toString("base64url"),
      signature: sign(null, bytes, privateKey).toString("base64url"),
    };
  };
  const sameTime = pack(observations.map(o => ({...o, observedAt: new Date(now).toISOString()})));
  expect(releaseReadiness(target,sameTime,key,stages,now).verdict).toBe("unverified");
  const partial = releaseReadiness(target, pack(observations.filter(o => o.check !== "finalize")), key, stages, now);
  expect(partial.runtime).toMatchObject({ verified: false, observedPrefix: ["capture"], nextMissingStage: "finalize" });
  const receipt = pack(observations);
  const digest = createHash("sha256")
    .update(Buffer.from(receipt.payload, "base64url"))
    .digest("hex");
  expect(
    releaseReadiness(
      target,
      { payload: receipt.payload },
      undefined,
      stages,
      now,
      undefined,
      digest,
      ["schema"],
    ).verdict,
  ).toBe("verified");
  expect(
    releaseReadiness(
      target,
      { payload: receipt.payload },
      undefined,
      stages,
      now,
      undefined,
      "0".repeat(64),
    ).verdict,
  ).toBe("unverified");
  expect(releaseReadiness(target, receipt, key, stages, now).verdict).toBe(
    "verified",
  );
  for (const invalid of [undefined, { ...receipt, signature: "A".repeat(86) }])
    expect(releaseReadiness(target, invalid, key, stages, now).verdict).toBe(
      "unverified",
    );
  expect(
    releaseReadiness(
      { ...target, environment: "PROD" },
      receipt,
      key,
      stages,
      now,
    ).reason,
  ).toBe("target_mismatch");
  expect(
    releaseReadiness(target, receipt, key, stages, now + 2 * 86400000).verdict,
  ).toBe("unverified");
  expect(
    releaseReadiness(
      target,
      pack(
        observations.map((o) =>
          o.check === "publish" ? { ...o, correlationId: "job-2" } : o,
        ),
      ),
      key,
      stages,
      now,
    ).verdict,
  ).toBe("unverified");
  expect(
    releaseReadiness(
      target,
      pack(
        observations.map((o) =>
          o.check === "migrations" ? { ...o, result: "fail" } : o,
        ),
      ),
      key,
      stages,
      now,
    ).verdict,
  ).toBe("blocked");
});
