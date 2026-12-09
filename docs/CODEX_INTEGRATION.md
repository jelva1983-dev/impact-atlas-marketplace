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
use `atlas_impact` to select the matching symbol. Run the file view on that
symbol to locate callers and tests. Inspect the reported evidence ranges and
investigate any missing or ambiguous links before editing. After the change,
refresh the index and compare against the original generation when available.

The build emits the installable plugin in `dist/plugins/impact-atlas`.
Use the bundled server launcher and keep the accompanying package files
together. The optional refresh hook requires explicit root authorization.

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
