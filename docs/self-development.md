# Analyze Impact Atlas with Impact Atlas

Run these commands from a development checkout using the Node version in
`.nvmrc` and the locked dependencies. The release comparison needs Python
3.12 or newer and the history containing the pinned v0.6.0 commit.

```sh
npm run build
npm run self:check
npm run self:check -- "src/core/application/change-mini-map.ts#projectMiniMap"
python scripts/compare-self.py
```

The first check exercises eight independently selected changes. The single
target form returns a summary, the full file inventory and the map's test
paths for that locator. Both run locally in memory. They neither authorize
a consumer workspace nor update a stored index.

## What the comparison covers

The comparison compiles commit `46fb3b2c3ec057a030e23ef77f521a8a3bb9a3ca`
from Git objects in a temporary directory, using the candidate's locked
toolchain. It runs both engines on the same candidate Git snapshot.
Both use `node:development` and analysis context `impact-atlas-self-v1`.
The original overlay still governs freshness. Only the content-addressed
server and hook outputs below `plugins/impact-atlas/releases/<64 hex digits>/`
are excluded by this profile. The launchers and source files remain in
scope. Exclusions stay visible in coverage. Ordinary consumer indexing
does not opt into this filter.

| Change | Independent expectations |
| --- | --- |
| Function page | Both interfaces and coverage tests |
| Relation page | Both interfaces and coverage tests |
| Application database references | PostgreSQL integration, linkage and source intent tests |
| Receiver flow | Project call resolver and coverage tests |
| Mini map projection | Workflow, CLI, MCP service, mini map and MCP tests |
| Summary | Both interfaces and three direct test files |
| Map acknowledgement | MCP service and integration test |
| Version | CLI, MCP protocol, integration test, manifest, two verification scripts and CI |

A missing required path, stale checkout, parser failure in scope, truncated
target traversal or incomplete mini map scan fails the check. The report
shows changes in suggested file and test counts. Inspect additional results
for noise and omitted paths for regressions. The reference set is deliberately
small. It cannot certify full coverage. Add a reviewed expectation and a
behavioral test for each new class of omission.

Cold and warm timings cover queries against the same in-memory index.
CI checks stable results and reuse, without a wall-clock threshold. The
[offline scorer](change-mini-map.md#independent-agent-trials) measures
independently reviewed agent sessions.

Run the unit and integration suites, the CLI and MCP checks, and Marketplace
verification separately. A packaged file that exhausts the TypeScript call
stack produces a file-specific parse failure in ordinary indexing. Oversized
inputs beyond the workspace byte limit also leave a gap. A changed snapshot
or an unrelated exception still stops the operation.

For the bounded self profile the candidate must locate every unresolved
attempt. Each recorded owner and candidate must exist in its graph.
Larger consumer workspaces can exceed the storage limits. Inspect their
unlocated totals separately.

## Reading the result

- A resolved summary includes `risk.level` and `risk.reasons`. High priority
  covers a known failed check, a signature change, stale or changed evidence
  and analysis limits. Review priority flags gaps, shared symbols, indirect
  contracts, multiple planned files or missing checks. Focused work still
  needs behavioral verification.
- With a mini map, `testPriorities` lists up to five graph tests. Reported
  failures come first. Confirmed direct and transitive calls take precedence
  over weaker graph leads within each group. Check `additional`, the file
  inventory and the independent source candidates on all map pages. Only
  supplied results for the current generation can establish a reported pass.
- For version symbols, `contractChecks` looks for the root package manifest,
  plugin manifests, simple Node commands in npm scripts, comparisons with
  a version read from package.json, and single-line GitHub Actions invocations
  of those scripts. These are static leads. Inspect aliases, runtime bindings,
  multi-line commands and other package managers manually. No script is run
  during discovery. Bounds are 64 reads, 256 KiB per file, 2 MiB total and
  16 leads. `incomplete` flags a read gap, malformed manifest or exceeded bound.
- A map pin can survive a disconnected edit only within a complete bounded
  source graph. The walk follows callers and dependencies in both directions
  across every symbol in a linked file. Unknown evidence, large graphs and
  incomplete analyses fall back to generation-specific pins. An old proof
  cannot acknowledge a new generation. Recheck the edit range and rerun
  affected tests after every change.
