import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
  POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
  POSTGRES_SOURCE_INTENT_MECHANICAL_REASONS,
  discoverSupabaseProjects,
  prepareBuiltInSourceIntent,
  reduceSupabaseSourceIntent
} from "../../src/adapters/database/index.js";
import {
  createRelationDiagnosticAccumulator,
  validatePersistedRelationDiagnostics
} from "../../src/core/application/relation-diagnostic-accumulator.js";
import {
  RELATION_DIAGNOSTIC_BOUNDS,
  RELATION_DIAGNOSTIC_PRIMARY_REASONS,
  RELATION_DIAGNOSTIC_PRODUCERS,
  RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
  RELATION_DIAGNOSTIC_SCHEMA_VERSION,
  RELATION_DIAGNOSTIC_TAXONOMY_VERSION
} from "../../src/core/domain/relation-diagnostics.js";
import {
  AtlasEngine,
  discoverGitWorkspace,
  semanticGraphSignature
} from "../../src/core/index.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const directories: string[] = [];
const GENERATED_AT = "2026-08-14T00:00:00.000Z";
const FIXED_FACETS = Object.freeze({
  referenceFamily: "database_reference",
  originClass: "workspace_input",
  languageFileFamily: "sql",
  supportedBoundaryClass: "declared_supported",
  resolutionOutcome: "target_absent",
  completenessImpact: "blocks_complete",
  safeLocationClass: "database_object",
  boundsState: "within_bounds"
} as const);

const cases = Object.freeze([
  {
    reason: "PG_SOURCE_COLUMN_PARENT_TABLE_ABSENT",
    subject: "source_intent.columns",
    rejected: "ALTER TABLE public.missing_column_parent ADD COLUMN value integer;",
    accepted: [
      "CREATE TABLE public.column_parent(id bigint);",
      "ALTER TABLE public.column_parent ADD COLUMN value integer;"
    ].join("\n")
  },
  {
    reason: "PG_SOURCE_CONSTRAINT_PARENT_TABLE_ABSENT",
    subject: "source_intent.constraints",
    rejected: [
      "ALTER TABLE public.missing_constraint_parent",
      "ADD CONSTRAINT missing_constraint CHECK (true);"
    ].join("\n"),
    accepted: [
      "CREATE TABLE public.constraint_parent(id bigint);",
      "ALTER TABLE public.constraint_parent",
      "ADD CONSTRAINT present_constraint CHECK (id > 0);"
    ].join("\n")
  },
  {
    reason: "PG_SOURCE_INDEX_PARENT_TABLE_ABSENT",
    subject: "source_intent.indexes",
    rejected:
      "CREATE INDEX missing_parent_idx ON public.missing_index_parent(id);",
    accepted: [
      "CREATE TABLE public.index_parent(id bigint);",
      "CREATE INDEX present_parent_idx ON public.index_parent(id);"
    ].join("\n")
  },
  {
    reason: "PG_SOURCE_TRIGGER_PARENT_TABLE_ABSENT",
    subject: "source_intent.triggers",
    rejected: [
      "CREATE TRIGGER missing_parent_trigger",
      "AFTER INSERT ON public.missing_trigger_parent",
      "FOR EACH ROW EXECUTE FUNCTION public.audit_row();"
    ].join("\n"),
    accepted: [
      "CREATE TABLE public.trigger_parent(id bigint);",
      "CREATE TRIGGER present_parent_trigger",
      "AFTER INSERT ON public.trigger_parent",
      "FOR EACH ROW EXECUTE FUNCTION public.audit_row();"
    ].join("\n")
  },
  {
    reason: "PG_SOURCE_OWNERSHIP_TARGET_ABSENT",
    subject: "source_intent.ownership",
    rejected: "ALTER TABLE public.missing_ownership_target OWNER TO postgres;",
    accepted: [
      "CREATE TABLE public.ownership_target(id bigint);",
      "ALTER TABLE public.ownership_target OWNER TO postgres;"
    ].join("\n")
  },
  {
    reason: "PG_SOURCE_RLS_TABLE_ABSENT",
    subject: "source_intent.rls",
    rejected: "ALTER TABLE public.missing_rls_table ENABLE ROW LEVEL SECURITY;",
    accepted: [
      "CREATE TABLE public.rls_table(id bigint);",
      "ALTER TABLE public.rls_table ENABLE ROW LEVEL SECURITY;"
    ].join("\n")
  },
  {
    reason: "PG_SOURCE_POLICY_TABLE_ABSENT",
    subject: "source_intent.policies",
    rejected: [
      "CREATE POLICY missing_table_policy",
      "ON public.missing_policy_table USING (true);"
    ].join("\n"),
    accepted: [
      "CREATE TABLE public.policy_table(id bigint);",
      "CREATE POLICY present_table_policy",
      "ON public.policy_table USING (id > 0);"
    ].join("\n")
  }
] as const);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function input(root: string, relativePath: string, content: string) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
  return {
    absolutePath,
    contentHash: hash(content),
    path: relativePath,
    state: "present"
  } as const;
}

