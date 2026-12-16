import { parser as kotlin } from "@codincod/codemirror-lang-kotlin";
import { scanSqlLexically, SqlLexicalError } from "../database/sql-lexical-tokens.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { migrationIssue } from "./input-coverage.js";

type Gap = { path: string; reason: string; analyzer: string | null };
type Site = { line: number; name: string };
type Tree = ReturnType<typeof kotlin.parse>;
type Node = Tree["topNode"];

// The Kotlin grammar can treat "do { ... }" as a call with a trailing
// lambda followed by a bodyless while. Reparse both original spans in
// isolation. Report call spellings only, never synthesize graph edges.
export function kotlinLoopSites(text: string, line: number) {
  if (text.length > 128 * 1024 || !Number.isSafeInteger(line) || line < 1) return;
  const lines = text.split("\n");
  if (!/^\s*\}\s*while\s*\(/u.test(lines[line-1] ?? "")) return;
  const first = lines.slice(0,line-1).reduce((n,s)=>n+s.length+1,0);
  const end = first + lines[line-1]!.length;
  const tree = kotlin.parse(text);
  let split: Node | undefined;
  tree.iterate({from:first,to:end,enter(ref) {
    if (ref.type.isError && ref.node.parent?.name === "Block" &&
        ref.node.nextSibling?.name === "WhileStatement") split=ref.node;
  }});
  const body = split?.prevSibling;
  const tail = split?.nextSibling;
  const open = tail?.getChild("(");
  const close = tail?.getChild(")");
  if (!body || body.name !== "ExpressionStatement" || !tail || !open || !close ||
      !tail.lastChild?.type.isError || tail.lastChild.from !== tail.lastChild.to ||
      !/^\s*$/u.test(text.slice(close.to,tail.to)) || close.to > end ||
      !/^\s*$/u.test(text.slice(body.to,tail.from)) || text[body.to-1] !== "}" ||
      !/^while\s*$/u.test(text.slice(tail.from,open.from))) return;
  const head = /^do\s*(?=\{)/u.exec(text.slice(body.from,body.to));
  if (!head || close.to-body.from > 32*1024) return;
  const brace = body.from+head[0].length;
  const bodyStart = text.slice(0,brace).split("\n").length;
  const calls: Site[] = [];
  let more=0;
  function collect(prefix: string, from: number, to: number, suffix: string, start: number) {
    const source = prefix+text.slice(from,to)+suffix;
    const trial = kotlin.parse(source);
    if (trial.topNode.getChildren("FunctionDeclaration").length !== 1) return false;
    let valid=true;
    trial.iterate({enter(ref) {
      if (ref.type.isError) valid=false;
      if (ref.name !== "Call" || ref.from < prefix.length || ref.to > source.length-suffix.length) return;
      const callee = ref.node.firstChild;
      if (!callee || callee.name !== "Identifier") return;
      const name = source.slice(callee.from,callee.to);
      if (!/^[a-zA-Z_]\w{0,79}$/u.test(name)) return;
      if (calls.length >= 8) { more++; return; }
      calls.push({name,line:start+source.slice(prefix.length,callee.from).split("\n").length-1});
    }});
    return valid;
  }
  if (!collect("fun isolated() ",brace,body.to,"",bodyStart) ||
      !collect("fun isolated() { if ",open.from,close.to," {} }",line)) return;
  return {from:bodyStart, to:line, calls, more};
}

function catalogLeads(index: AtlasIndex, rpc: readonly string[]) {
  const names = new Set(rpc);
  const matches: {rpc:string; id:string; path?:string; layer:string}[]=[];
  let more=0;
  for (const entity of index.graph.entities) {
    const attr=entity.attributes;
    if (entity.kind!=="database_object" || attr.dialect!=="postgresql" || attr.objectKind!=="function") continue;
    const name=/^[a-z_]\w*\.([a-z_]\w*)\(/u.exec(entity.name)?.[1];
    if (!name || !names.has(name)) continue;
    if (matches.length>=8) {more++;continue;}
    matches.push({rpc:name,id:entity.id,layer:String(attr.layer??"unknown"),
      ...(typeof attr.sourcePath==="string"?{path:attr.sourcePath}:{})});
  }
  return {matches,more};
}

// Search unquoted RPC spellings only in migrations with reducer diagnostics.
// Comments, quoted strings and dollar bodies are outside this lexical pass.
export function migrationMentions(text: string, names: readonly string[]) {
  const tokens=scanSqlLexically({content:text,retainedWords:names}).tokens;
  const seen=new Set(tokens);
  return names.filter(name=>seen.has(name));
}

// Keep only bounded derived evidence, scoped to this graph. Reopen through
// the bounded workspace reader before reuse to catch concurrent edits.
type LeadsCache = {
  loops: Map<string,ReturnType<typeof kotlinLoopSites>>;
  words: Map<string,string[]>;
};
const cache=new WeakMap<AtlasIndex["graph"],LeadsCache>();

export function mapReviewLeads(index: AtlasIndex, operations: readonly {rpc:string}[], gaps: readonly Gap[]) {
  if (index.scope.overlayFreshness!=="fresh") return;
  const kotlinGaps=gaps.filter(g=>g.analyzer==="jvm-source" && g.path.endsWith(".kt") &&
    /^Grammar recovery in Block at line \d+$/u.test(g.reason));
  const names=[...new Set(operations.map(o=>o.rpc).filter(v=>/^[a-z][a-z0-9_]{0,62}$/u.test(v)))].slice(0,8);
  if (!names.length && !kotlinGaps.length) return;
  const memo:LeadsCache=cache.get(index.graph)??{loops:new Map(),words:new Map()};
  cache.set(index.graph,memo);
  const inputs=new Map(index.workspace.inputs.filter(i=>i.state==="present").map(i=>[i.path,i]));
  const read=(file:string,limit:number)=>{
    const input=inputs.get(file);
    if (!input || limit<=0) return;
    const result=readBoundedWorkspaceUtf8(input,index.workspace.identity.root,limit);
    return "text" in result?result:undefined;
  };
  const loops=kotlinGaps.slice(0,2).map(g=>{
    const line=Number(g.reason.split(" ").at(-1));
    const source=read(g.path,128*1024);
    if (source) {
      try {
        const key=JSON.stringify([inputs.get(g.path)!.contentHash,line]);
        const loop=memo.loops.has(key)?memo.loops.get(key):kotlinLoopSites(source.text,line);
        if (memo.loops.size<16) memo.loops.set(key,loop);
        if (loop) return {path:g.path,kind:"isolated_do_while" as const,...structuredClone(loop)};
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
      }
    }
    return {path:g.path,kind:"unresolved" as const,line};
  });
  const sql=new Map<string,Set<string>>();
  if (names.length) for (const item of index.scope.parseFailures) {
    const code=migrationIssue(item.message);
    if (!code || !item.path.endsWith(".sql")) continue;
    const codes=sql.get(item.path)??new Set<string>();
    codes.add(code);
    sql.set(item.path,codes);
  }
  let remaining=2*1024*1024, examined=0, more=0;
  const migrations: {path:string; words:string[]; codes:string[]}[]=[];
  for (const [path,codes] of [...sql].slice(0,32)) {
    if (!remaining) break;
    const source=read(path,remaining);
    if (!source) continue;
    remaining-=source.buffer.length;
    try {
      const key=JSON.stringify([inputs.get(path)!.contentHash,names]);
      const words=memo.words.get(key)??migrationMentions(source.text,names);
      if (memo.words.size<128) memo.words.set(key,words);
      examined++;
      if (words.length && migrations.length<6) migrations.push({path,words:[...words],codes:[...codes].slice(0,4)});
      else if (words.length) more++;
    } catch (error) {
      if (!(error instanceof SqlLexicalError)) throw error;
    }
  }
  return {
    evidence:"candidates_only" as const,
    ...(loops.length?{kotlin:loops,otherKotlinGaps:kotlinGaps.length-loops.length}:{}),
    ...(names.length?{postgres:{catalog:catalogLeads(index,names),migrations,more,examined,unchecked:sql.size-examined}}:{})
  };
}
