// Replay only the inspected declaration windows in an isolated temporary Git repo.
// No checked-out consumer scripts, build, network or database operations.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import ts from "typescript";
import { AtlasEngine } from "../dist/core/application/atlas-engine.js";
import { verifiedContextPlan } from "../dist/core/application/change-workflow.js";
import { declarationName } from "../dist/core/application/map-source.js";

const [root,revision] = process.argv.slice(2);
assert(root && /^[0-9a-f]{40}$/u.test(revision));
const options = { encoding:"utf8", windowsHide:true, maxBuffer:16*1024*1024, stdio:["ignore","pipe","pipe"] };
const report = JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL("./benchmark-map-history.mjs",import.meta.url)),root,revision,"20"], options));
const scratch = realpathSync.native(tmpdir());
const folder = mkdtempSync(join(scratch,"atlas-range-replay-"));
const git = (...args) => execFileSync("git",args,{...options,cwd:folder});
const fetchText = (ref,file) => execFileSync("git",["--no-pager","-C",root,"show",ref+":"+file],options);
const defs = (filename,text) => {
  const tree = ts.createSourceFile(filename,text,ts.ScriptTarget.Latest,true);
  const items = new Map();
  for (const s of tree.statements) {
    const name=declarationName(s)?.text;
    if(name && s.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) items.set(name,s.getText(tree));
  }
  return items;
};
const rows=[], skipped=[];
const cases = report.results.map(({commit,file},i) => {
  const before=fetchText(commit+"^",file),after=fetchText(commit,file);
  const source="case-"+i+"/"+basename(file);
  assert(/^case-\d+\/[\w.()[\]@-]+\.tsx?$/u.test(source));
  const left=defs(source,before),right=defs(source,after);
  return {source,commit,file,before,after,left,right};
});
try {
  git("init","-q");
  git("config","core.autocrlf","false");
  for(const item of cases) {
    mkdirSync(dirname(join(folder,item.source)),{recursive:true});
    writeFileSync(join(folder,item.source),item.before);
  }
  git("add","--",".");
  git("-c","user.email=replay@example.invalid","-c","user.name=Atlas","commit","-qm","isolated excerpts");
  const engine=new AtlasEngine();
  const pre=engine.index(folder,["node:development"]);
  const receipts = new Set();
  const plan=(idx,target,source,checked) => verifiedContextPlan(idx,target,[source],checked,true).report.items
    .find(site=>site.evidence.relation==="declares");
  for(const {source,commit,file,left,right} of cases) for(const [name,body] of left) {
    if(!right.has(name)) continue;
    const target=source+"#"+name;
    let site;
    try {site=plan(pre,target,source,new Set());}
    catch(e){if(!(e instanceof RangeError))throw e;}
    if (!site || !site.source || !site.proof) {skipped.push({commit,file,name});continue;}
    receipts.add(site.id);
    const warm=plan(pre,target,source,receipts);
    assert.equal(warm.state,"reuse");
    rows.push({commit,file,name,target,source,bodyChanged:body!==right.get(name),
      beforeLines:site.source.split("\n").length,beforeText:site.source});
  }
  for(const item of cases) writeFileSync(join(folder,item.source),item.after);
  const post=engine.index(folder,["node:development"]);
  assert.notEqual(pre.graph.snapshotId,post.graph.snapshotId);
  let reread=0,saved=0,unsafe=0;
  for(const r of rows) {
    const current=plan(post,r.target,r.source,new Set());
    const warm=plan(post,r.target,r.source,receipts);
    assert(current?.source && warm);
    r.afterLines=current.source.split("\n").length;
    r.reused=warm.state==="reuse";
    if (r.reused) {
      if (r.bodyChanged || current.source!==r.beforeText) unsafe++;
      saved+=r.afterLines;
    } else reread+=r.afterLines;
    delete r.beforeText;delete r.target;delete r.source;
  }
  const cold=rows.reduce((n,r)=>n+r.beforeLines,0);
  const summary={method:"Real verifiedContextPlan. One isolated source file per commit, declaration windows only. No model or end-to-end tasks.",
    commits:new Set(rows.map(r=>r.commit)).size,declarations:rows.length,skipped,changed:rows.filter(r=>r.bodyChanged).length,
    reused:rows.filter(r=>r.reused).length,unsafe,saved,lines:{uncached:[cold,cold,saved+reread],fileKey:[cold,0,saved+reread],actual:[cold,0,reread]}};
  console.log(JSON.stringify({summary,rows}));
  assert.equal(unsafe,0);
} finally {
  const actual=realpathSync.native(folder);
  if (actual===folder && dirname(actual)===scratch && basename(actual).startsWith("atlas-range-replay-") &&
      !lstatSync(folder).isSymbolicLink()) rmSync(actual,{recursive:true,force:false,maxRetries:3});
}
