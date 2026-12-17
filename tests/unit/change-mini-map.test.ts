import { migrationReview } from "../../src/core/application/migration-review.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it } from "vitest";
import { AtlasEngine } from "../../src/core/application/atlas-engine.js";
import { diagnoseFiles, summarizeImpact, verifiedContextPlan } from "../../src/core/application/change-workflow.js";
import { rangeResolver } from "../../src/core/application/context-range.js";
import { findMapReferences, parseMapFile } from "../../src/core/application/map-source.js";
import { kotlinLoopSites, mapReviewLeads, migrationMentions } from "../../src/core/application/map-review-leads.js";
import { inputCoverage } from "../../src/core/application/input-coverage.js";

const roots: string[] = [];
const target = "src/service.ts#ingest";
const code = [
  "export function ingest(input: string) {",
  "  const x = db.rpc('lookup_result');",
  "  if (x) return x;",
  "  return db.rpc('write_result');",
  "}", "", "", "",
  "export function unrelated() { return 7 }",
  "export const entry = (v: string) => ingest(v);"
].join("\n");
const loader = "const load = async f => (await import(pathToFileURL(path.join(root,f)).href));";
const sample = loader + "\nconst {entry: send} = await load('src/service.ts');\nsend('a');\nexpect(rpc).toHaveBeenCalledTimes(1);";
function repo(controls = false) {
  const root = mkdtempSync(path.join(os.tmpdir(), "atlas-map-"));
  roots.push(root);
  const save = (name: string, value: string) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), {recursive:true});
    writeFileSync(file, value);
  };
  const git = (...args: string[]) => execFileSync("git", args, {cwd:root, stdio:"pipe"});
  git("init");
  save("src/service.ts", code);
  save("src/app/coverage/route.ts", "import {entry} from '../../service'; export function POST(r:any){if (r.schema_version === 'payload_v3') {return entry(r)}}");
  save("coverage/route.ts", "import {entry} from '../src/service'; entry('generated')");
  save("tests/control.mjs", "export const test = true");
  save("tests/database/first.mjs",sample);
  if (controls) {
    save("tests/direct.test.ts", "import {entry as send} from '../src/service'; export function verify(){send('a')}");
    save("tests/local.mjs",sample.replace(loader,"const load = f => import(f);"));
    save("tests/other.mjs",sample.replace("service.ts","other.ts"));
    save("tests/shadow.mjs",sample.replace("send('a');","function fake(send){send('a')}"));
  } else {
    for (let i=0;i<9;i++) save("tests/database/extra"+i+".mjs",sample);
  }
  git("add", ".");
  git("-c","user.name=Atlas","-c","user.email=test@example.invalid","commit","-m","fixture");
  const index = () => new AtlasEngine().index(root,["node:development"]);
  return {save,index};
}
afterEach(() => {
  for (const dir of roots.splice(0)) {
    if (path.dirname(dir) !== os.tmpdir() || !path.basename(dir).startsWith("atlas-map-")) throw new Error("unknown scratch");
    rmSync(dir,{recursive:true,force:true});
  }
});

it("keeps unavailable facts out of whole-page acknowledgements even if other sites are readable",()=>{
  const r=repo(true);
  r.save("src/caller.ts","import {ingest} from './service'; export function call(){return ingest('a')}");
  const index=r.index();
  const files=["src/service.ts","src/caller.ts"];
  const plan=()=>verifiedContextPlan(index,target,files,new Set(),true);
  expect(plan().pageProof).toMatch(/^context-page-proof:/);
  r.save("src/caller.ts","export const x=0");
  const mixed=plan();
  expect(mixed.receipts.length).toBeGreaterThan(0);
  expect(mixed.report.items.some(i=>i.state==="unavailable")).toBe(true);
  expect(mixed.pageProof).toBeUndefined();
},60_000);

