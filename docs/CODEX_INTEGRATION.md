# Codex integration

Impact Atlas runs locally with Node.js 24.15 or newer and Git. The packaged
server exposes the five tools `atlas_status`, `atlas_impact`, `atlas_explain`,
`atlas_path`, and `atlas_refresh`. The [README](../README.md) provides the
installation and test commands.

Every tool requires an exact canonical Git root. The MCP client can supply
workspace roots, or the trusted server process can read
`IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON` at startup. Set that value to a JSON
array of the exact root paths you want to authorize. Keep authorization
limited to the project folders you intend to index.

Atlas writes its local state outside the project. Set the absolute
`IMPACT_ATLAS_STATE_HOME` to choose another state directory. Read tools
reuse the selected generation. An incremental refresh creates or updates
the index for the authorized root and selected profile.

## Install for a project

Install the plugin in Codex, then select the Git project once. The project
installer writes a managed block at the start of AGENTS.md. Run this from
the installed plugin directory, replacing the example with the absolute
top-level directory reported by Git.

~~~sh
node install.mjs --project "/absolute/path/to/repo"
node install.mjs --project "/absolute/path/to/repo" --check
~~~

On Windows, use an absolute path such as "D:\Projects\Shop". From the
Marketplace repository use "node plugins/impact-atlas/install.mjs" instead
of "node install.mjs". You can also ask Codex once to enable the installed
Impact Atlas plugin for this exact project and add its AGENTS.md block.
Review the change and start a new local task. The instruction is available
to everyone who checks out the file once your team chooses to commit it.

For automatic setup at first launch, set IMPACT_ATLAS_SETUP_ROOT in the
trusted environment of the Codex process to the exact canonical root of
one selected project. Review the bundled hooks and start a session there.
SessionStart runs the same idempotent installer only in that worktree.
Clear the variable after setup, including before removal. Setting it in
an MCP server's private environment alone does not configure command hooks.
Installing the plugin globally never grants write access to arbitrary projects.

The installer preserves existing text, UTF-8 BOM, line endings and local
edits outside its block. It rejects ambiguous markers, link targets,
a nonempty AGENTS.override.md, a subdirectory or an oversized result.
If you have custom instruction limits, nested overrides or templates,
check that the block is visible in the actual working directory. Reinstall
to upgrade an untouched block. To remove only its instructions, use

~~~sh
node install.mjs --project "/absolute/path/to/repo" --remove
~~~

Removal leaves other content and local indexes in place. Setup changes the
Git working tree. Review the diff before starting a new index. Only grant
the exact workspace roots you intend to use. The installer cannot authorize
MCP, trust hooks, start an index or change your Git history.

## Automatic agent workflow

Start a fresh local Codex session after setup. In Settings > Hooks or
/hooks in the CLI, review the plugin hooks before enabling them.
Codex can require review again when a bundled script changes. The AGENTS.md
instructions and the installed skill still work independently of hooks.

1. SessionStart checks project selection and supplies startup guidance.
   UserPromptSubmit and SubagentStart give scoped instructions to the
   current task and delegated work. Unrelated requests can skip the map.
2. The agent calls atlas_status for the exact root. A fresh, compatible
   generation permits a targeted atlas_impact summary with miniMap auto.
   Review the source and tests when the graph is incomplete. A missing
   index calls for a source check and a separate authorized refresh.
3. PreToolUse checks the files in an apply_patch operation. PostToolUse
   records successful status and summary evidence. A successful response
   must match the root, worktree, revision, overlay, profiles, snapshot
   and target. A planned path alone gives no credit. Edits invalidate
   the current proof. Stop and SubagentStop flag missing follow-up.
4. Only one agent should refresh a worktree. Cold MCP refreshes for a
   shared state directory use an independent SQLite reservation before
   analysis. A second writer gets PROJECT_LOCKED. The reservation closes
   on exit, including a process crash. Existing publication checks still
   protect the graph. The hooks never call refresh or launch a full build.

By default, guidance is advisory. In a trusted local environment,
IMPACT_ATLAS_ENFORCE=1 requests a single retry before an unchecked
apply_patch and a bounded completion reminder. A missing or incompatible
map leaves source review available. This workflow does not cover every
possible shell write. Hooks cannot force the model to reason correctly.

### Local observations

~~~sh
node install.mjs --project "/absolute/path/to/repo" --usage
~~~

