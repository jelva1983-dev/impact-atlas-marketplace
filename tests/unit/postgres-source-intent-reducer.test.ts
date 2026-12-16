import { createHash } from "node:crypto";
import {
  mkdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  discoverSupabaseProjects
} from "../../src/adapters/database/index.js";
import {
  reduceSupabaseSourceIntent,
  validatePostgresSourceIntentAnalysisHandoff
} from
  "../../src/adapters/database/postgresql/postgres-source-intent-reducer.js";
import { redactedPostgresIdentifier } from
  "../../src/adapters/database/postgresql/postgres-redacted-identifiers.js";
import {
  contributeDatabaseCatalogs
} from "../../src/core/application/database-graph-contributor.js";
import {
  InMemoryGraphBuilder
} from "../../src/core/graph/in-memory-graph.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryDirectories: string[] = [];
const GENERATED_AT = "2026-07-29T10:00:00.000Z";
const REVISION = "revision-source-intent-1";
const PROFILE = "node:test";

interface CatalogObjectView {
  readonly kind: string;
  readonly identity: {
    readonly namespace: readonly string[];
    readonly name: string;
    readonly signature?: string;
    readonly parentKey?: string;
  };
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly references: readonly {
    readonly relation: string;
    readonly target: {
      readonly kind: string;
      readonly identity: {
        readonly namespace: readonly string[];
        readonly name: string;
      };
    };
  }[];
  readonly evidence: readonly unknown[];
}

interface CatalogView {
  readonly id: string;
  readonly contentId: string;
  readonly objects: readonly CatalogObjectView[];
  readonly coverage: readonly {
    readonly subject: string;
    readonly status: string;
  }[];
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
  }[];
}

interface ReducerResultView {
  readonly complete: boolean;
  readonly catalog: CatalogView;
  readonly diagnostics: ReturnType<typeof reduceSupabaseSourceIntent>["diagnostics"];
  readonly relationDiagnostics: ReturnType<typeof reduceSupabaseSourceIntent>["relationDiagnostics"];
  readonly snapshot?: {
    readonly formatVersion: number;
    readonly snapshotId: string;
    readonly migrationSetHash: string;
    readonly operationCount: number;
    readonly sourceCatalogTransitions: readonly {
      readonly identity: string;
      readonly action: "create" | "drop";
      readonly eventCount: number;
      readonly ambiguous: boolean;
      readonly evidence: readonly {
        readonly location?: {
          readonly path: string;
          readonly startLine?: number;
        };
      }[];
    }[];
    readonly facts: readonly unknown[];
    readonly coverage: readonly unknown[];
    readonly diagnostics: readonly unknown[];
  };
  readonly coverage?: readonly {
    readonly subject: string;
    readonly status: string;
  }[];
}

interface Migration {
  readonly version: string;
  readonly name: string;
  readonly sql: string;
}

