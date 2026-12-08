import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  postgresqlDatabaseAdapter,
  prepareBuiltInSourceIntent
} from "../../src/adapters/database/index.js";
import {
  analysisContextIdForDatabaseCatalogs,
  AtlasEngine,
  createDatabaseCatalog,
  currentDatabaseCatalogGraph,
  DATABASE_CATALOG_GRAPH_DIAGNOSTIC_PRODUCER_VERSION,
  DATABASE_CATALOG_GRAPH_SNAPSHOT_KEY,
  DATABASE_SEMANTIC_IDENTITY_VERSION,
  discoverGitWorkspace,
  impactQuery,
  pathQuery,
  resolveEntityReference,
  validateApplicationQueryResolutionPolicy,
  type ApplicationQueryResolutionPolicy,
  type DatabaseCatalog,
  type GitWorkspaceSnapshot
} from "../../src/core/index.js";

function repository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-database-graph-"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "index.ts"), "export {};\n", "utf8");
  writeFileSync(
    path.join(root, "schema.sql"),
    "create table accounts(id integer);\n",
    "utf8"
  );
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

interface SourceCatalogOptions {
  readonly attributeVersion?: number;
  readonly evidencePath?: string;
  readonly evidenceRevision?: string;
  readonly evidenceDetail?: string;
  readonly diagnosticError?: boolean;
  readonly evidenceStale?: boolean;
  readonly profiles?: readonly string[];
  readonly objectName?: string;
  readonly includeViewReference?: boolean;
}

function sourceCatalog(
  workspace: GitWorkspaceSnapshot,
  options: SourceCatalogOptions = {}
): DatabaseCatalog {
  return createDatabaseCatalog({
    layer: "source_intent",
    context: {
      kind: "workspace",
      projectId: workspace.identity.projectId,
      revision: workspace.identity.revision,
      worktreeId: workspace.identity.worktreeId,
      overlayId: workspace.identity.overlayId,
      profiles: options.profiles ?? ["node:test"]
    },
    adapter: postgresqlDatabaseAdapter.identity,
    capabilities: [{
      capabilityId: "catalog.objects",
      status: "supported"
    }, {
      capabilityId: "application_query.static_targets",
      status: "partial",
      reason: "Fixture supports the bounded generic SQL subset."
    }],
    coverage: [{
      subject: "database source schema",
      status: "supported",
      extractorId: "fixture",
      extractorVersion: "1"
    }],
    diagnostics: options.diagnosticError === true
      ? [{
        code: "FIXTURE_ERROR",
        severity: "error",
        message: "Fixture extraction failed.",
        adapterId: "fixture.postgresql"
      }]
      : [],
    objects: [{
      kind: "table",
      identity: {
        namespace: ["public"],
        name: options.objectName ?? "accounts"
      },
      attributes: { version: options.attributeVersion ?? 1 },
      references: [],
      evidence: [{
        kind: "extracted",
        confidence: "confirmed",
        extractorId: "fixture",
        extractorVersion: "1",
        revision:
          options.evidenceRevision ?? workspace.identity.revision,
        profile: "node:test",
        provenance: "static_source",
        validFrom: workspace.identity.generatedAt,
        stale: options.evidenceStale ?? false,
        ...(options.evidenceDetail === undefined
          ? {}
          : { detail: options.evidenceDetail }),
        location: {
          path: options.evidencePath ?? "schema.sql",
          startLine: 1,
          startColumn: 1
        }
      }]
    }, ...(options.includeViewReference === true
      ? [{
          kind: "view",
          identity: {
            namespace: ["public"],
            name: "account_listing"
          },
          attributes: {},
          references: [{
            relation: "reads",
            target: {
              family: "postgresql",
              dialect: "postgresql",
              kind: "table",
              identity: {
                namespace: ["public"],
                name: options.objectName ?? "accounts"
              }
            },
            evidence: [{
              kind: "extracted",
              confidence: "confirmed",
              extractorId: "fixture",
              extractorVersion: "1",
              revision:
                options.evidenceRevision ?? workspace.identity.revision,
              profile: "node:test",
              provenance: "static_source",
              validFrom: workspace.identity.generatedAt,
              stale: options.evidenceStale ?? false,
              location: {
                path: options.evidencePath ?? "schema.sql",
                startLine: 1,
                startColumn: 1
              }
            }]
          }],
          evidence: [{
            kind: "extracted",
            confidence: "confirmed",
            extractorId: "fixture",
            extractorVersion: "1",
            revision:
              options.evidenceRevision ?? workspace.identity.revision,
            profile: "node:test",
            provenance: "static_source",
            validFrom: workspace.identity.generatedAt,
            stale: options.evidenceStale ?? false,
            location: {
              path: options.evidencePath ?? "schema.sql",
              startLine: 1,
              startColumn: 1
            }
          }]
        }] as const
      : [])],
    generatedAt: workspace.identity.generatedAt
  });
}

