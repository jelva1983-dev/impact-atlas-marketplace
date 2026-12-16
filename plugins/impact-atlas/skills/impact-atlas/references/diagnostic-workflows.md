### English description when the symbol name is unknown

Use `atlas_impact` with one English description in `paths` and
`workflow: {"kind":"files","compact":true}`. Describe the operation and
declaration kind when known. Atlas ranks indexed names using those details.
It treats follow-up requests for callers or tests as instructions for the
impact analysis. Exact locators take precedence when available.
If the result asks you to choose a candidate, check its declaration in source
and repeat the request with its stable ID or file-qualified name.

If name-based search is insufficient and Needle 3 is configured, make a plain
`atlas_impact` request with an indexed relative directory or file as `needleScope`.
Omit `workflow` for this request. The CLI equivalent is
`atlas impact "Find the helper that lists older document revisions" --needle-scope src/actions`.
Needle ranks up to 512 indexed exported symbols in that scope. Its impact preview
for the top candidate is unconfirmed. A candidate marked `nameMatch` was moved
up because its identifier matches the description. Verify it in source before
reusing its impact. When the scope is too broad, narrow it.

Report `summary.affectedEntities`, `summary.affectedFiles` and
`summary.entitiesWithoutFile` with direction, traversal bounds, completeness,
and truncation. File counts are distinct paths of reached entities.
`summary.evidenceLocations` counts distinct source positions on traversed
relationships excluding containment. Use
`traversedEdges` and evidence locations to identify callers and inspect tests.
These counts describe observed impact in the selected generation.

To provision the optional local backend, create a Python virtual environment at
`<Atlas state home>/needle3/venv` and install `cactus-compute==4.2.6` in it.
Set `XDG_CACHE_HOME=<Atlas state home>/needle3/cache` and
`HF_HOME=<Atlas state home>/needle3/hf` while provisioning. In that environment
run `cactus fetch` and `cactus download needle3`. Queries run offline.
The app-owned Needle directory also stores a bounded cache of symbol vectors.

## Diagnosis, change review, and environment evidence

For one exact symbol start with the automatic map in SKILL.md, including
the signature and planning fields below when applicable. For batches, file
locators or a server without maps use `atlas_impact` with
`workflow: {"kind":"summary"}` when the connected server advertises it.
Batch up to four exact symbol or file locators in `paths`. Exact file
locators include declarations and entry points owned by that file. Use
`targetRead` and `firstRead` for the declaration and the first targeted source reads.
Open the reported ranges in the current worktree with enough surrounding code
to understand the contract. The file inventory also reports up to three
prioritized `readSites` per file. Compare `indexedReadSites` with that preview.
Compare the first-read length with
the total files, test files and verification files. The location counts
deduplicate source coordinates and preserve direct versus indirect and
confirmed versus possible evidence. Check each report's coverage and limits.
Follow its `followUp` for the full files inventory or request a diagnosis
when a specific evidence chain is needed.
When the result is incomplete, start with `nextChecks`. Inspect the stated
input, follow a frontier with its exact locator, or verify a dynamic binding.
If no local cause is located, cross-check the selected symbol's references
and tests in source before narrowing the change. Workspace-wide unresolved
counts do not identify which callers of the selected symbol are missing.

After an incremental refresh of a working-tree edit, use
`workflow: {"kind":"summary","changed":true}` with the changed file paths
to scope the analysis to mapped current declarations. Unmapped changes
fall back to the whole file. A baseline review flag means the current
generation cannot account for removed lines or declarations by itself.
Review the original change and use the two-commit review when both
revisions are available. The CLI equivalents are
`atlas diagnose "<locator>" --summary` and
`atlas diagnose "<path>" --summary --changed`.

After a fresh compatible status, call the existing `atlas_impact` tool with `workflow: {"kind":"diagnose"}` with one to four locators in `paths`. One locator returns the diagnosis directly. A batch returns ordered `reports` from a single generation and freshness check. Supply an exact symbol, a route URL, an indexed file and line, a stack trace or description. Inspect candidates when selection is ambiguous. Each proposed test includes the indexed relation chain and its evidence. Use direct and indirect counts to plan the change. Check distinct incoming call sites, the traversal frontier and paths with input gaps before making a coverage claim. The status input-coverage summary groups skipped files and extraction errors, with bounded examples. For semantic search over exported symbols, use the existing optional Needle scope separately.

