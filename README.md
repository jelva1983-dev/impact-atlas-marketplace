# Impact Atlas

Impact Atlas gives coding agents a local map of your project's code, HTTP
routes, database objects, and tests. Ask which callers depend on a function,
where to look before changing it, and which tests deserve another run.
Each answer includes evidence and flags gaps that need a source check.

## What changes in 0.8.0

Install Impact Atlas for a project once. Codex receives persistent
instructions before edits. The agent checks the current worktree, requests
a map for the target and reports gaps. Delegated agents get the same
guidance. See [project setup](docs/CODEX_INTEGRATION.md#install-for-a-project)
for first-launch setup, local counters, limitations and removal.

## Changes in 0.7.0

Start with the exact caller. The mini map shows its unresolved sites first
and moves reported failures to the first available test slots. For Supabase
queries, inspect the owner and possible catalog objects in the same graph.
A single possible target still needs verification.

The TypeScript resolver follows additional bounded receiver patterns.
Compact context skips text already covered by a verified range on the page.
Migration review lists source and candidate lines for manual inspection.
Build a fresh generation in separate state when comparing with 0.6.0.

## Changes in 0.6.0

Use the snapshot id from status to list function symbols, then select a caller
or file to inspect unresolved dependencies.

~~~sh
atlas functions <snapshotId> --file src/service.ts
atlas sites <snapshotId> --file src/service.ts
atlas sites <snapshotId> 16 --reason TS_CALL_TARGET_ABSENT
~~~

MCP clients can ask for one functionPage or relationPage in atlas_status.
Each result describes a single fresh generation. The [coverage guide](docs/input-coverage-and-test-traces.md)
explains paging, possible targets and missing evidence.

## Changes in 0.5.0

A mini map now lists gaps on the target and returned paths. The status report
separates input handling from surviving catalog evidence and explains the
counts of unresolved relation attempts. Read the [coverage guide](docs/input-coverage-and-test-traces.md)
before trusting a narrow impact report. The parser can now distinguish
anonymous SQL checks, match compatible built-in routine signatures and
recover more Kotlin class members in large tests.

Maintainers can run `npm run self:check` after building to [analyze Atlas
with Atlas](docs/self-development.md). CI compares the candidate with the
stable v0.7.0 engine on the same checkout.

## Plan an edit with the mini map

Suppose you add a parameter to a billing function. A search for the function
name can miss a wrapper, an aliased import, or a test that loads a module
indirectly. The [change mini map](docs/change-mini-map.md) brings these
candidates together with first-read locations and the current analysis limits.

| Stage | What the agent can do |
| --- | --- |
| Before an edit | Locate the exact symbol, state the planned files and signature change, and inspect callers and relevant tests. |
| During an edit | Request just the source ranges needed for the question. Reuse acknowledged text after Atlas checks it again. |
| After an edit | Compare with the saved generation, inspect changes outside the plan, and run tests for affected behavior. |

Automatic mode returns a focused view (B) for small, well-supported edits
and expands the evidence (C) for shared code, signature changes, multiple
files, or uncertainty. A test listed on a map is a candidate. The agent
still needs to run it and check what it asserts.

## Install in Codex

With Node.js 24.15 or newer and Git installed, add this marketplace:

~~~sh
codex plugin marketplace add jelva1983-dev/impact-atlas-marketplace
~~~

Open **Plugins** in the Codex desktop app, select **Impact Atlas** as the
marketplace source, and install **Impact Atlas**. Run it in a local chat
opened in the Git worktree you want to analyze. Start with `atlas_status`.
See the [Codex integration guide](docs/CODEX_INTEGRATION.md) for
upgrade and verification steps.
If the MCP client has not authorized the exact worktree root, follow the
explicit local MCP setup below for that root.

### Add instructions to your project

After installing the plugin, run the project installer from its directory.
Use the exact absolute Git root. The command creates or updates the
Impact Atlas block in AGENTS.md and preserves your other instructions.

~~~sh
node install.mjs --project "/absolute/path/to/repo"
~~~

Alternatively, set IMPACT_ATLAS_SETUP_ROOT to a single selected root for
automatic setup on a trusted session start. Review the hooks in Codex
and start a new task. Check the diff before committing team guidance.
The first index still needs a separately authorized refresh.

## Install from a GitHub Release

Use [Node.js 24](https://nodejs.org/) at version 24.15 or newer and Git
available on the machine. The release checks use Node 24.18.0 on Windows
and Linux. Download the plugin ZIP from Releases in the project repository and extract the
complete `impact-atlas` directory.

For a direct Codex setup, copy `skills/impact-atlas` from the extracted
directory to `$HOME/.agents/skills/impact-atlas`. Add this to
`~/.codex/config.toml`, using your own absolute paths. On Windows,
`$HOME` is your user profile directory.

```toml
[mcp_servers.impact-atlas]
command = "node"
args = ["C:/Tools/impact-atlas/server/stdio-server.cjs"]
tool_timeout_sec = 120

[mcp_servers.impact-atlas.env]
IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON = '["D:/Projects/MyProject"]'
```

If Codex cannot find `node`, set `command` to the absolute path of the
Node executable. If the MCP client supplies workspace roots, it can provide
authorization instead of the startup allowlist. You can set an absolute
`IMPACT_ATLAS_STATE_HOME` in the same environment section to store indexes
on a chosen drive. Each machine builds its own indexes locally. The ZIP
contains the skill and the MCP runtime with its required assets. The standard
setup requires Git and Node after extraction. The optional Needle backend
and the optional project hooks can be configured separately.

## Check the first project

1. Restart Codex and open the intended Git worktree. Run `atlas_status` with
   its exact canonical root.
2. If the generation is missing or stale, run `atlas_refresh` with
   `mode: "incremental"` for that same worktree. Check status again.
3. For an exact TypeScript or JavaScript symbol such as `src/service.ts#run`,
   call `atlas_impact` with `workflow: {"kind":"summary","miniMap":"auto"}`.
   Include known `plannedFiles` and add `intent:"signature"` when applicable.
   Add `includeTargetContext:true` when the agent needs source text.
   For a full file inventory use `{"kind":"files","compact":true}`.
   A description can return candidate symbols. Verify the intended candidate
   and repeat the query with its exact locator. Read the
   prioritized source ranges and tests, then trace a specific relationship with
   `atlas_path` or inspect an edge with `atlas_explain`.
4. Check the coverage verdict and follow `nextChecks` when the report is
   incomplete. A dynamic target or a truncated search can leave affected
   files outside the current result. The
   [selected-change diagnostics](docs/input-coverage-and-test-traces.md)
   show how to inspect those gaps by file and line.
5. Save the summary's `generation` before editing. Refresh after editing
   and repeat the same query with
   `workflow: {"kind":"summary","baselineGeneration":"<saved generation>"}`.
   Check the indexed relationship changes and `verifyAgain` files. Add
   `plannedFiles` to flag edits outside the intended scope. The comparison
   uses both saved graphs and reports incomplete coverage when either side
   has gaps.

For repeated work, use the included target context first. For additional
files or pages, request
`workflow: {"kind":"context","compact":true,"includeSources":true}`
for one exact locator. Read the merged source ranges and follow
`nextCursor` for additional indexed sites. If you have permission to retain
local evidence, acknowledge each reviewed page with `atlas_refresh` using
`contextCheck: {generation, target, files, cursor, pageProof}`. Use
the same file selection and cursor as the page request, with no cursor
for the first page. Later Codex sessions using the same local Atlas state
can reuse unchanged source evidence. Report incomplete coverage and verify
unavailable sites in source. The review store keeps identifiers and hashes.
Source ranges requested through MCP enter the agent's context. Recheck
business rules and test behavior when dependencies change.

## Build and verify from source

Clone the project repository and select the release tag. From the repository
root, run:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run verify:cli
npm run verify:mcp
```

The build produces `dist/plugins/impact-atlas`. Use that directory as the
installation root if you build locally. For the plugin manifest, project
authorization, and state defaults, see the [Codex integration guide](docs/CODEX_INTEGRATION.md).

## License

Impact Atlas is distributed under the [MIT License](LICENSE). The packaged
plugin includes the notices for its bundled dependencies.