it("finds Kotlin calls around the specific do-while recovery without accepting a broken body",()=>{
  const body=[
    "fun run() {","  try {","    do {",
    "      val colors=palette.toList(); palette.removeAll(colors.toSet())",
    "      colors.forEach { tint ->",
    "        if(tint in hiddenColors)return@forEach",
    "        runCatching { drawPanel(tint) }.onFailure {",
    "          if(it.isClipOverflow())drawBorder(tint)",
    "        } }","    } while(palette.isNotEmpty())","  } finally { stop() }","}"
  ];
  for (const eol of ["\n","\r\n"]) {
    const simple=body.join(eol);
    expect(kotlinLoopSites(simple,10)).toBeUndefined(); // already parsed normally
    // The longer expression triggers the grammar's trailing-lambda ambiguity.
    const text=simple.replace("if(it.is", 'Log.w("test", tint.name + it.javaClass.simpleName); if(it.is');
    const loop=kotlinLoopSites(text,10);
    expect(loop).toMatchObject({from:3,to:10,calls:expect.arrayContaining([{name:"drawPanel",line:7},{name:"drawBorder",line:8}])});
    expect(loop?.calls.some(c=>c.name==="stop")).toBe(false);
    expect(kotlinLoopSites(text,9)).toBeUndefined();
    expect(kotlinLoopSites(text.replace("drawPanel(tint)","drawPanel("),10)).toBeUndefined();
    expect(kotlinLoopSites(text.replace("do {","task {"),10)).toBeUndefined();
    expect(kotlinLoopSites(text.replace("palette.isNotEmpty()",""),10)).toBeUndefined();
  }
});

it("limits RPC leads to lexical candidates and reports unreadable migrations without certifying a binding",()=>{
  const sql="-- lookup_result\n/* lookup_result */ SELECT 'lookup_result', $$ lookup_result $$; SELECT public.WRITE_RESULT(1)";
  const names=["lookup_result","write_result"];
  expect(migrationMentions(sql,names)).toEqual(["write_result"]);
  const r=repo(true);
  const file="supabase/migrations/20261216000000_demo.sql";
  r.save(file,sql);
  const source=r.index();
  const issue={path:file,extractorId:"impact-atlas.database.supabase",message:"POSTGRES_SOURCE_MISSING_IDENTITY: diagnostic"};
  const index={...source,scope:{...source.scope,parseFailures:[issue,issue]}};
  expect(inputCoverage(index.scope)).toMatchObject({failures:2,failedPaths:1,
    migrationIssues:[{code:"POSTGRES_SOURCE_MISSING_IDENTITY",count:2,files:1}]});
  const review=()=>mapReviewLeads(index,names.map(rpc=>({rpc})),[]);
  const result=review();
  expect(result).toMatchObject({evidence:"candidates_only",postgres:{examined:1,unchecked:0,
    migrations:[{path:file,words:["write_result"],codes:["POSTGRES_SOURCE_MISSING_IDENTITY"]}]}});
  result!.postgres!.migrations[0]!.words.length=0;
  expect(review()?.postgres?.migrations[0]?.words).toEqual(["write_result"]);
  expect(mapReviewLeads(index,[{rpc:"<dynamic>"}],[])).toBeUndefined();
  expect(mapReviewLeads({...index,scope:{...index.scope,overlayFreshness:"stale"}},[{rpc:"write_result"}],[])).toBeUndefined();
  r.save(file,"SELECT public.lookup_result(2)");
  expect(review()?.postgres).toMatchObject({examined:0,unchecked:1,migrations:[]});
},60_000);

it("resolves aliases without executing loaders and rejects wrong modules or lexical shadows", () => {
  const parse = (s:string) => findMapReferences(parseMapFile("tests/a.mjs",s)!, "src/service.ts", new Map([["entry",2]])).calls;
  expect(parse(sample)).toMatchObject([{entry:"entry",line:3,via:"loader",load:2}]);
  expect(parse(sample.replace("service.ts","other.ts"))).toEqual([]);
  expect(parse(sample.replace("send('a');","function stub(send){send('a')}"))).toEqual([]);
  expect(parse("const {entry} = await import('../src/service.ts'); entry();")[0]?.via).toBe("dynamic_import");
  expect(parse("import {entry as e} from '../src/service.js'; e()")[0]?.via).toBe("import");
  expect(parse("const {entry}=await load(variable); entry()")).toEqual([]);
  expect(parse("const {entry}=await load('src/service.ts'); entry()")[0]?.via).toBe("unresolved_loader");
  expect(parse("const entry = ()=>0; entry()")).toEqual([]);
});

