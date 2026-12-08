import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";
import { discoverSupabaseProjects } from
  "../../src/adapters/database/index.js";
import { reduceSupabaseSourceIntent } from
  "../../src/adapters/database/postgresql/postgres-source-intent-reducer.js";

const directories: string[] = [];
const GENERATED_AT = "2026-08-10T00:00:00.000Z";
const INTERNAL_REDUCER_TEST_HOOK = Symbol.for(
  "impact-atlas.postgresql.source-intent-reducer.test"
);

interface InternalReducerTestHook {
  scanLookupCalls?: number;
  scanLookupVisits?: number;
  exactLookupVisits?: number;
  collectionCopies?: number;
  collectionCopyEntries?: number;
  typeDetailScans?: number;
  typeDetailAllocations?: number;
  cascadeIdentityAdmitted?: number;
  cascadeIdentityDuplicates?: number;
  schemaCascadeDuplicateEncounters?: number;
  schemaCascadePlanCopies?: number;
  primeSchemaDropDependencyUnits?: number;
  exerciseCascadeIdentityAdmission?: (uniqueAttempts: number) => {
    readonly admitted: number;
    readonly duplicateEncounters: number;
    readonly enqueued: number;
    readonly exhausted: boolean;
    readonly encounters: number;
    readonly retained: number;
  };
  exerciseCollectionAdmission?: (
    priorDependencyUnits: number,
    entryCount: number,
    sorted: boolean,
    edgeEncounters: number,
    attempts: number
  ) => {
    readonly admitted: number;
    readonly rejected: number;
    readonly copies: number;
    readonly dependencyUnits: number;
    readonly cascadeTransitions: number;
  };
  exerciseTypeDetailAdmission?: (
    priorDependencyUnits: number,
    detailCount: number
  ) => {
    readonly admitted: boolean;
    readonly allocations: number;
    readonly dependencyUnits: number;
  };
}

