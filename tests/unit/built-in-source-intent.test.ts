import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  prepareBuiltInSourceIntent
} from "../../src/adapters/database/index.js";
import { SqliteAtlasStore } from
  "../../src/adapters/sqlite/sqlite-atlas-store.js";
import { readApplicationSources } from "../../src/adapters/database/postgresql/built-in-source-intent.js";
import { diagnoseFiles } from "../../src/core/application/change-workflow.js";
import { discoverGitWorkspace, LocalAtlasDaemon, resolveEntityReference } from
  "../../src/core/index.js";

const temporaryDirectories: string[] = [];

function fixture(options: {
  readonly includeConfig?: boolean;
  readonly migrationSql?: string;
} = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-built-in-source-"));
  temporaryDirectories.push(root);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      dependencies: {
        "@supabase/supabase-js": "^2.50.0",
        next: "^15.2.0"
      }
    }),
    "package-lock.json": JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: {
          "@supabase/supabase-js": "^2.50.0",
          next: "^15.2.0"
        } },
        "node_modules/@supabase/supabase-js": { version: "2.50.0" },
        "node_modules/next": { version: "15.2.4" }
      }
    }),
    "tests/stress/package.json": JSON.stringify({
      dependencies: { "@supabase/supabase-js": "^1.0.0" }
    }),
    "src/app/api/accounts/[token]/route.ts": "\ufeff" + [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY!);",
      "export async function GET() { return db.from('accounts').select('id'); }",
      "export async function POST() { return db.from('accounts').insert({ id: 1 }); }"
    ].join("\n"),
    "src/actions/accounts.ts": [
      "'use server';",
      "export async function saveAccount() { return true; }"
    ].join("\n"),
    "src/types/database.ts": [
      "export type Database = {",
      "  public: {",
      "    Tables: { accounts: { Row: { id: number } } },",
      "    Views: {},",
      "    Functions: {},",
      "    Enums: {}",
      "  }",
      "};"
    ].join("\n"),
    "docs/example module/types.ts": "export const ignored = true;",
    "supabase/migrations/20260729090000_accounts.sql": [
      options.migrationSql ?? [
        "CREATE TABLE public.accounts(id bigint PRIMARY KEY);",
        "ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;"
      ].join("\n")
    ].join("\n")
  };
  if (options.includeConfig !== false) {
    files["supabase/config.toml"] =
      "project_id = \"atlas-built-in-fixture\"\n";
  }
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "atlas@example.test"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Impact Atlas Tests"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "fixture"], {
    cwd: root,
    stdio: "ignore"
  });
  return root;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("built-in source-intent orchestration", () => {
  it("binds a declared PostgreSQL connection only at unchanged driver calls in the selected profile", async () => {
    const root = fixture({ migrationSql: [
      "CREATE SCHEMA inventory;",
      "CREATE TABLE inventory.item(id bigint);",
      "CREATE TABLE public.item(id bigint);",
      "CREATE TABLE public.only_elsewhere(id bigint);"
    ].join("\n") });
    const manifest = path.join(root,"package.json");
    const pkg = JSON.parse(readFileSync(manifest,"utf8"));
    pkg.impactAtlas = {postgresConnections:[
      {variable:"INVENTORY_URL",profile:"node:development",migrationRoot:"supabase",defaultNamespace:"inventory"}
    ]};
    writeFileSync(manifest,JSON.stringify(pkg));
    const sql = "src/catalog-check.ts";
    writeFileSync(path.join(root,sql),[
      "import {Pool} from 'pg';",
      "const known = new Pool({connectionString: process.env.INVENTORY_URL});",
      "const other = new Pool({connectionString: process.env.OTHER_URL});",
      "const replaced = new Pool({connectionString: process.env.INVENTORY_URL});",
      "replaced.query = () => Promise.resolve();",
      "export function read() { return known.query('SELECT id FROM item'); }",
      "export function wrong() { return other.query('SELECT id FROM item'); }",
      "export function shadow(known: {query(sql: string): void}) { known.query('SELECT id FROM item'); }",
      "export function mutate() { return replaced.query('SELECT id FROM item'); }",
      "export function otherNamespace() { return known.query('SELECT id FROM only_elsewhere'); }",
      "const url = process.env.INVENTORY_URL;",
      "const make = () => {return new Pool({connectionString: url, max: 1});};",
      "const fromFactory = make();",
      "export function factoryQuery() { return fromFactory.query('SELECT id FROM item'); }",
      "const override = new Pool({connectionString: url, database: 'other'});",
      "export function differentDb() { return override.query('SELECT id FROM item'); }"
    ].join("\n"));
    const state = mkdtempSync(path.join(tmpdir(),"atlas-connection-catalog-"));
    temporaryDirectories.push(state);
    const store = new SqliteAtlasStore(path.join(state,"atlas.sqlite"));
    try {
      const profiles = ["node:development","node:test"];
      const prepared = prepareBuiltInSourceIntent(discoverGitWorkspace(root),profiles);
      expect(prepared.graphExtensions.flatMap(extension => [...extension.applicationQueryConnectionCatalogs?.keys() ?? []])
        .map(key => { const [file,line,,profile] = JSON.parse(key); return [file,line,profile]; }))
        .toEqual([[sql,6,"node:development"],[sql,10,"node:development"],[sql,14,"node:development"]]);
      const daemon = new LocalAtlasDaemon(store,createBuiltInDatabaseAdapterRegistry());
      const {index} = await daemon.indexAndPublish(root,profiles,"full",prepared.analysisContextId,
        prepared.catalogs,undefined,undefined,prepared.graphExtensions);
      const names = new Map(index.graph.entities.map(entity => [entity.id,entity.name]));
      expect(index.graph.entities.find(entity => entity.kind === "query" && entity.attributes.path === sql &&
        entity.attributes.startLine === 6 && entity.attributes.profileId === "node:development")?.attributes)
        .toMatchObject({catalogBinding:"declared_postgres_connection",analysisStatus:"supported"});
      const links = index.graph.edges.filter(edge => edge.relation === "reads" &&
        edge.evidence.some(evidence => evidence.location?.path === sql));
      expect(links).toHaveLength(2);
      expect(links.map(edge => names.get(edge.target))).toEqual(["inventory.item","inventory.item"]);
      const positions=links.flatMap(edge=>edge.evidence.filter(item=>item.profile === "node:development")
        .map(item=>item.location?.startLine));
      expect(positions.sort((a,b)=>(a ?? 0)-(b ?? 0))).toEqual([6,14]);
    } finally {store.close();}
  });

  it("uses a plain aliased caller to bind a conditional RPC to one schema", async () => {
    const root = fixture({ migrationSql: [
      "CREATE SCHEMA app;",
      "CREATE FUNCTION app.lookup_item(item_id bigint, strict_mode boolean DEFAULT false) RETURNS bigint LANGUAGE sql AS $$ SELECT item_id $$;",
      "CREATE FUNCTION public.lookup_item(item_id bigint, strict_mode boolean DEFAULT false) RETURNS bigint LANGUAGE sql AS $$ SELECT item_id $$;"
    ].join("\n") });
    writeFileSync(path.join(root,"tsconfig.json"),JSON.stringify({
      compilerOptions:{baseUrl:".",paths:{"@/*":["src/*"]}}
    }));
    writeFileSync(path.join(root,"supabase/config.toml"),
      'project_id = "atlas-fixture"\n[api]\nenabled = true\nschemas = ["app", "public"]\n[db]\nmajor_version = 17\n');
    const route = "src/app/api/accounts/[token]/route.ts";
    writeFileSync(path.join(root,route),[
      "import { run } from '@/service';",
      "export function POST(flag: boolean) { return run({id: 1, ...(flag ? {strict: true} : {})}); }"
    ].join("\n"));
    writeFileSync(path.join(root,"src/service.ts"),[
      "import { createClient } from '@supabase/supabase-js';",
      "const make = () => createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY, {db:{schema:'app'}});",
      "export function run(input: {client?: ReturnType<typeof make>; id: number; strict?: boolean}) {",
      "  const db = input.client ?? make();",
      "  return db.rpc('lookup_item', {item_id: input.id, ...(input.strict ? {strict_mode: true} : {})});",
      "}"
    ].join("\n"));
    const state = mkdtempSync(path.join(tmpdir(),"atlas-rpc-caller-state-"));
    temporaryDirectories.push(state);
    const store = new SqliteAtlasStore(path.join(state,"atlas.sqlite"));
    try {
      const prepared = prepareBuiltInSourceIntent(discoverGitWorkspace(root),["node:test"]);
      const daemon = new LocalAtlasDaemon(store,createBuiltInDatabaseAdapterRegistry());
      const {index} = await daemon.indexAndPublish(root,["node:test"],"full",
        prepared.analysisContextId,prepared.catalogs,undefined,undefined,prepared.graphExtensions);
      const query = resolveEntityReference(index,"src/service.ts:5:rpc");
      expect(query.attributes.terminalState).toBe("LINKED");
      const executes = index.graph.edges.filter(edge => edge.source === query.id && edge.relation === "executes");
      expect(executes).toHaveLength(1);
      expect(executes[0]?.evidence).toContainEqual(expect.objectContaining({confidence:"may"}));
      expect(index.graph.entities.find(entity => entity.id === executes[0]?.target)?.name)
        .toBe("app.lookup_item(bigint,boolean)");
    } finally {
      store.close();
    }
  });

  it("reserves the existing application source budget before admitting newly supported bundles", () => {
    const root = fixture();
    mkdirSync(path.join(root, "public"));
    const bundle = Buffer.alloc(7.5 * 1024 * 1024, "a");
    for (let i = 0; i < 17; i++) writeFileSync(path.join(root, "public", `bundle-${i}.mjs`), bundle);
    const route = "src/app/api/accounts/[token]/route.ts";
    const content = readFileSync(path.join(root, route), "utf8");
    writeFileSync(path.join(root, route), content + "\n//" + "a".repeat(1024 * 1024));
    const result = readApplicationSources(discoverGitWorkspace(root));
    expect(result.sources.some(file => file.path === route)).toBe(true);
    expect(result.failures).toEqual(expect.arrayContaining([expect.objectContaining({
      path: expect.stringMatching(/^public\/bundle-/u), message: "Application source-set byte limit reached."
    })]));
    expect(result.failures.some(file => file.path === route)).toBe(false);
  });

  it("keeps Supabase dependencies in large JavaScript and BOM-marked TypeScript sources", async () => {
    const root = fixture();
    const large = "src/large.mjs";
    const utf16 = "src/encoded.ts";
    const overLimit = "src/over-limit.mjs";
    const script = [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "export function read() { return db.from('accounts').select('id'); }"
    ].join("\n");
    writeFileSync(path.join(root, large), script + '\nconst embedded = "' + "A".repeat(4 * 1024 * 1024) + '";\n');
    writeFileSync(path.join(root, utf16), Buffer.from("\uFEFF" + script, "utf16le"));
    writeFileSync(path.join(root, overLimit), script + "\n// " + "A".repeat(8 * 1024 * 1024));
    const state = mkdtempSync(path.join(tmpdir(), "atlas-source-admission-proof-"));
    temporaryDirectories.push(state);
    const store = new SqliteAtlasStore(path.join(state, "atlas.sqlite"));
    try {
      const daemon = new LocalAtlasDaemon(store, createBuiltInDatabaseAdapterRegistry());
      const prepared = prepareBuiltInSourceIntent(discoverGitWorkspace(root), ["node:test"]);
      const { index } = await daemon.indexAndPublish(root, ["node:test"], "full", prepared.analysisContextId,
        prepared.catalogs, undefined, undefined, prepared.graphExtensions);
      const target = resolveEntityReference(index, "@supabase/supabase-js");
      for (const file of [large, utf16]) {
        const source = resolveEntityReference(index, `${file}#read`);
        expect(index.scope.parseFailures.some(item => item.path === file)).toBe(false);
        expect(index.graph.edges.filter(edge => edge.source === source.id && edge.target === target.id &&
          edge.relation === "may_call" && edge.evidence.some(item => item.location?.path === file))).toHaveLength(2);
      }
      expect(index.scope.parseFailures).toEqual(expect.arrayContaining([expect.objectContaining({
        path: overLimit, extractorId: "built-in-application-source-admission", message: expect.stringContaining("input_too_large")
      })]));
    } finally {
      store.close();
    }
  });

  it("reconciles exact Supabase fluent call sites into inferred package edges", async () => {
    const root = fixture();
    const route = "src/app/api/accounts/[token]/route.ts";
    writeFileSync(path.join(root, route), [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY!);",
      "export function GET() { return db.from('accounts').select('id').eq('id', 1).single(); }",
      "export function unmodeled() { return db.from('accounts').select('id').unmodeled().eq('id', 1); }",
      "export function shadow(db: any) { return db.from('accounts').select('id').eq('id', 1); }"
    ].join("\n"), "utf8");
    const script = "scripts/check-accounts.mjs";
    mkdirSync(path.join(root, "scripts"));
    writeFileSync(path.join(root, script), [
      "import { createClient } from '@supabase/supabase-js';",
      "const db = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "export function read() { return db.from('accounts').select('id').eq('id', 1); }",
      "export function download() { return db.storage.from('documents').download('resume.pdf'); }",
      "export function shadow(db) { return db.storage.from('documents').download('resume.pdf'); }"
    ].join("\n"), "utf8");
    const lazy = "scripts/lazy-accounts.ts";
    writeFileSync(path.join(root, "src", "factory.ts"), [
      "import { createClient } from '@supabase/supabase-js';",
      "export function createServiceClient() {",
      "  return createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY!);",
      "}"
    ].join("\n"), "utf8");
    writeFileSync(path.join(root, "src", "different.ts"),
      "export const createClient = () => ({ from: () => ({ select: () => [] }) });", "utf8");
    writeFileSync(path.join(root, lazy), [
      "function readThrough(supabase: any) { return supabase.from('accounts').select('id').eq('id', 1); }",
      "export async function check() {",
      "  const { createServiceClient: make } = await import('../src/factory.js');",
      "  return readThrough(make());",
      "}",
      "export async function namespace() {",
      "  const factories = await import('../src/factory.js');",
      "  const supabase = factories.createServiceClient();",
      "  return supabase.from('accounts').select('id');",
      "}"
    ].join("\n"), "utf8");
    const shadowScript = "scripts/shadow-client.ts";
    writeFileSync(path.join(root, shadowScript), [
      "import { createClient } from '@supabase/supabase-js';",
      "export async function shadow() {",
      "  {",
      "    const { createClient } = await import('../src/different.js');",
      "    const supabase = createClient();",
      "    return supabase.from('accounts').select('id');",
      "  }",
      "}"
    ].join("\n"), "utf8");
    const state = mkdtempSync(path.join(tmpdir(), "atlas-external-call-proof-"));
    temporaryDirectories.push(state);
    const store = new SqliteAtlasStore(path.join(state, "atlas.sqlite"));
    try {
      const daemon = new LocalAtlasDaemon(store, createBuiltInDatabaseAdapterRegistry());
      const prepared = prepareBuiltInSourceIntent(discoverGitWorkspace(root), ["node:test"]);
      const { index } = await daemon.indexAndPublish(
        root, ["node:test"], "full", prepared.analysisContextId, prepared.catalogs,
        undefined, undefined, prepared.graphExtensions
      );
      const dependency = resolveEntityReference(index, "@supabase/supabase-js");
      const calls = (name: string, file = route) => index.graph.edges.filter((edge) =>
        edge.source === resolveEntityReference(index, `${file}#${name}`).id &&
        edge.target === dependency.id && edge.relation === "may_call"
      );
      const methods = (name: string, file = route) => {
        const lines = readFileSync(path.join(root, file), "utf8").split("\n");
        return calls(name, file).map((edge) => {
          const location = edge.evidence[0]?.location;
          if (location?.endColumn === undefined) throw new Error("The call site has no complete source range.");
          expect(location.path).toBe(file);
          expect(location.startLine).toBe(location.endLine);
          const expression = lines[location.startLine - 1]!.slice(location.startColumn - 1, location.endColumn - 1);
          return expression.match(/\.(\w+)\([^()]*\)$/u)?.[1];
        }).sort();
      };
      expect(methods("GET")).toEqual(["eq", "from", "select", "single"]);
      expect(methods("unmodeled")).toEqual(["from", "select"]);
      expect(calls("shadow")).toHaveLength(0);
      expect(methods("read", script)).toEqual(["eq", "from", "select"]);
      expect(methods("download", script)).toEqual(["download", "from"]);
      expect(calls("shadow", script)).toHaveLength(0);
      // The local helper receives the client returned by the imported Supabase factory.
      expect(methods("readThrough", lazy)).toEqual(["eq", "from", "select"]);
      expect(methods("namespace", lazy)).toEqual(["from", "select"]);
      expect(calls("shadow", shadowScript)).toHaveLength(0);
      const sourceFactory = resolveEntityReference(index, `${shadowScript}#shadow`).id;
      const localTargets = new Set(index.graph.entities.filter((entity) =>
        entity.kind === "symbol" && entity.attributes.path === "src/different.ts").map((entity) => entity.id));
      expect(index.graph.edges.some((edge) => edge.source === sourceFactory && localTargets.has(edge.target) &&
        edge.relation === "may_call" &&
        edge.evidence.some((item) => item.location?.path === shadowScript && item.location.startLine === 6))).toBe(true);
      expect(index.graph.entities.some((entity) =>
        entity.kind === "query" && entity.attributes.targetName === "documents"
      )).toBe(false);
      expect(calls("GET").every((edge) => edge.evidence[0]?.confidence === "may")).toBe(true);
      const unsupported = index.relationDiagnostics?.summary.primaryReasonTotals
        .find((item) => item.primaryReason === "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED");
      expect(unsupported?.count).toBe(6);
    } finally {
      store.close();
    }
  });

  it("projects an exact source index onto a corroborated relation frontier",
    async () => {
      const root = fixture({
        migrationSql: [
          "CREATE UNIQUE INDEX idx_accounts_exact ON public.accounts(id);",
          "CREATE TABLE public.accounts(id bigint PRIMARY KEY);"
        ].join("\n")
      });
      const state = mkdtempSync(path.join(tmpdir(), "atlas-index-projection-"));
      temporaryDirectories.push(state);
      const store = new SqliteAtlasStore(path.join(state, "atlas.sqlite"));
      const daemon = new LocalAtlasDaemon(
        store,
        createBuiltInDatabaseAdapterRegistry()
      );
      try {
        const workspace = discoverGitWorkspace(root);
        const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
        const published = await daemon.indexAndPublish(
          root,
          ["node:test"],
          "full",
          prepared.analysisContextId,
          prepared.catalogs,
          undefined,
          undefined,
          prepared.graphExtensions
        );
        const table = published.index.graph.entities.find((entity) =>
          entity.kind === "database_object" &&
          entity.name === "public.accounts" &&
          ["table", "relation_frontier"].includes(
            String(entity.attributes.objectKind)
          )
        );
        const projected = published.index.graph.entities.find((entity) =>
          entity.kind === "database_object" &&
          entity.name === "public.idx_accounts_exact" &&
          entity.attributes.objectKind === "index"
        );
        expect(projected?.attributes).toMatchObject({
          currentLocalDefinition: true,
          deployedTruthClaimed: false
        });
        expect(resolveEntityReference(
          published.index,
          "idx_accounts_exact"
        ).id).toBe(projected?.id);
        expect(published.index.graph.edges.some((edge) =>
          edge.source === table?.id && edge.target === projected?.id &&
          edge.relation === "applies_to"
        )).toBe(true);
      } finally {
        store.close();
      }
    });

  it("admits a deterministic config-less partial catalog", () => {
    const root = fixture({ includeConfig: false });
    const first = prepareBuiltInSourceIntent(
      discoverGitWorkspace(root),
      ["node:test"]
    );
    const second = prepareBuiltInSourceIntent(
      discoverGitWorkspace(root),
      ["node:test"]
    );

    expect(first.discovery.projects).toHaveLength(1);
    expect(first.discovery.projects[0]?.config).toBeUndefined();
    expect(first.discovery.projects[0]?.issues).toContainEqual(
      expect.objectContaining({ code: "config_missing", severity: "warning" })
    );
    expect(first.catalogs).toHaveLength(1);
    expect(first.catalogs[0]?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "SUPABASE_CONFIG_MISSING",
        severity: "warning"
      })
    );
    expect(first.catalogs[0]?.coverage).toContainEqual(
      expect.objectContaining({
        subject: "source_intent.configuration",
        status: "partial"
      })
    );
    expect(first.catalogs[0]?.engine).toBeUndefined();
    expect(second.catalogs[0]?.id).toBe(first.catalogs[0]?.id);
    expect(second.catalogs[0]?.contentId).toBe(first.catalogs[0]?.contentId);
  });

  it("keeps unsupported SQL visible without erasing supported source facts", () => {
    const root = fixture({
      includeConfig: false,
      migrationSql: [
        "DO $$ BEGIN PERFORM 1; END $$;",
        "CREATE TABLE public.accounts(id bigint PRIMARY KEY);"
      ].join("\n")
    });
    const prepared = prepareBuiltInSourceIntent(
      discoverGitWorkspace(root),
      ["node:test"]
    );

    expect(prepared.catalogs).toHaveLength(1);
    expect(prepared.catalogs[0]?.objects).toContainEqual(
      expect.objectContaining({
        kind: "table",
        identity: expect.objectContaining({
          namespace: ["public"],
          name: "accounts"
        })
      })
    );
    expect(prepared.catalogs[0]?.coverage.some((entry) =>
      entry.status !== "supported"
    )).toBe(true);
  });

  it("publishes routes, actions and direct tests in a Next.js project without a SQL catalog", async () => {
    const root = fixture();
    rmSync(path.join(root, "supabase"), { recursive: true });
    const lockPath = path.join(root, "package-lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    lock.packages["node_modules/vitest"] = { version: "4.1.0" };
    writeFileSync(lockPath, JSON.stringify(lock));
    writeFileSync(path.join(root, "tests", "route.test.ts"),
      "import { GET } from '../src/app/api/accounts/[token]/route';\nit('calls', () => GET());\n");
    const workspace = discoverGitWorkspace(root);
    const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
    expect(prepared.catalogs).toHaveLength(0);
    const state = mkdtempSync(path.join(tmpdir(), "atlas-next-only-"));
    temporaryDirectories.push(state);
    const store = new SqliteAtlasStore(path.join(state, "atlas.sqlite"));
    try {
      const daemon = new LocalAtlasDaemon(store, createBuiltInDatabaseAdapterRegistry());
      const { index } = await daemon.indexAndPublish(root, ["node:test"], "full",
        prepared.analysisContextId, [], undefined, undefined, prepared.graphExtensions);
      const route = resolveEntityReference(index, "GET /api/accounts/[token]");
      const test = index.graph.entities.find((item) => item.kind === "test" && item.attributes.path === "tests/route.test.ts");
      expect(index.graph.edges.some((edge) => edge.source === test?.id && edge.target === route.id && edge.relation === "tests")).toBe(true);
      expect(index.graph.entities.some((item) => item.kind === "api_operation" && item.name === "saveAccount")).toBe(true);
      expect(index.graph.entities.some((item) => item.kind === "database_object")).toBe(false);
    } finally {
      store.close();
    }
  });

  it("follows resolved Database lookups to one catalog member and one column", async () => {
    const root = fixture({ migrationSql: [
      "CREATE TABLE public.accounts(id bigint PRIMARY KEY, label text);",
      "CREATE TABLE public.invoices(id bigint);",
      "CREATE FUNCTION public.choose_asset(zip text) RETURNS text LANGUAGE sql AS $$ SELECT zip $$;",
      "CREATE FUNCTION public.choose_asset(id bigint) RETURNS bigint LANGUAGE sql AS $$ SELECT id $$;",
      "CREATE FUNCTION public.lookup_account(p_id bigint) RETURNS bigint LANGUAGE sql AS $$ SELECT p_id $$;"
    ].join("\n") });
    const write = (file: string, contents: string) => writeFileSync(path.join(root, "src", file), contents, "utf8");
    write("types/database.ts", "export interface Database { public: { Tables: { accounts: { Row: { id: number, label: string } }, invoices: { Row: { id: number } } }, Functions: { choose_asset: { Args: { id: number }, Returns: number } | { Args: { zip: string }, Returns: string }, missing_in_catalog: { Args: {}, Returns: string }, lookup_account: { Args: { p_id: number }, Returns: number } } } }");
    write("barrel.ts", "export type { Database as Schema } from './types/database';");
    write("accounts.ts", [
      "import type { Schema as S } from './barrel';",
      "type Account = S['public']['Tables']['accounts'];",
      "export type AccountId = Account['Row']['id'];",
    ].join("\n"));
    write("invoices.ts", "import type { Database } from './types/database'; export type Invoice = Database['public']['Tables']['invoices']['Row'];");
    write("lookup.ts", "import type { Database } from './types/database'; export type Input = Database['public']['Functions']['lookup_account']['Args']['p_id'];");
    write("other.ts", "export interface Database { public: { Functions: { lookup_account: { Args: { p_id: number } } } } }");
    write("unrelated.ts", "import type { Database } from './other'; export type OtherInput = Database['public']['Functions']['lookup_account']['Args']['p_id'];");
    write("shadow.ts", "import type { Database as S } from './types/database'; export type Local<S extends any> = S['public']['Tables']['accounts'];");
    write("dynamic.ts", "import type { Database } from './types/database'; export type Chosen<K extends keyof Database['public']['Tables']> = Database['public']['Tables'][K];");
    const state = mkdtempSync(path.join(tmpdir(), "atlas-members-state-"));
    temporaryDirectories.push(state);
    const store = new SqliteAtlasStore(path.join(state, "atlas.sqlite"));
    try {
      const prepared = prepareBuiltInSourceIntent(discoverGitWorkspace(root), ["node:test"]);
      const daemon = new LocalAtlasDaemon(store, createBuiltInDatabaseAdapterRegistry());
      const { index } = await daemon.indexAndPublish(root, ["node:test"], "full",
        prepared.analysisContextId, prepared.catalogs, undefined, undefined, prepared.graphExtensions);
      const {graph} = index;
      const byId = new Map(graph.entities.map(e => [e.id, e]));
      const incoming = (id: string) => graph.edges.filter(e => e.target === id && e.relation === "references").map(e => byId.get(e.source)!);
      const member = (keys: string[]) => graph.entities.find(e =>
        e.attributes.selector === JSON.stringify(["public", "Tables", ...keys]))!;
      expect(index.relationDiagnostics?.summary.producerTotals).toContainEqual(expect.objectContaining({
        producerId: "supabase_generated_database_types", count: 1
      }));
      const overloads = graph.entities.filter(e => e.attributes.path === "src/types/database.ts" &&
        e.attributes.selector === JSON.stringify(["public", "Functions", "choose_asset"]));
      expect(overloads.map(e => e.attributes.sqlOverload).sort()).toEqual(["public.choose_asset(bigint)", "public.choose_asset(text)"]);
      for (const variant of overloads) {
        expect(graph.edges.filter(e => e.source === variant.id && e.relation === "references")
          .map(e => byId.get(e.target)?.name)).toEqual([variant.attributes.sqlOverload]);
      }
      const rpc = graph.entities.find(e => e.name === "public.lookup_account(bigint)")!;
      const files = diagnoseFiles(index, rpc.id).impact!.files.map(f => f.path);
      expect(files).toContain("src/lookup.ts");
      expect(files).not.toContain("src/accounts.ts");
      expect(files).not.toContain("src/dynamic.ts");
      const key = JSON.stringify(["public", "Functions", "lookup_account", "Args", "p_id"]);
      const arg = graph.entities.find(e => e.attributes.path === "src/types/database.ts" && e.attributes.selector === key)!;
      expect(incoming(arg.id).map(e => e.name)).toEqual(["Input"]);
      const account = member(["accounts"]);
      const field = member(["accounts", "Row", "id"]);
      expect(incoming(account.id).map(e => e.name)).toContain("Account");
      expect(incoming(field.id).map(e => e.name)).toContain("AccountId");
      expect(incoming(member(["invoices", "Row"]).id).map(e => e.name)).toContain("Invoice");
      for (const e of graph.edges.filter(e => byId.get(e.target)?.attributes.objectKind === "generated_type_member"))
        expect(["src/shadow.ts", "src/dynamic.ts"]).not.toContain(byId.get(e.source)?.attributes.path);
      const column = graph.entities.find(e => e.attributes.objectKind === "generated_column_contract" && e.name === "public.accounts.id")!;
      expect(incoming(column.id).map(e => e.id)).toContain(field.id);
      const sibling = graph.entities.find(e => e.attributes.objectKind === "generated_column_contract" && e.name === "public.accounts.label")!;
      expect(incoming(sibling.id).map(e => e.id)).not.toContain(field.id);
    } finally { store.close(); }
  });

  it("publishes database, Supabase, route, and Server Action projections",
    async () => {
      const root = fixture();
      const state = mkdtempSync(path.join(tmpdir(), "atlas-built-in-state-"));
      temporaryDirectories.push(state);
      const store = new SqliteAtlasStore(path.join(state, "atlas.sqlite"));
      const daemon = new LocalAtlasDaemon(
        store,
        createBuiltInDatabaseAdapterRegistry()
      );
      try {
        const workspace = discoverGitWorkspace(root);
        const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
        const published = await daemon.indexAndPublish(
          root,
          ["node:test"],
          "full",
          prepared.analysisContextId,
          prepared.catalogs,
          undefined,
          undefined,
          prepared.graphExtensions
        );
        const graph = published.index.graph;
        const kinds = new Set(graph.entities.map((entity) => entity.kind));
        expect(prepared.catalogs).toHaveLength(1);
        expect(kinds.has("database_object")).toBe(true);
        expect(kinds.has("generated_artifact")).toBe(true);
        expect(kinds.has("query")).toBe(true);
        expect(kinds.has("route")).toBe(true);
        expect(kinds.has("api_operation")).toBe(true);
        expect(graph.edges.some((edge) => edge.relation === "reads")).toBe(true);
        const generated = graph.entities.find((entity) =>
          entity.kind === "generated_artifact"
        );
        const account = graph.entities.find((entity) =>
          entity.kind === "database_object" &&
          entity.name === "public.accounts"
        );
        const corroboration = graph.edges.find((edge) =>
          edge.source === generated?.id &&
          edge.target === account?.id &&
          edge.relation === "references"
        );
        expect(generated?.attributes.sourceTruthClass).toBe(
          "SOURCE_GENERATED_TYPE"
        );
        expect(corroboration?.evidence[0]?.sourceTruthClass).toBe(
          "SOURCE_GENERATED_TYPE"
        );
        expect(corroboration?.evidence[0]?.detail).toContain(
          "not deployed verification"
        );
        const databaseType = graph.entities.find((entity) =>
          entity.kind === "symbol" && entity.name === "Database" &&
          entity.attributes.path === "src/types/database.ts"
        );
        const generatedIdColumn = graph.entities.find((entity) =>
          entity.kind === "database_object" &&
          entity.name === "public.accounts.id" &&
          entity.attributes.objectKind === "generated_column_contract"
        );
        expect(databaseType).toBeDefined();
        expect(generatedIdColumn?.attributes.deployedTruthClaimed).toBe(false);
        expect(graph.edges.some((edge) =>
          edge.source === databaseType?.id &&
          edge.target === generatedIdColumn?.id &&
          edge.relation === "contains"
        )).toBe(true);
        expect(graph.edges.some((edge) =>
          edge.source === account?.id &&
          edge.target === generatedIdColumn?.id &&
          edge.relation === "contains"
        )).toBe(true);
        expect(graph.edges.filter((edge) =>
          edge.target === generatedIdColumn?.id
        ).map((edge) => edge.relation)).toEqual(
          expect.arrayContaining(["reads", "writes"])
        );
        expect(graph.edges.some((edge) => edge.relation === "exposes")).toBe(true);
        expect(
          daemon.readLatestCurrent(root, ["node:test"])?.graph.snapshotId
        ).toBe(graph.snapshotId);
        const refreshedWorkspace = discoverGitWorkspace(root);
        const refreshed = prepareBuiltInSourceIntent(
          refreshedWorkspace,
          ["node:test"]
        );
        const incremental = await daemon.indexAndPublish(
          root,
          ["node:test"],
          "incremental",
          refreshed.analysisContextId,
          refreshed.catalogs,
          undefined,
          undefined,
          refreshed.graphExtensions
        );
        expect(incremental.index.graph.entities.length).toBe(
          graph.entities.length
        );
        expect(incremental.index.graph.edges.length).toBe(graph.edges.length);
        expect(new Set(incremental.index.graph.entities.map((entity) =>
          `${entity.kind}\u0000${entity.name}`
        ))).toEqual(new Set(graph.entities.map((entity) =>
          `${entity.kind}\u0000${entity.name}`
        )));
      } finally {
        store.close();
      }
    }, 30_000);
});
