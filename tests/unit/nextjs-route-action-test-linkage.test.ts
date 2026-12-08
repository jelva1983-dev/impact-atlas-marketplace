import { describe, expect, it } from "vitest";

import {
  analyzeNextjsRouteActionTestLinkage,
  contributeNextjsRouteActionTestLinkage,
  type NextjsLinkageSource,
  type NextjsRouteActionTestInput
} from "../../src/adapters/nextjs/index.js";
import type {
  SupabaseApplicationCallFact,
  SupabaseApplicationLinkageResult
} from "../../src/adapters/database/postgresql/supabase-js-application-linkage-types.js";
import {
  moduleKey,
  symbolKey,
  testKey
} from "../../src/core/application/graph-keys.js";
import type { DatabaseWorkspaceContext } from
  "../../src/core/database/database-ir.js";
import { parseProfiles, type AnalysisProfile } from
  "../../src/core/domain/index.js";
import {
  InMemoryGraphBuilder
} from "../../src/core/graph/in-memory-graph.js";
import { sha256, stableId } from
  "../../src/core/infrastructure/hash.js";
import type { GitWorkspaceSnapshot } from
  "../../src/core/workspace/git-workspace.js";

const generatedAt = "2026-07-29T09:00:00.000Z";
const profiles = parseProfiles(["node:test", "edge:test"]);
const workspace: DatabaseWorkspaceContext = {
  kind: "workspace",
  projectId: "fixture-project",
  revision: "fixture-revision",
  worktreeId: "fixture-worktree",
  overlayId: "fixture-overlay",
  profiles: profiles.map((profile) => profile.id)
};

function source(path: string, content: string): NextjsLinkageSource {
  return { path, content, contentHash: sha256(content) };
}

function packageSources(
  declared = "^15.2.0",
  locked = "15.2.4"
): readonly NextjsLinkageSource[] {
  return [
    source("package.json", JSON.stringify({
      dependencies: { next: declared },
      devDependencies: { vitest: "^3.2.0" }
    })),
    source("package-lock.json", JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { next: declared } },
        "node_modules/next": { version: locked },
        "node_modules/vitest": { version: "3.2.4" }
      }
    }))
  ];
}

function graphEvidence(profile: AnalysisProfile) {
  return [{
    kind: "resolved" as const,
    confidence: "confirmed" as const,
    extractorId: "typescript",
    extractorVersion: "1",
    revision: workspace.revision,
    profile: profile.id,
    provenance: "static_source" as const,
    validFrom: generatedAt,
    stale: false
  }];
}

function call(
  callId: string,
  path: string,
  ownerName: string,
  profileId = "node:test",
  confidence: "confirmed" | "may" = "confirmed"
): SupabaseApplicationCallFact {
  return {
    callId,
    clientId: "client",
    moduleId: "module",
    path,
    ownerSymbolId: stableId(
      "supabase-symbol",
      `${path}\u0000${ownerName}`
    ),
    profileId,
    apiName: "from",
    operation: "read",
    readBack: false,
    authEvidence: "none",
    derivedContext: "server_public",
    location: {
      path,
      startLine: 2,
      startColumn: 3,
      endLine: 2,
      endColumn: 30
    },
    target: {
      objectId: "dbobject:documents",
      candidateObjectIds: ["dbobject:documents"],
      objectKind: "table",
      confidence
    },
    dependencyObjectIds: ["dbobject:organizations"],
    controls: {
      securityAnalysisId: "security-analysis",
      capabilityIds: ["row_level_security"],
      findingIds: ["finding:policy"],
      complete: confidence === "confirmed"
    },
    sourceIntentOnly: true
  };
}

function supabase(
  calls: readonly SupabaseApplicationCallFact[] = []
): SupabaseApplicationLinkageResult {
  return {
    formatVersion: 1,
    analysisId: "supabase-analysis",
    analysisHash: "supabase-hash",
    generatedAt,
    sourceKind: "source_intent",
    limitation:
      "Static application source intent only; not runtime authentication, deployed credentials, request execution, RLS authorization, reachability, or production access.",
    identity: {
      workspace,
      catalogId: "catalog",
      catalogContentId: "catalog-content",
      securityAnalysisId: "security-analysis",
      extractorId: "supabase-js-application-linkage",
      extractorVersion: "0.1.0"
    },
    coverage: [],
    clients: [],
    databaseReferences: [],
    calls,
    diagnostics: [],
    truncated: false,
    analyzedWork: 1,
    conclusion: calls.length === 0 ? "no_supported_calls" : "linked"
  };
}

