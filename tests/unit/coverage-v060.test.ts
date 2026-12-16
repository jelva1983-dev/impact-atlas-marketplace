import ts from "typescript";
import { createReceiverFlow } from "../../src/core/extraction/typescript-receiver-flow.js";
import {afterEach, describe, expect, it} from "vitest";
import {execFileSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import os from "node:os";
import {AtlasEngine} from "../../src/core/application/atlas-engine.js";
import {functionPage} from "../../src/core/application/function-page.js";
import {beginSites, finishSites, recordSite, sitePage, validateSites} from "../../src/core/application/relation-sites.js";

const roots: string[] = [];
function fixture(source: string) {
  const root = mkdtempSync(path.join(os.tmpdir(),"atlas-flow-"));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git",args,{cwd:root,stdio:"pipe"});
  git("init");
  writeFileSync(path.join(root,"test.ts"),source);
  git("add","test.ts");
  git("-c","user.name=Atlas","-c","user.email=test@example.invalid","commit","-m","fixture");
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) if (path.dirname(root) === path.resolve(os.tmpdir()) &&
    path.basename(root).startsWith("atlas-flow-")) rmSync(root,{recursive:true,force:true});
});

describe("scoped unresolved sites", () => {
  const at = {path:"src/a.ts",startLine:42,startColumn:3};
  const reason = "TS_CALL_TARGET_ABSENT";
  const producer = "typescript_graph_builder";
  const counts = [{primaryReason:reason,count:3}] as const;
  it("binds offsets to a generation and preserves unlocated counts", () => {
    const builder = {}, other = {};
    beginSites(builder,[at]);
    recordSite(other,producer,reason,at);
    recordSite(builder,producer,reason,at);
    recordSite(builder,producer,reason,{...at,startLine:53});
    recordSite(builder,producer,reason,{...at,path:"../other"});
    const sites = finishSites(builder,counts)!;
    const request = {snapshotId:"one",limit:1,reason};
    expect(sitePage(sites,"one",request)).toMatchObject({matched:2,unlocated:1,nextOffset:1,entries:[{line:42,column:3}]});
    expect(sitePage(sites,"one",{...request,offset:1})).toMatchObject({nextOffset:null,entries:[{line:53}]});
    expect(sitePage(sites,"one",{...request,path:"other"}).matched).toBe(0);
    expect(() => sitePage(sites,"two",request)).toThrow();
    expect(() => sitePage(sites,"one",{...request,limit:51})).toThrow();
    expect(() => sitePage(undefined,"one",request)).toThrow();
    expect(() => validateSites(sites,counts,new Set())).toThrow();
    expect(() => validateSites(sites,[],new Set([at.path]))).toThrow();
  });
  it("maps functions, arrows and callers without serializing source or arguments", () => {
    const root = fixture([
      "export function run(x:any){ return x.missing('private-value'); }",
      "export const entry = () => run({});",
      "export const value = 'private-value';",
      "export function load(s:string){return import(s)}"
    ].join("\n"));
    const index = new AtlasEngine().index(root);
    const snapshotId = index.graph.snapshotId;
    const sites = index.relationSites!;
    expect(sites.rows.length).toBe(sites.total);
    expect(JSON.stringify(sites)).not.toContain("private-value");
    const page = functionPage(index,{snapshotId});
    expect(page.entries.map(x=>x.name)).toEqual(["run","entry","load"]);
    expect(page.entries[0]).toMatchObject({incoming:1,locatedOpen:1});
    expect(page.entries[1]).toMatchObject({outgoing:1});
    expect(sitePage(sites,snapshotId,{snapshotId,callerId:page.entries[0]!.id}).entries[0]).toMatchObject({line:1});
    expect(sitePage(sites,snapshotId,{snapshotId,reason:"TS_EXTRACT_DYNAMIC_IMPORT_ARGUMENT_NONLITERAL"}).entries[0]?.line).toBe(4);
    expect(new AtlasEngine({relationDiagnosticSummaryEnabled:false}).index(root).relationSites).toBeUndefined();
  });
});

describe("bounded source receiver flow", () => {
  it("traces local parameters, direct callbacks and returned methods without name matching", () => {
    const root = fixture([
      "class Store { hit() { return 1 } }",
      "function use(x:any) { return x.hit(); }",
      "function send(cb:any) { cb(new Store()); }",
      "use(new Store());",
      "send((v:any) => v.hit());",
      "function build():any { return { write(){ return 1; } }; }",
      "const session = build(); session.write();",
      "export {}"
    ].join("\n"));
    const index = new AtlasEngine().index(root);
    const sites = index.graph.edges.flatMap(e => e.relation === "may_call" && !e.evidence.some(x => x.confidence === "confirmed")
      ? e.evidence.map(x => x.location?.startLine) : []);
    expect(sites).toEqual(expect.arrayContaining([2,5,7]));
    expect(index.relationSites?.rows.filter(x => [2,5,7].includes(x[3]) && x[1] === "TS_CALL_TARGET_ABSENT")).toEqual([]);
  });
  it("follows a constructor and a namespace factory returning an inline method", () => {
    const root = fixture([
      "import * as api from './maker.ts';",
      "class Client { create(){ return api.open(); } }",
      "const make = () => new Client();",
      "const client = make(); const session = client.create();",
      "session.read();"
    ].join("\n"));
    writeFileSync(path.join(root,"maker.ts"),"export function open(): any {return {read(){return 1}}}");
    const index = new AtlasEngine().index(root);
    const edge = index.graph.edges.find(e => e.relation === "may_call" && e.evidence.some(x =>
      x.location?.path === "test.ts" && x.location.startLine === 5));
    expect(index.graph.entities.find(e=>e.id===edge?.target)?.attributes.path).toBe("maker.ts");
    const input = path.join(root,"test.ts");
    const program = ts.createProgram([input],{module:ts.ModuleKind.ESNext, noLib:true, types:[]});
    const last = program.getSourceFile(input)!.statements.at(-1)! as ts.ExpressionStatement;
    const site = (last.expression as ts.CallExpression).expression as ts.PropertyAccessExpression;
    const targets = createReceiverFlow()(program.getTypeChecker(),site.expression,"read");
    expect(targets?.map(t=>path.basename(t.getSourceFile().fileName))).toEqual(["maker.ts"]);
  });
  it("does not close a mixed receiver, an exported argument, a replaced method or a forwarded callback", () => {
    const root = fixture([
      "class A { run(){} } class B { run(){} }",
      "function many(x:any){x.run()} many(new A()); many(new B());",
      "export function open(x:any){x.run()} open(new A());",
      "function relay(cb:any){ cb(new A()); leak(cb) }",
      "relay((v:any)=>v.run());",
      "function build():any { return { run(){ return 1 } }; }",
      "const x=build(); x.run = another; x.run();",
      "function broken():any {if (flag) return {run(){}};}",
      "const y = broken(); y.run();"
    ].join("\n"));
    const index = new AtlasEngine().index(root);
    const lines = index.relationSites!.rows.map(x=>x[3]);
    expect(lines).toEqual(expect.arrayContaining([2,3,5,7,9]));
  });
});
