import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {enabled, setup} from "../src/plugins/impact-atlas/agent-rules.mjs";
import {handle,usage} from "../src/plugins/impact-atlas/hooks/guide.mjs";

const here=fileURLToPath(new URL("../src/plugins/impact-atlas/", import.meta.url));
function fixture(t) {
  const parent=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"atlas agent ")));
  t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const root=path.join(parent,"app"),file=path.join(root,"AGENTS.md");
  fs.mkdirSync(root);
  execFileSync("git",["init","--quiet"],{cwd:root});
  const env={IMPACT_ATLAS_USAGE_HOME:path.join(parent,"state")};
  const input={cwd:root,session_id:"s1",turn_id:"t1"};
  const event=(hook_event_name,extra={})=>handle({...input,hook_event_name,...extra},env);
  const post=(name,data,extra={})=>event("PostToolUse",{
    tool_name:"mcp__impact-atlas__atlas_"+name,tool_input:{root},
    tool_response:{structuredContent:{ok:true,data}},...extra});
  const workspace={root,worktreeId:"worktree:123",revision:"r1",overlay:"o1",profiles:["node:development"]};
  const status={indexed:true,generationCompatibility:"compatible",snapshotId:"g1",workspace,
    scope:{overlayFreshness:"fresh",overlayId:"o1",profiles:workspace.profiles}};
  const impact={snapshotId:"g1",workspace,workflow:"summary",
    report:{reports:[{selection:"resolved",target:{path:"src/a.ts"},miniMap:{mode:"C"}}]}};
  const patch={tool_name:"apply_patch",tool_input:{command:"*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch"}};
  return {root,file,env,event,post,status,impact,patch,info:()=>usage(root,env.IMPACT_ATLAS_USAGE_HOME)};
}

test("project setup includes AGENTS.md once and restores user bytes",t=>{
  const {root,file}=fixture(t);
  const old=Buffer.from("\ufeff# Existing\r\n\r\nlocal changes");
  fs.writeFileSync(file,old);
  assert.equal(setup(root,"check"),"absent");
  assert.equal(setup(root),"installed");
  const after=fs.readFileSync(file);
  assert(!after.toString().match(/(?<!\r)\n/));
  assert(enabled(root));
  assert.equal(setup(root),"current");
  assert.deepEqual(fs.readFileSync(file),after);
  assert.equal(setup(root,"remove"),"removed");
  assert.deepEqual(fs.readFileSync(file),old);
  assert.equal(setup(root,"remove"),"absent");
});
test("public installer works with spaces, check, usage and removal",t=>{
  const {root,file,env}=fixture(t);
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[path.join(here,"install.mjs"),"--project",root,...args],
    {env:{...process.env,...env},encoding:"utf8"}));
  assert.equal(run().state,"installed");
  assert.equal(run("--check").state,"current");
  assert.equal(run("--usage").observedTurns,0);
  assert.equal(run("--remove").state,"removed");
  assert(!fs.existsSync(file));
  setup(root);
  fs.appendFileSync(file,"team changes\n");
  setup(root,"remove");
  assert.equal(fs.readFileSync(file,"utf8"),"team changes\n");
});
test("malformed markers, custom edits, overrides and unsafe paths fail closed",t=>{
  const {root,file}=fixture(t);
  fs.mkdirSync(path.join(root,"sub"));
  assert.throws(()=>setup(path.join(root,"sub")));
  assert.throws(()=>setup("."));
  const override=path.join(root,"AGENTS.override.md");
  fs.writeFileSync(override,"local rules");
  assert.throws(()=>setup(root),/priority/);
  fs.unlinkSync(override);
  setup(root);
  const initial=fs.readFileSync(file,"utf8");
  for (const bad of [initial+initial,initial.replace("For code","My code"),"<!-- impact-atlas:begin", "a".repeat(32767),Buffer.from([0xff])]) {
    fs.writeFileSync(file,bad);
    assert.throws(()=>setup(root));
    assert.deepEqual(fs.readFileSync(file),Buffer.from(bad));
  }
  fs.linkSync(file,path.join(root,"copy"));
  assert.throws(()=>setup(root),/regular/);
});
test("no silent edits in unselected projects and no automatic indexing",t=>{
  const {root,file,env,event}=fixture(t);
  assert.deepEqual(event("SessionStart"),{});
  assert.deepEqual(event("UserPromptSubmit"),{});
  assert(!fs.existsSync(file));
  env.IMPACT_ATLAS_SETUP_ROOT=path.dirname(root);
  event("SessionStart");assert(!fs.existsSync(file));
  env.IMPACT_ATLAS_SETUP_ROOT=root;
  for(const name of ["SessionStart","UserPromptSubmit","SubagentStart"]) {
    const out=event(name).hookSpecificOutput;
    assert.equal(out.hookEventName,name);
    assert.match(out.additionalContext,/atlas_status.*atlas_impact/);
  }
  assert(enabled(root));
  assert(!fs.existsSync(env.IMPACT_ATLAS_USAGE_HOME));
});
test("successful verified flow is scoped to an exact generation and file",t=>{
  const {root,event,post,status,impact,patch,info}=fixture(t);
  setup(root);post("status",status);post("impact",impact);
  assert.deepEqual(event("PreToolUse",patch),{});
  const wrong={...patch,tool_input:{command:"*** Add File: src/other.ts"}};
  assert(event("PreToolUse",wrong).hookSpecificOutput);
  assert(event("PreToolUse",{...patch,turn_id:"t2"}).hookSpecificOutput);
  assert(event("PreToolUse",{...patch,agent_id:"child"}).hookSpecificOutput);
  assert(event("PreToolUse",{...patch,session_id:"s2"}).hookSpecificOutput);
  event("PostToolUse",patch);
  assert(event("PreToolUse",patch).hookSpecificOutput);
  post("status",status);post("impact",impact);
  assert.deepEqual(event("Stop",{last_assistant_message:"Tests passed"}),{});
  assert.equal(info().matchedBeforeFirstPatch,1);
  assert.equal(info().postEditChecks,1);
});
test("wrong roots, stale results and failed lookups never count as completed impact",t=>{
  const {root,post,event,status,impact,patch,info}=fixture(t);
  setup(root);
  for (const bad of [{...status,indexed:false},{...status,generationCompatibility:"incompatible"},
    {...status,scope:{...status.scope,overlayFreshness:"stale"}}]) {
    post("status",bad);
    post("impact",impact);
    assert(event("PreToolUse",patch).hookSpecificOutput);
  }
  post("status",status);
  for(const bad of [{...impact,snapshotId:"other"},{...impact,workspace:{...impact.workspace,revision:"other"}},
    {...impact,workflow:"diagnose"},{...impact,report:{reports:[]}}]) post("impact",bad);
  post("impact",impact,{tool_input:{root:path.dirname(root)}});
  post("status",status,{tool_response:{isError:true}});
  post("impact",impact);
  event("PostToolUse",patch);
  assert.equal(info().matchedSummaries,0);
  assert.equal(info().patchTurnsWithGaps,1);
});
test("bounded enforcement and source-only fallback cannot trap a task",t=>{
  const {root,env,event,patch,post,status,info}=fixture(t);
  setup(root);
  env.IMPACT_ATLAS_ENFORCE="1";
  assert.equal(event("PreToolUse",patch).hookSpecificOutput.permissionDecision,"deny");
  assert.equal(event("PreToolUse",patch).hookSpecificOutput.permissionDecision,undefined);
  post("status",{...status,indexed:false});
  event("PostToolUse",patch);
  assert(event("Stop").systemMessage);
  assert.deepEqual(event("Stop"),{});
  assert.equal(info().stopWarnings,1);
  assert.deepEqual(event("PreToolUse",{...patch,tool_input:{command:"*** Update File: README.md"}}),{});
});
test("usage state contains no prompt, paths, source, argument values or output",t=>{
  const {root,env,event,patch,post,status,impact}=fixture(t);
  setup(root);
  event("UserPromptSubmit",{prompt:"private marker"});
  post("status",status);post("impact",impact);
  event("PostToolUse",{...patch,tool_response:"private marker"});
  event("Stop",{last_assistant_message:"private marker"});
  const bytes=fs.readFileSync(path.join(env.IMPACT_ATLAS_USAGE_HOME,"usage.sqlite"));
  for (const text of ["private marker",root,"src/a.ts","Update File"]) assert(!bytes.includes(text));
});
test("manifest has the complete hook sequence and no eager refresh",()=>{
  const {hooks}=JSON.parse(fs.readFileSync(path.join(here,"hooks/hooks.json"),"utf8"));
  for(const name of ["SessionStart","UserPromptSubmit","PreToolUse","PostToolUse","SubagentStart","SubagentStop","Stop"]) {
    const hook=hooks[name][0].hooks[0];
    assert.match(hook.command,/PLUGIN_ROOT.*guide\.mjs/);
    assert.match(hook.commandWindows,/PLUGIN_ROOT.*guide\.mjs/);
  }
  assert(!JSON.stringify(hooks).includes("refresh.cjs"));
});

