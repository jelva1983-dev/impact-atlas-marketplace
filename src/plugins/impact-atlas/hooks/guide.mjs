// Command hooks use bounded JSON input. Nothing from the prompt, source or
// conversation is written to the journal. This is a workflow aid, not ACLs.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {projectRoot, enabled, setup} from "../agent-rules.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const normalize = s => process.platform==="win32" ? s.toLowerCase() : s;
const same = (a,b) => typeof a==="string" && path.isAbsolute(a) && normalize(path.resolve(a))===normalize(b);
const context = (hookEventName,additionalContext) => ({hookSpecificOutput:{hookEventName,additionalContext}});
const guide = "For project code, review or debugging, use the impact-atlas skill. Read its SKILL.md once per session. Resolve the exact Git root. Call compact atlas_status before the first edit, then atlas_impact for the actual file#symbol with workflow kind summary and miniMap auto on a fresh compatible snapshot. Check callers and tests. If blocked, inspect source and report the gap. Do not start a parallel index. Skip unrelated tasks.";
const access = "The map is unavailable or out of date. Inspect source, callers and tests and disclose the gap. Only an authorized owner may refresh. Do not loop.";
const day = 86400000;
function journal(root, home) {
  const dir=home ?? path.join(os.homedir(),".impact-atlas","usage-v1");
  if (!path.isAbsolute(dir) || same(dir,root) || normalize(path.resolve(dir)).startsWith(normalize(root+path.sep)))
    throw Error("Usage state must be outside the project.");
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const st=fs.lstatSync(dir);
  if (!st.isDirectory() || !same(fs.realpathSync.native(dir),path.resolve(dir)) ||
      (process.getuid && (st.uid!==process.getuid() || (st.mode&0o077)!==0))) throw Error("Unsafe state directory.");
  const name=path.join(dir,"usage.sqlite");
  for (const ext of ["","-journal","-shm","-wal"]) {
    const s=fs.lstatSync(name+ext,{throwIfNoEntry:false});
    if (s && (!s.isFile() || s.isSymbolicLink() || s.nlink!==1)) throw Error("Unsafe usage file.");
  }
  const {DatabaseSync}=createRequire(import.meta.url)("node:sqlite");
  const db=new DatabaseSync(name);
  try {
    db.exec("PRAGMA busy_timeout=600; PRAGMA trusted_schema=OFF; CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, project TEXT, updated INTEGER, flags TEXT)");
    return db;
  } catch (e) { db.close();throw e; }
}

export function usage(root,home) {
  const db=journal(root,home);
  try {
    const rows=db.prepare("SELECT flags FROM turns WHERE project=? AND updated>=?").all(digest(normalize(root)),Date.now()-30*day)
      .map(row=>JSON.parse(row.flags)).filter(x=>x.edit || x.status || x.attempt || x.failed);
    const edits=rows.filter(x=>x.edit);
    return {days:30,observedTurns:rows.length,statusTurns:rows.filter(x=>x.status).length,
      impactAttempts:rows.filter(x=>x.attempt).length,matchedSummaries:rows.filter(x=>x.matched).length,
      patchTurns:edits.length,matchedBeforeFirstPatch:edits.filter(x=>x.before).length,
      patchTurnsWithGaps:edits.filter(x=>x.gap).length,postEditChecks:edits.filter(x=>x.after).length,
      blockedOrMissing:rows.filter(x=>x.failed).length,stopWarnings:rows.filter(x=>x.warned).length};
  } finally {db.close();}
}

