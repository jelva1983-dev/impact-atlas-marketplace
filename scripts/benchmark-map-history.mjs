// Compare text invalidation on historical edits, without checking out or running consumer code.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { rangeResolver } from "../dist/core/application/context-range.js";
import { declarationName } from "../dist/core/application/map-source.js";

const [root, head, requested = "20"] = process.argv.slice(2);
if (!root || !/^[0-9a-f]{40}$/u.test(head) || !/^(?:[1-9]|[1-4]\d|50)$/u.test(requested))
  throw new Error("Usage: node scripts/benchmark-map-history.mjs <root> <full revision> [1..50]");
const git = args => execFileSync("git", ["--no-pager","-C",root,...args], {
  encoding:"utf8", windowsHide:true, maxBuffer:16*1024*1024, stdio:["ignore","pipe","pipe"]
});
const revisions = git(["log","-120","--no-merges","--format=@%H","--no-renames","--diff-filter=M",
  "--name-only",head,"--","src/**/*.ts","src/**/*.tsx"]).split(/^@/mu);
function view(file,text) {
  const lines=text.split(/\r\n|[\r\n]/u);
  const ast=ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true);
  const range=rangeResolver(file,lines);
  const defs = new Map();
  for(const s of ast.statements) {
    const id=declarationName(s);
    if (!id || !s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) continue;
    const line=ast.getLineAndCharacterOfPosition(s.getStart(ast)).line+1;
    const first=Math.max(1,line-2), last=Math.min(line+5,ast.getLineAndCharacterOfPosition(s.end).line+1);
    const snippet=lines.slice(first-1,last);
    if (!snippet.length || snippet.some(line=>line.length>400)) continue;
    const source=snippet.join("\n");
    defs.set(id.text,{source,body:s.getText(ast),count:snippet.length,key:range?.(id.text,line,1,first,last,source)});
  }
  return defs;
}
const results=[];
const sum={symbols:0,changedBodies:0,reusedAfterEdit:0,falseReuse:0,coldLines:0,afterEditLines:0,savedLines:0};
for (const item of revisions) {
  const [commit,...paths]=item.trim().split(/\r?\n/u);
  if (!commit) continue;
  const candidates=paths.filter(f=>/^src\/[a-zA-Z0-9_./()[\]@-]+\.tsx?$/u.test(f) && !/\.d\.ts$|\.test\.|__tests__|generated/u.test(f));
  // Stable ordering without choosing files by the amount of reuse.
  const key=f=>createHash("sha256").update(commit+f).digest("hex");
  candidates.sort((a,b)=>key(a).localeCompare(key(b)));
  for (const file of candidates.slice(0,8)) {
    const before=git(["show",commit+"^:"+file]), after=git(["show",commit+":"+file]);
    if (before===after || before.length>200000 || after.length>200000) continue;
    const start=performance.now();
    const a=view(file,before), b=view(file,after);
    const common=[...a.keys()].filter(n=>b.has(n));
    if (!common.length) continue;
    const row={commit,file,symbols:common.length,changedBodies:0,reusedAfterEdit:0,falseReuse:0,
      coldLines:0,afterEditLines:0,savedLines:0};
    for (const name of common) {
      const prev=a.get(name), next=b.get(name);
      row.coldLines+=prev.count;
      row.afterEditLines+=next.count;
      if (prev.body!==next.body) row.changedBodies++;
      if (prev.key && prev.key===next.key) {
        row.reusedAfterEdit++;
        row.savedLines+=next.count;
        if(prev.source!==next.source || prev.body!==next.body) row.falseReuse++;
      }
    }
    for (const k of Object.keys(sum)) sum[k]+=row[k];
    results.push({...row,projectionMs:Math.round(performance.now()-start)});
    break;
  }
  if(results.length>=Number(requested)) break;
}
const {coldLines,afterEditLines,savedLines}=sum;
console.log(JSON.stringify({version:1,scope:"static declaration ranges, one modified source per revision, no agent or application execution",
  revision:head,count:results.length,sum,lines:{uncached:[coldLines,coldLines,afterEditLines],
  fileKey:[coldLines,0,afterEditLines],rangeKey:[coldLines,0,afterEditLines-savedLines]},results}));
if (sum.falseReuse || results.length!==Number(requested)) process.exitCode=1;
