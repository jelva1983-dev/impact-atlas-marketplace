import {execFileSync} from "node:child_process";
import {readFileSync, realpathSync, writeFileSync} from "node:fs";
import path from "node:path";
import {AtlasMcpService} from "../dist/adapters/mcp/atlas-mcp-service.js";
import {discoverGitWorkspace} from "../dist/core/workspace/git-workspace.js";

const [rootArg, manifest, output, stateHome] = process.argv.slice(2);
if (!rootArg || !manifest || !output || !stateHome)
  throw Error("Usage: node scripts/benchmark-change-workflows.mjs <root> <cases.json> <report.json> <Atlas state directory>");
const root = realpathSync.native(path.resolve(rootArg));
const cases = JSON.parse(readFileSync(manifest, "utf8"));
const service = new AtlasMcpService({authorizedRoots:[root], stateLocation:{stateHome},
  relationDiagnosticMode:process.env.IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE});
function git(args, missingOk = false) {
  try {return execFileSync("git",["--no-optional-locks","-c","safe.directory="+root.replaceAll("\\","/"),"-C", root,...args],
    {encoding:"utf8", maxBuffer:16*1024*1024});} catch(e) {if(missingOk && e.status === 1) return "";throw e;}
}
function verifyFiles(paths) {
  const unique = [...new Set(paths)].filter(Boolean).sort();
  for (const file of unique) {
    const actual = realpathSync.native(path.resolve(root,file)), rel = path.relative(root,actual);
    if (rel === ".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel)) throw Error("Invalid candidate path");
    readFileSync(actual);
  }
  return unique;
}
function verifyReviewFiles(files, base, head) {
  // Deleted paths can only be opened in the older revision.
  for (const file of files) {
    const revision = git(["ls-tree", "--name-only", head, "--", file]).trim() ? head : base;
    git(["show", revision + ":" + file]);
  }
}
function score(found, expected, cohort) {
  const selected = found.filter(x=>cohort.includes(x));
  return {found:selected, misses:expected.filter(x=>!selected.includes(x)),
    wrong:selected.filter(x=>!expected.includes(x)), unscored:found.length-selected.length};
}
const elapsed=t=>Math.round(performance.now()-t);
try {
  let t=performance.now();let status=service.status({root});const openMs=elapsed(t);
  let indexMs=null;
  if(status.generationCompatibility!=="compatible" || status.scope.overlayFreshness!=="fresh"){
    if(!cases.refresh)throw Error("Benchmark requires an existing compatible fresh generation");
    t=performance.now();await service.refresh({root,mode:"incremental"});indexMs=elapsed(t);status=service.status({root});
  }
  if(status.generationCompatibility!=="compatible" || status.scope.overlayFreshness!=="fresh")throw Error("Generation is not current");
  t=performance.now();const ws=discoverGitWorkspace(root);const freshnessMs=elapsed(t);
  if(ws.identity.overlayId!==status.scope.overlayId)throw Error("Workspace changed before measurement");
  const reports=[];
  for(const task of cases.tasks){
    const cohort=task.cohort??[], expected=task.expected??[];
    if(!expected.every(p=>cohort.includes(p)))throw Error("Expected file outside evaluation cohort");
    let start=performance.now(), fileList=[], verdict=null, gitResult,atlasResult;
    if(task.kind==="review"){
      fileList=git(["diff","--name-only","-z",task.base,task.head,"--",":(exclude,icase,glob)**/*.md"]).split("\0").filter(Boolean);
      verifyReviewFiles(fileList, task.base, task.head);
    } else if(task.kind==="release"){
      const evidence=task.evidenceFile?JSON.parse(readFileSync(task.evidenceFile,"utf8")):null;
      if(evidence?.signature || evidence?.payload)throw Error("Unsigned-readback benchmark accepts only raw source observations");
      verdict="unverified";
    } else {
      const args=["grep","-Ilz","-F",...task.terms.flatMap(x=>["-e",x]),"--",...task.search];
      fileList=verifyFiles(git(args,true).split("\0"));
      for (const hop of task.follow ?? []) {
        // The next source-search term must occur in an already opened candidate.
        if (!fileList.some(p=>readFileSync(path.join(root,p),"utf8").includes(hop.term))) break;
        const hits=git(["grep","-Ilz","-F","-e",hop.term,"--",...hop.search],true);
        fileList=[...new Set([...fileList,...verifyFiles(hits.split("\0"))])];
      }
    }
    gitResult={ms:elapsed(start), openedFiles:fileList.length+(task.evidenceFile?1:0),...score(fileList,expected,cohort), verdict};
    start=performance.now();
    if(task.kind==="release"){
      const evidence=task.evidenceFile?{payload:readFileSync(task.evidenceFile).toString("base64url")}:undefined;
      const request={kind:"release",environment:"TEST",deployment:task.deployment,stages:task.stages,...(evidence?{evidence}:{})};
      const r=service.workflow({root,paths:[task.deployment],workflow:request}).report;
      atlasResult={ms:elapsed(start),openedFiles:task.evidenceFile?1:0,verdict:r.verdict, nextMissingStage:r.runtime.nextMissingStage,
        matchesOracle:r.verdict===task.verdict};
    }else if(task.kind==="review"){
      const r=service.workflow({root,paths:[task.base,task.head],workflow:{kind:"review"}}).report;
      const paths=[...new Set(r.changes.map(c=>c.after??c.before))];
      const tests=[...new Set([...(r.before?.impact.tests??[]),...(r.after?.impact.tests??[])].map(i=>i.test.path))];
      verifyReviewFiles(paths, task.base, task.head);
      atlasResult={ms:elapsed(start),openedFiles:paths.length,...score(paths,expected,cohort),tests,partial:r.impactDelta.partial};
    } else if (task.kind === "chain") {
      const inventory = new Map();
      let pagesRead = 0, cursor, impact;
      do {
        const r = service.workflow({root, paths: [task.locator], workflow: {kind: "files", cursor}}).report;
        impact = r.impact;
        if (!impact || impact.generation !== status.snapshotId || impact.page.offset !== inventory.size)
          throw Error("File inventory changed or the locator was unresolved: " + task.locator);
        for (const row of impact.files) {
          if (inventory.has(row.path)) throw Error("Duplicate file on an impact page");
          inventory.set(row.path, row);
        }
        pagesRead++;
        cursor = impact.page.nextCursor;
      } while (cursor);
      if (inventory.size !== impact.page.totalFiles) throw Error("Incomplete file inventory");
      const rows = [...inventory.values()];
      const paths = verifyFiles(rows.filter(row => row.verifyFirst).map(row => row.path));
      const ms = elapsed(start);
      // Read the rest separately to measure the same exhaustive task as the original benchmark.
      const remainder = verifyFiles(rows.filter(row => !row.verifyFirst).map(row => row.path));
      const all = [...paths, ...remainder];
      const tests = rows.filter(row => row.isTest).map(row => row.path);
      atlasResult = {ms, openedFiles: paths.length, ...score(paths, expected, cohort), pagesRead, tests,
        generation: impact.generation, totalTests: impact.totalTests, totalConsumers: impact.totalConsumers,
        totalFrontier: impact.totalFrontier, completeness: impact.completeness, graphCompleteness: impact.graphCompleteness,
        verificationStrategy: impact.verificationStrategy, traversalTruncated: impact.traversalTruncated, gaps: impact.gaps, bounds: impact.bounds,
        verificationPaths: paths, fullInventory: {ms: elapsed(start), openedFiles: all.length,
          ...score(all, expected, cohort), paths: all.sort()}};
    }else{
      const diagnose = cursor => service.workflow({
        root, paths: [task.locator], workflow: {kind: "diagnose", ...(cursor ? {cursor} : {})}
      }).report.impact;
      let impact = diagnose();
      if (!impact) throw Error("Unresolved locator " + task.locator);
      const generation = impact.generation;
      const requiredRows = task.kind === "tests" ? impact.page.totalTests :
        impact.directConsumers;
      const consumers = [], testEntries = [];
      let pagesRead = 0;
      for (;;) {
        if (!impact || impact.generation !== generation || impact.page.offset !== pagesRead * impact.page.size)
          throw Error("Impact pages differ in generation or offset for " + task.locator);
        consumers.push(...impact.consumers);
        testEntries.push(...impact.tests);
        pagesRead++;
        if (impact.page.offset + impact.page.size >= requiredRows) break;
        if (!impact.page.nextCursor) throw Error("Missing impact page for " + task.locator);
        impact = diagnose(impact.page.nextCursor);
      }
      const tests = testEntries.map(item => item.test.path);
      if (task.kind !== "tests" && task.kind !== "direct") throw Error("Unknown benchmark kind: " + task.kind);
      const candidates = task.kind === "tests" ? tests : consumers.filter(item => item.direct).map(item => item.path);
      const paths = verifyFiles(candidates.filter(Boolean));
      atlasResult = {ms: elapsed(start), openedFiles: paths.length, ...score(paths, expected, cohort), tests,
        pagesRead, generation, totalTests: impact.page.totalTests, totalConsumers: impact.page.totalConsumers,
        unassessedTests: tests.filter(p => !cohort.includes(p)).length, truncated: impact.truncated, bounds: impact.bounds};
    }
    reports.push({task:task.name,kind:task.kind,oracle:expected,git:gitResult,atlas:atlasResult});
    console.log(task.name,JSON.stringify({gitMs:gitResult.ms,atlasMs:atlasResult.ms,misses:atlasResult.misses?.length}));
  }
  const locators=cases.tasks.filter(task=>task.locator).map(task=>task.locator).slice(0,4);
  let batch = {status: "not_applicable"};
  if (locators.length >= 2) {
    let tBatch = performance.now();
    const separate = locators.map(locator => service.workflow({root,paths:[locator],workflow:{kind:"diagnose"}}).report);
    const separateMs = elapsed(tBatch);
    tBatch = performance.now();
    const combined = service.workflow({root,paths:locators,workflow:{kind:"diagnose"}}).report;
    const batchMs = elapsed(tBatch);
    const batchIdentical = JSON.stringify(separate) === JSON.stringify(combined.reports);
    if (!batchIdentical) throw Error("Batched and separate diagnoses disagree");
    batch = {status: "measured", separateMs, batchMs, batchIdentical};
  }
  const end=service.status({root});
  if(end.snapshotId!==status.snapshotId || end.scope.overlayFreshness!=="fresh")throw Error("Workspace changed during measurement");
  writeFileSync(output,JSON.stringify({root,revision:status.scope.revision,generation:status.snapshotId,openMs,indexMs,freshnessMs,batch,
    note:"Git uses a predeclared search recipe. Counts of wrong or missed files refer only to the fixed evaluation cohort. Both methods open their proposed diff files from Git. Counts exclude internal indexing and freshness reads. Times are machine wall clock.", reports},null,2));
} finally {service.close();}
