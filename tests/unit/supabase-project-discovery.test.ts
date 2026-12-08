import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { discoverSupabaseProjects } from
  "../../src/adapters/database/index.js";
import { reduceSupabaseSourceIntent } from
  "../../src/adapters/database/postgresql/postgres-source-intent-reducer.js";
import { admitHistoricalPostgresBaseline } from
  "../../src/adapters/database/postgresql/postgres-migration-source.js";
import { discoverGitWorkspace } from "../../src/core/workspace/git-workspace.js";
import { AtlasEngine, analysisContextIdForDatabaseCatalogs } from "../../src/core/index.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryDirectories: string[] = [];

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function input(
  root: string,
  relativePath: string,
  content: string,
  state: "present" | "deleted" = "present"
) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  if (state === "present") {
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, "utf8");
  }
  return {
    path: relativePath,
    absolutePath,
    contentHash: hash(content),
    state
  } as const;
}

function root(): string {
  const created = createCanonicalTemporaryRoot("atlas-supabase-project-");
  temporaryDirectories.push(created);
  return created;
}

function options(workspaceRoot: string) {
  return {
    root: workspaceRoot,
    revision: "revision-supabase-1",
    profile: "node:test",
    validFrom: "2026-07-29T00:00:00.000Z"
  };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("discoverSupabaseProjects", () => {
  it("applies exact migration placement and rejects stale or cyclic evidence", () => {
    const directory = root();
    const earlier = input(directory, "supabase/migrations/003_early.sql", "ALTER TABLE public.items ADD COLUMN tag text;");
    const later = input(directory, "supabase/migrations/004_late.sql", "CREATE TABLE public.items (id bigint);");
    const placement = {
      path: later.path, sha256: later.contentHash, before: earlier.path, beforeSha256: earlier.contentHash
    };
    const discover = (migrationPlacements: readonly typeof placement[]) =>
      discoverSupabaseProjects([earlier, later], { ...options(directory), migrationPlacements });
    expect(discover([placement]).projects[0]?.migrations.map((migration) => migration.path))
      .toEqual([later.path, earlier.path]);
    expect(() => discover([{ ...placement, sha256: "f".repeat(64) }])).toThrow(/no longer matches/u);
    expect(() => discover([placement, {
      path: earlier.path, sha256: earlier.contentHash, before: later.path, beforeSha256: later.contentHash
    }])).toThrow(/cycle/u);
  });
  it("reduces an explicitly Git-pinned version 001 before current migrations", () => {
    const directory = root();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init");
    git("config", "user.name", "Atlas test");
    git("config", "user.email", "atlas@example.test");
    git("config", "core.autocrlf", "false");
    const baseline = input(directory, "supabase/migrations/001_core_schema_baseline.sql",
      "CREATE TABLE public.attendance_sessions (id bigint PRIMARY KEY);\n");
    git("add", ".");
    git("commit", "--no-gpg-sign", "-m", "baseline");
    const revision = git("rev-parse", "HEAD").trim();
    rmSync(baseline.absolutePath);
    input(directory, "supabase/migrations/002_attendance_index.sql",
      "CREATE INDEX session_lookup ON public.attendance_sessions (id);\n");
    git("add", "-A");
    git("commit", "--no-gpg-sign", "-m", "current migrations");
    const workspace = discoverGitWorkspace(directory);
    const pin = { root: directory, revision, path: baseline.path, sha256: baseline.contentHash };
    const boundInputs = admitHistoricalPostgresBaseline(workspace, JSON.stringify(pin));
    const discoveryOptions = {
      ...options(directory), revision: workspace.identity.revision, allowDeterministicPartial: true
    };
    const discovery = discoverSupabaseProjects(boundInputs, discoveryOptions);
    const project = discovery.projects[0]!;
    expect(project.migrations[0]).toMatchObject({ path: baseline.path, historicalRevision: revision });
    const result = reduceSupabaseSourceIntent({
      project, workspaceInputs: boundInputs, root: directory,
      context: {
        kind: "workspace", projectId: workspace.identity.projectId, worktreeId: workspace.identity.worktreeId,
        revision: workspace.identity.revision, overlayId: workspace.identity.overlayId, profiles: ["node:test"]
      },
      generatedAt: discoveryOptions.validFrom
    });
    expect(result.catalog?.objects.some((item) => item.identity.name === "session_lookup")).toBe(true);
    expect(result.catalog?.objects.flatMap((item) => item.evidence)
      .some((item) => item.detail?.includes(revision))).toBe(true);
    expect(result.catalog).toBeDefined();
    const catalogs = [result.catalog!];
    const graph = new AtlasEngine().index(directory, ["node:test"], "full",
      analysisContextIdForDatabaseCatalogs(catalogs), catalogs).graph;
    expect(graph.edges.some((edge) => edge.evidence.some((item) =>
      item.sourceRevision === revision && item.sourceContentHash === baseline.contentHash
    ))).toBe(true);
    const wrongHash = admitHistoricalPostgresBaseline(workspace, JSON.stringify({
      ...pin, sha256: "f".repeat(64)
    }));
    expect(discoverSupabaseProjects(wrongHash, discoveryOptions).projects[0]?.postgresIssues)
      .toContainEqual(expect.objectContaining({
        location: expect.objectContaining({ path: baseline.path }), code: "content_changed"
      }));
  });

  it("projects safe config fields and orders a stable migration set", () => {
    const workspaceRoot = root();
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      [
        'project_id = "atlas-test"',
        "[api]",
        "enabled = true",
        'schemas = ["storage", "public", "public"]',
        "[db]",
        "major_version = 15",
        "[db.migrations]",
        'schema_paths = ["./schemas/base.sql", "./schemas/*.sql"]',
        "[auth.external.github]",
        'secret = "env(GITHUB_SECRET)"'
      ].join("\n")
    );
    const first = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_create_accounts.sql",
      "CREATE TABLE public.accounts(id bigint);"
    );
    const second = input(
      workspaceRoot,
      "supabase/migrations/20260728100000_enable_rls.sql",
      "ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;"
    );

    const reversed = discoverSupabaseProjects(
      [second, config, first],
      options(workspaceRoot)
    );
    const ordered = discoverSupabaseProjects(
      [config, first, second],
      options(workspaceRoot)
    );
    const project = reversed.projects[0];

    expect(reversed).toEqual(ordered);
    expect(project?.rootPath).toBe("supabase");
    expect(project?.complete).toBe(true);
    expect(project?.config).toMatchObject({
      path: "supabase/config.toml",
      databaseMajorVersion: 15,
      apiEnabled: true,
      configuredApiSchemas: ["public", "storage"],
      declarativeSchemaPathCount: 2,
      environmentReferenceCount: 1,
      quarantinedLiteralCount: 0
    });
    expect(project?.config?.projectIdFingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(project?.migrations.map((migration) => [
      migration.ordinal,
      migration.version,
      migration.name
    ])).toEqual([
      [1, "20260728090000", "create_accounts"],
      [2, "20260728100000", "enable_rls"]
    ]);
    expect(project?.migrationSetHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(project?.migrationSetStatus).toBe("static_snapshot_verified");
    expect(project?.driftStatus).toBe("not_checked");
    const serialized = JSON.stringify(reversed);
    expect(serialized).not.toContain("CREATE TABLE");
    expect(serialized).not.toContain("atlas-test");
    expect(serialized).not.toContain("GITHUB_SECRET");
  });

  it("excludes rollbacks, verification, and the WBS runner from canonical forward history", () => {
    const workspaceRoot = root();
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      'project_id = "forward-history-fixture"\n'
    );
    const forward = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_create_items.sql",
      "CREATE TABLE public.items(id bigint);"
    );
    const rollback = input(
      workspaceRoot,
      "supabase/migrations/20260728100000_create_items_rollback.sql",
      "DROP TABLE public.items;"
    );
    const verification = input(
      workspaceRoot,
      "supabase/migrations/20260728110000_create_items_verify.sql",
      "SELECT 1;"
    );
    const runner = input(
      workspaceRoot,
      "supabase/migrations/RUN_ALL_WBS_MIGRATIONS.sql",
      "CREATE TABLE public.runner_only(id bigint);"
    );
    const versioned = input(
      workspaceRoot,
      "supabase/migrations/20260728120000_run_all_wbs_migrations.sql",
      "CREATE TABLE public.versioned_items(id bigint);"
    );

    const result = discoverSupabaseProjects(
      [verification, config, rollback, forward, runner, versioned],
      options(workspaceRoot)
    );
    const project = result.projects[0];

    expect(project?.migrations.map((migration) => migration.path)).toEqual([
      forward.path, versioned.path
    ]);
    expect(project?.postgresIssues).toEqual([]);
    expect(project?.issues.filter((entry) =>
      entry.code === "non_forward_migration_artifact"
    )).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: rollback.path, severity: "warning" }),
      expect.objectContaining({ path: verification.path, severity: "warning" }),
      expect.objectContaining({ path: runner.path, severity: "warning" })
    ]));
    expect(project?.migrationSetStatus).toBe("candidate");
    expect(project?.complete).toBe(false);
    expect(JSON.stringify(project)).not.toContain("DROP TABLE");
    expect(JSON.stringify(project)).not.toContain("SELECT 1");
    expect(JSON.stringify(project)).not.toContain("runner_only");
  });

  it("fails closed on duplicate, malformed and impossible migration versions", () => {
    const workspaceRoot = root();
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      'project_id = "version-fixture"\n'
    );
    const duplicateA = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_first.sql",
      "CREATE TABLE public.first_table(id bigint);"
    );
    const duplicateB = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_second.sql",
      "CREATE TABLE public.second_table(id bigint);"
    );
    const impossible = input(
      workspaceRoot,
      "supabase/migrations/20260230000000_impossible.sql",
      "CREATE TABLE public.impossible(id bigint);"
    );
    const malformed = input(
      workspaceRoot,
      "supabase/migrations/20260728090100.SQL",
      "CREATE TABLE public.malformed(id bigint);"
    );
    const legacy = input(
      workspaceRoot,
      "supabase/migrations/001_legacy.sql",
      "CREATE TABLE public.legacy(id bigint);"
    );

    const result = discoverSupabaseProjects(
      [config, malformed, duplicateB, legacy, impossible, duplicateA],
      options(workspaceRoot)
    );
    const project = result.projects[0];
    const codes = project?.issues.map((entry) => entry.code);

    expect(project?.complete).toBe(false);
    expect(project?.migrationSetStatus).toBe("candidate");
    expect(codes).toEqual(expect.arrayContaining([
      "duplicate_migration_version",
      "invalid_migration_filename",
      "invalid_migration_timestamp",
      "noncanonical_migration_version"
    ]));
    expect(project?.migrations.map((migration) => migration.version)).toEqual([
      "001",
      "20260230000000",
      "20260728090000",
      "20260728090000"
    ]);
  });

  it("isolates nested projects and ignores unrelated migration roots", () => {
    const workspaceRoot = root();
    const webConfig = input(
      workspaceRoot,
      "apps/web/supabase/config.toml",
      'project_id = "web"\n'
    );
    const webMigration = input(
      workspaceRoot,
      "apps/web/supabase/migrations/20260728090000_web.sql",
      "CREATE TABLE public.web_table(id bigint);"
    );
    const adminConfig = input(
      workspaceRoot,
      "apps/admin/supabase/config.toml",
      'project_id = "admin"\n'
    );
    const adminMigration = input(
      workspaceRoot,
      "apps/admin/supabase/migrations/20260728090000_admin.sql",
      "CREATE TABLE public.admin_table(id bigint);"
    );
    const unrelated = input(
      workspaceRoot,
      "migrations/20260728090000_unrelated.sql",
      "CREATE TABLE unrelated(id bigint);"
    );

    const result = discoverSupabaseProjects(
      [unrelated, webMigration, adminConfig, webConfig, adminMigration],
      options(workspaceRoot)
    );

    expect(result.complete).toBe(true);
    expect(result.projects.map((project) => project.rootPath)).toEqual([
      "apps/admin/supabase",
      "apps/web/supabase"
    ]);
    expect(result.projects.every(
      (project) => project.migrations.length === 1
    )).toBe(true);
    expect(JSON.stringify(result)).not.toContain("unrelated");
  });

  it("distinguishes omitted from explicitly empty API schema intent", () => {
    const workspaceRoot = root();
    const omitted = input(
      workspaceRoot,
      "apps/omitted/supabase/config.toml",
      'project_id = "omitted"\n'
    );
    const explicit = input(
      workspaceRoot,
      "apps/explicit/supabase/config.toml",
      'project_id = "explicit"\n[api]\nschemas = []\n'
    );

    const result = discoverSupabaseProjects(
      [omitted, explicit],
      options(workspaceRoot)
    );
    const byRoot = new Map(
      result.projects.map((project) => [project.rootPath, project])
    );

    expect(
      byRoot.get("apps/omitted/supabase")?.config?.apiSchemasConfigured
    ).toBe(false);
    expect(
      byRoot.get("apps/explicit/supabase")?.config?.apiSchemasConfigured
    ).toBe(true);
    expect(
      byRoot.get("apps/explicit/supabase")?.config?.configuredApiSchemas
    ).toEqual([]);
  });

  it("keeps migration analysis visible when config is missing", () => {
    const workspaceRoot = root();
    const migration = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_without_config.sql",
      "CREATE TABLE public.without_config(id bigint);"
    );

    const result = discoverSupabaseProjects(
      [migration],
      options(workspaceRoot)
    );

    expect(result.complete).toBe(false);
    expect(result.projects[0]?.config).toBeUndefined();
    expect(result.projects[0]?.migrations[0]?.analysis?.complete).toBe(true);
    expect(result.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "config_missing"
    );
  });

  it("admits legacy migration names deterministically only in partial mode", () => {
    const workspaceRoot = root();
    const first = input(
      workspaceRoot,
      "supabase/migrations/005b_patch.sql",
      "CREATE TABLE public.patch(id bigint);"
    );
    const second = input(
      workspaceRoot,
      "supabase/migrations/005_other.sql",
      "CREATE TABLE public.other(id bigint);"
    );

    const strict = discoverSupabaseProjects(
      [first, second],
      options(workspaceRoot)
    );
    const partial = discoverSupabaseProjects(
      [second, first],
      { ...options(workspaceRoot), allowDeterministicPartial: true }
    );

    expect(strict.projects[0]?.migrations.map((item) => item.path)).toEqual([
      second.path
    ]);
    expect(partial.projects[0]?.migrations.map((item) => item.path)).toEqual([
      first.path,
      second.path
    ]);
    expect(partial.projects[0]?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "config_missing", severity: "warning" }),
      expect.objectContaining({
        code: "invalid_migration_filename",
        severity: "warning"
      })
    ]));
    expect(partial.complete).toBe(false);
  });

  it("keeps legacy and deleted migrations conservative", () => {
    const workspaceRoot = root();
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      'project_id = "conservative"\n'
    );
    const legacy = input(
      workspaceRoot,
      "supabase/migrations/001_legacy.sql",
      "CREATE TABLE public.legacy(id bigint);"
    );
    const deleted = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_deleted.sql",
      "",
      "deleted"
    );

    const result = discoverSupabaseProjects(
      [deleted, legacy, config],
      options(workspaceRoot)
    );

    expect(result.complete).toBe(false);
    expect(result.projects[0]?.migrations).toHaveLength(1);
    expect(result.projects[0]?.migrations[0]).toMatchObject({
      ordinal: 1,
      version: "001",
      name: "legacy"
    });
    expect(result.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "noncanonical_migration_version"
    );
    expect(result.projects[0]?.postgresIssues.map((entry) => entry.code))
      .toContain("deleted_migration");
  });

  it("enforces project and config bounds with sanitized diagnostics", () => {
    const workspaceRoot = root();
    const first = input(
      workspaceRoot,
      "apps/first/supabase/config.toml",
      'project_id = "first"\n[api]\nenabled = true\n'
    );
    const second = input(
      workspaceRoot,
      "apps/second/supabase/config.toml",
      'project_id = "second"\n'
    );
    const limited = discoverSupabaseProjects(
      [second, first],
      { ...options(workspaceRoot), maxProjects: 1 }
    );
    const invalid = discoverSupabaseProjects(
      [first],
      { ...options(workspaceRoot), maxConfigBytes: -1 }
    );
    const entryLimited = discoverSupabaseProjects(
      [first],
      { ...options(workspaceRoot), maxConfigEntries: 1 }
    );
    const inputLimited = discoverSupabaseProjects(
      [first, second],
      { ...options(workspaceRoot), maxInputs: 1 }
    );
    const migrationA = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_a.sql",
      "CREATE TABLE public.a(id bigint);"
    );
    const migrationB = input(
      workspaceRoot,
      "supabase/migrations/20260728100000_b.sql",
      "CREATE TABLE public.b(id bigint);"
    );
    const rootConfig = input(
      workspaceRoot,
      "supabase/config.toml",
      'project_id = "bounded"\n'
    );
    const migrationLimited = discoverSupabaseProjects(
      [migrationB, rootConfig, migrationA],
      { ...options(workspaceRoot), maxMigrationCandidates: 1 }
    );

    expect(limited.complete).toBe(false);
    expect(limited.projects).toHaveLength(1);
    expect(limited.issues[0]?.code).toBe("project_limit");
    expect(invalid.complete).toBe(false);
    expect(invalid.projects[0]?.issues[0]?.code).toBe("invalid_limit");
    expect(entryLimited.complete).toBe(false);
    expect(entryLimited.projects[0]?.config?.configuredApiSchemas).toEqual([]);
    expect(entryLimited.projects[0]?.issues.map((entry) => entry.code))
      .toContain("config_entry_limit");
    expect(inputLimited.complete).toBe(false);
    expect(inputLimited.projects).toEqual([]);
    expect(inputLimited.issues[0]?.code).toBe("input_limit");
    expect(migrationLimited.complete).toBe(false);
    expect(migrationLimited.projects[0]?.migrations).toHaveLength(1);
    expect(migrationLimited.projects[0]?.issues.map((entry) => entry.code))
      .toContain("migration_limit");
  });

  it("rejects unsafe paths and quarantines collisions deterministically", () => {
    const workspaceRoot = root();
    const safeConfig = input(
      workspaceRoot,
      "supabase/config.toml",
      'project_id = "safe"\n'
    );
    const unsafe = {
      ...safeConfig,
      path: "../supabase/config.toml"
    };
    const unsafeResult = discoverSupabaseProjects(
      [unsafe],
      options(workspaceRoot)
    );

    expect(unsafeResult.complete).toBe(false);
    expect(unsafeResult.projects).toEqual([]);
    expect(unsafeResult.issues.map((entry) => entry.code)).toContain(
      "unexpected_supabase_input"
    );

    const upper = {
      ...safeConfig,
      path: "Supabase/config.toml",
      contentHash: hash("upper")
    };
    const lower = {
      ...safeConfig,
      path: "supabase/config.toml",
      contentHash: hash("lower")
    };
    const first = discoverSupabaseProjects(
      [upper, lower],
      options(workspaceRoot)
    );
    const reversed = discoverSupabaseProjects(
      [lower, upper],
      options(workspaceRoot)
    );

    expect(first).toEqual(reversed);
    expect(first.complete).toBe(false);
    expect(first.projects).toHaveLength(1);
    expect(first.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "duplicate_migration_path"
    );
    expect(first.projects[0]?.config).toBeUndefined();
  });

  it("quarantines TOML parser details and credential-like literals", () => {
    const workspaceRoot = root();
    const canary = "ATLAS_SECRET_CANARY_config_password";
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      [
        "[api]",
        `schemas = ["${canary}"]`,
        "[db.migrations]",
        `schema_paths = ["./schemas/${canary}.sql"]`,
        "[auth.external.github]",
        `secret = "${canary}"`
      ].join("\n")
    );
    const migration = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_safe.sql",
      "CREATE TABLE public.safe_table(id bigint);"
    );

    const literal = discoverSupabaseProjects(
      [config, migration],
      options(workspaceRoot)
    );
    const serialized = JSON.stringify(literal);

    expect(literal.complete).toBe(false);
    expect(literal.projects[0]?.config).not.toHaveProperty("contentHash");
    expect(literal.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "config_secret_literal"
    );
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(config.contentHash);

    writeFileSync(
      config.absolutePath,
      `valid = true\nbroken = [\nsecret = "${canary}"`,
      "utf8"
    );
    const malformedInput = {
      ...config,
      contentHash: hash(
        `valid = true\nbroken = [\nsecret = "${canary}"`
      )
    };
    const malformed = discoverSupabaseProjects(
      [malformedInput, migration],
      options(workspaceRoot)
    );

    expect(malformed.complete).toBe(false);
    expect(malformed.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "config_invalid"
    );
    expect(JSON.stringify(malformed)).not.toContain(canary);
  });

});
