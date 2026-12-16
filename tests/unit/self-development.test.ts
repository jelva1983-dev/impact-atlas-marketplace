import {execFileSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, expect, it} from "vitest";
import {AtlasEngine} from "../../src/core/application/atlas-engine.js";
import {summarizeImpact} from "../../src/core/application/change-workflow.js";
import {verifyMapPin} from "../../src/core/application/change-mini-map.js";
import {resolveEntityReference} from "../../src/core/application/graph-queries.js";
import {selfWorkspace} from "../../src/core/application/self-profile.js";
import {discoverGitWorkspace} from "../../src/core/workspace/git-workspace.js";
import {extractTypeScriptWorkspaceFile} from "../../src/core/extraction/typescript-extractor.js";

const scratch: string[] = [];
function report(...args: Parameters<typeof summarizeImpact>) {
  const row=summarizeImpact(...args).reports[0];
  if (!row || !("target" in row)) throw Error("Expected an exact target");
  return row;
}
function repo(files: Record<string,string>) {
  const root = mkdtempSync(path.join(os.tmpdir(),"atlas-self-"));
  scratch.push(root);
  const write = (file:string, text:string) => {
    mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    writeFileSync(path.join(root,file),text);
  };
  const git = (...args:string[]) => execFileSync("git",args,{cwd:root,stdio:"pipe"});
  git("init");
  for (const [file,text] of Object.entries(files)) write(file,text);
  git("add",".");
  git("-c","user.name=Atlas","-c","user.email=atlas@example.invalid","commit","-m","fixture");
  return {root,write, index:()=>new AtlasEngine().index(root)};
}
afterEach(()=>{
  for(const root of scratch.splice(0)){
    if (path.dirname(root)!==os.tmpdir() || !path.basename(root).startsWith("atlas-self-")) throw Error("Unexpected scratch path");
    rmSync(root,{recursive:true,force:true});
  }
});

it("isolates a stack failure without trusting partial declarations or masking changed input",()=>{
  const deep="export const doomed="+"(".repeat(18000)+"1"+")".repeat(18000);
  const r=repo({"tests/a.ts":"// healthy\n"+deep,"b.ts":"export function healthy(){return 1}"});
  const index=r.index();
  expect(index.scope.parseFailures).toEqual([expect.objectContaining({path:"tests/a.ts",message:expect.stringMatching(/stack/)})]);
  const row=report(index,["b.ts#healthy"],undefined,undefined,false,{miniMap:"auto"});
  expect(row.miniMap).toMatchObject({checkpoint:"scan_incomplete",scan:{unavailable:1}});
  expect(row.miniMap?.proof).toBeUndefined();
  expect(index.completeness.state).toBe("incomplete");
  expect(index.graph.entities.some(e=>e.name==="doomed")).toBe(false);
  expect(resolveEntityReference(index,"b.ts#healthy").name).toBe("healthy");
  r.write("tests/a.ts","export const healthy=42");
  expect(()=>extractTypeScriptWorkspaceFile(index.workspace.inputs.find(i=>i.path==="tests/a.ts")!,r.root)).toThrow();
  expect(r.index().scope.parseFailures).toHaveLength(0);
});

it("keeps the original Git inventory and excludes only packaged runtime copies on opt-in",()=>{
  const base="plugins/impact-atlas/releases/"+"a".repeat(64)+"/";
  const runtime=base+"hooks/refresh.cjs";
  const r=repo({"package.json":"{}"});
  expect(()=>selfWorkspace(discoverGitWorkspace(r.root))).toThrow(/checkout/);
  for(const name of ["src/core/application/atlas-engine.ts","src/plugins/impact-atlas/.codex-plugin/plugin.json",
      "plugins/impact-atlas/release.json",runtime,base+"src/real.ts","releases/real.ts",
      "plugins/impact-atlas/releases/dev/server/user.ts"]) r.write(name,"{}");
  const original=discoverGitWorkspace(r.root);
  const view=selfWorkspace(original);
  expect(view.identity).toEqual(original.identity);
  expect(view.inputs.map(i=>i.path)).toEqual(original.inputs.map(i=>i.path).filter(p=>p!==runtime));
  expect(view.excludedInputs.map(i=>i.path)).toEqual([runtime]);
  expect(original.excludedInputs).toHaveLength(0);
});