The report covers the last 30 days of observed hook events in this project.
It counts turns, not commands. It distinguishes a status request, a
summary for a verified target, a check before the first observed patch,
and a check after editing. A warning counts missing evidence. The report
cannot establish that a skill was read, tests really passed or an agent
noticed every bug. A zero can also mean hooks are disabled or untrusted.

The journal uses the user's .impact-atlas/usage-v1 directory. Override
IMPACT_ATLAS_USAGE_HOME with a private absolute directory outside the
project in both the hook and CLI environments. The local database stores
hashed identities and target paths, times and counters. It retains no
source text, tool arguments, test output, prompts or chat transcripts.
Entries older than 30 days are pruned on the next recorded event.
No data is uploaded. Removing the project block stops new observations
unless the user also set IMPACT_ATLAS_GUIDE_ROOT to that exact root.
That variable enables guidance for a read-only checkout without changing it.
A directly configured command hook can also pass --guide-root followed
by one absolute worktree root to hooks/guide.mjs for the same purpose.

See [Codex project instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
and [Codex hooks](https://learn.chatgpt.com/docs/hooks) for discovery,
trust and supported events.

## Check the active graph

Run `atlas_status` first and check the worktree, revision, overlay,
generation compatibility, and selected profile. Use
`atlas_impact` with `summary` or `files` for the first affected files and
tests. Use `atlas_path` or `atlas_explain` to inspect specific relations.
An incomplete result identifies the remaining boundaries of the analysis.
See the [diagnostic guide](input-coverage-and-test-traces.md) for site
inspection and optional test observations.

## Upgrade an installation

- For Marketplace installations, refresh the marketplace and install the new
  Impact Atlas version. Reconnect MCP or start a fresh chat after updating.
- For a manual installation, download the versioned ZIP and its SHA-256 file
  from the GitHub Release. Verify the archive hash and extract the entire plugin
  to a new directory. Update the manual MCP configuration to use its launcher.
- Keep the same `IMPACT_ATLAS_STATE_HOME` and exact project root. Run
  `atlas_status` in the project worktree. A packaged server reports
  `runtime.state` as `current` when its loaded and installed release digests
  agree. Check the index generation and coverage. Refresh the authorized root
  if the index is missing, stale, or incompatible.

## Example change investigation

For an English description such as `process incoming billing webhook events`,
use `atlas_impact` to select the matching symbol. After a fresh, compatible
status, a signature change to a single TypeScript function might use this
request. Replace the root, locator, and planned files with your own.

```json
{
  "root": "/work/billing",
  "paths": ["src/service.ts#processEvent"],
  "workflow": {
    "kind": "summary",
    "miniMap": "auto",
    "intent": "signature",
    "plannedFiles": ["src/service.ts", "src/handler.ts"],
    "includeTargetContext": true
  }
}
```

In the first report, inspect `targetContext`, `miniMap`, and any
`reviewLeads`. Omit `includeTargetContext` for metadata only. If
`miniMap.nextCursor` is present, repeat the request with that cursor in
`workflow.mapCursor` and omit the context flag. Follow the separate file
inventory with `impact.page.nextCursor` in `workflow.cursor`.

Save the original generation. After editing and refreshing the same
worktree, pass it as `baselineGeneration` in the summary with unchanged
traversal bounds. Inspect `verifyAgain` and the Git diff, including deletions.
The [mini map guide](change-mini-map.md) covers review receipts, cache
invalidation, pagination, and limits on source discovery.

The build emits the installable plugin in `dist/plugins/impact-atlas`.
Use the bundled server launcher and keep the accompanying package files
together. Bundled command hooks use the same local Node.js installation.

## Verify an installed skill

After building from source, use the following command to compare a
standalone SKILL.md and its references with the source files and validate
the example requests against the MCP schemas. Replace the last argument
with the directory that contains the installed SKILL.md.

~~~sh
node scripts/verify-map-skill.mjs --standalone "/absolute/path/to/skills/impact-atlas"
~~~

The built plugin is always checked. For a second full plugin, pass its
skill directory without the flag to check the installer and hooks too.

## Prepare a GitHub Release

Use the locked Node.js dependencies and Python 3.12 or newer. After updating
the version and changelog, run:

```sh
npm run build
python scripts/prepare-public-release.py --sync --zip-dir dist/public-release
npm run verify:mcp -- plugins/impact-atlas
```

Include the generated Marketplace directory in the release commit. Wait for
both CI jobs and verify the ZIP checksum and extracted launcher. Tag the
verified commit and upload the versioned ZIP and its checksum to GitHub.
