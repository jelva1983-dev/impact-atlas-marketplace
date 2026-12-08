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

Run `atlas_status` first and check the worktree, revision, overlay,
generation compatibility, and selected profile. Use
`atlas_impact` with `summary` or `files` for the first affected files and
tests. Use `atlas_path` or `atlas_explain` to inspect specific relations.
An incomplete result identifies the remaining boundaries of the analysis.
See the [diagnostic guide](input-coverage-and-test-traces.md) for site
inspection and optional test observations.

The build emits the installable plugin in `dist/plugins/impact-atlas`.
Use the bundled server launcher and keep the accompanying package files
together. The optional refresh hook requires explicit root authorization.
