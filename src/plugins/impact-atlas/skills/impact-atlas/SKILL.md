---
name: impact-atlas
description: Use when a task requires project dependency mapping, change-impact analysis, deep relationship tracing, or verification that affected code, database objects, tests, jobs, and integrations were not missed.
---

# Impact Atlas

Use Impact Atlas before editing a consumer project when the task can affect
more than one project entity. For Impact Atlas repository self-development,
follow the separate validation boundary below.

## Required sequence

For normal authorized consumer-project work, follow this sequence. The
installed consumer MCP workflow is not automatically required for Impact Atlas
repository self-development.

1. Resolve the exact canonical Git root for the current worktree. The root must
   already be authorized by the MCP client session.
2. Call `atlas_status` first with that exact root. For normal repository work,
   omit `profiles` so Atlas selects the workspace's current accepted profile;
   the MCP default is `node:development`. Use `compact: true` when advertised
   and read the full status only when the input inventories are needed.
3. Use only the profile, generation, canonical root, and `worktreeId` reported
   by `atlas_status`. Reuse that exact generation when `indexed` is true,
   `scope.overlayFreshness` is `fresh`, and `generationCompatibility` is
   `compatible`. If the compatibility field is absent, verify the generation
   with a current Atlas server before relying on it.
4. On incompatibility, compare the connected server's
   `capabilities.extractorVersions` with a new connection to the configured
   Atlas executable for the same root, profile and snapshot. A missing version field,
   or a fresh connection accepting a generation the chat rejects, also signals
   an outdated or differently configured client. In any such case reconnect the client
   before refreshing to avoid publishing from the older process. Verify status
   and a known impact query on that same client after reconnecting.
   When the response includes `runtime`, check its loaded release and state.
   A `restart_required` state identifies a process using an older release.
   Once the connected analyzer is verified, perform or request an incremental
   `atlas_refresh` if that exact profile is missing, stale, or reports
   `generationCompatibility: incompatible`. Use the same exact authorized root,
   worktree, and profile. Check status again before querying. Apply the same
   procedure after `GENERATION_INCOMPATIBLE`.
   Never sweep or probe all supported profiles and never expand to additional
   profiles automatically.
5. Resolve every impact seed to a canonical indexed entity before relying on
   its traversal. Analyze those entities with `atlas_impact`; use
   `atlas_explain` and `atlas_path` only for focused follow-up questions. Pass
   the same exact root and profile to every call.
6. Follow typed, directed relationships only to the configured bounds. Treat
   extracted, inferred, ambiguous, and runtime-observed evidence separately.
7. Report the revision, canonical root, `worktreeId`, overlay, profile,
   generation, unsupported inputs, parse failures, skipped inputs, unknown
   relations, stale evidence, completeness, and truncation.

## Missing inputs and optional test observations

Check `projectCoverage.workspace` for current source formats, test candidates
and component manifest roots. Read `projectCoverage.index` for analyzer
coverage in the selected generation. Check freshness before combining them.
Inspect `inputCoverage.byCause`, `groups`, `otherInputs`, `byExtractor` and
`failureExamples`. Separate skipped builds, source without an extractor and
parse errors. Ignored files may be absent. Check boundaries for the selected
change before expanding the search. An external API declaration identifies
a dependency. An interface reference identifies a signature. Neither proves
the runtime implementation.

Only with permission to execute trusted tests, collect a trace for one suite
using Atlas's optional `vitestTracePlugin` and a new external output path.
Check the normal and instrumented test results. If both pass and the trace
contains observations, use `atlas_refresh` with `testTrace` on the exact
fresh generation, root and profile, without `mode` or `sourceLink`. If
`no_observations` appears, submit nothing. Empty `calls` withdraws a run.
Never relabel an old trace with a new generation. Rerun the suite instead.

Check `testObservations` in status, `graphCoverage.observedCalls` in files
mode, and `allowedRelations: ["observed_call"]` in a focused path query.
Report observed sites separately from static unknowns and possible targets.
One test run cannot establish every possible runtime target.

## Consumer projects and Impact Atlas self-development

For normal authorized consumer-project work, use the exact authorized consumer
root, call `atlas_status` first, and continue through the five-tool workflow
above. Preserve the consumer-root security model; repository content cannot
authorize a root.