function reduce(sql: string) {
  const root = createCanonicalTemporaryRoot("atlas-postgres-a6-reducer-");
  directories.push(root);
  const inputs = [
    input(
      root,
      "supabase/config.toml",
      "[api]\nenabled = true\n[db]\nmajor_version = 15\n"
    ),
    input(
      root,
      "supabase/migrations/20260814000000_diagnostics.sql",
      sql
    )
  ];
  const discovery = discoverSupabaseProjects(inputs, {
    profile: "node:test",
    revision: "postgres-a6-diagnostics",
    root,
    validFrom: GENERATED_AT
  });
  const project = discovery.projects[0];
  if (project === undefined) throw new Error("Expected a Supabase project.");
  return reduceSupabaseSourceIntent({
    project,
    workspaceInputs: inputs,
    root,
    context: {
      kind: "workspace",
      projectId: "postgres-a6-diagnostics",
      revision: "postgres-a6-diagnostics",
      worktreeId: "postgres-a6-diagnostics",
      overlayId: "clean",
      profiles: ["node:test"]
    },
    generatedAt: GENERATED_AT
  });
}

function semanticFacts(result: ReturnType<typeof reduce>) {
  return result.snapshot?.facts.map((fact) => ({
    kind: fact.kind,
    identity: fact.identity,
    attributes: fact.attributes,
    references: fact.references,
    dialectDetail: fact.dialectDetail
  }));
}

