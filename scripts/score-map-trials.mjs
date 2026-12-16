// Offline comparison only. No chat, source text, commands, agent launch or telemetry.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const n = z.number().int().nonnegative().safe();
const label = z.string().regex(/^[A-Za-z0-9._-]{1,96}$/u);
const ids = z.array(n).refine(a => new Set(a).size === a.length);
const reasons = ["ordinary","before_edit","dependency","explicit","after_compaction"];
const window = z.strictObject({
  // segment identifies a single stable text version and coordinate system within the trial.
  segment:n, first:n.min(1), last:n.min(1), reason:z.enum(reasons)
}).refine(r=>r.first<=r.last);
const phase = z.strictObject({
  windows:z.array(window), unknownReads:n, inputTokens:n, cachedTokens:n,
  elapsedMs:n, refreshMs:n, localizationMs:n.nullable()
}).refine(p=>p.cachedTokens<=p.inputTokens && p.refreshMs<=p.elapsedMs &&
  (p.localizationMs===null || p.localizationMs<=p.elapsedMs));
const arm = z.strictObject({
  sandbox:label, memory:label, revision:label, model:label, environment:label, budget:n.min(1),
  preparation:phase.optional(), cold:phase, reopen:phase, resume:phase,
  files:ids, tests:ids, firstPass:z.boolean(), hiddenPass:z.boolean(), staleFacts:n,
  regressions:n, critical:n
}).refine(a=>a.critical<=a.regressions);
const trial = z.strictObject({
  task:label, reviewed:z.literal(true), expectedFiles:ids, expectedTests:ids, A:arm, B:arm, C:arm
});
const corePhases=["cold","reopen","resume"];
const variants=["A","B","C"];

function scoreArm(row, a) {
  const phases=a.preparation ? ["preparation",...corePhases] : corePhases;
  const ranges = new Map(), phasesObserved={};
  let lines=0, repeated=0;
  const byReason=Object.fromEntries(reasons.map(r=>[r,0]));
  for (const stage of phases) {
    const {windows, ...rest}=a[stage];
    let shown=0, overlap=0;
    for (const {segment,first,last,reason} of windows) {
      const covered=ranges.get(segment)??[];
      let common=0;
      for (const [lo,hi] of covered) common+=Math.max(0,Math.min(last,hi)-Math.max(first,lo)+1);
      shown+=last-first+1;
      overlap+=common;
      byReason[reason]+=common;
      const merged=[];
      covered.push([first,last]);
      for (const [lo,hi] of covered.sort((x,y)=>x[0]-y[0])) {
        const tail=merged.at(-1);
        if (!tail || lo>tail[1]+1) merged.push([lo,hi]);
        else tail[1]=Math.max(hi,tail[1]);
      }
      ranges.set(segment,merged);
    }
    phasesObserved[stage]={...rest,shown,overlap};
    lines+=shown;
    repeated+=overlap;
  }
  const total=k=>phases.reduce((v,p)=>v+a[p][k],0);
  const hits=(gold,found)=>gold.filter(id=>found.includes(id)).length;
  const f=hits(row.expectedFiles,a.files), t=hits(row.expectedTests,a.tests);
  return {lines,repeated,repeatRate:lines?repeated/lines:null,byReason,phases:phasesObserved,
    inputTokens:total("inputTokens"),uncachedTokens:total("inputTokens")-total("cachedTokens"),
    cachedTokens:total("cachedTokens"),elapsedMs:total("elapsedMs"),refreshMs:total("refreshMs"),
    unknownReads:total("unknownReads"),localizationMs:a.cold.localizationMs,
    fileRecall:row.expectedFiles.length ? f/row.expectedFiles.length:null,
    testRecall:row.expectedTests.length ? t/row.expectedTests.length:null,
    extraFiles:a.files.length-f,extraTests:a.tests.length-t,
    staleFacts:a.staleFacts,regressions:a.regressions,critical:a.critical,
    firstPass:Number(a.firstPass),hiddenPass:Number(a.hiddenPass)};
}

const lower=["repeatRate","repeated","lines","inputTokens","uncachedTokens","elapsedMs","refreshMs",
  "localizationMs","extraFiles","extraTests","staleFacts","regressions","critical","unknownReads"];
const higher=["fileRecall","testRecall","firstPass","hiddenPass"];
function median(xs) {
  const v=xs.filter(x=>x!==null).sort((a,b)=>a-b);
  return {n:v.length,median:v.length?(v[Math.floor((v.length-1)/2)]+v[Math.floor(v.length/2)])/2:null};
}
export function score(input) {
  const parsed=z.array(trial).min(1).safeParse(input);
  if (!parsed.success) throw new Error("Missing or invalid trial fields. Supply reviewed, de-identified measurements only.");
  const sessions=new Set(), memories=new Set(), tasks=new Set();
  const includesPreparation=!!parsed.data[0].A.preparation;
  const rows=parsed.data.map(t=>{
    if (tasks.has(t.task)) throw new Error("Duplicate task");
    tasks.add(t.task);
    const out={task:t.task};
    for (const v of variants) {
      const a=t[v];
      if (!!a.preparation !== includesPreparation) throw new Error("Preparation must be supplied for every arm and task or none.");
      if (["revision","budget","model","environment"].some(k=>a[k]!==t.A[k])) throw new Error("Unmatched conditions");
      if (sessions.has(a.sandbox)||memories.has(a.memory)) throw new Error("Non-independent trial");
      sessions.add(a.sandbox); memories.add(a.memory);
      out[v]=scoreArm(t,a);
    }
    return out;
  });
  const criteria=[...lower,...higher,"cachedTokens"];
  const summary=Object.fromEntries(variants.map(v=>[v,{
    ...Object.fromEntries(criteria.map(k=>[k,median(rows.map(r=>r[v][k]))])),
    firstPassCount:rows.filter(r=>r[v].firstPass).length,hiddenPassCount:rows.filter(r=>r[v].hiddenPass).length,
    missingLocalization:rows.filter(r=>r[v].localizationMs===null).length
  }]));
  const worse=[];
  for(const r of rows) for(const [v,base] of [["B","A"],["C","A"],["C","B"]]) {
    const metrics=[...lower,...higher].filter(k=>r[base][k]!==null && (r[v][k]===null ||
      (lower.includes(k)?r[v][k]>r[base][k]:r[v][k]<r[base][k])));
    if(metrics.length) worse.push({task:r.task,v,base,metrics});
  }
  // Paired deltas preserve the task match. A positive cost delta means savings.
  const paired = {};
  for (const [v,base] of [["B","A"],["C","A"],["C","B"]]) {
    const label=v+"Vs"+base;
    paired[label]=Object.fromEntries(["inputTokens","uncachedTokens","elapsedMs","refreshMs","repeated",
      "regressions","critical","staleFacts","unknownReads"].map(metric=>{
      const deltas=rows.map(r=>r[base][metric]-r[v][metric]);
      return [metric,{...median(deltas),total:deltas.reduce((a,b)=>a+b,0),
        improved:deltas.filter(d=>d>0).length,worse:deltas.filter(d=>d<0).length}];
    }));
    paired[label].lostHiddenPass=rows.filter(r=>r[base].hiddenPass && !r[v].hiddenPass).length;
  }
  return {cases:rows.length,includesPreparation,paired,summary,worse,rows};
}
if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  let payload;
  try { payload=JSON.parse(readFileSync(process.argv[2],"utf8")); }
  catch { throw new Error("Supply one local JSON trial file."); }
  console.log(JSON.stringify(score(payload),null,2));
}