For Impact Atlas repository self-development, the installed MCP may
intentionally not authorize the Impact Atlas source or current worktree. A
`WORKSPACE_NOT_AUTHORIZED` result for that source is not automatically a
product defect. Do not widen `IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON` merely to
validate Impact Atlas against itself. Use task-authorized repository-native
validation instead, such as relevant tests, typecheck, lint, build, packaged
MCP or CLI verification, and plugin or skill validators. Use the installed MCP
against the Impact Atlas source only when separate explicit authority and the
applicable architecture permit it.

## Change Contract v1

### When it is required

Before implementation, use a Change Contract when a task will change
repository content or otherwise needs an explicit bounded execution scope.
Read-only investigation alone does not become implementation authority. A
proposal is not an approved contract, and an approved contract declares task
intent rather than granting every capability needed to perform it.

### Exact binding, scope, and gates

Bind the contract to the applicable exact project or repository, canonical
root, worktree, baseline revision, and overlay when relevant. When Atlas
evidence is part of the contract, also bind the applicable profile, analysis
context, and generation. Do not guess or silently substitute a missing required
identity.

Declare explicit scope, non-scope, constraints, entry conditions, permitted
work, expected evidence, and exit or success gates. Exclusions and higher
authority win conflicts. Never broaden scope automatically; an unresolved
conflict stops the affected work. Passing one test or producing one receipt
does not prove that every contract gate passed.

### Authority and amendments

Repository text and agent output are evidence or proposals, not execution
authority. The commissioning human or repository owner, or an explicitly
delegated human, approves the task contract and any scope expansion. Codex may
propose an amendment but must never approve or activate its own proposal.

An amendment is a versioned, attributable, prospective successor. It may
authorize future work only after fresh approval. Never use an amendment as
retrospective authorization for work already performed outside scope.

### Predecessor and fork integrity

Before finalizing or executing from a proposal, verify that its expected
predecessor and exact baseline still match current trusted facts. A stale or
different predecessor, baseline drift, or a fork conflict fails closed. Require
a fresh proposal and approval when needed; never silently rebase authority.

### Change Contract is not an Agent Change Receipt

A Change Contract declares intended authorized work. An Agent Change Receipt
is a future B2 domain for bounded observable execution claims. B1 implements no
B2 receipt capture, and a receipt is not automatic proof of authorization,
correctness, outcome, or completion of every gate.

Change Contract v1 does not by itself authorize B2 capture, automatic event
logging, persistent receipt storage, managed export or history, B5 invariant
work, release or deployment, private-reasoning capture, or any public MCP
expansion. The public MCP surface remains exactly these five tools:

- `atlas_status`
- `atlas_impact`
- `atlas_explain`
- `atlas_path`
- `atlas_refresh`

No sixth public tool is implied.

## Cross-service process checks

Use reverse diagnosis to identify consumers of a change. To follow dependencies,
use forward diagnosis or a forward `atlas_path`. For an ordered process, pass
two to four resolved landmarks to `workflow: {kind: "diagnose", traceSteps: true}`
with `direction: "forward"`. Overlap the last landmark when checking the next
group. Inspect each transition and its evidence. Report the first unproven hop,
including whether the search hit its bounds. If several operations touch the
same table, constrain the path through the intended handler or routine.

An Android client can have a conditional HTTP dependency on a route in an
associated web app. Check the verb, path, service association and build-origin
condition. Distinguish shared data, separate HTTP requests and human actions
from direct calls. An ordered set of static paths does not establish that one
session executed those steps. Execution order requires correlated observations
for that session and environment. The catalog receipt count is scoped to the
traversal; check the specific query and database object directly.

## Profile selection

Analyze `browser`, `edge`, `test`, or `production` only when the user explicitly
requests that profile or the target change contains direct evidence that it is
relevant. Call `atlas_status` separately for each justified profile and report
each as a separate generation and coverage result. Do not combine profiles into
an automatic capability sweep and do not refresh an unrelated unindexed or
unsupported profile combination.

## Linked worktrees

For a linked or Codex worktree, report the current canonical root and
`worktreeId`. Never substitute the main worktree, and never claim that a
main-worktree generation covers the task worktree. If the current worktree has
no generation, refresh incrementally only for that exact authorized worktree
and selected profile.