it("keeps local work focused and promotes risky edits, added loaders and missing checks", () => {
  const r=repo(true);
  const path="src/service.ts";
  r.save(path,"export function ingest(n:number){return n+1}");
  r.save("tests/direct.test.ts","import {ingest} from '../src/service'; it('calls',()=>ingest(2))");
  const index=r.index();
  const auto=(input:typeof index, options:Parameters<typeof summarizeImpact>[5]={}) =>
    summarizeImpact(input,[target],4,160,false,{miniMap:"auto",...options}).reports[0];
  expect(auto(index)).toMatchObject({miniMap:{mode:"B",state:"focused",directCheck:"tests/direct.test.ts",nextCursor:null}});
  expect(auto(index,{intent:"signature"})).toMatchObject({miniMap:{mode:"C",selectionReasons:["signature_change"]}});
  expect(auto(index,{plannedFiles:[path,"tests/direct.test.ts"]})).toMatchObject({miniMap:{mode:"C"}});
  expect(auto(index,{readPin:()=>"old"})).toMatchObject({miniMap:{mode:"C",checkpoint:"review_changes"}});
  expect(auto(index,{miniMap:true})).toMatchObject({miniMap:{mode:"C",selectionReasons:["forced"]}});
  r.save("tests/direct.test.ts","export const x=1;");
  expect(auto(r.index())).toMatchObject({miniMap:{mode:"C",selectionReasons:expect.arrayContaining(["no_direct_check"])}});
  r.save("tests/control.mjs",sample.replace("entry: send","ingest: send"));
  const dynamic=auto(r.index());
  expect(dynamic).toMatchObject({miniMap:{mode:"C",selectionReasons:expect.arrayContaining(["indirect_loading"])}});
});

it("brings late failures to the first page without corrupting cached order or reusing its cursor", () => {
  const r=repo();
  const failed="tests/zz.test.ts";
  r.save(failed,"import {entry as send} from '../src/service'; export function verify(){send('a')}");
  const index=r.index();
  const read=(failure:boolean,mapCursor?:string)=>{
    const testResults={generation:index.graph.snapshotId,files:[{path:failed,outcome:"failed" as const}]};
    const report=summarizeImpact(index,[target],4,160,false,{miniMap:true,mapCursor,
      ...(failure?{testResults}:{})}).reports[0]!;
    if (!("miniMap" in report)||report.miniMap?.state!=="static_only") throw Error("Missing map");
    return report.miniMap;
  };
  const regular=read(false);
  expect(regular.nextCursor).toBeTruthy();
  expect(read(false,regular.nextCursor!).candidates.map(c=>c.path)).toContain(failed);
  expect(()=>read(true,regular.nextCursor!)).toThrow(/cursor/);
  const promoted=read(true);
  expect(promoted.candidates[0]).toMatchObject({path:failed,outcome:"failed"});
  expect(read(true,promoted.nextCursor!).candidates.map(c=>c.path)).not.toContain(failed);
  expect(read(false).candidates).toEqual(regular.candidates);
},60_000);

it("returns the 49th automatic check exactly once and reuses the first page analysis", () => {
  const r=repo();
  for (let i=9;i<48;i++) r.save("tests/database/extra"+i+".mjs",sample);
  const index=r.index();
  const page=(mapCursor?:string)=>{
    const report=summarizeImpact(index,[target],4,160,false,{miniMap:"auto",mapCursor}).reports[0]!;
    if (!("miniMap" in report)||report.miniMap?.state!=="static_only") throw new Error("Missing automatic map");
    return report.miniMap;
  };
  const first=page();
  expect(first.candidates).toHaveLength(48);
  expect(first.proof).toBeUndefined();
  expect(first.nextCursor).toBeTruthy();
  const last=page(first.nextCursor!);
  expect(last.candidates).toHaveLength(1);
  expect(last.proof).toMatch(/^map-proof:/);
  expect(last.nextCursor).toBeNull();
  expect(last.scan).toMatchObject({analyzed:0,targetReused:true,inventoryReused:true});
  const paths=[...first.candidates,...last.candidates].map(c=>c.path);
  expect(paths.sort()).toEqual(["tests/database/first.mjs",...Array.from({length:48},(_,i)=>"tests/database/extra"+i+".mjs")].sort());
},60_000);