function relative(root, value, cwd=root) {
  if (typeof value!=="string" || !value || value.includes("\0")) return;
  const rel=path.relative(root,path.resolve(cwd,value));
  if (!rel || rel===".." || rel.startsWith(".."+path.sep) || path.isAbsolute(rel)) return;
  return digest(normalize(rel));
}
function changedFiles(input,root) {
  const patch=input.tool_input?.command;
  if (typeof patch!=="string") return [];
  const files=new Set();
  for (const match of patch.matchAll(/^\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+?)\r?$/gm)) {
    if (/\.(?:md|mdx|txt|rst)$/i.test(match[1])) continue;
    const id=relative(root,match[1],input.cwd);
    if (id) files.add(id);
  }
  return [...files];
}
function readResult(value) {
  if (value?.isError) return;
  let r=value?.structuredContent ?? value;
  if (r?.ok!==true) {
    try { r=JSON.parse(value?.content?.find(c=>c.type==="text")?.text); } catch {return;}
  }
  return r?.ok===true && r.runtime?.state!=="restart_required" ? r.data : undefined;
}
function identity(data,root,status) {
  const w=data?.workspace;
  const overlay=status ? data?.scope?.overlayId : w?.overlay;
  const profiles=status ? data?.scope?.profiles : w?.profiles;
  if (!same(w?.root,root) || !w.worktreeId || !data.snapshotId || !w.revision || !overlay ||
      !Array.isArray(profiles) || !profiles.length) return;
  return digest([normalize(root),w.worktreeId,w.revision,overlay,profiles,data.snapshotId]);
}
function observe(s,input,root,tool) {
  const data=readResult(input.tool_response);
  const arg=input.tool_input;
  if (!same(arg?.root,root)) {
    delete s.pin;s.files=[];s.failed=true;
    return context("PostToolUse","Wrong worktree. Verify the exact Git root and run status there before relying on any map.");
  }
  if (tool==="refresh") {
    delete s.pin;s.files=[];s.refresh=true;
    return context("PostToolUse","Recheck compact atlas_status for the current root before using the refreshed map.");
  }
  if (tool==="status") {
    s.status=true;
    const pin=data?.indexed===true && data.generationCompatibility==="compatible" && data.scope?.overlayFreshness==="fresh"
      ? identity(data,root,true) : undefined;
    if (!pin || pin!==s.pin) s.files=[];
    s.pin=pin;
    if (!pin) {s.failed=true;return context("PostToolUse",access);}
    return {};
  }
  s.attempt=true;
  // Context pages and diagnostics can supplement a summary, never replace it.
  if (data?.workflow && data.workflow!=="summary") {
    if (s.pin && data.snapshotId && identity(data,root,false)!==s.pin) {
      delete s.pin;s.files=[];s.failed=true;
      return context("PostToolUse",access);
    }
    return {};
  }
  const reports=data?.report?.reports;
  if (!s.pin || identity(data,root,false)!==s.pin || data.workflow!=="summary" || !Array.isArray(reports) ||
      !reports.length || reports.some(r=>r?.selection!=="resolved" || !r?.target?.path || !["B","C"].includes(r.miniMap?.mode))) {
    if (data?.snapshotId && identity(data,root,false)!==s.pin) {delete s.pin;s.files=[];}
    s.failed=true;
    return context("PostToolUse","This result does not verify a current target mini map. Use the same worktree and snapshot for a focused summary, or inspect source and disclose the gap.");
  }
  const files=reports.map(r=>relative(root,r.target.path));
  if (!files.every(Boolean)) {s.failed=true;return {};}
  // Planned paths are part of the caller's plan, not independently analyzed targets.
  s.files=[...new Set([...(s.files??[]),...files])].slice(-64);
  s.matched=true;
  if (s.edit && !s.overflow && s.edited?.every(id=>s.files.includes(id))) s.after=true;
  return {};
}
function transition(s,input,root,strict) {
  const event=input.hook_event_name;
  if (event==="PostToolUse") {
    const m=/^mcp__impact[-_]atlas__atlas_(status|impact|refresh)$/.exec(input.tool_name);
    if (m) return observe(s,input,root,m[1]);
  }
  if ((event==="PreToolUse" || event==="PostToolUse") && input.tool_name==="apply_patch") {
    const files=changedFiles(input,root);
    if (!files.length) return {};
    const covered=!!s.pin && files.every(id=>s.files?.includes(id));
    if (event==="PreToolUse") {
      if (covered) return {};
      if (strict && !s.retry && !s.failed) {
        s.retry=true;
        return {hookSpecificOutput:{hookEventName:event,permissionDecision:"deny",permissionDecisionReason:guide}};
      }
      return context(event,s.failed?access:guide);
    }
    if (!s.edit) s.before=covered;
    if (!covered) s.gap=true;
    s.edit=true;
    const edited=[...new Set([...(s.edited??[]),...files])];
    if (edited.length>64) s.overflow=true;
    s.edited=edited.slice(-64);
    delete s.pin;s.files=[];s.after=false;
    return context(event,"Check the resulting diff, affected callers and tests. Refresh only with authority. Recheck status and impact or explicitly report the source-only fallback.");
  }
  if (event==="Stop" || event==="SubagentStop") {
    if (!s.edit || s.warned) return {};
    const reported=/\b(?:tests?|tested|vitest|pytest|checks?)\b|тест|проверк/iu.test(input.last_assistant_message??"");
    if (s.after && !s.gap && reported) return {};
    s.warned=true;
    const reason="Impact Atlas could not verify all edit checks. Confirm the diff and relevant tests. Report any source-only verification and missing map coverage.";
    if (strict && !input.stop_hook_active && !s.failed && !reported) return {decision:"block",reason};
    return {systemMessage:reason};
  }
  return {};
}