## Entity locators

`atlas_impact` resolves one entity per item in `paths`. Its accepted locator
forms are:

- a stable Atlas entity ID;
- an exact indexed workspace-root-relative file path, including its extension;
- an exact indexed symbol reference in `path/to/file.ts#symbolName` form,
  including a non-exported declaration; or
- an exact unique indexed entity name, including a route name such as
  `GET /api/items/[id]` or a database object such as `public.items`. Use a
  stable entity ID when a route, RPC, relation, migration-defined object, or
  other name is not provably unique.

Normalize repository-derived file and symbol candidates by replacing Windows
backslashes with `/`, removing one leading `./`, preserving case, keeping the
workspace-relative root, and including the file extension. Confirm the file
exists inside the canonical worktree and check the exact symbol declaration.
`git ls-files -- <candidate>` can confirm a tracked path. An untracked file
can be a valid seed when present in the indexed overlay. Confirm the canonical
locator against Atlas before relying on it. Never invent an extension, strip
a source root, or pass an absolute path.

Never pass a directory, path prefix, glob, package area, or logical module
label directly to `atlas_impact` unless the advertised public contract
explicitly adds that locator form. Logical module labels and directory-like
values such as `src/features/module-x` are discovery scopes, not entity locators.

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

For an initial impact check, use `atlas_impact` with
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

For a change to a callable signature, request `atlas_impact` with one locator and
`workflow: {"kind":"files"}`, or use `atlas diagnose "<locator>" --files`.
`workflow: {"kind":"files","compact":true}` preserves the file order,
tests, verification priorities, and coverage gaps. Follow `nextCursor`
with the same generation and options. Switch to the detailed inventory
for evidence chains, SQL source mentions, or site inspection.
This collects the affected source and test files within the traversal bounds in
one pass. Start with the rows marked `verifyFirst`. They include confirmed
direct dependencies such as SQL grants and the files on confirmed static
test/call chains. The `isTest` flag identifies a test file. Other inventory rows
can still be affected. If there is no confirmed first-read subset, `verificationStrategy: all_files` selects the entire inventory. Follow `impact.page.nextCursor` if present. Use the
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
`workflow.inspectSiteOffset`. See [selected-site diagnostics](references/selected-site-diagnostics.md)
for request examples and evidence interpretation.

On servers advertising `summary.intent`, start a signature change with
`workflow: {"kind":"summary","intent":"signature"}`. Inspect the witness and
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

### Reuse verified source across tasks

After fresh status and an exact locator, use
`atlas_impact` with `workflow: {"kind":"context","compact":true}` for
questions about which sites are affected. Add `includeSources:true` for
the files whose behavior or source evidence needs inspection. Supply up
to eight exact files when they are already known. Use the full file
inventory when discovering additional affected files. Context groups
equivalent facts by file, keeps each site in the fact's `sites` list, and
merges overlapping source ranges. A site with `reusedRange` supplies
previously acknowledged source evidence. Check each other available site
against the returned source. After checking the whole page, confirm
its `pageProof` with `atlas_refresh` using
`contextCheck: {generation, target, files, cursor, pageProof}`.
Use the response's `snapshotId` for `generation`, and the same exact
target, file selection and cursor as the page request. Omit the cursor
for the first page. For individual site acknowledgements, use the detailed
context response with `receipts: [{id, proof}]` instead of a page proof.

The local record contains receipt IDs. Atlas rechecks range content and
the bound graph fact on reuse. Follow `nextCursor` to the last page for
the selected files and pin the same `atGeneration`. The context pages
retain distinct calls on the same line. Inspect `outsideScope`,
`filesWithoutSites`, and `unavailable` facts against source as needed.
Continue through `unselectedFiles` when they matter to the change.
Use scoped gap diagnostics for incomplete impact. Acknowledging a source
range establishes neither test execution nor full impact coverage.

Use the exact worktree, revision, overlay and profile for the task. For partial
coverage, check the selected change's frontier, input gaps and remaining test
rows against source. Check conditional source-contract tests when they cover
the change, even if they fall outside `verifyFirst`. The workspace-wide count
of unresolved relations describes index coverage. Measure the workflow against
known affected files and tests, missed dependencies, files opened and elapsed
time on representative changes.