test("only events that can return additional context configure its limit",()=>{
  const {hooks}=JSON.parse(fs.readFileSync(path.join(here,"hooks/hooks.json"),"utf8"));
  const supported=new Set(["SessionStart","UserPromptSubmit","SubagentStart","PreToolUse","PostToolUse"]);
  const invalid=[];
  for(const [event,groups] of Object.entries(hooks)) {
    for(const group of groups) for(const handler of group.hooks) {
      if (!supported.has(event) && ("additionalContextLimit" in handler || "additional_context_limit" in handler))
        invalid.push(event);
    }
  }
  assert.deepEqual(invalid,[]);
});

test("auxiliary workflows cannot grant proof or discard matching evidence",t=>{
  const {root,event,post,status,impact,patch,info}=fixture(t);
  setup(root);post("status",status);
  assert.deepEqual(post("impact",{...impact,workflow:"context"}),{});
  assert(event("PreToolUse",patch).hookSpecificOutput);
  assert.equal(info().matchedSummaries,0);
  post("impact",{...impact,report:{reports:[{...impact.report.reports[0],selection:"ambiguous"}]}});
  assert.equal(info().matchedSummaries,0);
  post("impact",impact);
  assert.deepEqual(post("impact",{...impact,workflow:"context"}),{});
  assert.deepEqual(event("PreToolUse",patch),{});
  post("impact",{...impact,workflow:"context",snapshotId:"changed"});
  assert(event("PreToolUse",patch).hookSpecificOutput);
});
test("command hook works for one read-only root and ignores unrelated instructions",t=>{
  const {root,file,event}=fixture(t);
  fs.writeFileSync(file,"x".repeat(40000));
  assert.deepEqual(event("SessionStart"),{});
  const run=dir=>JSON.parse(execFileSync(process.execPath,[path.join(here,"hooks/guide.mjs"),"--guide-root",dir],{
    input:JSON.stringify({hook_event_name:"SessionStart",cwd:root}),encoding:"utf8"
  }));
  assert.deepEqual(run(path.dirname(root)),{});
  assert.match(run(root).hookSpecificOutput.additionalContext,/atlas_status/);
  assert.equal(fs.statSync(file).size,40000);
});
