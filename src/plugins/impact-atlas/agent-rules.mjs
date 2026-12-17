// Standalone distribution. Never infer MCP authorization from a repository file.
import fs from "node:fs";
import path from "node:path";
import {createHash, randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";

const limit = 32768;
const marker = "<!-- impact-atlas:";
const end = marker + "end -->";
const body = [
  "## Impact Atlas",
  "",
  "For code changes, debugging, dependency questions and reviews, including delegated tasks, use the impact-atlas skill before editing. On first use in this session, read its registered SKILL.md once. Reuse those instructions. Skip unrelated tasks.",
  "Resolve the current Git worktree root. Start with atlas_status using that root and compact=true.",
  "For a fresh, compatible snapshot call atlas_impact on the exact file#symbol with workflow {\"kind\":\"summary\",\"miniMap\":\"auto\"}. Include plannedFiles when known. Verify callers, source and relevant tests. Reuse verified ranges only for the matching snapshot.",
  "If unavailable, stale, unauthorized, unindexed or incomplete, verify affected code and tests directly and report the gap. Never use another checkout's map. Only one authorized agent may request an incremental refresh.",
  "After edits recheck affected paths, run applicable tests and report the evidence and remaining gaps. Never claim a check that was skipped."
].join("\n");
const hash = text => createHash("sha256").update(text).digest("hex");
function block(eol, created) {
  const tag = marker + "begin v1 " + (created ? "new" : "existing") + " " + hash(body) + " -->";
  return [tag, body, end, "", ""].join("\n").replaceAll("\n", eol);
}

function read(file) {
  const s = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!s) return;
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || s.size > limit)
    throw Error("Expected a single regular instructions file of at most 32 KiB.");
  const bytes = fs.readFileSync(file);
  const text = bytes.toString("utf8");
  if (text.includes("\0") || !bytes.equals(Buffer.from(text))) throw Error("Expected UTF-8 instructions.");
  return {text, mode:s.mode & 0o777, ino:s.ino, dev:s.dev};
}

export function projectRoot(cwd) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return;
  let dir = fs.realpathSync.native(cwd);
  while (true) {
    const git = fs.lstatSync(path.join(dir, ".git"), {throwIfNoEntry:false});
    if (git) {
      if (git.isSymbolicLink() || (!git.isDirectory() && !git.isFile())) return;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

function inspect(text) {
  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  const rest = text.slice(bom.length);
  const eol = rest.includes("\r\n") ? "\r\n" : "\n";
  if (!rest.includes(marker)) return {bom, rest, eol, installed:false};
  const match = /^<!-- impact-atlas:begin v1 (new|existing) ([a-f0-9]{64}) -->\r?\n/.exec(rest);
  const pos = rest.indexOf(end);
  if (!match || pos < match[0].length || rest.split(marker).length !== 3)
    throw Error("Unexpected or duplicate Impact Atlas markers. Review AGENTS.md.");
  const previous = rest.slice(match[0].length,pos).replaceAll("\r\n","\n");
  const suffix = rest.slice(pos + end.length);
  const spacing = /^(?:\r?\n){2}/.exec(suffix);
  if (!spacing || !previous.endsWith("\n") || hash(previous.slice(0,-1)) !== match[2])
    throw Error("The managed block has local changes. Review AGENTS.md.");
  return {bom, rest:suffix.slice(spacing[0].length), eol, installed:true, created:match[1]==="new",
    current:match[2]===hash(body)};
}

export function enabled(root) {
  const file = read(path.join(root,"AGENTS.md"));
  return !!file && !!inspect(file.text).current;
}

function checkRoot(root) {
  if (!path.isAbsolute(root) || projectRoot(root)!==path.resolve(root))
    throw Error("Select the exact canonical Git worktree root.");
  const env = {...process.env};
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  const actual = execFileSync("git",["-c","core.fsmonitor=false","rev-parse","--show-toplevel"],
    {cwd:root, env, windowsHide:true, encoding:"utf8", timeout:5000, stdio:["ignore","pipe","pipe"]}).replace(/\r?\n$/,"");
  if (fs.realpathSync.native(actual)!==path.resolve(root)) throw Error("Wrong Git worktree.");
}

export function setup(root, action="install") {
  if (!["check","install","remove"].includes(action)) throw Error("Unknown setup action.");
  checkRoot(root);
  const file = path.join(root,"AGENTS.md");
  for (const name of fs.readdirSync(root)) {
    if (name.toLowerCase()==="agents.md" && name!=="AGENTS.md") throw Error("Check AGENTS.md filename casing first.");
  }
  if (action!=="remove" && read(path.join(root,"AGENTS.override.md"))?.text.trim())
    throw Error("AGENTS.override.md takes priority. Resolve that override first.");
  const before = read(file);
  const info = inspect(before?.text ?? "");
  if (action==="check") return info.current ? "current" : info.installed ? "update_available" : "absent";
  if (action==="remove" && !info.installed) return "absent";
  if (action==="install" && info.current) return "current";
  const created = info.installed ? info.created : !before;
  const next = info.bom + (action==="install" ? block(info.eol,created) : "") + info.rest;
  if (Buffer.byteLength(next)>limit) throw Error("Combined AGENTS.md exceeds 32 KiB. Shorten it before setup.");
  function unchanged() {
    const now = read(file);
    if (before?.ino!==now?.ino || before?.dev!==now?.dev || before?.text!==now?.text || before?.mode!==now?.mode)
      throw Error("Concurrent change to AGENTS.md. Retry after reviewing it.");
  }
  if (!next && action==="remove" && created) {
    unchanged();
    fs.unlinkSync(file);
  } else {
    const temp = path.join(root,".atlas-agents-"+randomUUID()+".tmp");
    const fd = fs.openSync(temp,"wx",before?.mode ?? 0o644);
    try {
      try {
        fs.writeFileSync(fd,next);
        if (before && process.platform!=="win32") fs.fchmodSync(fd,before.mode);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      unchanged();
      if (before) fs.renameSync(temp,file);
      else fs.linkSync(temp,file);
    } finally { fs.rmSync(temp,{force:true}); }
  }
  return action==="remove" ? "removed" : info.installed ? "updated" : "installed";
}