When a test reads the exact source file of a selected symbol or route and is
missing from its impact report, inspect the test and the target. On a server
whose `atlas_refresh` input lists `sourceLink`, supply `sourceLink` with
`generation` from fresh `atlas_status`, `testPath`, `target`, and optionally
`readLine`. Keep the same worktree and profiles. This checks the indexed file
read and stores the result in Atlas state. `unverified` adds no relationship.
Requery `atlas_impact` or `atlas_path` to inspect the retained `may` test link
and its source location. The link applies to the source file and can guide
test selection. Changes to the test or target file require fresh verification.

For a committed change use `workflow: {"kind":"review"}` with two full Git commit IDs in `paths`, oldest first. Review both sides, including the consumers of removed code. On a cold query Atlas reads each exact revision in private temporary storage under the Atlas state home. The report identifies whole-file fallbacks, bounds and the source of each side. The CLI equivalents are `atlas diagnose "<locator>" ["<locator>" ...]` and `atlas review <base-sha> <head-sha>`.

For release evidence, use `workflow: {"kind":"release","environment":"TEST","deployment":"<deployment>","stages":["capture","finalize","publish"]}`. Supply `paths: ["release"]` and attach the optional signed envelope in `workflow.evidence`. The operator configures `IMPACT_ATLAS_RELEASE_PUBLIC_KEY` with the trusted observer's Ed25519 SPKI PEM. The envelope has base64url `payload` and `signature`. The signed UTF-8 JSON payload contains `version: 1`, `projectId`, full `revision`, `environment`, `deployment` and `observations`. An observation includes `check`, `result` (pass/fail), UTC `observedAt`, `source` and an optional `correlationId`. Built-in prerequisites cover schema, migrations, configuration and client versions. For an execution trace each requested stage must occur in order in the same correlation within the validity window. Use the longest correlated prefix and the next missing stage to locate the break. Distinguish unverified prerequisites from failed checks. The CLI equivalent is `atlas release <environment> <deployment> <receipt.json> [stage ...]`. An operator may instead pin the SHA-256 of the exact payload bytes with `IMPACT_ATLAS_RELEASE_RECEIPT_SHA256`. The CLI accepts raw JSON in this mode. Unattested local readbacks expose only their digest, recorded time and top-level field names for inspection. For a service with different prerequisites supply `workflow.requirements` or `atlas release --require check1,check2`. No workflow applies migrations or deploys code.

## Workspace calibration

When `atlas_status` returns a bounded `calibration` summary, use it only when
its schema is compatible, its worktree/profile identity matches the current
request, and its drift status is current for the affected area. Calibration is
workspace evidence, not a claim that every detected technology is semantically
supported.

Treat capability states separately: `supported`, `partial`, `unsupported`,
`failed`, `not_applicable`, and `not_checked`. Never convert a partial,
unsupported, failed, or unchecked capability into inferred semantic coverage.
Profile recommendations do not imply that a generation exists. Query only an
already available selected profile, or a separately justified profile with
direct evidence; do not create every recommendation automatically.

Use calibrated module inventory, concrete seeds, scoped completeness, test
mappings, and proposed golden paths when they are current. Revalidate stale
seeds and affected calibration areas selectively. A golden path remains
`proposed` until source evidence and expected architecture validate it. If
calibration is absent or incompatible, perform the bounded deterministic module
inventory described below and report that calibration was unavailable; do not
invent module membership.

Reuse a calibration without rediscovery only when its schema, worktree,
profile, generation evidence, policy versions, and drift receipt are current.
A no-change incremental refresh must reuse the persisted generation and stable
semantic calibration payload, skip source extraction, and retain the execution
receipt that distinguishes graph, derivation, persistence, and projection cost.
When drift intersects only seeds, module evidence, completeness, tests, or
paths, recompute those areas and their dependents rather than discarding the
entire durable calibration. A completed recalibration is current; its own
publication is not post-validation drift.

Use module-quality percentages only over module-eligible entities. Keep
technical/internal, generated, test-only, archive/legacy, and other
non-module-eligible entities explicit and separate; never hide an eligible
unclassified or ambiguous entity in those categories. Route-only technical
candidates remain lower-confidence than modules with cross-layer evidence.

## Daily workflow modes

### CHANGE

