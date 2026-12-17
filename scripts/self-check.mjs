// Repository-only, read-only analysis. No MCP connection, state home or root changes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { discoverGitWorkspace, verifyGitWorkspaceFreshness } from "../dist/core/workspace/git-workspace.js";
import { selfProfile, selfWorkspace } from "../dist/core/application/self-profile.js";

// Independent expectations, not generated from the candidate's graph.
const cases = [
  ["src/core/application/function-page.ts#functionPage",
    ["src/cli/index.ts","src/adapters/mcp/atlas-mcp-service.ts"], ["tests/unit/coverage-v060.test.ts"]],
  ["src/core/application/relation-sites.ts#sitePage",
    ["src/cli/index.ts","src/adapters/mcp/atlas-mcp-service.ts"], ["tests/unit/coverage-v060.test.ts"]],
  ["src/core/application/application-database-reference-contributor.ts#contributeApplicationDatabaseReferences",
    ["src/adapters/database/postgresql/built-in-source-intent.ts"],
    ["tests/unit/supabase-js-application-linkage.test.ts","tests/unit/built-in-source-intent.test.ts"]],
  ["src/core/extraction/typescript-receiver-flow.ts#createReceiverFlow",
    ["src/core/extraction/typescript-project-call-resolver.ts"], ["tests/unit/coverage-v060.test.ts"]],
  ["src/core/application/change-mini-map.ts#projectMiniMap",
    ["src/core/application/change-workflow.ts","src/cli/index.ts","src/adapters/mcp/atlas-mcp-service.ts"],
    ["tests/unit/change-mini-map.test.ts","tests/unit/mcp-server.test.ts"]],
  ["src/core/application/change-workflow.ts#summarizeImpact",
    ["src/cli/index.ts","src/adapters/mcp/atlas-mcp-service.ts"],
    ["tests/unit/change-mini-map.test.ts","tests/unit/change-workflow.test.ts","tests/unit/typescript-relation-diagnostics.test.ts"]],
  ["src/core/application/change-mini-map.ts#verifyMapPin",
    ["src/adapters/mcp/atlas-mcp-service.ts"], ["tests/unit/mcp-server.test.ts"]],
  ["src/version.ts#impactAtlasVersion",
    ["src/cli/index.ts","src/adapters/mcp/atlas-mcp-protocol.ts"], ["tests/unit/mcp-server.test.ts"],
    ["scripts/verify-cli.mjs","scripts/verify-mcp.mjs","package.json",".github/workflows/node24-windows-linux.yml"]]
];
const root = fileURLToPath(new URL("../",import.meta.url));
const args = process.argv.slice(2);
const compare = args[0] === "--compare";
if (args.length > (compare ? 2 : 1) || (compare && !args[1])) throw Error("Expected one exact file#symbol or --compare <baseline>.");
const focus = compare ? undefined : args[0];
const snapshot = selfWorkspace(discoverGitWorkspace(root));
const elapsed = start => Math.round((performance.now()-start)*10)/10;
const inventory = new Set(snapshot.inputs.map(i=>i.path));
assert(snapshot.excludedInputs.some(i=>i.path.endsWith("/hooks/refresh.cjs")));
assert(inventory.has("src/adapters/hooks/refresh-hook.ts") && inventory.has("plugins/impact-atlas/hooks/refresh.cjs"));

