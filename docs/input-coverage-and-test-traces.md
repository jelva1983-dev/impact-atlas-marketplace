# Input coverage and optional test-call evidence

Run `atlas_status` for the authorized project and chosen profile. On first indexing,
`atlas_refresh` and CLI `index` return `inputCoverage` using the full inventory
before receipt truncation. Status returns the same grouping. Check `byCause`,
`groups`, `otherGroups`, `otherInputs`, `byExtractor` and `failureExamples`.
Groups prioritize source and configuration and include a top-level area, format,
reason and example. They describe discovered inputs only. Ignored paths and
missing dependencies may be absent. A build or cache exclusion still has
unknown impact. Parser errors can overlap with other counts.

Status also returns a project overview. `projectCoverage.workspace` describes
visible inputs, including source formats, test filename candidates and roots
with known manifest files. `projectCoverage.index` describes a persisted
generation and its freshness, analyzer coverage, intentional exclusions and
unknown-impact inputs. The overview lists omitted groups.

## Diagnostics for a selected change

Run `atlas_impact` with an exact symbol in `paths` and
`workflow: {"kind":"files","inspect":"sites"}` to get file and line evidence
for open sites. Set `inspect` to `deep` for a bounded TypeScript resolution
pass or to trace supported Kotlin path values. Add up to eight exact indexed
paths in `inspectFiles` when you know a relevant helper outside the impact
page. For Kotlin, include the file that returns the request object if needed.
The CLI accepts the same options through
`atlas diagnose "src/service.ts#run" --files --inspect deep --inspect-file src/factory.ts`.

Read `siteAnalysis` alongside the normal impact files and test results. An
observed call records one imported test observation. A candidate from scoped
analysis needs verification before it can support a dependency claim. Kotlin
address candidates identify a source value. Confirm the transport and server
route with separate graph or source evidence. Source inspection leaves the
stored graph unchanged.

Each request covers up to 12 selected paths, with up to 12 additional
TypeScript source dependencies in deep mode. It admits up to 1 MiB per file
and 4 MiB of source altogether. The receipt gives the distinct source files
opened directly by the pass, omitted files from the selected impact page and
dependency candidates beyond the budget. Each page holds up to 96 sites. Pass
`nextSiteOffset` as `inspectSiteOffset` or `--inspect-site-offset` with
the same generation and options to read the next page. Use narrower selectors
if the report shows unexamined files.

An Android test with `httpContractTest: true` checks a path through a
substituted transport registered on the same client as the indexed HTTP
operation. The edge has static `may` evidence. A direct route selection
prioritizes those tests, while a downstream selection reports them as
contract checks. An imported test observation still describes only its run.

The inspection reports TypeScript syntax diagnostics with compiler codes
and exact positions. Missing workspace imports use the selected project's
module resolver. Other extractor issues identify the reporting extractor.
Use the project's compiler and tests to evaluate behavior and complete
diagnostics across the project.

For reached HTTP routes with fixed paths, use
`workflow: {"kind":"summary","incomingHttp":true}` to inspect indexed web
runtime call sites for possible callers outside the impact inventory.
`coverage.incomingHttp` reports matching method and path, source location,
and why the origin is unverified. It includes the number of unexamined files.
The selected route still needs an origin or runtime binding.

For Kotlin methods, impact and focused explanation can use explicit receiver
types from the current source, including parameters and typed properties.
A unique indexed class and method, the source location, and the receiver
annotation support a possible call. Runtime overrides require more evidence.

After a change, pass a saved `baselineGeneration` with the same locator.
Optionally supply `testResults: {generation, files: [{path, outcome}]}` on
the summary with actual runner outcomes for the current generation. Each
path must name an exact indexed test. The report counts selected tests that
were reported as passed, failed or skipped, and those still unreported.
The caller supplies the outcomes. Import a test trace separately for
observed call evidence.

## Benchmark the project workflow

After building the plugin, run
`node scripts/benchmark-project-workflow.mjs cases.json report.json`. The
manifest contains a `projects` array. Each entry supplies `name`, `root`,
`stateHome` and `tasks`. Set `postgresBaseline:true` when the selected index
uses the local baseline passed by `IMPACT_ATLAS_POSTGRES_BASELINE_JSON`.
Each task supplies `description`, `symbol`, `declaration`, `anchorTerms`,
`search`, `expectedFiles`, `expectedTests` and optional `negativeFiles` and
`incomingHttp`. All expected files and test files are relative to the project.
Choose expectations by reading source or checking a controlled fixture first.

The script opens the projects in order and reuses their compatible, fresh
indices. It compares a literal ripgrep search with the MCP workflow, records
time to status, description, file inventory and repeated inventory, and
counts source lines retained for review. When local Python has `tiktoken`
and `o200k_base` available, it also reports source and wire token counts.

## PostgreSQL connections

A project can declare connection roles in its root `package.json`.
The declaration refers to the source catalog root, the initial namespace,
and an environment variable name. Atlas uses the variable name from the
local driver declaration and never reads the connection string.