For more consumers, tests and blocked edges of a diagnosis, repeat the same
locator and bounds with `workflow.cursor` set to `impact.page.nextCursor`
(CLI `--cursor`). Each test includes its evidence chain. Once the display pages
are exhausted, inspect a frontier edge and diagnose its `next` entity ID to
explore beyond the original depth or node limit. Keep the original chain and
generation when reporting that continuation.

After the signature summary, request the complete inventory with one locator and
`workflow: {"kind":"files"}`, or use `atlas diagnose "<locator>" --files`.
`workflow: {"kind":"files","compact":true}` preserves the file order,
tests, verification priorities, and coverage gaps. Pass `impact.page.nextCursor`
as `workflow.cursor` until null with the same generation and options. Switch to the detailed inventory
for evidence chains, SQL source mentions, or site inspection.
Start with the rows marked `verifyFirst`. They include confirmed
direct dependencies such as SQL grants and the files on confirmed static
test/call chains. The `isTest` flag identifies a test file. Other inventory rows
can still be affected. If there is no confirmed first-read subset, `verificationStrategy: all_files` selects the entire inventory. Use the
detailed diagnosis to inspect a chain or continue beyond `totalFrontier`.
Static test links can come from imports and mocks. A direct HTTP selection
can return `verificationStrategy: direct_http_contract` and prioritize files
marked `httpContractTest: true`, independently of a confirmed static call
chain. Check those tests as source contracts. Execution evidence requires a
matching observed run.

When a specific change has open sites, set `workflow.inspect` to `sites`
for file and line evidence or `deep` for bounded TypeScript and Kotlin
source inspection. Pass exact indexed helper paths in `workflow.inspectFiles`.
Continue a truncated site report with `siteAnalysis.nextSiteOffset` as
`workflow.inspectSiteOffset`. See [selected-site diagnostics](selected-site-diagnostics.md)
for request examples and evidence interpretation.

For one exact symbol on servers with automatic maps, start a signature change with
`workflow: {"kind":"summary","miniMap":"auto","includeTargetContext":true,"intent":"signature"}`.
Add known edit paths to this request, for example
`workflow: {"kind":"summary","miniMap":"auto","includeTargetContext":true,"intent":"signature","plannedFiles":["src/service.ts","tests/direct.test.ts"]}`.
Omit source context for metadata-only requests. Keep the same intent and
planned files across map pages. On older servers use only advertised fields.
Inspect the witness and
its certainty for each first-read location. A witness shows at most three steps
and reports the full hop count. Request `includeExcerpt:true` for one current
source line at each location. A file path can enter its own declarations via
an indexed containment step in a forward `atlas_path`. Include `contains`
when supplying an allow-list for such a path.

Use `coverage.examinedScope` to locate traversal stops and outgoing dynamic or
external boundaries among the entities reached. Those boundary counts cannot
assign unbound incoming calls to a specific target. Preserve the generation's
completeness verdict. After editing and refreshing, pass the saved pre-edit
summary's `generation` as `summary.baselineGeneration` with the same exact
locators and traversal bounds. Omit `changed:true` for this comparison. Add
the intended edit targets as `summary.plannedFiles` to check the admitted
workspace inputs against that generation. Pre-existing unchanged edits do
not count. Review the dependency delta and `verifyAgain` even for files
whose text is unchanged. For one locator, follow `verifyAgain.nextCursor` as
`summary.verificationCursor`. A `baseline_graph` row identifies former
evidence. Use Git or saved source to verify deleted content. If the baseline
generation is unavailable, state that and use the appropriate Git diff.
A suggested review file can legitimately need no edit.

When a reached fixed HTTP route has a suspected external caller, repeat the
summary with `incomingHttp:true`. Inspect the matching method, address,
location and unresolved origin in `coverage.incomingHttp`. Read
`unexaminedFiles` and preserve the separate graph inventory. To reconcile a
test run with a change, pass `testResults: {generation, files}` containing
exact test paths and `passed`, `failed` or `skipped` runner outcomes for that
generation. Review `testVerification` alongside `nextChecks` and
`verifyAgain`.
