import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atlasStatusInputSchema, atlasImpactInputSchema, atlasRefreshInputSchema } from "../dist/adapters/mcp/tool-schemas.js";

const root=fileURLToPath(new URL("../",import.meta.url));
const skill=path.join(root,"src/plugins/impact-atlas/skills/impact-atlas");
const plugins=[path.join(root,"dist/plugins/impact-atlas/skills/impact-atlas")];
const standalone=[];
const args=process.argv.slice(2);
for(let i=0;i<args.length;i++) {
  if(args[i]==="--standalone") {
    const dir=args[++i];
    assert(dir && !dir.startsWith("--"),"--standalone needs a skill directory");
    standalone.push(dir);
  } else {
    assert(!args[i].startsWith("--"),"Unexpected argument "+args[i]);
    plugins.push(args[i]);
  }
}
const targets=[...plugins,...standalone];
const files=["SKILL.md",...readdirSync(path.join(skill,"references")).map(n=>"references/"+n)];
for(const file of files) for(const target of targets) {
  assert.deepEqual(readFileSync(path.join(target,file)),readFileSync(path.join(skill,file)),file+" differs in "+target);
}
for(const target of plugins) for(const name of ["agent-rules.mjs","install.mjs","hooks/hooks.json","hooks/guide.mjs"]) {
  const relative=path.join("../..",name);
  assert.deepEqual(readFileSync(path.join(target,relative)),readFileSync(path.join(skill,relative)),name+" differs in "+target);
}
const spec=readFileSync(path.join(skill,"SKILL.md"),"utf8");
const id="0".repeat(24);
for(const label of ["AGENTS.md","PROJECT_LOCKED","miniMap","mapCursor","contextCheck.mapProof","baselineGeneration","verifyAgain","testResults","pageProof",
  "callerMatches","symbol_catalog_candidates","module_catalog_candidates","partial_candidates",
  "migrationReview","additionalMigrationLocations","unresolved_caller_sites","risk.reasons","testPriorities.first","contractChecks.leads","npm run self:check","scripts/compare-self.py"]) {
  assert(spec.includes(label),"Missing instruction: "+label);
}
for (const match of spec.matchAll(/\]\((references\/[^)]+\.md)\)/gu)) assert(files.includes(match[1]));
const base={root,paths:["src/core/index.ts#example"]};
const generation="snapshot:"+id;
for(const option of ["relationPage","functionPage"]) {
  const match=spec.match(new RegExp(option+" with\\s+(\\{[^}]+\\})","u"));
  assert(match,"Missing status example for "+option);
  atlasStatusInputSchema.parse({root,compact:true,[option]:JSON.parse(match[1].replace("<id>",generation))});
}
const combined=JSON.parse(spec.match(/workflow: (\{"kind":"summary","miniMap":"auto"[^}]*\})/u)?.[1]??"null");
assert.equal(combined?.includeTargetContext,true);
atlasImpactInputSchema.parse({...base,workflow:combined});
const guide=readFileSync(path.join(skill,"references/diagnostic-workflows.md"),"utf8");
const plans=new Set();
for (const match of (spec+"\n"+guide).matchAll(/workflow: (\{"kind":"summary"[^}]*\})/gu)) {
  const workflow=JSON.parse(match[1]);
  atlasImpactInputSchema.parse({...base,workflow});
  if (!workflow.intent && !workflow.plannedFiles && !workflow.miniMap) continue;
  assert.equal(workflow.miniMap,"auto");
  assert.equal(workflow.includeTargetContext,true);
  if (workflow.plannedFiles) assert.equal(new Set(workflow.plannedFiles).size,2);
  plans.add([!!workflow.intent,!!workflow.plannedFiles].join("/"));
}
assert.equal(plans.size,4,"Missing single-file, signature, multi-file or combined example");
atlasImpactInputSchema.parse({...base,workflow:{kind:"summary",miniMap:true,mapCursor:"map:"+id+".8",
  baselineGeneration:generation,plannedFiles:["src/core/index.ts"],testResults:{generation,files:[]}}});
atlasImpactInputSchema.parse({...base,workflow:{kind:"context",compact:true,atGeneration:generation,includeSources:true}});
atlasRefreshInputSchema.parse({root,contextCheck:{target:base.paths[0],generation,
  pageProof:"context-page-proof:"+id,mapProof:"map-proof:"+id}});
console.log("Verified skill, "+(files.length-1)+" references, "+targets.length+" installations and map/context request schemas.");
