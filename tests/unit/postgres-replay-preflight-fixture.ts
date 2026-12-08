import {
  createDatabaseReplayManifest,
  type DatabaseAdapterIdentity,
  type DatabaseReplayManifest,
  type DatabaseReplayManifestInput
} from "../../src/core/database/index.js";
import { sha256 } from "../../src/core/infrastructure/hash.js";
import {
  postgresqlDatabaseAdapter,
  type PostgresReplayPreflightSource
} from "../../src/adapters/database/index.js";
import {
  scanPostgresSqlStatements
} from "../../src/adapters/database/postgresql/postgres-sql-statement-scanner.js";

const runtimeDigest = "a".repeat(64);
const settingDigest = "b".repeat(64);

export interface ReplayFixture {
  readonly manifest: DatabaseReplayManifest;
  readonly sources: readonly PostgresReplayPreflightSource[];
}

interface ReplayFixtureOptions {
  readonly adapter?: DatabaseAdapterIdentity;
  readonly engineVersion?: string;
  readonly statementFingerprints?: readonly (readonly string[])[];
}

export function replayFixture(
  sql: string,
  options?: ReplayFixtureOptions
): ReplayFixture;
export function replayFixture(
  sources: readonly PostgresReplayPreflightSource[],
  options?: ReplayFixtureOptions
): ReplayFixture;
export function replayFixture(
  input: string | readonly PostgresReplayPreflightSource[],
  options: ReplayFixtureOptions = {}
): ReplayFixture {
  const sources = typeof input === "string"
    ? [{ path: "migrations/001.sql", sql: input }]
    : [...input];
  const migrations = sources.map((source, index) => ({
    ordinal: index + 1,
    path: source.path,
    contentHash: sha256(source.sql),
    sizeBytes: Buffer.byteLength(source.sql, "utf8"),
    statementFingerprints:
      options.statementFingerprints?.[index] ??
      scanPostgresSqlStatements(source.sql, source.path, 50_000).statements.map(
        (statement) => sha256(statement.source)
      )
  }));
  const manifestInput: DatabaseReplayManifestInput = {
    authorization: "explicit_replay",
    workspace: {
      kind: "workspace",
      projectId: "project",
      revision: "revision",
      worktreeId: "worktree",
      overlayId: "overlay",
      profiles: ["node:test"]
    },
    targetId: "postgres-test",
    adapter: options.adapter ?? postgresqlDatabaseAdapter.identity,
    operation: {
      operationId: "impact-atlas.database.postgresql.replay",
      operationVersion: "0.1.0"
    },
    provider: {
      providerId: "impact-atlas.replay.postgresql.fixture",
      providerVersion: "0.1.0"
    },
    runtime: {
      immutableReference: `postgres@sha256:${runtimeDigest}`,
      sha256Digest: runtimeDigest
    },
    engine: {
      version: options.engineVersion ?? "17.5",
      locale: "C",
      collation: "C",
      encoding: "UTF8",
      timezone: "UTC",
      settings: [{ name: "search_path", valueHash: settingDigest }],
      extensions: []
    },
    migrations,
    isolation: {
      network: "none",
      hostEnvironment: "empty_allowlist",
      inputs: "copied_read_only",
      containerSocket: "absent",
      hostDatabaseAccess: "none",
      privileges: "unprivileged",
      filesystem: "ephemeral"
    },
    limits: {
      cpuTimeMs: 60_000,
      memoryBytes: 512 * 1024 * 1024,
      processCount: 64,
      diskBytes: 2 * 1024 * 1024 * 1024,
      statementTimeoutMs: 30_000,
      startupTimeoutMs: 60_000,
      wallClockTimeoutMs: 300_000
    }
  };
  return {
    manifest: createDatabaseReplayManifest(manifestInput),
    sources
  };
}