function input(
  sources: readonly NextjsLinkageSource[],
  builder = new InMemoryGraphBuilder("nextjs-fixture"),
  calls: readonly SupabaseApplicationCallFact[] = []
): NextjsRouteActionTestInput {
  return {
    workspace,
    profiles,
    sources,
    typescriptGraph: builder.build(),
    supabaseApplication: supabase(calls)
  };
}

describe("Next.js route, action, Supabase, and test linkage", () => {
  it("extracts exact App Router methods and conservative templates", () => {
    const sources = [
      ...packageSources(),
      source(
        "app/(marketing)/api/users/[id]/route.ts",
        [
          'export const runtime = "edge";',
          "async function readUser() { return new Response(); }",
          "export { readUser as GET };",
          "export async function POST() { return new Response(); }",
          "export async function PUT() { return new Response(); }",
          "export const PATCH = async () => new Response();",
          "export async function DELETE() { return new Response(); }",
          "export default async function defaultHandler() { return new Response(); }",
          "const localOnly = async () => new Response();"
        ].join("\n")
      ),
      source(
        "src/app/files/[...parts]/route.js",
        "export async function HEAD() { return new Response(); }\n"
      ),
      source(
        "app/docs/[[...slug]]/route.ts",
        "export async function OPTIONS() { return new Response(); }\n"
      ),
      source(
        "app/_private/route.ts",
        "export async function GET() { return new Response(); }\n"
      ),
      source(
        "app/@modal/route.ts",
        "export async function GET() { return new Response(); }\n"
      ),
      source(
        "app/(.)intercepted/route.ts",
        "export async function GET() { return new Response(); }\n"
      ),
      source(
        "app/api/mutated/route.ts",
        [
          "export let GET = async () => new Response();",
          "GET = async () => new Response();"
        ].join("\n")
      )
    ];

    const result = analyzeNextjsRouteActionTestLinkage(input(sources));

    expect(result.projects).toEqual([{
      projectId: "root:next",
      root: "",
      packageFamily: "next",
      packageMajor: 15,
      packageVersionStatus: "known",
      appRoots: ["app", "src/app"],
      routeConfigStatus: "default_only"
    }]);
    expect(result.routeMethods.map((entry) => [
      entry.method,
      entry.internalTemplate,
      entry.runtime
    ])).toEqual(expect.arrayContaining([
      ["GET", "/api/users/[id]", "edge"],
      ["POST", "/api/users/[id]", "edge"],
      ["PUT", "/api/users/[id]", "edge"],
      ["PATCH", "/api/users/[id]", "edge"],
      ["DELETE", "/api/users/[id]", "edge"],
      ["OPTIONS", "/docs/[[...slug]]", "unknown"],
      ["HEAD", "/files/[...parts]", "unknown"]
    ]));
    expect(result.routeMethods).toHaveLength(7);
    expect(result.diagnostics.map((entry) => entry.reasonCode)).toEqual(
      expect.arrayContaining([
        "PRIVATE_SEGMENT",
        "PARALLEL_SEGMENT",
        "INTERCEPTING_SEGMENT",
        "ROUTE_METHOD_MUTATED"
      ])
    );
    expect(result.coverage.find((entry) =>
      entry.capabilityId === "route_files_templates_methods_runtime"
    )?.status).toBe("partial");
    expect(result.conclusion).toBe("withheld");
  });

  it("requires exact async Server Action directives and preserves aliases", () => {
    const sources = [
      ...packageSources(),
      source(
        "app/actions.ts",
        [
          '"use server";',
          "export async function save() { return 1; }",
          "export function rejected() { return 2; }",
          "export let changed = async () => 4;",
          "changed = async () => 5;",
          "async function localOnly() { return 3; }",
          'const text = "use server";'
        ].join("\n")
      ),
      source(
        "app/update.ts",
        [
          "export async function update() {",
          '  "use server";',
          "  return 1;",
          "}",
          "export async function notAnAction() {",
          "  const marker = \"use server\";",
          "  return marker;",
          "}"
        ].join("\n")
      ),
      source(
        "app/component.tsx",
        [
          "export function Component() {",
          "  async function submit() {",
          '    "use server";',
          "  }",
          "  return submit;",
          "}"
        ].join("\n")
      ),
      source(
        "app/barrel.ts",
        'export { save as persist } from "./actions.js";\n'
      )
    ];

    const result = analyzeNextjsRouteActionTestLinkage(input(sources));
    const byName = new Map(result.serverActions.map((entry) => [
      entry.symbolName, entry
    ]));

    expect([...byName.keys()].sort()).toEqual(["save", "submit", "update"]);
    expect(byName.get("save")?.exportNames).toEqual(["persist", "save"]);
    expect(byName.get("save")?.directiveScope).toBe("file");
    expect(byName.get("update")?.directiveScope).toBe("function");
    expect(byName.get("submit")?.inline).toBe(true);
    expect(result.diagnostics.some((entry) =>
      entry.reasonCode === "SERVER_ACTION_NOT_ASYNC"
    )).toBe(true);
    expect(result.diagnostics.some((entry) =>
      entry.reasonCode === "SERVER_ACTION_MUTATED"
    )).toBe(true);
  });

  it("keeps nested project ownership and version uncertainty distinct", () => {
    const sources = [
      ...packageSources(),
      source(
        "apps/admin/package.json",
        JSON.stringify({ dependencies: { next: "^16.1.0" } })
      ),
      source(
        "apps/admin/package-lock.json",
        JSON.stringify({
          lockfileVersion: 3,
          packages: { "node_modules/next": { version: "16.1.2" } }
        })
      ),
      source(
        "app/root-action.ts",
        '"use server";\nexport async function rootAction() {}\n'
      ),
      source(
        "apps/admin/app/admin-action.ts",
        '"use server";\nexport async function adminAction() {}\n'
      )
    ];
    const result = analyzeNextjsRouteActionTestLinkage(input(sources));
    const actionProjects = new Map(result.serverActions.map((entry) => [
      entry.symbolName, entry.projectId
    ]));
    const conflicting = analyzeNextjsRouteActionTestLinkage(input([
      ...packageSources("^15.0.0", "14.2.0"),
      source("app/api/conflict/route.ts", "export async function GET() {}\n")
    ]));
    const unknown = analyzeNextjsRouteActionTestLinkage(input([
      source(
        "package.json",
        JSON.stringify({ dependencies: { next: "^15.0.0" } })
      ),
      source(
        "package-lock.json",
        JSON.stringify({ lockfileVersion: 3, packages: {} })
      ),
      source("app/api/unknown/route.ts", "export async function GET() {}\n")
    ]));

    expect(result.projects.map((project) => [
      project.projectId, project.packageMajor
    ])).toEqual([
      ["apps/admin:next", 16],
      ["root:next", 15]
    ]);
    expect(result.serverActions).toHaveLength(2);
    expect(actionProjects.get("rootAction")).toBe("root:next");
    expect(actionProjects.get("adminAction")).toBe("apps/admin:next");
    expect(conflicting.projects[0]?.packageVersionStatus).toBe("conflicting");
    expect(conflicting.routeMethods).toHaveLength(0);
    expect(unknown.projects[0]?.packageVersionStatus).toBe("unknown");
    expect(unknown.routeMethods).toHaveLength(0);
  });

  it("rejects conflicting client/server directives", () => {
    const result = analyzeNextjsRouteActionTestLinkage(input([
      ...packageSources(),
      source(
        "app/conflict.ts",
        [
          '"use client";',
          '"use server";',
          "export async function impossibleAction() {}"
        ].join("\n")
      )
    ]));

    expect(result.serverActions).toHaveLength(0);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "NEXTJS_DIRECTIVE_CONFLICT",
        reasonCode: "CONFLICTING_SERVER_CLIENT_DIRECTIVES",
        severity: "error"
      })
    ]));
  });

  it("links bounded current call paths and direct tests without claiming coverage",
    () => {
      const routePath = "app/api/documents/[id]/route.ts";
      const actionPath = "app/actions.ts";
      const helperPath = "src/load-documents.ts";
      const testPathValue = "tests/documents.test.ts";
      const sources = [
        ...packageSources(),
        source(
          routePath,
          [
            'import { loadDocuments } from "../../../src/load-documents.js";',
            "export async function GET() { return loadDocuments(); }"
          ].join("\n")
        ),
        source(
          actionPath,
          [
            '"use server";',
            'import { loadDocuments } from "../src/load-documents.js";',
            "export async function saveDocument() { return loadDocuments(); }"
          ].join("\n")
        ),
        source(
          helperPath,
          "export async function loadDocuments() { return []; }\n"
        ),
        source(
          testPathValue,
          [
            `import { GET } from "../${routePath}";`,
            `import { saveDocument } from "../${actionPath}";`,
            `import { loadDocuments } from "../${helperPath}";`,
            'it("SECRET_TEST_TITLE", async () => {',
            "  await GET();",
            "  await saveDocument();",
            "  await loadDocuments();",
            '  await fetch("/api/documents/42", { method: "GET", body: "SECRET_PAYLOAD" });',
            '  await fetch("https://example.test/api/documents/42");',
            "});"
          ].join("\n")
        )
      ];
      const builder = new InMemoryGraphBuilder("nextjs-fixture");
      const route = builder.addEntity({
        key: symbolKey(workspace.projectId, routePath, "GET"),
        kind: "symbol",
        name: "GET",
        attributes: { path: routePath }
      });
      const action = builder.addEntity({
        key: symbolKey(workspace.projectId, actionPath, "saveDocument"),
        kind: "symbol",
        name: "saveDocument",
        attributes: { path: actionPath }
      });
      const helper = builder.addEntity({
        key: symbolKey(workspace.projectId, helperPath, "loadDocuments"),
        kind: "symbol",
        name: "loadDocuments",
        attributes: { path: helperPath }
      });
      const test = builder.addEntity({
        key: testKey(workspace.projectId, testPathValue),
        kind: "test",
        name: testPathValue,
        attributes: { path: testPathValue }
      });
      builder.addEntity({
        key: moduleKey(workspace.projectId, actionPath),
        kind: "module",
        name: actionPath,
        attributes: { path: actionPath }
      });
      builder.addEdge({
        source: route.id,
        target: helper.id,
        relation: "calls",
        evidence: graphEvidence(profiles[0] as AnalysisProfile)
      });
      builder.addEdge({
        source: action.id,
        target: helper.id,
        relation: "calls",
        evidence: graphEvidence(profiles[0] as AnalysisProfile)
      });
      builder.addEdge({
        source: test.id,
        target: route.id,
        relation: "calls",
        evidence: graphEvidence(profiles[0] as AnalysisProfile)
      });
      builder.addEdge({
        source: test.id,
        target: action.id,
        relation: "calls",
        evidence: graphEvidence(profiles[0] as AnalysisProfile)
      });
      builder.addEdge({
        source: test.id,
        target: helper.id,
        relation: "calls",
        evidence: graphEvidence(profiles[0] as AnalysisProfile)
      });
      const databaseCall = {
        ...call("call:documents", helperPath, "loadDocuments"),
        databaseReferenceId: "ref:documents"
      };
      const callWithIncompleteControls = {
        ...databaseCall,
        controls: { ...databaseCall.controls, complete: false }
      };
      const analyzerInput = input(sources, builder, [callWithIncompleteControls]);
      const result = analyzeNextjsRouteActionTestLinkage(analyzerInput);

      expect(result.entrySupabaseLinks).toHaveLength(2);
      expect(result.entrySupabaseLinks.every((link) =>
        link.confidence === "may" && link.pathConfidence === "confirmed" &&
        link.callPathDepth === 1 &&
        link.dependencyObjectIds.includes("dbobject:organizations") &&
        link.securityControlIds.includes("row_level_security") &&
        link.securityControlIds.includes("finding:policy")
      )).toBe(true);
      expect(result.directTestLinks.map((link) => link.kind)).toEqual(
        expect.arrayContaining([
          "direct_import",
          "direct_invocation",
          "literal_request",
          "path_symbol"
        ])
      );
      expect(result.directTestLinks.filter((link) =>
        link.kind === "literal_request"
      )).toHaveLength(1);
      expect(result.limitation).toContain("not deployment");
      expect(result.limitation).toContain("test sufficiency");

      builder.addEntity({
        key: [
          workspace.projectId,
          "query",
          databaseCall.databaseReferenceId ?? databaseCall.callId,
          databaseCall.profileId
        ].join(":"),
        kind: "query",
        name: databaseCall.callId,
        attributes: { profileId: databaseCall.profileId }
      });
      const gitWorkspace = {
        identity: {
          ...workspace,
          stagedOverlayId: "staged",
          unstagedOverlayId: "unstaged",
          root: "C:/fixture",
          generatedAt
        },
        inputs: [],
        excludedInputs: [],
        status: []
      } as unknown as GitWorkspaceSnapshot;
      const contribution = contributeNextjsRouteActionTestLinkage(
        builder,
        gitWorkspace,
        profiles,
        result
      );
      const graph = builder.build();

      expect(contribution.linkedSupabasePaths).toBe(2);
      expect(contribution.relationDiagnostics.some((item) =>
        item.primaryReason === "NEXT_SUPABASE_CONFIDENCE_NOT_CONFIRMED"
      )).toBe(false);
      expect(contribution.linkedTests).toBeGreaterThanOrEqual(4);
      expect(graph.entities.some((entity) => entity.kind === "route")).toBe(true);
      expect(graph.entities.some((entity) =>
        entity.kind === "api_operation"
      )).toBe(true);
      expect(graph.edges.some((edge) =>
        edge.relation === "calls" &&
        edge.evidence[0]?.detail?.includes("current TypeScript call path")
      )).toBe(true);
      expect(graph.edges.some((edge) =>
        edge.relation === "calls" &&
        edge.evidence[0]?.detail?.includes("dispatch invokes this exact")
      )).toBe(true);
      expect(graph.edges.some((edge) =>
        edge.relation === "tests" &&
        edge.evidence[0]?.detail?.includes("not test sufficiency")
      )).toBe(true);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("SECRET_TEST_TITLE");
      expect(serialized).not.toContain("SECRET_PAYLOAD");
      expect(serialized).not.toContain("https://example.test");
    });

  it("keeps exact import linkage scoped to the imported export", () => {
    const routeA = "app/api/a/route.ts";
    const routeB = "app/api/b/route.ts";
    const testPathValue = "tests/a.test.ts";
    const sources = [
      ...packageSources(),
      source(routeA, "export async function GET() {}\n"),
      source(routeB, "export async function GET() {}\n"),
      source(
        testPathValue,
        `import { GET } from "../${routeA}";\nvoid GET;\n`
      )
    ];
    const result = analyzeNextjsRouteActionTestLinkage(input(sources));
    const imported = result.directTestLinks.filter((link) =>
      link.kind === "direct_import"
    );

    expect(imported).toHaveLength(1);
    const entry = result.routeMethods.find((item) =>
      item.entryId === imported[0]?.entryId
    );
    expect(entry?.path).toBe(routeA);
  });

  it("does not promote stale, possible, mismatched, dynamic, or shadowed tests",
    () => {
      const routePath = "app/api/items/[id]/route.ts";
      const helperPath = "src/items.ts";
      const testPathValue = "tests/items.test.ts";
      const sources = [
        ...packageSources(),
        source(
          routePath,
          [
            'import { items } from "../../../src/items.js";',
            "export async function GET() { return items(); }"
          ].join("\n")
        ),
        source(helperPath, "export async function items() { return []; }\n"),
        source(
          testPathValue,
          [
            'const fetch = async (..._args: unknown[]) => undefined;',
            'const dynamic = "/api/items/42";',
            'void fetch("/api/items/42", { method: "GET" });',
            'void globalThis.fetch("/api/items/42", { method: "POST" });',
            "void globalThis.fetch(dynamic);",
            'void globalThis.fetch("https://example.test/api/items/42");'
          ].join("\n")
        )
      ];
      const builder = new InMemoryGraphBuilder("nextjs-fixture");
      const route = builder.addEntity({
        key: symbolKey(workspace.projectId, routePath, "GET"),
        kind: "symbol",
        name: "GET",
        attributes: { path: routePath }
      });
      const helper = builder.addEntity({
        key: symbolKey(workspace.projectId, helperPath, "items"),
        kind: "symbol",
        name: "items",
        attributes: { path: helperPath }
      });
      const test = builder.addEntity({
        key: testKey(workspace.projectId, testPathValue),
        kind: "test",
        name: testPathValue,
        attributes: { path: testPathValue }
      });
      builder.addEdge({
        source: route.id,
        target: helper.id,
        relation: "calls",
        evidence: graphEvidence(profiles[0] as AnalysisProfile)
      });
      builder.addEdge({
        source: test.id,
        target: route.id,
        relation: "calls",
        evidence: [{
          kind: "resolved",
          confidence: "confirmed",
          extractorId: "typescript",
          extractorVersion: "1",
          revision: workspace.revision,
          profile: "node:test",
          provenance: "static_source",
          validFrom: generatedAt,
          stale: true
        }]
      });
      builder.addEdge({
        source: test.id,
        target: helper.id,
        relation: "calls",
        evidence: [{
          kind: "inferred",
          confidence: "may",
          extractorId: "typescript",
          extractorVersion: "1",
          revision: workspace.revision,
          profile: "node:test",
          provenance: "static_source",
          validFrom: generatedAt,
          stale: false
        }]
      });
      const result = analyzeNextjsRouteActionTestLinkage(input(
        sources,
        builder,
        [call("call:items", helperPath, "items", "node:test", "may")]
      ));

      expect(result.entrySupabaseLinks).toHaveLength(1);
      expect(result.entrySupabaseLinks[0]?.confidence).toBe("may");
      expect(result.entrySupabaseLinks[0]?.pathConfidence).toBe("confirmed");
      expect(result.directTestLinks).toHaveLength(0);
      expect(result.coverage.find((entry) =>
        entry.capabilityId === "entry_point_supabase_linkage"
      )?.status).toBe("partial");
      expect(result.conclusion).toBe("withheld");
    });

  it("makes uncertainty and exhausted bounds explicit", () => {
    const sources = [
      ...packageSources(),
      source("app/api/a/route.ts", "export async function GET() {}\n"),
      source("src/app/api/b/route.ts", "export async function GET() {}\n")
    ];
    const result = analyzeNextjsRouteActionTestLinkage({
      ...input(sources),
      limits: { maxAppRoots: 1 }
    });
    const unknown = analyzeNextjsRouteActionTestLinkage(input([
      ...packageSources("^17.0.0", "17.0.1"),
      source("app/api/a/route.ts", "export async function GET() {}\n")
    ]));

    expect(result.truncated).toBe(true);
    expect(result.projects[0]?.appRoots).toHaveLength(1);
    expect(result.routeMethods).toHaveLength(1);
    expect(result.coverage.find((entry) =>
      entry.capabilityId === "project_app_roots"
    )).toMatchObject({
      status: "failed",
      reasonCode: "APP_ROOT_BOUND_EXHAUSTED"
    });
    expect(unknown.projects[0]?.packageVersionStatus).toBe("unsupported");
    expect(unknown.routeMethods).toHaveLength(0);
    expect(unknown.conclusion).toBe("withheld");
  });

  it("is deterministic, deeply immutable, and rejects identity drift", () => {
    const sources = [
      ...packageSources(),
      source("app/api/a/route.ts", "export async function GET() {}\n")
    ];
    const first = analyzeNextjsRouteActionTestLinkage(input(sources));
    const second = analyzeNextjsRouteActionTestLinkage(input(
      [...sources].reverse()
    ));

    expect(second.analysisHash).toBe(first.analysisHash);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.routeMethods)).toBe(true);
    expect(Object.isFrozen(first.routeMethods[0])).toBe(true);
    const sourceBounded = analyzeNextjsRouteActionTestLinkage({
      ...input(sources),
      limits: { maxSources: 1 }
    });
    expect(sourceBounded.truncated).toBe(true);
    expect(sourceBounded.conclusion).toBe("withheld");
    expect(sourceBounded.coverage.every((entry) =>
      entry.status === "failed"
    )).toBe(true);
    expect(() => analyzeNextjsRouteActionTestLinkage({
      ...input(sources),
      workspace: { ...workspace, revision: "other-revision" }
    })).toThrow("does not match");
    expect(() => analyzeNextjsRouteActionTestLinkage(input([
      { ...sources[0] as NextjsLinkageSource, contentHash: "0".repeat(64) },
      ...sources.slice(1)
    ]))).toThrow("exact content hashes");
  });
});
