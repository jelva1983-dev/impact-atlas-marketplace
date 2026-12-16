// Read-only consumer check. Inherit configured Atlas scope, never add authorized roots.
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [directory, target, ...expected] = process.argv.slice(2);
if (!directory || !target) throw new Error("Expected root, file#symbol, and optional source-check paths");
const root = realpathSync.native(directory);
const plugin = fileURLToPath(new URL("../dist/plugins/impact-atlas/", import.meta.url));
const release = JSON.parse(readFileSync(path.join(plugin,"release.json"),"utf8"));
const client = new Client({name:"atlas-map-smoke",version:"1"});
const env = getDefaultEnvironment();
for (const key of ["IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON","IMPACT_ATLAS_STATE_HOME","IMPACT_ATLAS_POSTGRES_BASELINE_JSON","IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE"]) {
  if (process.env[key]) env[key] = process.env[key];
}
if (!JSON.parse(env.IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON ?? "[]").some(p=>path.resolve(p)===root))
  throw new Error("The requested root must already be authorized.");
env.IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON = JSON.stringify([root]);
const server = process.env.ATLAS_MAP_LAUNCHER || path.join(plugin,"server","stdio-server.cjs");
await client.connect(new StdioClientTransport({command:process.execPath,args:[server],env,stderr:"inherit"}));
try {
  const request = async (name,args) => {
    const {structuredContent:r} = await client.callTool({name,arguments:{root,...args}},undefined,{timeout:300000});
    if (!r?.ok) throw new Error(JSON.stringify(r?.error ?? name));
    assert.equal(r.runtime?.loadedRelease,release);
    assert.equal(r.runtime.state,"current");
    return r.data;
  };
  const initial = await request("atlas_status",{compact:true});
  console.log(JSON.stringify({release,root,revision:initial.workspace.revision,worktree:initial.workspace.worktreeId,
    overlay:initial.workspace.overlayId,profiles:initial.scope.profiles,snapshot:initial.snapshotId,compatible:initial.generationCompatibility,
    fresh:initial.scope.overlayFreshness,coverage:initial.completeness.state}));
  assert.equal(initial.generationCompatibility,"compatible");
  assert.equal(initial.scope.overlayFreshness,"fresh");
  let cursor;
  const checks = new Set(), pages = new Set(), seen = new Set();
  let total;
  do {
    const data = await request("atlas_impact",{paths:[target],profiles:initial.scope.profiles,maxDepth:4,maxNodes:160,
      workflow:{kind:"summary",miniMap:true,...(cursor?{mapCursor:cursor}:{})}});
    assert.equal(data.snapshotId,initial.snapshotId);
    const report = data.report.reports[0];
    const m = report.miniMap;
    assert.equal(m.state,"static_only");
    total ??= m.checks;
    assert.equal(m.checks,total);
    if (expected.length) assert.equal(m.scan.unread+m.scan.unavailable,0);
    if (process.env.ATLAS_MAP_EXPECT_ROUTES) {
      const routes = new Set(m.routes.map(route=>route.path));
      for (const p of JSON.parse(process.env.ATLAS_MAP_EXPECT_ROUTES)) assert(routes.has(p),"Missing route "+p);
    }
    if (cursor) console.log(JSON.stringify({cached:m.scan.cached,examined:m.scan.examined}));
    if (!cursor) console.log(JSON.stringify({bytes:Buffer.byteLength(JSON.stringify(m)),scan:m.scan,omitted:m.omitted,
      remaining:report.remaining,checkpoint:m.checkpoint,checks:m.checks,outsideGraphReport:m.outsideGraphReport,
      entries:m.entries,operations:m.operations,routes:m.routes.map(row=>[row.path,row.calls.map(c=>c.guard?.value)])}));
    for (const candidate of m.candidates) {
      assert.equal(candidate.outcome,"not_reported");
      assert(!seen.has(candidate.path));
      seen.add(candidate.path);
      if (candidate.calls?.length) checks.add(candidate.path);
      if (expected.includes(candidate.path) || candidate.assertionSites?.length || candidate.input)
        console.log(JSON.stringify(candidate));
    }
    cursor=m.nextCursor;
    assert(!pages.has(cursor)); pages.add(cursor);
  } while (cursor);
  const missing=expected.filter(file=>!checks.has(file));
  assert.equal(seen.size,total);
  console.log(JSON.stringify({pages:pages.size,direct:checks.size,expected:expected.length,missing}));
  assert.deepEqual(missing,[]);
  const context = await request("atlas_impact",{paths:[target],profiles:initial.scope.profiles,
    workflow:{kind:"context",compact:true,atGeneration:initial.snapshotId,includeSources:true}});
  assert.equal(context.snapshotId,initial.snapshotId);
  const sites=context.report.files.flatMap(f=>f.facts.flatMap(t=>t.sites));
  console.log(JSON.stringify({contextSites:sites.length,reused:sites.filter(s=>s.reusedRange).length,
    contextNextPage:Boolean(context.report.nextCursor),testRuns:initial.testObservations?.runs}));
  assert(sites.every(s=>!s.reusedRange || s.textOnly===true));
} finally { await client.close(); }