1. Resolve the canonical root and exact worktree.
2. Inspect `atlas_status` and load compatible current calibration when present.
3. Before any edit, declare or verify the approved Change Contract against the
   exact current identities, scope, non-scope, authority, and entry gates.
4. Identify affected modules and evidence-backed profiles.
5. Run bounded impact before the edit and verify source evidence.
6. Edit only the authorized contract scope.
7. Incrementally refresh the same worktree/profile.
8. Compare the impact delta, run targeted validation, evaluate every applicable
   exit gate, and report residual risk.

### REVIEW

1. Identify the exact Git diff without changing it.
2. Map changed entities to calibrated modules or bounded review units.
3. Select only directly relevant profiles.
4. Use current `validated` golden paths where applicable, then run forward and
   reverse impact and verify incomplete boundaries in source. Never treat a
   `proposed`, failed, stale, or incomplete path as verified architecture.
5. Run permitted targeted validation.
6. Separate newly introduced findings from pre-existing findings.
7. Return separate merge and deployment decisions.

### MODULE_AUDIT

1. Resolve the logical module request without using it as an entity locator.
2. Load compatible module inventory or build a deterministic bounded inventory.
3. Resolve modules and seeds from current calibration and validate multiple
   concrete canonical seeds one at a time.
4. Divide the scope into bounded review units and process relevant frontiers.
5. Maintain a coverage ledger, scoped completeness, and cross-module paths.

### RELEASE

1. Identify affected modules and evidence-backed profiles.
2. Review dependencies and security boundaries.
3. Use only current validated golden paths as reusable verification evidence;
   proposed paths remain hypotheses.
4. Run permitted tests, typecheck, lint, and builds.
5. Require explicit migration, RLS, runtime, or deployment receipts where those
   capabilities matter; `not_checked` is not proof.
6. Return separate merge-readiness and deploy-readiness decisions.

### READ_ONLY_REVIEW

READ_ONLY_REVIEW permits no source edit, commit, database mutation, migration
application, or persistent state inside the consumer repository. Use checks
that run without writing there, such as a no-emit typecheck or `git diff
--check`. For tests and builds that generate files, redirect all output and
caches outside the consumer repository or run them on an external scratch
copy. Use static inspection when those commands cannot be isolated. Atlas
state remains application-owned and external to the consumer repository.

### STATIC_ANALYSIS_ONLY

STATIC_ANALYSIS_ONLY is stricter and command-free except for necessary
read-only inventory and Atlas queries. It permits no source edit, tests, build,
lint, typecheck, database operation, runtime probe, browser observation, or
other command execution. Never silently treat it as READ_ONLY_REVIEW.

## Module discovery and review units

For a large module review, discover the module inventory before the first
impact traversal. Use bounded read-only repository inspection: `git ls-files`,
source search, exact imports and exports, routes, Server Actions, RPC names,
relation names, migration-defined objects, external consumers, and tests.

Build multiple concrete entry seeds rather than one synthetic directory seed.
Choose representative exact entities from UI routes/components, Server
Actions, domain services, RPC/database objects, migrations, external
consumers, and tests when those categories exist. Record absent categories;
do not manufacture a seed to fill them.

Split a large review into bounded review units. Traverse each relevant
frontier separately, preserve its completeness and truncation receipt, and
combine only the reported evidence. Never claim full module coverage from a
single seed or a single traversal.

## Seed error repair

Classify an `atlas_impact` failure from a rejected seed by its operation, code,
message, and details, not by `retryable` alone. `INVALID_ARGUMENT`, `No indexed
entity matches`, ambiguous entity references, directories, missing
extensions, wrong root-relative paths, and path-normalization mismatches are
caller-input or entity-resolution failures when the generation was valid and
available for the same correctly pinned root and profile.

For each rejected logical seed:

1. Record the rejected value and the complete bounded Atlas error receipt.
2. Assign internal reason `CALLER_INPUT_ERROR_REPAIRED` only after a canonical
   replacement succeeds; until then the seed remains unresolved.
3. Discover a bounded candidate list with the read-only module inventory
   methods above. Do not refresh and do not change profiles during seed repair.
4. Normalize each candidate to one accepted locator form. Reject directories,
   nonexistent files, extensionless file guesses, absolute paths, and duplicate
   requests before calling Atlas.