export function handle(input,env=process.env) {
  const event=input.hook_event_name;
  const root=projectRoot(input.cwd);
  if (!root) return {};
  // Repository text cannot enable indexing, authorize a root, change policy or run setup.
  const selected=same(env.IMPACT_ATLAS_SETUP_ROOT,root);
  if (selected && event==="SessionStart") setup(root);
  let active=same(env.IMPACT_ATLAS_GUIDE_ROOT,root);
  if (!active) {
    try { active=enabled(root); }
    catch (error) {
      if (selected) throw error;
      return {};
    }
  }
  if (!active) {
    if (event==="SessionStart" && env.PLUGIN_ROOT)
      return context(event,"Impact Atlas project instructions are not installed. When asked to enable this project, run the installed plugin's install.mjs --project with its exact absolute Git root. Do not change project instructions without consent.");
    return {};
  }
  if (event==="SessionStart" || event==="UserPromptSubmit" || event==="SubagentStart") return context(event,guide);
  if (!input.turn_id || !input.session_id) return {};
  const project=digest(normalize(root));
  const key=digest([project,input.session_id,input.turn_id,input.agent_id??""]);
  const db=journal(root,env.IMPACT_ATLAS_USAGE_HOME);
  try {
    db.exec("BEGIN IMMEDIATE");
    const now=Date.now();
    const row=db.prepare("SELECT flags FROM turns WHERE id=? AND updated>=?").get(key,now-day);
    const state=row?JSON.parse(row.flags):{};
    const output=transition(state,input,root,env.IMPACT_ATLAS_ENFORCE==="1");
    if (Object.keys(state).length) {
      db.prepare("DELETE FROM turns WHERE updated<?").run(now-30*day);
      db.prepare("INSERT OR REPLACE INTO turns VALUES (?,?,?,?)").run(key,project,now,JSON.stringify(state));
    }
    db.exec("COMMIT");
    return output;
  } finally {db.close();}
}

async function run() {
  let n=0;
  const parts=[];
  for await (const chunk of process.stdin) {
    n+=chunk.length;
    if (n>4*1024*1024) return {systemMessage:"Impact Atlas skipped an oversized hook input. Verify the change manually."};
    parts.push(chunk);
  }
  const env={...process.env};
  if (process.argv[2]==="--guide-root") env.IMPACT_ATLAS_GUIDE_ROOT=process.argv[3];
  return handle(JSON.parse(Buffer.concat(parts).toString("utf8")),env);
}
if (process.argv[1] && same(process.argv[1],fileURLToPath(import.meta.url))) {
  try {console.log(JSON.stringify(await run()));}
  catch {console.log(JSON.stringify({systemMessage:"Impact Atlas could not check this event. Verify project setup, status, source and tests manually."}));}
}
