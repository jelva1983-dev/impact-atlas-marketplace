# Impact Atlas

Impact Atlas maps code, database objects, HTTP routes, and tests into a local
dependency graph. Use it to plan a change to a file, function, or endpoint,
trace dependencies, and choose the first affected files and tests to inspect.
The graph records evidence and reports gaps such as unsupported inputs,
unresolved calls, dynamic targets, and traversal limits.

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
and the optional session hook can be configured separately.

## Check the first project

1. Restart Codex and open the intended Git worktree. Run `atlas_status` with
   its exact canonical root.
2. If the generation is missing or stale, run `atlas_refresh` with
   `mode: "incremental"` for that same worktree. Check status again.
3. For an exact symbol such as `src/service.ts#run`, call `atlas_impact`
   with `workflow: {"kind":"summary"}` or `{"kind":"files","compact":true}`.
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

For repeated work, request
`workflow: {"kind":"context","compact":true,"includeSources":true}`
for one exact locator. Read the merged source ranges and follow
`nextCursor` for additional indexed sites. After checking a page,
acknowledge it with `atlas_refresh` using
`contextCheck: {generation, target, files, cursor, pageProof}`. Use
the same file selection and cursor as the page request, with no cursor
for the first page. Later Codex sessions using the same local Atlas state
can reuse unchanged source evidence. Report incomplete coverage and verify
unavailable sites in source. The persisted state contains receipt IDs.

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
