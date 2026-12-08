import path from "node:path";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import ts from "typescript";
import type { AtlasIndex } from "../../core/application/atlas-engine.js";
import { bindTestTrace, lexicalTraceOwner, spanKey, traceAnchors } from "../../core/application/test-observations.js";
import type { SourceLocation } from "../../core/domain/index.js";
import { sha256 } from "../../core/infrastructure/hash.js";

function canonicalFileParent(file: string): string {
  return path.join(realpathSync.native(path.dirname(file)), path.basename(file));
}

// Loaded only by an explicitly configured, trusted local test runner. No runner
// or project modules are imported by the MCP server.
export function vitestTracePlugin(index: AtlasIndex, options: {
  testPath: string; profile: string; runId: string;
  callerPaths: readonly string[]; targetPaths: readonly string[]; output: string;
  sites?: readonly SourceLocation[];
}) {
  const {testPath, profile, runId, callerPaths, targetPaths} = options;
  const header = {testPath, profile, runId, generation:index.graph.snapshotId};
  if (!bindTestTrace(index,{...header,calls:[]})) throw new Error("Invalid test trace scope");
  const root = index.workspace.identity.root;
  if (!path.isAbsolute(options.output)) {
    throw new Error("Select an absolute output file outside the source tree");
  }
  const output = canonicalFileParent(options.output);
  const relative = path.relative(root, output);
  if (!(relative.startsWith(".." + path.sep) || path.isAbsolute(relative))) {
    throw new Error("Select an absolute output file outside the source tree");
  }
  if (lstatSync(output, {throwIfNoEntry:false})) throw new Error("Select a new trace output path");
  const files = new Set([testPath,...callerPaths,...targetPaths]);
  const inputs = new Map(index.workspace.inputs.filter(i => i.state === "present" && files.has(i.path))
    .map(i => [i.path,i.contentHash]));
  if (files.size > 128 || inputs.size !== files.size) throw new Error("Invalid test trace file selection");
  const inputNames = new Set([...inputs.keys()].map(file => path.posix.basename(file)));
  const anchors = traceAnchors(index,profile,files);
  const selected = options.sites && new Set(options.sites.map(spanKey));
  const id = "__atlas_" + randomUUID().replaceAll("-","");
  const js = JSON.stringify;
  // Capture identity at declaration, not a matching function name or a
  // coincidentally executed line. Preserve receiver, argument order and returns.
  const helper = [
    "function "+id+"(){return globalThis."+id+" ??= {",
    "ids:new WeakMap(), pairs:new Map(), active:false, overflow:false,",
    "register(o,entries){for(const [k,decl] of entries){const f=Object.getOwnPropertyDescriptor(o,k)?.value;",
    "if(typeof f==='function')this.ids.set(f,decl)} return o},",
    "method(obj,k,at,optional){if(optional&&obj==null)return;return this.bind(obj[k],obj,at)},",
    "bind(fn,obj,at){return (...args)=>{const target=this.ids.get(fn);",
    "if(target&&this.active){const pair={...at,target}, k=JSON.stringify(pair);",
    "if(this.pairs.size<256)this.pairs.set(k,pair);else if(!this.pairs.has(k))this.overflow=true}",
    "return Reflect.apply(fn,obj,args)}}}}"
  ].join("\n");
  return {
    name:"impact-atlas-test-trace", enforce:"pre" as const,
    transform(code:string, moduleId:string) {
      if (!path.isAbsolute(moduleId) || !inputNames.has(path.basename(moduleId))) return;
      let file: string;
      try {
        // Match the native workspace identity even when a runner supplies an alias.
        file = path.relative(root, canonicalFileParent(moduleId)).split(path.sep).join("/");
      } catch {
        return;
      }
      if (!inputs.has(file)) return;
      if (sha256(code) !== inputs.get(file)) throw new Error("Test trace requires original indexed source: " + file);
      const sf = ts.createSourceFile(file,code,ts.ScriptTarget.Latest,true);
      function span(n:ts.Node) {
        const a=sf.getLineAndCharacterOfPosition(n.getStart(sf)), b=sf.getLineAndCharacterOfPosition(n.end);
        return {path:file,startLine:a.line+1,startColumn:a.character+1,endLine:b.line+1,endColumn:b.character+1};
      }
      const edits: {start:number;end:number;text:string}[] = [];
      const insert=(at:number,text:string)=>edits.push({start:at,end:at,text});
      const metadata = (n:ts.Node)=>anchors.targets.get(spanKey(span(n))) ? span(n) : undefined;
      function callAnchor(n:ts.CallExpression) {
        const site = span(n), key = spanKey(site);
        if (selected && !selected.has(key)) return;
        if (anchors.sites.has(key)) return anchors.sites.get(key) ? {site} : undefined;
        const owner = lexicalTraceOwner(n, anchors.targets);
        return owner ? {site,owner} : undefined;
      }
      function visit(n:ts.Node) {
        if (targetPaths.includes(file) && ts.isBlock(n) && ts.isFunctionLike(n.parent)) {
          // Register hoisted functions on entry, before any local reassignment.
          let pos=n.getStart(sf)+1;
          for (const s of n.statements) {
            if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) break;
            pos=s.end;
          }
          const entries = registrationsFor(n.statements);
          if (entries.length) insert(pos, ";"+entries.join("")+"\n");
        }
        if (targetPaths.includes(file) && ts.isObjectLiteralExpression(n)) {
          const seen=new Set<string>(), entries=[];
          for(const p of n.properties){
            if (!p.name || !(ts.isIdentifier(p.name)||ts.isStringLiteral(p.name)) ||
                seen.has(p.name.text) || p.name.text==="__proto__") {entries.length=0;break}
            seen.add(p.name.text);
            const fn=ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) &&
              (ts.isArrowFunction(p.initializer)||ts.isFunctionExpression(p.initializer)) ? p.initializer : undefined;
            const loc=fn && (metadata(p) ?? metadata(fn));
            if(loc) entries.push([p.name.text,loc]);
          }
          if(entries.length){
            insert(n.getStart(sf),id+"().register(");
            insert(n.end,","+js(entries)+")");
          }
        }
        if (targetPaths.includes(file) && ts.isClassDeclaration(n) && !ts.getDecorators(n)?.length &&
            n.members.every(p => (!p.name || ts.isIdentifier(p.name) ||
              ts.isStringLiteral(p.name) || ts.isPrivateIdentifier(p.name)) &&
              !(ts.canHaveDecorators(p) && ts.getDecorators(p)?.length))) {
          const seen = new Set<string>(), entries = [];
          for (const p of n.members) {
            if (!p.name || !(ts.isIdentifier(p.name)||ts.isStringLiteral(p.name))) continue;
            if (seen.has(p.name.text)) {entries.length=0; break}
            seen.add(p.name.text);
            if (ts.isMethodDeclaration(p) && p.body && metadata(p) &&
                !ts.getModifiers(p)?.some(m => m.kind===ts.SyntaxKind.StaticKeyword))
              entries.push([p.name.text,span(p)]);
          }
          if(entries.length) insert(n.members.pos," static {"+id+"().register(this.prototype,"+js(entries)+")} ");
        }
        if (callerPaths.includes(file) && ts.isCallExpression(n) && !n.questionDotToken) {
          const e=n.expression;
          const simple=(v:ts.Expression):boolean=>ts.isIdentifier(v)||v.kind===ts.SyntaxKind.ThisKeyword||
            (ts.isPropertyAccessExpression(v)&&!v.questionDotToken&&simple(v.expression));
          const expr=ts.isIdentifier(e) && e.text!=="eval" ? "bind("+e.getText(sf)+",void 0," :
            ts.isPropertyAccessExpression(e)&&ts.isIdentifier(e.name)&&simple(e.expression)&&
              !["mock","unmock","hoisted","doMock","doUnmock"].includes(e.name.text)
              ? "method("+e.expression.getText(sf)+","+js(e.name.text)+"," : undefined;
          const optional=ts.isPropertyAccessExpression(e)&&!!e.questionDotToken;
          const at = expr && callAnchor(n);
          if(at && (!optional || !n.typeArguments))
            edits.push({start:e.getStart(sf),end:e.end,text:id+"()."+expr+js(at)+(optional?",true)?.":")")});
        }
        ts.forEachChild(n,visit);
      }
      visit(sf);
      function registrationsFor(statements:readonly ts.Statement[]) {
        const registrations: string[] = [];
        const names = new Map<string,number>();
        for (const n of statements) if (ts.isFunctionDeclaration(n) && n.name)
          names.set(n.name.text,(names.get(n.name.text) ?? 0)+1);
        for (const n of statements) {
          if (!ts.isFunctionDeclaration(n)||!n.name||!n.body||!metadata(n)) continue;
          if (names.get(n.name.text)!==1) continue;
          registrations.push(id+"().ids.set("+n.name.text+","+js(span(n))+");");
        }
        return registrations;
      }
      const registrations = targetPaths.includes(file) ? registrationsFor(sf.statements) : [];
      if (!edits.length && !registrations.length && file!==testPath) return;
      let end=0;
      const parts:string[]=[];
      for(const edit of edits.sort((a,b)=>a.start-b.start)){
        if(edit.start<end)throw new Error("Overlapping trace sites");
        parts.push(code.slice(end,edit.start),edit.text);
        end=edit.end;
      }
      code=parts.join("")+code.slice(end);
      const hook = file!==testPath ? "" : [
        "import {beforeAll as "+id+"B, afterAll as "+id+"A} from 'vitest';",
        id+"B(()=>{"+id+"().active=true});",
        id+"A(()=>{const s="+id+"(); s.active=false;",
        "if(s.overflow)throw Error('Too many observed calls. Narrow the selection.');",
        "if(!s.pairs.size){console.warn('[impact-atlas] no_observations. No trace was written.');return;}",
        "process.getBuiltinModule('node:fs').writeFileSync("+js(output)+",JSON.stringify({ ..."+js(header)+
          ", calls:[...s.pairs.values()]}),{flag:'wx',mode:0o600});});"
      ].join("\n");
      let offset = code.startsWith("#!") ? code.indexOf("\n")+1 : 0;
      for (const statement of sf.statements) {
        if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
        offset=statement.end;
      }
      return {code:code.slice(0,offset)+"\n"+registrations.join("\n")+"\n"+code.slice(offset)+"\n"+helper+"\n"+hook,map:null};
    }
  };
}