it("reuses analyses across pages and generations but binds cursors and revalidates positive files", () => {
  const r=repo(), initial=r.index();
  const map=(i:typeof initial, cursor?:string, depth=4, automatic=false)=>{
    const report=summarizeImpact(i,[target],depth,160,false,{miniMap:automatic?"auto":true,mapCursor:cursor}).reports[0]!;
    if (!("miniMap" in report)||report.miniMap?.state!=="static_only") throw new Error("Missing map");
    return report.miniMap;
  };
  const m=map(initial);
  expect(m.scan.targetReused).toBe(false);
  expect(m.scan.analyzed).toBeGreaterThan(0);
  const next=map(initial,m.nextCursor!);
  expect(next.scan).toMatchObject({analyzed:0,targetReused:true,reusedAnalyses:m.scan.analyzed,inventoryReused:true});
  expect(()=>map(initial,m.nextCursor!,3)).toThrow(/cursor/);
  expect(()=>map(initial,m.nextCursor!,4,true)).toThrow(/cursor/);
  const all=map(initial,undefined,4,true);
  expect(all.candidates).toEqual([...m.candidates,...next.candidates]);
  expect(all.nextCursor).toBeNull();
  expect(all.operations[0]?.rpc).toBe("lookup_result");
  all.operations[0]!.rpc="mutated by caller";
  expect(map(initial).operations[0]?.rpc).toBe("lookup_result");
  r.save("tests/control.mjs","export const unrelated = 4");
  const unrelated=r.index();
  const fresh=map(unrelated);
  expect(fresh.scan).toMatchObject({analyzed:0,targetReused:true,inventoryReused:false});
  expect(fresh.proof).toBeUndefined();
  expect(map(unrelated,fresh.nextCursor!).proof).not.toBe(next.proof);
  r.save("tests/database/first.mjs",sample.replace("send('a')","send('b')"));
  expect(map(unrelated)).toMatchObject({checkpoint:"scan_incomplete",scan:{unavailable:1,inventoryReused:false}});
  const changed=map(r.index());
  expect(changed.scan).toMatchObject({analyzed:1,targetReused:true});
  r.save("src/service.ts",code.replace("lookup_result","lookup_revised"));
  const targetEdit=map(r.index());
  expect(targetEdit.scan).toMatchObject({analyzed:0,targetReused:false});
  expect(targetEdit.operations[0]?.rpc).toBe("lookup_revised");
  r.save("src/service.ts",code.replace("const entry","const other"));
  expect(map(r.index()).checks).toBeLessThan(changed.checks);
},60_000);

it("compares the graph, file inventory and independent call sites on the same fixtures", () => {
  const index = repo(true).index();
  const graph = index.graph;
  const entry = graph.entities.find(e=>e.kind==="symbol" && e.name==="entry")!;
  expect(entry).toBeDefined();
  const calls = graph.edges.filter(e=>e.relation==="calls" && e.target===entry.id)
    .flatMap(e=>e.evidence.map(ev=>ev.location?.path));
  const files = diagnoseFiles(index,target,4,160).impact!.files.map(f=>f.path);
  const result = summarizeImpact(index,[target],4,160,false,{miniMap:true}).reports[0]!;
  if (!("miniMap" in result) || result.miniMap?.state!=="static_only") throw new Error("Missing map");
  const items = result.miniMap.candidates;
  for (const [file,via,line] of [["tests/direct.test.ts","import",1],["tests/local.mjs","loader",3],
      ["tests/database/first.mjs","loader",3]] as const) {
    expect(graph.entities.some(e=>e.kind==="file" && e.attributes.path===file)).toBe(true);
    const item = items.find(row=>row.path===file);
    expect(item).toMatchObject({basis:files.includes(file)?"graph_and_source":"source_candidate",
      calls:[["entry",line,via,via==="import"?1:2]]});
  }
  expect(calls).toContain("tests/direct.test.ts");
  expect(files).toContain("tests/direct.test.ts");
  for (const path of ["tests/shadow.mjs","tests/other.mjs"]) {
    expect(items.filter(row=>row.path===path && row.basis!=="graph_only")).toEqual([]);
  }
});

it("isolates text receipts and map pins between worktrees, profiles and divergent configurations", () => {
  const a = repo(true);
  const i = a.index();
  const seen = new Set(verifiedContextPlan(i,target,["src/service.ts"],new Set(),true).receipts.map(r=>r.id));
  const check = (idx:typeof i) => verifiedContextPlan(idx,target,["src/service.ts"],seen,true)
    .report.items.find(r=>r.evidence.relation==="declares")?.state;
  const key = (idx:typeof i) => {
    let k: string | undefined;
    summarizeImpact(idx,[target],4,160,false,{miniMap:true,readPin:id=>{k=id;return undefined;}});
    return k;
  };
  expect(check(i)).toBe("reuse");
  const original = key(i);
  expect(original).toBeDefined();
  const separate=repo(true).index();
  expect(check(separate)).toBe("read");
  expect(key(separate)).not.toBe(original);
  const otherProfile={...i,scope:{...i.scope,profiles:["node:production"]}};
  expect(check(otherProfile)).toBe("read");
  expect(key(otherProfile)).not.toBe(original);
  a.save("tsconfig.json",'{"compilerOptions":{"strict":true}}');
  expect(check(a.index())).toBe("read");
});