function repository(sql: string): string {
  const root = createCanonicalTemporaryRoot("atlas-postgres-a6-engine-");
  directories.push(root);
  input(root, "supabase/config.toml", "project_id = \"postgres-a6\"\n");
  input(
    root,
    "supabase/migrations/20260814000000_diagnostics.sql",
    sql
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

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("PostgreSQL source-intent A6 mechanical diagnostics", () => {
  it("links ownership after directly copying an exact PostgreSQL function definition", () => {
    const original = [
      "CREATE TABLE public.data(id int);",
      "CREATE FUNCTION public.original(value integer) RETURNS integer LANGUAGE SQL AS $$ SELECT id FROM public.data $$;",
      "CREATE FUNCTION public.original(value text) RETURNS text LANGUAGE SQL AS $$ SELECT value $$;"
    ].join("\n");
    const copy = [
      "DO $copy$ BEGIN",
      "EXECUTE pg_catalog.replace(pg_catalog.pg_get_functiondef('public.original(int)'::pg_catalog.regprocedure),",
      "  'FUNCTION public.original(', 'FUNCTION public.replica(');",
      "END; $copy$;"
    ].join("\n");
    const applied = reduce(`${original}\n${copy}\nALTER FUNCTION public.replica(integer) OWNER TO postgres;`);
    const replica = applied.snapshot?.facts.find(fact => fact.kind === "function" && fact.identity.name === "replica");
    expect(replica).toMatchObject({
      identity: { signature: "integer" },
      attributes: { ownerKnown: true, dependencyState: "partial", bodyReferenceState: "dynamic" },
      references: [{ relation: "references", target: { name: "original", signature: "integer" } }]
    });
    expect(replica?.references).toHaveLength(1);
    expect(applied.relationDiagnostics.some(row => row.primaryReason === "PG_SOURCE_OWNERSHIP_TARGET_ABSENT")).toBe(false);
    for (const sql of [
      `${copy}\n${original}`,
      `${original}\nBEGIN; ${copy} ROLLBACK;`,
      `${original}\nSET quote_all_identifiers = on;\n${copy}`,
      `${original}\nSET quote_all_identifiers = on; SAVEPOINT prior; SET quote_all_identifiers = off; ROLLBACK TO prior;\n${copy}`,
      `${original}\nSET search_path TO shadow, pg_catalog, public;\n${copy}`,
      `${original}\nSET /* before setting */ search_path TO shadow, pg_catalog, public;\n${copy}`,
      `${original}\n-- comment\nSET search_path TO shadow, pg_catalog, public;\n${copy}`,
      `${original}\nSELECT pg_catalog.set_config(/* before value */ 'search_path', 'shadow,pg_catalog,public', false);\n${copy}`,
      `${original}\n${copy.replace("'FUNCTION public.original('", "'function public.original('")}`,
      `${original}\n${copy.replace("original(int)", "original(value integer)")}`,
      `${original}\n${copy.replace("original(int)", "original(integer(3))")}`,
      `${original}\nCREATE SCHEMA removed; DROP SCHEMA removed;\n${copy.replace("FUNCTION public.replica(", "FUNCTION removed.replica(")}`,
      `CREATE FUNCTION public."select"(integer) RETURNS integer LANGUAGE SQL AS $$ SELECT 1 $$;\n${copy.replaceAll("public.original(", "public.select(")}`,
      `${original}\nCREATE FUNCTION public.pg_get_functiondef(regprocedure) RETURNS text LANGUAGE SQL AS $$ SELECT '' $$;\n${copy.replaceAll("pg_catalog.", "")}`
    ]) {
      expect(reduce(sql).snapshot?.facts.some(fact => fact.identity.name === "replica")).toBe(false);
    }
    for (const revision of [
      "DROP FUNCTION public.original(integer);\nCREATE FUNCTION public.original(integer) RETURNS integer LANGUAGE SQL AS $$ SELECT 5 $$;",
      "ALTER FUNCTION public.original(integer) SECURITY DEFINER;"
    ]) {
      const revised = reduce(`${original}\n${copy}\n${revision}`);
      const finalReplica = revised.catalog?.objects.find(object => object.identity.name === "replica");
      expect(finalReplica).toBeDefined();
      expect(finalReplica?.references.some(reference => reference.relation === "references")).toBe(false);
    }
  });

  it("links a quoted PostgreSQL body copy without assigning a synthetic body or runtime catalog certainty", () => {
    const body = "BEGIN RETURN NEW; END;";
    const original = `CREATE FUNCTION public.original() RETURNS trigger LANGUAGE plpgsql AS $body$${body}$body$;`;
    const hash = createHash("md5").update(body).digest("hex");
    const copy = [
      "DO $copy$ DECLARE source_text text; BEGIN",
      "SELECT prosrc INTO source_text FROM pg_proc WHERE oid='public.original()'::regprocedure;",
      `IF md5(source_text)<>'${hash}' THEN RAISE EXCEPTION 'source drift'; END IF;`,
      "source_text := replace(source_text, 'RETURN NEW;', 'RETURN;');",
      "EXECUTE 'CREATE FUNCTION public.replica(value integer) RETURNS void LANGUAGE plpgsql AS '||quote_literal(source_text);",
      "END; $copy$;"
    ].join("\n");
    const applied = reduce(`${original}\n${copy}\nALTER FUNCTION public.replica(integer) OWNER TO postgres;`);
    const replica = applied.snapshot?.facts.find(fact => fact.kind === "function" && fact.identity.name === "replica");
    expect(replica).toMatchObject({
      identity: { signature: "integer" },
      attributes: { ownerKnown: true, dependencyState: "partial", bodyReferenceState: "dynamic", bodyHash: null },
      references: [{ relation: "references", target: { name: "original", signature: "" } }]
    });
    expect(applied.snapshot?.sourceCatalogTransitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ identity: expect.stringContaining("replica"), ambiguous: true })
    ]));
    expect(applied.relationDiagnostics.some(row => row.primaryReason === "PG_SOURCE_OWNERSHIP_TARGET_ABSENT")).toBe(false);
    for (const unsafe of [
      copy.replace("quote_literal", "quote_ident"),
      copy.replaceAll("source_text", "oid"),
      copy.replaceAll("source_text", "prosrc"),
      copy.replace(hash, hash.toUpperCase()),
      copy.replace("source drift", "source % drift"),
      copy.replace("END; $copy$;", "EXECUTE 'DROP TABLE public.other'; END; $copy$;"),
      copy.replace("CREATE FUNCTION", "CREATE TABLE public.other(id int); CREATE FUNCTION"),
      copy.replace("LANGUAGE plpgsql AS ", "LANGUAGE plpgsql AS ' || '"),
      `CREATE TABLE public.pg_proc(oid oid, prosrc text);\n${copy}`,
      `CREATE FUNCTION public.quote_literal(text) RETURNS text LANGUAGE SQL AS $$ SELECT '' $$;\n${copy}`,
      `SET search_path TO custom, pg_catalog, public;\n${copy}`
    ]) {
      expect(reduce(`${original}\n${unsafe}`).snapshot?.facts.some(fact => fact.identity.name === "replica")).toBe(false);
    }
    expect(reduce(copy).snapshot?.facts.some(fact => fact.identity.name === "replica")).toBe(false);
    const colliding = reduce(`${original}\nCREATE FUNCTION public.replica(value int4) RETURNS void LANGUAGE SQL AS $$ SELECT $$;\n${copy}`);
    expect(colliding.snapshot?.facts.filter(fact => fact.identity.name === "replica")).toHaveLength(1);
    const revised = reduce(`${original}\n${copy}\n${original.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION").replace(body, "BEGIN RETURN OLD; END;")}`);
    const finalReplica = revised.catalog?.objects.find(object => object.identity.name === "replica");
    expect(finalReplica).toBeDefined();
    expect(finalReplica?.references.some(reference => reference.relation === "references")).toBe(false);
  });

  it.each(cases)(
    "preserves $reason without changing rejected-transition semantics",
    ({ reason, subject, rejected, accepted }) => {
      const baseline = reduce("");
      const failure = reduce(rejected);
      const success = reduce(accepted);

      expect(failure.diagnostics.map((item) => item.code)).toContain(
        "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED"
      );
      expect(failure.coverage.find((item) => item.subject === subject)?.status)
        .toBe("failed");
      expect(semanticFacts(failure)).toEqual(semanticFacts(baseline));
      expect(failure.relationDiagnostics).toEqual([{
        primaryReason: reason,
        count: 1,
        facets: FIXED_FACETS
      }]);
      expect(success.relationDiagnostics).toEqual([]);

      const retained = JSON.stringify(failure.relationDiagnostics);
      expect(retained).not.toMatch(
        /missing_|ALTER\s+TABLE|CREATE\s+(?:INDEX|TRIGGER|POLICY)/iu
      );
      expect(retained).not.toMatch(/identifier|predicate|exception|error/iu);
    }
  );

  it("binds all nine reducer reasons to the current producer identities", () => {
    expect(POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID)
      .toBe("postgresql_source_intent_reducer");
    expect(POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION).toBe("2");
    const originalReasons = cases.map((item) => item.reason);
    expect(POSTGRES_SOURCE_INTENT_MECHANICAL_REASONS).toEqual([
      ...originalReasons.slice(0, 2),
      "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED",
      "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED",
      ...originalReasons.slice(2)
    ]);
    expect(RELATION_DIAGNOSTIC_SCHEMA_VERSION).toBe("1");
    expect(RELATION_DIAGNOSTIC_TAXONOMY_VERSION)
      .toBe("mechanical-relation-taxonomy-v7");
    expect(RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION)
      .toBe("built-in-relation-producers-v7");
    expect(RELATION_DIAGNOSTIC_PRODUCERS).toHaveLength(8);
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).toHaveLength(64);
    expect(RELATION_DIAGNOSTIC_PRODUCERS.length).toBeLessThanOrEqual(
      RELATION_DIAGNOSTIC_BOUNDS.maxProducers
    );
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS.length).toBeLessThanOrEqual(
      RELATION_DIAGNOSTIC_BOUNDS.maxPrimaryReasons
    );
  });

  it("publishes both incomplete foreign-key bindings with their unresolved outcome", () => {
    const root = repository([
      "CREATE SCHEMA source_area;",
      "CREATE TABLE public.parent_table (id integer PRIMARY KEY);",
      "CREATE TABLE source_area.parent_table (id integer PRIMARY KEY);",
      "CREATE TABLE public.child (parent_id integer);",
      "SET search_path TO source_area, public;",
      "ALTER TABLE public.child ADD CONSTRAINT unknown_schema_fk FOREIGN KEY (parent_id) REFERENCES parent_table(id);",
      "ALTER TABLE public.child ADD CONSTRAINT unknown_column_fk FOREIGN KEY (parent_id) REFERENCES public.parent_table(missing_id);"
    ].join("\n"));
    const workspace = discoverGitWorkspace(root);
    const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
    const result = new AtlasEngine().index(
      root, ["node:test"], "full", prepared.analysisContextId, prepared.catalogs,
      { bindings: [] }, prepared.graphExtensions
    );
    const reasons = [
      "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED",
      "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED"
    ];

    expect(prepared.reductions[0]?.relationDiagnostics).toEqual(expect.arrayContaining(
      reasons.map((primaryReason) => ({
        primaryReason, count: 1, facets: { ...FIXED_FACETS, resolutionOutcome: "unresolved" }
      }))
    ));
    const summary = result.relationDiagnostics?.summary;
    expect(summary?.primaryReasonTotals).toEqual(expect.arrayContaining(
      reasons.map((primaryReason) => ({ primaryReason, count: 1 }))
    ));
    expect(summary?.producerTotals).toContainEqual({
      producerId: POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
      producerVersion: POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
      count: 2
    });
    expect(summary?.totalAttempts).toBe(result.scope.unknownRelations);
  });

  it("keeps digest and reconciliation deterministic with no SQL exemplars", () => {
    const reduction = reduce(cases.map((item) => item.rejected).join("\n"));
    const binding = {
      projectId: "postgres-a6",
      worktreeId: "postgres-a6",
      profiles: ["node:test"],
      generationId: "postgres-a6"
    };
    const finalize = (reverse: boolean) => {
      const accumulator = createRelationDiagnosticAccumulator(binding);
      const values = reverse
        ? [...reduction.relationDiagnostics].reverse()
        : reduction.relationDiagnostics;
      for (const diagnostic of values) {
        accumulator.admitCount({
          producerId: POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
          producerVersion:
            POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
          ...diagnostic
        });
      }
      return accumulator.finalize();
    };
    const forward = finalize(false);
    const reverse = finalize(true);

    expect(reduction.relationDiagnostics).toHaveLength(7);
    expect(forward.summary.totalAttempts).toBe(7);
    expect(forward.aggregateDigest).toBe(reverse.aggregateDigest);
    expect(forward.summary.exemplars).toEqual([]);
    expect(forward.summary.exemplarWithheldCount).toBe(7);
  });

  it("projects the seven attempts without changing the semantic graph", () => {
    const root = repository(cases.map((item) => item.rejected).join("\n"));
    const workspace = discoverGitWorkspace(root);
    const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
    const enabled = new AtlasEngine().index(
      root,
      ["node:test"],
      "full",
      prepared.analysisContextId,
      prepared.catalogs,
      { bindings: [] },
      prepared.graphExtensions
    );
    const disabled = new AtlasEngine({
      relationDiagnosticSummaryEnabled: false
    }).index(
      root,
      ["node:test"],
      "full",
      prepared.analysisContextId,
      prepared.catalogs,
      { bindings: [] },
      prepared.graphExtensions
    );
    const producer = enabled.relationDiagnostics?.summary.producerTotals.find(
      (item) => item.producerId ===
        POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID
    );

    expect(prepared.reductions[0]?.relationDiagnostics).toHaveLength(7);
    expect(producer).toEqual({
      producerId: POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
      producerVersion: POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
      count: 7
    });
    expect(enabled.scope.unknownRelations).toBe(
      disabled.scope.unknownRelations
    );
    expect(semanticGraphSignature(enabled.graph)).toBe(
      semanticGraphSignature(disabled.graph)
    );
  });

  it("fails closed for old v2 diagnostic identities", () => {
    const accumulator = createRelationDiagnosticAccumulator({
      projectId: "postgres-a6",
      worktreeId: "postgres-a6",
      profiles: ["node:test"],
      generationId: "postgres-a6"
    });
    const summary = accumulator.finalize().summary;

    expect(() => validatePersistedRelationDiagnostics({
      ...summary,
      taxonomyVersion: "mechanical-relation-taxonomy-v2",
      producerSetVersion: "built-in-relation-producers-v2"
    } as any, summary.binding)).toThrow(/invalid/u);
  });
});
