# Reviewing a change with a mini map

The mini map extends a single exact `atlas_impact` summary. Existing queries and the five tool names stay available. The feature reads bounded TypeScript and JavaScript sources. It never evaluates a module, starts the consumer or runs a test. It leaves the underlying graph, coverage verdict and generation untouched.

## Workflow

1. Resolve the authorized worktree and check compact `atlas_status`. Require a fresh compatible index. Keep the exact worktree, revision, overlay, profile and generation.
2. For one exact symbol use `workflow: {"kind":"summary","miniMap":"auto","includeTargetContext":true}`. Omit the context flag to request metadata alone. The CLI supports `atlas diagnose "src/service.ts#ingest" --auto-map`. The workspace identity and graph gaps live in the enclosing response. A missing target or uncertain caller needs source verification.
3. Read `remaining`, the paged graph inventory and the additional `miniMap.candidates`. Follow `nextCursor` as `mapCursor` (CLI `--map-cursor`) with the same target, generation and bounds. Check `omitted`, `moreCalls`, `scan` and the frontier before drawing conclusions. A route version literal is a lead. It does not show that a test reached or verified that branch.
4. To inspect specific indexed evidence, call `context` with `compact:true`, `includeSources:true` and the same `atGeneration`. Inspect the current source for additional static candidates outside the graph separately. Verify actual behavior at the indicated RPC and decision lines. Pin the pre-edit generation, planned files and unresolved checks.
5. Where authorized, acknowledge reviewed evidence with `atlas_refresh.contextCheck`. Match target, generation, file list, cursor and page proof exactly. Use individual proofs for partial review. Only after checking the relevant map evidence, optionally include `mapProof` from the same summary. Pinning and recording text receipts share one SQLite transaction. If a previously acknowledged page needs reviewing again, request `forceRead:true`.
6. After editing and incremental refresh compare to the saved `baselineGeneration` with the same locator and limits. Inspect `verifyAgain` and the diff including deleted lines, and pass actual outcomes via `testResults`. Run missing checks under the consumer's test policy. The map does not authorize actions or attest test success.

## Automatic selection and caching

Include known `plannedFiles` and `intent:"signature"` when applicable in the first automatic request. Preserve these across map pages. Only the terminal page of a complete source scan offers a static map proof, including focused mode B. A page with unavailable sites has no whole-page acknowledgement. A revalidated page consisting entirely of retained ranges can accompany a reviewed map without sending the source again. A receipt records source checks only. It never certifies that a person or agent understood a file, or that a test passed.

On expanded summaries with requested target context, optional `reviewLeads` locates extra sources for review. PostgreSQL routine names are candidates across catalog layers and overloads. The lexical pass examines unquoted identifiers in up to 32 migration files with source diagnostics within a shared 2 MiB limit. It skips comments, quoted text and dollar bodies. Check `unchecked`, omissions and the actual SQL before relying on a match. The Kotlin pass considers up to two scoped block recovery gaps in files up to 128 KiB. It parses the body and condition of a possible do-while loop separately and identifies simple call spellings. Neither pass changes the stored index, clears parser diagnostics or proves runtime behavior. These leads and the test inventory require separate verification.

The MCP response puts `targetContext` beside `miniMap` only when explicitly requested on the first page. It uses the same generation, stored receipts and compact format as a normal context request for the single target file. Pass that exact file list to continue the page or acknowledge its proof. The usual authorization and revalidation rules apply. Additional test outcomes, pins and page proofs are always computed for the current request.

Automatic mode B keeps a single direct, indexed, statically imported check and up to three graph-only checks visible. It is reserved for small declarations with few consumers. Mode C expands the evidence when the function is shared, has wrappers, HTTP or RPC paths, multiple planned files, a signature change, a complex body, incomplete scanning, insufficient direct evidence, dynamic loading or another review signal. The selection is heuristic. Force C with `miniMap:true` or `--mini-map` for known risks outside these signals. Verify indirect callers and graph gaps even in B. An unavailable target stays unavailable.

The process keeps at most eight recently used selections. Each admits at most 160 positive analysis records with a combined serialized budget of 2 MiB. Cache identity includes root, project, worktree, profile, analysis context, baseline, admission policy, extractors and the target. Each positive hit requires a bounded read with the expected hash. Unrelated edits can reuse parsed evidence. Renaming a wrapper drops affected name-based results. Graph rows and evidence digests use the current generation. A different generation invalidates cursors and map proofs even when unchanged static results were reusable. No syntax tree, source body or execution verdict is stored in this cache.

One ordered check inventory up to 512 KiB per selection can be reused across pages. A membership change, new generation, or incomplete scan prevents that reuse. Even on a hit, the response reads current pin and outcome data. `scan.inventoryReused`, `targetReused`, `reusedAnalyses` and `analyzed` distinguish inventory hits from per-file reuse.

## Caller and failure priority in 0.7.0

A positive inputGaps.callerMatches selects C for an eligible automatic
map. Check caller sites first, then other gaps in the target file and
affected paths. Use relation pages to cover gaps beyond the eight examples.
Reported failures move ahead of other checks without changing the saved
inventory. Repeat the same results on each page. A different failure set
invalidates a pending cursor. Text covered by a reused range on a compact
page is omitted even when a new range overlaps it. Preserve the earlier
text or request fresh context if it has been lost.