it("paginates static checks, refuses stale cursors and distinguishes observed tests", () => {
  const r = repo(), index = r.index();
  const map = (i:typeof index, mapCursor?:string) => {
    const report = summarizeImpact(i,[target],4,160,false,{miniMap:true,mapCursor}).reports[0]!;
    if (!("miniMap" in report) || !report.miniMap) throw new Error("Unresolved target");
    return report.miniMap;
  };
  const m = map(index);
  expect(m.state).toBe("static_only");
  if (m.state !== "static_only") throw new Error("Missing map");
  expect(m.operations.map(o => o.rpc)).toEqual(["lookup_result","write_result"]);
  expect(m.routes[0]?.calls[0]?.guard?.value).toBe("payload_v3");
  expect(m.routes.map(r=>r.path)).toEqual(["src/app/coverage/route.ts"]);
  expect(m.checks).toBeGreaterThanOrEqual(10);
  expect(m.candidates).toHaveLength(8);
  expect(m.candidates[0]).toMatchObject({outcome:"not_reported",assertionSites:[{expectedCalls:1}]});
  const page = map(index,m.nextCursor!);
  expect(page.state === "static_only" && page.scan.cached).toBeGreaterThan(0);
  expect(page.state === "static_only" && page.candidates.length).toBe(m.checks - 8);
  expect(() => map(index, "bad")).toThrow(/cursor/);
  r.save("tests/database/first.mjs",sample.replace("send('a')","send('b')"));
  expect(() => map(r.index(),m.nextCursor!)).toThrow(/cursor/);
  expect(() => summarizeImpact(index,[target,target],1,2,false,{miniMap:true})).toThrow(/one exact/);
  expect(summarizeImpact(index,[target]).reports[0]).not.toHaveProperty("miniMap");
});

it("reuses unchanged declaration text across sibling edits but invalidates a changed body or dependency", () => {
  const r = repo();
  const plan = (set:Set<string>) => verifiedContextPlan(r.index(), target, ["src/service.ts"],set,true);
  const first = plan(new Set());
  const ids = new Set(first.receipts.map(row=>row.id));
  const state = () => plan(ids).report.items.find(row=>row.evidence.relation==="declares")?.state;
  expect(ids.size).toBeGreaterThan(0);
  r.save("src/service.ts",code.replace("return 7","return 8"));
  expect(state()).toBe("reuse");
  r.save("src/service.ts",code.replace("write_result","changed_result"));
  expect(state()).toBe("read");
  r.save("src/service.ts",code.replace("if (x)","if (unrelated() && x)"));
  const newIds = new Set(plan(new Set()).receipts.map(row=>row.id));
  r.save("src/service.ts",code.replace("if (x)","if (unrelated() && x)").replace("return 7","return 9"));
  expect(plan(newIds).report.items[0]?.state).toBe("read");
});

it("requires a unique matching source range and tolerates a line shift",()=>{
  const text = code.split("\n");
  const resolve = rangeResolver("src/service.ts",text)!;
  const source = text.slice(0,5).join("\n");
  expect(resolve("ingest",1,1,1,5,source)).toBeTruthy();
  expect(resolve("ingest",1,1,1,5,"different")).toBeUndefined();
  expect(rangeResolver("x.ts",["function a(){}", "function a(){}"])?.("a",1,1,1,1,"function a(){}")).toBeUndefined();
  const before = ["function other(){ return 1 }","",...text];
  const after = ["function other(){","return 2","}","",...text];
  expect(rangeResolver("x.ts",before)?.("ingest",3,1,3,7,source)).toBe(
    rangeResolver("x.ts",after)?.("ingest",5,1,5,9,source));
});

it("invalidates transitively referenced constants and distinguishes a disconnected change",()=>{
  const key = (n: number, other: number) => {
    const body = "export function read(){ return service() }";
    const file = ["const amount = "+n+";", "const alias = {amount};",
      "function service(){return alias.amount}", "const unrelated = "+other+";", body];
    return rangeResolver("src/a.ts",file)?.("read",5,1,5,5,body);
  };
  expect(key(1,1)).toBeTruthy();
  expect(key(1,1)).toBe(key(1,2));
  expect(key(1,1)).not.toBe(key(2,1));
});

