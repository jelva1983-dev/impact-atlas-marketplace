import { test } from "node:test";
import assert from "node:assert/strict";
import { score } from "./score-map-trials.mjs";

const phase=(...windows)=>({windows,unknownReads:0,inputTokens:100,cachedTokens:30,
  elapsedMs:50,refreshMs:10,localizationMs:10});
const span=(first,last,reason="ordinary",segment=0)=>({first,last,reason,segment});
test("counts matched preparation cost, repeated reads and hidden regressions",()=>{
  const x=example();
  x.C.preparation=phase(span(2,5));
  assert.throws(()=>score([x]),/Preparation/);
  x.A.preparation=phase();
  x.B.preparation=phase();
  x.C.preparation.inputTokens=160;
  x.C.cold.elapsedMs=20;
  x.C.regressions=1;
  x.C.hiddenPass=false;
  const result=score([x]);
  assert.equal(result.includesPreparation,true);
  const metrics=result.paired.CVsA;
  assert.equal(metrics.uncachedTokens.total,-60);
  assert.equal(metrics.elapsedMs.total,30);
  assert.equal(metrics.repeated.total,-4);
  assert.equal(metrics.regressions.worse,1);
  assert.equal(metrics.lostHiddenPass,1);
  assert.equal(score([example()]).includesPreparation,false);
});
function arm(id) {
  return {sandbox:id,memory:id,revision:"base",model:"model",environment:"lab",budget:1000,
    cold:phase(span(2,5),span(8,10)),reopen:phase(span(3,9,"before_edit")),
    resume:phase(span(1,10,"after_compaction"),span(1,10,"dependency",1)),
    files:[1,2],tests:[3],hiddenPass:true,firstPass:true,staleFacts:0,critical:0,regressions:0};
}
function example() {
  return {task:"fixture",reviewed:true,expectedFiles:[1,2],expectedTests:[3],A:arm("a"),B:arm("b"),C:arm("c")};
}
test("overlap uses inclusive intervals, counts a line only once per display and isolates changed text",()=>{
  const results=score([example()]);
  const {C:c}=results.rows[0];
  assert.equal(c.lines,34);
  assert.equal(c.repeated,14);
  assert.equal(c.byReason.before_edit,5);
  assert.equal(c.byReason.after_compaction,9);
  assert.equal(c.byReason.dependency,0);
  assert.equal(c.uncachedTokens,210);
  assert.deepEqual(results.worse,[]);
});
test("reports missing tests, extra recommendations and lost localization",()=>{
  const x=example();
  x.C.tests=[4]; x.C.cold.localizationMs=null; x.C.hiddenPass=false;
  const r=score([x]);
  assert.equal(r.worse.length,2);
  assert.deepEqual(r.worse[0].metrics,["localizationMs","extraTests","testRecall","hiddenPass"]);
  assert.deepEqual(r.summary.C.localizationMs,{n:0,median:null});
  assert.equal(r.summary.C.hiddenPassCount,0);
});
test("rejects unreviewed cases, mismatched budgets, reused state and unrequested payload",()=>{
  for (const change of [x=>x.reviewed=false,x=>x.C.budget++,x=>x.C.memory=x.A.memory,
    x=>x.C.sandbox=x.B.sandbox,x=>x.A.cold.body="unrequested",x=>x.B.resume.cachedTokens=101]) {
    const x=example(); change(x); assert.throws(()=>score([x]));
  }
});