function internalReducerTestHook(): InternalReducerTestHook {
  const hook = (globalThis as unknown as {
    [key: symbol]: InternalReducerTestHook | undefined;
  })[INTERNAL_REDUCER_TEST_HOOK];
  if (hook === undefined) throw new Error("Expected internal reducer test hook.");
  return hook;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeLineTerminators(value: string): string {
  return value.replace(/\r\n?|\n/g, "\n");
}

function workspaceInput(root: string, relativePath: string, content: string) {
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

function reduceInputs(
  root: string,
  inputs: readonly ReturnType<typeof workspaceInput>[],
  priorSnapshot?: NonNullable<
    ReturnType<typeof reduceSupabaseSourceIntent>["snapshot"]
  >,
  limits?: NonNullable<
    Parameters<typeof reduceSupabaseSourceIntent>[0]["limits"]
  >
) {
  const discovery = discoverSupabaseProjects(inputs, {
    profile: "node:test",
    revision: "enum-reducer-test",
    root,
    validFrom: GENERATED_AT
  });
  const project = discovery.projects[0];
  if (project === undefined) throw new Error("Expected a Supabase project.");
  return reduceSupabaseSourceIntent({
    context: {
      kind: "workspace",
      overlayId: "clean",
      profiles: ["node:test"],
      projectId: "enum-reducer-test",
      revision: "enum-reducer-test",
      worktreeId: "enum-reducer-test"
    },
    generatedAt: GENERATED_AT,
    project,
    root,
    workspaceInputs: inputs,
    ...(limits === undefined ? {} : { limits }),
    ...(priorSnapshot === undefined ? {} : { priorSnapshot })
  });
}

function reduce(
  sql: string,
  limits?: NonNullable<
    Parameters<typeof reduceSupabaseSourceIntent>[0]["limits"]
  >
) {
  const root = createCanonicalTemporaryRoot("atlas-enum-reducer-");
  directories.push(root);
  const config = workspaceInput(
    root,
    "supabase/config.toml",
    "[api]\nenabled = true\n[db]\nmajor_version = 15\n"
  );
  const migration = workspaceInput(
    root,
    "supabase/migrations/20260810000000_enum.sql",
    sql
  );
  return reduceInputs(root, [config, migration], undefined, limits);
}

function reduceMigrations(sources: readonly string[]) {
  const root = createCanonicalTemporaryRoot("atlas-enum-reducer-multi-");
  directories.push(root);
  const config = workspaceInput(
    root,
    "supabase/config.toml",
    "[api]\nenabled = true\n[db]\nmajor_version = 15\n"
  );
  const migrations = sources.map((source, index) => workspaceInput(
    root,
    `supabase/migrations/20260810${String(index).padStart(6, "0")}_enum.sql`,
    source
  ));
  return reduceInputs(root, [config, ...migrations]);
}

function fact(result: ReturnType<typeof reduceSupabaseSourceIntent>, kind: string,
  schema: string, name: string) {
  return result.snapshot?.facts.find((candidate) =>
    candidate.kind === kind &&
    candidate.identity.namespace[0] === schema &&
    candidate.identity.name === name
  );
}

function coverage(
  result: ReturnType<typeof reduceSupabaseSourceIntent>,
  subject: string
) {
  return result.coverage.find((entry) => entry.subject === subject)?.status;
}

afterEach(() => {
  delete internalReducerTestHook().primeSchemaDropDependencyUnits;
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("PostgreSQL enum source-intent reduction", () => {
  it("publishes independent exact type, enum-label, and dependency coverage", () => {
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok', 'calm');",
      "CREATE TABLE public.notes(mood public.mood);",
      "CREATE FUNCTION public.echo_mood(value public.mood)",
      "RETURNS public.mood LANGUAGE sql AS $$ SELECT value $$;"
    ].join("\n"));

    expect(coverage(result, "source_intent.types")).toBe("supported");
    expect(coverage(result, "source_intent.enum_labels")).toBe("supported");
    expect(coverage(result, "source_intent.type_dependencies"))
      .toBe("supported");
    expect(coverage(result, "source_intent.columns")).toBe("supported");
    expect(coverage(result, "source_intent.functions")).toBe("supported");
  });

  it("weakens only unresolved type-dependency subjects and their consumers", () => {
    const labelCanary = "ATLAS_A4_2_UNRESOLVED_LABEL_CANARY";
    const result = reduce([
      `CREATE TYPE public.mood AS ENUM ('${labelCanary}');`,
      "CREATE TABLE public.notes(mood mood);",
      "CREATE FUNCTION public.echo_mood(value mood)",
      "RETURNS mood LANGUAGE sql AS $$ SELECT value $$;"
    ].join("\n"));

    expect(coverage(result, "source_intent.types")).toBe("supported");
    expect(coverage(result, "source_intent.enum_labels")).toBe("supported");
    expect(coverage(result, "source_intent.type_dependencies"))
      .toBe("partial");
    expect(coverage(result, "source_intent.columns")).toBe("partial");
    expect(coverage(result, "source_intent.functions")).toBe("partial");
    expect(result.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_UNRESOLVED"
    );
    expect(JSON.stringify(result)).not.toContain(labelCanary);
  });

  it("fails enum-label coverage monotonically without erasing exact type truth", () => {
    const labelCanary = "ATLAS_A4_2_CONFLICT_LABEL_CANARY";
    const result = reduce([
      `CREATE TYPE public.mood AS ENUM ('${labelCanary}');`,
      `ALTER TYPE public.mood ADD VALUE '${labelCanary}';`
    ].join("\n"));

    expect(coverage(result, "source_intent.types")).toBe("supported");
    expect(coverage(result, "source_intent.enum_labels")).toBe("failed");
    expect(coverage(result, "source_intent.type_dependencies"))
      .toBe("supported");
    expect(fact(result, "type", "public", "mood")?.attributes.labelCount)
      .toBe(1);
    expect(JSON.stringify(result)).not.toContain(labelCanary);
  });

  it("quarantines long identifiers and unknown type operations source-free", () => {
    const labelCanary = "ATLAS_A4_2_QUARANTINED_LABEL_CANARY";
    const longIdentifierCanary = `ATLAS_A4_2_${"X".repeat(64)}`;
    const unknownOperationCanary = "ATLAS_A4_2_UNKNOWN_TYPE_OPTION_CANARY";
    const result = reduce([
      `CREATE TYPE public.mood AS ENUM ('${labelCanary}');`,
      `ALTER TYPE public.mood SET (${longIdentifierCanary} = true);`,
      `ALTER TYPE public.mood SET (${unknownOperationCanary} = true);`
    ].join("\n"));
    const retained = JSON.stringify(result);

    expect(result.diagnostics.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "POSTGRES_SOURCE_IDENTIFIER_TRUNCATION_SEMANTICS_UNSUPPORTED",
        "POSTGRES_SOURCE_UNSUPPORTED_TRANSITION"
      ])
    );
    expect(coverage(result, "source_intent.types")).not.toBe("supported");
    expect(coverage(result, "source_intent.enum_labels"))
      .not.toBe("supported");
    expect(coverage(result, "source_intent.type_dependencies"))
      .not.toBe("supported");
    expect(retained).not.toContain(labelCanary);
    expect(retained).not.toContain(longIdentifierCanary);
    expect(retained).not.toContain(unknownOperationCanary);
    expect(retained).not.toMatch(/ALTER\s+TYPE/iu);
  });

  it("continues after statement-local N2, N3, and N4 rejections", () => {
    const oversizedLabel = "L".repeat(4_097);
    const oversizedIdentifier = "I".repeat(257);
    const dropTargets = Array.from(
      { length: 1_025 },
      (_, index) => `public.missing_${index}`
    ).join(",");
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `ALTER TYPE public.mood ADD VALUE '${oversizedLabel}';`,
      `ALTER TYPE public.mood RENAME TO "${oversizedIdentifier}";`,
      `DROP TYPE IF EXISTS ${dropTargets};`,
      "ALTER TYPE public.mood ADD VALUE 'continued';",
      "CREATE SCHEMA continued_after_local_bounds;"
    ].join("\n"));

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(fact(result, "type", "public", "mood")?.attributes.labelCount)
      .toBe(2);
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_local_bounds"
    )).toBe(true);
    expect(result.diagnostics.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "POSTGRES_SOURCE_ENUM_LABEL_RESOURCE_BOUND_EXCEEDED",
        "POSTGRES_SOURCE_IDENTIFIER_RESOURCE_BOUND_EXCEEDED",
        "POSTGRES_SOURCE_TYPE_OPERATION_BUDGET_EXCEEDED"
      ])
    );
  });

  it("retains hashed ordered state and rewrites exact indexed consumers", () => {
    const canary = "ATLAS_SECRET_CANARY_ENUM_LABEL";
    const result = reduce([
      "CREATE SCHEMA app;",
      `CREATE TYPE public.mood AS ENUM ('sad', '${canary}', 'happy');`,
      "CREATE TABLE public.notes(id bigint, mood public.mood);",
      "CREATE FUNCTION public.echo_mood(value public.mood)",
      "RETURNS public.mood LANGUAGE sql AS $$ SELECT value $$;",
      "GRANT USAGE ON TYPE public.mood TO app_reader;",
      "ALTER TYPE public.mood ADD VALUE 'calm' BEFORE 'happy';",
      `ALTER TYPE public.mood RENAME VALUE '${canary}' TO 'private';`,
      "ALTER TYPE public.mood RENAME TO feeling;",
      "ALTER TYPE public.feeling SET SCHEMA app;"
    ].join("\n"));

    const type = fact(result, "type", "app", "feeling");
    const column = fact(result, "column", "public", "mood");
    const routine = fact(result, "function", "public", "echo_mood");
    const grant = result.snapshot?.facts.find((candidate) =>
      candidate.kind === "grant" && candidate.attributes.targetKind === "type"
    );

    expect(type?.attributes).toMatchObject({ labelCount: 4, subtype: "enum" });
    expect((type?.attributes.labels as readonly { order: number }[])
      .map((label) => label.order)).toEqual([0, 1, 2, 3]);
    expect(column?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relation: "column_type",
        target: expect.objectContaining({ name: "feeling", namespace: ["app"] })
      })
    ]));
    expect(routine?.references.filter((reference) =>
      reference.target.kind === "type")).toHaveLength(2);
    expect(grant?.references[0]?.target).toMatchObject({
      kind: "type",
      name: "feeling",
      namespace: ["app"]
    });
    expect(JSON.stringify(result)).not.toContain(canary);
    expect(result.diagnostics).toEqual([]);
  });

  it("rekeys typed columns, routine signatures, and grants on rename and move", () => {
    const result = reduce([
      "CREATE SCHEMA app;",
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "CREATE TABLE public.notes(moods public.mood[3][]);",
      "CREATE FUNCTION public.echo_mood(value public.mood[])",
      "RETURNS public.mood LANGUAGE sql AS $$ SELECT value[1] $$;",
      "GRANT USAGE ON TYPE public.mood TO type_reader;",
      "ALTER TYPE public.mood RENAME TO feeling;",
      "ALTER FUNCTION public.echo_mood(public.feeling[]) SECURITY DEFINER;",
      "ALTER TYPE public.feeling SET SCHEMA app;",
      "ALTER FUNCTION public.echo_mood(app.feeling[]) RENAME TO echo_after_move;"
    ].join("\n"));
    const column = fact(result, "column", "public", "moods");
    const routine = fact(result, "function", "public", "echo_after_move");

    expect(result.diagnostics).toEqual([]);
    expect(result.truncated).toBe(false);
    expect(fact(result, "type", "app", "feeling")).toBeDefined();
    expect(column?.attributes.dataType).toBe("app.feeling[3][]");
    expect(column?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({
        relation: "column_type",
        target: expect.objectContaining({
          kind: "type",
          namespace: ["app"],
          name: "feeling"
        })
      })
    ]));
    expect(routine?.identity.signature).toBe("app.feeling[]");
    expect(routine?.attributes.securityDefiner).toBe(true);
    expect(routine?.references.filter((reference) =>
      reference.target.kind === "type"
    ).every((reference) =>
      reference.target.namespace[0] === "app" &&
      reference.target.name === "feeling"
    )).toBe(true);
    expect(result.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant"
    ).every((grant) => grant.references.every((reference) =>
      reference.target.kind !== "type" ||
      (reference.target.namespace[0] === "app" &&
        reference.target.name === "feeling")
    ))).toBe(true);
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.references.some((reference) =>
        reference.target.kind === "function" &&
        reference.target.name === "echo_after_move" &&
        reference.target.signature === "app.feeling[]"
      )
    )).toBe(true);
  });

  it("preserves canonical quoted type spelling through every rekey", () => {
    const result = reduce([
      'CREATE SCHEMA "App";',
      'CREATE SCHEMA "Next";',
      'CREATE TYPE "App"."Mood" AS ENUM (\'ok\');',
      'CREATE TABLE public.quoted_notes(value "App"."Mood"[4][]);',
      'CREATE FUNCTION public.quoted_echo(value "App"."Mood"[])',
      'RETURNS "App"."Mood" LANGUAGE sql AS $$ SELECT value[1] $$;',
      'GRANT USAGE ON TYPE "App"."Mood" TO quoted_reader;',
      'ALTER TYPE "App"."Mood" RENAME TO "Feeling";',
      'ALTER TYPE "App"."Feeling" SET SCHEMA "Next";',
      'ALTER SCHEMA "Next" RENAME TO "Final";',
      'ALTER FUNCTION public.quoted_echo("Final"."Feeling"[]) SECURITY DEFINER;'
    ].join("\n"));
    const column = fact(result, "column", "public", "value");
    const routine = fact(result, "function", "public", "quoted_echo");

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(result.diagnostics).toEqual([]);
    expect(fact(result, "type", "Final", "Feeling")).toBeDefined();
    expect(column?.attributes.dataType).toBe('"Final"."Feeling"[4][]');
    expect(column?.references.some((reference) =>
      reference.relation === "column_type" &&
      reference.target.namespace[0] === "Final" &&
      reference.target.name === "Feeling"
    )).toBe(true);
    expect(routine?.identity.signature).toBe('"Final"."Feeling"[]');
    expect(routine?.attributes.securityDefiner).toBe(true);
    expect(routine?.references.filter((reference) =>
      reference.target.kind === "type"
    ).every((reference) =>
      reference.target.namespace[0] === "Final" &&
      reference.target.name === "Feeling"
    )).toBe(true);
  });

  it("keeps schema type rekeys indexed for external restrict and cascade", () => {
    const prefix = [
      "CREATE SCHEMA app;",
      "CREATE TYPE app.mood AS ENUM ('ok');",
      "CREATE TABLE public.external_notes(moods app.mood[]);",
      "CREATE FUNCTION public.schema_echo(value app.mood)",
      "RETURNS app.mood LANGUAGE sql AS $$ SELECT value $$;",
      "GRANT USAGE ON TYPE app.mood TO schema_reader;",
      "ALTER SCHEMA app RENAME TO core;",
      "ALTER FUNCTION public.schema_echo(core.mood) SECURITY DEFINER;"
    ];
    const restricted = reduce([
      ...prefix,
      "DROP TYPE core.mood RESTRICT;",
      "CREATE SCHEMA continued_after_schema_restrict;"
    ].join("\n"));
    const cascaded = reduce([
      ...prefix,
      "DROP SCHEMA core CASCADE;"
    ].join("\n"));
    const restrictedColumn = fact(
      restricted,
      "column",
      "public",
      "moods"
    );

    expect(restricted.snapshot).toBeDefined();
    expect(restricted.truncated).toBe(false);
    expect(fact(restricted, "type", "core", "mood")).toBeDefined();
    expect(restrictedColumn?.attributes.dataType).toBe("core.mood[]");
    expect(restrictedColumn?.references.some((reference) =>
      reference.relation === "column_type" &&
      reference.target.namespace[0] === "core" &&
      reference.target.name === "mood"
    )).toBe(true);
    expect(fact(restricted, "function", "public", "schema_echo")
      ?.identity.signature).toBe("core.mood");
    expect(restricted.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_schema_restrict"
    )).toBe(true);
    expect(restricted.diagnostics.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
        "POSTGRES_SOURCE_TYPE_DEPENDENCY_RESTRICTED"
      ])
    );

    expect(cascaded.snapshot).toBeDefined();
    expect(cascaded.truncated).toBe(false);
    expect(cascaded.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" && candidate.identity.name === "core"
    )).toBe(false);
    expect(fact(cascaded, "type", "core", "mood")).toBeUndefined();
    expect(fact(cascaded, "column", "public", "moods")).toBeUndefined();
    expect(fact(cascaded, "function", "public", "schema_echo"))
      .toBeUndefined();
    expect(cascaded.snapshot?.facts.some((candidate) =>
      candidate.kind === "grant" &&
      candidate.references.some((reference) =>
        reference.target.namespace[0] === "core"
      )
    )).toBe(false);
  });

  it("stages schema cascade across containment, cycles, and external types", () => {
    const hook = internalReducerTestHook();
    hook.cascadeIdentityAdmitted = 0;
    hook.cascadeIdentityDuplicates = 0;
    hook.schemaCascadeDuplicateEncounters = 0;
    hook.schemaCascadePlanCopies = 0;
    const result = reduce([
      "CREATE SCHEMA app;",
      "CREATE TYPE app.mood AS ENUM ('ok');",
      "CREATE TABLE app.left_node(id bigint PRIMARY KEY, right_id bigint);",
      "CREATE TABLE app.right_node(id bigint PRIMARY KEY, left_id bigint);",
      "ALTER TABLE app.left_node ADD CONSTRAINT left_right_fk",
      "FOREIGN KEY (right_id) REFERENCES app.right_node(id);",
      "ALTER TABLE app.right_node ADD CONSTRAINT right_left_fk",
      "FOREIGN KEY (left_id) REFERENCES app.left_node(id);",
      "CREATE TABLE public.external_schema_dep(value app.mood);",
      "DROP SCHEMA app CASCADE;",
      "CREATE SCHEMA continued_after_schema_cascade;"
    ].join("\n"));

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.identity.namespace[0] === "app" ||
      candidate.references.some((reference) =>
        reference.target.namespace[0] === "app"
      )
    )).toBe(false);
    expect(fact(result, "table", "public", "external_schema_dep"))
      .toBeDefined();
    expect(fact(result, "column", "public", "value")).toBeUndefined();
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_schema_cascade"
    )).toBe(true);
    expect(hook.cascadeIdentityAdmitted).toBeGreaterThan(8);
    expect(hook.schemaCascadeDuplicateEncounters).toBeGreaterThan(0);
    expect(hook.schemaCascadePlanCopies).toBeGreaterThan(0);
  });

  it("removes schema-scoped default privileges with schema cascade", () => {
    const result = reduce([
      "CREATE SCHEMA app;",
      "ALTER DEFAULT PRIVILEGES IN SCHEMA app",
      "GRANT SELECT ON TABLES TO authenticated;",
      "DROP SCHEMA app CASCADE;"
    ].join("\n"));
    const facts = result.snapshot?.facts ?? [];

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(facts.some((candidate) =>
      candidate.kind === "schema" && candidate.identity.name === "app"
    )).toBe(false);
    expect(facts.some((candidate) =>
      candidate.kind === "default_privilege" &&
      candidate.attributes.schema === "app"
    )).toBe(false);
    expect(facts.some((candidate) => candidate.references.some((reference) =>
      reference.target.namespace[0] === "app" ||
      (reference.target.kind === "schema" &&
        reference.target.name === "app")
    ))).toBe(false);
    expect(JSON.stringify(facts)).not.toContain('"schema":"app"');
  });

  it("drops only implicit schema defaults under RESTRICT", () => {
    const result = reduce([
      "CREATE SCHEMA app;",
      "ALTER DEFAULT PRIVILEGES IN SCHEMA app",
      "GRANT SELECT ON TABLES TO authenticated;",
      "DROP SCHEMA app RESTRICT;",
      "CREATE SCHEMA continued_after_implicit_schema_restrict;"
    ].join("\n"));
    const facts = result.snapshot?.facts ?? [];

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(result.diagnostics).toEqual([]);
    expect(facts.some((candidate) =>
      candidate.kind === "schema" && candidate.identity.name === "app"
    )).toBe(false);
    expect(facts.some((candidate) =>
      candidate.kind === "default_privilege" &&
      candidate.attributes.schema === "app"
    )).toBe(false);
    expect(facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name ===
        "continued_after_implicit_schema_restrict"
    )).toBe(true);
  });

  it("keeps implicit schema defaults atomic when RESTRICT finds an object", () => {
    const result = reduce([
      "CREATE SCHEMA app;",
      "ALTER DEFAULT PRIVILEGES IN SCHEMA app",
      "GRANT SELECT ON TABLES TO authenticated;",
      "CREATE TABLE app.retained(id bigint);",
      "DROP SCHEMA app RESTRICT;",
      "CREATE SCHEMA continued_after_explicit_schema_restrict;"
    ].join("\n"));
    const facts = result.snapshot?.facts ?? [];

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(facts.some((candidate) =>
      candidate.kind === "schema" && candidate.identity.name === "app"
    )).toBe(true);
    expect(fact(result, "table", "app", "retained")).toBeDefined();
    expect(facts.some((candidate) =>
      candidate.kind === "default_privilege" &&
      candidate.attributes.schema === "app"
    )).toBe(true);
    expect(facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name ===
        "continued_after_explicit_schema_restrict"
    )).toBe(true);
    expect(result.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_SCHEMA_NOT_EMPTY"
    );
  });

  it("keeps DROP SCHEMA RESTRICT local and continues exactly", () => {
    const result = reduce([
      "CREATE SCHEMA app;",
      "CREATE TYPE app.mood AS ENUM ('ok');",
      "CREATE TABLE app.retained(value app.mood);",
      "DROP SCHEMA app RESTRICT;",
      "CREATE SCHEMA continued_after_schema_restrict;"
    ].join("\n"));

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(fact(result, "type", "app", "mood")).toBeDefined();
    expect(fact(result, "table", "app", "retained")).toBeDefined();
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_schema_restrict"
    )).toBe(true);
    expect(result.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_SCHEMA_NOT_EMPTY"
    );
  });

  it("rejects schema containment admission before plan collection copies", () => {
    const hook = internalReducerTestHook();
    hook.schemaCascadePlanCopies = 0;
    hook.primeSchemaDropDependencyUnits = 100_000;
    const result = reduce("DROP SCHEMA public CASCADE;");

    expect(result.snapshot).toBeUndefined();
    expect(result.truncated).toBe(true);
    expect(result.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
    expect(hook.schemaCascadePlanCopies).toBe(0);

    const reducerSource = readFileSync(new URL(
      "../../src/adapters/database/postgresql/" +
        "postgres-source-intent-reducer.ts",
      import.meta.url
    ), "utf8");
    const start = reducerSource.indexOf("function planSchemaDrop(");
    const end = reducerSource.indexOf("\nfunction applySchema(", start);
    const implementation = reducerSource.slice(start, end);
    expect(implementation.indexOf("prechargeCollectionCopy(")).toBeLessThan(
      implementation.indexOf("[...indexedContainment]")
    );
  });

  it("admits schema containment copies at the exact N5 boundary", () => {
    const exercise = internalReducerTestHook().exerciseCollectionAdmission;
    if (exercise === undefined) {
      throw new Error("Expected collection admission test hook.");
    }

    expect(exercise(99_987, 4, true, 0, 1)).toMatchObject({
      admitted: 1,
      copies: 4,
      dependencyUnits: 99_999
    });
    expect(exercise(99_988, 4, true, 0, 1)).toMatchObject({
      admitted: 1,
      copies: 4,
      dependencyUnits: 100_000
    });
    expect(exercise(99_989, 4, true, 0, 1)).toMatchObject({
      admitted: 0,
      copies: 0,
      dependencyUnits: 100_001
    });
  });

  it("keeps schema rekey visits proportional to indexed affected facts", () => {
    const hook = internalReducerTestHook();
    hook.scanLookupCalls = 0;
    hook.scanLookupVisits = 0;
    hook.exactLookupVisits = 0;
    const result = reduce([
      ...Array.from(
        { length: 512 },
        (_, index) => `CREATE SCHEMA unrelated_${index};`
      ),
      "CREATE SCHEMA app;",
      "CREATE TYPE app.mood AS ENUM ('ok');",
      "ALTER SCHEMA app RENAME TO core;"
    ].join("\n"));
    const reducerSource = readFileSync(new URL(
      "../../src/adapters/database/postgresql/" +
        "postgres-source-intent-reducer.ts",
      import.meta.url
    ), "utf8");
    const start = reducerSource.indexOf(
      "function rewriteIndexedSchemaIdentity("
    );
    const end = reducerSource.indexOf("\nconst CASCADE_FACT_KINDS", start);
    const implementation = reducerSource.slice(start, end);

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(fact(result, "type", "core", "mood")).toBeDefined();
    expect(result.snapshot?.facts.filter((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name.startsWith("unrelated_")
    )).toHaveLength(512);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(implementation).toContain("state.schemaContainment.get(priorName)");
    expect(implementation).not.toContain("state.facts.values()");
    expect(implementation).not.toContain("findSimple(");
    expect(implementation).not.toMatch(/for \(const \[key, fact\] of state\.facts/gu);
    expect(hook.scanLookupCalls).toBe(0);
    expect(hook.scanLookupVisits).toBe(0);
    expect(hook.exactLookupVisits).toBeGreaterThan(0);
    expect(hook.exactLookupVisits).toBeLessThan(520);
  });

  it("indexes mixed routine type details once with exact N5 admission", () => {
    const hook = internalReducerTestHook();
    hook.typeDetailScans = 0;
    hook.typeDetailAllocations = 0;
    const result = reduce([
      "CREATE SCHEMA app;",
      "CREATE SCHEMA other;",
      "CREATE TYPE app.mood AS ENUM ('ok');",
      "CREATE TYPE app.color AS ENUM ('red');",
      "CREATE TYPE other.shape AS ENUM ('round');",
      "CREATE FUNCTION public.detail_mix(first app.mood,",
      "middle other.shape, second app.color) RETURNS app.mood",
      "LANGUAGE sql AS $$ SELECT first $$;",
      "ALTER SCHEMA app RENAME TO core;"
    ].join("\n"));
    const routine = fact(result, "function", "public", "detail_mix");

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(routine?.identity.signature)
      .toBe("core.mood,other.shape,core.color");
    expect(hook.typeDetailScans).toBe(1);
    expect(hook.typeDetailAllocations).toBe(1);

    const exercise = hook.exerciseTypeDetailAdmission;
    if (exercise === undefined) {
      throw new Error("Expected type-detail admission test hook.");
    }
    expect(exercise(99_971, 4)).toEqual({
      admitted: true,
      allocations: 1,
      dependencyUnits: 99_999
    });
    expect(exercise(99_972, 4)).toEqual({
      admitted: true,
      allocations: 1,
      dependencyUnits: 100_000
    });
    expect(exercise(99_973, 4)).toEqual({
      admitted: false,
      allocations: 0,
      dependencyUnits: 100_001
    });
  });

  it("uses sanitized issue subjects without erasing unrelated accepted state", () => {
    const owner = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `ALTER TYPE public.mood OWNER TO "${"o".repeat(257)}";`,
      "CREATE ROLE accepted_owner_role;"
    ].join("\n"));
    const ownerCoverage = new Map(owner.coverage.map((entry) => [
      entry.subject,
      entry.status
    ]));

    expect(owner.snapshot).toBeDefined();
    expect(owner.truncated).toBe(false);
    expect(fact(owner, "type", "public", "mood")).toBeDefined();
    expect(owner.snapshot?.facts.some((candidate) =>
      candidate.kind === "role" &&
      candidate.identity.name === "accepted_owner_role"
    )).toBe(true);
    expect(ownerCoverage.get("source_intent.types")).toBe("failed");
    expect(ownerCoverage.get("source_intent.ownership")).toBe("failed");
    expect(ownerCoverage.get("source_intent.roles")).toBe("supported");

    const invalidGrant = reduce([
      "CREATE ROLE anon;",
      "CREATE TABLE public.documents(id bigint);",
      "ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;",
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `GRANT USAGE ON TYPE public.mood TO "${"g".repeat(257)}";`
    ].join("\n"));
    const grantCoverage = new Map(invalidGrant.coverage.map((entry) => [
      entry.subject,
      entry.status
    ]));

    expect(invalidGrant.snapshot).toBeDefined();
    expect(invalidGrant.truncated).toBe(false);
    expect(grantCoverage.get("source_intent.object_privileges"))
      .toBe("failed");
    expect(grantCoverage.get("source_intent.types")).toBe("supported");
    expect(grantCoverage.get("source_intent.rls")).toBe("supported");
    expect(grantCoverage.get("source_intent.roles")).toBe("supported");
  });

  it("keeps a restricted drop atomic and source-free", () => {
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "CREATE TABLE public.notes(mood public.mood, " +
        "CONSTRAINT notes_mood_unique UNIQUE(mood));",
      "DROP TYPE public.mood RESTRICT;"
    ].join("\n"));

    expect(fact(result, "type", "public", "mood")).toBeDefined();
    expect(fact(result, "column", "public", "mood")).toBeDefined();
    expect(result.diagnostics.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        "POSTGRES_SOURCE_TYPE_DEPENDENCY_RESTRICTED",
        "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED"
      ])
    );
    expect(JSON.stringify(result.diagnostics)).not.toContain("mood");
  });

  it("cascades iteratively through exact dependents and implicit grants", () => {
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "CREATE TABLE public.notes(mood public.mood, " +
        "CONSTRAINT notes_mood_unique UNIQUE(mood));",
      "CREATE FUNCTION public.echo_mood(value public.mood)",
      "RETURNS public.mood LANGUAGE sql AS $$ SELECT value $$;",
      "GRANT USAGE ON TYPE public.mood TO app_reader;",
      "DROP TYPE public.mood CASCADE;"
    ].join("\n"));

    expect(fact(result, "type", "public", "mood")).toBeUndefined();
    expect(fact(result, "column", "public", "mood")).toBeUndefined();
    expect(fact(result, "constraint", "public", "notes_mood_unique"))
      .toBeUndefined();
    expect(fact(result, "function", "public", "echo_mood")).toBeUndefined();
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.kind === "grant" &&
      candidate.references.some((reference) => reference.target.kind === "type")
    )).toBe(false);
    expect(result.diagnostics).toEqual([]);
  });

  it("restores enum identities and indexes on rollback without a second clone", () => {
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "CREATE TABLE public.notes(mood public.mood);",
      "BEGIN;",
      "ALTER TYPE public.mood RENAME TO discarded;",
      "ROLLBACK;"
    ].join("\n"));

    expect(fact(result, "type", "public", "mood")).toBeDefined();
    expect(fact(result, "type", "public", "discarded")).toBeUndefined();
    expect(fact(result, "column", "public", "mood")?.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relation: "column_type",
          target: expect.objectContaining({ name: "mood" })
        })
      ])
    );
  });

  it("keeps final enum membership at the fixed N1 bound", () => {
    const labels = Array.from({ length: 1_024 }, (_, index) => `'v${index}'`)
      .join(",");
    const result = reduce([
      `CREATE TYPE public.bounded AS ENUM (${labels});`,
      "ALTER TYPE public.bounded ADD VALUE 'overflow';"
    ].join("\n"));

    expect(fact(result, "type", "public", "bounded")?.attributes.labelCount)
      .toBe(1_024);
    expect(result.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_ENUM_LABEL_COUNT_EXCEEDED"
    );
  });

  it("enforces N1 create admission at 1,023/1,024/1,025 labels", () => {
    for (const count of [1_023, 1_024]) {
      const labels = Array.from({ length: count }, (_, index) => `'v${index}'`)
        .join(",");
      const result = reduce(
        `CREATE TYPE public.labels_${count} AS ENUM (${labels});`
      );
      expect(fact(result, "type", "public", `labels_${count}`)
        ?.attributes.labelCount).toBe(count);
      expect(result.truncated).toBe(false);
    }

    const labels = Array.from({ length: 1_025 }, (_, index) => `'v${index}'`)
      .join(",");
    const exceeded = reduce(
      `CREATE TYPE public.labels_1025 AS ENUM (${labels});`
    );
    expect(fact(exceeded, "type", "public", "labels_1025")).toBeUndefined();
    expect(exceeded.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_ENUM_LABEL_COUNT_EXCEEDED"
    );
    expect(coverage(exceeded, "source_intent.types")).toBe("failed");
    expect(coverage(exceeded, "source_intent.enum_labels")).toBe("failed");
  });

  it("fails closed when unresolved selectors make a drop blast radius unknown", () => {
    const result = reduce([
      "CREATE TYPE public.other AS ENUM ('ok');",
      "CREATE TABLE public.notes(mood mood);",
      "DROP TYPE public.other CASCADE;"
    ].join("\n"));

    expect(result.snapshot).toBeUndefined();
    expect(result.truncated).toBe(true);
    expect(result.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_CASCADE_INCOMPLETE"
    ]);
  });

  it("enforces N5 operation work for 511/512/513 exact records", () => {
    for (const count of [511, 512]) {
      const argumentsSql = Array.from(
        { length: count },
        (_, index) => `value_${index} public.mood`
      ).join(",");
      const result = reduce([
        "CREATE TYPE public.mood AS ENUM ('ok');",
        `CREATE FUNCTION public.at_bound_${count}(${argumentsSql})`,
        "RETURNS void LANGUAGE sql AS $$ SELECT NULL $$;"
      ].join("\n"));
      expect(result.diagnostics, `count=${count}`).toEqual([]);
      expect(result.snapshot).toBeDefined();
      expect(result.truncated).toBe(false);
    }

    const argumentsSql = Array.from(
      { length: 513 },
      (_, index) => `value_${index} public.mood`
    ).join(",");
    const exhausted = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `CREATE FUNCTION public.over_bound(${argumentsSql})`,
      "RETURNS void LANGUAGE sql AS $$ SELECT NULL $$;",
      "CREATE SCHEMA continued_after_local_n5;"
    ].join("\n"));

    expect(exhausted.snapshot).toBeDefined();
    expect(exhausted.truncated).toBe(false);
    expect(fact(exhausted, "type", "public", "mood")).toBeDefined();
    expect(fact(exhausted, "function", "public", "over_bound"))
      .toBeUndefined();
    expect(exhausted.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_local_n5"
    )).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("charges unresolved N5 records without inventing candidate identities", () => {
    const fixture = (count: number) => {
      const argumentsSql = Array.from(
        { length: count },
        (_, index) => `value_${index} missing_type_${index}`
      ).join(",");
      return reduce([
        `CREATE FUNCTION public.unresolved_${count}(${argumentsSql})`,
        "RETURNS void LANGUAGE sql AS $$ SELECT NULL $$;",
        "CREATE SCHEMA continued_after_unresolved_n5;"
      ].join("\n"));
    };

    for (const count of [1_023, 1_024]) {
      const result = fixture(count);
      expect(result.snapshot, `count=${count}`).toBeDefined();
      expect(result.truncated, `count=${count}`).toBe(false);
      expect(fact(result, "function", "public", `unresolved_${count}`))
        .toBeDefined();
      expect(result.diagnostics.map((entry) => entry.code)).toContain(
        "POSTGRES_SOURCE_TYPE_DEPENDENCY_UNRESOLVED"
      );
    }

    const exhausted = fixture(1_025);
    expect(exhausted.snapshot).toBeDefined();
    expect(exhausted.truncated).toBe(false);
    expect(fact(exhausted, "function", "public", "unresolved_1025"))
      .toBeUndefined();
    expect(exhausted.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_unresolved_n5"
    )).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("enforces N5 retained-edge admission at 1,023/1,024/1,025", () => {
    const fixture = (count: number) => reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "CREATE TABLE public.notes();",
      ...Array.from(
        { length: count },
        (_, index) =>
          `ALTER TABLE public.notes ADD COLUMN mood_${index} public.mood;`
      )
    ].join("\n"));

    for (const count of [1_023, 1_024]) {
      const result = fixture(count);
      expect(result.snapshot).toBeDefined();
      expect(result.truncated).toBe(false);
      expect(result.snapshot?.facts.filter((candidate) =>
        candidate.kind === "column" &&
        candidate.references.some((reference) =>
          reference.relation === "column_type" &&
          reference.target.name === "mood"
        )
      )).toHaveLength(count);
    }

    const exhausted = fixture(1_025);
    expect(exhausted.snapshot).toBeDefined();
    expect(exhausted.truncated).toBe(false);
    expect(exhausted.snapshot?.facts.filter((candidate) =>
      candidate.kind === "column" &&
      candidate.references.some((reference) =>
        reference.relation === "column_type" &&
        reference.target.name === "mood"
      )
    )).toHaveLength(1_024);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("keeps ALTER COLUMN type state atomic on local retained-edge failure", () => {
    const saturatedColumns = Array.from(
      { length: 1_024 },
      (_, index) => `b_${index} public.type_b`
    ).join(",");
    const result = reduce([
      "CREATE TYPE public.type_a AS ENUM ('a');",
      "CREATE TYPE public.type_b AS ENUM ('b');",
      "CREATE TABLE public.source(selected public.type_a);",
      `CREATE TABLE public.saturated(${saturatedColumns});`,
      "ALTER TABLE public.source ALTER COLUMN selected TYPE public.type_b;",
      "CREATE SCHEMA continued_after_column_rejection;"
    ].join("\n"));
    const selected = fact(result, "column", "public", "selected");

    expect(result.snapshot).toBeDefined();
    expect(result.catalog).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(selected?.attributes.dataType).toBe("public.type_a");
    expect(selected?.references.filter((reference) =>
      reference.relation === "column_type"
    )).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({
          kind: "type",
          name: "type_a",
          namespace: ["public"]
        })
      })
    ]);
    expect(selected?.references.some((reference) =>
      reference.relation === "column_type" &&
      reference.target.name === "type_b"
    )).toBe(false);
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_column_rejection"
    )).toBe(true);
    expect(coverage(result, "source_intent.columns")).toBe("failed");
    expect(coverage(result, "source_intent.type_dependencies")).toBe("failed");
    expect(coverage(result, "source_intent.types")).toBe("supported");
    expect(coverage(result, "source_intent.enum_labels")).toBe("supported");
    expect(result.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("charges unresolved TYPE grant records without candidate debits", () => {
    const fixture = (count: number) => {
      const targets = Array.from(
        { length: count },
        (_, index) => `unresolved_grant_${index}`
      ).join(",");
      return reduce([
        `GRANT USAGE ON TYPE ${targets} TO unresolved_reader;`,
        "CREATE SCHEMA continued_after_unresolved_grant;"
      ].join("\n"));
    };

    for (const count of [1_023, 1_024]) {
      const result = fixture(count);
      expect(result.snapshot, `count=${count}`).toBeDefined();
      expect(result.truncated, `count=${count}`).toBe(false);
      expect(result.snapshot?.facts.some((candidate) =>
        candidate.kind === "grant" &&
        candidate.attributes.targetKind === "type"
      )).toBe(false);
      expect(result.diagnostics.map((entry) => entry.code)).toContain(
        "POSTGRES_SOURCE_TYPE_DEPENDENCY_UNRESOLVED"
      );
    }

    const parserRejected = fixture(1_025);
    expect(parserRejected.snapshot).toBeDefined();
    expect(parserRejected.truncated).toBe(false);
    expect(parserRejected.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_unresolved_grant"
    )).toBe(true);
    expect(parserRejected.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_TYPE_OPERATION_BUDGET_EXCEEDED"
    );
  });

  it("charges exact TYPE grant targets as record plus candidate", () => {
    const fixture = (count: number) => reduce([
      ...Array.from(
        { length: count },
        (_, index) => `CREATE TYPE public.exact_grant_${index} AS ENUM ('ok');`
      ),
      `GRANT USAGE ON TYPE ${Array.from(
        { length: count },
        (_, index) => `public.exact_grant_${index}`
      ).join(",")} TO exact_reader;`,
      "CREATE SCHEMA continued_after_exact_grant;"
    ].join("\n"));

    const at = fixture(512);
    expect(at.snapshot).toBeDefined();
    expect(at.truncated).toBe(false);
    expect(at.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.attributes.targetKind === "type"
    )).toHaveLength(512);

    const above = fixture(513);
    expect(above.snapshot).toBeDefined();
    expect(above.truncated).toBe(false);
    expect(above.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.attributes.targetKind === "type"
    )).toHaveLength(0);
    expect(above.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_exact_grant"
    )).toBe(true);
    expect(above.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("admits direct TYPE grant edges at 1,023/1,024 and rejects 1,025", () => {
    const fixture = (count: number) => reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      ...Array.from(
        { length: count },
        (_, index) =>
          `GRANT USAGE ON TYPE public.mood TO enum_reader_${index};`
      )
    ].join("\n"));

    for (const count of [1_023, 1_024]) {
      const result = fixture(count);
      expect(result.snapshot).toBeDefined();
      expect(result.truncated).toBe(false);
      expect(result.snapshot?.facts.filter((candidate) =>
        candidate.kind === "grant" &&
        candidate.references.some((reference) =>
          reference.relation === "grants_on" &&
          reference.target.kind === "type" &&
          reference.target.name === "mood"
        )
      )).toHaveLength(count);
    }

    const exhausted = fixture(1_025);
    expect(exhausted.snapshot).toBeDefined();
    expect(exhausted.truncated).toBe(false);
    expect(exhausted.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.references.some((reference) =>
        reference.relation === "grants_on" &&
        reference.target.kind === "type" &&
        reference.target.name === "mood"
      )
    )).toHaveLength(1_024);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("admits 512 new dependencies against 512 retained target edges", () => {
    const retained = Array.from(
      { length: 512 },
      (_, index) =>
        `GRANT USAGE ON TYPE public.mood TO retained_reader_${index};`
    );
    const argumentsSql = Array.from(
      { length: 512 },
      (_, index) => `value_${index} public.mood`
    ).join(",");
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      ...retained,
      `CREATE FUNCTION public.at_combined_bound(${argumentsSql})`,
      "RETURNS void LANGUAGE sql AS $$ SELECT NULL $$;"
    ].join("\n"));

    expect(result.diagnostics).toEqual([]);
    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(result.snapshot?.facts.filter((candidate) =>
      candidate.references.some((reference) =>
        reference.target.kind === "type" &&
        reference.target.name === "mood"
      )
    )).toHaveLength(513);
    expect(fact(result, "function", "public", "at_combined_bound")
      ?.references.filter((reference) =>
        reference.target.kind === "type"
      )).toHaveLength(512);
  });

  it("admits 512 grouped grantees against 512 retained dependencies", () => {
    const columns = Array.from(
      { length: 512 },
      (_, index) => `mood_${index} public.mood`
    ).join(",");
    const grantees = Array.from(
      { length: 512 },
      (_, index) => `grouped_reader_${index}`
    ).join(",");
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `CREATE TABLE public.grouped_bound(${columns});`,
      `GRANT USAGE ON TYPE public.mood TO ${grantees};`
    ].join("\n"));

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(result.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.references.some((reference) =>
        reference.target.kind === "type" &&
        reference.target.name === "mood"
      )
    )).toHaveLength(512);
  });

  it("accounts for grouped TYPE target and grantee cross-products", () => {
    const fixture = (count: number) => {
      const grantees = Array.from(
        { length: count },
        (_, index) => `cross_reader_${index}`
      ).join(",");
      return reduce([
        "CREATE TYPE public.cross_a AS ENUM ('a');",
        "CREATE TYPE public.cross_b AS ENUM ('b');",
        `GRANT USAGE ON TYPE public.cross_a, public.cross_b TO ${grantees};`,
        "CREATE SCHEMA continued_after_cross_product;"
      ].join("\n"));
    };

    const at = fixture(1_024);
    expect(at.snapshot).toBeDefined();
    expect(at.truncated).toBe(false);
    expect(at.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.attributes.targetKind === "type"
    )).toHaveLength(2_048);

    const above = fixture(1_025);
    expect(above.snapshot).toBeDefined();
    expect(above.truncated).toBe(false);
    expect(above.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.attributes.targetKind === "type"
    )).toHaveLength(0);
    expect(above.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_cross_product"
    )).toBe(true);
    expect(above.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("keeps full-copy rewrite work outside the local ledger", () => {
    const columns = Array.from(
      { length: 1_024 },
      (_, index) => `mood_${index} public.mood`
    ).join(",");
    const fixture = (renames: number) => reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `CREATE TABLE public.rewrite_bound(${columns});`,
      ...Array.from(
        { length: renames },
        (_, index) => index % 2 === 0
          ? "ALTER TYPE public.mood RENAME TO feeling;"
          : "ALTER TYPE public.feeling RENAME TO mood;"
      )
    ].join("\n"));

    const withinBound = fixture(1);
    expect(withinBound.diagnostics).toEqual([]);
    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);
    expect(fact(withinBound, "type", "public", "feeling")).toBeDefined();

    const exhausted = fixture(2);
    expect(exhausted.snapshot).toBeUndefined();
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("rejects collection copies before allocation at N5 without refunds", () => {
    const hook = internalReducerTestHook();
    const exercise = hook.exerciseCollectionAdmission;
    if (exercise === undefined) {
      throw new Error("Expected collection admission test hook.");
    }

    const at = exercise(99_999, 1, false, 0, 1);
    expect(at).toEqual({
      admitted: 1,
      rejected: 0,
      copies: 1,
      dependencyUnits: 100_000,
      cascadeTransitions: 0
    });

    const aboveWithoutRefund = exercise(100_000, 1, false, 0, 2);
    expect(aboveWithoutRefund).toEqual({
      admitted: 0,
      rejected: 2,
      copies: 0,
      dependencyUnits: 100_002,
      cascadeTransitions: 0
    });
  });

  it("copies mixed matching and nonmatching routine references exactly", () => {
    const tableCount = 64;
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      ...Array.from(
        { length: tableCount },
        (_, index) => `CREATE TABLE public.mixed_${index}(id bigint);`
      ),
      "CREATE FUNCTION public.mixed_reader(value public.mood) RETURNS void",
      "LANGUAGE plpgsql AS $$ BEGIN",
      ...Array.from(
        { length: tableCount },
        (_, index) => `PERFORM id FROM public.mixed_${index};`
      ),
      "END $$;",
      "ALTER TYPE public.mood RENAME TO feeling;"
    ].join("\n"));
    const routine = fact(result, "function", "public", "mixed_reader");

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(routine?.identity.signature).toBe("public.feeling");
    expect(routine?.references.filter((reference) =>
      reference.target.kind === "type"
    )).toHaveLength(1);
    expect(routine?.references.filter((reference) =>
      reference.relation === "reads"
    )).toHaveLength(tableCount);
    expect(routine?.references.filter((reference) =>
      reference.relation === "reads"
    ).every((reference) =>
      reference.target.name.startsWith("mixed_")
    )).toBe(true);
  });

  it("keeps checkpoint copies outside the 1,024 record/candidate ledger", () => {
    const fixture = (count: number) => reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      ...Array.from(
        { length: count },
        (_, index) =>
          `GRANT USAGE ON TYPE public.mood TO checkpoint_reader_${index};`
      ),
      "BEGIN;",
      "ROLLBACK;"
    ].join("\n"));

    const withinBound = fixture(341);
    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);

    const aboveRecordLedger = fixture(342);
    expect(aboveRecordLedger.snapshot).toBeDefined();
    expect(aboveRecordLedger.truncated).toBe(false);
    expect(aboveRecordLedger.diagnostics).toEqual([]);
  });

  it("admits thousands of checkpoint edges until the checkpoint budget is exhausted", () => {
    const columns = Array.from(
      { length: 1_000 },
      (_, index) => `value_${index} integer`
    ).join(",");
    const group = "DROP TYPE IF EXISTS public.missing RESTRICT;";
    const fixture = (groups: number) => reduce([
      `CREATE TABLE public.checkpoint_wide(${columns});`,
      ...Array.from({ length: groups }, () => group)
    ].join("\n"), { maxCheckpointCopyUnits: 50_000 });

    const withinBound = fixture(6);
    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);

    const exhausted = fixture(7);
    expect(exhausted.snapshot).toBeUndefined();
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_CHECKPOINT_WORK_BUDGET_EXCEEDED"
    ]);
  });

  it("enforces N4 reduction attempts at 9,999/10,000/10,001", () => {
    const fixture = (count: number) => reduce(Array.from(
      { length: count },
      (_, index) => `DROP TYPE IF EXISTS public.missing_${index};`
    ).join("\n"));

    for (const count of [9_999, 10_000]) {
      const result = fixture(count);
      expect(result.snapshot).toBeDefined();
      expect(result.truncated).toBe(false);
    }
    const exhausted = fixture(10_001);
    expect(exhausted.snapshot).toBeUndefined();
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_OPERATION_BUDGET_EXCEEDED"
    ]);
  });

  it("resets parser N4 per migration without charging rejected emissions", () => {
    const rejectedTargets = Array.from(
      { length: 1_025 },
      (_, index) => `public.parser_rejected_${index}`
    ).join(",");
    const parserOnly = Array.from(
      { length: 9 },
      () => `DROP TYPE IF EXISTS ${rejectedTargets};`
    ).join("\n");
    const semanticAt = Array.from(
      { length: 10_000 },
      (_, index) => `DROP TYPE IF EXISTS public.semantic_${index};`
    ).join("\n");
    const at = reduceMigrations([parserOnly, semanticAt]);
    const above = reduceMigrations([
      parserOnly,
      semanticAt,
      "DROP TYPE IF EXISTS public.semantic_overflow;"
    ]);

    expect(at.snapshot).toBeDefined();
    expect(at.truncated).toBe(false);
    expect(above.snapshot).toBeUndefined();
    expect(above.truncated).toBe(true);
    expect(above.diagnostics.map((entry) => entry.code)).toContain(
      "POSTGRES_SOURCE_TYPE_OPERATION_BUDGET_EXCEEDED"
    );
  });

  it("enforces N6 at 49,999/50,000/50,001", () => {
    const exercise = internalReducerTestHook().exerciseCollectionAdmission;
    if (exercise === undefined) {
      throw new Error("Expected collection admission test hook.");
    }
    expect(exercise(0, 0, false, 49_999, 1)).toMatchObject({
      admitted: 1,
      rejected: 0,
      cascadeTransitions: 49_999
    });
    expect(exercise(0, 0, false, 50_000, 1)).toMatchObject({
      admitted: 1,
      rejected: 0,
      cascadeTransitions: 50_000
    });
    expect(exercise(0, 0, false, 50_001, 1)).toMatchObject({
      admitted: 0,
      rejected: 1,
      cascadeTransitions: 50_001
    });
  });

  it("admits 9,999/10,000 unique cascade identities and rejects 10,001", () => {
    const exercise = internalReducerTestHook()
      .exerciseCascadeIdentityAdmission;
    if (exercise === undefined) {
      throw new Error("Expected cascade identity admission test hook.");
    }

    const below = exercise(9_999);
    const at = exercise(10_000);
    const above = exercise(10_001);

    expect(below).toMatchObject({
      admitted: 9_999,
      retained: 9_999,
      exhausted: false,
      duplicateEncounters: 1,
      enqueued: 9_999,
      encounters: 10_000
    });
    expect(at).toMatchObject({
      admitted: 10_000,
      retained: 10_000,
      exhausted: false,
      duplicateEncounters: 1,
      enqueued: 10_000,
      encounters: 10_001
    });
    expect(above).toMatchObject({
      admitted: 10_000,
      retained: 10_000,
      exhausted: true,
      duplicateEncounters: 1,
      enqueued: 10_000,
      encounters: 10_002
    });
    const reducerSource = readFileSync(new URL(
      "../../src/adapters/database/postgresql/" +
        "postgres-source-intent-reducer.ts",
      import.meta.url
    ), "utf8");
    const expectedReducerSource =
      "!admitCascadeTransition(state, context, limits) ||\n" +
      "      !admitCascadeIdentity(state, key, context, limits)";
    expect(normalizeLineTerminators(reducerSource)).toContain(
      normalizeLineTerminators(expectedReducerSource)
    );
    expect(normalizeLineTerminators("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
  });

  it("charges physical references and containment entries at checkpoint", () => {
    const columns = Array.from(
      { length: 100 },
      (_, index) => `value_${index} integer`
    ).join(",");
    const group =
      "DROP TYPE IF EXISTS public.missing_a, public.missing_b RESTRICT;";
    const fixture = (groups: number) => reduce([
      `CREATE TABLE public.edge_source(${columns});`,
      ...Array.from({ length: groups }, () => group)
    ].join("\n"), { maxCheckpointCopyUnits: 49_700 });

    const withinBound = fixture(61);
    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);

    const exhausted = fixture(62);
    expect(exhausted.snapshot).toBeUndefined();
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_CHECKPOINT_WORK_BUDGET_EXCEEDED"
    ]);
  });

  it("does not charge checkpoint copies to cascade unique identities", () => {
    const result = reduce([
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "DROP TYPE public.mood CASCADE;",
      "CREATE TYPE public.feeling AS ENUM ('calm');",
      "DROP TYPE public.feeling CASCADE;"
    ].join("\n"));
    const reducerSource = readFileSync(new URL(
      "../../src/adapters/database/postgresql/" +
        "postgres-source-intent-reducer.ts",
      import.meta.url
    ), "utf8");
    const checkpointStart = reducerSource.indexOf("function checkpoint(");
    const checkpointEnd = reducerSource.indexOf(
      "function restoreCheckpoint(",
      checkpointStart
    );
    const checkpointSource = reducerSource.slice(
      checkpointStart,
      checkpointEnd
    );

    expect(result.diagnostics).toEqual([]);
    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(fact(result, "type", "public", "mood")).toBeUndefined();
    expect(fact(result, "type", "public", "feeling")).toBeUndefined();
    expect(checkpointStart).toBeGreaterThan(-1);
    expect(checkpointEnd).toBeGreaterThan(checkpointStart);
    expect(checkpointSource).not.toContain("cascadeIdentities");
  });

  it("drops and recreates a fresh lineage without reviving grants or consumers", () => {
    const initial = reduce(
      "CREATE TYPE public.mood AS ENUM ('fresh');"
    );
    const recreated = reduce([
      "CREATE TYPE public.mood AS ENUM ('fresh');",
      "CREATE TABLE public.notes(mood public.mood);",
      "GRANT USAGE ON TYPE public.mood TO app_reader;",
      "DROP TYPE public.mood CASCADE;",
      "CREATE TYPE public.mood AS ENUM ('fresh');"
    ].join("\n"));
    const initialType = fact(initial, "type", "public", "mood");
    const recreatedType = fact(recreated, "type", "public", "mood");

    expect(recreatedType).toBeDefined();
    expect(recreatedType?.attributes.definitionIdentity).not.toBe(
      initialType?.attributes.definitionIdentity
    );
    expect(fact(recreated, "table", "public", "notes")).toBeDefined();
    expect(fact(recreated, "column", "public", "mood")).toBeUndefined();
    expect(recreated.snapshot?.facts.some((candidate) =>
      candidate.kind === "grant" &&
      candidate.references.some((reference) =>
        reference.target.kind === "type" && reference.target.name === "mood"
      )
    )).toBe(false);
  });

  it("keeps target multiplicities exact through rollback, rename, move, and drop", () => {
    const columns = Array.from(
      { length: 100 },
      (_, index) => `mood_${index} public.mood`
    ).join(",");
    const temporaryGrantees = Array.from(
      { length: 100 },
      (_, index) => `temporary_reader_${index}`
    ).join(",");
    const retainedGrantees = Array.from(
      { length: 100 },
      (_, index) => `retained_reader_${index}`
    ).join(",");
    const freshGrants = Array.from(
      { length: 1_024 },
      (_, index) =>
        `GRANT USAGE ON TYPE app.feeling TO fresh_reader_${index};`
    );
    const result = reduce([
      "CREATE SCHEMA app;",
      "CREATE TYPE public.mood AS ENUM ('ok');",
      `CREATE TABLE public.integrity(${columns});`,
      "BEGIN;",
      `GRANT USAGE ON TYPE public.mood TO ${temporaryGrantees};`,
      "ROLLBACK;",
      "ALTER TYPE public.mood RENAME TO feeling;",
      "ALTER TYPE public.feeling SET SCHEMA app;",
      `GRANT USAGE ON TYPE app.feeling TO ${retainedGrantees};`,
      "DROP TYPE app.feeling CASCADE;",
      "CREATE TYPE app.feeling AS ENUM ('fresh');",
      ...freshGrants
    ].join("\n"));

    expect(result.snapshot).toBeDefined();
    expect(result.truncated).toBe(false);
    expect(result.snapshot?.facts.filter((candidate) =>
      candidate.kind === "grant" &&
      candidate.references.some((reference) =>
        reference.target.kind === "type" &&
        reference.target.namespace[0] === "app" &&
        reference.target.name === "feeling"
      )
    )).toHaveLength(1_024);
    expect(result.snapshot?.facts.some((candidate) =>
      candidate.kind === "column"
    )).toBe(false);
  });

  it("terminates deterministically on cyclic and duplicate cascade edges", () => {
    const sql = [
      "CREATE TYPE public.mood AS ENUM ('ok');",
      "CREATE PROCEDURE public.first(value public.mood)",
      "LANGUAGE sql AS $$ CALL public.second() $$;",
      "CREATE PROCEDURE public.second(value public.mood)",
      "LANGUAGE sql AS $$ CALL public.first() $$;",
      "CREATE FUNCTION public.duplicate(value public.mood)",
      "RETURNS public.mood LANGUAGE sql AS $$ SELECT value $$;",
      "DROP TYPE public.mood CASCADE;"
    ].join("\n");
    const first = reduce(sql);
    const second = reduce(sql);

    expect(first.snapshot).toEqual(second.snapshot);
    expect(first.catalog).toEqual(second.catalog);
    expect(first.truncated).toBe(false);
    expect(first.snapshot?.facts.some((candidate) =>
      ["function", "procedure", "type"].includes(candidate.kind)
    )).toBe(false);
  });

  it("limits cascade candidate identities at 1,023/1,024 dependents", () => {
    const fixture = (count: number) => {
      const columns = Array.from(
        { length: count },
        (_, index) => `mood_${index} public.mood`
      ).join(",");
      return reduce([
        "CREATE TYPE public.mood AS ENUM ('ok');",
        `CREATE TABLE public.frontier(${columns});`,
        "DROP TYPE public.mood CASCADE;",
        "CREATE SCHEMA continued_after_cascade;"
      ].join("\n"));
    };

    const withinBound = fixture(1_023);
    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);
    expect(fact(withinBound, "type", "public", "mood")).toBeUndefined();
    expect(withinBound.snapshot?.facts.filter((candidate) =>
      candidate.kind === "column" &&
      candidate.identity.parentKey?.includes("frontier") === true
    )).toHaveLength(0);

    const exhausted = fixture(1_024);
    expect(exhausted.snapshot).toBeDefined();
    expect(exhausted.truncated).toBe(false);
    expect(fact(exhausted, "type", "public", "mood")).toBeDefined();
    expect(exhausted.snapshot?.facts.filter((candidate) =>
      candidate.kind === "column"
    )).toHaveLength(1_024);
    expect(exhausted.snapshot?.facts.some((candidate) =>
      candidate.kind === "schema" &&
      candidate.identity.name === "continued_after_cascade"
    )).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED"
    ]);
  });

  it("charges repeated transaction copies to the checkpoint budget without rollback refunds", () => {
    const labels = Array.from({ length: 1_024 }, (_, index) => `'v${index}'`)
      .join(",");
    const transaction = "BEGIN;\nROLLBACK;";
    const withinBound = reduce([
      `CREATE TYPE public.bounded AS ENUM (${labels});`,
      ...Array.from({ length: 14 }, () => transaction)
    ].join("\n"), { maxCheckpointCopyUnits: 15_000 });
    const exhausted = reduce([
      `CREATE TYPE public.bounded AS ENUM (${labels});`,
      ...Array.from({ length: 15 }, () => transaction)
    ].join("\n"), { maxCheckpointCopyUnits: 15_000 });

    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);
    expect(exhausted.snapshot).toBeUndefined();
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_CHECKPOINT_WORK_BUDGET_EXCEEDED"
    ]);
  });

  it("charges repeated atomic-group copies to the checkpoint budget before allocation", () => {
    const labels = Array.from({ length: 1_024 }, (_, index) => `'v${index}'`)
      .join(",");
    const group =
      "DROP TYPE IF EXISTS public.missing_a, public.missing_b RESTRICT;";
    const withinBound = reduce([
      `CREATE TYPE public.bounded AS ENUM (${labels});`,
      ...Array.from({ length: 14 }, () => group)
    ].join("\n"), { maxCheckpointCopyUnits: 15_000 });
    const exhausted = reduce([
      `CREATE TYPE public.bounded AS ENUM (${labels});`,
      ...Array.from({ length: 15 }, () => group)
    ].join("\n"), { maxCheckpointCopyUnits: 15_000 });

    expect(withinBound.snapshot).toBeDefined();
    expect(withinBound.truncated).toBe(false);
    expect(exhausted.snapshot).toBeUndefined();
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_CHECKPOINT_WORK_BUDGET_EXCEEDED"
    ]);
  });

  it("rejects incremental reuse of accepted type-aware prefix state", () => {
    const root = createCanonicalTemporaryRoot("atlas-enum-incremental-");
    directories.push(root);
    const config = workspaceInput(
      root,
      "supabase/config.toml",
      "[api]\nenabled = true\n[db]\nmajor_version = 15\n"
    );
    const first = workspaceInput(
      root,
      "supabase/migrations/20260810000000_enum.sql",
      "CREATE TYPE public.mood AS ENUM ('ok');"
    );
    const initial = reduceInputs(root, [config, first]);
    if (initial.snapshot === undefined) {
      throw new Error("Expected an initial type-aware snapshot.");
    }
    const second = workspaceInput(
      root,
      "supabase/migrations/20260810000001_enum.sql",
      "ALTER TYPE public.mood ADD VALUE 'next';"
    );
    const incremental = reduceInputs(
      root,
      [config, first, second],
      initial.snapshot
    );

    expect(incremental.snapshot).toBeUndefined();
    expect(incremental.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_INCREMENTAL_RECOMPUTE_REQUIRED"
    ]);
  });

  it("rejects a type-aware suffix after a fact-free type prefix", () => {
    const root = createCanonicalTemporaryRoot("atlas-enum-incremental-");
    directories.push(root);
    const config = workspaceInput(
      root,
      "supabase/config.toml",
      "[api]\nenabled = true\n[db]\nmajor_version = 15\n"
    );
    const first = workspaceInput(
      root,
      "supabase/migrations/20260810000000_enum.sql",
      [
        "CREATE TYPE public.transient AS ENUM ('ok');",
        "DROP TYPE public.transient;"
      ].join("\n")
    );
    const initial = reduceInputs(root, [config, first]);
    if (initial.snapshot === undefined) {
      throw new Error("Expected an initial fact-free type snapshot.");
    }
    expect(initial.snapshot.facts.some((entry) => entry.kind === "type"))
      .toBe(false);
    const second = workspaceInput(
      root,
      "supabase/migrations/20260810000001_enum.sql",
      "CREATE TYPE public.reused AS ENUM ('next');"
    );
    const incremental = reduceInputs(
      root,
      [config, first, second],
      initial.snapshot
    );

    expect(incremental.snapshot).toBeUndefined();
    expect(incremental.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_INCREMENTAL_RECOMPUTE_REQUIRED"
    ]);
  });

  it("rejects a fact-free type prefix even with a non-type suffix", () => {
    const root = createCanonicalTemporaryRoot("atlas-enum-incremental-");
    directories.push(root);
    const config = workspaceInput(
      root,
      "supabase/config.toml",
      "[api]\nenabled = true\n[db]\nmajor_version = 15\n"
    );
    const first = workspaceInput(
      root,
      "supabase/migrations/20260810000000_enum.sql",
      [
        "CREATE TYPE public.transient AS ENUM ('ok');",
        "DROP TYPE public.transient;"
      ].join("\n")
    );
    const initial = reduceInputs(root, [config, first]);
    if (initial.snapshot === undefined) {
      throw new Error("Expected an initial fact-free type snapshot.");
    }
    const second = workspaceInput(
      root,
      "supabase/migrations/20260810000001_schema.sql",
      "CREATE SCHEMA incremental_canary;"
    );
    const incremental = reduceInputs(
      root,
      [config, first, second],
      initial.snapshot
    );

    expect(incremental.snapshot).toBeUndefined();
    expect(incremental.diagnostics.map((entry) => entry.code)).toEqual([
      "POSTGRES_SOURCE_TYPE_INCREMENTAL_RECOMPUTE_REQUIRED"
    ]);
  });
});
