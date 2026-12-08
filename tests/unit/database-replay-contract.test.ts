import { describe, expect, it } from "vitest";

import {
  createDatabaseReplayManifest,
  type DatabaseReplayManifestInput
} from "../../src/core/database/index.js";

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);

function input(): DatabaseReplayManifestInput {
  return {
    authorization: "explicit_replay",
    workspace: {
      kind: "workspace",
      projectId: "project",
      revision: "revision",
      worktreeId: "worktree",
      overlayId: "overlay",
      profiles: ["node:test", "node:development"]
    },
    targetId: "primary",
    adapter: {
      adapterId: "impact-atlas.database.fixture",
      adapterVersion: "1.0.0",
      family: "fixture",
      dialect: "fixture"
    },
    operation: {
      operationId: "impact-atlas.database.fixture.replay",
      operationVersion: "1.0.0"
    },
    provider: {
      providerId: "impact-atlas.replay.fixture",
      providerVersion: "1.0.0"
    },
    runtime: {
      immutableReference: `fixture-engine@sha256:${hashA}`,
      sha256Digest: hashA
    },
    engine: {
      version: "17.2",
      locale: "C",
      collation: "C",
      encoding: "UTF8",
      timezone: "UTC",
      settings: [
        { name: "statement_timeout", valueHash: hashA },
        { name: "search_path", valueHash: hashB }
      ],
      extensions: [
        { name: "uuid", version: "1.1" },
        { name: "crypto", version: "2.0" }
      ]
    },
    migrations: [{
      ordinal: 1,
      path: "migrations/001.sql",
      contentHash: hashA,
      sizeBytes: 128,
      statementFingerprints: [hashB]
    }],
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
}

describe("database replay contract", () => {
  it("creates a canonical immutable identity without timestamps or SQL", () => {
    const firstInput = input();
    const secondBase = input();
    const secondInput: DatabaseReplayManifestInput = {
      ...secondBase,
      workspace: {
        ...secondBase.workspace,
        profiles: [...secondBase.workspace.profiles].reverse()
      },
      engine: {
        ...secondBase.engine,
        settings: [...secondBase.engine.settings].reverse(),
        extensions: [...secondBase.engine.extensions].reverse()
      }
    };

    const first = createDatabaseReplayManifest(firstInput);
    const second = createDatabaseReplayManifest(secondInput);

    expect(second.manifestId).toBe(first.manifestId);
    expect(first.formatVersion).toBe(1);
    expect(first.workspace.profiles).toEqual([
      "node:development",
      "node:test"
    ]);
    expect(first.engine.settings.map((item) => item.name)).toEqual([
      "search_path",
      "statement_timeout"
    ]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.migrations)).toBe(true);
    expect(JSON.stringify(first)).not.toMatch(
      /createdAt|generatedAt|rawSql|connectionString|credential/iu
    );
  });

  it("binds migration order, content, runtime, engine and isolation", () => {
    const baseline = createDatabaseReplayManifest(input());
    const changedBase = input();
    const changed: DatabaseReplayManifestInput = {
      ...changedBase,
      migrations: [{
        ...changedBase.migrations[0]!,
        contentHash: hashB
      }]
    };
    const changedRuntimeBase = input();
    const changedRuntime: DatabaseReplayManifestInput = {
      ...changedRuntimeBase,
      runtime: {
        immutableReference: `fixture-engine@sha256:${hashB}`,
        sha256Digest: hashB
      }
    };
    const changedLimitBase = input();
    const changedLimit: DatabaseReplayManifestInput = {
      ...changedLimitBase,
      limits: {
        ...changedLimitBase.limits,
        statementTimeoutMs: 29_999
      }
    };

    expect(createDatabaseReplayManifest(changed).manifestId)
      .not.toBe(baseline.manifestId);
    expect(createDatabaseReplayManifest(changedRuntime).manifestId)
      .not.toBe(baseline.manifestId);
    expect(createDatabaseReplayManifest(changedLimit).manifestId)
      .not.toBe(baseline.manifestId);
  });

  it("rejects implicit authorization, unsafe paths and invalid hashes", () => {
    expect(() => createDatabaseReplayManifest({
      ...input(),
      authorization: "implicit" as "explicit_replay"
    })).toThrow(/explicit authorization/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      migrations: [{
        ...input().migrations[0]!,
        path: "../outside.sql"
      }]
    })).toThrow(/workspace-relative/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      runtime: {
        ...input().runtime,
        sha256Digest: "not-a-digest"
      }
    })).toThrow(/SHA-256/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      runtime: {
        ...input().runtime,
        immutableReference: "postgres:latest"
      }
    })).toThrow(/exact SHA-256 digest/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      runtime: {
        immutableReference: `fixture-engine@sha256:${hashB}`,
        sha256Digest: hashA
      }
    })).toThrow(/exact SHA-256 digest/);
  });

  it("rejects weakened isolation, unbounded resources and bad ordering", () => {
    expect(() => createDatabaseReplayManifest({
      ...input(),
      isolation: {
        ...input().isolation,
        network: "host" as "none"
      }
    })).toThrow(/network/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      limits: {
        ...input().limits,
        processCount: 4_097
      }
    })).toThrow(/process count/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      limits: {
        ...input().limits,
        wallClockTimeoutMs: 10_000
      }
    })).toThrow(/wall-clock/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      migrations: [{
        ...input().migrations[0]!,
        ordinal: 2
      }]
    })).toThrow(/contiguous/);
  });

  it("rejects control characters, credential settings and hidden fields", () => {
    expect(() => createDatabaseReplayManifest({
      ...input(),
      targetId: "target\nsecret"
    })).toThrow(/invalid/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      engine: {
        ...input().engine,
        settings: [{ name: "postgres_password", valueHash: hashA }]
      }
    })).toThrow(/non-credential name/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      engine: {
        ...input().engine,
        settings: [{
          name: "search_path",
          value: "secret or SQL"
        } as unknown as DatabaseReplayManifestInput["engine"]["settings"][number]]
      }
    })).toThrow(/unsupported field/);
    expect(() => createDatabaseReplayManifest({
      ...input(),
      runtime: {
        ...input().runtime,
        rawSql: "SELECT secret FROM credentials"
      }
    } as DatabaseReplayManifestInput)).toThrow(/unsupported field/);
  });
});