```json
{
  "impactAtlas": {
    "postgresConnections": [
      {
        "variable": "INVENTORY_URL",
        "profile": "node:development",
        "migrationRoot": "supabase",
        "defaultNamespace": "inventory"
      }
    ]
  }
}
```

Atlas uses a unique catalog for the declared root and links literal queries
on a local `pg.Client` or `pg.Pool` initialized with
`{ connectionString: process.env.INVENTORY_URL }`. An immutable local
alias or a zero-argument factory returning that client can establish the same
binding. Unknown connection overrides, shadowed, reassigned, or escaped
clients leave their binding open. The graph records the declared catalog
binding as conditional source evidence.

## Optional test traces

Indexing never runs tests. A trusted local runner can report directly observed
calls to the existing MCP connection. Only import traces from test runs you
trust and that passed. The client attests to the test execution. Atlas checks
the current generation, profile, test identity, exact source spans, call syntax
and executable bodies. It cannot authenticate the execution or infer production
coverage. Files outside the project are never opened by the MCP import.

Use `atlas_refresh` with `root`, the same `profiles` and `testTrace`, without
`mode` or `sourceLink`. The trace contains `generation`, `profile`, `testPath`,
`runId` and `calls`. Each pair has `site` and `target` objects with `path`,
`startLine`, `startColumn`, `endLine` and `endColumn`. Coordinates are
one-based UTF-16 positions with an exclusive end. Paths are workspace-relative.
The site needs a unique indexed call or member-call signature reference.
Where no such anchor exists, the optional `owner` span must match the nearest
indexed function or method whose body contains the exact call. Profile guards
and ambiguous anchors block this fallback. The target requires a unique
indexed function or method declaration. The Vitest option `sites` restricts
instrumentation to a list of exact source spans.
Ungrounded or ambiguous input rejects the whole run. JavaScript and TypeScript
have source syntax validators. Other languages require equivalent validators.

Reusing the same generation, profile, test and run ID replaces the prior report.
To withdraw it explicitly, send the same identifiers with `calls: []`.
Limits are 256 pairs per request, 128 source files, 2 MiB of source per file,
16 MiB per request and 4,096 pairs or 2 MiB of JSON per generation.
SQLite schema 8 stores observations separately. They survive reconnects,
become inactive on stale sources and do not carry over to another generation.

Check `testObservations` in status. In `atlas_impact` files mode,
`graphCoverage.observedCalls` counts distinct site/profile/target pairs touching
the selected symbols and includes up to three examples. Static candidates,
unresolved totals and production reachability are evaluated independently.
In `atlas_path`, request `allowedRelations: ["observed_call"]` to see a
direct runtime edge. Its confidence is `observed`. Its static path certainty
is at most `may`.

## Collecting from Vitest

Only run this in a trusted test environment. Build Atlas first. Load its
`dist/adapters/testing/vitest-trace.js` module in the local runner. Obtain
the fresh `AtlasIndex` for the exact root and profile from
`LocalAtlasDaemon.readLatestCurrent(root, profiles)` with a read-only
`SqliteAtlasStore` for that project's state database. Supply the Vite plugin
in a single isolated Vitest project and select the one test file.

```js
const plugin = vitestTracePlugin(index, {
  profile, testPath, runId, callerPaths, targetPaths, output
})
const runner = await startVitest('test', [testPath], {
  root, config: false, run: true, watch: false, maxWorkers: 1, include: [testPath]
}, {plugins: [plugin]})
await runner.close()
```

Use the project's normal trusted configuration if aliases or setup are needed.
`output` must be a new absolute path outside the source tree. After a successful
test process exit, pass the JSON contents as `testTrace`. The plugin checks
the hashes of transformed inputs and registers original function identities.
It observes calls in the selected suite's hook window. The plugin emits no
report when there are no eligible hits and warns with `no_observations`.
Keep previous evidence in this case. Never submit a synthetic empty trace.
Use separate output files per run.

The collector supports named top-level and function-body declarations, simple object literal
methods, function-valued properties, and ordinary class instance methods.
It can trace direct calls and simple member access with an optional receiver.
Computed names, optional methods, dynamically replaced implementations and
unindexed callbacks may be missed. Instrumentation changes the execution
environment. Run the normal tests separately and compare the results.

## Reading coverage since 0.5.0

Inspect `inputCoverage.stages` for a mutually exclusive breakdown of the
skipped inventory. A migration with no remaining object evidence may have
been scanned completely or partially. Both retain unknown impact. A
standalone SQL declaration also leaves unrelated statements open. Generated
and dependency paths stay visible. A historical JVM copy below an evidence
snapshot's before, after, archive or snapshot subtree stays outside the active
JVM resolver. Check the actual Gradle source sets before excluding it from a review.

The script scanner only reads admitted UTF-8 files. It recognizes direct
file literals, selected Python imports, Gradle includes, Android manifest
component and resource names, and workflow references. It emits possible
edges only. Limits are 512 files, 512 KiB per file, 8 MiB total, 128 targets
per file and 4,096 edges. The scanner skips long lines, expressions and
ambiguous destinations. It never evaluates scripts or expands XML entities.