## Limits and failure handling

The map considers one top-level named declaration and direct exported wrappers. It checks named imports, destructured imports, and literal module paths passed to loader functions. TypeScript bindings distinguish lexical shadows. Module path heuristics are candidates, especially aliases, loader functions and dynamic imports. They never add a confirmed graph edge. Nonliteral paths, framework routing, arbitrary alias chains, generated code and unsupported languages require separate investigation.

Per request the scan examines at most 2,048 admitted test, integration, route and script inputs, 32 MiB total, 1 MiB per file and 160 files containing selected names. Automatic C groups up to 48 checks per page. Forced C retains eight per page. Missing inputs and parse gaps remain visible. Controller and RPC details are bounded. Follow omissions in source. No fixed upper bound on model tokens is implied.

A receipt marked `textOnly` validates the displayed range and current immediate evidence. For an unambiguous supported declaration, the key includes the enclosing body, referenced local definitions, source text, configuration, worktree, profile and analyzer identities. Ambiguous or unsupported ranges use whole-file keys or are unavailable. Older receipt keys are cold on first use. Calls to a changed external target require a new inspection. A text match cannot carry behavioral conclusions across changes.

Map pins are scoped by project, worktree, profile, source path and symbol. A bounded complete graph can retain a pin after a disconnected module changes. The fingerprint includes the connected files in both directions, candidate checks, configuration and extractor identity. A coverage gap or traversal budget limit restores generation-wide invalidation. The proof used to acknowledge a map must always belong to the current generation. `not_pinned`, `unavailable`, `not_checked` and `scan_incomplete` leave the review open. `review_changes` requests a new review. `same_source` only compares the reviewed map fingerprint. The existing context store retains up to 128 hash pairs and timestamps. It stores no user messages, source bodies or test outcomes in these pins.

Read [review priorities and version checks](self-development.md) before relying on a shortlist. Follow the remaining pages and inspect relevant tests even when only a few candidates are ranked.

## Validation

- Run `npm run lint`, `npm test`, `npm run build`, `npm run verify:mcp` and `npm run verify:cli`. The skill check compares packaged instructions and references with the source, then parses example inputs.
- `node scripts/check-change-map.mjs <authorized-root> <file#symbol> [expected-check-path ...]` requires the existing Atlas environment, including the authorized roots and state home. It verifies a fresh generation and a separately launched local package. Use `ATLAS_MAP_EXPECT_ROUTES` for a JSON array of expected paths.
- `node scripts/replay-map-context.mjs <root> <full-commit-id>` samples historical changes in TypeScript projects under `src/`. It creates an isolated temporary Git repository with one modified source per change. It compares old and current declaration ranges, including warm and changed inputs. Results are line counts, not agent cost, defect counts or a full repository benchmark.

## Independent agent trials

For end-to-end trials, supply a `preparation` phase with the same fields as `cold` on every arm and task. Older three-phase trials report `includesPreparation: false`. Avoid counting any preparation interval twice. `paired` reports median and total baseline minus candidate cost per matched task. A positive token or time difference means a saving. Inspect `lostHiddenPass`, `critical`, `unknownReads` and each regression alongside cost. Counts come from the supplied observations. The scorer cannot infer tokens or missed defects from query latency.

Run `node --test scripts/score-map-trials.test.mjs` for the worked synthetic example. For collected trials use `node scripts/score-map-trials.mjs <path-to-json>`. The scorer only reads a supplied offline JSON array and writes aggregates and per-task comparisons to standard output. It does not collect data, start agents, enable hooks or validate claims about the environment. Keep real measurements outside the repository. Never supply source, file paths, user content, command output or credentials.

1. Prepare independent tasks including interface changes, retries, migrations, moved code and concurrent changes. Before the experiment, obtain independent review of affected files and tests, assign them numeric IDs, and prepare hidden checks. Do not select only recent edits with known savings. Use a task label and `reviewed:true` only with that evidence. The example uses simulated review solely to test the parser.
2. Compare the previous workflow (A), existing verified context with the synchronized instruction (B), and B with the mini map (C). For each task match revision, model, environment and budget. Randomize run order. Use independent sandbox and memory identifiers for every arm. Treat all identifiers as opaque labels. A distinct label by itself cannot establish isolation.
3. Use three phases per arm in order, cold, reopen and resume after compaction. Count only lines shown to the model. In each window supply a numeric segment ID for a stable file range with the same content and coordinates, inclusive first and last positions, and a reason. To represent moved lines, split on verified unchanged spans and project each span into its original coordinates. Use a new segment for changed text. Use `unknownReads` for unreadable events. Unknown events stay outside the denominator. The repeated-line ratio counts overlaps against the union of earlier displays across phases for the same arm. Repeated presentation of the same line in separate events counts each time.
4. Report total input tokens including the cached portion, cached tokens separately, elapsed and refresh time in milliseconds, and time to the first correct localization (null when absent). Summary localization uses the cold phase. The scorer compares per-task files and tests against the reviewed sets, reports failed checks separately from extra suggestions, and lists worse results in B versus A, C versus A and C versus B. Review nulls, missing events and each regression before drawing conclusions. A sample with missing review, incomplete observations, a stale fact or a critical regression cannot establish safe automation.