interface WorkspaceFixture {
  readonly root: string;
  readonly inputs: readonly ReturnType<typeof workspaceInput>[];
  readonly project: NonNullable<
    ReturnType<typeof discoverSupabaseProjects>["projects"][number]
  >;
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function workspaceInput(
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

function fixture(migrations: readonly Migration[]): WorkspaceFixture {
  const root = createCanonicalTemporaryRoot("atlas-postgres-source-intent-");
  temporaryDirectories.push(root);
  const config = workspaceInput(
    root,
    "supabase/config.toml",
    [
      "[api]",
      "enabled = true",
      'schemas = ["public", "app"]',
      "[db]",
      "major_version = 15"
    ].join("\n")
  );
  const migrationInputs = migrations.map((migration) => workspaceInput(
    root,
    `supabase/migrations/${migration.version}_${migration.name}.sql`,
    migration.sql
  ));
  const inputs = [config, ...migrationInputs];
  const discovery = discoverSupabaseProjects(inputs, {
    root,
    revision: REVISION,
    profile: PROFILE,
    validFrom: GENERATED_AT
  });
  const project = discovery.projects[0];
  if (project === undefined) {
    throw new Error("Expected a discovered Supabase project.");
  }
  return { root, inputs, project };
}

function reduce(
  source: WorkspaceFixture,
  priorSnapshot?: unknown,
  inputs: readonly ReturnType<typeof workspaceInput>[] = source.inputs
): ReducerResultView {
  return reduceSupabaseSourceIntent(
    reducerInput(source, priorSnapshot, inputs)
  ) as unknown as ReducerResultView;
}

function reducerInput(
  source: WorkspaceFixture,
  priorSnapshot?: unknown,
  inputs: readonly ReturnType<typeof workspaceInput>[] = source.inputs
): Parameters<typeof reduceSupabaseSourceIntent>[0] {
  return {
    project: source.project,
    workspaceInputs: inputs,
    root: source.root,
    context: {
      kind: "workspace",
      projectId: "impact-atlas-test",
      revision: REVISION,
      worktreeId: "worktree-main",
      overlayId: "overlay-clean",
      profiles: [PROFILE]
    },
    generatedAt: GENERATED_AT,
    ...(priorSnapshot === undefined ? {} : { priorSnapshot })
  } as unknown as Parameters<typeof reduceSupabaseSourceIntent>[0];
}

function object(
  result: ReducerResultView,
  kind: string,
  schema: string,
  name: string
): CatalogObjectView | undefined {
  return result.catalog.objects.find((candidate) =>
    candidate.kind === kind &&
    candidate.identity.namespace.includes(schema) &&
    candidate.identity.name === name
  );
}

function names(
  result: ReducerResultView,
  kind?: string
): readonly string[] {
  return result.catalog.objects
    .filter((candidate) => kind === undefined || candidate.kind === kind)
    .map((candidate) => [
      candidate.kind,
      ...candidate.identity.namespace,
      candidate.identity.name,
      candidate.identity.signature ?? ""
    ].join(":"))
    .sort();
}

function coverage(result: ReducerResultView) {
  return result.coverage ?? result.catalog.coverage;
}

function expectSanitized(result: ReducerResultView): void {
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("ATLAS_SECRET_CANARY");
  expect(serialized).not.toMatch(
    /CREATE\s+(?:TABLE|VIEW|FUNCTION|ROLE|POLICY)/iu
  );
  expect(serialized).not.toMatch(/ALTER\s+DEFAULT\s+PRIVILEGES/iu);
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("reduceSupabaseSourceIntent", () => {
  it("rolls back with ABORT even when a later transaction commits", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "transaction_aliases",
      sql: [
        "BEGIN;",
        "CREATE TABLE public.discarded (id integer);",
        "ABORT WORK;",
        "BEGIN;",
        "CREATE TABLE public.retained (id integer);",
        "COMMIT;"
      ].join("\n")
    }]));
    expect(object(result, "table", "public", "discarded")).toBeUndefined();
    expect(object(result, "table", "public", "retained")).toBeDefined();
    expect(result.snapshot?.sourceCatalogTransitions).not.toContainEqual(expect.objectContaining({
      identity: "postgresql://public/table/discarded"
    }));
  });

  it("does not treat END inside an unsupported SQL routine body as a commit", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "unquoted_atomic_routine_rollback",
      sql: [
        "BEGIN;",
        "CREATE TABLE public.discarded (id integer);",
        "CREATE FUNCTION public.atomic_body() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT 1; END;",
        "ABORT;"
      ].join("\n")
    }]));
    expect(object(result, "table", "public", "discarded")).toBeUndefined();
    expect(result.snapshot?.sourceCatalogTransitions).not.toContainEqual(expect.objectContaining({
      identity: "postgresql://public/table/discarded"
    }));
  });

  it("keeps table-returning routines and their result types when a result name is redacted", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "redacted_routine_output_name",
      sql: [
        "CREATE TYPE public.summary_kind AS ENUM ('ready');",
        "CREATE FUNCTION public.list_summaries(p_limit integer DEFAULT 10)",
        "RETURNS TABLE(claim_token uuid, summary public.summary_kind)",
        "LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::public.summary_kind $$;",
        "ALTER FUNCTION public.list_summaries(integer) OWNER TO postgres;"
      ].join("\n")
    }]));
    expect(object(result, "function", "public", "list_summaries")).toMatchObject({
      identity: { signature: "integer" },
      attributes: { owner: "postgres", returnIdentity: null },
      references: expect.arrayContaining([expect.objectContaining({
        target: expect.objectContaining({
          kind: "type", identity: { namespace: ["public"], name: "summary_kind" }
        })
      })])
    });
    expect(result.relationDiagnostics).not.toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_OWNERSHIP_TARGET_ABSENT"
    }));
    expect(JSON.stringify(result).toLowerCase()).not.toContain("claim_token");
  });

  it("rejects duplicate table result names even when a name is redacted", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "duplicate_routine_output_name",
      sql: `CREATE FUNCTION public.duplicates()
        RETURNS TABLE(claim_token uuid, "claim_token" text)
        LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::text $$;`
    }]));
    expect(object(result, "function", "public", "duplicates")).toBeUndefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_UNSUPPORTED_TRANSITION"
    }));
    expect(JSON.stringify(result).toLowerCase()).not.toContain("claim_token");
  });

  it("preserves quoted result name case during duplicate detection", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "case_distinct_routine_output_names",
      sql: `CREATE FUNCTION public.case_distinct()
        RETURNS TABLE(CLAIM_TOKEN uuid, "Claim_Token" text)
        LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::text $$;`
    }]));
    expect(object(result, "function", "public", "case_distinct")).toBeDefined();
    expect(JSON.stringify(result).toLowerCase()).not.toContain("claim_token");
  });

  it("preserves protected relation dependencies and privileges through schema moves", () => {
    const original = redactedPostgresIdentifier("account_password_events", "relation")!;
    const table = redactedPostgresIdentifier("archived_password_events", "relation")!;
    const index = redactedPostgresIdentifier("account_password_lookup", "relation")!;
    const view = redactedPostgresIdentifier("archived_password_view", "relation")!;
    const result = reduce(fixture([{
      version: "20260729073700",
      name: "protected_relation_lifecycle",
      sql: [
        "CREATE SCHEMA archive;",
        "CREATE TABLE public.account_password_events (id bigint PRIMARY KEY, token_hash text);",
        "CREATE INDEX account_password_lookup ON public.account_password_events (id);",
        "CREATE TABLE public.notes (event_id bigint, CONSTRAINT notes_password_fk FOREIGN KEY (event_id) REFERENCES public.account_password_events(id));",
        "CREATE VIEW public.account_password_view AS SELECT id FROM public.account_password_events;",
        "DROP TABLE public.account_password_events;",
        "CREATE INDEX IF NOT EXISTS account_password_events ON public.notes (event_id);",
        "GRANT SELECT, UPDATE ON TABLE public.account_password_events TO PUBLIC;",
        "ALTER TABLE public.account_password_events RENAME TO archived_password_events;",
        "ALTER TABLE public.archived_password_events SET SCHEMA archive;",
        "ALTER VIEW public.account_password_view RENAME TO archived_password_view;",
        "ALTER VIEW public.archived_password_view SET SCHEMA archive;",
        "REVOKE SELECT ON TABLE archive.archived_password_events FROM PUBLIC;"
      ].join("\n")
    }]));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_TABLE_DEPENDENCY_RESTRICTED"
    }));
    expect(object(result, "table", "public", original)).toBeUndefined();
    expect(object(result, "index", "public", original)).toBeUndefined();
    expect(object(result, "table", "archive", table)).toBeDefined();
    expect(object(result, "index", "archive", index)).toBeDefined();
    expect(object(result, "view", "archive", view)?.references).toContainEqual(expect.objectContaining({
      relation: "depends_on", target: expect.objectContaining({ kind: "table", identity: expect.objectContaining({
        namespace: ["archive"], name: table
      }) })
    }));
    const grants = result.catalog.objects.filter(fact => fact.kind === "grant" && fact.references.some(reference =>
      reference.target.identity.name === table));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.attributes).toMatchObject({ privileges: ["UPDATE"], revokedPrivileges: ["SELECT"] });
    expect(JSON.stringify(result)).not.toMatch(/token_hash|account_password_events|archived_password_events/iu);
  });

  it("keeps string routine dependencies at their source names when stored relations move", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "textual_relation_runtime_binding",
      sql: [
        "CREATE SCHEMA archive;",
        "CREATE TABLE public.items (id bigint);",
        "CREATE TABLE public.scratch (id bigint);",
        "CREATE VIEW public.item_view AS SELECT id FROM public.items;",
        "CREATE FUNCTION public.read_items() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM public.items $$;",
        "CREATE FUNCTION public.read_view() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM public.item_view $$;",
        "CREATE FUNCTION public.read_scratch() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM public.scratch $$;",
        "ALTER TABLE public.items SET SCHEMA archive;",
        "ALTER VIEW public.item_view SET SCHEMA archive;",
        "CREATE TABLE public.items (id bigint);",
        "CREATE VIEW public.item_view AS SELECT id FROM public.items;",
        "DROP TABLE public.scratch;"
      ].join("\n")
    }]));
    const target = (relation: string, kind: string, schema: string, name: string) =>
      expect.objectContaining({ relation, target: expect.objectContaining({ kind, identity: { namespace: [schema], name } }) });
    expect(object(result, "view", "archive", "item_view")?.references).toEqual([
      target("depends_on", "table", "archive", "items")
    ]);
    expect(object(result, "function", "public", "read_items")?.references).toContainEqual(
      target("reads", "table", "public", "items")
    );
    expect(object(result, "function", "public", "read_items")?.references).not.toContainEqual(
      target("reads", "table", "archive", "items")
    );
    expect(object(result, "function", "public", "read_view")?.references).toContainEqual(
      target("reads", "view", "public", "item_view")
    );
    expect(object(result, "function", "public", "read_view")?.references).not.toContainEqual(
      target("reads", "view", "archive", "item_view")
    );
    expect(object(result, "table", "public", "scratch")).toBeUndefined();
    expect(object(result, "function", "public", "read_scratch")).toBeDefined();
  });

  it("retains qualified view dependencies inside CTEs and diagnoses uncertain unqualified drops", () => {
    const qualified = redactedPostgresIdentifier("shipping_password_events", "relation")!;
    const unqualified = redactedPostgresIdentifier("import_password_events", "relation")!;
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_drop_dependencies",
      sql: [
        "CREATE TABLE public.shipping_password_events (id bigint);",
        "CREATE TABLE public.import_password_events (id bigint);",
        "CREATE VIEW public.shipping_status AS WITH rows AS (SELECT id FROM public.shipping_password_events) SELECT id FROM rows;",
        "CREATE VIEW public.import_status AS SELECT id FROM import_password_events;",
        "DROP TABLE public.shipping_password_events;",
        "DROP TABLE public.import_password_events;"
      ].join("\n")
    }]));
    expect(object(result, "table", "public", qualified)).toBeDefined();
    expect(object(result, "table", "public", unqualified)).toBeDefined();
    expect(object(result, "view", "public", "shipping_status")).toMatchObject({
      attributes: { dependencyState: "partial" },
      references: [expect.objectContaining({ relation: "depends_on", target: expect.objectContaining({
        identity: { namespace: ["public"], name: qualified }
      }) })]
    });
    expect(object(result, "view", "public", "import_status")).toMatchObject({
      attributes: { dependencyState: "partial" },
      references: []
    });
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "POSTGRES_SOURCE_TABLE_DEPENDENCY_RESTRICTED" }),
      expect.objectContaining({ code: "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN" })
    ]));
  });

  it.each([
    "WITH shipping_password_events AS (SELECT 1 AS id) SELECT id FROM shipping_password_events",
    "SELECT q.id FROM (WITH shipping_password_events AS (SELECT 1 AS id) SELECT id FROM shipping_password_events) q",
    "WITH RECURSIVE shipping_password_events(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM shipping_password_events WHERE id < 2) SELECT id FROM shipping_password_events"
  ])("does not bind a view's query-local names to persistent relations", (query) => {
    const opaque = redactedPostgresIdentifier("shipping_password_events", "relation")!;
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_cte_shadow",
      sql: [
        "CREATE TABLE public.shipping_password_events (id bigint);",
        `CREATE VIEW public.shipping_status AS ${query};`,
        "DROP TABLE public.shipping_password_events;"
      ].join("\n")
    }]));
    expect(object(result, "table", "public", opaque)).toBeUndefined();
    expect(object(result, "view", "public", "shipping_status")?.references).toEqual([]);
  });

  it.each([
    "SELECT b.id FROM public.base b, public.shipping_password_events p",
    "SELECT b.id FROM (public.base b JOIN public.shipping_password_events p ON b.id = p.id)",
    "SELECT id FROM ONLY (public.shipping_password_events)",
    "SELECT p.id FROM generate_series(1, 2) WITH ORDINALITY AS w(value, pos), public.shipping_password_events p",
    "TABLE public.shipping_password_events",
    "SELECT id FROM public.base UNION ALL TABLE public.shipping_password_events"
  ])("finds view dependencies in comma lists and grouped table expressions", (query) => {
    const opaque = redactedPostgresIdentifier("shipping_password_events", "relation")!;
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_join_depends_on",
      sql: [
        "CREATE TABLE public.base (id bigint);",
        "CREATE TABLE public.shipping_password_events (id bigint);",
        `CREATE VIEW public.shipping_status AS ${query};`,
        "DROP TABLE public.shipping_password_events;"
      ].join("\n")
    }]));
    expect(object(result, "table", "public", opaque)).toBeDefined();
    expect(object(result, "view", "public", "shipping_status")?.references).toContainEqual(
      expect.objectContaining({ relation: "depends_on", target: expect.objectContaining({
        identity: { namespace: ["public"], name: opaque }
      }) })
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "POSTGRES_SOURCE_TABLE_DEPENDENCY_RESTRICTED" })
    );
  });

  it("keeps array-expression commas separate from a view's relation list", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_expression_comma",
      sql: [
        "CREATE SCHEMA dims;",
        "CREATE TABLE dims.word_value (word_value text);",
        "CREATE TABLE public.left_values (word_value text);",
        "CREATE TABLE public.right_values (word_value text);",
        "CREATE VIEW public.combined AS SELECT l.word_value FROM public.left_values l JOIN public.right_values dims ON ARRAY[l.word_value, dims.word_value] = ARRAY['alpha','beta'];",
        "DROP TABLE dims.word_value;"
      ].join("\n")
    }]));
    expect(object(result, "table", "dims", "word_value")).toBeUndefined();
    expect(object(result, "view", "public", "combined")?.references?.map(reference =>
      reference.target.identity.name).sort()).toEqual(["left_values", "right_values"]);
  });

  it("binds table-syntax privileges to existing views and materialized views", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_relation_grants",
      sql: [
        "CREATE SCHEMA archive;",
        "CREATE TABLE public.base (id bigint);",
        "CREATE VIEW archive.unrelated AS SELECT id FROM public.base;",
        "CREATE VIEW public.current_read AS SELECT id FROM public.base;",
        "CREATE MATERIALIZED VIEW public.cached_read AS SELECT id FROM public.current_read;",
        "CREATE INDEX cached_read_idx ON public.cached_read(id);",
        "GRANT SELECT, UPDATE ON TABLE public.current_read TO authenticated;",
        "REVOKE UPDATE ON TABLE public.current_read FROM authenticated;",
        "GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon;",
        "CREATE VIEW public.after_grant AS SELECT id FROM public.base;"
      ].join("\n")
    }]));
    const grants = result.catalog.objects.filter(fact => fact.kind === "grant");
    const named = grants.find(fact => fact.attributes.grantee === "authenticated");
    expect(named?.attributes).toMatchObject({ privileges: ["SELECT"], revokedPrivileges: ["UPDATE"] });
    expect(named?.references[0]?.target).toMatchObject({
      kind: "view", identity: { namespace: ["public"], name: "current_read" }
    });
    expect(grants.filter(fact => fact.attributes.grantee === "anon").map(fact =>
      [fact.references[0]!.target.kind, fact.references[0]!.target.identity.name]).sort()
    ).toEqual([["materialized_view", "cached_read"], ["table", "base"], ["view", "current_read"]]);
    expect(object(result, "relation_frontier", "public", "current_read")).toBeUndefined();
  });

  it("rejects invalid relation grant statements before binding any of their targets", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_relation_grant_rejection",
      sql: [
        "CREATE TABLE public.base (id bigint);",
        "CREATE VIEW public.readable AS SELECT id FROM public.base;",
        "CREATE INDEX base_idx ON public.base(id);",
        "CREATE SCHEMA retired;",
        "DROP SCHEMA retired;",
        "GRANT SELECT ON TABLE public.readable TO authenticated;",
        "GRANT SELECT ON TABLE public.unknown_first, public.readable, public.base_idx TO anon;",
        "GRANT EXECUTE ON public.readable TO anon;",
        "GRANT USAGE ON TABLE public.readable TO anon;",
        "REVOKE USAGE ON ALL TABLES IN SCHEMA public FROM authenticated;",
        "GRANT ALL, SELECT ON TABLE public.readable TO anon;",
        "GRANT SELECT ON ALL TABLES IN SCHEMA public.public TO anon;",
        "GRANT SELECT ON ALL TABLES IN SCHEMA public, retired TO anon;",
        "GRANT SELECT ON TABLE ALL TABLES IN SCHEMA public TO anon;",
        "GRANT SELECT ON TABLE public.readable, remote.public.readable TO anon;",
        "GRANT MAINTAIN ON TABLE public.readable TO authenticated;"
      ].join("\n")
    }]));
    const grants = result.catalog.objects.filter(fact => fact.kind === "grant");
    expect(grants).toHaveLength(1);
    expect(grants[0]?.attributes).toMatchObject({
      grantee: "authenticated", privileges: ["MAINTAIN", "SELECT"], revokedPrivileges: []
    });
    expect(object(result, "relation_frontier", "public", "unknown_first")).toBeUndefined();
    expect(object(result, "relation_frontier", "public", "base_idx")).toBeUndefined();
    expect(result.catalog.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED" }),
      expect.objectContaining({ code: "POSTGRES_SOURCE_RELATION_GRANT_PRIVILEGE_INVALID" })
    ]));
  });

  it("retains qualified view privileges when the unqualified search path is unknown", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "view_relation_grant_search_path",
      sql: [
        "CREATE SCHEMA IF NOT EXISTS public;",
        "CREATE SCHEMA archive;",
        "CREATE TABLE public.base (id bigint);",
        "CREATE VIEW public.readable AS SELECT id FROM public.base;",
        "CREATE VIEW archive.readable AS SELECT id FROM public.base;",
        "SET search_path = archive, public;",
        "GRANT SELECT ON readable TO anon;",
        "GRANT SELECT ON archive.readable TO authenticated;"
      ].join("\n")
    }]));
    const grants = result.catalog.objects.filter(fact => fact.kind === "grant");
    expect(grants).toHaveLength(1);
    expect(grants[0]?.attributes.grantee).toBe("authenticated");
    expect(grants[0]?.references[0]?.target).toMatchObject({
      kind: "view", identity: { namespace: ["archive"], name: "readable" }
    });
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED"
    }));
  });

  it("rejects mixed grants on names removed by earlier DDL and accepts recreation", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "relation_grant_after_removal",
      sql: [
        "CREATE SCHEMA retired;",
        "ALTER SCHEMA retired RENAME TO active;",
        "CREATE TABLE public.base (id bigint);",
        "CREATE TABLE public.removed (id bigint);",
        "CREATE TABLE public.old_name (id bigint);",
        "CREATE VIEW public.readable AS SELECT id FROM public.base;",
        "DROP TABLE public.removed;",
        "ALTER TABLE public.old_name RENAME TO new_name;",
        "GRANT SELECT ON TABLE public.readable, public.removed TO anon;",
        "GRANT SELECT ON TABLE public.readable, public.old_name TO anon;",
        "GRANT SELECT ON TABLE public.readable, retired.unknown TO anon;",
        "CREATE VIEW public.removed AS SELECT id FROM public.base;",
        "GRANT SELECT ON TABLE public.removed TO authenticated;"
      ].join("\n")
    }]));
    const grants = result.catalog.objects.filter(fact => fact.kind === "grant");
    expect(grants).toHaveLength(1);
    expect(grants[0]?.attributes.grantee).toBe("authenticated");
    expect(grants[0]?.references[0]?.target).toMatchObject({
      kind: "view", identity: { namespace: ["public"], name: "removed" }
    });
    expect(object(result, "relation_frontier", "public", "old_name")).toBeUndefined();
    expect(object(result, "relation_frontier", "retired", "unknown")).toBeUndefined();
  });

  it("does not transfer earlier unresolved privileges to a newly proven view", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "historical_view_grant_frontier",
      sql: [
        "CREATE TABLE public.base (id bigint);",
        "GRANT SELECT ON TABLE public.readable TO authenticated;",
        "CREATE VIEW public.readable AS SELECT id FROM public.base;",
        "GRANT UPDATE ON TABLE public.readable TO authenticated;"
      ].join("\n")
    }]));
    const grants = result.catalog.objects.filter(fact => fact.kind === "grant" &&
      fact.references[0]?.target.identity.name === "readable");
    expect(grants.map(fact => [fact.references[0]!.target.kind, fact.attributes.privileges]).sort()
    ).toEqual([["relation_frontier", ["SELECT"]], ["view", ["UPDATE"]]]);
  });

  it("moves the exact overloaded routine and preserves its dependency graph", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "move_one_overload",
      sql: [
        "CREATE SCHEMA private_api;",
        "CREATE TABLE public.items (id bigint);",
        "CREATE FUNCTION public.lookup(bigint) RETURNS bigint LANGUAGE sql AS $$ SELECT max(id) FROM public.items $$;",
        "GRANT EXECUTE ON FUNCTION public.lookup(bigint) TO authenticated;",
        "CREATE FUNCTION public.call_lookup() RETURNS bigint LANGUAGE sql AS $$ SELECT public.lookup(1::bigint) $$;",
        "CREATE FUNCTION public.lookup(text) RETURNS text LANGUAGE sql AS $$ SELECT 'label' $$;",
        "ALTER FUNCTION public.lookup(bigint) SET SCHEMA private_api;",
        "ALTER FUNCTION private_api.lookup(bigint) OWNER TO postgres;"
      ].join("\n")
    }]));
    expect(object(result, "function", "private_api", "lookup")).toMatchObject({
      identity: { signature: "bigint" },
      attributes: { owner: "postgres" },
      references: expect.arrayContaining([expect.objectContaining({
        relation: "reads", target: expect.objectContaining({
          identity: { namespace: ["public"], name: "items" }
        })
      })])
    });
    expect(object(result, "function", "public", "lookup")?.identity.signature).toBe("text");
    expect(result.catalog.objects).toContainEqual(expect.objectContaining({
      kind: "grant",
      attributes: expect.objectContaining({ grantee: "authenticated" }),
      references: expect.arrayContaining([expect.objectContaining({
        target: expect.objectContaining({
          identity: { namespace: ["private_api"], name: "lookup", signature: "bigint" }
        })
      })])
    }));
    expect(object(result, "function", "public", "call_lookup")?.references)
      .toContainEqual(expect.objectContaining({
        relation: "executes",
        target: expect.objectContaining({
          identity: { namespace: ["public"], name: "lookup", signature: "bigint" }
        })
      }));
    expect(result.snapshot?.sourceCatalogTransitions).toContainEqual(expect.objectContaining({
      identity: expect.stringContaining("private_api/function/lookup"), action: "create", ambiguous: false
    }));
  });

  it("keeps string-body callers bound to their spelled name across a rename and schema move", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "rename_move_and_replace",
      sql: [
        "CREATE SCHEMA private_api;",
        "CREATE FUNCTION public.lookup() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;",
        "CREATE FUNCTION public.caller() RETURNS integer LANGUAGE sql AS $$ SELECT public.lookup() $$;",
        "GRANT EXECUTE ON FUNCTION public.lookup() TO authenticated;",
        "ALTER FUNCTION public.lookup() RENAME TO lookup_legacy;",
        "ALTER FUNCTION public.lookup_legacy() SET SCHEMA private_api;",
        "CREATE FUNCTION public.lookup() RETURNS integer LANGUAGE sql AS $$ SELECT private_api.lookup_legacy() $$;"
      ].join("\n")
    }]));
    expect(object(result, "function", "public", "caller")?.references)
      .toContainEqual(expect.objectContaining({
        relation: "executes",
        target: expect.objectContaining({
          identity: { namespace: ["public"], name: "lookup", signature: "" }
        })
      }));
    expect(object(result, "function", "public", "lookup")?.references)
      .toContainEqual(expect.objectContaining({
        relation: "executes",
        target: expect.objectContaining({
          identity: { namespace: ["private_api"], name: "lookup_legacy", signature: "" }
        })
      }));
    expect(result.catalog.objects).toContainEqual(expect.objectContaining({
      kind: "grant",
      attributes: expect.objectContaining({ grantee: "authenticated" }),
      references: expect.arrayContaining([expect.objectContaining({
        target: expect.objectContaining({
          identity: { namespace: ["private_api"], name: "lookup_legacy", signature: "" }
        })
      })])
    }));
  });

  it.each([
    ["(id bigint DEFAULT 1)", "()", "(bigint)", "FUNCTION public.lookup(id bigint) RETURNS bigint"],
    ["(old_id bigint)", "(old_id => 1)", "(bigint)", "FUNCTION public.lookup(new_id bigint) RETURNS bigint"],
    [
      "(integer, old_id bigint)", "(1, old_id => 3::bigint)", "(integer,bigint)",
      "FUNCTION public.lookup(integer, new_id bigint) RETURNS bigint"
    ],
    ["()", "()", "()", "PROCEDURE public.lookup()"]
  ])("keeps a textual call unresolved if the replacement contract differs from %s", (
    declaration, argumentsText, signature, replacement
  ) => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "incompatible_replacement",
      sql: [
        `CREATE FUNCTION public.lookup${declaration} RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;`,
        `CREATE FUNCTION public.caller() RETURNS bigint LANGUAGE sql AS $$ SELECT public.lookup${argumentsText} $$;`,
        `ALTER FUNCTION public.lookup${signature} RENAME TO lookup_legacy;`,
        `CREATE ${replacement} LANGUAGE sql AS $$ SELECT 2::bigint $$;`
      ].join("\n")
    }]));
    const references = object(result, "function", "public", "caller")?.references;
    expect(references).toContainEqual(expect.objectContaining({
      relation: "executes",
      target: expect.objectContaining({
        kind: "unresolved_routine_call",
        identity: expect.objectContaining({ namespace: ["public"], name: "lookup" })
      })
    }));
    expect(references).not.toContainEqual(expect.objectContaining({
      relation: "executes",
      target: expect.objectContaining({
        kind: "function",
        identity: expect.objectContaining({ namespace: ["public"], name: "lookup" })
      })
    }));
  });

  it("does not bind a zero-argument CALL to a recreated procedure with an OUT parameter", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "procedure_added_output_argument",
      sql: [
        "CREATE PROCEDURE public.step() LANGUAGE plpgsql AS $$ BEGIN NULL; END; $$;",
        "CREATE PROCEDURE public.caller() LANGUAGE plpgsql AS $$ BEGIN CALL public.step(); END; $$;",
        "ALTER PROCEDURE public.step() RENAME TO step_legacy;",
        "CREATE PROCEDURE public.step(OUT result integer) LANGUAGE plpgsql AS $$ BEGIN result := 1; END; $$;"
      ].join("\n")
    }]));
    expect(object(result, "function", "public", "caller")?.references)
      .toContainEqual(expect.objectContaining({
        relation: "executes",
        target: expect.objectContaining({
          kind: "unresolved_routine_call",
          identity: { namespace: ["public"], name: "step", signature: "" }
        })
      }));
  });

  it("keeps both exact routines when a move would collide", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "colliding_routine_move",
      sql: [
        "CREATE SCHEMA other_api;",
        "CREATE FUNCTION public.lookup() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;",
        "CREATE FUNCTION other_api.lookup() RETURNS int LANGUAGE sql AS $$ SELECT 2 $$;",
        "ALTER FUNCTION public.lookup() SET SCHEMA other_api;"
      ].join("\n")
    }]));
    expect(object(result, "function", "public", "lookup")).toBeDefined();
    expect(object(result, "function", "other_api", "lookup")).toBeDefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_ROUTINE_SCHEMA_MOVE_UNRESOLVED"
    }));
  });

  it.each([
    ["bigint", "pg_catalog.int8"],
    ["varchar(10)", "character varying(20)"],
    ["integer[]", "int4[3][5]"],
    ["numeric(10,2)", "decimal(20,6)"],
    ["char(4)", "pg_catalog.bpchar"]
  ])("rejects a move from %s into an equivalent or occupied %s overload", (source, destination) => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "normalized_routine_collision",
      sql: [
        "CREATE SCHEMA other_api;",
        `CREATE FUNCTION public.lookup(${source}) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;`,
        `CREATE FUNCTION other_api.lookup(${destination}) RETURNS int LANGUAGE sql AS $$ SELECT 2 $$;`,
        `ALTER FUNCTION public.lookup(${source}) SET SCHEMA other_api;`
      ].join("\n")
    }]));
    expect(object(result, "function", "public", "lookup")).toBeDefined();
    const target = result.catalog.objects.filter((entry) =>
      entry.kind === "function" && entry.identity.name === "lookup" && entry.identity.namespace[0] === "other_api"
    );
    expect(target).toHaveLength(1);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_ROUTINE_SCHEMA_MOVE_UNRESOLVED"
    }));
    expect(result.snapshot?.sourceCatalogTransitions).not.toContainEqual(expect.objectContaining({
      identity: expect.stringContaining("public/function/lookup"), action: "drop"
    }));
  });

  it("links Realtime policies to the named managed relation without claiming live state", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "managed_realtime_policy",
      sql: [
        "CREATE POLICY readiness ON realtime.messages FOR SELECT USING (false);",
        "CREATE POLICY publish ON realtime.messages FOR INSERT WITH CHECK (false);",
        "CREATE POLICY unknown ON realtime.unmodeled_messages FOR SELECT USING (false);"
      ].join("\n")
    }]));
    expect(object(result, "relation_frontier", "realtime", "messages")).toMatchObject({
      attributes: { existenceConfidence: "may", frontierReason: "supabase_managed_realtime_relation" }
    });
    for (const policy of ["readiness", "publish"]) {
      expect(object(result, "policy", "realtime", policy)).toMatchObject({
        references: expect.arrayContaining([expect.objectContaining({
          relation: "applies_to",
          target: expect.objectContaining({
            kind: "relation_frontier",
            identity: { namespace: ["realtime"], name: "messages" }
          })
        })]),
        evidence: expect.arrayContaining([expect.objectContaining({ confidence: "may" })])
      });
    }
    expect(object(result, "table", "realtime", "messages")).toBeUndefined();
    expect(object(result, "relation_frontier", "realtime", "unmodeled_messages")).toBeUndefined();
    expect(result.relationDiagnostics).toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_POLICY_TABLE_ABSENT", count: 1
    }));
  });

  it("does not infer a managed relation after an explicit source drop", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "drop_managed_relation",
      sql: [
        "CREATE TABLE realtime.messages (id integer);",
        "DROP TABLE realtime.messages;",
        "CREATE POLICY readiness ON realtime.messages FOR SELECT USING (false);"
      ].join("\n")
    }]));
    expect(object(result, "relation_frontier", "realtime", "messages")).toBeUndefined();
    expect(object(result, "policy", "realtime", "readiness")).toBeUndefined();
    expect(result.relationDiagnostics).toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_POLICY_TABLE_ABSENT", count: 1
    }));
  });

  it("removes dependencies on an inferred managed table when it is dropped", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "drop_inferred_managed_relation",
      sql: [
        "CREATE POLICY before_drop ON realtime.messages FOR SELECT USING (false);",
        "DROP TABLE IF EXISTS realtime.messages;",
        "CREATE POLICY after_drop ON realtime.messages FOR SELECT USING (false);"
      ].join("\n")
    }]));
    expect(object(result, "relation_frontier", "realtime", "messages")).toBeUndefined();
    expect(object(result, "policy", "realtime", "before_drop")).toBeUndefined();
    expect(object(result, "policy", "realtime", "after_drop")).toBeUndefined();
    expect(result.relationDiagnostics).toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_POLICY_TABLE_ABSENT", count: 1
    }));
  });

  it.each(["DROP SCHEMA realtime CASCADE;", "ALTER SCHEMA realtime RENAME TO archived;"])(
    "does not restore managed tables in a recreated schema after %s",
    (retireSchema) => {
      const result = reduce(fixture([{
        version: "20260729073800",
        name: "replace_managed_schema",
        sql: [
          "CREATE SCHEMA realtime;",
          "CREATE TABLE realtime.messages (id integer);",
          retireSchema,
          "CREATE SCHEMA realtime;",
          "CREATE POLICY after_change ON realtime.messages FOR SELECT USING (false);"
        ].join("\n")
      }]));
      expect(object(result, "relation_frontier", "realtime", "messages")).toBeUndefined();
      expect(object(result, "policy", "realtime", "after_change")).toBeUndefined();
      expect(object(result, "table", "archived", "messages") !== undefined)
        .toBe(retireSchema.startsWith("ALTER"));
    }
  );

  it("retires an installer-managed schema on its conditional cascade drop", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "drop_inferred_managed_schema",
      sql: [
        "CREATE POLICY before_drop ON realtime.messages FOR SELECT USING (false);",
        "DROP SCHEMA IF EXISTS realtime CASCADE;",
        "CREATE POLICY after_drop ON realtime.messages FOR SELECT USING (false);"
      ].join("\n")
    }]));
    expect(object(result, "relation_frontier", "realtime", "messages")).toBeUndefined();
    expect(object(result, "policy", "realtime", "before_drop")).toBeUndefined();
    expect(object(result, "policy", "realtime", "after_drop")).toBeUndefined();
    expect(result.relationDiagnostics).toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_POLICY_TABLE_ABSENT", count: 1
    }));
  });

  it("does not record managed table deletion when a schema rename conflicts", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "conflicting_managed_schema_rename",
      sql: [
        "CREATE SCHEMA realtime;",
        "CREATE SCHEMA occupied;",
        "ALTER SCHEMA realtime RENAME TO occupied;",
        "CREATE POLICY retained ON realtime.messages FOR SELECT USING (false);"
      ].join("\n")
    }]));
    expect(object(result, "policy", "realtime", "retained")).toBeDefined();
    expect(result.snapshot?.sourceCatalogTransitions).not.toContainEqual(expect.objectContaining({
      identity: "postgresql://realtime/table/messages", action: "drop"
    }));
  });

  it("preserves explicit dependencies on managed Storage tables with unknown live state", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "managed_storage",
      sql: [
        "ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY scoped_objects ON storage.objects FOR SELECT USING (false);",
        "CREATE POLICY unknown ON storage.unmodeled_table FOR SELECT USING (false);"
      ].join("\n")
    }]));
    const frontier = object(result, "relation_frontier", "storage", "objects");
    expect(frontier).toMatchObject({
      attributes: { existenceConfidence: "may", frontierReason: "supabase_managed_storage_relation" },
      evidence: expect.arrayContaining([expect.objectContaining({ confidence: "may" })])
    });
    expect(frontier?.attributes.rowLevelSecurity).toBeUndefined();
    expect(result.catalog.objects).toContainEqual(expect.objectContaining({
      kind: "policy",
      identity: expect.objectContaining({ name: "scoped_objects" }),
      references: expect.arrayContaining([expect.objectContaining({
        relation: "applies_to", target: expect.objectContaining({ kind: "relation_frontier",
          identity: { namespace: ["storage"], name: "objects" } })
      })])
    }));
    expect(object(result, "relation_frontier", "storage", "unmodeled_table")).toBeUndefined();
    expect(result.complete).toBe(false);
  });

  it("links foreign keys to the exact retained relation with appropriate confidence", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "foreign_key_targets",
      sql: [
        "CREATE TABLE public.items (id bigint PRIMARY KEY, user_id uuid, org_id bigint, parent_id bigint);",
         "CREATE TABLE public.parents (id bigint PRIMARY KEY);",
        "ALTER TABLE public.items ADD CONSTRAINT item_user_fk FOREIGN KEY (user_id) REFERENCES auth.users(id);",
        "ALTER TABLE public.items ADD CONSTRAINT item_org_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id);",
        "ALTER TABLE public.items ADD CONSTRAINT item_parent_fk FOREIGN KEY (parent_id) REFERENCES public.parents(id);",
         "CREATE FUNCTION public.find_org() RETURNS bigint LANGUAGE sql AS $$ SELECT max(id) FROM public.orgs $$;"
      ].join("\n")
    }]));

    const targets = [
      ["item_user_fk", "auth", "users", "relation_frontier", "may"],
      ["item_org_fk", "public", "orgs", "relation_frontier", "may"],
      ["item_parent_fk", "public", "parents", "table", "confirmed"]
    ];
    for (const [constraint, schema, name, kind, confidence] of targets) {
      const objectFound = result.catalog.objects.find((item) =>
        item.kind === "constraint" && item.identity.name === constraint
      );
      expect(objectFound?.references).toContainEqual(expect.objectContaining({
        relation: "references",
        target: expect.objectContaining({ kind, identity: { namespace: [schema], name } }),
        evidence: expect.arrayContaining([expect.objectContaining({ confidence })])
      }));
    }
    expect(object(result, "relation_frontier", "auth", "users")?.attributes.existenceConfidence).toBe("may");
    expect(object(result, "table", "public", "orgs")).toBeUndefined();
    expect(result.complete).toBe(false);
  });

  it("removes grants when dropping a routine without affecting other overloads", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "drop_granted_overload",
      sql: [
        "CREATE FUNCTION public.lookup(id bigint) RETURNS bigint LANGUAGE sql AS $$ SELECT id $$;",
        "CREATE FUNCTION public.lookup(label text) RETURNS text LANGUAGE sql AS $$ SELECT label $$;",
        "GRANT EXECUTE ON FUNCTION public.lookup(bigint) TO authenticated;",
        "GRANT EXECUTE ON FUNCTION public.lookup(text) TO anon;",
        "DROP FUNCTION public.lookup(bigint);"
      ].join("\n")
    }]));
    const grants = result.catalog.objects.filter((item) =>
      item.kind === "grant" && item.references.some((reference) =>
        reference.relation === "grants_on" && reference.target.identity.name === "lookup"
      )
    );
    expect(grants.map((item) => item.attributes.grantee).sort()).toEqual(["anon", "public"]);
    for (const grant of grants) {
      expect(grant.references[0]?.target.identity).toMatchObject({ signature: "text" });
    }
  });

  it("reuses the same timestamptz routine identity for ownership, grants, and drops", () => {
    const result = reduce(fixture([{
      version: "20260729073800",
      name: "timestamp_routine_alias",
      sql: [
        "CREATE FUNCTION public.report(name timestamp(3) with time zone) RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;",
        "CREATE FUNCTION public.report(name timestamp without time zone) RETURNS integer LANGUAGE sql AS $$ SELECT 2 $$;",
        "CREATE FUNCTION public.remove_report(p_at timestamptz[]) RETURNS integer LANGUAGE sql AS $$ SELECT 3 $$;",
        "ALTER FUNCTION public.report(timestamptz) OWNER TO app_owner;",
        "ALTER FUNCTION public.report(timestamp without time zone) OWNER TO second_owner;",
        "ALTER FUNCTION public.remove_report(timestamptz[]) OWNER TO app_owner;",
        "GRANT EXECUTE ON FUNCTION public.report(pg_catalog.timestamptz) TO authenticated;",
        "DROP FUNCTION public.remove_report(timestamp with time zone[4]);"
      ].join("\n")
    }]));
    const reports = result.catalog.objects.filter((object) =>
      object.kind === "function" && object.identity.name === "report"
    );
    expect(reports).toHaveLength(2);
    expect(reports.find((object) => object.attributes.owner === "app_owner")?.identity)
      .toMatchObject({ signature: "timestamptz" });
    expect(reports.find((object) => object.attributes.owner === "second_owner")?.identity)
      .toMatchObject({ signature: "timestamp without time zone" });
    const owners = result.catalog.objects.filter((object) => object.kind === "ownership");
    expect(owners).toHaveLength(2);
    expect(owners.map((owner) => owner.references[0]?.target.identity)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "report", signature: "timestamptz" }),
      expect.objectContaining({ name: "report", signature: "timestamp without time zone" })
    ]));
    const grant = result.catalog.objects.find((object) =>
      object.kind === "grant" && object.attributes.grantee === "authenticated"
    );
    expect(grant?.references[0]?.target.identity).toMatchObject({
      name: "report", signature: "timestamptz"
    });
    expect(object(result, "function", "public", "remove_report")).toBeUndefined();
  });

  it("retains table dependencies and a stable identity for a redacted column", () => {
    const result = reduce(fixture([{
      version: "20260729073900",
      name: "redacted_columns",
      sql: [
        "CREATE TABLE public.accounts (id bigint PRIMARY KEY);",
        "CREATE TABLE IF NOT EXISTS public.events (",
        "  id bigint PRIMARY KEY, account_id bigint REFERENCES public.accounts(id),",
        "  credential_private_value text NOT NULL CHECK (length(credential_private_value) > 1)",
        ");",
        "CREATE INDEX event_account ON public.events (account_id);",
        "ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;"
      ].join("\n")
    }]));

    expect(object(result, "table", "public", "events")?.attributes).toMatchObject({
      rowLevelSecurity: true
    });
    const opaqueColumn = redactedPostgresIdentifier("credential_private_value", "column")!;
    expect(object(result, "column", "public", opaqueColumn)?.attributes).toMatchObject({nullable: false});
    expect(object(result, "index", "public", "event_account")?.references).toContainEqual(
      expect.objectContaining({ relation: "applies_to", target: expect.objectContaining({
        kind: "table", identity: { namespace: ["public"], name: "events" }
      }) })
    );
    expect(result.catalog.objects.some((fact) => fact.kind === "constraint" &&
      fact.references.some((reference) =>
        reference.target.kind === "table" && reference.target.identity.name === "accounts"
      ))).toBe(true);
    expect(result.snapshot?.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_COLUMN_DEFINITIONS_REDACTED"
    }));
    expect(JSON.stringify(result)).not.toContain("credential_private_value");
    expect(result.complete).toBe(false);
  });

  it("retains explicit nullability and tracks index columns through rename and drop", () => {
    const reduced = reduce(fixture([{
      version: "20260729073900",
      name: "index_columns",
      sql: [
        "CREATE TABLE public.records (code text NOT NULL CHECK (code IS NOT NULL), copied text DEFAULT NULL, obsolete text);",
        "CREATE INDEX record_codes ON public.records (code DESC NULLS LAST) INCLUDE (copied);",
        "CREATE INDEX obsolete_index ON public.records (obsolete);",
        "ALTER TABLE public.records RENAME COLUMN code TO serial_code;",
        "ALTER TABLE public.records DROP COLUMN obsolete;"
      ].join("\n")
    }]));
    expect(object(reduced, "column", "public", "serial_code")?.attributes.nullable).toBe(false);
    expect(object(reduced, "column", "public", "copied")?.attributes.nullable).toBe(true);
    expect(object(reduced, "column", "public", "copied")?.attributes.defaultExpressionHash).toBeDefined();
    const retained = object(reduced, "index", "public", "record_codes");
    for (const name of ["serial_code", "copied"]) {
      expect(retained?.references).toContainEqual(expect.objectContaining({ relation: "references", target:
        expect.objectContaining({ kind: "column", identity: { namespace: ["public"], name, parentKey: expect.any(String) } }) }));
    }
    expect(object(reduced, "index", "public", "obsolete_index")).toBeUndefined();
    expect(reduced.snapshot?.sourceCatalogTransitions).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/index/obsolete_index", action: "drop"
    }));
  });

  it("keeps structural coverage for comments and links indexes to materialized views", () => {
    const result = reduce(fixture([{
      version: "20260729074000",
      name: "schema_coverage",
      sql: [
        "CREATE TABLE public.items (id bigint);",
        "COMMENT ON TABLE public.items IS 'schema description';",
        "UPDATE public.items SET id = 1 WHERE id IS NULL;",
        "CREATE MATERIALIZED VIEW public.item_index AS SELECT id FROM public.items;",
        "CREATE INDEX ix_item_view ON public.item_index (id);"
      ].join("\n")
    }]));
    expect(object(result, "index", "public", "ix_item_view")?.references)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        relation: "applies_to",
        target: expect.objectContaining({
          kind: "materialized_view",
          identity: { namespace: ["public"], name: "item_index" }
        })
      })]));
    expect(result.catalog.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "source_intent.tables", status: "supported" }),
      expect.objectContaining({ subject: "source_intent.migration_history", status: "partial" })
    ]));
  });

  it("drops only indexes owned by the removed materialized view and permits recreation", () => {
    const result = reduce(fixture([{version: "20260729074001", name: "view_recreation", sql: [
      "CREATE SCHEMA archive;",
      "CREATE TABLE public.items (id bigint);",
      "CREATE MATERIALIZED VIEW public.report AS SELECT id FROM public.items;",
      "CREATE MATERIALIZED VIEW archive.report AS SELECT id FROM public.items;",
      "CREATE INDEX report_idx ON public.report (id);",
      "CREATE INDEX report_idx ON archive.report (id);",
      "DROP MATERIALIZED VIEW public.report CASCADE;",
      "DROP MATERIALIZED VIEW IF EXISTS public.report;",
      "CREATE MATERIALIZED VIEW public.report AS SELECT id FROM public.items;",
      "CREATE INDEX report_idx ON public.report (id);"
    ].join("\n") }]));
    expect(result.snapshot?.diagnostics).toBeDefined();
    expect(result.snapshot!.diagnostics).not.toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_CREATE_CONFLICT"}));
    expect(object(result, "index", "archive", "report_idx")).toBeDefined();
    expect(object(result, "index", "public", "report_idx")).toBeDefined();
  });

  it.each([
    ["DROP VIEW public.middle;", "POSTGRES_SOURCE_VIEW_DEPENDENCY_RESTRICTED"],
    ["DROP MATERIALIZED VIEW public.final_rows RESTRICT;", "POSTGRES_SOURCE_VIEW_DEPENDENCY_RESTRICTED"],
    ["DROP VIEW public.middle, public.readout;", "POSTGRES_SOURCE_VIEW_DEPENDENCY_RESTRICTED"],
    ["DROP TABLE public.base;", "POSTGRES_SOURCE_TABLE_DEPENDENCY_RESTRICTED"]
  ])("keeps the relation group intact when %s has an external dependent", (drop, code) => {
    const result = reduce(fixture([{ version: "20260729074002", name: "relation_drop_restricted", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.middle AS SELECT id FROM public.base;",
      "CREATE MATERIALIZED VIEW public.final_rows AS SELECT id FROM public.middle;",
      "CREATE INDEX final_idx ON public.final_rows(id);",
      "CREATE VIEW public.readout AS SELECT id FROM public.final_rows;",
      drop
    ].join("\n") }]));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({ code }));
    expect(object(result, "table", "public", "base")).toBeDefined();
    expect(object(result, "view", "public", "middle")).toBeDefined();
    expect(object(result, "view", "public", "readout")).toBeDefined();
    expect(object(result, "materialized_view", "public", "final_rows")).toBeDefined();
    expect(object(result, "index", "public", "final_idx")).toBeDefined();
  });

  it.each([
    "DROP VIEW public.middle CASCADE;",
    "DROP TABLE public.base CASCADE;"
  ])("follows every modeled dependency removed by %s and preserves text-bodied routines", (drop) => {
    const result = reduce(fixture([{ version: "20260729074003", name: "relation_drop_cascade", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.middle AS SELECT id FROM public.base;",
      "CREATE MATERIALIZED VIEW public.final_rows AS SELECT id FROM public.middle;",
      "CREATE INDEX final_idx ON public.final_rows(id);",
      "GRANT SELECT ON TABLE public.final_rows TO anon;",
      "CREATE VIEW public.readout AS SELECT id FROM public.final_rows;",
      "CREATE FUNCTION public.read_text() RETURNS bigint LANGUAGE sql AS $$ SELECT id FROM public.final_rows $$;",
      drop,
      "CREATE MATERIALIZED VIEW public.final_rows AS SELECT 1 AS id;"
    ].join("\n") }]));
    expect(object(result, "view", "public", "middle")).toBeUndefined();
    expect(object(result, "view", "public", "readout")).toBeUndefined();
    expect(object(result, "index", "public", "final_idx")).toBeUndefined();
    expect(object(result, "materialized_view", "public", "final_rows")).toBeDefined();
    expect(object(result, "function", "public", "read_text")).toBeDefined();
    expect(result.catalog.objects.filter(fact => fact.kind === "grant").map(fact =>
      fact.references[0]?.target.kind)).toEqual(["function"]);
    expect(result.snapshot?.sourceCatalogTransitions).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/view/readout", action: "drop", eventCount: 2
    }));
    expect(result.snapshot?.sourceCatalogTransitions).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/index/final_idx", action: "drop", eventCount: 2
    }));
  });

  it("allows a restricted drop group to remove dependent views in either list order", () => {
    const result = reduce(fixture([{ version: "20260729074004", name: "relation_drop_group", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.middle AS SELECT id FROM public.base;",
      "CREATE VIEW public.readout AS SELECT id FROM public.middle;",
      "DROP VIEW public.middle, public.readout;",
      "CREATE VIEW public.middle AS SELECT id FROM public.base;",
      "CREATE VIEW public.readout AS SELECT id FROM public.middle;",
      "DROP VIEW public.readout, public.middle;"
    ].join("\n") }]));
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_VIEW_DEPENDENCY_RESTRICTED"
    }));
    expect(object(result, "table", "public", "base")).toBeDefined();
    expect(object(result, "view", "public", "middle")).toBeUndefined();
    expect(object(result, "view", "public", "readout")).toBeUndefined();
  });

  it("keeps views if an unqualified dependent prevents proving the cascade", () => {
    const result = reduce(fixture([{ version: "20260729074005", name: "relation_drop_ambiguous", sql: [
      "CREATE SCHEMA other;",
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.middle AS SELECT id FROM public.base;",
      "CREATE VIEW other.middle AS SELECT id FROM public.base;",
      "CREATE VIEW public.readout AS SELECT id FROM middle;",
      "DROP VIEW public.middle CASCADE;"
    ].join("\n") }]));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN"
    }));
    expect(object(result, "view", "public", "middle")).toBeDefined();
    expect(object(result, "view", "public", "readout")).toBeDefined();
  });

  it.each([
    ["DROP VIEW public.row_shape;", false],
    ["DROP VIEW public.row_shape CASCADE;", true]
  ])("treats a qualified row type in a routine signature as a catalog dependency with %s", (drop, cascade) => {
    const result = reduce(fixture([{ version: "20260729074006", name: "relation_row_type_dependency", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.row_shape AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.read_typed() RETURNS public.row_shape LANGUAGE sql AS $$ SELECT * FROM public.row_shape LIMIT 1 $$;",
      "CREATE FUNCTION public.read_argument(input public.row_shape) RETURNS bigint LANGUAGE sql AS $$ SELECT (input).id $$;",
      "CREATE FUNCTION public.read_text() RETURNS bigint LANGUAGE sql AS $$ SELECT id FROM public.row_shape LIMIT 1 $$;",
      drop
    ].join("\n") }]));
    const rowShape = object(result, "view", "public", "row_shape");
    const resultType = object(result, "function", "public", "read_typed");
    const argumentType = object(result, "function", "public", "read_argument");
    expect(object(result, "function", "public", "read_text")).toBeDefined();
    if (cascade) {
      expect(rowShape).toBeUndefined();
      expect(resultType).toBeUndefined();
      expect(argumentType).toBeUndefined();
      return;
    }
    expect(rowShape).toBeDefined();
    for (const [routine, relation] of [[resultType, "result_type"], [argumentType, "argument_type"]] as const) {
      expect(routine?.references).toContainEqual(expect.objectContaining({
        relation,
        target: expect.objectContaining({ kind: "view", identity: { namespace: ["public"], name: "row_shape" } })
      }));
    }
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_VIEW_DEPENDENCY_RESTRICTED"
    }));
    const builder = new InMemoryGraphBuilder("row-type-dependencies");
    const contribution = contributeDatabaseCatalogs(builder, [result.catalog as never]);
    const graph = builder.build();
    const rowShapeEntity = graph.entities.find(entity => entity.name === "public.row_shape");
    const rowTypeEdges = graph.edges.filter(edge => edge.target === rowShapeEntity?.id && edge.relation === "references");
    expect(rowTypeEdges).toHaveLength(2);
    expect(rowTypeEdges.every(edge => edge.evidence.some(evidence => evidence.confidence === "confirmed"))).toBe(true);
    expect(contribution.relationDiagnostics).not.toContainEqual(expect.objectContaining({
      primaryReason: "DB_REFERENCE_RELATION_UNSUPPORTED"
    }));
  });

  it.each([false, true])("proves a row type cascade only when remaining column dependencies can be established", (view) => {
    const result = reduce(fixture([{ version: "20260729074008", name: "relation_row_type_column_cascade", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.row_shape AS SELECT id FROM public.base;",
      "CREATE TABLE public.holder (id bigint, payload public.row_shape);",
      "CREATE INDEX payload_idx ON public.holder(payload);",
      "CREATE INDEX id_idx ON public.holder(id);",
      ...(view ? ["CREATE VIEW public.readout AS SELECT h.payload FROM public.holder h;"] : []),
      "DROP VIEW public.row_shape CASCADE;"
    ].join("\n") }]));
    expect(object(result, "table", "public", "holder")).toBeDefined();
    expect(object(result, "index", "public", "id_idx")).toBeDefined();
    for (const [kind, name] of [["view", "row_shape"], ["column", "payload"], ["index", "payload_idx"]] as const) {
      expect(Boolean(object(result, kind, "public", name))).toBe(view);
    }
    if (view) expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN"
    }));
  });

  it("does not remove a view when an unqualified routine row type could refer to it", () => {
    const result = reduce(fixture([{ version: "20260729074009", name: "unqualified_routine_row_type", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.row_shape AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.read_unknown(input row_shape) RETURNS bigint LANGUAGE sql AS $$ SELECT (input).id $$;",
      "DROP VIEW public.row_shape;"
    ].join("\n") }]));
    expect(object(result, "view", "public", "row_shape")).toBeDefined();
    const routine = object(result, "function", "public", "read_unknown");
    expect(routine?.references).not.toContainEqual(expect.objectContaining({ relation: "argument_type" }));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN"
    }));
  });

  it.each(["DROP VIEW app.row_shape CASCADE;", "DROP SCHEMA app CASCADE;"])(
    "preserves runtime text and removes proven column dependencies after %s", (drop) => {
      const result = reduce(fixture([{ version: "20260729074011", name: "column_dependents", sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE public.base (id bigint);",
        "CREATE VIEW app.row_shape AS SELECT id FROM public.base;",
        "CREATE TABLE public.holder (id bigint, payload app.row_shape, CONSTRAINT requires_payload CHECK (payload IS NOT NULL));",
        "CREATE INDEX payload_idx ON public.holder(payload);",
        "CREATE INDEX id_idx ON public.holder(id);",
        "CREATE FUNCTION public.fire() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
        "CREATE FUNCTION public.read_text() RETURNS bigint LANGUAGE sql AS $$ SELECT id FROM app.row_shape $$;",
        "CREATE TRIGGER specific_change BEFORE UPDATE OF payload ON public.holder FOR EACH ROW EXECUTE FUNCTION public.fire();",
        "CREATE TRIGGER regular_update AFTER UPDATE ON public.holder FOR EACH ROW EXECUTE FUNCTION public.fire();",
        drop
      ].join("\n") }]));
      expect(object(result, "view", "app", "row_shape")).toBeUndefined();
      expect(object(result, "column", "public", "payload")).toBeUndefined();
      expect(object(result, "index", "public", "payload_idx")).toBeUndefined();
      expect(object(result, "constraint", "public", "requires_payload")).toBeUndefined();
      expect(object(result, "trigger", "public", "specific_change")).toBeUndefined();
      expect(object(result, "function", "public", "fire")).toBeDefined();
      expect(object(result, "function", "public", "read_text")).toBeDefined();
      expect(object(result, "index", "public", "id_idx")).toBeDefined();
      expect(object(result, "trigger", "public", "regular_update")).toBeDefined();
    }
  );

  it("rejects a schema cascade when an external view may read a reached column", () => {
    const result = reduce(fixture([{ version: "20260729074012", name: "external_column_dependents", sql: [
      "CREATE SCHEMA app;",
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW app.row_shape AS SELECT id FROM public.base;",
      "CREATE TABLE public.holder (id bigint, payload app.row_shape);",
      "CREATE VIEW public.readout AS SELECT h.payload FROM public.holder h;",
      "DROP SCHEMA app CASCADE;"
    ].join("\n") }]));
    expect(object(result, "view", "app", "row_shape")).toBeDefined();
    expect(object(result, "column", "public", "payload")).toBeDefined();
    expect(object(result, "view", "public", "readout")).toBeDefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN"
    }));
  });

  it("keeps CHECK constants distinct from exact trigger and constraint column references", () => {
    const base = [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.row_shape AS SELECT id FROM public.base;",
      'CREATE TABLE public.holder ("true" public.row_shape, "null" public.row_shape, "current_user" public.row_shape,',
      'CONSTRAINT uses_column CHECK ("true" IS NOT NULL), CONSTRAINT keep_true CHECK (true IS NOT NULL),',
      "CONSTRAINT keep_null CHECK (null IS NULL), CONSTRAINT keep_user CHECK (current_user IS NOT NULL));",
      "CREATE FUNCTION public.fire() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      'CREATE TRIGGER from_column BEFORE UPDATE OF "true" ON public.holder FOR EACH ROW EXECUTE FUNCTION public.fire();'
    ];
    const initial = reduce(fixture([{
      version: "20260729074013", name: "exact_check_and_trigger_column", sql: base.join("\n")
    }]));
    for (const [kind, name] of [["constraint", "uses_column"], ["trigger", "from_column"]] as const) {
      const fact = initial.catalog.objects.find(candidate => candidate.kind === kind && candidate.identity.name === name);
      expect(fact?.references).toContainEqual(expect.objectContaining({
        relation: "references", target: expect.objectContaining({
          kind: "column", identity: expect.objectContaining({ namespace: ["public"], name: "true" })
        })
      }));
    }
    const dropped = reduce(fixture([{
      version: "20260729074013", name: "exact_check_and_trigger_column",
      sql: [...base, "DROP VIEW public.row_shape CASCADE;"].join("\n")
    }]));
    for (const name of ["keep_true", "keep_null", "keep_user"]) {
      expect(object(dropped, "constraint", "public", name)).toBeDefined();
    }
    expect(object(dropped, "constraint", "public", "uses_column")).toBeUndefined();
    expect(object(dropped, "trigger", "public", "from_column")).toBeUndefined();
    expect(object(dropped, "view", "public", "row_shape")).toBeUndefined();
  });

  it("links foreign keys to exact columns on both sides after relation and column renames", () => {
    const result = reduce(fixture([{
      version: "20260729074015",
      name: "foreign_key_column_references",
      sql: [
        "CREATE SCHEMA source_area;",
        "CREATE SCHEMA archive;",
        "CREATE TABLE public.parent_table (id integer, password_hash text, PRIMARY KEY (id, password_hash));",
        "CREATE TABLE source_area.parent_table (id integer, password_hash text, PRIMARY KEY (id, password_hash));",
        "CREATE TABLE public.child (parent_id integer, password_hash text);",
        "ALTER TABLE public.child ADD CONSTRAINT exact_fk FOREIGN KEY (parent_id, password_hash) REFERENCES source_area.parent_table(id, password_hash);",
        "ALTER TABLE public.child RENAME COLUMN parent_id TO renamed_id;",
        "ALTER TABLE source_area.parent_table RENAME COLUMN id TO renamed_parent;",
        "ALTER TABLE source_area.parent_table SET SCHEMA archive;",
        "CREATE TABLE public.self_ref (id integer PRIMARY KEY, CONSTRAINT same_key FOREIGN KEY (id) REFERENCES public.self_ref(id));",
        "ALTER TABLE public.child ADD CONSTRAINT frontier_fk FOREIGN KEY (renamed_id) REFERENCES external_area.external_parent(id);"
      ].join("\n")
    }]));
    const protectedName = redactedPostgresIdentifier("password_hash", "column")!;
    const exactKey = object(result, "constraint", "public", "exact_fk");
    const columnIdentity = (namespace: string, table: string, name: string) => {
      const column = result.catalog.objects.find(candidate => candidate.kind === "column" &&
        candidate.identity.namespace[0] === namespace && candidate.identity.name === name &&
        candidate.attributes.tableName === table);
      expect(column?.identity.parentKey).toBeDefined();
      return column?.identity;
    };
    expect(exactKey?.references.filter(reference => reference.target.kind === "column")
      .map(reference => reference.target.identity)).toEqual(expect.arrayContaining([
        columnIdentity("public", "child", "renamed_id"),
        columnIdentity("public", "child", protectedName),
        columnIdentity("archive", "parent_table", "renamed_parent"),
        columnIdentity("archive", "parent_table", protectedName)
      ]));
    const exactColumns = exactKey?.references.filter(reference => reference.target.kind === "column");
    expect(exactColumns).toHaveLength(4);
    expect(exactColumns?.filter(reference => reference.target.identity.name === protectedName)
      .map(reference => reference.target.identity.namespace).sort()).toEqual([["archive"], ["public"]]);
    expect(exactColumns?.some(reference => reference.target.identity.name === "id")).toBe(false);
    expect(exactKey?.references).toContainEqual(expect.objectContaining({
      relation: "references", target: expect.objectContaining({
        kind: "table", identity: expect.objectContaining({ namespace: ["archive"], name: "parent_table" })
      })
    }));
    const selfColumns = object(result, "constraint", "public", "same_key")?.references
      .filter(reference => reference.target.kind === "column");
    expect(selfColumns).toHaveLength(1);
    expect(selfColumns?.[0]?.target.identity).toEqual(columnIdentity("public", "self_ref", "id"));
    const frontierColumns = object(result, "constraint", "public", "frontier_fk")?.references
      .filter(reference => reference.target.kind === "column");
    expect(frontierColumns?.map(reference => reference.target.identity)).toEqual([
      columnIdentity("public", "child", "renamed_id")
    ]);
  });

  it("retains local foreign key columns when search_path does not prove the referenced table", () => {
    const result = reduce(fixture([{
      version: "20260729074016",
      name: "foreign_key_referenced_namespace",
      sql: [
        "CREATE SCHEMA source_area;",
        "CREATE TABLE public.parent_table (id integer PRIMARY KEY);",
        "CREATE TABLE source_area.parent_table (id integer PRIMARY KEY);",
        "CREATE TABLE public.child (parent_id integer);",
        "SET search_path TO source_area, public;",
        "ALTER TABLE public.child ADD CONSTRAINT unknown_fk FOREIGN KEY (parent_id) REFERENCES parent_table(id);",
        "ALTER TABLE public.child ADD CONSTRAINT known_fk FOREIGN KEY (parent_id) REFERENCES source_area.parent_table(id);"
      ].join("\n")
    }]));
    const unknown = object(result, "constraint", "public", "unknown_fk");
    expect(unknown?.references.filter(reference => reference.relation === "references")
      .map(reference => reference.target.identity.name)).toEqual(["parent_id"]);
    expect(result.complete).toBe(false);
    expect(result.relationDiagnostics).toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED",
      count: 1,
      facets: expect.objectContaining({ resolutionOutcome: "unresolved", completenessImpact: "blocks_complete" })
    }));
    const known = object(result, "constraint", "public", "known_fk")?.references
      .filter(reference => reference.relation === "references")
      .map(reference => [reference.target.kind, reference.target.identity.namespace[0], reference.target.identity.name]);
    expect(known).toHaveLength(3);
    expect(known).toEqual(expect.arrayContaining([
      ["table", "source_area", "parent_table"],
      ["column", "public", "parent_id"],
      ["column", "source_area", "id"]
    ]));
  });

  it("does not bind a foreign key to a table or column introduced after its declaration", () => {
    const result = reduce(fixture([{
      version: "20260729074017",
      name: "foreign_key_declaration_lifetime",
      sql: [
        "CREATE TABLE public.retired (id integer PRIMARY KEY);",
        "DROP TABLE public.retired;",
        "CREATE TABLE public.parent_table (key integer PRIMARY KEY);",
        "CREATE TABLE public.child (a integer, b integer, c integer);",
        "ALTER TABLE public.child ADD CONSTRAINT retired_fk FOREIGN KEY (a) REFERENCES public.retired(id);",
        "ALTER TABLE public.child ADD CONSTRAINT later_table_fk FOREIGN KEY (b) REFERENCES public.later_table(id);",
        "ALTER TABLE public.child ADD CONSTRAINT later_target_column_fk FOREIGN KEY (c) REFERENCES public.parent_table(id);",
        "ALTER TABLE public.child ADD CONSTRAINT later_owner_column_fk FOREIGN KEY (d) REFERENCES public.parent_table(key);",
        "CREATE TABLE public.retired (id integer PRIMARY KEY);",
        "CREATE TABLE public.later_table (id integer PRIMARY KEY);",
        "ALTER TABLE public.parent_table ADD COLUMN id integer;",
        "ALTER TABLE public.child ADD COLUMN d integer;"
      ].join("\n")
    }]));
    const targets = (name: string) => object(result, "constraint", "public", name)?.references
      .filter(reference => reference.relation === "references")
      .map(reference => [reference.target.kind, reference.target.identity.name]);
    expect(targets("retired_fk")).toEqual([["column", "a"]]);
    expect(targets("later_table_fk")).toEqual(expect.arrayContaining([["column", "b"], ["relation_frontier", "later_table"]]));
    expect(targets("later_table_fk")).toHaveLength(2);
    expect(targets("later_target_column_fk")).toEqual(expect.arrayContaining([["table", "parent_table"], ["column", "c"]]));
    expect(targets("later_target_column_fk")).toHaveLength(2);
    expect(targets("later_owner_column_fk")).toEqual(expect.arrayContaining([["table", "parent_table"], ["column", "key"]]));
    expect(targets("later_owner_column_fk")).toHaveLength(2);
    expect(result.complete).toBe(false);
    expect(result.relationDiagnostics).toContainEqual(expect.objectContaining({
      primaryReason: "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED", count: 4
    }));
  });

  it("does not skip a temporary sequence when resolving an unqualified foreign key target", () => {
    const result = reduce(fixture([{
      version: "20260729074018",
      name: "foreign_key_temporary_sequence_shadow",
      sql: [
        "CREATE TABLE public.parent_table (id integer PRIMARY KEY);",
        "CREATE TABLE public.child (parent_id integer);",
        "CREATE TEMP SEQUENCE parent_table;",
        "ALTER TABLE public.child ADD CONSTRAINT shadowed_fk FOREIGN KEY (parent_id) REFERENCES parent_table(id);",
        "ALTER TABLE public.child ADD CONSTRAINT qualified_fk FOREIGN KEY (parent_id) REFERENCES public.parent_table(id);",
        "DROP SEQUENCE pg_temp.parent_table;",
        "ALTER TABLE public.child ADD CONSTRAINT guarded_fk FOREIGN KEY (parent_id) REFERENCES parent_table(id);",
        "DROP SEQUENCE IF EXISTS pg_temp.parent_table CASCADE;",
        "ALTER TABLE public.child ADD CONSTRAINT restored_fk FOREIGN KEY (parent_id) REFERENCES parent_table(id);"
      ].join("\n")
    }]));
    const targetNames = (name: string) => object(result, "constraint", "public", name)?.references
      .filter(reference => reference.relation === "references")
      .map(reference => reference.target.identity.name).sort();
    expect(targetNames("shadowed_fk")).toEqual(["parent_id"]);
    expect(targetNames("qualified_fk")).toEqual(["id", "parent_id", "parent_table"]);
    expect(targetNames("guarded_fk")).toEqual(["parent_id"]);
    expect(targetNames("restored_fk")).toEqual(["id", "parent_id", "parent_table"]);
  });

  it("binds columns declared later in the same CREATE or ALTER TABLE statement", () => {
    const result = reduce(fixture([{
      version: "20260729074019",
      name: "foreign_key_statement_column_order",
      sql: [
        "CREATE TABLE public.tree (parent_id integer CONSTRAINT inline_fk REFERENCES public.tree(id), id integer PRIMARY KEY);",
        "CREATE TABLE public.nodes (CONSTRAINT early_fk FOREIGN KEY(parent_id) REFERENCES public.nodes(id), id integer PRIMARY KEY, parent_id integer);",
        "CREATE TABLE public.child (id integer PRIMARY KEY, legacy integer);",
        "ALTER TABLE public.child ADD CONSTRAINT alter_fk FOREIGN KEY(parent_id) REFERENCES public.tree(id), ADD COLUMN parent_id integer, DROP COLUMN legacy;"
      ].join("\n")
    }]));
    for (const constraint of ["inline_fk", "early_fk", "alter_fk"]) {
      const columns = object(result, "constraint", "public", constraint)?.references
        .filter(reference => reference.relation === "references" && reference.target.kind === "column")
        .map(reference => reference.target.identity.name).sort();
      expect(columns, constraint).toEqual(["id", "parent_id"]);
    }
    expect(object(result, "column", "public", "legacy")).toBeUndefined();
    expect(result.relationDiagnostics.some(diagnostic =>
      diagnostic.primaryReason === "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED")).toBe(false);
  });

  it("binds omitted foreign key targets to the primary key available at declaration", () => {
    const result = reduce(fixture([{
      version: "20260729074020",
      name: "foreign_key_implicit_primary_key",
      sql: [
        "CREATE TABLE public.target (first_id integer, second_id integer, payload text, PRIMARY KEY (second_id, first_id) INCLUDE (payload));",
        "CREATE TABLE public.source (a integer, b integer, CONSTRAINT inherited_key FOREIGN KEY(a,b) REFERENCES public.target);",
        "ALTER TABLE public.target RENAME COLUMN second_id TO stable_id;",
        "CREATE TABLE public.tree (parent_id integer CONSTRAINT inline_key REFERENCES public.tree, id integer PRIMARY KEY);",
        "CREATE TABLE public.branch (id integer, parent_id integer);",
        "ALTER TABLE public.branch ADD CONSTRAINT alter_key FOREIGN KEY(parent_id) REFERENCES public.branch, ADD PRIMARY KEY(id);",
        "CREATE TABLE public.late (id integer);",
        "CREATE TABLE public.waiter (id integer CONSTRAINT late_key REFERENCES public.late);",
        "ALTER TABLE public.late ADD PRIMARY KEY(id);",
        "CREATE TABLE public.deferred (id integer PRIMARY KEY DEFERRABLE INITIALLY IMMEDIATE);",
        "CREATE TABLE public.deferrer (parent_id integer CONSTRAINT deferred_key REFERENCES public.deferred);"
      ].join("\n")
    }]));
    const foreignKey = (name: string) => object(result, "constraint", "public", name);
    expect(foreignKey("inherited_key")?.attributes.referencedColumns).toEqual(["stable_id", "first_id"]);
    expect(foreignKey("inline_key")?.attributes.referencedColumns).toEqual(["id"]);
    expect(foreignKey("alter_key")?.attributes.referencedColumns).toEqual(["id"]);
    for (const name of ["late_key", "deferred_key"]) {
      expect(foreignKey(name)?.attributes.referencedColumnBindingUnresolved).toBe(true);
      expect(foreignKey(name)?.attributes.referencedColumns).toEqual([]);
    }
    expect(foreignKey("inherited_key")?.references
      .filter(reference => reference.relation === "references" && reference.target.kind === "column")
      .map(reference => reference.target.identity.name).sort()).toEqual(["a", "b", "first_id", "stable_id"]);
  });

  it("applies inline constraints only for their own successful ALTER TABLE column addition", () => {
    const result = reduce(fixture([{
      version: "20260729074021",
      name: "foreign_key_conditional_column_subcommands",
      sql: [
        "CREATE TABLE public.parent (id integer PRIMARY KEY);",
        "CREATE TABLE public.child (existing integer, inherited integer);",
        "ALTER TABLE public.child ADD COLUMN IF NOT EXISTS inherited integer CONSTRAINT skipped_pk PRIMARY KEY;",
        "ALTER TABLE public.child ADD COLUMN IF NOT EXISTS existing integer CONSTRAINT skipped_fk REFERENCES public.parent(id),",
        "  ADD CONSTRAINT sibling_fk FOREIGN KEY (existing) REFERENCES public.parent(id),",
        "  ADD COLUMN IF NOT EXISTS fresh integer CONSTRAINT fresh_fk REFERENCES public.parent(id),",
        "  ADD COLUMN IF NOT EXISTS fresh integer CONSTRAINT duplicate_fk REFERENCES public.parent(id);",
        "CREATE TABLE public.waiter (id integer CONSTRAINT waiter_fk REFERENCES public.child);"
      ].join("\n")
    }]));
    for (const name of ["skipped_pk", "skipped_fk", "duplicate_fk"]) {
      expect(object(result, "constraint", "public", name)).toBeUndefined();
    }
    for (const [name, ownerColumn] of [["sibling_fk", "existing"], ["fresh_fk", "fresh"]] as const) {
      const columns = object(result, "constraint", "public", name)?.references
        .filter(reference => reference.relation === "references" && reference.target.kind === "column")
        .map(reference => reference.target.identity.name);
      expect(columns?.sort()).toEqual([ownerColumn, "id"].sort());
    }
    const waiter = object(result, "constraint", "public", "waiter_fk");
    expect(waiter?.attributes.referencedColumns).toEqual([]);
    expect(waiter?.attributes.referencedColumnBindingUnresolved).toBe(true);
  });

  it("follows the supporting primary key through rename, schema move, and restricted or cascading drop", () => {
    const beforeDrop = [
      "CREATE SCHEMA archive;",
      "CREATE TABLE public.parent (old_id integer, new_id integer, CONSTRAINT old_pk PRIMARY KEY(old_id));",
      "CREATE TABLE public.child (old_ref integer, new_ref integer, CONSTRAINT initial_fk FOREIGN KEY(old_ref) REFERENCES public.parent);",
      "ALTER TABLE public.child ADD CONSTRAINT explicit_fk FOREIGN KEY(old_ref) REFERENCES public.parent(old_id);",
      "ALTER TABLE public.parent RENAME CONSTRAINT old_pk TO moved_pk;",
      "ALTER TABLE public.parent SET SCHEMA archive;"
    ];
    const restricted = reduce(fixture([{
      version: "20260729074022",
      name: "foreign_key_primary_key_restricted_drop",
      sql: [
        ...beforeDrop,
        "BEGIN;",
        "CREATE TABLE public.rolled_back (id integer);",
        "ALTER TABLE archive.parent DROP CONSTRAINT moved_pk;",
        "COMMIT;",
        "CREATE TABLE public.continued (id integer);"
      ].join("\n")
    }]));
    expect(restricted.catalog, JSON.stringify(restricted.diagnostics)).toBeDefined();
    const retained = object(restricted, "constraint", "public", "initial_fk");
    expect(retained?.references).toContainEqual(expect.objectContaining({
      relation: "depends_on",
      target: expect.objectContaining({
        kind: "constraint",
        identity: expect.objectContaining({ namespace: ["archive"], name: "moved_pk" })
      })
    }));
    expect(object(restricted, "constraint", "archive", "moved_pk")).toBeDefined();
    expect(object(restricted, "table", "public", "rolled_back")).toBeUndefined();
    expect(object(restricted, "table", "public", "continued")).toBeDefined();
    expect(restricted.diagnostics.some(diagnostic =>
      diagnostic.code === "POSTGRES_SOURCE_CONSTRAINT_DEPENDENCY_RESTRICTED")).toBe(true);

    const cascaded = reduce(fixture([{
      version: "20260729074022",
      name: "foreign_key_primary_key_cascade",
      sql: [
        ...beforeDrop,
        "ALTER TABLE archive.parent DROP CONSTRAINT moved_pk CASCADE;",
        "ALTER TABLE archive.parent ADD CONSTRAINT replacement_pk PRIMARY KEY(new_id);",
        "ALTER TABLE public.child ADD CONSTRAINT replacement_fk FOREIGN KEY(new_ref) REFERENCES archive.parent;"
      ].join("\n")
    }]));
    expect(object(cascaded, "constraint", "public", "initial_fk")).toBeUndefined();
    expect(object(cascaded, "constraint", "public", "explicit_fk")).toBeUndefined();
    expect(object(cascaded, "constraint", "archive", "moved_pk")).toBeUndefined();
    const replacement = object(cascaded, "constraint", "public", "replacement_fk");
    expect(replacement?.attributes.referencedColumns).toEqual(["new_id"]);
    expect(replacement?.attributes.supportingPrimaryKey).toBe("replacement_pk");
  });

  it("tracks the primary key dependence on an INCLUDE column without making it a referenced key column", () => {
    const setup = [
      "CREATE TABLE public.parent (id integer, payload text, CONSTRAINT parent_pk PRIMARY KEY(id) INCLUDE(payload));",
      "CREATE TABLE public.child (ref integer CONSTRAINT attached_fk REFERENCES public.parent);",
      "ALTER TABLE public.parent RENAME COLUMN payload TO kept_payload;"
    ];
    const linked = reduce(fixture([{
      version: "20260729074023", name: "foreign_key_primary_key_include", sql: setup.join("\n")
    }]));
    const primary = object(linked, "constraint", "public", "parent_pk");
    expect(primary?.attributes.columns).toEqual(["id"]);
    expect(primary?.attributes.includedColumns).toEqual(["kept_payload"]);
    expect(primary?.references
      .filter(reference => reference.relation === "references" && reference.target.kind === "column")
      .map(reference => reference.target.identity.name).sort()).toEqual(["id", "kept_payload"]);
    expect(object(linked, "constraint", "public", "attached_fk")?.attributes.referencedColumns).toEqual(["id"]);

    const dropped = reduce(fixture([{
      version: "20260729074023",
      name: "foreign_key_primary_key_include_cascade",
      sql: [
        ...setup,
        "ALTER TABLE public.parent DROP COLUMN kept_payload CASCADE;",
        "CREATE TABLE public.new_child (ref integer CONSTRAINT missing_key_fk REFERENCES public.parent);"
      ].join("\n")
    }]));
    expect(object(dropped, "constraint", "public", "parent_pk")).toBeUndefined();
    expect(object(dropped, "constraint", "public", "attached_fk")).toBeUndefined();
    expect(object(dropped, "constraint", "public", "missing_key_fk")?.attributes.referencedColumnBindingUnresolved).toBe(true);
  });

  it("separates unrelated unique keys from viable foreign key support", () => {
    const result = reduce(fixture([{
      version: "20260729074024",
      name: "foreign_key_primary_key_alternatives",
      sql: [
        "CREATE TABLE public.parent (id integer CONSTRAINT only_pk PRIMARY KEY, spare integer UNIQUE);",
        "CREATE TABLE public.child (parent_id integer CONSTRAINT attached_fk REFERENCES public.parent(id));",
        "ALTER TABLE public.parent DROP CONSTRAINT only_pk;"
      ].join("\n")
    }]));
    const fk = object(result, "constraint", "public", "attached_fk");
    expect(fk?.attributes.supportingPrimaryKey).toBe("only_pk");
    expect(object(result, "constraint", "public", "only_pk")).toBeDefined();
    expect(result.diagnostics.some(diagnostic =>
      diagnostic.code === "POSTGRES_SOURCE_CONSTRAINT_DEPENDENCY_RESTRICTED")).toBe(true);
  });

  it("rekeys row argument identities and their grants as a view and its schema move", () => {
    const result = reduce(fixture([{ version: "20260729074007", name: "relation_row_type_relocation", sql: [
      "CREATE SCHEMA source_area;",
      "CREATE SCHEMA archive;",
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW source_area.row_shape AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.read_argument(OUT result bigint, input source_area.row_shape) RETURNS bigint LANGUAGE sql AS $$ SELECT (input).id $$;",
      "CREATE FUNCTION public.read_set() RETURNS SETOF source_area.row_shape LANGUAGE sql AS $$ SELECT * FROM source_area.row_shape $$;",
      "GRANT EXECUTE ON FUNCTION public.read_argument(source_area.row_shape) TO authenticated;",
      "ALTER VIEW source_area.row_shape RENAME TO shifted;",
      "ALTER VIEW source_area.shifted SET SCHEMA archive;",
      "ALTER SCHEMA archive RENAME TO final_area;",
      "GRANT EXECUTE ON FUNCTION public.read_argument(final_area.shifted) TO anon;"
    ].join("\n") }]));
    const routine = object(result, "function", "public", "read_argument");
    expect(routine?.identity.signature).toBe("final_area.shifted");
    expect(routine?.references).toContainEqual(expect.objectContaining({
      relation: "argument_type",
      target: expect.objectContaining({ kind: "view", identity: { namespace: ["final_area"], name: "shifted" } })
    }));
    const setRoutine = object(result, "function", "public", "read_set");
    expect(setRoutine?.attributes.returnIdentity).toBe("setof final_area.shifted");
    const directGrants = result.catalog.objects.filter(fact =>
      fact.kind === "grant" && fact.references[0]?.target.identity.name === "read_argument");
    expect(directGrants.map(fact => [fact.attributes.grantee, fact.references[0]?.target.kind]).sort())
      .toEqual([["anon", "function"], ["authenticated", "function"], ["public", "function"]]);
  });

  it("records the retirement of an index in each schema through renames and drops", () => {
    const result = reduce(fixture([{ version: "20260729074010", name: "index_relocation_history", sql: [
      "CREATE SCHEMA archive;",
      "CREATE TABLE public.base (id bigint);",
      "CREATE INDEX index_on_base ON public.base(id);",
      "ALTER TABLE public.base SET SCHEMA archive;",
      "ALTER SCHEMA archive RENAME TO final_area;",
      "DROP SCHEMA final_area CASCADE;",
      "CREATE TABLE public.base (new_id bigint);"
    ].join("\n") }]));
    expect(object(result, "table", "public", "base")).toBeDefined();
    for (const schema of ["public", "archive", "final_area"]) {
      expect(object(result, "index", schema, "index_on_base")).toBeUndefined();
      expect(result.snapshot?.sourceCatalogTransitions).toContainEqual(expect.objectContaining({
        identity: `postgresql://${schema}/index/index_on_base`, action: "drop", eventCount: 2,
        parentIdentity: `postgresql://${schema}/table/base`
      }));
    }
  });

  it("rolls back earlier changes after a proven restricted drop aborts the transaction", () => {
    const result = reduce(fixture([{ version: "20260729074014", name: "failed_transaction", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.parent_view AS SELECT id FROM public.base;",
      "CREATE VIEW public.child_view AS SELECT id FROM public.parent_view;",
      "BEGIN;",
      "CREATE TABLE public.before_failure (id bigint);",
      "DROP VIEW public.parent_view;",
      "CREATE TABLE public.after_failure (id bigint);",
      "COMMIT;",
      "CREATE TABLE public.after_close (id bigint);"
    ].join("\n") }]));
    expect(object(result, "view", "public", "parent_view")).toBeDefined();
    expect(object(result, "view", "public", "child_view")).toBeDefined();
    expect(object(result, "table", "public", "before_failure")).toBeUndefined();
    expect(object(result, "table", "public", "after_failure")).toBeUndefined();
    expect(object(result, "table", "public", "after_close")).toBeDefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_ABORTED_TRANSACTION_ROLLED_BACK"
    }));
  });

  it("can reuse a savepoint to recover from failures and commit surrounding changes", () => {
    const result = reduce(fixture([{ version: "20260729074015", name: "failed_transaction_savepoint", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.parent_view AS SELECT id FROM public.base;",
      "CREATE VIEW public.child_view AS SELECT id FROM public.parent_view;",
      "BEGIN;",
      "CREATE TABLE public.before_savepoint (id bigint);",
      "SAVEPOINT library_change;",
      "CREATE TABLE public.first_attempt (id bigint);",
      "DROP VIEW public.parent_view;",
      "CREATE TABLE public.skipped (id bigint);",
      "ROLLBACK TO SAVEPOINT library_change;",
      "SAVEPOINT scratch;",
      "CREATE TABLE public.second_attempt (id bigint);",
      "DROP VIEW public.parent_view;",
      "ROLLBACK WORK TO library_change;",
      "CREATE TABLE public.final_attempt (id bigint);",
      "RELEASE SAVEPOINT library_change;",
      "COMMIT;"
    ].join("\n") }]));
    expect(object(result, "view", "public", "parent_view")).toBeDefined();
    expect(object(result, "table", "public", "before_savepoint")).toBeDefined();
    expect(object(result, "table", "public", "final_attempt")).toBeDefined();
    for (const name of ["first_attempt", "second_attempt", "skipped"]) {
      expect(object(result, "table", "public", name)).toBeUndefined();
    }
  });

  it("keeps the transaction checkpoint for RELEASE without the optional SAVEPOINT keyword", () => {
    const result = reduce(fixture([{ version: "20260729074016", name: "release_missing_savepoint", sql: [
      "CREATE TABLE public.base (id bigint);",
      "BEGIN;",
      "CREATE TABLE public.before_failure (id bigint);",
      "RELEASE no_such_savepoint;",
      "COMMIT;",
      "CREATE TABLE public.after_close (id bigint);"
    ].join("\n") }]));
    expect(result.snapshot).toBeDefined();
    expect(object(result, "table", "public", "base")).toBeDefined();
    expect(object(result, "table", "public", "before_failure")).toBeUndefined();
    expect(object(result, "table", "public", "after_close")).toBeDefined();
  });

  it("does not abort a transaction on an unproven procedurally conditional dependency", () => {
    const result = reduce(fixture([{ version: "20260729074017", name: "conditional_dependency_transaction", sql: [
      "CREATE TABLE public.target (id bigint PRIMARY KEY);",
      "CREATE TABLE public.other (id bigint);",
      "DO $$ BEGIN IF false THEN ALTER TABLE public.other ADD CONSTRAINT conditional_fk FOREIGN KEY (id) REFERENCES public.target(id); END IF; END $$;",
      "BEGIN;",
      "CREATE TABLE public.before_drop (id bigint);",
      "DROP TABLE public.target;",
      "CREATE TABLE public.after_drop (id bigint);",
      "COMMIT;"
    ].join("\n") }]));
    expect(object(result, "table", "public", "before_drop")).toBeDefined();
    expect(object(result, "table", "public", "after_drop")).toBeDefined();
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_ABORTED_TRANSACTION_ROLLED_BACK"
    }));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN"
    }));
  });

  it("accepts equivalent SQL result types and rejects replacements that change the routine contract", () => {
    const result = reduce(fixture([{ version: "20260729074018", name: "incompatible_return_replacement", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.row_shape AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.fetch(arg text) RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;",
      "CREATE OR REPLACE FUNCTION public.fetch(arg text) RETURNS int8 LANGUAGE sql AS $$ SELECT 2::bigint $$;",
      "CREATE OR REPLACE FUNCTION public.fetch(arg text) RETURNS public.row_shape LANGUAGE plpgsql AS $$ BEGIN EXECUTE 'select 1'; RETURN NULL; END $$;",
      "CREATE OR REPLACE FUNCTION public.fetch(arg text) RETURNS SETOF bigint LANGUAGE sql AS $$ SELECT 3::bigint $$;"
    ].join("\n") }]));
    const routine = object(result, "function", "public", "fetch");
    expect(routine?.attributes.returnIdentity).toBe("int8");
    expect(routine?.references).not.toContainEqual(expect.objectContaining({
      relation: "result_type", target: expect.objectContaining({ kind: "view" })
    }));
    expect(result.catalog.diagnostics.filter(item =>
      item.code === "POSTGRES_SOURCE_ROUTINE_RETURN_REPLACEMENT_INVALID")).toHaveLength(2);
  });

  it("retains unresolved routine targets as explicit frontier objects", () => {
    const source = fixture([{
      version: "20260729074500",
      name: "routine_frontier",
      sql: [
        "CREATE FUNCTION public.read_legacy() RETURNS bigint",
        "LANGUAGE sql AS $$ SELECT count(*) FROM public.legacy_accounts $$;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const frontier = object(
      result,
      "relation_frontier",
      "public",
      "legacy_accounts"
    );
    const routine = object(result, "function", "public", "read_legacy");

    expect(frontier?.attributes).toMatchObject({
      existenceConfidence: "may",
      frontierReason: "referenced_object_not_in_source_baseline"
    });
    expect(routine?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relation: "reads",
        target: expect.objectContaining({
          kind: "relation_frontier",
          identity: expect.objectContaining({ name: "legacy_accounts" })
        })
      })
    ]));
    expectSanitized(result);
  });

  it("retains a named static conditional foreign key on unique relation frontiers", () => {
    const source = fixture([{
      version: "20260729074700",
      name: "conditional_frontier_foreign_key",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE FUNCTION app.observe_pending() RETURNS bigint",
        "LANGUAGE sql AS $$ SELECT count(*) FROM app.pending_child JOIN app.pending_parent ON true $$;",
        "DO $$",
        "BEGIN",
        "  IF true THEN",
        "    ALTER TABLE app.pending_child",
        "      ADD CONSTRAINT pending_child_parent_fkey",
        "      FOREIGN KEY (parent_id)",
        "      REFERENCES app.pending_parent(id)",
        "      ON UPDATE CASCADE ON DELETE SET NULL;",
        "  END IF;",
        "END",
        "$$;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const constraint = object(
      result,
      "constraint",
      "app",
      "pending_child_parent_fkey"
    );

    expect(object(result, "table", "app", "pending_child")).toBeUndefined();
    expect(object(result, "relation_frontier", "app", "pending_child"))
      .toBeDefined();
    expect(constraint?.attributes).toMatchObject({
      columns: ["parent_id"],
      constraintKind: "foreign_key",
      existenceConfidence: "may",
      onDelete: "set_null",
      onUpdate: "cascade",
      referencedColumns: ["id"],
      sourceCondition: "procedural_conditional"
    });
    expect(constraint?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relation: "applies_to",
        target: expect.objectContaining({
          kind: "relation_frontier",
          identity: expect.objectContaining({ name: "pending_child" })
        })
      }),
      expect.objectContaining({
        relation: "references",
        target: expect.objectContaining({
          kind: "relation_frontier",
          identity: expect.objectContaining({ name: "pending_parent" })
        })
      })
    ]));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_PROCEDURAL_CONDITIONAL_PARTIAL"
    }));
    expect(result.complete).toBe(false);
    expectSanitized(result);
  });

  it("changes TRIGGER USER state on the named relation without requiring a trigger named user", () => {
    const source = fixture([{
      version: "20260729074700",
      name: "user_trigger_state",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        "CREATE TABLE app.other(id integer);",
        "CREATE TABLE app.empty(id integer);",
        "CREATE FUNCTION app.fire() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
        "CREATE TRIGGER audit BEFORE INSERT ON app.items FOR EACH ROW EXECUTE FUNCTION app.fire();",
        'CREATE TRIGGER "user" BEFORE INSERT ON app.items FOR EACH ROW EXECUTE FUNCTION app.fire();',
        "CREATE TRIGGER audit BEFORE INSERT ON app.other FOR EACH ROW EXECUTE FUNCTION app.fire();",
        "ALTER TABLE app.empty DISABLE TRIGGER USER;",
        "ALTER TABLE app.items DISABLE TRIGGER USER;",
        'ALTER TABLE app.items ENABLE TRIGGER "user";'
      ].join("\n")
    }]);
    const result = reduce(source);
    const states = result.catalog.objects
      .filter((entry) => entry.kind === "trigger")
      .map((entry) => ({
        table: entry.references.find((reference) => reference.relation === "applies_to")?.target.identity.name,
        name: entry.identity.name,
        enabled: entry.attributes.enabled
      }));
    expect(states).toHaveLength(3);
    expect(states).toEqual(expect.arrayContaining([
      { table: "items", name: "audit", enabled: "disabled" },
      { table: "items", name: "user", enabled: "origin" },
      { table: "other", name: "audit", enabled: "origin" }
    ]));
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it("binds later DDL to generated PostgreSQL constraint names after a table rename", () => {
    const source = fixture([{
      version: "20260729074704",
      name: "generated_constraint_names",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.parents(id integer PRIMARY KEY);",
        "CREATE TABLE app.payloads(",
        "  id int PRIMARY KEY, parent_id int REFERENCES app.parents(id),",
        "  status text CHECK (status IN ('new', 'done'))",
        ");",
        "ALTER TABLE app.payloads RENAME TO events;",
        "ALTER TABLE app.events RENAME CONSTRAINT payloads_pkey TO events_pkey;",
        "ALTER TABLE app.events RENAME CONSTRAINT payloads_parent_id_fkey TO events_parent_fk;",
        "ALTER TABLE app.events DROP CONSTRAINT payloads_status_check;",
        "ALTER TABLE app.events ADD CONSTRAINT replacement_status CHECK (status IN ('new'));"
      ].join("\n")
    }]);
    const result = reduce(source);
    const constraints = result.catalog.objects
      .filter((entry) => entry.kind === "constraint" && entry.references.some((reference) =>
        reference.relation === "applies_to" && reference.target.identity.name === "events"));
    expect(constraints.map((entry) => entry.identity.name).sort()).toEqual([
      "events_parent_fk", "events_pkey", "replacement_status"
    ]);
    expect(constraints.find((entry) => entry.identity.name === "events_parent_fk")?.references)
      .toEqual(expect.arrayContaining([expect.objectContaining({
        relation: "references", target: expect.objectContaining({ identity: expect.objectContaining({ name: "parents" }) })
      })]));
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
    expectSanitized(result);
  });

  it("uses the PostgreSQL collision suffix without binding to a constraint on another table", () => {
    const source = fixture([{
      version: "20260729074705",
      name: "generated_check_collision",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.other(status text CONSTRAINT items_status_check CHECK (status IN ('new')));",
        "CREATE TABLE app.items(status text, CHECK (status IN ('new')));",
        "ALTER TABLE app.items RENAME CONSTRAINT items_status_check1 TO item_status;"
      ].join("\n")
    }]);
    const result = reduce(source);
    expect(object(result, "constraint", "app", "item_status")).toBeDefined();
    expect(object(result, "constraint", "app", "items_status_check")).toBeDefined();
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it("retains a generated-name candidate when dynamic DDL makes namespace history incomplete", () => {
    const source = fixture([{
      version: "20260729074706",
      name: "unverified_generated_check",
      sql: [
        "CREATE SCHEMA app;",
        "DO $$ BEGIN EXECUTE 'SELECT 1'; END $$;",
        "CREATE TABLE app.items(status text, CHECK (status IN ('new')));",
        "ALTER TABLE app.items DROP CONSTRAINT items_status_check;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const candidate = result.catalog.objects.find((entry) =>
      entry.kind === "constraint" && entry.attributes.generatedConstraintName === "items_status_check");
    expect(candidate?.attributes.columns).toEqual([]);
    expect(candidate?.evidence).toContainEqual(expect.objectContaining({
      kind: "inferred", confidence: "may"
    }));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_GENERATED_CONSTRAINT_NAME_UNVERIFIED"
    }));
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it("uses the PostgreSQL byte limit for names generated from multibyte identifiers", () => {
    const table = "列".repeat(21);
    const generated = `${"列".repeat(19)}_pkey`;
    const source = fixture([{
      version: "20260729074707",
      name: "generated_multibyte_name",
      sql: [
        "CREATE SCHEMA app;",
        `CREATE TABLE app."${table}" (id int PRIMARY KEY);`,
        `ALTER TABLE app."${table}" RENAME CONSTRAINT "${generated}" TO table_pk;`
      ].join("\n")
    }]);
    const result = reduce(source);
    expect(object(result, "constraint", "app", "table_pk")).toBeDefined();
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it("keeps policies from a scalar-guarded block linked to later DDL with conditional evidence", () => {
    const source = fixture([{
      version: "20260729074708",
      name: "scalar_guarded_policies",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        "CREATE TABLE app.bootstrap(enabled boolean);",
        "DO $outer$ BEGIN",
        "  IF (SELECT enabled FROM app.bootstrap) THEN",
        "    EXECUTE $ddl$ CREATE FUNCTION app.is_ready() RETURNS boolean",
        "      LANGUAGE sql AS $helper$ SELECT true $helper$ $ddl$;",
        "    CREATE POLICY visible ON app.items FOR SELECT TO public USING (app.is_ready());",
        "    CREATE POLICY immutable ON app.items FOR UPDATE TO public USING (false) WITH CHECK (false);",
        "  END IF;",
        "END $outer$;",
        "ALTER POLICY visible ON app.items TO visitor;",
        "DROP POLICY immutable ON app.items;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const visible = object(result, "policy", "app", "visible");
    expect(visible?.attributes).toMatchObject({
      command: "select", roles: ["visitor"], existenceConfidence: "may", sourceCondition: "procedural_conditional"
    });
    expect(visible?.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ confidence: "may", location: expect.objectContaining({ startLine: 4 }) }),
      expect.objectContaining({ confidence: "may", location: expect.objectContaining({ startLine: 12 }) })
    ]));
    expect(object(result, "policy", "app", "immutable")).toBeUndefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_UNSUPPORTED_DYNAMIC_SQL"
    }));
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it("keeps policy state unresolved for a scalar guard with an opaque statement after CREATE POLICY", () => {
    const source = fixture([{
      version: "20260729074709",
      name: "scalar_guarded_policy_with_opaque_tail",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        "CREATE TABLE app.bootstrap(enabled boolean);",
        "DO $outer$ BEGIN",
        "  IF (SELECT enabled FROM app.bootstrap) THEN",
        "    CREATE POLICY visible ON app.items USING (true);",
        "    EXECUTE $ddl$ DROP POLICY visible ON app.items $ddl$;",
        "  END IF;",
        "END $outer$;",
        "ALTER POLICY visible ON app.items TO visitor;"
      ].join("\n")
    }]);
    const result = reduce(source);
    expect(object(result, "policy", "app", "visible")).toBeUndefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it.each([
    ["an index-only continuation", "CREATE INDEX IF NOT EXISTS %I ON app.%I (%I)", false],
    ["a dynamic policy drop", "DROP POLICY %I ON app.%I", true]
  ])("retains a policy asserted by its full catalog identity with %s", (_description, template, missing) => {
    const source = fixture([{
      version: "20260729074710",
      name: "policy_catalog_preflight",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        "DO $migration$ DECLARE target RECORD; BEGIN",
        "  IF to_regclass('app.items') IS NULL THEN RAISE EXCEPTION 'Missing table'; END IF;",
        "  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies",
        "    WHERE policyname = 'visible' AND schemaname = 'app' AND tablename = 'items' AND cmd = 'SELECT')",
        "  THEN RAISE EXCEPTION 'Missing policy'; END IF;",
        "  FOR target IN SELECT * FROM (VALUES ('items', 'id', 'items_id_idx'))",
        "    AS wanted(table_name, column_name, index_name) LOOP",
        "    IF to_regclass(format('app.%I', target.table_name)) IS NULL THEN RAISE EXCEPTION 'Missing table %', target.table_name; END IF;",
        `    EXECUTE format('${template}', target.index_name, target.table_name, target.column_name);`,
        "  END LOOP;",
        "END $migration$;",
        "ALTER POLICY visible ON app.items TO visitor;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const policy = object(result, "policy", "app", "visible");
    const missingIdentity = result.catalog.diagnostics.some((entry) => entry.code === "POSTGRES_SOURCE_MISSING_IDENTITY");
    expect(missingIdentity).toBe(missing);
    if (missing) {
      expect(policy).toBeUndefined();
    } else {
      expect(policy?.attributes).toMatchObject({
        command: "select", roles: ["visitor"], existenceConfidence: "may",
        sourceCondition: "procedural_catalog_assertion"
      });
      expect(policy?.attributes.usingExpressionHash).toBeUndefined();
      expect(policy?.attributes.permissive).toBeUndefined();
      expect(policy?.evidence).toContainEqual(expect.objectContaining({ confidence: "may" }));
    }
  });

  it("binds validations to named CHECK constraints declared in matching catalog guards", () => {
    const source = fixture([{
      version: "20260729074701",
      name: "guarded_check_constraints",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        "CREATE TABLE app.other(id integer CONSTRAINT positive_id CHECK (id >= 0));",
        "DO $$ BEGIN",
        "  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint",
        "    WHERE conrelid = 'app.items'::pg_catalog.regclass AND conname = 'positive_id') THEN",
        "    ALTER TABLE app.items ADD CONSTRAINT positive_id CHECK (id > 0) NOT VALID;",
        "  END IF;",
        "  IF NOT EXISTS (SELECT 1 FROM pg_constraint",
        "    WHERE conname = 'small_id' AND conrelid = 'app.items'::regclass) THEN",
        "    ALTER TABLE app.items ADD CONSTRAINT small_id CHECK (id < 100) NOT VALID;",
        "  END IF;",
        "END $$;",
        "ALTER TABLE app.items VALIDATE CONSTRAINT positive_id;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const constraints = result.catalog.objects.filter((entry) =>
      entry.kind === "constraint" && entry.references.some((reference) =>
        reference.relation === "applies_to" && reference.target.kind === "table" &&
        reference.target.identity.name === "items"));
    const positive = constraints.find((entry) => entry.identity.name === "positive_id");
    const small = constraints.find((entry) => entry.identity.name === "small_id");
    expect(positive?.attributes).toMatchObject({
      constraintKind: "check", existenceConfidence: "may", validated: true
    });
    expect(small?.attributes).toMatchObject({ constraintKind: "check", validated: false });
    expect(positive?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ relation: "applies_to", target: expect.objectContaining({
        kind: "table", identity: expect.objectContaining({ name: "items" })
      }) })
    ]));
    expect(result.catalog.diagnostics).not.toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
    expectSanitized(result);
  });

  it.each([
    ["pg_constraint", "conrelid = 'app.other'::regclass AND conname = 'positive_id'"],
    ["pg_constraint", "conrelid = 'app.items'::regclass AND conname = 'other_id'"],
    ["pg_constraint", "conrelid = 'app.items'::regclass OR conname = 'positive_id'"],
    ['"pg_catalog.pg_constraint"', "conrelid = 'app.items'::regclass AND conname = 'positive_id'"]
  ])("keeps a mismatched CHECK guard unresolved (%s, %s)", (catalog, condition) => {
    const source = fixture([{
      version: "20260729074702",
      name: "mismatched_check_guard",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM ${catalog} WHERE ${condition}) THEN`,
        "  ALTER TABLE app.items ADD CONSTRAINT positive_id CHECK (id > 0) NOT VALID;",
        "END IF; END $$;",
        "ALTER TABLE app.items VALIDATE CONSTRAINT positive_id;"
      ].join("\n")
    }]);
    const result = reduce(source);
    expect(object(result, "constraint", "app", "positive_id")).toBeUndefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_MISSING_IDENTITY"
    }));
  });

  it("keeps a guarded CHECK unresolved when dynamic SQL can change it later in the block", () => {
    const source = fixture([{
      version: "20260729074703",
      name: "guarded_check_then_dynamic_drop",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id integer);",
        "DO $$ BEGIN",
        "  IF NOT EXISTS (SELECT 1 FROM pg_constraint",
        "    WHERE conrelid = 'app.items'::regclass AND conname = 'positive_id') THEN",
        "    ALTER TABLE app.items ADD CONSTRAINT positive_id CHECK (id > 0) NOT VALID;",
        "  END IF;",
        "  EXECUTE 'ALTER TABLE app.items DROP CONSTRAINT positive_id';",
        "END $$;"
      ].join("\n")
    }]);
    const result = reduce(source);
    expect(object(result, "constraint", "app", "positive_id")).toBeUndefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_UNSUPPORTED_DYNAMIC_SQL"
    }));
  });

  it("does not partially admit a conditional foreign key from a dynamic procedural body", () => {
    const source = fixture([{
      version: "20260729074800",
      name: "dynamic_conditional_foreign_key",
      sql: [
        "CREATE TABLE app.parent(id bigint);",
        "CREATE TABLE app.child(parent_id bigint);",
        "DO $$",
        "BEGIN",
        "  IF true THEN",
        "    ALTER TABLE app.child ADD CONSTRAINT child_parent_fkey",
        "      FOREIGN KEY (parent_id) REFERENCES app.parent(id);",
        "    EXECUTE 'SELECT 1';",
        "  END IF;",
        "END",
        "$$;"
      ].join("\n")
    }]);
    const result = reduce(source);

    expect(object(result, "constraint", "app", "child_parent_fkey"))
      .toBeUndefined();
    expect(result.catalog.diagnostics.some((item) =>
      item.code.includes("UNSUPPORTED_DYNAMIC_SQL")
    )).toBe(true);
    expectSanitized(result);
  });

  it("scopes a trigger to a unique relation frontier without promoting a table", () => {
    const source = fixture([{
      version: "20260729074900",
      name: "frontier_trigger",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE FUNCTION app.observe_pending() RETURNS bigint",
        "LANGUAGE sql AS $$ SELECT count(*) FROM app.pending_rows $$;",
        "CREATE FUNCTION app.guard_pending() RETURNS trigger",
        "LANGUAGE plpgsql AS $$ BEGIN RETURN OLD; END $$;",
        "CREATE TRIGGER shared_guard BEFORE DELETE ON app.pending_rows",
        "FOR EACH ROW EXECUTE FUNCTION app.guard_pending();"
      ].join("\n")
    }]);
    const result = reduce(source);
    const trigger = object(result, "trigger", "app", "shared_guard");

    expect(object(result, "table", "app", "pending_rows")).toBeUndefined();
    expect(object(result, "relation_frontier", "app", "pending_rows"))
      .toBeDefined();
    expect(trigger?.identity.namespace).toEqual(["app", "pending_rows"]);
    expect(trigger?.attributes).toMatchObject({
      events: ["delete"],
      tableName: "pending_rows",
      tableSchema: "app",
      timing: "before"
    });
    expect(trigger?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relation: "applies_to",
        target: expect.objectContaining({ kind: "relation_frontier" })
      }),
      expect.objectContaining({
        relation: "executes",
        target: expect.objectContaining({
          kind: "function",
          identity: expect.objectContaining({ name: "guard_pending" })
        })
      })
    ]));
    expectSanitized(result);
  });

  it("routes view triggers to the correct view and replaces their exact trigger function", () => {
    const result = reduce(fixture([{ version: "20260729074901", name: "view_trigger_edges", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.write_through AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.first_handler() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      'CREATE FUNCTION public.next_handler() RETURNS "pg_catalog"."trigger" LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;',
      "CREATE FUNCTION public.next_handler(arg integer) RETURNS integer LANGUAGE sql AS $$ SELECT arg $$;",
      "CREATE TRIGGER update_view INSTEAD OF UPDATE ON public.write_through FOR EACH ROW EXECUTE FUNCTION public.first_handler();",
      "CREATE OR REPLACE TRIGGER update_view INSTEAD OF UPDATE ON public.write_through FOR ROW EXECUTE FUNCTION public.next_handler();",
      "CREATE TRIGGER before_view BEFORE UPDATE ON public.write_through EXECUTE FUNCTION public.first_handler();",
      "ALTER TRIGGER update_view ON public.write_through RENAME TO view_update;"
    ].join("\n") }]));
    const trigger = object(result, "trigger", "public", "view_update");
    expect(trigger?.identity.namespace).toEqual(["public", "write_through"]);
    expect(trigger?.attributes).toMatchObject({ timing: "instead_of", granularity: "row", events: ["update"] });
    expect(trigger?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ relation: "applies_to", target: expect.objectContaining({
        kind: "view", identity: { namespace: ["public"], name: "write_through" }
      }) }),
      expect.objectContaining({ relation: "executes", target: expect.objectContaining({
        kind: "function", identity: { namespace: ["public"], name: "next_handler", signature: "" }
      }) })
    ]));
    expect(trigger?.references).not.toContainEqual(expect.objectContaining({
      target: expect.objectContaining({ identity: expect.objectContaining({ name: "first_handler" }) })
    }));
    expect(object(result, "trigger", "public", "before_view")?.attributes.granularity).toBe("statement");
  });

  it("rejects invalid view and table triggers and retires the view's own trigger on drop", () => {
    const result = reduce(fixture([{ version: "20260729074902", name: "view_trigger_shape", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.write_through AS SELECT id FROM public.base;",
      "CREATE MATERIALIZED VIEW public.cached AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.handler() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "CREATE FUNCTION public.wrong_handler() RETURNS bigint LANGUAGE sql AS $$ SELECT 1 $$;",
      "CREATE TRIGGER bad_table INSTEAD OF UPDATE ON public.base FOR EACH ROW EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_row BEFORE UPDATE ON public.write_through FOR EACH ROW EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_level INSTEAD OF UPDATE ON public.write_through EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_column INSTEAD OF UPDATE OF id ON public.write_through FOR EACH ROW EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_matview BEFORE UPDATE ON public.cached EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_routine INSTEAD OF UPDATE ON public.write_through FOR EACH ROW EXECUTE FUNCTION public.wrong_handler();",
      "CREATE TRIGGER bad_transition AFTER UPDATE ON public.write_through REFERENCING NEW TABLE AS pending FOR EACH STATEMENT EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_when AFTER UPDATE ON public.write_through FOR EACH STATEMENT WHEN (new.id IS NOT NULL) EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_whole_row AFTER UPDATE ON public.write_through FOR EACH STATEMENT WHEN (NEW IS NOT NULL) EXECUTE FUNCTION public.handler();",
      "CREATE TRIGGER bad_argument INSTEAD OF UPDATE ON public.write_through FOR EACH ROW EXECUTE FUNCTION public.handler(1+2);",
      "CREATE TRIGGER owned INSTEAD OF UPDATE ON public.write_through FOR EACH ROW EXECUTE FUNCTION public.handler();",
      "DROP VIEW public.write_through;"
    ].join("\n") }]));
    expect(object(result, "view", "public", "write_through")).toBeUndefined();
    expect(object(result, "table", "public", "base")).toBeDefined();
    expect(object(result, "function", "public", "handler")).toBeDefined();
    expect(result.catalog.objects.filter(fact => fact.kind === "trigger")).toHaveLength(0);
    for (const code of ["POSTGRES_SOURCE_TRIGGER_RELATION_SHAPE_INVALID", "POSTGRES_SOURCE_TRIGGER_ROUTINE_INCOMPATIBLE"]) {
      expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({ code }));
    }
    expect(result.catalog.diagnostics.filter(item => item.code === "POSTGRES_SOURCE_TRIGGER_RELATION_SHAPE_INVALID"))
      .toHaveLength(8);
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({ code: "POSTGRES_SOURCE_UNSUPPORTED_TRANSITION" }));
  });

  it("binds the system trigger type before unlisted application schemas", () => {
    const result = reduce(fixture([{ version: "20260729074901", name: "system_type_precedence", sql: [
      "CREATE SCHEMA app;",
      "CREATE TYPE app.trigger AS ENUM ('entry');",
      "CREATE TABLE public.events (id bigint);",
      "SET search_path TO /* resolved by PostgreSQL */ public, app;",
      "CREATE FUNCTION public.accepted() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;",
      "CREATE TRIGGER accepted BEFORE INSERT OR UPDATE OF id ON public.events FOR EACH ROW EXECUTE FUNCTION public.accepted();",
      "SET search_path TO app, pg_catalog, public;",
      "CREATE FUNCTION public.shadowed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;",
      "CREATE TRIGGER shadowed BEFORE INSERT OR UPDATE OF id ON public.events FOR EACH ROW EXECUTE FUNCTION public.shadowed();"
    ].join("\n") }]));
    expect(object(result, "trigger", "public", "accepted")?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({relation: "applies_to"}),
      expect.objectContaining({relation: "executes"})
    ]));
    expect(object(result, "trigger", "public", "shadowed")).toBeUndefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_TRIGGER_ROUTINE_RETURN_UNRESOLVED"
    }));
  });

  it("tracks quoted and renamed temporary types across savepoints and commits", () => {
    const handler = (name: string) => `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;`;
    const trigger = (name: string) => `CREATE TRIGGER ${name} BEFORE INSERT ON public.events FOR EACH ROW EXECUTE FUNCTION public.${name}();`;
    const result = reduce(fixture([{ version: "20260729074902", name: "temporary_type_precedence", sql: [
      "CREATE TABLE public.events (id bigint);",
      'CREATE TEMP TABLE "Trigger" (id bigint);',
      handler("unshadowed"), trigger("unshadowed"),
      "BEGIN;",
      "CREATE TEMP TABLE /* legal SQL whitespace */ scratch (id bigint);",
      "SAVEPOINT before_rename;",
      "ALTER TABLE scratch RENAME TO trigger;",
      handler("rolled_back"), trigger("rolled_back"),
      "ROLLBACK TO before_rename;",
      handler("after_savepoint"), trigger("after_savepoint"),
      "ALTER TABLE scratch RENAME TO trigger;",
      handler("shadowed"), trigger("shadowed"),
      "DROP TABLE pg_temp.trigger CASCADE;",
      handler("after_drop"), trigger("after_drop"),
      "CREATE TEMP TABLE trigger (id bigint) ON COMMIT DROP;",
      "COMMIT;",
      handler("after_commit"), trigger("after_commit")
    ].join("\n") }]));
    for (const name of ["unshadowed", "after_savepoint", "after_drop", "after_commit"]) {
      expect(object(result, "trigger", "public", name)?.references).toContainEqual(expect.objectContaining({
        relation: "executes", target: expect.objectContaining({identity: expect.objectContaining({name})})
      }));
    }
    for (const name of ["rolled_back", "shadowed"]) expect(object(result, "trigger", "public", name)).toBeUndefined();
  });

  it("preserves opaque routine references and update columns through DDL and SQL bodies", () => {
    const routineName = "credential_check";
    const scalarName = "credential_scalar";
    const columnName = "password_hash";
    const routine = redactedPostgresIdentifier(routineName, "routine")!;
    const scalar = redactedPostgresIdentifier(scalarName, "routine")!;
    const column = redactedPostgresIdentifier(columnName, "column")!;
    const result = reduce(fixture([{ version: "20260729074900", name: "opaque_trigger_fields", sql: [
      `CREATE TABLE public.events (${columnName} text, ordinary bigint);`,
      `CREATE INDEX events_lookup ON public.events (${columnName}) INCLUDE (ordinary);`,
      `CREATE FUNCTION public.${routineName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;`,
      `CREATE FUNCTION public.${scalarName}() RETURNS bigint LANGUAGE sql AS $$ SELECT 1 $$;`,
      `CREATE FUNCTION public.wrapper() RETURNS bigint LANGUAGE sql AS $$ SELECT public.${scalarName}() $$;`,
      `CREATE TRIGGER audit BEFORE INSERT OR UPDATE OF ${columnName}, ordinary ON public.events FOR EACH ROW EXECUTE FUNCTION public.${routineName}();`,
      `GRANT EXECUTE ON FUNCTION public.${routineName}() TO authenticated;`
    ].join("\n") }]));
    const trigger = object(result, "trigger", "public", "audit");
    expect(trigger?.attributes.columns).toEqual([column, "ordinary"]);
    expect(object(result, "column", "public", column)).toBeDefined();
    expect(object(result, "index", "public", "events_lookup")?.references).toEqual(expect.arrayContaining(
      [column, "ordinary"].map(name => expect.objectContaining({
        relation: "references", target: expect.objectContaining({
          kind: "column", identity: expect.objectContaining({name})
        })
      }))
    ));
    expect(trigger?.references).toContainEqual(expect.objectContaining({
      relation: "executes", target: expect.objectContaining({identity: expect.objectContaining({name: routine})})
    }));
    expect(object(result, "function", "public", "wrapper")?.references).toContainEqual(expect.objectContaining({
      relation: "executes", target: expect.objectContaining({identity: expect.objectContaining({name: scalar})})
    }));
    const serialized = JSON.stringify(result);
    for (const secretLikeName of [routineName, scalarName, columnName]) {
      expect(serialized).not.toContain(secretLikeName);
    }
  });

  it("preserves schema-qualified trigger bindings when SQL changes the unqualified search path", () => {
    const result = reduce(fixture([{ version: "20260729074903", name: "trigger_search_path", sql: [
      "CREATE SCHEMA app;",
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.target_view AS SELECT id FROM public.base;",
      "CREATE VIEW app.target_view AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.handle() RETURNS pg_catalog.trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "CREATE FUNCTION app.handle() RETURNS pg_catalog.trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "CREATE TRIGGER existing INSTEAD OF UPDATE ON public.target_view FOR EACH ROW EXECUTE FUNCTION public.handle();",
      "SET search_path TO app, public;",
      "CREATE TRIGGER unknown_owner INSTEAD OF UPDATE ON target_view FOR EACH ROW EXECUTE FUNCTION public.handle();",
      "CREATE TRIGGER unknown_routine INSTEAD OF UPDATE ON app.target_view FOR EACH ROW EXECUTE FUNCTION handle();",
      "DROP TRIGGER IF EXISTS existing ON target_view;",
      "CREATE TRIGGER qualified INSTEAD OF UPDATE ON app.target_view FOR EACH ROW EXECUTE FUNCTION app.handle();"
    ].join("\n") }]));
    const trigger = object(result, "trigger", "public", "existing");
    expect(trigger?.identity.namespace).toEqual(["public", "target_view"]);
    expect(object(result, "trigger", "app", "qualified")).toBeDefined();
    expect(object(result, "trigger", "public", "unknown_owner")).toBeUndefined();
    expect(object(result, "trigger", "app", "unknown_routine")).toBeUndefined();
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_TRIGGER_NAMESPACE_UNRESOLVED"
    }));
  });

  it("honors SET SCHEMA across migrations and restores the session path after local rollback", () => {
    const result = reduce(fixture([
      { version: "20260729074905", name: "session_search_path", sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE public.base (id bigint);",
        "CREATE VIEW public.target_view AS SELECT id FROM public.base;",
        "CREATE FUNCTION public.handle() RETURNS pg_catalog.trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
        "SET SCHEMA 'app';"
      ].join("\n") },
      { version: "20260729074906", name: "scope_recovery", sql: [
        "CREATE TRIGGER unbound INSTEAD OF UPDATE ON target_view FOR EACH ROW EXECUTE FUNCTION public.handle();",
        "DROP VIEW IF EXISTS target_view;",
        "BEGIN;",
        "SET LOCAL search_path TO public;",
        "CREATE TRIGGER rolled_back INSTEAD OF UPDATE ON target_view FOR EACH ROW EXECUTE FUNCTION public.handle();",
        "ROLLBACK;",
        "CREATE TRIGGER still_unbound INSTEAD OF UPDATE ON target_view FOR EACH ROW EXECUTE FUNCTION public.handle();",
        "SET search_path TO public;",
        "CREATE TRIGGER qualified_path INSTEAD OF UPDATE ON target_view FOR EACH ROW EXECUTE FUNCTION public.handle();"
      ].join("\n") }
    ]));
    expect(object(result, "view", "public", "target_view")).toBeDefined();
    expect(object(result, "trigger", "public", "qualified_path")).toBeDefined();
    for (const name of ["unbound", "rolled_back", "still_unbound"]) {
      expect(object(result, "trigger", "public", name)).toBeUndefined();
    }
  });

  it("retains a trigger function's result identity from its original declaration", () => {
    const result = reduce(fixture([{ version: "20260729074907", name: "trigger_type_at_declaration", sql: [
      "CREATE SCHEMA app;",
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.target_view AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.builtin() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "CREATE TYPE app.trigger AS ENUM ('ok');",
      "SET search_path TO app, pg_catalog, public;",
      "CREATE FUNCTION public.custom() RETURNS trigger LANGUAGE sql AS $$ SELECT 'ok'::app.trigger $$;",
      "ALTER TYPE app.trigger RENAME TO moved_type;",
      "CREATE TRIGGER legitimate INSTEAD OF UPDATE ON public.target_view FOR EACH ROW EXECUTE FUNCTION public.builtin();",
      "CREATE TRIGGER shadowed INSTEAD OF UPDATE ON public.target_view FOR EACH ROW EXECUTE FUNCTION public.custom();"
    ].join("\n") }]));
    expect(object(result, "trigger", "public", "legitimate")).toBeDefined();
    expect(object(result, "trigger", "public", "shadowed")).toBeUndefined();
    expect(object(result, "function", "public", "builtin")?.attributes.returnsBuiltinTrigger).toBe(true);
    expect(object(result, "function", "public", "custom")?.attributes.returnsBuiltinTrigger).toBeUndefined();
  });

  it.each([["", false], [" CASCADE", true]])("handles dependent view triggers on DROP FUNCTION%s", (behavior, cascade) => {
    const result = reduce(fixture([{ version: "20260729074904", name: "routine_trigger_drop", sql: [
      "CREATE TABLE public.base (id bigint);",
      "CREATE VIEW public.target_view AS SELECT id FROM public.base;",
      "CREATE FUNCTION public.handle() RETURNS pg_catalog.trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
      "CREATE TRIGGER existing INSTEAD OF UPDATE ON public.target_view FOR EACH ROW EXECUTE FUNCTION public.handle();",
      `DROP FUNCTION public.handle()${behavior};`
    ].join("\n") }]));
    expect(object(result, "view", "public", "target_view")).toBeDefined();
    if (cascade) {
      expect(object(result, "function", "public", "handle")).toBeUndefined();
      expect(object(result, "trigger", "public", "existing")).toBeUndefined();
    } else {
      expect(object(result, "function", "public", "handle")).toBeDefined();
      expect(object(result, "trigger", "public", "existing")).toBeDefined();
      expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
        code: "POSTGRES_SOURCE_ROUTINE_DROP_RESTRICTED"
      }));
    }
  });

  it.each([false, true])("pins repeated static SQL calls to individual lines and withholds overloaded targets (%s)", (overload) => {
    const source = fixture([{ version: "20260729075500", name: "qualified_calls", sql: [
      "CREATE FUNCTION public.items(p integer, with_info boolean DEFAULT false) RETURNS integer LANGUAGE sql AS $$ SELECT p $$;",
      "CREATE FUNCTION public.summary(n integer) RETURNS integer LANGUAGE plpgsql AS $$",
      "BEGIN",
      "  PERFORM * FROM public.items(n);",
      "  RETURN (SELECT * FROM public.items(n, true));",
      "END $$;",
      ...(overload ? ["CREATE FUNCTION public.items(p text) RETURNS integer LANGUAGE sql AS $$ SELECT 0 $$;"] : [])
    ].join("\n") }]);
    const builder = new InMemoryGraphBuilder("qualified-calls");
    contributeDatabaseCatalogs(builder, [reduce(source).catalog as never]);
    const graph = builder.build(), caller = graph.entities.find(x => x.name === "public.summary(integer)");
    const edges = graph.edges.filter(edge => edge.source === caller?.id && edge.relation === "executes");
    expect(caller).toBeDefined();
    const confirmed = edges.flatMap(edge => edge.evidence.filter(item => item.confidence === "confirmed"));
    expect(confirmed.map(e => e.location?.startLine).sort()).toEqual(overload ? [] : [4, 5]);
  });

  it("publishes proven routine reads, writes, and materialized-view refreshes", () => {
    const source = fixture([{
      version: "20260729075000",
      name: "routine_dependencies",
      sql: [
        "CREATE TABLE public.accounts(id bigint, active boolean);",
        "CREATE TABLE public.audit_events(id bigint);",
        "CREATE MATERIALIZED VIEW public.account_totals AS SELECT id FROM public.accounts;",
        "CREATE FUNCTION public.apply_change() RETURNS void",
        "LANGUAGE plpgsql SET search_path = public AS $$",
        "BEGIN",
        "  PERFORM id FROM public.accounts;",
        "  UPDATE public.accounts SET active = true;",
        "  INSERT INTO public.audit_events(id) VALUES (1);",
        "  REFRESH MATERIALIZED VIEW public.account_totals;",
        "END",
        "$$;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const routine = object(result, "function", "public", "apply_change");

    expect(routine?.references.map((reference) => [
      reference.relation,
      reference.target.identity.name
    ])).toEqual([
      ["writes", "audit_events"],
      ["reads", "accounts"],
      ["writes", "accounts"],
      ["refreshes", "account_totals"]
    ]);

    const builder = new InMemoryGraphBuilder("routine-dependencies");
    contributeDatabaseCatalogs(builder, [result.catalog as never]);
    const graph = builder.build();
    const routineEntity = graph.entities.find((entity) =>
      entity.kind === "database_object" &&
      entity.name === "public.apply_change()"
    );
    expect(graph.edges.filter((edge) => edge.source === routineEntity?.id)
      .map((edge) => edge.relation).sort()).toEqual([
      "reads", "refreshes", "writes", "writes"
    ]);
    expectSanitized(result);
  });

  it("retains public objects while reducing an unqualified enum exactly", () => {
    const source = fixture([{
      version: "20260729080000",
      name: "partial_namespace_then_table",
      sql: [
        "CREATE TYPE mood AS ENUM ('ok');",
        "CREATE TABLE inspections(id bigint PRIMARY KEY);"
      ].join("\n")
    }]);
    const result = reduce(source);

    expect(object(result, "table", "public", "inspections")).toBeDefined();
    expect(object(result, "column", "public", "id")).toBeDefined();
    expect(object(result, "type", "public", "mood")).toBeDefined();
    expect(result.catalog.diagnostics.some((entry) =>
      entry.code === "POSTGRES_SOURCE_NAMESPACE_ASSUMED_PUBLIC"
    )).toBe(false);
    expect(result.complete).toBe(false);
    if (result.snapshot === undefined || result.catalog === undefined) {
      throw new Error("Expected a publishable partial reduction.");
    }
    expect(validatePostgresSourceIntentAnalysisHandoff(
      source.project,
      result.snapshot as Parameters<
        typeof validatePostgresSourceIntentAnalysisHandoff
      >[1],
      result.catalog as Parameters<
        typeof validatePostgresSourceIntentAnalysisHandoff
      >[2]
    )).toBe(true);
  });

  it("reduces supported facts without config in deterministic partial mode", () => {
    const root = createCanonicalTemporaryRoot(
      "atlas-postgres-partial-source-intent-"
    );
    temporaryDirectories.push(root);
    const migration = workspaceInput(
      root,
      "supabase/migrations/001_legacy.sql",
      "\ufeffCREATE TABLE public.legacy_table(id bigint);"
    );
    const discovery = discoverSupabaseProjects([migration], {
      root,
      revision: REVISION,
      profile: PROFILE,
      validFrom: GENERATED_AT,
      allowDeterministicPartial: true
    });
    const project = discovery.projects[0];
    if (project === undefined) throw new Error("Expected partial project.");
    const result = reduceSupabaseSourceIntent({
      project,
      workspaceInputs: [migration],
      root,
      context: {
        kind: "workspace",
        projectId: "impact-atlas-partial-test",
        revision: REVISION,
        worktreeId: "worktree-main",
        overlayId: "overlay-clean",
        profiles: [PROFILE]
      },
      generatedAt: GENERATED_AT
    });

    expect(result.catalog?.objects.some((entry) =>
      entry.kind === "table" && entry.identity.name === "legacy_table"
    )).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.catalog?.diagnostics).toContainEqual(
      expect.objectContaining({ code: "SUPABASE_CONFIG_MISSING" })
    );
    expect(result.catalog?.coverage).toContainEqual(
      expect.objectContaining({
        subject: "source_intent.configuration",
        status: "partial"
      })
    );
    expect(result.catalog?.objects.flatMap((entry) => [
      ...entry.evidence,
      ...entry.references.flatMap((reference) => reference.evidence)
    ]).every((evidence) =>
      evidence.location === undefined ||
      evidence.location.path === migration.path
    )).toBe(true);
  });
  it("reduces ordered migrations deterministically and incrementally", () => {
    const baseMigration: Migration = {
      version: "20260729090000",
      name: "create_accounts",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.accounts (",
        "  id bigint PRIMARY KEY,",
        "  email text NOT NULL UNIQUE",
        ");",
        "CREATE UNIQUE INDEX accounts_email_idx",
        "  ON app.accounts (email);"
      ].join("\n")
    };
    const changeMigration: Migration = {
      version: "20260729091000",
      name: "alter_accounts",
      sql: [
        "ALTER TABLE app.accounts ADD COLUMN display_name text;",
        "ALTER TABLE app.accounts",
        "  RENAME COLUMN display_name TO handle;",
        "ALTER TABLE app.accounts",
        "  ALTER COLUMN handle SET NOT NULL;"
      ].join("\n")
    };
    const base = fixture([baseMigration]);
    const complete = fixture([baseMigration, changeMigration]);
    const full = reduce(complete);
    const reversedInputs = reduce(
      complete,
      undefined,
      [...complete.inputs].reverse()
    );
    const initial = reduce(base);
    const incremental = reduce(
      complete,
      initial.snapshot ?? initial.catalog
    );

    expect(full.complete).toBe(false);
    expect(full.catalog.contentId).toBe(reversedInputs.catalog.contentId);
    expect(names(full)).toEqual(names(reversedInputs));
    expect(incremental.catalog).toEqual(full.catalog);
    expect(incremental.snapshot).toEqual(full.snapshot);
    expect(incremental.snapshot?.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
    expect(incremental.snapshot?.operationCount).toBe(
      full.snapshot?.operationCount
    );
    expect(full.snapshot?.formatVersion).toBe(2);
    expect(full.snapshot?.sourceCatalogTransitions).toContainEqual(
      expect.objectContaining({
        identity: "postgresql://app/table/accounts/column/display_name",
        action: "drop",
        eventCount: 2,
        ambiguous: false
      })
    );
    expect(full.snapshot?.sourceCatalogTransitions).toContainEqual(
      expect.objectContaining({
        identity: "postgresql://app/table/accounts/column/handle",
        action: "create",
        eventCount: 1,
        ambiguous: false,
        evidence: expect.arrayContaining([
          expect.objectContaining({
            location: expect.objectContaining({
              path: expect.stringContaining("alter_accounts.sql")
            })
          })
        ])
      })
    );
    expect(object(full, "table", "app", "accounts")).toBeDefined();
    expect(object(full, "column", "app", "handle")).toBeDefined();
    expect(coverage(full).find((item) =>
      item.subject.includes("ownership")
    )?.status).toBe("partial");
    expectSanitized(full);
  });

  it("retains terminal transition evidence when history evidence is bounded", () => {
    const source = fixture([{
      version: "20260729091500",
      name: "bounded_transition_evidence",
      sql: [
        "CREATE TABLE public.assets(id bigint);",
        "ALTER TABLE public.assets ADD COLUMN legacy_id text;",
        "ALTER TABLE public.assets DROP COLUMN legacy_id;",
        "ALTER TABLE public.assets ADD COLUMN legacy_id uuid;"
      ].join("\n")
    }]);
    const result = reduceSupabaseSourceIntent({
      ...reducerInput(source),
      limits: { maxEvidencePerObject: 2 }
    });
    const transition = result.snapshot?.sourceCatalogTransitions.find((item) =>
      item.identity ===
        "postgresql://public/table/assets/column/legacy_id"
    );

    expect(transition).toMatchObject({
      action: "create",
      eventCount: 3,
      ambiguous: false
    });
    expect(transition?.evidence).toHaveLength(2);
    expect(transition?.evidence).toContainEqual(expect.objectContaining({
      location: expect.objectContaining({ startLine: 4 })
    }));
  });

  it("keeps rollback artifacts outside the canonical transition ledger", () => {
    const source = fixture([{
      version: "20260729091600",
      name: "create_items_lookup",
      sql: [
        "CREATE TABLE public.items(id bigint);",
        "CREATE INDEX items_lookup ON public.items(id);"
      ].join("\n")
    }, {
      version: "20260729091700",
      name: "create_items_lookup_rollback",
      sql: "DROP INDEX public.items_lookup;"
    }]);
    const result = reduce(source);

    expect(object(result, "index", "public", "items_lookup")).toBeDefined();
    expect(result.snapshot?.sourceCatalogTransitions).toContainEqual(
      expect.objectContaining({
        identity: "postgresql://public/index/items_lookup",
        action: "create",
        eventCount: 1,
        ambiguous: false
      })
    );
    expect(result.catalog.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_NON_FORWARD_MIGRATION_ARTIFACT_EXCLUDED",
      location: expect.objectContaining({
        path: expect.stringContaining("_rollback.sql")
      })
    }));
  });

  it("applies create, alter, rename, replace and drop transitions", () => {
    const source = fixture([
      {
        version: "20260729092000",
        name: "create_objects",
        sql: [
          "CREATE SCHEMA app;",
          "CREATE SCHEMA scratch;",
          "CREATE TABLE app.widgets (id bigint, label text);",
          "CREATE TABLE scratch.gone (id bigint);",
          "CREATE INDEX widgets_label_idx ON app.widgets (label);",
          "CREATE VIEW app.item_titles AS",
          "  SELECT id, label FROM app.widgets;",
          "CREATE FUNCTION app.item_label(bigint) RETURNS text",
          "LANGUAGE sql AS $$ SELECT 'ATLAS_SECRET_CANARY'::text $$;"
        ].join("\n")
      },
      {
        version: "20260729093000",
        name: "transition_objects",
        sql: [
          "ALTER TABLE app.widgets RENAME TO items;",
          "ALTER TABLE app.items RENAME COLUMN label TO title;",
          "ALTER INDEX app.widgets_label_idx RENAME TO items_title_idx;",
          "CREATE OR REPLACE VIEW app.item_titles AS",
          "  SELECT id, title FROM app.items;",
          "CREATE OR REPLACE FUNCTION app.item_label(bigint) RETURNS text",
          "LANGUAGE sql AS $$ SELECT 'redacted'::text $$;",
          "DROP TABLE scratch.gone;",
          "DROP SCHEMA scratch;"
        ].join("\n")
      }
    ]);
    const result = reduce(source);

    expect(result.complete).toBe(false);
    expect(object(result, "table", "app", "widgets")).toBeUndefined();
    expect(object(result, "table", "app", "items")).toBeDefined();
    expect(object(result, "column", "app", "title")).toBeDefined();
    expect(names(result).some((name) => name.includes("scratch"))).toBe(false);
    expect(object(result, "view", "app", "item_titles")).toBeDefined();
    expect(result.snapshot?.sourceCatalogTransitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ identity: "postgresql://app/index/widgets_label_idx", action: "drop", eventCount: 2 }),
      expect.objectContaining({ identity: "postgresql://app/index/items_title_idx", action: "create" })
    ]));
    expect(result.snapshot?.sourceCatalogTransitions).not.toContainEqual(expect.objectContaining({
      identity: "postgresql://public/index/widgets_label_idx"
    }));
    expect(
      result.catalog.objects.some((candidate) =>
        candidate.kind === "function" &&
        candidate.identity.name === "item_label"
      )
    ).toBe(true);
    expectSanitized(result);
  });

  it("tracks table constraint and index final identities", () => {
    const source = fixture([
      {
        version: "20260729094000",
        name: "create_relations",
        sql: [
          "CREATE SCHEMA app;",
          "CREATE TABLE app.owners (id bigint PRIMARY KEY);",
          "CREATE TABLE app.documents (",
          "  id bigint,",
          "  owner_id bigint,",
          "  slug text,",
          "  CONSTRAINT documents_pk PRIMARY KEY (id),",
          "  CONSTRAINT documents_owner_fk",
          "    FOREIGN KEY (owner_id) REFERENCES app.owners(id),",
          "  CONSTRAINT documents_slug_key UNIQUE (slug),",
          "  CONSTRAINT documents_slug_check CHECK (length(slug) > 0)",
          ");",
          "CREATE INDEX documents_owner_idx",
          "  ON app.documents (owner_id);"
        ].join("\n")
      },
      {
        version: "20260729095000",
        name: "alter_relations",
        sql: [
          "ALTER TABLE app.documents",
          "  ADD CONSTRAINT documents_owner_positive",
          "  CHECK (owner_id > 0) NOT VALID;",
          "ALTER TABLE app.documents",
          "  VALIDATE CONSTRAINT documents_owner_positive;",
          "ALTER TABLE app.documents",
          "  RENAME CONSTRAINT documents_owner_positive",
          "  TO documents_owner_check;",
          "ALTER TABLE app.documents",
          "  DROP CONSTRAINT documents_slug_check;",
          "ALTER INDEX app.documents_owner_idx",
          "  RENAME TO documents_owner_id_idx;"
        ].join("\n")
      }
    ]);
    const result = reduce(source);
    const serializedNames = names(result);

    expect(result.complete).toBe(false);
    expect(serializedNames).toContain(
      "constraint:app:documents_owner_check:"
    );
    expect(
      serializedNames.some((name) => name.includes("documents_slug_check"))
    ).toBe(false);
    expect(
      serializedNames.some((name) => name.includes("documents_owner_id_idx"))
    ).toBe(true);
    expect(
      serializedNames.some((name) => name.includes("documents_owner_idx"))
    ).toBe(false);
    expectSanitized(result);
  });

  it("keeps roles, memberships, ownership and grants separate", () => {
    const source = fixture([
      {
        version: "20260729100000",
        name: "roles_and_grants",
        sql: [
          "CREATE SCHEMA app;",
          "CREATE TABLE app.accounts (id bigint PRIMARY KEY);",
          "CREATE ROLE atlas_reader NOLOGIN;",
          "CREATE ROLE atlas_owner NOLOGIN;",
          "CREATE ROLE atlas_temporary NOLOGIN;",
          "DROP ROLE atlas_temporary;",
          "ALTER ROLE atlas_reader RENAME TO atlas_analyst;",
          "GRANT atlas_analyst TO authenticated;",
          "REVOKE atlas_analyst FROM authenticated;",
          "GRANT atlas_analyst TO authenticated;",
          "GRANT SELECT, UPDATE ON TABLE app.accounts",
          "  TO atlas_analyst;",
          "REVOKE UPDATE ON TABLE app.accounts",
          "  FROM atlas_analyst;",
          "ALTER TABLE app.accounts OWNER TO atlas_owner;"
        ].join("\n")
      }
    ]);
    const result = reduce(source);
    const serialized = JSON.stringify(result.catalog.objects);

    expect(result.complete).toBe(false);
    expect(serialized).toContain("atlas_analyst");
    expect(serialized).not.toContain("atlas_reader");
    expect(serialized).toContain("atlas_owner");
    expect(serialized).toContain("authenticated");
    expect(serialized).toContain("SELECT");
    expect(result.catalog.objects).toContainEqual(expect.objectContaining({
      kind: "grant",
      attributes: expect.objectContaining({
        privileges: ["SELECT"],
        revokedPrivileges: ["UPDATE"]
      })
    }));
    expect(
      result.catalog.objects.some((candidate) => candidate.kind === "role")
    ).toBe(true);
    expect(
      result.catalog.objects.some((candidate) =>
        candidate.kind.includes("grant") ||
        candidate.kind.includes("membership")
      )
    ).toBe(true);
    expectSanitized(result);
  });

  it("retains explicit grant and revoke state for a referenced target frontier", () => {
    const source = fixture([{
      version: "20260729100500",
      name: "frontier_privileges",
      sql: [
        "REVOKE ALL PRIVILEGES ON TABLE public.sessions FROM anon;",
        "REVOKE ALL PRIVILEGES ON TABLE public.sessions FROM authenticated;",
        "GRANT SELECT ON TABLE public.sessions TO authenticated;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const grants = result.catalog.objects.filter((candidate) =>
      candidate.kind === "grant"
    );

    expect(result.catalog.objects).toContainEqual(expect.objectContaining({
      kind: "relation_frontier",
      identity: expect.objectContaining({
        namespace: ["public"],
        name: "sessions"
      })
    }));
    expect(grants).toContainEqual(expect.objectContaining({
      attributes: expect.objectContaining({
        grantee: "anon",
        privileges: [],
        revokedPrivileges: [
          "DELETE", "INSERT", "REFERENCES", "SELECT", "TRIGGER",
          "TRUNCATE", "UPDATE"
        ]
      })
    }));
    expect(grants).toContainEqual(expect.objectContaining({
      attributes: expect.objectContaining({
        grantee: "authenticated",
        privileges: ["SELECT"],
        revokedPrivileges: [
          "DELETE", "INSERT", "REFERENCES", "TRIGGER", "TRUNCATE", "UPDATE"
        ]
      })
    }));
  });

  it("reduces RLS, policies and prospective default privileges separately", () => {
    const source = fixture([
      {
        version: "20260729101000",
        name: "database_security",
        sql: [
          "CREATE SCHEMA app;",
          "CREATE TABLE app.documents (",
          "  id bigint PRIMARY KEY,",
          "  owner_id uuid NOT NULL",
          ");",
          "ALTER TABLE app.documents ENABLE ROW LEVEL SECURITY;",
          "ALTER TABLE app.documents FORCE ROW LEVEL SECURITY;",
          "ALTER TABLE app.documents NO FORCE ROW LEVEL SECURITY;",
          "ALTER TABLE app.documents FORCE ROW LEVEL SECURITY;",
          "ALTER TABLE app.documents DISABLE ROW LEVEL SECURITY;",
          "ALTER TABLE app.documents ENABLE ROW LEVEL SECURITY;",
          "CREATE POLICY documents_owner_select ON app.documents",
          "  FOR SELECT TO authenticated",
          "  USING ((select auth.uid()) = owner_id);",
          "ALTER POLICY documents_owner_select ON app.documents",
          "  RENAME TO documents_read_own;",
          "CREATE POLICY documents_temporary ON app.documents",
          "  FOR SELECT TO authenticated USING (true);",
          "DROP POLICY documents_temporary ON app.documents;",
          "ALTER DEFAULT PRIVILEGES IN SCHEMA app",
          "  GRANT SELECT ON TABLES TO authenticated;",
          "ALTER DEFAULT PRIVILEGES IN SCHEMA app",
          "  REVOKE SELECT ON TABLES FROM authenticated;"
        ].join("\n")
      }
    ]);
    const result = reduce(source);
    const table = object(result, "table", "app", "documents");

    expect(result.complete).toBe(false);
    expect(table).toBeDefined();
    expect(JSON.stringify(table)).toMatch(
      /rowLevelSecurity[^]*true|row_level_security[^]*true/iu
    );
    expect(JSON.stringify(table)).toMatch(
      /forceRowLevelSecurity[^]*true|force_row_level_security[^]*true/iu
    );
    expect(names(result).some((name) =>
      name.includes("documents_read_own")
    )).toBe(true);
    expect(names(result).some((name) =>
      name.includes("documents_owner_select")
    )).toBe(false);
    expect(
      result.catalog.objects.some((candidate) =>
        candidate.kind.includes("default_privilege") &&
        JSON.stringify(candidate.attributes).includes("revokedPrivileges")
      )
    ).toBe(true);
    expect(
      coverage(result).some((item) =>
        item.subject.includes("default") &&
        item.status === "partial"
      )
    ).toBe(true);
    expectSanitized(result);
  });

  it("captures view, privileged routine, trigger and extension controls", () => {
    const source = fixture([
      {
        version: "20260729102000",
        name: "privileged_objects",
        sql: [
          "CREATE SCHEMA app;",
          "CREATE SCHEMA extensions;",
          "CREATE TABLE app.audit_log (id bigint PRIMARY KEY);",
          "CREATE EXTENSION IF NOT EXISTS pgcrypto",
          "  WITH SCHEMA extensions;",
          "ALTER EXTENSION pgcrypto SET SCHEMA app;",
          "CREATE EXTENSION hstore;",
          "DROP EXTENSION hstore;",
          "CREATE VIEW app.audit_ids",
          "  WITH (security_invoker = true, security_barrier = true)",
          "  AS SELECT id FROM app.audit_log;",
          "CREATE FUNCTION app.audit_row() RETURNS trigger",
          "LANGUAGE plpgsql SECURITY DEFINER",
          "SET search_path = pg_catalog, app",
          "AS $$ BEGIN",
          "  PERFORM 'ATLAS_SECRET_CANARY';",
          "  RETURN NEW;",
          "END $$;",
          "CREATE TRIGGER audit_insert",
          "AFTER INSERT ON app.audit_log",
          "FOR EACH ROW EXECUTE FUNCTION app.audit_row();",
          "ALTER TRIGGER audit_insert ON app.audit_log",
          "  RENAME TO audit_after_insert;",
          "ALTER TABLE app.audit_log DISABLE TRIGGER audit_after_insert;",
          "ALTER TABLE app.audit_log ENABLE TRIGGER audit_after_insert;",
          "CREATE TRIGGER audit_temporary",
          "AFTER INSERT ON app.audit_log",
          "FOR EACH ROW EXECUTE FUNCTION app.audit_row();",
          "DROP TRIGGER audit_temporary ON app.audit_log;"
        ].join("\n")
      }
    ]);
    const result = reduce(source);
    const view = object(result, "view", "app", "audit_ids");
    const routine = result.catalog.objects.find((candidate) =>
      candidate.kind === "function" &&
      candidate.identity.name === "audit_row"
    );

    expect(result.complete).toBe(false);
    expect(view).toBeDefined();
    expect(JSON.stringify(view)).toMatch(/securityInvoker[^]*true/iu);
    expect(JSON.stringify(view)).toMatch(/securityBarrier[^]*true/iu);
    expect(routine).toBeDefined();
    expect(JSON.stringify(routine)).toMatch(/securityDefiner[^]*true/iu);
    expect(JSON.stringify(routine)).toContain("pg_catalog");
    expect(object(result, "extension", "app", "pgcrypto"))
      .toBeDefined();
    expect(
      result.catalog.objects.some((candidate) =>
        candidate.kind === "extension" &&
        candidate.identity.name === "hstore"
      )
    ).toBe(false);
    expect(
      result.catalog.objects.some((candidate) =>
        candidate.kind === "trigger" &&
        candidate.identity.name === "audit_after_insert"
      )
    ).toBe(true);
    expect(names(result).some((name) => name.includes("audit_temporary")))
      .toBe(false);
    expectSanitized(result);
  });

  it("handles IF EXISTS against known and unknown prior state", () => {
    const known = fixture([{
      version: "20260729103000",
      name: "known_if_exists",
      sql: "DROP TABLE IF EXISTS public.missing;"
    }]);
    const unknown = fixture([{
      version: "20260729103100",
      name: "unknown_if_exists",
      sql: [
        "DO $$ BEGIN EXECUTE 'CREATE TABLE public.missing(id int)'; END $$;",
        "DROP TABLE IF EXISTS public.missing;"
      ].join("\n")
    }]);

    expect(names(reduce(known), "table")).toEqual([]);
    expect(coverage(reduce(known)).find((item) =>
      item.subject.endsWith("tables")
    )?.status).toBe("supported");
    expect(coverage(reduce(unknown)).find((item) =>
      item.subject.endsWith("tables")
    )?.status).toBe("partial");
  });

  it("handles IF NOT EXISTS against known and unknown prior state", () => {
    const known = fixture([{
      version: "20260729103200",
      name: "known_if_not_exists",
      sql: [
        "CREATE TABLE public.items(id bigint);",
        "CREATE TABLE IF NOT EXISTS public.items(id bigint, ignored text UNIQUE);"
      ].join("\n")
    }]);
    const unknown = fixture([{
      version: "20260729103300",
      name: "unknown_if_not_exists",
      sql: [
        "DO $$ BEGIN EXECUTE 'CREATE TABLE public.items(id int)'; END $$;",
        "CREATE TABLE IF NOT EXISTS public.items(id bigint);"
      ].join("\n")
    }]);

    const knownResult = reduce(known);
    expect(names(knownResult, "table")).toHaveLength(1);
    expect(names(knownResult, "column")).toEqual([
      "column:public:id:"
    ]);
    expect(names(knownResult, "constraint")).toEqual([]);
    const unknownResult = reduce(unknown);
    expect(names(unknownResult, "table")).toEqual([
      "table:public:items:"
    ]);
    expect(names(unknownResult, "column")).toEqual([
      "column:public:id:"
    ]);
    expect(object(
      unknownResult,
      "table",
      "public",
      "items"
    )?.attributes.existenceConfidence).toBe("may");
    expect(coverage(unknownResult).find((item) =>
      item.subject.endsWith("tables")
    )?.status).toBe("partial");
  });

  it("drops modeled dependents but marks unknown CASCADE blast radius incomplete", () => {
    const source = fixture([{
      version: "20260729103400",
      name: "drop_cascade",
      sql: [
        "CREATE TABLE public.items(id bigint PRIMARY KEY);",
        "CREATE INDEX items_id_idx ON public.items(id);",
        "DROP TABLE public.items CASCADE;"
      ].join("\n")
    }]);
    const result = reduce(source);

    expect(names(result, "table")).toEqual([]);
    expect(names(result, "column")).toEqual([]);
    expect(coverage(result).find((item) =>
      item.subject.endsWith("indexes")
    )?.status).toBe("partial");
  });

  it("never fabricates creator, current role, owner, or grantor", () => {
    const source = fixture([{
      version: "20260729103500",
      name: "unknown_actor",
      sql: "CREATE TABLE public.items(id bigint);"
    }]);
    const result = reduce(source);
    const table = object(result, "table", "public", "items");

    expect(table?.attributes.ownerKnown).toBe(false);
    expect(table?.attributes).not.toHaveProperty("owner");
    expect(coverage(result).find((item) =>
      item.subject.endsWith("ownership")
    )?.status).toBe("partial");
    expect(JSON.stringify(result)).not.toContain('"owner":"postgres"');
    expect(JSON.stringify(result)).not.toContain('"grantor"');
  });

  it("retains unsupported procedural or dynamic SQL as incomplete diagnostics", () => {
    const source = fixture([{
      version: "20260729103600",
      name: "dynamic_sql",
      sql: "DO $$ BEGIN EXECUTE 'DROP TABLE public.items'; END $$;"
    }]);
    const result = reduce(source);

    expect(result.complete).toBe(false);
    expect(result.catalog.diagnostics.some((item) =>
      item.code.includes("UNSUPPORTED_DYNAMIC_SQL")
    )).toBe(true);
    expect(names(result, "table")).toEqual([]);
  });

  it("does not erase unsupported security-affecting statements", () => {
    const source = fixture([{
      version: "20260729103700",
      name: "unsupported_security",
      sql: "REASSIGN OWNED BY old_owner TO new_owner;"
    }]);
    const result = reduce(source);

    expect(result.catalog.diagnostics.some((item) =>
      item.code.includes("UNSUPPORTED_TRANSITION")
    )).toBe(true);
    expect(coverage(result).some((item) => item.status === "partial"))
      .toBe(true);
  });

  it("withholds publication when a resource limit is exhausted", () => {
    const source = fixture([{
      version: "20260729103800",
      name: "operation_limit",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TABLE app.items(id bigint);"
      ].join("\n")
    }]);
    const result = reduceSupabaseSourceIntent({
      ...reducerInput(source),
      limits: { maxOperations: 1 }
    });

    expect(result.truncated).toBe(true);
    expect(result.catalog).toBeUndefined();
    expect(result.snapshot).toBeUndefined();
    expect(result.coverage.every((item) => item.status === "failed"))
      .toBe(true);
  });

  it("charges independent additive statements only for their changed facts", () => {
    const source = fixture([{ version: "20260729103530", name: "many_tables", sql:
      Array.from({ length: 100 }, (_, i) => `CREATE TABLE public.t_${i}(id bigint, label text);`).join("\n") }]);
    const result = reduceSupabaseSourceIntent({ ...reducerInput(source), limits: { maxCheckpointCopyUnits: 305 } });
    expect(result.truncated).toBe(false);
    expect(result.snapshot?.facts.filter((entry) => entry.kind === "table")).toHaveLength(100);
  });

  it("elides copies for known commits and restores changes when a rollback is possible", () => {
    const setup = "CREATE TABLE public.existing(id bigint);";
    const committed = fixture([{ version: "20260729103530", name: "committed", sql:
      [setup, "BEGIN;", "CREATE SCHEMA keep;", "COMMIT;"].join("\n") }]);
    const saved = reduceSupabaseSourceIntent({ ...reducerInput(committed), limits: { maxCheckpointCopyUnits: 2 } });
    expect(saved.snapshot?.facts.some((f) => f.identity.name === "keep")).toBe(true);
    const rolledBack = fixture([{ version: "20260729103531", name: "rolled_back", sql:
      [setup, "BEGIN;", "CREATE SCHEMA discard;", "ROLLBACK;", "BEGIN;", "CREATE SCHEMA keep;", "COMMIT;"].join("\n") }]);
    const restored = reduceSupabaseSourceIntent(reducerInput(rolledBack));
    expect(restored.snapshot?.facts.some((f) => f.identity.name === "keep")).toBe(true);
    expect(restored.snapshot?.facts.some((f) => f.identity.name === "discard")).toBe(false);
  });

  it("bounds atomic checkpoint copying independently from type semantics", () => {
    const source = fixture([{
      version: "20260729103530",
      name: "checkpoint_bound",
      sql: "CREATE TABLE public.items(id bigint, label text);"
    }]);
    const result = reduceSupabaseSourceIntent({
      ...reducerInput(source),
      limits: { maxCheckpointCopyUnits: 1 }
    });

    expect(result.truncated).toBe(true);
    expect(result.catalog).toBeUndefined();
    expect(result.diagnostics).toContainEqual(expect.objectContaining({
      code: "POSTGRES_SOURCE_CHECKPOINT_WORK_BUDGET_EXCEEDED"
    }));
    expect(result.diagnostics.some((entry) =>
      entry.code === "POSTGRES_SOURCE_TYPE_CASCADE_BUDGET_EXCEEDED"
    )).toBe(false);
  });

  it("counts attempted operations monotonically across rollback", () => {
    const source = fixture([{
      version: "20260729103805",
      name: "rollback_operation_limit",
      sql: [
        "BEGIN;",
        "CREATE TABLE public.first_attempt(id bigint);",
        "ROLLBACK;",
        "BEGIN;",
        "CREATE TABLE public.second_attempt(id bigint);",
        "ROLLBACK;"
      ].join("\n")
    }]);
    const result = reduceSupabaseSourceIntent({
      ...reducerInput(source),
      limits: { maxOperations: 4 }
    });

    expect(result.truncated).toBe(true);
    expect(result.catalog).toBeUndefined();
    expect(result.snapshot).toBeUndefined();
  });

  it("withholds publication on object, evidence, diagnostic, and byte bounds", () => {
    const objects = fixture([{
      version: "20260729103810",
      name: "object_limit",
      sql: "CREATE TABLE public.items(id bigint);"
    }]);
    const evidence = fixture([{
      version: "20260729103820",
      name: "evidence_limit",
      sql: [
        "CREATE TABLE public.items(id bigint);",
        "ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;"
      ].join("\n")
    }]);
    const diagnostics = fixture([{
      version: "20260729103830",
      name: "diagnostic_limit",
      sql: [
        "VACUUM public.items;",
        "ANALYZE public.items;"
      ].join("\n")
    }]);

    const results = [
      reduceSupabaseSourceIntent({
        ...reducerInput(objects),
        limits: { maxObjects: 1 }
      }),
      reduceSupabaseSourceIntent({
        ...reducerInput(evidence),
        limits: { maxEvidencePerObject: 1 }
      }),
      reduceSupabaseSourceIntent({
        ...reducerInput(diagnostics),
        limits: { maxDiagnostics: 1 }
      }),
      reduceSupabaseSourceIntent({
        ...reducerInput(objects),
        limits: { maxSerializedBytes: 1 }
      })
    ];

    expect(results.every((result) =>
      result.truncated &&
      result.catalog === undefined &&
      result.snapshot === undefined
    )).toBe(true);
  });

  it("rejects stale workspace and migration identity", () => {
    const source = fixture([{
      version: "20260729103900",
      name: "stale_identity",
      sql: "CREATE TABLE public.items(id bigint);"
    }]);
    const stale = source.inputs.map((input) =>
      input.path.includes("/migrations/")
        ? { ...input, contentHash: hash("different") }
        : input
    );
    const result = reduceSupabaseSourceIntent(
      reducerInput(source, undefined, stale)
    );

    expect(result.catalog).toBeUndefined();
    expect(result.diagnostics[0]?.code).toBe(
      "POSTGRES_SOURCE_INPUT_STALE"
    );
  });

  it("never persists raw SQL in reducer, catalog, or snapshot results", () => {
    const raw = "SELECT top_secret FROM private_table";
    const source = fixture([{
      version: "20260729104000",
      name: "raw_sql",
      sql: raw
    }]);
    const serialized = JSON.stringify(reduce(source));

    expect(serialized).not.toContain(raw);
    expect(serialized).not.toContain("top_secret");
    expect(serialized).not.toContain("private_table");
  });

  it("persists only hashes for policy expressions", () => {
    const source = fixture([{
      version: "20260729104100",
      name: "policy_hash",
      sql: [
        "CREATE TABLE public.items(owner_id text);",
        "ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY item_policy ON public.items",
        "USING (owner_id = 'ATLAS_SECRET_CANARY_POLICY');"
      ].join("\n")
    }]);
    const result = reduce(source);
    const policy = object(result, "policy", "public", "item_policy");

    expect(policy?.attributes.usingExpressionHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(result)).not.toContain(
      "ATLAS_SECRET_CANARY_POLICY"
    );
  });

  it("persists only hashes for function bodies", () => {
    const source = fixture([{
      version: "20260729104200",
      name: "function_hash",
      sql: [
        "CREATE FUNCTION public.secret_value() RETURNS text",
        "LANGUAGE sql AS $$ SELECT 'ATLAS_SECRET_CANARY_BODY' $$;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const routine = object(result, "function", "public", "secret_value");

    expect(routine?.attributes.bodyHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(result)).not.toContain(
      "ATLAS_SECRET_CANARY_BODY"
    );
  });

  it("quarantines secret canaries from diagnostics and evidence", () => {
    const canary = "ATLAS_SECRET_CANARY_DIAGNOSTIC";
    const source = fixture([{
      version: "20260729104300",
      name: "secret_canary",
      sql: `UNKNOWN_${canary} '${canary}';`
    }]);
    const result = reduce(source);

    expect(JSON.stringify(result)).not.toContain(canary);
    expect(result.catalog.diagnostics.every((item) =>
      item.message.length < 512
    )).toBe(true);
  });

  it("projects only stable bounded database facts into the generic graph", () => {
    const source = fixture([{
      version: "20260729104400",
      name: "graph_projection",
      sql: "CREATE TABLE public.items(id bigint);"
    }]);
    const result = reduce(source);
    const builder = new InMemoryGraphBuilder("source-intent-reducer-test");
    contributeDatabaseCatalogs(
      builder,
      [result.catalog as unknown as import(
        "../../src/core/database/database-ir.js"
      ).DatabaseCatalog]
    );
    const graph = builder.build();
    const databaseEntities = graph.entities.filter((entity) =>
      entity.kind === "database_object"
    );

    expect(databaseEntities.length).toBeGreaterThan(0);
    expect(databaseEntities.every((entity) =>
      entity.attributes.sourceTruthClass === "SOURCE_MIGRATION" &&
      entity.attributes.sourceConfigState === "present" &&
      typeof entity.attributes.databaseAttributes === "string"
    )).toBe(true);
    expect(databaseEntities.every((entity) =>
      Buffer.byteLength(
        String(entity.attributes.databaseAttributes),
        "utf8"
      ) <= 64 * 1024
    )).toBe(true);
    expect(JSON.stringify(graph)).not.toContain("definitionHash");
  });

  it("projects bounded source-derived database and security facts without conflation", () => {
    const source = fixture([{
      version: "20260729104410",
      name: "graph_security_projection",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TYPE app.record_state AS ENUM ('new', 'ready');",
        "CREATE TABLE app.owners(id bigint PRIMARY KEY);",
        "CREATE TABLE app.records(",
        "  id bigint PRIMARY KEY,",
        "  owner_id bigint REFERENCES app.owners(id),",
        "  state app.record_state NOT NULL",
        ");",
        "CREATE INDEX records_owner_idx ON app.records(owner_id);",
        "ALTER TABLE app.records ENABLE ROW LEVEL SECURITY;",
        "ALTER TABLE app.records FORCE ROW LEVEL SECURITY;",
        "CREATE POLICY records_read ON app.records AS RESTRICTIVE",
        "  FOR SELECT TO authenticated USING (owner_id > 0);",
        "GRANT SELECT ON TABLE app.records TO authenticated WITH GRANT OPTION;",
        "CREATE FUNCTION app.touch_record() RETURNS trigger",
        "LANGUAGE plpgsql SECURITY DEFINER",
        "SET search_path = pg_catalog, app",
        "AS $$ BEGIN RETURN NEW; END $$;",
        "CREATE TRIGGER records_touch BEFORE UPDATE ON app.records",
        "FOR EACH ROW EXECUTE FUNCTION app.touch_record();"
      ].join("\n")
    }]);
    const result = reduce(source);
    const builder = new InMemoryGraphBuilder("source-security-graph-test");
    contributeDatabaseCatalogs(
      builder,
      [result.catalog as unknown as import(
        "../../src/core/database/database-ir.js"
      ).DatabaseCatalog]
    );
    const graph = builder.build();
    const byName = (name: string, kind: string) => graph.entities.find((entity) =>
      entity.kind === "database_object" &&
      entity.name === name &&
      entity.attributes.objectKind === kind
    );
    const attributes = (name: string, kind: string) => JSON.parse(String(
      byName(name, kind)?.attributes.databaseAttributes
    )) as Record<string, unknown>;

    expect(attributes("app.records", "table")).toMatchObject({
      rowLevelSecurity: true,
      forceRowLevelSecurity: true
    });
    expect(attributes("app.records.records_read", "policy")).toMatchObject({
      command: "select",
      permissive: false,
      roles: ["authenticated"]
    });
    expect(attributes("app.touch_record()", "function")).toMatchObject({
      securityDefiner: true,
      searchPath: ["pg_catalog", "app"]
    });
    expect(attributes("app.records", "table")).not.toHaveProperty("policy");
    expect(byName("app.record_state", "type")).toBeDefined();
    expect(byName("app.records_owner_idx", "index")).toBeDefined();
    expect(byName("app.records.records_touch", "trigger")).toBeDefined();
    const grant = graph.entities.find((entity) =>
      entity.kind === "database_object" &&
      entity.attributes.objectKind === "grant" &&
      String(entity.attributes.databaseAttributes).includes("authenticated") &&
      String(entity.attributes.databaseAttributes).includes("SELECT")
    );
    expect(grant).toBeDefined();
    expect(JSON.parse(String(grant?.attributes.databaseAttributes))).toMatchObject({
      grantee: "authenticated",
      grantOption: true,
      privileges: ["SELECT"]
    });
    expect(graph.edges.some((edge) => edge.relation === "references")).toBe(true);
    expect(graph.edges.some((edge) => edge.relation === "applies_to")).toBe(true);
    expect(graph.edges.some((edge) => edge.relation === "executes")).toBe(true);
    expect(graph.edges.flatMap((edge) => edge.evidence).every((evidence) =>
      evidence.sourceTruthClass === "SOURCE_MIGRATION"
    )).toBe(true);
    expect(JSON.stringify(graph)).not.toContain("owner_id > 0");
    expect(JSON.stringify(graph)).not.toContain("BEGIN RETURN NEW");
  });

  it("scopes policy and trigger identities to their owning relations only", () => {
    const source = fixture([{
      version: "20260729104420",
      name: "relation_scoped_security_objects",
      sql: [
        "CREATE SCHEMA app;",
        "CREATE TYPE app.lifecycle AS ENUM ('active', 'archived');",
        "CREATE TABLE app.parent(id bigint PRIMARY KEY);",
        "CREATE TABLE app.alpha(id bigint PRIMARY KEY, parent_id bigint REFERENCES app.parent(id), state app.lifecycle);",
        "CREATE TABLE app.beta(id bigint PRIMARY KEY);",
        "CREATE INDEX shared_lookup ON app.alpha(parent_id);",
        "CREATE FUNCTION app.touch_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
        "CREATE POLICY shared_access ON app.alpha FOR SELECT TO authenticated USING (true);",
        "CREATE POLICY shared_access ON app.beta AS RESTRICTIVE FOR UPDATE TO service_role USING (true);",
        "CREATE TRIGGER shared_guard BEFORE UPDATE ON app.alpha FOR EACH ROW EXECUTE FUNCTION app.touch_row();",
        "CREATE TRIGGER shared_guard AFTER DELETE ON app.beta FOR EACH ROW EXECUTE FUNCTION app.touch_row();"
      ].join("\n")
    }]);
    const result = reduce(source);
    const policies = result.catalog.objects.filter((candidate) =>
      candidate.kind === "policy" && candidate.identity.name === "shared_access"
    );
    const triggers = result.catalog.objects.filter((candidate) =>
      candidate.kind === "trigger" && candidate.identity.name === "shared_guard"
    );

    expect(policies.map((candidate) => candidate.identity.namespace).sort())
      .toEqual([["app", "alpha"], ["app", "beta"]]);
    expect(new Set(policies.map((candidate) => candidate.identity.parentKey)).size)
      .toBe(2);
    expect(policies.map((candidate) => candidate.attributes.command).sort())
      .toEqual(["select", "update"]);
    expect(policies.map((candidate) => candidate.attributes.permissive).sort())
      .toEqual([false, true]);
    expect(triggers.map((candidate) => candidate.identity.namespace).sort())
      .toEqual([["app", "alpha"], ["app", "beta"]]);
    expect(new Set(triggers.map((candidate) => candidate.identity.parentKey)).size)
      .toBe(2);
    expect(triggers.map((candidate) => candidate.attributes.timing).sort())
      .toEqual(["after", "before"]);

    const tables = result.catalog.objects.filter((candidate) =>
      candidate.kind === "table" && ["alpha", "beta"].includes(
        candidate.identity.name
      )
    );
    expect(tables).toHaveLength(2);
    expect(tables.every((table) =>
      table.attributes.rowLevelSecurity === false &&
      table.attributes.forceRowLevelSecurity === false
    )).toBe(true);

    expect(object(result, "type", "app", "lifecycle")?.identity.namespace)
      .toEqual(["app"]);
    expect(object(result, "index", "app", "shared_lookup")?.identity.namespace)
      .toEqual(["app"]);
    const foreignKey = result.catalog.objects.find((candidate) =>
      candidate.kind === "constraint" &&
      candidate.attributes.constraintKind === "foreign_key"
    );
    expect(foreignKey?.identity.namespace).toEqual(["app"]);
    expect(foreignKey?.references.some((reference) =>
      reference.target.kind === "table" &&
      reference.target.identity.namespace[0] === "app" &&
      reference.target.identity.name === "parent"
    )).toBe(true);
  });

  it("keeps the catalog stable while explicitly versioning reducer handoff data", () => {
    const source = fixture([{
      version: "20260729104500",
      name: "format_compatibility",
      sql: "CREATE TABLE public.items(id bigint);"
    }]);
    const result = reduceSupabaseSourceIntent(reducerInput(source));

    expect(result.catalog?.formatVersion).toBe(1);
    expect(result.snapshot?.formatVersion).toBe(2);
    expect(result.snapshot?.sourceCatalogTransitions).toContainEqual(
      expect.objectContaining({
        identity: "postgresql://public/table/items",
        action: "create",
        eventCount: 1
      })
    );
    expect(result.catalog).not.toHaveProperty("sql");
    expect(result.catalog?.objects.some((item) =>
      item.kind === "source_snapshot"
    )).toBe(false);
    expect(result.snapshot?.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
    expect(result.coverage.find((item) =>
      item.subject === "source_intent.migration_history"
    )?.status).toBe("partial");
    expect(result.coverage.find((item) =>
      item.subject === "source_intent.ownership"
    )?.status).toBe("partial");
  });

  it("does not expose a partial generation after reduction failure", () => {
    const source = fixture([{
      version: "20260729104600",
      name: "atomic_failure",
      sql: [
        "CREATE TABLE public.stable(id bigint);",
        "CREATE TABLE public.partial(id bigint);"
      ].join("\n")
    }]);
    const accepted = reduce(source);
    const rejected = reduceSupabaseSourceIntent({
      ...reducerInput(source),
      limits: { maxOperations: 1 }
    });

    expect(rejected.catalog).toBeUndefined();
    expect(rejected.snapshot).toBeUndefined();
    expect(accepted.catalog.objects.some((item) =>
      item.identity.name === "stable"
    )).toBe(true);
  });

  it("keeps SQLite and synthetic adapter conformance vendor-neutral", () => {
    const registry = createBuiltInDatabaseAdapterRegistry();
    const identities = registry.list().map((adapter) => [
      adapter.identity.adapterId,
      adapter.identity.family,
      adapter.identity.dialect
    ]);

    expect(identities).toEqual(expect.arrayContaining([
      ["impact-atlas.database.postgresql", "postgresql", "postgresql"],
      ["impact-atlas.database.supabase", "postgresql", "postgresql"],
      ["impact-atlas.database.sqlite", "sqlite", "sqlite"]
    ]));
  });

  it("removes an object from final state after create then drop", () => {
    const source = fixture([{
      version: "20260729104700",
      name: "create_drop",
      sql: [
        "CREATE TABLE public.ephemeral(id bigint);",
        "DROP TABLE public.ephemeral;"
      ].join("\n")
    }]);

    expect(object(reduce(source), "table", "public", "ephemeral"))
      .toBeUndefined();
  });

  it("keeps incompatible routine signatures as distinct overload identities", () => {
    const source = fixture([{
      version: "20260729104800",
      name: "routine_overloads",
      sql: [
        "CREATE FUNCTION public.render_value(bigint) RETURNS text",
        "LANGUAGE sql AS $$ SELECT 'one' $$;",
        "CREATE OR REPLACE FUNCTION public.render_value(text) RETURNS text",
        "LANGUAGE sql AS $$ SELECT 'two' $$;"
      ].join("\n")
    }]);
    const routines = reduce(source).catalog.objects.filter((candidate) =>
      candidate.kind === "function" &&
      candidate.identity.name === "render_value"
    );

    expect(routines).toHaveLength(2);
    expect(new Set(routines.map((item) => item.identity.signature)).size)
      .toBe(2);
  });

  it("keeps default privileges prospective before and after creation", () => {
    const source = fixture([{
      version: "20260729104900",
      name: "default_privilege_order",
      sql: [
        "CREATE SCHEMA app;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE atlas_owner IN SCHEMA app",
        "GRANT SELECT ON TABLES TO authenticated;",
        "CREATE TABLE app.before_rule(id bigint);",
        "ALTER DEFAULT PRIVILEGES FOR ROLE atlas_owner IN SCHEMA public",
        "GRANT SELECT ON TABLES TO authenticated;",
        "CREATE TABLE public.after_rule(id bigint);"
      ].join("\n")
    }]);
    const result = reduce(source);

    expect(result.catalog.objects.filter((item) =>
      item.kind === "default_privilege"
    )).toHaveLength(2);
    expect(result.catalog.objects.filter((item) =>
      item.kind === "grant"
    )).toHaveLength(0);
  });

  it("does not let a later default revoke remove an explicit existing grant", () => {
    const source = fixture([{
      version: "20260729105000",
      name: "nonretroactive_default_revoke",
      sql: [
        "CREATE TABLE public.items(id bigint);",
        "GRANT SELECT ON TABLE public.items TO authenticated;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE atlas_owner IN SCHEMA public",
        "GRANT SELECT ON TABLES TO authenticated;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE atlas_owner IN SCHEMA public",
        "REVOKE SELECT ON TABLES FROM authenticated;"
      ].join("\n")
    }]);
    const result = reduce(source);

    expect(result.catalog.objects.some((item) =>
      item.kind === "grant" &&
      JSON.stringify(item.attributes).includes("SELECT")
    )).toBe(true);
    expect(result.catalog.objects.some((item) =>
      item.kind === "default_privilege" &&
      JSON.stringify(item.attributes).includes("revokedPrivileges")
    )).toBe(true);
  });

  it("keeps global and schema-scoped default privilege state distinct", () => {
    const source = fixture([{
      version: "20260729105100",
      name: "default_privilege_scopes",
      sql: [
        "CREATE SCHEMA app;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE atlas_owner",
        "GRANT SELECT ON TABLES TO authenticated;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE atlas_owner IN SCHEMA app",
        "GRANT SELECT ON TABLES TO authenticated;"
      ].join("\n")
    }]);
    const defaults = reduce(source).catalog.objects.filter((item) =>
      item.kind === "default_privilege"
    );

    expect(defaults).toHaveLength(2);
    expect(new Set(defaults.map((item) =>
      JSON.stringify(item.attributes.schema)
    ))).toEqual(new Set(["null", "\"app\""]));
  });

  it("removes schema-scoped default privilege catalog state on cascade", () => {
    const source = fixture([{
      version: "20260729105101",
      name: "default_privilege_schema_cascade",
      sql: [
        "CREATE SCHEMA app;",
        "ALTER DEFAULT PRIVILEGES IN SCHEMA app",
        "GRANT SELECT ON TABLES TO authenticated;",
        "DROP SCHEMA app CASCADE;"
      ].join("\n")
    }]);
    const result = reduce(source);

    expect(result.catalog.objects.some((item) =>
      item.kind === "schema" && item.identity.name === "app"
    )).toBe(false);
    expect(result.catalog.objects.some((item) =>
      item.kind === "default_privilege" && item.attributes.schema === "app"
    )).toBe(false);
    expect(result.catalog.objects.some((item) =>
      item.references.some((reference) =>
        reference.target.identity.namespace[0] === "app" ||
        (reference.target.kind === "schema" &&
          reference.target.identity.name === "app")
      )
    )).toBe(false);
    expect(JSON.stringify(result.catalog.objects))
      .not.toContain('"schema":"app"');
  });

  it("replaces a matching routine identity without creating a duplicate", () => {
    const source = fixture([{
      version: "20260729105200",
      name: "matching_replace",
      sql: [
        "CREATE FUNCTION public.render_value(bigint) RETURNS text",
        "LANGUAGE sql AS $$ SELECT 'one' $$;",
        "CREATE OR REPLACE FUNCTION public.render_value(bigint) RETURNS text",
        "LANGUAGE sql AS $$ SELECT 'two' $$;"
      ].join("\n")
    }]);
    const routines = reduce(source).catalog.objects.filter((candidate) =>
      candidate.kind === "function" &&
      candidate.identity.name === "render_value"
    );

    expect(routines).toHaveLength(1);
    expect(routines[0]?.evidence).toHaveLength(2);
  });

  it("applies supported view option transitions to final state", () => {
    const source = fixture([{
      version: "20260729105300",
      name: "view_options",
      sql: [
        "CREATE VIEW public.item_ids AS SELECT 1 AS id;",
        "ALTER VIEW public.item_ids",
        "SET (security_invoker = true, security_barrier = true);",
        "ALTER VIEW public.item_ids",
        "SET (security_barrier = false);"
      ].join("\n")
    }]);
    const view = object(reduce(source), "view", "public", "item_ids");

    expect(view?.attributes.securityInvoker).toBe(true);
    expect(view?.attributes.securityBarrier).toBe(false);
  });

  it("applies function invoker and definer security transitions", () => {
    const source = fixture([{
      version: "20260729105400",
      name: "function_security_mode",
      sql: [
        "CREATE FUNCTION public.secure_value() RETURNS text",
        "LANGUAGE sql SECURITY INVOKER AS $$ SELECT 'one' $$;",
        "ALTER FUNCTION public.secure_value() SECURITY DEFINER;",
        "ALTER FUNCTION public.secure_value() SECURITY INVOKER;"
      ].join("\n")
    }]);
    const routine = object(
      reduce(source),
      "function",
      "public",
      "secure_value"
    );

    expect(routine?.attributes.securityDefiner).toBe(false);
  });

  it("applies safe search_path metadata transitions without source text", () => {
    const source = fixture([{
      version: "20260729105500",
      name: "function_search_path",
      sql: [
        "CREATE FUNCTION public.secure_value() RETURNS text",
        "LANGUAGE sql SET search_path = public",
        "AS $$ SELECT 'ATLAS_SECRET_CANARY_SEARCH_PATH' $$;",
        "ALTER FUNCTION public.secure_value()",
        "SET search_path TO pg_catalog, public;",
        "ALTER FUNCTION public.secure_value() RESET search_path;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const routine = object(
      result,
      "function",
      "public",
      "secure_value"
    );

    expect(routine?.attributes.searchPathState).toBe("reset");
    expect(routine?.attributes.searchPath).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(
      "ATLAS_SECRET_CANARY_SEARCH_PATH"
    );
  });

  it("is sensitive to migration order while remaining deterministic per order", () => {
    const created: Migration = {
      version: "20260729105600",
      name: "create_ordered",
      sql: "CREATE TABLE public.items(id bigint);"
    };
    const enable: Migration = {
      version: "20260729105700",
      name: "enable_ordered",
      sql: "ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;"
    };
    const disable: Migration = {
      version: "20260729105800",
      name: "disable_ordered",
      sql: "ALTER TABLE public.items DISABLE ROW LEVEL SECURITY;"
    };
    const reversedEnable: Migration = {
      ...enable,
      version: disable.version
    };
    const reversedDisable: Migration = {
      ...disable,
      version: enable.version
    };
    const enabledThenDisabled = reduce(fixture([
      created,
      enable,
      disable
    ]));
    const disabledThenEnabled = reduce(fixture([
      created,
      reversedDisable,
      reversedEnable
    ]));

    expect(object(
      enabledThenDisabled,
      "table",
      "public",
      "items"
    )?.attributes.rowLevelSecurity).toBe(false);
    expect(object(
      disabledThenEnabled,
      "table",
      "public",
      "items"
    )?.attributes.rowLevelSecurity).toBe(true);
    expect(enabledThenDisabled.catalog.contentId).not.toBe(
      disabledThenEnabled.catalog.contentId
    );
  });

  it("scopes a column rename to the owning and referenced table", () => {
    const source = fixture([{
      version: "20260729105900",
      name: "scoped_column_identity",
      sql: [
        "CREATE TABLE public.first_table(",
        "  shared bigint,",
        "  CONSTRAINT first_shared_unique UNIQUE(shared)",
        ");",
        "CREATE TABLE public.second_table(",
        "  shared bigint,",
        "  CONSTRAINT second_shared_unique UNIQUE(shared)",
        ");",
        "ALTER TABLE public.first_table",
        "  RENAME COLUMN shared TO renamed;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const firstIndex = object(
      result,
      "constraint",
      "public",
      "first_shared_unique"
    );
    const secondIndex = object(
      result,
      "constraint",
      "public",
      "second_shared_unique"
    );

    expect(firstIndex?.attributes.columns).toEqual(["renamed"]);
    expect(secondIndex?.attributes.columns).toEqual(["shared"]);
    expect(object(result, "column", "public", "renamed")).toBeDefined();
  });

  it("refreshes derived schema and role identities after rename", () => {
    const source = fixture([{
      version: "20260729110000",
      name: "refresh_derived_identities",
      sql: [
        "CREATE SCHEMA prior_schema;",
        "CREATE TABLE prior_schema.items(id bigint);",
        "CREATE ROLE prior_role NOLOGIN;",
        "CREATE ROLE member_role NOLOGIN;",
        "GRANT prior_role TO member_role;",
        "GRANT SELECT ON TABLE prior_schema.items TO prior_role;",
        "ALTER TABLE prior_schema.items OWNER TO prior_role;",
        "ALTER DEFAULT PRIVILEGES FOR ROLE prior_role",
        "  IN SCHEMA prior_schema",
        "  GRANT SELECT ON TABLES TO member_role;",
        "ALTER SCHEMA prior_schema RENAME TO final_schema;",
        "ALTER ROLE prior_role RENAME TO final_role;"
      ].join("\n")
    }]);
    const result = reduce(source);
    const serialized = JSON.stringify(result.catalog.objects);

    expect(object(result, "table", "final_schema", "items")).toBeDefined();
    expect(serialized).toContain("final_schema");
    expect(serialized).toContain("final_role");
    expect(serialized).not.toContain("prior_schema");
    expect(serialized).not.toContain("prior_role");
  });

  it("retains restricted drops and removes modeled cascade dependents", () => {
    const restricted = fixture([{
      version: "20260729110100",
      name: "restricted_dependency",
      sql: [
        "CREATE TABLE public.parents(id bigint PRIMARY KEY);",
        "CREATE TABLE public.children(",
        "  id bigint,",
        "  parent_id bigint REFERENCES public.parents(id)",
        ");",
        "DROP TABLE public.parents;"
      ].join("\n")
    }]);
    const cascaded = fixture([{
      version: "20260729110200",
      name: "cascaded_dependency",
      sql: [
        "CREATE TABLE public.parents(id bigint PRIMARY KEY);",
        "CREATE TABLE public.children(",
        "  id bigint,",
        "  parent_id bigint REFERENCES public.parents(id)",
        ");",
        "DROP TABLE public.parents CASCADE;"
      ].join("\n")
    }]);
    const restrictedResult = reduce(restricted);
    const cascadeResult = reduce(cascaded);

    expect(object(
      restrictedResult,
      "table",
      "public",
      "parents"
    )).toBeDefined();
    expect(restrictedResult.catalog.diagnostics.some((item) =>
      item.code === "POSTGRES_SOURCE_TABLE_DEPENDENCY_RESTRICTED"
    )).toBe(true);
    expect(object(
      cascadeResult,
      "table",
      "public",
      "parents"
    )).toBeUndefined();
    expect(cascadeResult.catalog.objects.some((item) =>
      item.kind === "constraint" &&
      JSON.stringify(item).includes("parents")
    )).toBe(false);
  });

  it("blocks every discovery error before publication", () => {
    const source = fixture([{
      version: "20260729110300",
      name: "discovery_error",
      sql: "CREATE TABLE public.items(id bigint);"
    }]);
    const result = reduceSupabaseSourceIntent({
      ...reducerInput(source),
      project: {
        ...source.project,
        issues: [{
          code: "config_secret_literal",
          severity: "error",
          message: "quarantined",
          path: "supabase/config.toml"
        }]
      }
    });

    expect(result.catalog).toBeUndefined();
    expect(result.snapshot).toBeUndefined();
    expect(result.diagnostics[0]?.code).toBe(
      "POSTGRES_SOURCE_IDENTITY_MISMATCH"
    );
  });
});

describe("0.5.0 SQL identity regression cases", () => {
  function replay(...sql:string[]) {
    return reduce(fixture([{version:"20261216000000",name:"sql_identity",sql:sql.join("\n")}])).catalog;
  }
  it("keeps distinct and repeated anonymous checks in one statement",()=>{
    const result=replay("CREATE TABLE public.items (a integer, b integer, CHECK(a>b), CHECK(a<b), CHECK(a>b));");
    expect(result.objects.filter(o=>o.kind==="constraint")).toHaveLength(3);
    expect(result.diagnostics).not.toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_CREATE_CONFLICT"}));
  });
  it("still reports a real duplicate explicit name",()=>{
    const result=replay("CREATE TABLE public.items (a integer, CONSTRAINT positive CHECK(a>0), CONSTRAINT positive CHECK(a>1));");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_CREATE_CONFLICT"}));
  });
  it.each([["int","integer"],["varchar(20)","character varying"],["int[]","integer[]"]])(
    "binds %s through equivalent built-in %s without dropping provenance",(declared,altered)=>{
      const result=replay("CREATE FUNCTION public.probe(a "+declared+") RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;",
        "ALTER FUNCTION public.probe("+altered+") SET search_path = public;");
      expect(result.objects.some(o=>o.kind==="function"&&o.identity.name==="probe")).toBe(true);
      expect(result.diagnostics).not.toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_MISSING_IDENTITY"}));
    });
  it("keeps array and scalar overloads independent",()=>{
    const result=replay("CREATE FUNCTION public.probe(a int[]) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;",
      "ALTER FUNCTION public.probe(integer) SET search_path = public;");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_MISSING_IDENTITY"}));
  });
  it("keeps unknown dynamic ownership blocking",()=>{
    const result=replay("ALTER FUNCTION public.unresolved(integer) OWNER TO postgres;");
    expect(result.diagnostics).toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED"}));
    expect(result.diagnostics).toContainEqual(expect.objectContaining({code:"POSTGRES_SOURCE_OWNERSHIP_TARGET_UNPROVEN"}));
  });
});
