import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { AtlasEngine } from "../../src/core/application/atlas-engine.js";
import { compactContextFiles } from "../../src/core/application/verified-context.js";
import { inputCoverage, localGaps } from "../../src/core/application/input-coverage.js";
import { functionPage } from "../../src/core/application/function-page.js";
import { sitePage } from "../../src/core/application/relation-sites.js";
import type { AnalysisScope } from "../../src/core/domain/index.js";

const scratch: string[]=[];
function indexOf(files: Record<string,string>) {
  const root=mkdtempSync(path.join(os.tmpdir(),"atlas-v070-"));
  scratch.push(root);
  for (const [file,source] of Object.entries(files)) writeFileSync(path.join(root,file),source);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:root,stdio:"pipe"});
  git("init");
  git("add",".");
  git("-c","user.name=Atlas","-c","user.email=test@example.invalid","commit","-m","fixture");
  return new AtlasEngine().index(root);
}
afterEach(()=>{
  for (const root of scratch.splice(0)) if (path.dirname(root)===path.resolve(os.tmpdir()) &&
    path.basename(root).startsWith("atlas-v070-")) rmSync(root,{recursive:true,force:true});
});

describe("bounded resolution and review in v0.7.0",()=>{
  it("uses the assigned implementation and verified factory bindings only as possible targets",()=>{
    const index=indexOf({"api.ts":"export const sql = async () => 1;\nsql.query = (a:string) => 4;",
      "app.tsx":[
        "import {sql} from './api';",
        "import {useMemo} from 'react';",
        "export const value = sql.query('x');",
        "window.setTimeout(()=>1,1);",
        "type Copy={tr:(s:string)=>string};",
        "function makeCopy(): Copy {return {tr: value=>value.toLowerCase()}}",
        "function Widget(){const copy=useMemo(()=>makeCopy(),[]);return copy.tr('abc')}",
        "const external = (n:string)=>n.toLowerCase();",
        "function open():any {return {act:external}}",
        "const v=open();v.act('a');",
        "interface I {}",
        "class Service implements I { create():any {return {run(){return 1}}} }",
        "const svc = new Service();const job=svc.create();job.run();"
      ].join("\n")});
    const names=new Map(index.graph.entities.map(x=>[x.id,x.name]));
    const targets=index.graph.edges.filter(e=>e.relation==="may_call").flatMap(e=>
      e.evidence.filter(x=>x.confidence==="may").map(x=>[x.location?.startLine,names.get(e.target)]));
    expect(targets).toEqual(expect.arrayContaining([[3,"sql.query"],[4,"runtime:web"],
      [7,"anonymous@6:40"],[10,"external"],[13,"run@12:52"]]));
    expect(index.relationSites?.rows.filter(r=>[3,4,7,10,13].includes(r[3]))).toEqual([]);
  });
  it("rejects duplicated writes, computed mutation and lookalike hooks",()=>{
    const index=indexOf({"app.ts":[
      "const api=()=>0; api.query=()=>1; api.query=()=>2;",
      "const alt=()=>0; alt.query=()=>1; declare const key:string; alt[key]=()=>2;",
      "function useMemo(fn:any,deps:any):any {return (globalThis as any).unknown}",
      "const copy=useMemo(()=>({tr:()=>1}),[]);",
      "copy.tr();",
      "export {}"
    ].join("\n")});
    const snapshotId=index.graph.snapshotId;
    const names=functionPage(index,{snapshotId,limit:50}).entries.map(x=>x.name);
    expect(names).not.toContain("api.query");
    expect(names).not.toContain("alt.query");
    expect(index.relationSites?.rows.some(r=>r[3]===5)).toBe(true);
  });
  it("profiles exact sites before unrelated inputs and preserves every count",()=>{
    const id="entity:"+"0".repeat(24);
    const scope={unknownRelations:1,truncated:false,parseFailures:[],skippedInputs:
      Array.from({length:10},(_,i)=>({path:i+".ts",reason:"Missing",impact:"unknown_impact"}))} as unknown as AnalysisScope;
    const gaps=localGaps(scope,"a.ts",scope.skippedInputs.map(i=>i.path),
      {version:1,total:1,rows:[["typescript_graph_builder","TS_CALL_TARGET_ABSENT","a.ts",12,4,id,"type_information_unavailable",[id]]]},id);
    expect(gaps).toMatchObject({matches:11,callerMatches:1,omitted:3});
    expect(gaps.gaps[0]).toMatchObject({path:"a.ts",callerId:id,line:12,column:4,candidateIds:[id]});
  });
  it("binds caller filters to the generation and preserves candidate limits",()=>{
    const index=indexOf({"input.ts":"export function action(v:any){v.miss();v.again();}"});
    const snapshotId=index.graph.snapshotId;
    const caller=functionPage(index,{snapshotId}).entries[0]!;
    expect(caller.locatedOpen).toBe(2);
    const request={snapshotId,callerId:caller.id,limit:1};
    const first=sitePage(index.relationSites,snapshotId,request);
    const last=sitePage(index.relationSites,snapshotId,{...request,offset:first.nextOffset!});
    expect(last.nextOffset).toBeNull();
    expect(first.entries[0]!.column).not.toBe(last.entries[0]!.column);
    expect(()=>sitePage(index.relationSites,"wrong",request)).toThrow();
  });
  it("reviews migration candidates separately from proven history and bounds the response",()=>{
    const scope={skippedInputs:[],parseFailures:Array.from({length:35},(_,i)=>({
      extractorId:"sql",path:"f.sql",line:i+1,message:"POSTGRES_SOURCE_MISSING_IDENTITY: not proven",
      hint:"conditional_ddl_candidate",candidatePath:"prior.sql",candidateLine:6
    }))} as unknown as AnalysisScope;
    const result=inputCoverage(scope);
    expect(result.migrationReview).toHaveLength(32);
    expect(result.migrationReview?.[0]).toMatchObject({line:1,candidatePath:"prior.sql",candidateLine:6});
    expect(result.additionalMigrationLocations).toBe(3);
    expect(result.failures).toBe(35);
  });
  it("omits only lines covered by an acknowledged range in the same file",()=>{
    const base={path:"a.ts",line:3,column:1,range:{startLine:2,endLine:4},
      evidence:{relation:"declares",confidence:"confirmed",from:"f",to:null},id:"i"} as const;
    const items=[{...base,state:"read",source:"two\nthree\nfour",proof:"first"},
      {...base,state:"reuse",range:{startLine:3,endLine:3},textOnly:true},
      {...base,path:"b.ts",state:"read",source:"b2\nb3\nb4",proof:"other"}] as const;
    const result=compactContextFiles(items);
    expect(result[0]!.source).toEqual([{startLine:2,source:"two"},{startLine:4,source:"four"}]);
    expect(result[0]!.facts[0]!.sites[1]!.reusedRange).toEqual([3,3]);
    expect(result[1]!.source).toEqual([{startLine:2,source:"b2\nb3\nb4"}]);
  });
});