it("discovers version comparisons and exact CI commands, not comments or lookalikes",()=>{
  const r=repo({
    "src/version.ts":"export const releaseVersion='4'",
    "package.json":JSON.stringify({version:"4",scripts:{verify:"node scripts/check.mjs && node scripts/other.js"}}),
    "scripts/check.mjs":"const expected=JSON.parse(readFileSync('package.json')).version;\nif(client.info()?.version!==expected)throw Error()",
    "scripts/other.js":"// const expected=read('package.json').version; if(data.version!==expected)throw Error()",
    ".github/workflows/check.yml":"run: npm run verify-extra\n  - run: npm run verify",
    "plugins/app/.codex-plugin/plugin.json":'{"version":"4"}'
  });
  const locate=()=>report(r.index(),["src/version.ts#releaseVersion"],undefined,undefined,false,
    {miniMap:"auto"});
  const row=locate();
  expect(row.risk?.reasons).toContain("indirect_contract");
  expect(row.contractChecks?.leads).toEqual([
    {path:"package.json",basis:"manifest_version"},
    {path:"plugins/app/.codex-plugin/plugin.json",basis:"manifest_version"},
    {path:"scripts/check.mjs",line:2,basis:"version_comparison",via:"verify"},
    {path:".github/workflows/check.yml",line:2,basis:"workflow_script",via:"verify"}
  ]);
  r.write("package.json","{");
  expect(locate().contractChecks?.incomplete).toBe(true);
  r.write("package.json",JSON.stringify({version:"4",scripts:{verify:"node scripts/check.mjs"}}));
  r.write("scripts/check.mjs"," ".repeat(270000));
  expect(locate().risk?.level).toBe("high");
});

const locator="src/service.ts#compute";
const service="import {base} from './base'; export function compute(){return base()}";
const direct="import {compute} from '../src/service'; export function check(){return compute()}";
const small={"src/base.ts":"export function base(){return 1}", "src/service.ts":service,
  "tests/direct.test.ts":direct, "src/separate.ts":"export const separate=3"};

it("reuses a reviewed component across unrelated edits but never accepts an old proof",()=>{
  const r=repo(small);
  const index=r.index();
  const map=(i:typeof index, pin?:{key:string;digest:string})=>report(i,[locator],4,160,false,
    {miniMap:"auto",readPin:k=>pin?.key===k?pin.digest:undefined}).miniMap!;
  const proof=map(index).proof!;
  const verify=(i:typeof index)=>verifyMapPin(i,resolveEntityReference(i,locator),"src/service.ts",proof);
  const pin=verify(index);
  r.write("src/separate.ts","export const separate=4");
  const updated=r.index();
  expect(updated.graph.snapshotId).not.toEqual(index.graph.snapshotId);
  expect(map(updated,pin).checkpoint).toBe("same_source");
  expect(()=>verify(updated)).toThrow(/proof/);
  r.write("src/base.ts","export function base(){return 2}");
  expect(map(r.index(),pin).checkpoint).toBe("review_changes");
  r.write("src/base.ts",small["src/base.ts"]);
  r.write("src/separate.ts","import {compute} from './service'; export const another=compute()");
  expect(map(r.index(),pin).checkpoint).toBe("review_changes");
  r.write("src/separate.ts","export const separate=3");
  r.write("tsconfig.json","{}");
  expect(map(r.index(),pin).checkpoint).toBe("review_changes");
},60_000);

it("prioritizes failed tests and reports signature and traversal risks without claiming success",()=>{
  const index=repo({...small,"tests/other.test.ts":direct}).index();
  const row=report(index,[locator],undefined,undefined,false,{intent:"signature",miniMap:"auto",
    testResults:{generation:index.graph.snapshotId,files:[{path:"tests/other.test.ts",outcome:"failed"}]}});
  expect(row.risk).toMatchObject({level:"high",reasons:expect.arrayContaining(["failed_check","signature_change"])});
  expect(row.testPriorities?.first[0]).toMatchObject({path:"tests/other.test.ts",outcome:"failed"});
  expect(row.testPriorities?.first[1]?.outcome).toBe("not_reported");
  expect(report(index,[locator],1,1).risk?.reasons).toContain("limited_analysis");
});