function index(
  root: string,
  catalog: DatabaseCatalog,
  policy: ApplicationQueryResolutionPolicy = { bindings: [] }
) {
  return new AtlasEngine({
    databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry()
  }).index(
    root,
    ["node:test"],
    "full",
    analysisContextIdForDatabaseCatalogs([catalog]),
    [catalog],
    policy
  );
}

function queryIdAtLine(
  result: ReturnType<typeof index>,
  line: number
): string {
  const queryId = result.graph.entities.find((entity) =>
    entity.kind === "query" &&
    entity.attributes.startLine === line
  )?.attributes.queryId;
  if (typeof queryId !== "string") {
    throw new Error(`Expected a query entity at line ${line}.`);
  }
  return queryId;
}

describe("database graph publication invariants", () => {
  it("separates nested source catalogs and keeps an unbound client query without fabricating a target", () => {
    const root = repository();
    try {
      for (const folder of ["apps/dashboard", "apps/admin"]) {
        const supabase = path.join(root, folder, "supabase");
        mkdirSync(path.join(supabase, "migrations"), { recursive: true });
        writeFileSync(path.join(supabase, "config.toml"),
          'project_id = "local-project"\n[api]\nschemas = ["public"]\n[db]\nmajor_version = 17\n');
        writeFileSync(path.join(supabase, "migrations", "20260101010000_schema.sql"),
          "CREATE TABLE public.shared_accounts (id integer PRIMARY KEY);");
      }
      const app = path.join(root, "apps", "dashboard");
      const manifest = { name: "dashboard", dependencies: { "@supabase/supabase-js": "^2.57.0" } };
      writeFileSync(path.join(app, "package.json"), JSON.stringify(manifest));
      writeFileSync(path.join(app, "package-lock.json"), JSON.stringify({
        name: "dashboard",
        lockfileVersion: 3,
        packages: { "": manifest, "node_modules/@supabase/supabase-js": { version: "2.57.0" } }
      }));
      writeFileSync(path.join(app, "client.ts"), [
        "import { createClient } from '@supabase/supabase-js';",
        "import type { Database } from './database';",
        "declare const endpoint: string;",
        "const client = createClient(endpoint, 'fixture-invalid-key');",
        "export const load = () => client.schema('public').from('shared_accounts').select('id');",
        "export type AccountId = Database['public']['Tables']['shared_accounts']['Row']['id'];"
      ].join("\n"));
      writeFileSync(path.join(app, "database.ts"),
        "export type Database = { public: { Tables: { shared_accounts: { Row: { id: number } } } } };");
      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-m", "nested catalogs fixture"], { cwd: root });

      const workspace = discoverGitWorkspace(root);
      const prepared = prepareBuiltInSourceIntent(workspace, ["node:development"]);
      expect(prepared.catalogs).toHaveLength(2);
      expect(new Set(prepared.catalogs.map((catalog) => catalog.contentId)).size).toBe(1);
      expect(new Set(prepared.catalogs.map((catalog) => catalog.id)).size).toBe(2);
      expect(prepared.analysisContextId).not.toBe(analysisContextIdForDatabaseCatalogs(prepared.catalogs.slice(0, 1)));
      const result = new AtlasEngine({ databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry() })
        .index(root, ["node:development"], "full", prepared.analysisContextId, prepared.catalogs,
          undefined, prepared.graphExtensions);
      const tables = result.graph.entities.filter((item) => item.name === "public.shared_accounts");
      expect(tables).toHaveLength(2);
      expect(new Set(tables.map((table) => table.attributes.sourceScopeId)).size).toBe(2);
      const ambiguousColumn = pathQuery(result, tables[0]!.id, "public.shared_accounts.id", 1, 10);
      expect(ambiguousColumn.pathContract.exactStopReason).toBe("END_IDENTITY_AMBIGUOUS");
      expect(ambiguousColumn.pathContract.candidates).toHaveLength(2);
      const canonicalColumn = "postgresql://public/table/shared_accounts/column/id";
      expect(() => resolveEntityReference(result, canonicalColumn)).toThrow(/ambiguous/u);
      expect(pathQuery(result, tables[0]!.id, canonicalColumn).pathContract.candidates)
        .toEqual(ambiguousColumn.pathContract.candidates);
      const queries = result.graph.entities.filter((item) =>
        item.kind === "query" && item.attributes.path === "apps/dashboard/client.ts");
      expect(queries).toHaveLength(1);
      expect(queries[0]?.attributes).toMatchObject({
        catalogAssociation: "unproven", terminalState: "STATIC_UNRESOLVED", targetCount: 0,
        targetSchema: "public"
      });
      expect(queries[0]?.attributes).not.toHaveProperty("catalogId");
      expect(result.graph.edges.some((edge) =>
        edge.source === queries[0]?.id && tables.some((table) => edge.target === table.id))).toBe(false);
      const selector = result.graph.entities.find((item) =>
        item.name === 'Database["public"]["Tables"]["shared_accounts"]["Row"]["id"]');
      expect(selector?.attributes).toMatchObject({
        sourceTruthClass: "SOURCE_GENERATED_TYPE", catalogAssociation: "unproven"
      });
      const accountId = result.graph.entities.find((item) => item.kind === "symbol" && item.name === "AccountId");
      expect(result.graph.edges.some((edge) =>
        edge.source === accountId?.id && edge.target === selector?.id && edge.relation === "references")).toBe(true);
      expect(result.scope.extractors).toContainEqual(expect.objectContaining({
        extractorId: "supabase-generated-database-types", status: "partial",
        detail: "Generated type declarations are indexed with no proven catalog association."
      }));

      writeFileSync(path.join(root, "apps", "admin", "supabase", "migrations", "20260101010000_schema.sql"),
        "CREATE TABLE public.admin_accounts (id integer PRIMARY KEY);");
      const changed = prepareBuiltInSourceIntent(discoverGitWorkspace(root), ["node:development"]);
      const current = new AtlasEngine({ databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry() })
        .index(root, ["node:development"], "full", changed.analysisContextId, changed.catalogs,
          undefined, changed.graphExtensions);
      const currentQuery = current.graph.entities.find((item) =>
        item.kind === "query" && item.attributes.path === "apps/dashboard/client.ts");
      expect(currentQuery?.id).toBe(queries[0]?.id);
      expect(currentQuery?.attributes.targetSchema).toBe("public");
      const column = resolveEntityReference(current, "public.shared_accounts.id");
      expect(resolveEntityReference(current, "postgresql://public/column/shared_accounts.id").id).toBe(column.id);
      expect(pathQuery(current, "public.shared_accounts.id", "public.shared_accounts", 1, 10, {
        allowedRelations: ["applies_to"]
      }).found).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("disambiguates source members, generated contracts, and canonical PostgreSQL identities", () => {
    const root = repository();
    try {
      const supabase = path.join(root, "supabase");
      mkdirSync(path.join(supabase, "migrations"), { recursive: true });
      writeFileSync(path.join(supabase, "config.toml"), '[api]\nschemas = ["public"]\n[db]\nmajor_version = 17\n');
      writeFileSync(path.join(supabase, "migrations", "20260101010000_schema.sql"), [
        'CREATE TABLE public.accounts (id integer PRIMARY KEY);',
        'CREATE TABLE public.timestamptz (timetz integer PRIMARY KEY, "Key Id" integer,',
        '  CONSTRAINT "Allowed CK" CHECK ("Key Id" IS NOT NULL));',
        'CREATE TABLE public."Camel Table" ("Camel Field" integer, "escaped""field" integer);'
      ].join("\n"));
      writeFileSync(path.join(root, "src", "database.ts"),
        "export type Database = { public: { Tables: { accounts: { Row: { id: number } } } } };");
      execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "database member locators"], { cwd: root, stdio: "ignore" });
      const profiles = ["node:development"];
      const prepared = prepareBuiltInSourceIntent(discoverGitWorkspace(root), profiles);
      const index = new AtlasEngine({ databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry() })
        .index(root, profiles, "full", prepared.analysisContextId, prepared.catalogs, undefined, prepared.graphExtensions);
      const table = resolveEntityReference(index, "public.accounts");
      expect(() => resolveEntityReference(index, "public.accounts.id")).toThrow(/ambiguous/u);
      const ambiguous = pathQuery(index, table.id, "public.accounts.id");
      expect(ambiguous.pathContract.exactStopReason).toBe("END_IDENTITY_AMBIGUOUS");
      expect(ambiguous.pathContract.candidates).toHaveLength(2);
      for (const equivalent of ['public."accounts"."id"', "PUBLIC.ACCOUNTS.ID"]) {
        expect(() => resolveEntityReference(index, equivalent)).toThrow(/ambiguous/u);
        expect(pathQuery(index, table.id, equivalent).pathContract.candidates)
          .toEqual(ambiguous.pathContract.candidates);
      }
      const missingStart = pathQuery(index, "missing_source", "public.accounts.id");
      expect(missingStart.pathContract.exactStopReason).toBe("START_IDENTITY_NOT_INDEXED");
      expect(missingStart.receipt?.missingStep).toEqual({ kind: "source", value: "missing_source" });
      const columnUri = "postgresql://public/column/accounts.id";
      expect(resolveEntityReference(index, columnUri).attributes.objectKind).toBe("column");
      expect(pathQuery(index, columnUri, table.id, 1, 10, { allowedRelations: ["applies_to"] }).found).toBe(true);
      const missingIntermediate = pathQuery(index, columnUri, table.id, 3, 10, {
        requiredIntermediates: ["missing_intermediate", "public.accounts.id"]
      });
      expect(missingIntermediate.pathContract.exactStopReason)
        .toBe("REQUIRED_INTERMEDIATE_NOT_INDEXED:missing_intermediate");
      const canonicalUri = "postgresql://public/table/accounts/column/id";
      const canonical = resolveEntityReference(index, canonicalUri);
      expect(pathQuery(index, canonicalUri, canonical.id).found).toBe(true);

      const quotedCases = [
        ["public.timestamptz.timetz", "postgresql://public/column/timestamptz.timetz"],
        ['public.timestamptz."Key Id"', 'postgresql://public/column/timestamptz."Key Id"'],
        ['public.timestamptz."Allowed CK"', 'postgresql://public/constraint/timestamptz."Allowed CK"'],
        ['public."Camel Table"."Camel Field"', 'postgresql://public/column/"Camel Table"."Camel Field"'],
        ['public."Camel Table"."escaped""field"', 'postgresql://public/column/"Camel Table"."escaped""field"']
      ];
      for (const [name, uri] of quotedCases) {
        const member = resolveEntityReference(index, name!);
        expect(resolveEntityReference(index, uri!).id).toBe(member.id);
        expect(pathQuery(index, uri!, member.id).found).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("validates query policy bounds before analysis", () => {
    expect(() => validateApplicationQueryResolutionPolicy({
      bindings: Array.from({ length: 257 }, (_, index) => ({
        queryId: `query-${index}`,
        profileId: "node:test",
        catalogId: "catalog"
      }))
    }, [])).toThrow(/exceed/u);
  });

  it("includes catalog content in snapshot identity", () => {
    const root = repository();
    try {
      const workspace = discoverGitWorkspace(root);
      const first = sourceCatalog(workspace);
      const second = sourceCatalog(workspace, { attributeVersion: 2 });
      const firstIndex = index(root, first);
      const secondIndex = index(root, second);

      expect(firstIndex.scope.analysisContextId).toBe(
        secondIndex.scope.analysisContextId
      );
      expect(firstIndex.graph.snapshotId).not.toBe(
        secondIndex.graph.snapshotId
      );
      expect(firstIndex.completeness.state).toBe("incomplete");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves object identity when unrelated catalog content changes", () => {
    const root = repository();
    try {
      const workspace = discoverGitWorkspace(root);
      const first = index(root, sourceCatalog(workspace));
      const second = index(root, sourceCatalog(workspace, {
        attributeVersion: 2
      }));
      const firstObject = first.graph.entities.find((entity) =>
        entity.kind === "database_object" && entity.name === "public.accounts"
      );
      const secondObject = second.graph.entities.find((entity) =>
        entity.kind === "database_object" && entity.name === "public.accounts"
      );

      expect(secondObject?.id).toBe(firstObject?.id);
      expect(secondObject?.lineageId).toBe(firstObject?.lineageId);
      expect(second.graph.snapshotId).not.toBe(first.graph.snapshotId);
      expect(DATABASE_CATALOG_GRAPH_SNAPSHOT_KEY).toBe(
        "database-catalog-graph:6"
      );
      expect(DATABASE_SEMANTIC_IDENTITY_VERSION).toBe("1");
      expect(DATABASE_CATALOG_GRAPH_DIAGNOSTIC_PRODUCER_VERSION).toBe("3");
      expect(currentDatabaseCatalogGraph(first.graph)).toBe(true);
      expect(first.graph.entities.find((entity) =>
        entity.attributes.catalogId === firstObject?.attributes.catalogId
      )?.attributes).toMatchObject({
        databaseCatalogGraphVersion: "6",
        databaseSemanticIdentityVersion: "1"
      });
      const legacy = {
        ...first.graph,
        entities: first.graph.entities.map((entity) => ({
          ...entity,
          attributes: Object.fromEntries(
            Object.entries(entity.attributes).filter(([name]) =>
              name !== "databaseCatalogGraphVersion"
            )
          )
        }))
      };
      expect(currentDatabaseCatalogGraph(legacy)).toBe(false);
      const incompatibleIdentity = {
        ...first.graph,
        entities: first.graph.entities.map((entity) => ({
          ...entity,
          attributes: entity.kind === "database_object"
            ? {
                ...entity.attributes,
                databaseSemanticIdentityVersion: "0"
              }
            : entity.attributes
        }))
      };
      expect(currentDatabaseCatalogGraph(incompatibleIdentity)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["documentation-only", "README.md", "unrelated documentation\n", false],
    ["unrelated source-family", "support.py", "value = 1\n", true]
  ] as const)(
    "preserves database semantic identities and relations across a %s overlay",
    (_, relativePath, content, changesOverlay) => {
      const root = repository();
      try {
        const firstWorkspace = discoverGitWorkspace(root);
        const first = index(
          root,
          sourceCatalog(firstWorkspace, { includeViewReference: true })
        );
        writeFileSync(path.join(root, relativePath), content, "utf8");
        const secondWorkspace = discoverGitWorkspace(root);
        const second = index(
          root,
          sourceCatalog(secondWorkspace, { includeViewReference: true })
        );
        const databaseManifest = (result: ReturnType<typeof index>) => ({
          entities: result.graph.entities
            .filter((entity) => entity.kind === "database_object")
            .map((entity) => ({
              id: entity.id,
              lineageId: entity.lineageId,
              kind: entity.attributes.objectKind,
              name: entity.name,
              identityVersion:
                entity.attributes.databaseSemanticIdentityVersion
            })),
          edges: result.graph.edges
            .filter((edge) => {
              const ids = new Set(result.graph.entities
                .filter((entity) => entity.kind === "database_object")
                .map((entity) => entity.id));
              return ids.has(edge.source) && ids.has(edge.target);
            })
            .map((edge) => ({
              id: edge.id,
              source: edge.source,
              relation: edge.relation,
              target: edge.target
            }))
        });

        expect(secondWorkspace.identity.revision).toBe(
          firstWorkspace.identity.revision
        );
        expect(secondWorkspace.identity.overlayId !== firstWorkspace.identity.overlayId).toBe(changesOverlay);
        expect(databaseManifest(second)).toEqual(databaseManifest(first));
        expect(second.graph.snapshotId !== first.graph.snapshotId).toBe(changesOverlay);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it("changes the affected semantic identity for a legitimate database rename", () => {
    const root = repository();
    try {
      const workspace = discoverGitWorkspace(root);
      const first = index(root, sourceCatalog(workspace, {
        objectName: "accounts"
      }));
      const second = index(root, sourceCatalog(workspace, {
        objectName: "customers"
      }));
      const firstDatabase = first.graph.entities.filter((entity) =>
        entity.kind === "database_object"
      );
      const secondDatabase = second.graph.entities.filter((entity) =>
        entity.kind === "database_object"
      );

      expect(firstDatabase).toHaveLength(1);
      expect(secondDatabase).toHaveLength(1);
      expect(firstDatabase[0]?.name).toBe("public.accounts");
      expect(secondDatabase[0]?.name).toBe("public.customers");
      expect(secondDatabase[0]?.id).not.toBe(firstDatabase[0]?.id);
      expect(secondDatabase[0]?.lineageId).not.toBe(
        firstDatabase[0]?.lineageId
      );
      expect(second.graph.entities.some((entity) =>
        entity.id === firstDatabase[0]?.id
      )).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks error diagnostics and rejects foreign source evidence", () => {
    const root = repository();
    try {
      const workspace = discoverGitWorkspace(root);
      const failed = index(
        root,
        sourceCatalog(workspace, { diagnosticError: true })
      );
      expect(failed.completeness.blockingReasons.some((reason) =>
        reason.code === "PARSE_FAILURE"
      )).toBe(true);

      expect(() => index(
        root,
        sourceCatalog(workspace, { evidenceRevision: "foreign" })
      )).toThrow(/evidence from another workspace scope/);
      expect(() => index(
        root,
        sourceCatalog(workspace, { evidencePath: "../schema.sql" })
      )).toThrow(/invalid workspace evidence path/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not let live evidence claim a repository SQL input", () => {
    const root = repository();
    try {
      const workspace = discoverGitWorkspace(root);
      const catalog = createDatabaseCatalog({
        layer: "live",
        context: {
          kind: "environment",
          environmentId: "staging",
          endpointFingerprint: "sha256-endpoint",
          databaseNameFingerprint: "sha256-database",
          authorization: "explicit_read_only"
        },
        adapter: {
          adapterId: "fixture.postgresql",
          adapterVersion: "1",
          family: "postgresql",
          dialect: "postgresql"
        },
        capabilities: [{
          capabilityId: "catalog.objects",
          status: "supported"
        }],
        coverage: [{
          subject: "live catalog",
          status: "supported",
          extractorId: "fixture",
          extractorVersion: "1"
        }],
        diagnostics: [],
        objects: [{
          kind: "table",
          identity: { namespace: ["public"], name: "accounts" },
          attributes: {},
          references: [],
          evidence: [{
            kind: "observed",
            confidence: "observed",
            extractorId: "fixture",
            extractorVersion: "1",
            revision: workspace.identity.revision,
            profile: "node:test",
            provenance: "live_introspection",
            validFrom: workspace.identity.generatedAt,
            stale: false,
            location: {
              path: "schema.sql",
              startLine: 1,
              startColumn: 1
            }
          }]
        }],
        generatedAt: workspace.identity.generatedAt
      });
      const result = index(root, catalog);

      expect(result.scope.skippedInputs.some((input) =>
        input.path === "schema.sql"
      )).toBe(true);
      expect(result.completeness.state).toBe("incomplete");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps targetless SQL query facts without binding an unrelated catalog", () => {
    const root = repository();
    try {
      const targetless = [
        "BEGIN",
        "CoMmIt work;",
        "ROLLBACK TRANSACTION",
        " SELECT 1 ;\r\n"
      ];
      const unbound = [
        "BEGIN; SELECT id FROM public.accounts",
        "SELECT id FROM public.accounts",
        "SELECT 1 INTO public.accounts",
        "SELECT current_setting('search_path')",
        "SELECT 1::int",
        "SELECT /* comment */ 1",
        "ROLLBACK TO SAVEPOINT checkpoint_name"
      ];
      const queries = [...targetless, ...unbound];
      writeFileSync(path.join(root, "src", "index.ts"), [
        "declare const client: { query(sql: string): unknown };",
        ...queries.map((sql) => `client.query(${JSON.stringify(sql)});`)
      ].join("\n"), "utf8");
      const result = index(root, sourceCatalog(discoverGitWorkspace(root)));

      const queryIds = queries.map((_, offset) => queryIdAtLine(result, offset + 2));
      expect(new Set(queryIds).size).toBe(queries.length);
      expect(result.graph.edges.some((edge) => edge.relation === "reads" ||
        edge.relation === "writes")).toBe(false);
      expect(result.relationDiagnostics?.summary.primaryReasonTotals).toContainEqual({
        primaryReason: "AQ_POLICY_BINDING_ABSENT",
        count: unbound.length
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("links literal application SQL and quarantines dynamic SQL and values", () => {
    const root = repository();
    try {
      writeFileSync(
        path.join(root, "src", "index.ts"),
        [
          "declare const client: { query(sql: string): unknown };",
          "export function loadAccounts() {",
          "  return client.query(",
          "    \"SELECT * FROM public.accounts WHERE token = 'ATLAS_QUERY_SECRET'\"",
          "  );",
          "}",
          "export function dynamicQuery(table: string) {",
          "  return client.query(`SELECT * FROM ${table}`);",
          "}",
          "export function shadowedReceiver() {",
          "  return client.query('SELECT * FROM public.accounts');",
          "}"
        ].join("\n"),
        "utf8"
      );
      execFileSync("git", ["add", "src/index.ts"], { cwd: root });
      execFileSync("git", ["commit", "-m", "queries"], {
        cwd: root,
        stdio: "ignore"
      });
      const workspace = discoverGitWorkspace(root);
      const catalog = sourceCatalog(workspace, {
        evidenceDetail: "ATLAS_CATALOG_EVIDENCE_SECRET"
      });
      const unbound = index(root, catalog);
      expect(unbound.graph.entities.some((entity) =>
        entity.kind === "query"
      )).toBe(true);
      expect(unbound.graph.edges.some((edge) =>
        edge.relation === "reads"
      )).toBe(false);
      expect(unbound.scope.unknownRelations).toBeGreaterThan(0);

      const result = index(root, catalog, {
        bindings: [{
          queryId: queryIdAtLine(unbound, 4),
          profileId: "node:test",
          catalogId: catalog.id
        }]
      });
      expect(result.graph.snapshotId).not.toBe(unbound.graph.snapshotId);
      const databaseObject = result.graph.entities.find((entity) =>
        entity.kind === "database_object" &&
        entity.name === "public.accounts"
      );
      const readsEdge = result.graph.edges.find((edge) =>
        edge.target === databaseObject?.id &&
        edge.relation === "reads"
      );
      const query = result.graph.entities.find((entity) =>
        entity.id === readsEdge?.source &&
        entity.kind === "query"
      );

      expect(query).toBeDefined();
      expect(databaseObject).toBeDefined();
      expect(readsEdge).toBeDefined();
      expect(result.graph.edges.filter((edge) =>
        edge.relation === "reads"
      )).toHaveLength(1);
      const impact = impactQuery(
        result,
        [databaseObject?.id ?? ""],
        3,
        100
      );
      expect(impact.impactedEntities).toContain(query?.id);
      expect(impact.impactedEntities.some((id) =>
        result.graph.entities.find((entity) => entity.id === id)?.name ===
          "loadAccounts"
      )).toBe(true);
      expect(result.scope.unknownRelations).toBeGreaterThan(0);
      expect(result.completeness.state).toBe("incomplete");
      expect(JSON.stringify({
        graph: result.graph,
        completeness: result.completeness
      })).not.toContain("ATLAS_QUERY_SECRET");
      expect(JSON.stringify(result.graph)).not.toContain(
        "ATLAS_CATALOG_EVIDENCE_SECRET"
      );

      const staleCatalog = sourceCatalog(workspace, {
        evidenceStale: true
      });
      const stale = index(root, staleCatalog, {
        bindings: [{
          queryId: queryIdAtLine(unbound, 4),
          profileId: "node:test",
          catalogId: staleCatalog.id
        }]
      });
      expect(stale.graph.edges.some((edge) =>
        edge.relation === "reads"
      )).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not copy a query-site binding across unproven profiles", () => {
    const root = repository();
    try {
      writeFileSync(
        path.join(root, "src", "index.ts"),
        "export function load() { return client.query('SELECT * FROM public.accounts'); }\n",
        "utf8"
      );
      execFileSync("git", ["add", "src/index.ts"], { cwd: root });
      execFileSync("git", ["commit", "-m", "profile-query"], {
        cwd: root,
        stdio: "ignore"
      });
      const workspace = discoverGitWorkspace(root);
      const catalog = sourceCatalog(workspace, {
        profiles: ["node:test", "node:development"]
      });
      const unbound = new AtlasEngine({
        databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry()
      }).index(
        root,
        ["node:test", "node:development"],
        "full",
        analysisContextIdForDatabaseCatalogs([catalog]),
        [catalog]
      );
      const result = new AtlasEngine({
        databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry()
      }).index(
        root,
        ["node:test", "node:development"],
        "full",
        analysisContextIdForDatabaseCatalogs([catalog]),
        [catalog],
        {
          bindings: [{
            queryId: queryIdAtLine(unbound, 1),
            profileId: "node:test",
            catalogId: catalog.id
          }]
        }
      );
      const reads = result.graph.edges.filter((edge) =>
        edge.relation === "reads"
      );

      expect(reads).toHaveLength(1);
      expect(reads[0]?.evidence).toHaveLength(1);
      expect(reads[0]?.evidence.every((item) =>
        item.profile === "node:test"
      )).toBe(true);
      expect(result.scope.unknownRelations).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires quoted identifiers for mixed-case catalog identities", () => {
    const root = repository();
    try {
      writeFileSync(
        path.join(root, "src", "index.ts"),
        [
          "client.query('SELECT * FROM public.Accounts');",
          "client.query('SELECT * FROM \"public\".\"Accounts\"');"
        ].join("\n"),
        "utf8"
      );
      execFileSync("git", ["add", "src/index.ts"], { cwd: root });
      execFileSync("git", ["commit", "-m", "quoted-query"], {
        cwd: root,
        stdio: "ignore"
      });
      const workspace = discoverGitWorkspace(root);
      const catalog = sourceCatalog(workspace, { objectName: "Accounts" });
      const unbound = index(root, catalog);
      const result = index(root, catalog, {
        bindings: [1, 2].map((line) => ({
          queryId: queryIdAtLine(unbound, line),
          profileId: "node:test",
          catalogId: catalog.id
        }))
      });

      expect(result.graph.edges.filter((edge) =>
        edge.relation === "reads"
      )).toHaveLength(1);
      expect(result.scope.unknownRelations).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