it("keeps an old snapshot from validating changed text and never treats shadowing as a call",()=>{
  const r = repo();
  const i = r.index();
  const ids = new Set(verifiedContextPlan(i,target,["src/service.ts"],new Set(),true).receipts.map(t=>t.id));
  r.save("src/service.ts",code.replace("write_result","changed_result"));
  const plan=verifiedContextPlan(i,target,["src/service.ts"],ids,true);
  expect(plan.report.items.every(x=>x.state==="unavailable")).toBe(true);
  expect(plan.pageProof).toBeUndefined();
  const report=summarizeImpact(i,[target],4,160,false,{miniMap:true}).reports[0];
  expect(report).toMatchObject({miniMap:{state:"unsupported_or_unavailable"}});
});

it("keeps valid Kotlin comparisons, labeled Elvis jumps, accessors and control flow in the class",()=>{
  const r=repo(true);
  r.save("android/app/src/main/java/demo/Check.kt",[
    "package demo",
    "class Check {",
    "  var seen = 0; private set",
    "  fun check(a:Int,b:Int) {",
    "    do { seen++ } while (seen < b && a > 0)",
    "    val z = when (a) { 0 -> { 1 }; else -> 2 }",
    "    runCatching { listOf(a ?: return@runCatching, z) }",
    "    listOf(.002,-.001)",
    "  }",
    "  fun last() = seen",
    "}"
  ].join("\n"));
  r.save("android/app/src/main/java/demo/Broken.kt","package demo\nclass Broken { fun clipped( ");
  const index=r.index();
  expect(index.scope.parseFailures.some(f=>f.path.endsWith("Check.kt"))).toBe(false);
  expect(index.scope.parseFailures.some(f=>f.path.endsWith("Broken.kt"))).toBe(true);
  expect(index.graph.entities.some(e=>e.name.endsWith(".last"))).toBe(true);
});

it("surfaces conditional and dynamic DDL as review leads without creating graph facts",()=>{
  const r=repo(true);
  const old="supabase/migrations/20260101000000_a.sql", recent="supabase/migrations/20260101000001_b.sql";
  r.save(old,["DO $$ BEGIN","IF fresh THEN","CREATE VIEW public.visible AS SELECT 1;","END IF;","END $$;"].join("\n"));
  r.save(recent,["ALTER VIEW public.visible SET (security_invoker = on);",
    "DO $$ BEGIN","raw := pg_get_functiondef('public.source()'::regprocedure);",
    "EXECUTE replace(raw,'public.source','public.copy');","END $$;",
    "ALTER FUNCTION public.copy() OWNER TO postgres;"].join("\n"));
  const current=r.index();
  const base={path:recent,extractorId:"postgres",message:"test"};
  const result=migrationReview([
    {...base,line:1,code:"POSTGRES_SOURCE_MISSING_IDENTITY"},
    {...base,line:6,code:"POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED"}
  ],current.workspace);
  expect(result[0]).toMatchObject({candidatePath:old,candidateLine:3,hint:"conditional_ddl_candidate"});
  expect(result[1]).toMatchObject({candidatePath:recent,candidateLine:4,hint:"dynamic_ddl_candidate"});
  r.save(old,"-- file changed");
  expect(migrationReview([{...base,line:1,code:"POSTGRES_SOURCE_MISSING_IDENTITY"}],current.workspace)[0])
    .not.toHaveProperty("candidatePath");
});

it("indexes a local CI candidate without granting runtime certainty or admitting an archived JVM copy",()=>{
  const r=repo(true);
  r.save(".github/workflows/build.yml","steps:\n  - run: python runner.py\n");
  r.save("runner.py","import tool\n");
  r.save("tool.py","def test(): pass\n");
  r.save("docs/ux/evidence/demo/before/android/Foo.kt","class Before");
  const index=r.index();
  const file=index.graph.entities.find(e=>e.name==="runner.py"&&e.kind==="file");
  expect(file).toBeDefined();
  expect(index.graph.edges.some(e=>e.source===file!.id&&e.relation==="references"&&e.evidence.every(v=>v.confidence==="may"))).toBe(true);
  expect(index.graph.entities.some(e=>e.name==="Before")).toBe(false);
  expect(inputCoverage(index.scope).stages).toMatchObject({static_partial:3,archive:1});
});
