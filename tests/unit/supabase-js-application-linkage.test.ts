import {beginSites, finishSites, sitePage} from "../../src/core/application/relation-sites.js";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeSupabaseJsApplicationLinkage,
  projectSupabaseApplicationDatabaseReferences,
  type SupabaseApplicationModuleResolution,
  type SupabaseApplicationSource
} from "../../src/adapters/database/postgresql/supabase-js-application-linkage.js";
import { SUPABASE_JS_APPLICATION_LINKAGE_VERSION } from
  "../../src/adapters/database/postgresql/supabase-js-application-linkage-types.js";
import {
  analyzeSupabaseSourceSecurity
} from "../../src/adapters/database/postgresql/supabase-source-security-analyzer.js";
import {
  discoverSupabaseProjects,
  reduceSupabaseSourceIntent
} from "../../src/adapters/database/index.js";
import {
  contributeApplicationDatabaseReferences
} from "../../src/core/application/application-database-reference-contributor.js";
import {
  contributeDatabaseCatalogs
} from "../../src/core/application/database-graph-contributor.js";
import {
  moduleKey,
  symbolKey
} from "../../src/core/application/graph-keys.js";
import { InMemoryGraphBuilder } from "../../src/core/graph/in-memory-graph.js";
import type { AnalysisProfile } from "../../src/core/domain/index.js";
import type { GitWorkspaceSnapshot } from
  "../../src/core/workspace/git-workspace.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const directories: string[] = [];
const GENERATED_AT = "2026-07-29T15:00:00.000Z";
const PROFILES = [
  {
    id: "browser:test",
    target: "browser",
    mode: "test"
  },
  {
    id: "node:test",
    target: "node",
    mode: "test"
  },
  {
    id: "edge:test",
    target: "edge",
    mode: "test"
  }
] as const;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function file(
  root: string,
  relativePath: string,
  content: string
) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
  return {
    path: relativePath,
    absolutePath,
    contentHash: hash(content),
    state: "present"
  } as const;
}

function source(pathValue: string, content: string): SupabaseApplicationSource {
  return { path: pathValue, content, contentHash: hash(content) };
}

function packageSources(
  versions: Partial<Record<
    "@supabase/supabase-js" |
    "@supabase/ssr" |
    "@supabase/auth-helpers-nextjs",
    readonly string[]
  >> = { "@supabase/supabase-js": ["2.57.0"] }
): readonly SupabaseApplicationSource[] {
  const dependencies = Object.fromEntries(
    Object.entries(versions).map(([name, values]) => [
      name,
      `^${values?.[0] ?? "0.0.0"}`
    ])
  );
  const packages = Object.fromEntries(
    Object.entries(versions).map(([name, values]) => [
      `node_modules/${name}`,
      { version: values?.at(-1) ?? "0.0.0" }
    ])
  );
  return [
    source("package.json", JSON.stringify({ dependencies })),
    source("package-lock.json", JSON.stringify({
      lockfileVersion: 3,
      packages
    }))
  ];
}

function databaseFixture(
  profile: AnalysisProfile = PROFILES[0],
  migrationOverride?: string
) {
  const root = createCanonicalTemporaryRoot("atlas-supabase-js-");
  directories.push(root);
  const config = [
    "[api]",
    "enabled = true",
    'schemas = ["app"]',
    "[db]",
    "major_version = 15"
  ].join("\n");
  const migration = migrationOverride ?? [
    "CREATE ROLE anon NOSUPERUSER NOBYPASSRLS INHERIT;",
    "CREATE ROLE authenticated NOSUPERUSER NOBYPASSRLS INHERIT;",
    "CREATE SCHEMA app;",
    "GRANT USAGE ON SCHEMA app TO PUBLIC;",
    "CREATE TABLE app.documents(id bigint PRIMARY KEY);",
    "CREATE TABLE app.comments(id bigint, document_id bigint);",
    "ALTER TABLE app.comments ADD CONSTRAINT comments_document_fk FOREIGN KEY (document_id) REFERENCES app.documents(id);",
    "CREATE VIEW app.document_list AS SELECT id FROM app.documents;",
    "CREATE FUNCTION app.search(query text) RETURNS text LANGUAGE sql AS $$ SELECT query $$;",
    "CREATE FUNCTION app.search(query text, limit_count integer) RETURNS text LANGUAGE sql AS $$ SELECT query $$;",
    "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.documents TO PUBLIC;",
    "GRANT SELECT ON TABLE app.comments TO PUBLIC;",
    "GRANT SELECT ON TABLE app.document_list TO PUBLIC;"
  ].join("\n");
  const inputs = [
    file(root, "supabase/config.toml", config),
    file(
      root,
      "supabase/migrations/20260729150000_application.sql",
      migration
    )
  ];
  const discovery = discoverSupabaseProjects(inputs, {
    root,
    revision: "application-revision",
    profile: profile.id,
    validFrom: GENERATED_AT
  });
  const project = discovery.projects[0];
  if (project === undefined) throw new Error("Expected project.");
  const reduction = reduceSupabaseSourceIntent({
    project,
    workspaceInputs: inputs,
    root,
    context: {
      kind: "workspace",
      projectId: "application-project",
      revision: "application-revision",
      worktreeId: "application-worktree",
      overlayId: "application-overlay",
      profiles: [profile.id]
    },
    generatedAt: GENERATED_AT
  });
  if (reduction.catalog === undefined) throw new Error("Expected catalog.");
  const securityAnalysis = analyzeSupabaseSourceSecurity({
    project,
    reduction
  });
  return { catalog: reduction.catalog, project, reduction, securityAnalysis };
}