async function measure(dir, candidate) {
  const dist = pathToFileURL(resolve(dir,"dist/core/application") + "/");
  const {AtlasEngine} = await import(new URL("atlas-engine.js",dist));
  const {summarizeImpact,diagnoseFiles,verifiedContextPlan} = await import(new URL("change-workflow.js",dist));
  const version = JSON.parse(readFileSync(resolve(dir,"package.json"),"utf8")).version;
  const start = performance.now();
  const index = new AtlasEngine().index(root,["node:development"],"full",selfProfile,[],{bindings:[]},[],
    undefined,[],[],undefined,snapshot);
  const indexMs = elapsed(start);
  assert.equal(index.scope.overlayFreshness,"fresh","Working tree changed during self-check");
  assert.equal(index.scope.analysisContextId,selfProfile);
  assert.equal(index.scope.parseFailures.length,0,JSON.stringify(index.scope.parseFailures.slice(0,3)));
  if (candidate) {
    const ids = new Set(index.graph.entities.map(entity=>entity.id));
    assert.equal(index.relationSites?.total,index.scope.unknownRelations);
    assert.equal(index.relationSites?.rows.length,index.scope.unknownRelations);
    for (const [,,file,line,,owner,,targets] of index.relationSites.rows) {
      assert(!owner || ids.has(owner),file+":"+line+" unknown owner");
      assert(targets.length<=8 && new Set(targets).size===targets.length);
      for (const id of targets) assert(ids.has(id),file+":"+line+" unknown candidate");
    }
  }
  const runs = [];
  for (const [locator, files, tests, contracts=[]] of (focus ? [[focus,[],[]]] : cases)) {
    const ask = mapCursor => summarizeImpact(index,[locator],undefined,undefined,false,
      {miniMap:"auto",mapCursor}).reports[0];
    const cold = performance.now(), row = ask(), coldMs = elapsed(cold);
    const warm = performance.now(), again = ask(), warmMs = elapsed(warm);
    const checks = new Set(), graph = new Set(), graphTests = new Set();
    function collect(map) {
      if (map?.directCheck) checks.add(map.directCheck);
      for (const path of map?.graphOnlyChecks ?? []) checks.add(path);
      for (const entry of map?.candidates ?? []) checks.add(entry.path);
      if (!focus && map?.scan) assert.equal(map.scan.unread + map.scan.unavailable,0);
      return map?.nextCursor;
    }
    let next = collect(row.miniMap), pages = 1;
    while (next) {
      assert(++pages <= 512,"Map did not terminate");
      next = collect(ask(next).miniMap);
    }
    let cursor, more = false, filePages = 0;
    do {
      assert(++filePages <= 512,"File inventory did not terminate");
      const d = diagnoseFiles(index,locator,undefined,undefined,cursor).impact;
      assert(d,locator);
      for (const f of d.files) {
        graph.add(f.path);
        if (f.isTest) graphTests.add(f.path);
      }
      more ||= d.traversalTruncated;
      cursor = d.page.nextCursor;
    } while (cursor);
    const leads = new Set(row.contractChecks?.leads.map(r=>r.path) ?? []);
    const missing = [...files.filter(p=>!graph.has(p)),
      ...tests.filter(p=>!graphTests.has(p) || (row.miniMap?.mode!=="manual" && !checks.has(p))),
      ...contracts.filter(p=>!leads.has(p))];
    if (candidate && !focus) {
      assert(!more,locator+" traversal truncated");
      assert.deepEqual(missing,[],locator);
      assert(row.risk?.level);
      if (contracts.length) assert.equal(row.contractChecks.incomplete,false);
      else {
        assert.equal(again.miniMap?.scan?.inventoryReused,true);
        assert.equal(again.miniMap.scan.analyzed,0);
        assert.deepEqual(row.miniMap.candidates,again.miniMap.candidates);
      }
    }
    // Simulate acknowledged ranges in RAM, without writing a receipt or storing source.
    const textStats = {firstLines:0,repeatedLines:0,unavailable:0};
    const retained = new Set();
    let page, contextPages=0;
    do {
      assert(++contextPages<=512,"Context inventory did not terminate");
      const read = ids => verifiedContextPlan(index,locator,[row.target.path],ids,true,page);
      const first=read(new Set());
      for (const receipt of first.receipts) retained.add(receipt.id);
      const repeat=read(retained);
      const lines = result => result.report.items.reduce((n,item)=>n+(item.source?.split("\n").length ?? 0),0);
      textStats.firstLines+=lines(first);
      textStats.repeatedLines+=lines(repeat);
      textStats.unavailable+=first.report.items.filter(item=>item.state==="unavailable").length;
      page=first.report.nextCursor;
    } while (page);
    if (candidate && !focus) {
      assert.equal(textStats.repeatedLines,0,"Repeated acknowledged target source");
      assert(textStats.firstLines>0 && !textStats.unavailable,"Missing target source");
    }
    runs.push({locator,coldMs,warmMs,textStats,files:graph.size,tests:graphTests.size,checks:checks.size,
      contractPaths:leads.size,required:files.length+tests.length+contracts.length,missing,
      risk:row.risk?.level,unranked:row.testPriorities?.additional,more,
      ...(focus ? {row,graph:[...graph],checks:[...checks]} : {})});
  }
  return {version,indexMs,generation:index.graph.snapshotId,inputs:index.statistics.indexedFiles,
    coverage:index.completeness.state,skipped:index.scope.skippedInputs.length,
    unknown:index.scope.unknownRelations,runs};
}

const baseline = compare ? await measure(args[1],false) : undefined;
const current = await measure(root,true);
assert.equal(verifyGitWorkspaceFreshness(snapshot),"fresh","Checkout changed during comparison");
if (baseline) {
  assert.equal(baseline.version,"0.7.0");
  assert.equal(baseline.inputs,current.inputs);
  for (const [i,run] of current.runs.entries()) {
    assert(run.missing.length<=baseline.runs[i].missing.length);
    run.testCountDelta = run.tests - baseline.runs[i].tests;
    run.fileCountDelta = run.files - baseline.runs[i].files;
  }
}
console.log(JSON.stringify({profile:selfProfile,revision:snapshot.identity.revision,overlay:snapshot.identity.overlayId,
  excluded:snapshot.excludedInputs.length,baseline,current},null,2));