The JVM traversal caps an individual window at 200,000 nodes, resets at
class member functions and stops at 600,000 nodes overall. Parser retries
preserve offsets. Kotlin resolution still lacks compiler classpath and dispatch proof.

Diagnostic examples include lines when available. `candidatePath` and
`candidateLine` point to lexical leads in the same migration directory.
The history scan reads at most 32 MiB, 2 MiB per file, 1,500 migrations and
128 pending failures. Verify branch conditions, versions, search paths and
the real deployment history. A generated constraint name can identify
a candidate without enough evidence to rename or drop it in the model.

`relations` is available only for reconciled producer totals. Each reason
counts attempts. One source line can contribute to several producers, and a
possible edge can still have an open runtime target. Check the remaining
count after the first 40 reasons. `miniMap.inputGaps` covers the target and
reported paths with eight local examples. The workspace total and truncation
flag still apply. The selected profile and overlay must match the change.

## Inspecting unresolved dependencies and indexed functions since 0.6.0

Start with compact `atlas_status` on the exact authorized root. Check the
worktree, profiles, compatibility, freshness and snapshot. An installed plugin
and the server in memory can differ. The new extractor and graph identities
require a fresh generation in separate state for a comparison.

### Unresolved attempts

Request `relationPage` on `atlas_status` with that snapshot. For example,

~~~json
{"compact":true,"root":"<authorized root>","relationPage":{"snapshotId":"<id>","path":"src/service.ts","offset":0,"limit":16}}
~~~

Filter by exact repo-relative path, reason code or caller entity id. The CLI
equivalent is `atlas sites <id> 0 --file src/service.ts`. Preserve the same
snapshot and filters and use nextOffset until null. A stale snapshot requires
a new status check. Use column when present. Source coordinates are one-based.
No source text, SQL literals or argument values are included in site rows.
Anonymous summaries keep their existing bounds and format. The separate
local inventory is emitted only with diagnostics enabled and admits at most
100,000 rows and 20 MiB of row data. A file can retain at most 4,096 syntax
locations outside unsupported calls. Unknown paths or missing locations
contribute to the global unlocated total. A filtered page cannot count those
by file. Several attempts can come from the same line.

Use callerId and up to eight candidateIds with explain or path on the same
generation. A partial set is a lead. A package or runtime target does not
prove execution inside a particular application function. For a database
object or file-level construct there may be no executable caller. The block
field, when available, describes why the checker stopped. Candidate ids may
be empty when there is no supportable target. Unknown runtime dispatch, open
arguments and conditional statements remain open. Local gaps in the mini map
include attempts along the selected paths. Use the site page to continue
beyond its eight examples.

### Function inventory

Use `functionPage` with snapshotId, optional exact path, offset and limit.
The CLI equivalent is `atlas functions <id> 0 --file src/service.ts`.
Both inventories default to 16 entries per page and accept limits 1 to 50
over MCP. Request one inventory at a time. Function pages count indexed
function and method symbols, including recognized arrow bindings and JVM
declarations. Overloads can share a symbol. Anonymous expressions without
a symbol, scripts with no supported extractor and dynamic code can be absent.
The inventory counts incoming and outgoing graph edges separately for
confirmed and possible calls. locatedOpen counts only rows with a matching
caller id. No incoming calls does not establish that a function is unused.
Inspect the entry point, use atlas_impact to select consumers and tests and
verify the exact source before editing.

### Interpreting changes

A direct callback must be passed to a local helper whose parameter uses
can be enumerated. Forwarding, reassignment, missing arguments or ambiguous
returns leave that proof open. Factory and parameter traversal is bounded.
Only a common eligible target can close a static dependency attempt. The
resulting edge remains a possible call. Compare old and new multisets of
sites on identical inputs. Count newly covered attempts, newly introduced
gaps, changed reasons and new call evidence separately. A net delta cannot
by itself prove improved accuracy or reduction in software defects.

## Reviewing locations in 0.7.0

For each uncertain Supabase reference, follow callerId and candidateIds
inside the same generation. A unique symbol can own a query. Ambiguous
owner names fall back to the file module when available. The block prefix
identifies the owner as symbol, module or unattributed. The suffix records
catalog_candidates, partial_candidates (over eight) or no_catalog_candidate.
Count distinct catalog objects separately from graph edges. A possible
reference remains in the unresolved total even when it has a single target.

Review inputCoverage.migrationReview for up to 32 located PostgreSQL
reports. Each has a code, path, line and review hint. A candidatePath and
candidateLine point to evidence worth inspecting. Follow any additional
locations counted in additionalMigrationLocations. A generated constraint,
conditional statement or dynamic owner change needs independent evidence.

Measure progress by comparing the same input manifest, profiles, revision
and baseline. Match every old site by producer, reason and source position
with multiplicity. Inspect new sites, changed reasons and new call evidence
separately. A possible static call does not prove which function ran.
