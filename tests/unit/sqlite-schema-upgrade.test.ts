import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { sqliteMigrations } from "../../src/adapters/sqlite/migrations.js";
import { SqliteAtlasStore } from "../../src/adapters/sqlite/sqlite-atlas-store.js";
import {
  AtlasEngine,
  semanticGraphSignature
} from "../../src/core/index.js";
import { sha256 } from "../../src/core/infrastructure/hash.js";

const temporaryDirectories: string[] = [];

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-v1-repo-"));
  const state = mkdtempSync(path.join(tmpdir(), "atlas-v1-state-"));
  temporaryDirectories.push(root, state);
  mkdirSync(path.join(root, "src"));
  writeFileSync(
    path.join(root, "src", "a.ts"),
    "export const a = 1;\n",
    "utf8"
  );
  for (const args of [
    ["init"],
    ["config", "user.email", "atlas@example.test"],
    ["config", "user.name", "Impact Atlas Tests"],
    ["add", "."],
    ["commit", "-m", "fixture"]
  ]) {
    execFileSync("git", args, { cwd: root, stdio: "ignore" });
  }
  return { root, databasePath: path.join(state, "atlas.sqlite") };
}

function createLegacyDatabase(
  databasePath: string,
  index: ReturnType<AtlasEngine["index"]>,
  version: 1 | 2 | 3
): void {
  const first = sqliteMigrations[0];
  if (first === undefined) {
    throw new Error("SQLite migration v1 is missing.");
  }
  const raw = new DatabaseSync(databasePath);
  raw.exec(first.sql);
  raw.prepare(
    `INSERT INTO schema_migrations(version, description, applied_at)
     VALUES (?, ?, ?)`
  ).run(first.version, first.description, new Date(0).toISOString());
  const {
    analysisContextId: _analysisContextId,
    ...legacyScope
  } = index.scope;
  raw.prepare(
    `INSERT INTO generations(
       snapshot_id, project_id, worktree_id, revision, overlay_id,
       profiles_key, metadata_json, semantic_hash, entity_count,
       edge_count, published_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    index.graph.snapshotId,
    index.scope.projectId,
    index.scope.worktreeId,
    index.scope.revision,
    index.scope.overlayId,
    JSON.stringify(index.scope.profiles),
    JSON.stringify({
      scope: legacyScope,
      completeness: index.completeness,
      profiles: index.profiles,
      workspace: index.workspace,
      statistics: index.statistics
    }),
    sha256(semanticGraphSignature(index.graph)),
    index.graph.entities.length,
    index.graph.edges.length,
    new Date(0).toISOString()
  );
  const entityInsert = raw.prepare(
    `INSERT INTO generation_entities(
       snapshot_id, ordinal, entity_id, entity_json
     ) VALUES (?, ?, ?, ?)`
  );
  index.graph.entities.forEach((entity, ordinal) => {
    entityInsert.run(
      index.graph.snapshotId,
      ordinal,
      entity.id,
      JSON.stringify(entity)
    );
  });
  const edgeInsert = raw.prepare(
    `INSERT INTO generation_edges(
       snapshot_id, ordinal, edge_id, edge_json
     ) VALUES (?, ?, ?, ?)`
  );
  index.graph.edges.forEach((edge, ordinal) => {
    edgeInsert.run(
      index.graph.snapshotId,
      ordinal,
      edge.id,
      JSON.stringify(edge)
    );
  });
  raw.prepare(
    `INSERT INTO current_generations(
       project_id, worktree_id, profiles_key, snapshot_id
     ) VALUES (?, ?, ?, ?)`
  ).run(
    index.scope.projectId,
    index.scope.worktreeId,
    JSON.stringify(index.scope.profiles),
    index.graph.snapshotId
  );
  for (const migration of sqliteMigrations.slice(1, version)) {
    raw.exec(migration.sql);
    raw.prepare(
      `INSERT INTO schema_migrations(version, description, applied_at)
       VALUES (?, ?, ?)`
    ).run(
      migration.version,
      migration.description,
      new Date(migration.version).toISOString()
    );
  }
  raw.exec(`PRAGMA user_version = ${version}`);
  raw.close();
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("SQLite generation schema upgrade", () => {
  it.each([1, 2, 3] as const)(
    "reads a real schema-v%s fixture without migration or backfill",
    (version) => {
      const { root, databasePath } = fixture();
      const index = new AtlasEngine().index(root, ["node:test"], "full");
      createLegacyDatabase(databasePath, index, version);

      const reader = new SqliteAtlasStore(databasePath, { readOnly: true });
      expect(reader.getSchemaVersion()).toBe(version);
      expect(reader.readCurrentGeneration({
        projectId: index.scope.projectId,
        worktreeId: index.scope.worktreeId,
        canonicalRoot: index.workspace.identity.root,
        profiles: index.scope.profiles
      })?.graph.snapshotId).toBe(index.graph.snapshotId);
      expect(reader.readReportProjection(index.graph.snapshotId)).toEqual({
        state: "absent",
        reasonCode: "REPORT_PROJECTION_MISSING",
        reindexRequired: true,
        requestedProjectionVersion: "public-report-source-v1",
        availableProjectionVersions: [],
        availableProjectionVersionsTruncated: false
      });
      reader.close();

      const raw = new DatabaseSync(databasePath, { readOnly: true });
      expect(raw.prepare(
        `SELECT 1 AS found FROM sqlite_master
         WHERE type = 'table'
           AND name = 'generation_report_projections'`
      ).get()).toBeUndefined();
      raw.close();
    }
  );

  it("migrates v3 through the current schema without projection backfill", () => {
    const { root, databasePath } = fixture();
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    createLegacyDatabase(databasePath, index, 3);

    const writer = new SqliteAtlasStore(databasePath);
    expect(writer.getSchemaVersion()).toBe(8);
    expect(writer.readGeneration(index.graph.snapshotId)).toBeDefined();
    expect(writer.readReportProjection(index.graph.snapshotId).state).toBe(
      "absent"
    );
    writer.close();

    const raw = new DatabaseSync(databasePath, { readOnly: true });
    expect(raw.prepare(
      "SELECT COUNT(*) AS count FROM generation_report_projections"
    ).get()).toEqual({ count: 0 });
    expect(raw.prepare(
      "SELECT MAX(version) AS version FROM schema_migrations"
    ).get()).toEqual({ version: 8 });
    raw.close();
  });

  it("rolls back a failed v4 migration and closes the failed writer", () => {
    const { root, databasePath } = fixture();
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    createLegacyDatabase(databasePath, index, 3);
    const raw = new DatabaseSync(databasePath);
    raw.exec(`
      CREATE TRIGGER generation_report_projections_immutable_update
      BEFORE UPDATE ON project_locks
      BEGIN
        SELECT 1;
      END;
    `);
    raw.close();

    expect(() => new SqliteAtlasStore(databasePath)).toThrow(/trigger/i);

    const inspected = new DatabaseSync(databasePath, { readOnly: true });
    expect(inspected.prepare(
      "SELECT MAX(version) AS version FROM schema_migrations"
    ).get()).toEqual({ version: 3 });
    expect(inspected.prepare("PRAGMA user_version").get()).toEqual({
      user_version: 3
    });
    expect(inspected.prepare(
      `SELECT 1 AS found FROM sqlite_master
       WHERE type = 'table'
         AND name = 'generation_report_projections'`
    ).get()).toBeUndefined();
    inspected.close();
  });

  it("upgrades real v1 metadata and protects context pointers", () => {
    const { root, databasePath } = fixture();
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const {
      analysisContextId: _analysisContextId,
      ...legacyScope
    } = index.scope;
    const migration = sqliteMigrations[0];
    if (migration === undefined) {
      throw new Error("SQLite migration v1 is missing.");
    }
    const raw = new DatabaseSync(databasePath);
    raw.exec(migration.sql);
    raw.prepare(
      `INSERT INTO schema_migrations(version, description, applied_at)
       VALUES (1, ?, ?)`
    ).run(migration.description, new Date(0).toISOString());
    raw.prepare(
      `INSERT INTO generations(
         snapshot_id, project_id, worktree_id, revision, overlay_id,
         profiles_key, metadata_json, semantic_hash, entity_count,
         edge_count, published_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      index.graph.snapshotId,
      index.scope.projectId,
      index.scope.worktreeId,
      index.scope.revision,
      index.scope.overlayId,
      JSON.stringify(index.scope.profiles),
      JSON.stringify({
        scope: legacyScope,
        completeness: index.completeness,
        profiles: index.profiles,
        workspace: index.workspace,
        statistics: index.statistics
      }),
      sha256(semanticGraphSignature(index.graph)),
      index.graph.entities.length,
      index.graph.edges.length,
      new Date(0).toISOString()
    );
    const entityInsert = raw.prepare(
      `INSERT INTO generation_entities(
         snapshot_id, ordinal, entity_id, entity_json
       ) VALUES (?, ?, ?, ?)`
    );
    index.graph.entities.forEach((entity, ordinal) => {
      entityInsert.run(
        index.graph.snapshotId,
        ordinal,
        entity.id,
        JSON.stringify(entity)
      );
    });
    const edgeInsert = raw.prepare(
      `INSERT INTO generation_edges(
         snapshot_id, ordinal, edge_id, edge_json
       ) VALUES (?, ?, ?, ?)`
    );
    index.graph.edges.forEach((edge, ordinal) => {
      edgeInsert.run(
        index.graph.snapshotId,
        ordinal,
        edge.id,
        JSON.stringify(edge)
      );
    });
    raw.prepare(
      `INSERT INTO current_generations(
         project_id, worktree_id, profiles_key, snapshot_id
       ) VALUES (?, ?, ?, ?)`
    ).run(
      index.scope.projectId,
      index.scope.worktreeId,
      JSON.stringify(index.scope.profiles),
      index.graph.snapshotId
    );
    raw.close();

    const legacyReader = new SqliteAtlasStore(databasePath, {
      readOnly: true
    });
    const legacyLookup = {
      projectId: index.scope.projectId,
      worktreeId: index.scope.worktreeId,
      canonicalRoot: index.workspace.identity.root,
      profiles: index.scope.profiles
    };
    expect(legacyReader.getSchemaVersion()).toBe(1);
    expect(
      legacyReader.readCurrentGeneration(legacyLookup)?.graph.snapshotId
    ).toBe(index.graph.snapshotId);
    legacyReader.close();

    const upgraded = new SqliteAtlasStore(databasePath);
    const lookup = {
      ...legacyLookup
    };
    expect(upgraded.getSchemaVersion()).toBe(8);
    expect(
      upgraded.readCurrentGeneration(lookup)?.scope.analysisContextId
    ).toBeUndefined();
    expect(upgraded.acquireProjectLock(
      index.scope.projectId,
      "upgrade-writer",
      30_000
    )).toBe(true);
    expect(() =>
      upgraded.publishGeneration(index, "upgrade-writer")
    ).toThrow(/different relation diagnostic availability/u);
    upgraded.releaseProjectLock(index.scope.projectId, "upgrade-writer");
    expect(
      upgraded.readCurrentGeneration(lookup)?.relationDiagnosticAvailability
    ).toEqual({ state: "diagnostics_not_available_legacy" });

    const corrupt = new DatabaseSync(databasePath);
    expect(() =>
      corrupt.prepare(
        `UPDATE current_generations
         SET analysis_context_id = 'different-context'`
      ).run()
    ).toThrow("generation identity mismatch");
    corrupt.close();
    upgraded.close();
  });
});