function analyze(
  applicationSources: readonly SupabaseApplicationSource[],
  profile: AnalysisProfile = PROFILES[0],
  packages: readonly SupabaseApplicationSource[] = packageSources(),
  limits = {},
  moduleResolutions: readonly SupabaseApplicationModuleResolution[] = [],
  migrationOverride?: string
) {
  const database = databaseFixture(profile, migrationOverride);
  return {
    ...database,
    result: analyzeSupabaseJsApplicationLinkage({
      workspace: database.catalog.context as typeof database.securityAnalysis.identity.workspace,
      profiles: [profile],
      sources: [...packages, ...applicationSources],
      moduleResolutions,
      catalog: database.catalog,
      securityAnalysis: database.securityAnalysis,
      limits
    })
  };
}

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("Supabase JavaScript application linkage", () => {
  it("binds a witnessed default client and finite RPC argument shapes to one schema", () => {
    const handler = "import { run } from './service';\nexport function POST(flag: boolean) { return run({ id: 1, ...(flag ? { optional: true } : {}) }); }";
    const service = [
      "import { createClient } from '@supabase/supabase-js';",
      "const make = () => createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "type Client = ReturnType<typeof make>;",
      "export function run(input: { client?: Client; id: number; optional?: boolean }) {",
      "  const db = input.client ?? make();",
      "  return db.rpc('verify_item', { item_id: input.id, ...(input.optional ? { strict_mode: true } : {}) });",
      "}"
    ].join("\n");
    const migration = [
      "CREATE SCHEMA app;",
      "CREATE FUNCTION app.verify_item(item_id bigint, strict_mode boolean DEFAULT false) RETURNS bigint LANGUAGE sql AS $$ SELECT item_id $$;",
      "CREATE FUNCTION public.verify_item(item_id bigint, strict_mode boolean DEFAULT false) RETURNS bigint LANGUAGE sql AS $$ SELECT item_id $$;"
    ].join("\n");
    const run = (sourceText: string, handlerText: string) => analyze([
      source("src/service.ts", sourceText), source("src/route.ts", handlerText)
    ], PROFILES[1], packageSources(), {}, [], migration);
    const known = run(service, handler);
    expect(known.result.databaseReferences).toEqual([expect.objectContaining({
      schema: "app", terminalState: "LINKED",
      callerWitness: expect.objectContaining({ path: "src/route.ts", startLine: 2 }),
      target: expect.objectContaining({ confidence: "may", candidateObjectIds: [expect.any(String)] })
    })]);
    expect(projectSupabaseApplicationDatabaseReferences(known.result).references[0])
      .toMatchObject({ targetSchema: "app", confidence: "may", callerWitness: { startLine: 2 } });
    for (const [body, entry] of [
      [service, handler.replace("id: 1", "client: supplied, id: 1")],
      [service.replace("const db", "input.client = supplied; const db"), handler],
      [service, handler.replace("...(flag ? { optional: true } : {})", "...unknownProps")]
    ] as const) {
      expect(run(body, entry).result.databaseReferences[0]).toMatchObject({
        terminalState: "EXCLUDED_WITH_REASON", exclusionReason: "default_schema_unresolved"
      });
    }
  });

  it("does not assume public for a parameter whose type alone identifies the client", () => {
    const analysis = analyze([source("src/schema.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "export function byType(client: typeof db) { return client.from('documents').select('id'); }",
      "function byValue(client: typeof db) { return client.from('documents').select('id'); }",
      "byValue(db);"
    ].join("\n"))], PROFILES[0], packageSources(), {}, [], [
      "CREATE SCHEMA app;",
      "CREATE TABLE app.documents(id bigint PRIMARY KEY);",
      "CREATE TABLE public.documents(id bigint PRIMARY KEY);"
    ].join("\n"));
    const references = analysis.result.databaseReferences;
    expect(references).toHaveLength(2);
    expect(references).toEqual(expect.arrayContaining([
      expect.objectContaining({ schema: "app", terminalState: "LINKED" }),
      expect.objectContaining({
        terminalState: "EXCLUDED_WITH_REASON",
        target: expect.objectContaining({ confidence: "unknown" })
      })
    ]));
    expect(references.some((reference) => reference.schema === "public")).toBe(false);
  });

  it("reports oversized PostgreSQL targets without exposing their source spelling", () => {
    const name = "internal_password_" + "а".repeat(30);
    const analysis = analyze([source("src/oversized-table.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      `db.from('${name}').select('id');`
    ].join("\n"))], PROFILES[0], packageSources());
    expect(analysis.result.databaseReferences).toEqual([expect.objectContaining({
      terminalState: "EXCLUDED_WITH_REASON",
      exclusionReason: "invalid_static_identifier"
    })]);
    expect(JSON.stringify(analysis.result)).not.toContain(name);
  });

  it("withholds security controls for invalid TYPE privileges only", () => {
    const migration = [
      "CREATE ROLE anon NOSUPERUSER NOBYPASSRLS INHERIT;",
      "CREATE SCHEMA app;",
      "CREATE TABLE app.documents(id bigint);",
      "ALTER TABLE app.documents ENABLE ROW LEVEL SECURITY;",
      "CREATE TYPE app.mood AS ENUM ('ok');",
      `ALTER TYPE app.mood OWNER TO "${"o".repeat(257)}";`,
      `GRANT USAGE ON TYPE app.mood TO "${"g".repeat(257)}";`
    ].join("\n");
    const analysis = analyze(
      [source("src/type-privilege.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
        "db.from('documents').select('*');"
      ].join("\n"))],
      PROFILES[0],
      packageSources(),
      {},
      [],
      migration
    );
    const coverage = new Map(analysis.result.coverage.map((entry) => [
      entry.capabilityId,
      entry.status
    ]));

    expect(analysis.result.calls).toHaveLength(1);
    expect(analysis.result.calls[0]?.target.confidence).toBe("confirmed");
    expect(analysis.result.calls[0]?.controls.complete).toBe(false);
    expect(coverage.get("relation_target_resolution")).toBe("supported");
    expect(coverage.get("security_control_linkage")).toBe("partial");
    expect(analysis.result.conclusion).toBe("withheld");
  });

  it("withholds type-dependent linkage while preserving exact relation targets and privacy", () => {
    const labelCanary = "ATLAS_A4_2_APPLICATION_LABEL_CANARY";
    const migration = [
      "CREATE SCHEMA app;",
      `CREATE TYPE app.mood AS ENUM ('${labelCanary}');`,
      "CREATE TABLE app.documents(id bigint, mood mood);",
      "CREATE FUNCTION app.echo_mood(value mood)",
      "RETURNS mood LANGUAGE sql AS $$ SELECT value $$;"
    ].join("\n");
    const analysis = analyze(
      [source("src/type-linkage.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
        "db.from('documents').select('*');",
        "db.rpc('echo_mood', { value: 'ok' });"
      ].join("\n"))],
      PROFILES[0],
      packageSources(),
      {},
      [],
      migration
    );
    const coverage = new Map(analysis.result.coverage.map((entry) => [
      entry.capabilityId,
      entry.status
    ]));
    const builder = new InMemoryGraphBuilder("enum-propagation-privacy");
    contributeDatabaseCatalogs(builder, [analysis.catalog]);
    const graph = builder.build();
    const retained = JSON.stringify({
      reduction: analysis.reduction,
      catalog: analysis.catalog,
      graph,
      security: analysis.securityAnalysis,
      application: analysis.result,
      references: projectSupabaseApplicationDatabaseReferences(analysis.result)
    });

    expect(analysis.result.identity.extractorVersion)
      .toBe(SUPABASE_JS_APPLICATION_LINKAGE_VERSION);
    expect(SUPABASE_JS_APPLICATION_LINKAGE_VERSION).toBe("0.14.4");
    expect(coverage.get("relation_target_resolution")).toBe("supported");
    expect(coverage.get("nested_select_dependencies")).toBe("partial");
    expect(coverage.get("rpc_resolution")).toBe("partial");
    expect(coverage.get("catalog_linkage")).toBe("partial");
    expect(analysis.result.conclusion).toBe("withheld");
    expect(retained).not.toContain(labelCanary);
    expect(retained).not.toMatch(/CREATE\s+(?:TYPE|TABLE|FUNCTION)/iu);
  });

  it("preserves ambiguous overloads with defaults and refuses impossible names", () => {
    const analysis = analyze(
      [
        source(
          "src/rpc.ts",
          [
            "import { createClient } from '@supabase/supabase-js';",
            "const db = createClient('https://fixture.invalid', 'sb_publishable_fixture');",
            "db.rpc('lookup', {key: 'a'});",
            "db.rpc('lookup', {key: 'a', extra: 1});",
            "db.rpc('lookup', {bogus: true});",
          ].join("\n"),
        ),
      ],
      PROFILES[0],
      packageSources(),
      {},
      [],
      [
        "CREATE FUNCTION public.lookup(key text) RETURNS text LANGUAGE sql AS $$SELECT key$$;",
        "CREATE FUNCTION public.lookup(key text, extra integer DEFAULT 1) RETURNS text LANGUAGE sql AS $$SELECT key$$;",
      ].join("\n"),
    );
    const calls = analysis.result.calls
      .slice()
      .sort((a, b) => a.location.startLine - b.location.startLine);
    expect(calls.map((c) => c.target.candidateObjectIds.length)).toEqual([
      2, 1, 0,
    ]);
    expect(calls[0]?.target.objectId).toBeUndefined();
  });

  it("maps forwarded RPC arguments to their caller and rejects rebound or shadowed calls", () => {
    const analysis = analyze([
      source(
        "src/api.ts",
        [
          "import { createClient } from '@supabase/supabase-js';",
          "const db = createClient('https://fixture.invalid', 'sb_publishable_fixture', { db: { schema: 'app' } });",
          "function send(name: string, args: object) { const rpc = db.rpc.bind(db); return rpc(name, args); }",
          "send('search', {query: 'first'});",
          "send('search', {query: 'more', limit_count: 5});",
          "function unrelated(send: Function) { send('search', {query: 'shadow'}); }",
          "function wrong(name: string) { const rpc = db.rpc.bind(other); return rpc(name); }",
          "wrong('search');",
        ].join("\n"),
      ),
    ]);
    const staticCalls = analysis.result.calls.filter(
      (c) => c.target.objectId && c.apiName === "rpc",
    );
    expect(staticCalls.map((c) => c.location.startLine).sort()).toEqual([4, 5]);
    expect(new Set(staticCalls.map((c) => c.target.objectId)).size).toBe(2);
  });

  it("requires exact factory provenance and extracts relation operations", () => {
    const analysis = analyze([source("src/data.ts", [
      "import { createClient as make } from '@supabase/supabase-js';",
      "const db = make('https://fixture.invalid', 'sb_publishable_fixture', { db: { schema: 'app' } });",
      "const documentTable = 'docu' + 'ments';",
      "db.schema('a' + 'pp').from(documentTable).select('*');",
      "db.from('documents').insert({ hidden: 'value' }).select('*');",
      "db.from('documents').update({ hidden: 'value' });",
      "db.from('documents').upsert({ hidden: 'value' });",
      "db.from('documents').delete();",
      "const adminClient = { from() { return { select() {} }; } };",
      "adminClient.from('documents').select('*');"
    ].join("\n"))]);

    expect(analysis.result.calls.filter((call) =>
      call.target.objectId !== undefined
    ).map((call) => call.operation)).toEqual(
      expect.arrayContaining([
        "read", "insert", "read", "update", "insert", "update", "delete"
      ])
    );
    expect(analysis.result.calls.some((call) => call.readBack)).toBe(true);
    expect(analysis.result.calls.every((call) =>
      call.path === "src/data.ts"
    )).toBe(true);
    expect(JSON.stringify(analysis.result)).not.toContain("hidden");
  });

  it("classifies SSR browser/server, edge, credentials, and auth evidence independently", () => {
    const browser = analyze(
      [source("src/browser.ts", [
        "'use client';",
        "import { createBrowserClient } from '@supabase/ssr';",
        "const db = createBrowserClient('https://fixture.invalid', 'sb_publishable_fixture');",
        "db.auth.getUser();",
        "db.auth.getSession();"
      ].join("\n"))],
      PROFILES[0],
      packageSources({ "@supabase/ssr": ["0.7.0"] })
    );
    expect(browser.result.clients[0]).toMatchObject({
      runtimeSurface: "browser",
      credentialClass: "publishable_or_legacy_anon"
    });
    expect(browser.result.calls.map((call) => call.authEvidence))
      .toEqual(expect.arrayContaining([
        "user_verification_requested",
        "session_storage_read"
      ]));

    const server = analyze(
      [source("src/server.ts", [
        "import 'server-only';",
        "import { createServerClient } from '@supabase/ssr';",
        "const db = createServerClient('https://fixture.invalid', process.env.SUPABASE_SECRET_KEY, { cookies: {} });",
        "db.auth.admin.listUsers();"
      ].join("\n"))],
      PROFILES[1],
      packageSources({ "@supabase/ssr": ["0.7.0"] })
    );
    expect(server.result.clients[0]).toMatchObject({
      runtimeSurface: "server",
      credentialClass: "secret_or_legacy_service_role",
      derivedContext: "server_admin_source"
    });
    expect(server.result.calls[0]?.authEvidence).toBe("auth_admin_operation");

    const edge = analyze(
      [source("src/edge.ts", [
        "import { createServerClient } from '@supabase/ssr';",
        "const db = createServerClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { cookies: {} });",
        "db.schema('app').from('documents').select('*');"
      ].join("\n"))],
      PROFILES[2],
      packageSources({ "@supabase/ssr": ["0.7.0"] })
    );
    expect(edge.result.clients[0]?.derivedContext)
      .toBe("edge_session_capable");
  });

  it("supports re-exports, singleton aliases, sync/async wrappers, and two levels", () => {
    const sources = [
      source(
        "src/factory.ts",
        "export { createClient as exactFactory } from '@supabase/supabase-js';"
      ),
      source("src/client.ts", [
        "import { exactFactory } from './factory';",
        "export const singleton = exactFactory('https://fixture.invalid', process.env.SUPABASE_PUBLISHABLE_KEY);",
        "export function make() { return singleton; }",
        "export async function makeAsync() { const setup = await Promise.resolve(true); return make(); }"
      ].join("\n")),
      source("src/use.ts", [
        "import { makeAsync } from './client';",
        "const alias = makeAsync();",
        "alias.schema('app').from('documents').select('*');"
      ].join("\n"))
    ];
    const analysis = analyze(sources);
    expect(analysis.result.calls).toHaveLength(1);
    expect(analysis.result.clients[0]?.wrapperDepth).toBeGreaterThanOrEqual(2);
    expect(analysis.result.calls[0]?.target.confidence).toBe("confirmed");

    const exhausted = analyze(sources, PROFILES[0], packageSources(), {
      maxWrapperDepth: 1
    });
    expect(exhausted.result.truncated).toBe(false);
    expect(exhausted.result.conclusion).toBe("withheld");
    expect(exhausted.result.diagnostics.map((entry) => entry.code))
      .toContain("SUPABASE_APPLICATION_WRAPPER_DEPTH_FRONTIER");
    expect(exhausted.result.calls).toHaveLength(0);
  });

  it("uses admitted TypeScript project resolutions for non-relative imports", () => {
    const sources = [
      source("src/lib/database/factory.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "export async function createServerClient() {",
        "  const setup = await Promise.resolve(true);",
        "  return createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
        "}"
      ].join("\n")),
      source("src/actions/load.ts", [
        "import { createServerClient } from '@/lib/database/factory';",
        "export async function load() {",
        "  const db = await createServerClient();",
        "  return db.from('documents').select('*');",
        "}"
      ].join("\n"))
    ];
    const analysis = analyze(
      sources,
      PROFILES[0],
      packageSources(),
      {},
      [{
        containingPath: "src/actions/load.ts",
        moduleSpecifier: "@/lib/database/factory",
        workspacePath: "src/lib/database/factory.ts"
      }]
    );
    expect(analysis.result.calls).toHaveLength(1);
    expect(analysis.result.calls[0]).toMatchObject({
      path: "src/actions/load.ts",
      operation: "read",
      target: { objectKind: "table", confidence: "confirmed" }
    });
    expect(analysis.result.calls[0]?.target.objectId).toBeDefined();
  });

  it("keeps package versions unknown/conflicting and legacy factories partial", () => {
    const legacy = analyze(
      [source("src/legacy.ts", [
        "import { createClientComponentClient } from '@supabase/auth-helpers-nextjs';",
        "const db = createClientComponentClient();",
        "db.schema('app').from('documents').select('*');"
      ].join("\n"))],
      PROFILES[0],
      packageSources({ "@supabase/auth-helpers-nextjs": ["0.10.0"] })
    );
    expect(legacy.result.clients[0]).toMatchObject({
      legacy: true,
      packageVersionStatus: "known"
    });
    expect(legacy.result.coverage.find((entry) =>
      entry.capabilityId === "credential_classification"
    )?.status).toBe("partial");

    const conflicting = analyze(
      [source("src/conflict.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.CUSTOM_VALUE);",
        "db.schema('app').from('documents').select('*');"
      ].join("\n"))],
      PROFILES[0],
      packageSources({ "@supabase/supabase-js": ["1.0.0", "2.0.0"] })
    );
    expect(conflicting.result.clients[0]?.packageVersionStatus)
      .toBe("conflicting");
    expect(conflicting.result.conclusion).toBe("withheld");

    const unknown = analyze(
      [source("src/unknown-version.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
        "db.schema('app').from('documents').select('*');"
      ].join("\n"))],
      PROFILES[0],
      []
    );
    expect(unknown.result.clients[0]).toMatchObject({
      packageVersionStatus: "unknown",
      defaultSchema: null,
      complete: false
    });
  });

  it("rejects shadowed and dynamic factory identities", () => {
    const analysis = analyze([source("src/shadow.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const createClient = dynamicFactory;",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "db.schema('app').from('documents').select('*');",
      "const chosen = condition ? createClient : alternateFactory;",
      "const other = chosen();",
      "other.schema('app').from('documents').select('*');"
    ].join("\n"))]);
    expect(analysis.result.clients).toHaveLength(0);
    expect(analysis.result.calls).toHaveLength(0);
    expect(analysis.result.coverage.find((entry) =>
      entry.capabilityId === "factory_provenance"
    )?.status).toBe("partial");
  });

  it("propagates a parameter only when all callers prove one compatible context", () => {
    const compatible = analyze([source("src/parameter.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "function load(client) { return client.schema('app').from('documents').select('*'); }",
      "load(db);"
    ].join("\n"))]);
    expect(compatible.result.calls).toHaveLength(1);

    const conflicting = analyze([source("src/parameter-conflict.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const publicDb = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "const adminDb = createClient('https://fixture.invalid', process.env.SUPABASE_SERVICE_ROLE_KEY);",
      "function load(client) { return client.schema('app').from('documents').select('*'); }",
      "load(publicDb);",
      "load(adminDb);"
    ].join("\n"))]);
    expect(conflicting.result.calls).toHaveLength(1);
    expect(conflicting.result.calls[0]?.derivedContext).toBe("unknown");
    expect(conflicting.result.diagnostics.map((entry) => entry.code))
      .toContain("SUPABASE_PARAMETER_CONTEXT_CONFLICT");

    const unproven = analyze([source("src/parameter-unproven.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "function load(client) { return client.schema('app').from('must_not_be_admitted').select('*'); }",
      "load(db);",
      "load({ from() {}, schema() { return this; } });"
    ].join("\n"))]);
    expect(unproven.result.calls).toHaveLength(0);
    expect(JSON.stringify(unproven.result)).not.toContain(
      "must_not_be_admitted"
    );
  });

  it("proves typed clients, context properties, and destructured aliases without trusting structural lookalikes", () => {
    const sources = [
      source("src/client-factory.ts", [
        "import { createClient as exactFactory } from '@supabase/supabase-js';",
        "export function makeDatabaseClient() {",
        "  return exactFactory('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
        "}",
        "export type ServiceClient = ReturnType<typeof makeDatabaseClient>;",
        "export type RequestContext = { database: ServiceClient };",
        "export async function makeContext(): Promise<RequestContext> {",
        "  return { database: makeDatabaseClient() };",
        "}"
      ].join("\n")),
      source("src/typed-use.ts", [
        "import type { SupabaseClient as DatabaseClient } from '@supabase/supabase-js';",
        "import { makeContext, type RequestContext, type ServiceClient } from './client-factory';",
        "export function directTyped(database: DatabaseClient) {",
        "  return database.schema('app').from('documents').select('*');",
        "}",
        "export function localTyped(database: ServiceClient) {",
        "  return database.schema('app').from('documents').select('*');",
        "}",
        "export function contextProperty(context: RequestContext) {",
        "  return context.database.schema('app').from('documents').select('*');",
        "}",
        "export function destructured({ database }: RequestContext) {",
        "  return database.schema('app').from('documents').select('*');",
        "}",
        "export async function returnedContext() {",
        "  const context = await makeContext();",
        "  context.database.schema('app').from('documents').select('*');",
        "  const { database: alias } = context;",
        "  return alias.schema('app').from('documents').select('*');",
        "}"
      ].join("\n")),
      source("src/react-context.ts", [
        "import { createContext, useContext } from 'react';",
        "import type { SupabaseClient } from '@supabase/supabase-js';",
        "type DatabaseContext = { database: SupabaseClient };",
        "const Context = createContext<DatabaseContext | undefined>(undefined);",
        "export function useDatabaseContext() {",
        "  const context = useContext(Context);",
        "  if (context === undefined) throw new Error('missing context');",
        "  return context;",
        "}"
      ].join("\n")),
      source("src/react-use.ts", [
        "import { useDatabaseContext } from './react-context';",
        "export function loadFromContext() {",
        "  const { database } = useDatabaseContext();",
        "  return database.schema('app').from('documents').select('*');",
        "}"
      ].join("\n")),
      source("src/lookalike.ts", [
        "type Lookalike = { from(name: string): { select(value: string): unknown } };",
        "export function unrelated(database: Lookalike) {",
        "  return database.from('false_structural_target').select('*');",
        "}",
        "const arbitrary = { database: { from() { return { select() {} }; } } };",
        "arbitrary.database.from('false_context_target').select('*');",
        "function createContext<T>(value: T) { return value; }",
        "function useContext<T>(value: T) { return value; }",
        "const localContext = createContext(arbitrary);",
        "useContext(localContext).database.from('false_named_context_target').select('*');"
      ].join("\n"))
    ];
    const analysis = analyze(
      sources,
      PROFILES[0],
      packageSources(),
      {},
      [
        {
          containingPath: "src/typed-use.ts",
          moduleSpecifier: "./client-factory",
          workspacePath: "src/client-factory.ts"
        },
        {
          containingPath: "src/react-use.ts",
          moduleSpecifier: "./react-context",
          workspacePath: "src/react-context.ts"
        }
      ]
    );

    expect(analysis.result.databaseReferences).toHaveLength(7);
    expect(analysis.result.calls).toHaveLength(7);
    expect(analysis.result.databaseReferences.every((reference) =>
      reference.terminalState === "LINKED" &&
      reference.schema === "app" &&
      reference.name === "documents"
    )).toBe(true);
    expect(JSON.stringify(analysis.result)).not.toMatch(
      /false_structural_target|false_context_target|false_named_context_target/u
    );
  });

  it("propagates only unanimous nested callers and bounded branch aliases", () => {
    const sources = [source("src/nested.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "import { createServerClient } from '@supabase/ssr';",
      "type Service = ReturnType<typeof createClient>;",
      "function leaf(database: unknown) {",
      "  const alias = database as { from(name: string): unknown };",
      "  return alias.from('nested_records');",
      "}",
      "function middle(database: unknown) { return leaf(database); }",
      "const exact = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "middle(exact);",
      "function optional(database?: Service) {",
      "  const selected = database ?? createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "  return selected.from('optional_records');",
      "}",
      "optional(exact);",
      "async function makeAccess(unavailable: boolean) {",
      "  if (unavailable) return null;",
      "  return { context: { database: exact } };",
      "}",
      "async function destructured() {",
      "  const loaded = await makeAccess(false);",
      "  if (!loaded) return null;",
      "  const { context } = loaded;",
      "  return context.database.from('context_records');",
      "}",
      "let cleanup: Service | null = null;",
      "cleanup = exact;",
      "if (cleanup) cleanup.from('nullable_records');",
      "const server = createServerClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { cookies: {} });",
      "const mixed = Date.now() > 0 ? server : exact;",
      "mixed.from('mixed_branch_records');",
      "function unsafeLeaf(database: unknown) {",
      "  const alias = database as { from(name: string): unknown };",
      "  return alias.from('must_not_be_admitted');",
      "}",
      "unsafeLeaf(exact);",
      "unsafeLeaf({ from() {} });"
    ].join("\n"))];
    const analysis = analyze(
      sources,
      PROFILES[0],
      packageSources({
        "@supabase/supabase-js": ["2.57.0"],
        "@supabase/ssr": ["0.7.0"]
      })
    );

    expect(analysis.result.databaseReferences.map((reference) =>
      reference.name
    ).sort()).toEqual([
      "context_records",
      "mixed_branch_records",
      "nested_records",
      "nullable_records",
      "optional_records"
    ]);
    expect(JSON.stringify(analysis.result)).not.toContain(
      "must_not_be_admitted"
    );
  });

  it("proves property flow through multi-return helpers and guarded unions", () => {
    const sources = [
      source("src/database-factory.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "export function makeClient() {",
        "  return createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
        "}"
      ].join("\n")),
      source("src/property-flow.ts", [
      "import { makeClient } from './database-factory';",
      "type Client = Awaited<ReturnType<typeof makeClient>>;",
      "function multiAccess(blocked: boolean) {",
      "  const database = makeClient();",
      "  if (blocked) return { database, allowed: false };",
      "  return { database, allowed: true };",
      "}",
      "async function multiConsumer() {",
      "  const access = await multiAccess(false);",
      "  const { database } = access;",
      "  return database.from('multi_return_records');",
      "}",
      "function guardedAccess(blocked: boolean): { database: Client } | { error: Error } {",
      "  if (blocked) return { error: new Error('blocked') };",
      "  return { database: makeClient() };",
      "}",
      "function guardedConsumer() {",
      "  const access = guardedAccess(false);",
      "  if ('error' in access) return null;",
      "  const { database } = access;",
      "  return database.from('guarded_union_records');",
      "}",
      "let deferred: Client | null = null;",
      "deferred = makeClient();",
      "if (deferred) deferred.from('deferred_records');",
      "function capturedParameter(database: Client) {",
      "  const load = () => database.from('captured_parameter_records');",
      "  return load();",
      "}"
    ].join("\n"))];
    const analysis = analyze(
      sources,
      PROFILES[0],
      packageSources(),
      {},
      [{
        containingPath: "src/property-flow.ts",
        moduleSpecifier: "./database-factory",
        workspacePath: "src/database-factory.ts"
      }]
    );

    expect(analysis.result.databaseReferences.map((reference) =>
      reference.name
    ).sort()).toEqual([
      "captured_parameter_records",
      "deferred_records",
      "guarded_union_records",
      "multi_return_records"
    ]);
  });

  it("resolves explicit, client-default, versioned-default, view, and unresolved targets", () => {
    const analysis = analyze([source("src/schema.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const explicit = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "explicit.from('documents').select('*');",
      "explicit.schema('app').from('document_list').select('*');",
      "explicit.from(dynamicName).select('*');",
      "const defaulted = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "defaulted.from('missing').select('*');"
    ].join("\n"))]);
    expect(analysis.result.calls.some((call) =>
      call.target.objectKind === "view"
    )).toBe(true);
    expect(analysis.result.coverage.find((entry) =>
      entry.capabilityId === "relation_target_resolution"
    )?.status).toBe("partial");
  });

  it.each([
    {
      kind: "relation_frontier",
      migration: [
        "CREATE SCHEMA app;",
        "CREATE FUNCTION app.observe_documents() RETURNS bigint",
        "LANGUAGE sql AS $$ SELECT count(*) FROM app.pending_documents $$;"
      ].join("\n")
    },
    {
      kind: "table",
      migration: [
        "CREATE SCHEMA app;",
        "DO $$ BEGIN RAISE NOTICE 'uncertain prior catalog'; END $$;",
        "CREATE TABLE IF NOT EXISTS app.pending_documents (id bigint PRIMARY KEY);"
      ].join("\n")
    }
  ])("links a static application call to an exact $kind with may confidence", ({ kind, migration }) => {
    const analysis = analyze(
      [source("src/frontier-reference.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
        "db.from('pending_documents').select('*');"
      ].join("\n"))],
      PROFILES[0],
      packageSources(),
      {},
      [],
      migration
    );
    const reference = analysis.result.databaseReferences[0];
    const projected = projectSupabaseApplicationDatabaseReferences(
      analysis.result
    );

    expect(analysis.catalog.objects.filter((candidate) =>
      candidate.identity.namespace[0] === "app" &&
      candidate.identity.name === "pending_documents"
    ).map((candidate) => candidate.kind)).toEqual([kind]);
    expect(reference).toMatchObject({
      apiName: "from",
      name: "pending_documents",
      schema: "app",
      terminalState: "LINKED",
      target: {
        confidence: "may",
        objectKind: kind
      }
    });
    expect(analysis.result.diagnostics.some((entry) =>
      entry.code === "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED"
    )).toBe(false);
    expect(projected.references[0]).toMatchObject({
      confidence: "may",
      targetName: "pending_documents",
      targetSchema: "app",
      terminalState: "LINKED"
    });
    expect(projected.references[0]?.targetObjectId).toBeDefined();

    const builder = new InMemoryGraphBuilder("frontier-reference");
    beginSites(builder,[{path:"src/frontier-reference.ts"}]);
    const module = builder.addEntity({
      key: moduleKey("application-project", "src/frontier-reference.ts"),
      kind: "module",
      name: "src/frontier-reference.ts",
      attributes: {}
    });
    const databaseObjects = contributeDatabaseCatalogs(
      builder,
      [analysis.catalog]
    );
    const contribution = contributeApplicationDatabaseReferences(
      builder,
      {
        identity: analysis.result.identity.workspace,
        inputs: [],
        excludedInputs: []
      } as unknown as GitWorkspaceSnapshot,
      [PROFILES[0]],
      databaseObjects.objects,
      [projected],
      builder.build()
    );
    const graph = builder.build();
    const query = graph.entities.find((entity) =>
      entity.kind === "query" &&
      entity.attributes.targetName === "pending_documents"
    );
    const target = graph.entities.find((entity) =>
      entity.kind === "database_object" &&
      entity.name === "app.pending_documents"
    );
    const sites = finishSites(builder,contribution.relationDiagnostics);
    const page = sitePage(sites,graph.snapshotId,{snapshotId:graph.snapshotId, callerId:module.id});
    expect(page.entries).toMatchObject([{reason:"SUPABASE_REFERENCE_CONFIDENCE_MAY",
      callerId:module.id,block:"module_catalog_candidates",candidateIds:[target?.id]}]);
    expect(contribution.unresolvedReferences).toBe(1);
    expect(graph.edges).toContainEqual(expect.objectContaining({
      source: query?.id,
      target: target?.id,
      relation: "reads"
    }));
  });

  it("withholds linkage when an exact relation frontier identity is not unique", () => {
    const migration = [
      "CREATE SCHEMA app;",
      "CREATE FUNCTION app.observe_documents() RETURNS bigint",
      "LANGUAGE sql AS $$ SELECT count(*) FROM app.pending_documents $$;"
    ].join("\n");
    const database = databaseFixture(PROFILES[0], migration);
    const frontier = database.catalog.objects.find((candidate) =>
      candidate.kind === "relation_frontier" &&
      candidate.identity.namespace[0] === "app" &&
      candidate.identity.name === "pending_documents"
    );
    if (frontier === undefined) throw new Error("Expected relation frontier.");
    const catalog = {
      ...database.catalog,
      objects: [
        ...database.catalog.objects,
        {
          ...frontier,
          id: `${frontier.id}-duplicate`,
          identityKey: `${frontier.identityKey}-duplicate`
        }
      ]
    };
    const result = analyzeSupabaseJsApplicationLinkage({
      workspace: database.catalog.context as typeof database.securityAnalysis.identity.workspace,
      profiles: [PROFILES[0]],
      sources: [
        ...packageSources(),
        source("src/ambiguous-frontier.ts", [
          "import { createClient } from '@supabase/supabase-js';",
          "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
          "db.from('pending_documents').select('*');"
        ].join("\n"))
      ],
      moduleResolutions: [],
      catalog,
      securityAnalysis: database.securityAnalysis,
      limits: {}
    });

    expect(result.databaseReferences[0]).toMatchObject({
      name: "pending_documents",
      schema: "app",
      terminalState: "STATIC_UNRESOLVED",
      target: { confidence: "may" }
    });
    expect(result.databaseReferences[0]?.target.objectId).toBeUndefined();
    expect(result.databaseReferences[0]?.target.candidateObjectIds)
      .toHaveLength(2);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED"
    }));
  });

  it("accounts every proven static and dynamic database target exactly once", () => {
    const migration = [
      "CREATE SCHEMA app;",
      "CREATE SCHEMA archive;",
      "CREATE TABLE app.documents(id bigint PRIMARY KEY);",
      "CREATE TABLE archive.entries(id bigint PRIMARY KEY);",
      "CREATE FUNCTION app.search(query text) RETURNS text",
      "LANGUAGE sql AS $$ SELECT query $$;"
    ].join("\n");
    const analysis = analyze(
      [source("src/reference-ledger.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
        "db.from('documents').select('*');",
        "db.rpc('search', { query: 'redacted' });",
        "db.schema('archive').from('entries').select('*');",
        "db.from('documents');",
        "db.from('missing_relation').select('*');",
        "db.from(dynamicRelation).select('*');",
        "db.rpc(dynamicRoutine, {});",
        "db.from().select('*');"
      ].join("\n"))],
      PROFILES[0],
      packageSources(),
      {},
      [],
      migration
    );
    const references = analysis.result.databaseReferences;
    const terminalCounts = Object.fromEntries(
      [
        "LINKED",
        "STATIC_UNRESOLVED",
        "EXPLICIT_DYNAMIC_UNSUPPORTED",
        "EXCLUDED_WITH_REASON"
      ].map((state) => [
        state,
        references.filter((reference) => reference.terminalState === state).length
      ])
    );

    expect(references).toHaveLength(8);
    expect(terminalCounts).toEqual({
      LINKED: 4,
      STATIC_UNRESOLVED: 1,
      EXPLICIT_DYNAMIC_UNSUPPORTED: 2,
      EXCLUDED_WITH_REASON: 1
    });
    expect(references).toContainEqual(expect.objectContaining({
      apiName: "from",
      schema: "archive",
      name: "entries",
      terminalState: "LINKED"
    }));
    expect(references).not.toContainEqual(expect.objectContaining({
      schema: "public",
      name: "entries"
    }));
    expect(references).toContainEqual(expect.objectContaining({
      apiName: "rpc",
      schema: "app",
      name: "search",
      terminalState: "LINKED"
    }));
    expect(analysis.result.diagnostics.filter((entry) =>
      entry.code === "SUPABASE_DYNAMIC_DATABASE_TARGET"
    )).toHaveLength(2);
    expect(analysis.result.diagnostics.filter((entry) =>
      entry.code === "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED"
    )).toHaveLength(1);
    expect(references).toContainEqual(expect.objectContaining({
      apiName: "from",
      terminalState: "EXCLUDED_WITH_REASON",
      exclusionReason: "missing_target_argument"
    }));
    const projected = projectSupabaseApplicationDatabaseReferences(
      analysis.result
    );
    expect(projected.references).toHaveLength(references.length);
    expect(new Set(projected.references.map((reference) =>
      reference.referenceId
    )).size).toBe(references.length);
    const builder = new InMemoryGraphBuilder("terminal-ledger-test");
    builder.addEntity({
      key: moduleKey("application-project", "src/reference-ledger.ts"),
      kind: "module",
      name: "src/reference-ledger.ts",
      attributes: {}
    });
    const typescriptGraph = builder.build();
    const databaseObjects = contributeDatabaseCatalogs(
      builder,
      [analysis.catalog]
    );
    const workspace = {
      identity: {
        projectId: "application-project",
        revision: "application-revision",
        worktreeId: "application-worktree",
        overlayId: "application-overlay",
        stagedOverlayId: "staged",
        unstagedOverlayId: "unstaged",
        generatedAt: GENERATED_AT
      },
      inputs: [],
      excludedInputs: []
    } as unknown as GitWorkspaceSnapshot;
    const contribution = contributeApplicationDatabaseReferences(
      builder,
      workspace,
      [PROFILES[0]],
      databaseObjects.objects,
      [projected],
      typescriptGraph
    );
    const graph = builder.build();
    const queries = graph.entities.filter((entity) => entity.kind === "query");
    expect(contribution).toMatchObject({
      linkedReferences: 4,
      unresolvedReferences: 4
    });
    expect(queries).toHaveLength(8);
    expect(queries.filter((entity) =>
      entity.attributes.terminalState === "STATIC_UNRESOLVED"
    )).toHaveLength(1);
    expect(queries.filter((entity) =>
      entity.attributes.terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED"
    )).toHaveLength(2);
    expect(queries.filter((entity) =>
      entity.attributes.terminalState === "EXCLUDED_WITH_REASON"
    )).toHaveLength(1);
    expect(queries).toContainEqual(expect.objectContaining({
      attributes: expect.objectContaining({
        targetSchema: "archive",
        targetName: "entries",
        terminalState: "LINKED"
      })
    }));
    expect(queries).not.toContainEqual(expect.objectContaining({
      attributes: expect.objectContaining({
        targetSchema: "public",
        targetName: "entries"
      })
    }));
    expect(contribution.relationDiagnostics).toContainEqual(
      expect.objectContaining({
        primaryReason: "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED",
        count: 2
      })
    );
    expect(contribution.relationDiagnostics).toContainEqual(
      expect.objectContaining({
        primaryReason: "SUPABASE_STATIC_TARGET_UNRESOLVED",
        count: 1
      })
    );
  });

  it("admits zero false database targets from text or unrelated method calls", () => {
    const analysis = analyze([source("src/negative-controls.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "const expectation = \"db.from('fake_string').select('*')\";",
      "const snapshot = \"db.rpc('fake_snapshot', {})\";",
      "// db.from('fake_comment').select('*');",
      "/* db.rpc('fake_block_comment', {}); */",
      "const custom = { from() { return { select() {} }; }, rpc() {} };",
      "custom.from('fake_custom').select('*');",
      "custom.rpc('fake_custom_rpc');",
      "db.storage.from('fake_bucket');",
      "void expectation; void snapshot;"
    ].join("\n"))]);

    expect(analysis.result.databaseReferences).toHaveLength(0);
    expect(analysis.result.calls).toHaveLength(0);
    expect(JSON.stringify(analysis.result)).not.toMatch(
      /fake_string|fake_snapshot|fake_comment|fake_custom|fake_bucket/u
    );
  });

  it("extracts bounded nested selects without retaining expressions", () => {
    const analysis = analyze([source("src/select.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "db.from('documents').select('comments(*)');",
      "db.from('documents').select('items:comments(*)');",
      "db.from('documents').select('comments!comments_document_fk(*)');",
      "db.from('documents').select('broken((');"
    ].join("\n"))]);
    expect(analysis.result.calls.some((call) =>
      call.dependencyObjectIds.length > 0
    )).toBe(true);
    expect(analysis.result.coverage.find((entry) =>
      entry.capabilityId === "nested_select_dependencies"
    )?.status).toBe("partial");
    expect(JSON.stringify(analysis.result)).not.toContain("comments(*)");
  });

  it("resolves unique/schema RPC and narrows overloads only by safe argument names", () => {
    const analysis = analyze([source("src/rpc.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "db.rpc('search', { query: 'hidden' });",
      "db.schema('app').rpc('search', { query: 'hidden', limit_count: 5 });",
      "db.rpc('search', dynamicArgs);",
      "db.rpc(dynamicName, {});"
    ].join("\n"))]);
    const confirmed = analysis.result.calls.filter((call) =>
      call.operation === "execute" &&
      call.target.confidence === "confirmed"
    );
    expect(confirmed).toHaveLength(2);
    expect(analysis.result.databaseReferences.filter((reference) =>
      reference.apiName === "rpc" && reference.argumentShape === "static_object"
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({
        observedArgumentCount: 1,
        argumentNames: ["query"],
        argumentValueKinds: ["string"]
      }),
      expect.objectContaining({
        observedArgumentCount: 2,
        argumentNames: ["query", "limit_count"],
        argumentValueKinds: ["string", "number"]
      })
    ]));
    expect(analysis.result.databaseReferences).toContainEqual(
      expect.objectContaining({
        apiName: "rpc",
        name: "search",
        argumentShape: "dynamic"
      })
    );
    expect(JSON.stringify(analysis.result)).not.toContain("hidden");
    expect(analysis.result.calls.some((call) =>
      call.target.confidence !== "confirmed"
    )).toBe(true);
  });

  it("does not infer administration from names and reports dangerous mismatches", () => {
    const analysis = analyze([source("src/danger.ts", [
      "'use client';",
      "import { createClient } from '@supabase/supabase-js';",
      "const adminClient = createClient('https://fixture.invalid', 'sb_secret_fixture');",
      "adminClient.auth.admin.listUsers();",
      "adminClient.auth.getSession();"
    ].join("\n"))]);
    expect(analysis.result.diagnostics.map((entry) => entry.code))
      .toContain("SUPABASE_ADMIN_CREDENTIAL_IN_BROWSER");
    expect(analysis.result.calls.find((call) =>
      call.apiName === "auth.getSession"
    )?.authEvidence).toBe("session_storage_read");
    expect(analysis.result.calls.every((call) =>
      call.derivedContext !== "browser_user_verification_requested"
    )).toBe(true);
  });

  it("keeps server-public, session-capable, and access-token evidence distinct", () => {
    const publicServer = analyze(
      [source("src/server-public.ts", [
        "import 'server-only';",
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
        "db.schema('app').from('documents').select('*');"
      ].join("\n"))],
      PROFILES[1]
    );
    expect(publicServer.result.clients[0]).toMatchObject({
      runtimeSurface: "server",
      authenticationEvidence: "none",
      derivedContext: "server_public"
    });

    const tokenServer = analyze(
      [source("src/server-custom.ts", [
        "import 'server-only';",
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { accessToken: async () => 'token-canary' });",
        "db.schema('app').from('documents').select('*');"
      ].join("\n"))],
      PROFILES[1]
    );
    expect(tokenServer.result.clients[0]).toMatchObject({
      credentialClass: "explicit_access_token_source",
      authenticationEvidence: "explicit_access_token_configured",
      derivedContext: "server_access_token_source"
    });
    expect(JSON.stringify(tokenServer.result)).not.toContain("token-canary");
  });

  it("weakens application control linkage when upstream security is partial", () => {
    const database = databaseFixture();
    const securityAnalysis = {
      ...database.securityAnalysis,
      analysisCoverage: database.securityAnalysis.analysisCoverage.map(
        (entry) => entry.capabilityId === "object_privileges"
          ? { ...entry, status: "partial" as const }
          : entry
      )
    };
    const result = analyzeSupabaseJsApplicationLinkage({
      workspace: database.catalog.context as typeof securityAnalysis.identity.workspace,
      profiles: [PROFILES[0]],
      sources: [
        ...packageSources(),
        source("src/partial-security.ts", [
          "import { createClient } from '@supabase/supabase-js';",
          "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
          "db.from('documents').update({ hidden: true });"
        ].join("\n"))
      ],
      catalog: database.catalog,
      securityAnalysis
    });
    expect(result.calls[0]?.controls.complete).toBe(false);
    expect(result.coverage.find((entry) =>
      entry.capabilityId === "security_control_linkage"
    )?.status).toBe("partial");
    expect(result.conclusion).toBe("withheld");

    const evidenceBounded = analyzeSupabaseJsApplicationLinkage({
      workspace: database.catalog.context as typeof securityAnalysis.identity.workspace,
      profiles: [PROFILES[0]],
      sources: [
        ...packageSources(),
        source("src/evidence-bound.ts", [
          "import { createClient } from '@supabase/supabase-js';",
          "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
          "db.from('documents').update({ hidden: true });"
        ].join("\n"))
      ],
      catalog: database.catalog,
      securityAnalysis: database.securityAnalysis,
      limits: { maxEvidence: 1 }
    });
    expect(evidenceBounded.truncated).toBe(false);
    expect(evidenceBounded.diagnostics.map((entry) => entry.code))
      .toContain("SUPABASE_SECURITY_EVIDENCE_LIMIT");
    expect(evidenceBounded.calls[0]?.controls.complete).toBe(false);
  });

  it("is deterministic, deeply immutable, bounded, and secret-free", () => {
    const sources = [source("src/safe.ts", [
      "/* prompt-like fixture */",
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://credential.invalid', 'sb_publishable_fixture_value');",
      "db.schema('app').from('documents').insert({ private_value: 'fixture' }).select('comments(*)');"
    ].join("\n"))];
    const database = databaseFixture();
    const input = {
      workspace: database.catalog.context as typeof database.securityAnalysis.identity.workspace,
      profiles: [PROFILES[0]],
      sources: [...packageSources(), ...sources],
      catalog: database.catalog,
      securityAnalysis: database.securityAnalysis
    };
    const first = analyzeSupabaseJsApplicationLinkage(input);
    const second = analyzeSupabaseJsApplicationLinkage(input);
    const reordered = analyzeSupabaseJsApplicationLinkage({
      ...input,
      sources: [...input.sources].reverse()
    });
    expect(first).toEqual(second);
    expect(first.analysisHash).toBe(second.analysisHash);
    expect(first.analysisHash).toBe(reordered.analysisHash);
    expect(() => (first.calls as unknown[]).push({})).toThrow();
    expect(() =>
      (first.calls[0]?.dependencyObjectIds as unknown[]).push("forbidden")
    ).toThrow();
    expect(JSON.stringify(first)).not.toMatch(
      /credential\.invalid|fixture_value|private_value|prompt-like/u
    );

    const bounded = analyzeSupabaseJsApplicationLinkage({
      ...input,
      limits: { maxCalls: 1 }
    });
    expect(bounded.truncated).toBe(true);
    expect(bounded.conclusion).toBe("withheld");

    const selectBounded = analyzeSupabaseJsApplicationLinkage({
      ...input,
      sources: [
        ...packageSources(),
        source("src/deep-select.ts", [
          "import { createClient } from '@supabase/supabase-js';",
          "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
          "db.from('documents').select('comments(comments(comments(*)))');"
        ].join("\n"))
      ],
      limits: { maxSelectDepth: 1 }
    });
    expect(selectBounded.truncated).toBe(true);
    expect(selectBounded.coverage.find((entry) =>
      entry.capabilityId === "nested_select_dependencies"
    )?.status).not.toBe("supported");
  });

  it("admits dynamic route parameter names without treating paths as secrets", () => {
    const analysis = analyze([source("src/app/share/[token]/route.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "export async function GET() { return db.from('documents').select('*'); }"
    ].join("\n"))]);

    expect(analysis.result.calls[0]?.path).toBe(
      "src/app/share/[token]/route.ts"
    );
    expect(analysis.result.calls[0]?.location.path).toBe(
      "src/app/share/[token]/route.ts"
    );
  });

  it("projects stable references into the shared graph without authorization verdicts", () => {
    const analysis = analyze([source("src/graph.ts", [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, { db: { schema: 'app' } });",
      "export function loadDocuments() { return db.from('documents').select('comments(*)'); }"
    ].join("\n"))]);
    const references = projectSupabaseApplicationDatabaseReferences(
      analysis.result
    );
    const builder = new InMemoryGraphBuilder("supabase-linkage-test");
    beginSites(builder,[{path:"src/graph.ts"}]);
    builder.addEntity({
      key: moduleKey("application-project", "src/graph.ts"),
      kind: "module",
      name: "src/graph.ts",
      attributes: {}
    });
    const owner = builder.addEntity({
      key: symbolKey(
        "application-project",
        "src/graph.ts",
        "loadDocuments"
      ),
      kind: "symbol",
      name: "loadDocuments",
      attributes: { path: "src/graph.ts" }
    });
    const typescriptGraph = builder.build();
    const databaseObjects = contributeDatabaseCatalogs(
      builder,
      [analysis.catalog]
    );
    const workspace = {
      identity: {
        projectId: "application-project",
        revision: "application-revision",
        worktreeId: "application-worktree",
        overlayId: "application-overlay",
        stagedOverlayId: "staged",
        unstagedOverlayId: "unstaged",
        generatedAt: GENERATED_AT
      },
      inputs: [],
      excludedInputs: []
    } as unknown as GitWorkspaceSnapshot;
    const contribution = contributeApplicationDatabaseReferences(
      builder,
      workspace,
      [PROFILES[0]],
      databaseObjects.objects,
      [references],
      typescriptGraph
    );
    const graph = builder.build();
    const sites = finishSites(builder,contribution.relationDiagnostics);
    expect(references.references[0]?.confidence).toBe("confirmed");
    expect(sites?.total).toBe(0);
    // Keep the same owner and catalog, then exercise the uncertain branch separately.
    const uncertainBuilder = new InMemoryGraphBuilder("supabase-may-linkage-test");
    beginSites(uncertainBuilder,[{path:"src/graph.ts"}]);
    uncertainBuilder.addEntity({key:moduleKey("application-project","src/graph.ts"),kind:"module",name:"src/graph.ts"});
    uncertainBuilder.addEntity({key:symbolKey("application-project","src/graph.ts","loadDocuments"),
      kind:"symbol", name:"loadDocuments", attributes:{path:"src/graph.ts"}});
    const uncertainCatalog = contributeDatabaseCatalogs(uncertainBuilder,[analysis.catalog]);
    const uncertain = contributeApplicationDatabaseReferences(
      uncertainBuilder, workspace, [PROFILES[0]], uncertainCatalog.objects,
      [{...references, references:references.references.map(r=>({...r,confidence:"may" as const}))}],
      typescriptGraph
    );
    const uncertainGraph = uncertainBuilder.build();
    const page = sitePage(finishSites(uncertainBuilder,uncertain.relationDiagnostics),uncertainGraph.snapshotId,
      {snapshotId:uncertainGraph.snapshotId,callerId:owner.id});
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]!.candidateIds.slice().sort()).toEqual(
      [...new Set(graph.edges.filter(e=>e.relation==="reads").map(e=>e.target))].sort());
    expect(page.entries[0]!.block).toBe("symbol_catalog_candidates");
    expect(JSON.stringify(page)).not.toContain("comments(*)");
    expect(contribution.linkedReferences).toBe(1);
    expect(graph.edges.filter((edge) => edge.relation === "reads"))
      .toHaveLength(3);
    expect(graph.edges.some((edge) =>
      edge.source === owner.id && edge.relation === "contains"
    )).toBe(true);
    const applicationProjection = {
      entities: graph.entities.filter((entity) => entity.kind === "query"),
      edges: graph.edges.filter((edge) =>
        edge.evidence.some((item) =>
          item.extractorId === "application-database-reference-contributor"
        )
      )
    };
    expect(JSON.stringify(applicationProjection)).not.toMatch(
      /authenticated|bypassrls|production|credential/iu
    );
  });
});
