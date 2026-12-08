# Selected-site diagnostics

Start with `atlas_status` on the exact authorized Git root and profile. Use
`atlas_impact` with an exact indexed locator and a fresh compatible generation.

For file and line evidence in the current impact page, pass these arguments
with the canonical root:

```json
{
  "paths": ["src/service.ts#run"],
  "workflow": {"kind": "files", "inspect": "sites"}
}
```

For scoped TypeScript resolution or supported Kotlin path-value tracing, set
`inspect` to `deep`. Add exact indexed helper paths in `inspectFiles` when a
relevant factory, request builder, or other helper is outside the impact page.

```json
{
  "paths": ["src/service.ts#run"],
  "workflow": {
    "kind": "files",
    "inspect": "deep",
    "inspectFiles": ["src/factory.ts"]
  }
}
```

Read `siteAnalysis` together with the affected files and tests. Follow
`impact.page.nextCursor` for additional impact files. For more sites on the
same impact page, pass `siteAnalysis.nextSiteOffset` back as
`workflow.inspectSiteOffset` with the same generation, locator, cursor, and
inspection options. Check omitted files and source-budget markers. Narrow the
locator when the current request has unexamined files.

A candidate from scoped analysis needs graph or source confirmation before
it supports a dependency claim. For an Android address, verify the transport
call and server route. An `httpContractTest` verifies a source contract through
a substituted transport. `direct_http_contract` prioritizes those tests for
a direct route selection. A trusted test observation describes the execution
on its recorded revision and configuration. Cite it only within that scope.