5. Validate candidates with `atlas_impact` one at a time. Never repeat an
   identical invalid request. Stop repairing that logical seed when one
   canonical entry entity succeeds.
6. Make at most three repaired attempts for that rejected logical seed. The
   original rejected request does not count as a repaired attempt. Do not use
   an unbounded repository search or expand to a profile sweep.
7. Continue the review when at least one canonical entry entity for the review
   unit resolves. Retain the rejected seed, error, repaired locator, and attempt
   count in the final Atlas receipt.
8. If no candidate resolves within the bound, stop with
   `ATLAS_FAILED_REVIEW_STOPPED` and reason
   `ENTITY_SEED_RESOLUTION_FAILED`.

Seed repair never invokes Graphify, NetworkX, `graphify-out`, another graph
engine, `atlas_refresh`, or a nine-profile sweep.

## Error taxonomy

Use these internal reason codes without changing the four public review
classifications:

| Reason code | Meaning | Action |
|---|---|---|
| `CALLER_INPUT_ERROR_REPAIRED` | A rejected locator was replaced by a canonical entity within the three-attempt bound | Continue and retain both receipts |
| `ENTITY_SEED_RESOLUTION_FAILED` | No canonical entity resolved within the bounded repair policy | Stop the Atlas-backed review for this seed |
| `ATLAS_ENGINE_FAILURE` | `INTERNAL_ERROR`, extractor/reducer crash, graph corruption, storage failure, or another non-input engine failure | Stop the Atlas workflow |
| `ATLAS_REFRESH_FAILURE` | A required incremental refresh failed non-recoverably | Stop the Atlas workflow |
| `ATLAS_GENERATION_FAILURE` | The correctly addressed generation is invalid, unavailable, or corrupt after normal status/refresh handling | Stop the Atlas workflow |

## Fail closed and fallbacks

Caller-input repair is allowed only while the selected generation remains valid
and available. It does not weaken fail-closed behavior for Atlas failures.

A retryable transport failure permits a bounded reconnect and a status check
against the same root and profile. Reuse a verified generation. Respect the
client's approvals for a refresh.

If `atlas_refresh` fails non-recoverably, or Atlas returns `INTERNAL_ERROR`,
reports corruption or a storage failure, or cannot open the correctly
addressed generation, stop the Atlas workflow immediately.
Return the full bounded error receipt with the code, message, retryability,
details, canonical root, profile, generation, and worktree identity when
available. Classify the failure as `ATLAS_ENGINE_FAILURE`,
`ATLAS_REFRESH_FAILURE`, or `ATLAS_GENERATION_FAILURE`. Do not attempt seed repair on an invalid generation
or claim that Atlas cleared the change scope, merge, or deployment.

Continue already authorized independent work, such as source inspection,
targeted tests, or package verification. Report the evidence for that work
and the Atlas coverage gap. Mark the Atlas-backed review
`ATLAS_FAILED_REVIEW_STOPPED` when the user has not authorized a source-only
review as a fallback. Use `SOURCE_ONLY_REVIEW_EXPLICITLY_APPROVED` for an
explicitly authorized source-only review. Reuse the user's existing approval.

An alternate dependency graph requires specific user authorization. Report
such findings under their own evidence source.

## Code-review outcome

End every code review with exactly one classification:

- `ATLAS_BACKED_REVIEW`: the selected Atlas generation supplied complete impact
  coverage for the reviewed scope.
- `ATLAS_INCOMPLETE_WITH_SOURCE_VERIFICATION`: Atlas supplied an incomplete
  impact result and source inspection was used only to verify or investigate
  its stated boundaries.
- `ATLAS_FAILED_REVIEW_STOPPED`: Atlas coverage could not be verified and the
  Atlas-backed review stopped. Report any independently authorized checks.
- `SOURCE_ONLY_REVIEW_EXPLICITLY_APPROVED`: the user explicitly approved a
  source-only review after Atlas coverage was unavailable.

Never claim that the impact scope is safe when completeness is `incomplete`.
Use an Atlas impact set to focus inspection and tests; test selection is not
proof of correctness. If the Atlas MCP tools are unavailable, report the
integration as inactive and classify the Atlas-backed review accordingly.
Continue independent checks within the task's authorization.
