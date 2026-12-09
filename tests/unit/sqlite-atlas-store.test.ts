import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AtlasEngine,
  discoverGitWorkspace,
  LocalAtlasDaemon,
  semanticGraphSignature
} from "../../src/core/index.js";
import { SqliteAtlasStore } from "../../src/adapters/sqlite/sqlite-atlas-store.js";
import { isCompatibleBuiltInGeneration } from
  "../../src/adapters/database/built-in-generation-reuse.js";
import { runJsonlDaemon } from "../../src/adapters/daemon/jsonl-daemon.js";
import { normalizeAtlasMcpError } from "../../src/adapters/mcp/mcp-errors.js";
import {
  createRelationDiagnosticAccumulator,
  RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY
} from "../../src/core/application/relation-diagnostic-accumulator.js";
import {
  POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION,
  POSTGRES_PREDECESSOR_TAXONOMY_VERSION,
  RELATION_DIAGNOSTIC_BOUNDS
} from "../../src/core/domain/relation-diagnostics.js";
import {
  parseRelationDiagnosticMode
} from "../../src/core/application/relation-diagnostic-mode.js";
import {
  isCurrentTypeScriptExtractionCoverage
} from "../../src/core/application/typescript-extraction-identity.js";

const temporaryDirectories: string[] = [];

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function repository(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "impact-atlas-sqlite-repo-"));
  temporaryDirectories.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, "utf8");
  }
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

function databasePath(): string {
  const directory = mkdtempSync(
    path.join(tmpdir(), "impact-atlas-sqlite-state-")
  );
  temporaryDirectories.push(directory);
  return path.join(directory, "atlas.sqlite");
}

function lockAndPublish(
  store: SqliteAtlasStore,
  index: ReturnType<AtlasEngine["index"]>,
  owner = "test-writer"
): void {
  expect(
    store.acquireProjectLock(index.scope.projectId, owner, 30_000)
  ).toBe(true);
  try {
    store.publishGeneration(index, owner);
  } finally {
    store.releaseProjectLock(index.scope.projectId, owner);
  }
}

function makeGenerationLegacy(dbPath: string, snapshotId: string): void {
  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TRIGGER generations_immutable_update");
  const row = raw.prepare(
    "SELECT metadata_json FROM generations WHERE snapshot_id = ?"
  ).get(snapshotId) as { metadata_json: string };
  const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  delete metadata.relationDiagnostics;
  delete metadata.relationDiagnosticAvailability;
  raw.prepare(
    "UPDATE generations SET metadata_json = ? WHERE snapshot_id = ?"
  ).run(JSON.stringify(metadata), snapshotId);
  raw.exec(`
    CREATE TRIGGER generations_immutable_update
    BEFORE UPDATE ON generations
    BEGIN
      SELECT RAISE(ABORT, 'immutable generation');
    END;
  `);
  raw.close();
}

function makeGenerationDiagnosticsMalformed(
  dbPath: string,
  snapshotId: string
): void {
  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TRIGGER generations_immutable_update");
  const row = raw.prepare(
    "SELECT metadata_json FROM generations WHERE snapshot_id = ?"
  ).get(snapshotId) as { metadata_json: string };
  const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
  metadata.relationDiagnostics = { malformed: true };
  raw.prepare(
    "UPDATE generations SET metadata_json = ? WHERE snapshot_id = ?"
  ).run(JSON.stringify(metadata), snapshotId);
  raw.close();
}

function removePersistedTypeScriptSemanticIdentity(
  dbPath: string,
  snapshotId: string
): void {
  const raw = new DatabaseSync(dbPath);
  raw.exec("DROP TRIGGER generations_immutable_update");
  const row = raw.prepare(
    "SELECT metadata_json FROM generations WHERE snapshot_id = ?"
  ).get(snapshotId) as { metadata_json: string };
  const metadata = JSON.parse(row.metadata_json) as {
    scope: {
      extractors: Array<Record<string, unknown>>;
    };
  };
  const typescript = metadata.scope.extractors.find(
    (extractor) => extractor.extractorId === "typescript-ast"
  );
  if (typescript === undefined) {
    throw new Error("Persisted TypeScript extractor coverage is missing.");
  }
  delete typescript.semanticIdentity;
  raw.prepare(
    "UPDATE generations SET metadata_json = ? WHERE snapshot_id = ?"
  ).run(JSON.stringify(metadata), snapshotId);
  raw.exec(`
    CREATE TRIGGER generations_immutable_update
    BEFORE UPDATE ON generations
    BEGIN
      SELECT RAISE(ABORT, 'immutable generation');
    END;
  `);
  raw.close();
}

function legacyMetadataV2Reader(metadataJson: string): {
  readonly scope: Record<string, unknown>;
  readonly statistics: Record<string, unknown>;
} {
  const parsed = JSON.parse(metadataJson) as Record<string, unknown>;
  if (
    typeof parsed.scope !== "object" || parsed.scope === null ||
    typeof parsed.statistics !== "object" || parsed.statistics === null
  ) {
    throw new Error("Legacy metadata is invalid.");
  }
  return {
    scope: parsed.scope as Record<string, unknown>,
    statistics: parsed.statistics as Record<string, unknown>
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

describe("SqliteAtlasStore", () => {
  it("reuses one immutable generation load across repeated daemon queries", () => {
    const root = repository({
      "src/main.ts": "export function run(): string { return 'ok'; }\n"
    });
    const dbPath = databasePath();
    const writer = new SqliteAtlasStore(dbPath);
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(writer, index);
    writer.close();

    const reader = new SqliteAtlasStore(dbPath);
    const readGeneration = vi.spyOn(reader, "readGeneration");
    const daemon = new LocalAtlasDaemon(reader);
    const workspace = discoverGitWorkspace(root);
    try {
      const first = daemon.readLatestCurrentSnapshot(workspace, ["node:test"]);
      const second = daemon.readLatestCurrentSnapshot(workspace, ["node:test"]);

      expect(first?.graph).toBe(second?.graph);
      expect(readGeneration).toHaveBeenCalledTimes(1);
    } finally {
      reader.close();
    }
  });

  it("persists semantic identity and reads legacy coverage without reusing it", () => {
    const root = repository({
      "src/main.ts": "export function run(): string { return 'ok'; }\n"
    });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const currentCoverage = index.scope.extractors.find(
      (extractor) => extractor.extractorId === "typescript-ast"
    );
    expect(currentCoverage?.semanticIdentity).toMatch(
      /^typescript-extractor-schema:/u
    );
    lockAndPublish(store, index);

    const persisted = store.readGeneration(index.graph.snapshotId);
    const status = store.readGenerationStatus(index.graph.snapshotId);
    expect(status).toMatchObject({ snapshotId: index.graph.snapshotId, catalogGraphCurrent: true,
      scope: persisted?.scope, statistics: persisted?.statistics });
    expect(store.countGenerationEvidence(index.graph.snapshotId)).toBe(
      index.graph.edges.reduce((total, edge) => total + edge.evidence.length, 0)
    );
    const persistedCoverage = persisted?.scope.extractors.find(
      (extractor) => extractor.extractorId === "typescript-ast"
    );
    expect(persistedCoverage?.semanticIdentity).toBe(
      currentCoverage?.semanticIdentity
    );
    expect(isCurrentTypeScriptExtractionCoverage(
      persistedCoverage,
      index.workspace.corpusAdmission
    )).toBe(true);
    store.close();

    removePersistedTypeScriptSemanticIdentity(dbPath, index.graph.snapshotId);
    const legacyReader = new SqliteAtlasStore(dbPath, { readOnly: true });
    const legacy = legacyReader.readGeneration(index.graph.snapshotId);
    const legacyCoverage = legacy?.scope.extractors.find(
      (extractor) => extractor.extractorId === "typescript-ast"
    );
    expect(legacyCoverage).toBeDefined();
    expect(legacyCoverage?.semanticIdentity).toBeUndefined();
    expect(isCurrentTypeScriptExtractionCoverage(
      legacyCoverage,
      index.workspace.corpusAdmission
    )).toBe(false);
    legacyReader.close();
  });

  it("persists bounded diagnostics in schema 6 metadata and reuses exact identity", () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, index);
    lockAndPublish(store, index);

    const read = store.readGeneration(index.graph.snapshotId);
    expect(store.getSchemaVersion()).toBe(8);
    expect(read?.relationDiagnosticAvailability?.state).toBe("available");
    expect(read?.relationDiagnostics).toEqual(index.relationDiagnostics);
    expect(read?.relationDiagnostics?.summary.totalAttempts).toBe(
      read?.scope.unknownRelations
    );

    const raw = new DatabaseSync(dbPath);
    const tables = raw.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    ).all().map((row) => (row as { name: string }).name);
    expect(tables.some((name) => /relation.*diagnostic/iu.test(name))).toBe(false);
    const metadataRow = raw.prepare(
      "SELECT metadata_json FROM generations WHERE snapshot_id = ?"
    ).get(index.graph.snapshotId) as { metadata_json: string };
    const metadata = JSON.parse(metadataRow.metadata_json) as {
      relationDiagnostics: { byteCount: number; aggregateDigest: string };
    };
    expect(Buffer.byteLength(
      JSON.stringify(metadata.relationDiagnostics),
      "utf8"
    )).toBe(metadata.relationDiagnostics.byteCount);
    expect(metadata.relationDiagnostics.aggregateDigest).toBe(
      index.relationDiagnostics?.aggregateDigest
    );
    expect(
      legacyMetadataV2Reader(metadataRow.metadata_json).scope.unknownRelations
    ).toBe(index.scope.unknownRelations);
    raw.close();
    store.close();
  });

  it("reads missing diagnostics as legacy and rejects malformed present metadata", () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const legacyPath = databasePath();
    const legacyStore = new SqliteAtlasStore(legacyPath);
    const current = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(legacyStore, current);
    legacyStore.close();
    makeGenerationLegacy(legacyPath, current.graph.snapshotId);
    const legacyReader = new SqliteAtlasStore(legacyPath, { readOnly: true });
    const legacyRead = legacyReader.readGeneration(current.graph.snapshotId);
    expect(legacyRead?.relationDiagnostics).toBeUndefined();
    expect(legacyRead?.relationDiagnosticAvailability).toEqual({
      state: "diagnostics_not_available_legacy"
    });
    legacyReader.close();

    const malformedPath = databasePath();
    const writer = new SqliteAtlasStore(malformedPath);
    lockAndPublish(writer, current);
    writer.close();
    const raw = new DatabaseSync(malformedPath);
    raw.exec("DROP TRIGGER generations_immutable_update");
    const row = raw.prepare(
      "SELECT metadata_json FROM generations WHERE snapshot_id = ?"
    ).get(current.graph.snapshotId) as { metadata_json: string };
    const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
    metadata.relationDiagnostics = { malformed: true };
    raw.prepare(
      "UPDATE generations SET metadata_json = ? WHERE snapshot_id = ?"
    ).run(JSON.stringify(metadata), current.graph.snapshotId);
    raw.close();
    const reader = new SqliteAtlasStore(malformedPath, { readOnly: true });
    expect(() => reader.readGeneration(current.graph.snapshotId)).toThrow(
      /relation diagnostics/u
    );
    reader.close();
  });

  it("fails closed on same-identity diagnostic byte, digest, and version mismatch", () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    try {
      lockAndPublish(store, index);
      const original = index.relationDiagnostics!;

    const alternateAccumulator = createRelationDiagnosticAccumulator(
      original.summary.binding
    );
    alternateAccumulator.admit({
      producerId: "typescript_graph_builder",
      producerVersion: "4",
      primaryReasons: ["TS_CALL_CALLER_ABSENT"],
      facets: {
        referenceFamily: "call",
        originClass: "workspace_input",
        languageFileFamily: "typescript_javascript",
        supportedBoundaryClass: "declared_supported",
        resolutionOutcome: "source_absent",
        completenessImpact: "blocks_complete",
        safeLocationClass: "call_site",
        boundsState: "within_bounds"
      },
      exemplarSafe: true
    });
    const alternate = alternateAccumulator.finalize();
    const alternateIndex = {
      ...index,
      relationDiagnostics: alternate,
      relationDiagnosticAvailability: {
        state: "available" as const,
        summary: alternate.summary
      }
    };
    expect(() => lockAndPublish(store, alternateIndex)).toThrow(
      /different relation diagnostics/u
    );

    const sameDigestDifferentBytes = {
      ...index,
      relationDiagnostics: {
        ...original,
        canonicalJson: `${original.canonicalJson} `
      }
    };
      expect(() => lockAndPublish(store, sameDigestDifferentBytes)).toThrow(
        /relation diagnostic/u
      );
    const differingDigest = {
      ...index,
      relationDiagnostics: {
        ...original,
        aggregateDigest: "0".repeat(64)
      }
    };
      expect(() => lockAndPublish(store, differingDigest)).toThrow(
        /relation diagnostic/u
      );
    const versionMismatch = {
      ...index,
      relationDiagnostics: {
        ...original,
        summary: {
          ...original.summary,
          taxonomyVersion: "future-taxonomy" as any
        }
      }
    };
      expect(() => lockAndPublish(store, versionMismatch as any)).toThrow(
        /relation diagnostic/u
      );
    } finally {
      store.close();
    }
  });

  it("enforces the complete current-writer diagnostic state matrix atomically", () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const summary = index.relationDiagnostics!.summary;
    const alternateAccumulator = createRelationDiagnosticAccumulator(
      summary.binding
    );
    alternateAccumulator.admit({
      producerId: "typescript_graph_builder",
      producerVersion: "4",
      primaryReasons: ["TS_CALL_CALLER_ABSENT"],
      facets: {
        referenceFamily: "call",
        originClass: "workspace_input",
        languageFileFamily: "typescript_javascript",
        supportedBoundaryClass: "declared_supported",
        resolutionOutcome: "source_absent",
        completenessImpact: "blocks_complete",
        safeLocationClass: "call_site",
        boundsState: "within_bounds"
      },
      exemplarSafe: true
    });
    const alternateSummary = alternateAccumulator.finalize().summary;
    const canary = "PRIVATE_DIAGNOSTIC_CANARY";
    const impossible: readonly unknown[] = [
      {
        ...index,
        relationDiagnosticAvailability:
          RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY
      },
      {
        ...index,
        relationDiagnosticAvailability: {
          state: "diagnostics_not_available_legacy"
        }
      },
      {
        ...index,
        relationDiagnosticAvailability: { state: "failed", reason: "corrupt" }
      },
      {
        ...index,
        relationDiagnostics: undefined,
        relationDiagnosticAvailability: { state: "available", summary }
      },
      {
        ...index,
        relationDiagnostics: undefined,
        relationDiagnosticAvailability: {
          state: "diagnostics_not_available_legacy"
        }
      },
      {
        ...index,
        relationDiagnostics: undefined,
        relationDiagnosticAvailability: { state: "failed", reason: "invalid" }
      },
      { ...index, relationDiagnosticAvailability: undefined },
      {
        ...index,
        relationDiagnostics: undefined,
        relationDiagnosticAvailability: undefined
      },
      {
        ...index,
        relationDiagnosticAvailability: {
          state: "available",
          summary: alternateSummary
        }
      },
      {
        ...index,
        relationDiagnosticAvailability: {
          state: "available",
          summary: { ...summary, failureStatus: canary }
        }
      },
      {
        ...index,
        relationDiagnostics: undefined,
        relationDiagnosticAvailability: {
          ...RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY,
          boundsVersion: "future-bounds"
        }
      }
    ];

    try {
      for (const candidate of impossible) {
        let message = "";
        try {
          lockAndPublish(store, candidate as any);
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message).toMatch(/relation diagnostic/u);
        expect(message).not.toContain(canary);
        expect(store.readGeneration(index.graph.snapshotId)).toBeUndefined();
      }

      const raw = new DatabaseSync(dbPath, { readOnly: true });
      expect((raw.prepare(
        "SELECT COUNT(*) AS count FROM generations"
      ).get() as { count: number }).count).toBe(0);
      expect((raw.prepare(
        "SELECT COUNT(*) AS count FROM current_generations"
      ).get() as { count: number }).count).toBe(0);
      raw.close();

      lockAndPublish(store, index);
      const disabled = new AtlasEngine({
        relationDiagnosticSummaryEnabled: false
      }).index(root, ["node:test"], "full");
      lockAndPublish(store, disabled);
      expect(store.readGeneration(index.graph.snapshotId)
        ?.relationDiagnosticAvailability?.state).toBe("available");
      expect(store.readGeneration(disabled.graph.snapshotId)
        ?.relationDiagnosticAvailability?.state).toBe("diagnostics_disabled");
    } finally {
      store.close();
    }
  });

  it("rejects a daemon-path contradiction before generation mutation", async () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const prior = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, prior);
    writeFileSync(
      path.join(root, "src", "main.ts"),
      "export function run() { otherMissing(); }\n",
      "utf8"
    );
    const daemon = new LocalAtlasDaemon(store);
    try {
      await expect(daemon.indexAndPublish(
        root,
        ["node:test"],
        "full",
        undefined,
        [],
        undefined,
        (index) => {
          (index as any).relationDiagnosticAvailability =
            RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY;
        }
      )).rejects.toThrow(/diagnostic availability/u);
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      expect((raw.prepare(
        "SELECT COUNT(*) AS count FROM generations"
      ).get() as { count: number }).count).toBe(1);
      expect((raw.prepare(
        "SELECT COUNT(*) AS count FROM current_generations"
      ).get() as { count: number }).count).toBe(1);
      raw.close();
      expect(store.readLatestCurrentSnapshotId({
        projectId: prior.scope.projectId,
        worktreeId: prior.scope.worktreeId,
        canonicalRoot: prior.workspace.identity.root,
        profiles: prior.scope.profiles
      })).toBe(prior.graph.snapshotId);
    } finally {
      store.close();
    }
  });

  it("parses the closed operator-owned diagnostic startup mode", () => {
    expect(parseRelationDiagnosticMode(undefined)).toBe("enabled");
    expect(parseRelationDiagnosticMode("")).toBe("enabled");
    expect(parseRelationDiagnosticMode("enabled")).toBe("enabled");
    expect(parseRelationDiagnosticMode("diagnostics_disabled")).toBe(
      "diagnostics_disabled"
    );
    expect(() => parseRelationDiagnosticMode("PRIVATE_MODE_CANARY"))
      .toThrow(/IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE/u);
    try {
      parseRelationDiagnosticMode("PRIVATE_MODE_CANARY");
    } catch (error) {
      expect(String(error)).not.toContain("PRIVATE_MODE_CANARY");
    }
  });

  it("reindexes legacy state into explicit disabled provenance", async () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const dbPath = databasePath();
    let store = new SqliteAtlasStore(dbPath);
    const current = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, current);
    store.close();
    makeGenerationLegacy(dbPath, current.graph.snapshotId);

    store = new SqliteAtlasStore(dbPath);
    try {
      const legacy = store.readGeneration(current.graph.snapshotId);
      expect(legacy?.relationDiagnosticAvailability?.state).toBe(
        "diagnostics_not_available_legacy"
      );
      const disabled = await new LocalAtlasDaemon(store, undefined, {
        relationDiagnosticMode: "diagnostics_disabled"
      }).indexAndPublish(root, ["node:test"], "incremental");
      expect(disabled.index.relationDiagnostics).toBeUndefined();
      expect(disabled.index.relationDiagnosticAvailability?.state).toBe(
        "diagnostics_disabled"
      );
      expect(disabled.index.graph.snapshotId).not.toBe(
        current.graph.snapshotId
      );
      expect(store.readGeneration(current.graph.snapshotId)
        ?.relationDiagnosticAvailability?.state).toBe(
          "diagnostics_not_available_legacy"
        );
    } finally {
      store.close();
    }
  });

  it("reads archived disabled diagnostic provenance without reusing the generation", () => {
    const root = repository({ "src/main.ts": "export const result = 1;\n" });
    const dbPath = databasePath();
    const current = new AtlasEngine({ relationDiagnosticSummaryEnabled: false })
      .index(root, ["node:test"], "full");
    const writer = new SqliteAtlasStore(dbPath);
    try {
      lockAndPublish(writer, current);
    } finally {
      writer.close();
    }
    expect(isCompatibleBuiltInGeneration(current, "diagnostics_disabled")).toBe(true);

    const snapshotId = current.graph.snapshotId;
    const priorAvailability = {
      ...RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY,
      taxonomyVersion: POSTGRES_PREDECESSOR_TAXONOMY_VERSION,
      producerSetVersion: POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION
    };
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("DROP TRIGGER generations_immutable_update");
      const row = raw.prepare("SELECT metadata_json FROM generations WHERE snapshot_id = ?")
        .get(snapshotId) as { metadata_json: string };
      const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
      metadata.relationDiagnosticAvailability = priorAvailability;
      raw.prepare("UPDATE generations SET metadata_json = ? WHERE snapshot_id = ?")
        .run(JSON.stringify(metadata), snapshotId);
      raw.exec(`
        CREATE TRIGGER generations_immutable_update
        BEFORE UPDATE ON generations
        BEGIN
          SELECT RAISE(ABORT, 'immutable generation');
        END;
      `);
    } finally {
      raw.close();
    }

    const reader = new SqliteAtlasStore(dbPath);
    try {
      const prior = reader.readGeneration(snapshotId);
      expect(prior?.relationDiagnosticAvailability).toEqual(priorAvailability);
      expect(prior?.relationDiagnostics).toBeUndefined();
      expect(prior && isCompatibleBuiltInGeneration(prior, "diagnostics_disabled")).toBe(false);
      const daemon = new LocalAtlasDaemon(reader, undefined, { relationDiagnosticMode: "diagnostics_disabled" });
      expect(prior && daemon.relationDiagnosticsCompatible(prior)).toBe(false);
    } finally {
      reader.close();
    }
  });

  it("fails closed on malformed-present current state in both modes", async () => {
    for (const mode of ["enabled", "diagnostics_disabled"] as const) {
      const root = repository({
        "src/main.ts": "export function run() { missing(); }\n"
      });
      const dbPath = databasePath();
      let store = new SqliteAtlasStore(dbPath);
      const current = new AtlasEngine().index(root, ["node:test"], "full");
      lockAndPublish(store, current);
      store.close();
      makeGenerationDiagnosticsMalformed(dbPath, current.graph.snapshotId);
      store = new SqliteAtlasStore(dbPath);
      try {
        const daemon = new LocalAtlasDaemon(store, undefined, {
          relationDiagnosticMode: mode
        });
        await expect(daemon.indexAndPublish(
          root,
          ["node:test"],
          "incremental"
        )).rejects.toThrow(/relation diagnostics/u);
        const raw = new DatabaseSync(dbPath, { readOnly: true });
        expect((raw.prepare(
          "SELECT COUNT(*) AS count FROM generations"
        ).get() as { count: number }).count).toBe(1);
        raw.close();
      } finally {
        store.close();
      }
    }
  });

  it("keeps the prior pointer after oversized diagnostic publication failure", () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const first = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, first);
    writeFileSync(
      path.join(root, "src", "main.ts"),
      "export function run() { otherMissing(); }\n",
      "utf8"
    );
    const second = new AtlasEngine().index(root, ["node:test"], "full");
    const oversized = {
      ...second,
      relationDiagnostics: {
        ...second.relationDiagnostics!,
        byteCount: RELATION_DIAGNOSTIC_BOUNDS.maxSummaryBytes + 1,
        summary: {
          ...second.relationDiagnostics!.summary,
          byteCount: RELATION_DIAGNOSTIC_BOUNDS.maxSummaryBytes + 1
        }
      }
    };
    expect(() => lockAndPublish(store, oversized)).toThrow(
      /byte count|512 KiB/u
    );
    expect(store.readCurrentGeneration({
      projectId: first.scope.projectId,
      worktreeId: first.scope.worktreeId,
      canonicalRoot: first.workspace.identity.root,
      profiles: first.scope.profiles
    })?.graph.snapshotId).toBe(first.graph.snapshotId);
    expect(store.readGeneration(second.graph.snapshotId)).toBeUndefined();
    store.close();
  });

  it("does not treat an old-writer pointer downgrade as compatible rollback", async () => {
    const root = repository({
      "src/main.ts": "export function run() { firstMissing(); }\n"
    });
    const dbPath = databasePath();
    let store = new SqliteAtlasStore(dbPath);
    const firstCurrent = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, firstCurrent);
    store.close();
    makeGenerationLegacy(dbPath, firstCurrent.graph.snapshotId);
    store = new SqliteAtlasStore(dbPath);
    const legacyFirst = store.readGeneration(firstCurrent.graph.snapshotId)!;
    writeFileSync(
      path.join(root, "src", "main.ts"),
      "export function run() { secondMissing(); }\n",
      "utf8"
    );
    const diagnosticCurrent = new AtlasEngine().index(
      root,
      ["node:test"],
      "full"
    );
    lockAndPublish(store, diagnosticCurrent);
    store.close();

    const raw = new DatabaseSync(dbPath);
    raw.prepare(
      `UPDATE current_generations SET snapshot_id = ?
       WHERE project_id = ? AND worktree_id = ? AND profiles_key = ?
         AND analysis_context_id = ?`
    ).run(
      legacyFirst.graph.snapshotId,
      legacyFirst.scope.projectId,
      legacyFirst.scope.worktreeId,
      JSON.stringify([...legacyFirst.scope.profiles].sort()),
      legacyFirst.scope.analysisContextId ?? "source-only-v1"
    );
    raw.close();

    store = new SqliteAtlasStore(dbPath);
    const downgraded = store.readLatestCurrentGeneration({
      projectId: legacyFirst.scope.projectId,
      worktreeId: legacyFirst.scope.worktreeId,
      canonicalRoot: legacyFirst.workspace.identity.root,
      profiles: legacyFirst.scope.profiles
    });
    expect(downgraded?.relationDiagnosticAvailability).toEqual({
      state: "diagnostics_not_available_legacy"
    });
    const daemon = new LocalAtlasDaemon(store);
    await expect(daemon.recalibrateCurrentSnapshot(
      discoverGitWorkspace(root),
      ["node:test"]
    )).resolves.toBeUndefined();
    const repaired = await daemon.indexAndPublish(root, ["node:test"], "full");
    expect(repaired.index.graph.snapshotId).toBe(
      diagnosticCurrent.graph.snapshotId
    );
    expect(repaired.index.relationDiagnosticAvailability?.state).toBe(
      "available"
    );
    store.close();
  });

  it("warm reuse retains the exact compatible diagnostic summary", async () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const daemon = new LocalAtlasDaemon(store);
    const first = await daemon.indexAndPublish(root, ["node:test"], "full");
    const reused = await daemon.recalibrateCurrentSnapshot(
      discoverGitWorkspace(root),
      ["node:test"]
    );
    expect(reused?.index.graph.snapshotId).toBe(first.index.graph.snapshotId);
    expect(reused?.index.statistics.generationCacheHit).toBe(true);
    expect(reused?.index.relationDiagnostics?.canonicalJson).toBe(
      first.index.relationDiagnostics?.canonicalJson
    );
    expect(reused?.index.calibrationExecution?.phases).toContainEqual(
      expect.objectContaining({
        phase: "graph_refresh_extraction",
        state: "skipped",
        durationMs: 0
      })
    );
    store.close();
  });

  it("supports current-binary diagnostic-summary disablement as rollback", () => {
    const root = repository({
      "src/main.ts": "export function run() { missing(); }\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const disabled = new AtlasEngine({
      relationDiagnosticSummaryEnabled: false
    }).index(root, ["node:test"], "full");
    const enabled = new AtlasEngine().index(root, ["node:test"], "full");
    expect(disabled.graph.snapshotId).not.toBe(enabled.graph.snapshotId);
    expect(disabled.relationDiagnostics).toBeUndefined();
    expect(disabled.relationDiagnosticAvailability?.state).toBe(
      "diagnostics_disabled"
    );
    lockAndPublish(store, disabled);
    expect(store.readGeneration(disabled.graph.snapshotId)
      ?.relationDiagnosticAvailability?.state).toBe("diagnostics_disabled");
    lockAndPublish(store, enabled);
    expect(store.readCurrentGeneration({
      projectId: enabled.scope.projectId,
      worktreeId: enabled.scope.worktreeId,
      canonicalRoot: enabled.workspace.identity.root,
      profiles: enabled.scope.profiles
    })?.relationDiagnosticAvailability?.state).toBe("available");
    store.close();
  });

  it("migrates the schema and preserves immutable readable generations", () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": 'import { a } from "./a.js";\nexport const b = a;\n'
    });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const first = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, first);

    expect(store.getSchemaVersion()).toBe(8);
    expect(
      semanticGraphSignature(
        store.readCurrentGeneration({
          projectId: first.scope.projectId,
          worktreeId: first.scope.worktreeId,
          canonicalRoot: first.workspace.identity.root,
          profiles: first.scope.profiles
        })?.graph ?? first.graph
      )
    ).toBe(semanticGraphSignature(first.graph));

    writeFileSync(
      path.join(root, "src", "a.ts"),
      "export const a = 2;\n",
      "utf8"
    );
    const second = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, second);

    expect(store.readGeneration(first.graph.snapshotId)).toBeDefined();
    expect(store.readGeneration(second.graph.snapshotId)).toBeDefined();
    expect(
      store.readCurrentGeneration({
        projectId: second.scope.projectId,
        worktreeId: second.scope.worktreeId,
        canonicalRoot: second.workspace.identity.root,
        profiles: second.scope.profiles
      })?.graph.snapshotId
    ).toBe(second.graph.snapshotId);
    expect(() =>
      store.readCurrentGeneration({
        projectId: second.scope.projectId,
        worktreeId: second.scope.worktreeId,
        canonicalRoot: `${second.workspace.identity.root}-different`,
        profiles: second.scope.profiles
      })
    ).toThrow("different canonical worktree");

    const raw = new DatabaseSync(dbPath);
    expect(() =>
      raw
        .prepare("UPDATE generations SET revision = ? WHERE snapshot_id = ?")
        .run("mutated", first.graph.snapshotId)
    ).toThrow("immutable");
    raw.close();
    store.close();
  });

  it("never exposes a partially written generation after interruption", () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": 'import "./a.js";\nexport const b = true;\n'
    });
    const dbPath = databasePath();
    const initialStore = new SqliteAtlasStore(dbPath);
    const first = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(initialStore, first);
    initialStore.close();

    writeFileSync(
      path.join(root, "src", "a.ts"),
      "export const a = 2;\n",
      "utf8"
    );
    const second = new AtlasEngine().index(root, ["node:test"], "full");
    const reader = new SqliteAtlasStore(dbPath);
    let observedDuringWrite: string | undefined;
    const writer = new SqliteAtlasStore(dbPath, {
      faultInjector(step) {
        if (step === "after_entities") {
          observedDuringWrite = reader.readCurrentGeneration({
            projectId: first.scope.projectId,
            worktreeId: first.scope.worktreeId,
            canonicalRoot: first.workspace.identity.root,
            profiles: first.scope.profiles
          })?.graph.snapshotId;
          throw new Error("simulated interruption");
        }
      }
    });
    expect(
      writer.acquireProjectLock(second.scope.projectId, "fault-writer", 30_000)
    ).toBe(true);

    expect(() =>
      writer.publishGeneration(second, "fault-writer")
    ).toThrow("simulated interruption");
    expect(observedDuringWrite).toBe(first.graph.snapshotId);
    expect(reader.readGeneration(second.graph.snapshotId)).toBeUndefined();
    expect(
      reader.readCurrentGeneration({
        projectId: first.scope.projectId,
        worktreeId: first.scope.worktreeId,
        canonicalRoot: first.workspace.identity.root,
        profiles: first.scope.profiles
      })?.graph.snapshotId
    ).toBe(first.graph.snapshotId);
    expect(reader.recover().integrity).toBe("ok");
    writer.releaseProjectLock(second.scope.projectId, "fault-writer");
    writer.close();
    reader.close();
  });

  it("preserves the original error when SQLite automatically rolls back publication", () => {
    const root = repository({ "src/a.ts": "export const a = 1;\n" });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    try {
      const first = new AtlasEngine().index(root, ["node:test"], "full");
      lockAndPublish(store, first);
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec(`
          CREATE TRIGGER reject_test_generation
          BEFORE INSERT ON generation_edges
          BEGIN
            SELECT RAISE(ROLLBACK, 'test edge insert automatically rolled back');
          END;
        `);
      } finally {
        raw.close();
      }

      writeFileSync(path.join(root, "src", "b.ts"), 'import "./a.js";\nexport const b = true;\n');
      const second = new AtlasEngine().index(root, ["node:test"], "full");
      expect(() => lockAndPublish(store, second)).toThrow("test edge insert automatically rolled back");
      expect(store.readGeneration(second.graph.snapshotId)).toBeUndefined();
      expect(store.readGeneration(first.graph.snapshotId)?.graph.snapshotId).toBe(first.graph.snapshotId);
      expect(store.recover().integrity).toBe("ok");
    } finally {
      store.close();
    }
  });

  it("reports an actionable storage error for SQLite FULL", () => {
    const raw = new DatabaseSync(":memory:");
    try {
      raw.exec("CREATE TABLE sample(payload BLOB); PRAGMA max_page_count=2; BEGIN IMMEDIATE");
      expect.assertions(2);
      try {
        raw.exec("INSERT INTO sample VALUES (zeroblob(100000))");
      } catch (error) {
        expect(raw.isTransaction).toBe(false);
        expect(normalizeAtlasMcpError(error)).toMatchObject({
          code: "STATE_UNAVAILABLE", retryable: true, message: expect.stringContaining("storage limit")
        });
      }
    } finally {
      raw.close();
    }
  });

  it("enforces project leases and recovers expired locks", () => {
    const dbPath = databasePath();
    let now = 1_000;
    const first = new SqliteAtlasStore(dbPath, { clock: () => now });
    const second = new SqliteAtlasStore(dbPath, { clock: () => now });

    expect(first.acquireProjectLock("project-1", "writer-1", 100)).toBe(true);
    expect(second.acquireProjectLock("project-1", "writer-2", 100)).toBe(false);
    now = 1_101;
    expect(second.recover().expiredLocksRemoved).toBe(1);
    expect(second.acquireProjectLock("project-1", "writer-2", 100)).toBe(true);

    second.releaseProjectLock("project-1", "writer-2");
    first.close();
    second.close();
  });

  it("publishes after slow preparation while respecting another writer's live lease", async () => {
    const root = repository({ "src/a.ts": "export const a = 1;\n" });
    const dbPath = databasePath();
    let now = 1_000;
    const publisher = new SqliteAtlasStore(dbPath, {
      clock: () => now,
      faultInjector: (step) => {
        if (step === "before_transaction") now += 31_000;
      }
    });
    const writer = new SqliteAtlasStore(dbPath, { clock: () => now });
    const daemon = new LocalAtlasDaemon(publisher);
    try {
      const { index } = await daemon.indexAndPublish(root, ["node:test"], "full");
      expect(publisher.readGeneration(index.graph.snapshotId)).toBeDefined();
      const projectId = index.scope.projectId;
      expect(writer.acquireProjectLock(projectId, "other-writer", 60_000)).toBe(true);
      await expect(daemon.indexAndPublish(root, ["node:test"], "full"))
        .rejects.toThrow("Another Atlas writer holds the project lock.");
      writer.releaseProjectLock(projectId, "other-writer");
      await expect(daemon.indexAndPublish(root, ["node:test"], "full"))
        .resolves.toMatchObject({ published: true });
    } finally {
      writer.close();
      publisher.close();
    }
  });

  it("serializes publication and reports a persisted snapshot as stale", async () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const daemon = new LocalAtlasDaemon(store);
    const published = await daemon.indexAndPublish(
      root,
      ["node:test"],
      "full"
    );

    expect(daemon.readCurrent(root, ["node:test"])?.graph.snapshotId).toBe(
      published.index.graph.snapshotId
    );
    writeFileSync(
      path.join(root, "src", "a.ts"),
      "export const a = 2;\n",
      "utf8"
    );
    const stale = daemon.readCurrent(root, ["node:test"]);

    expect(stale?.scope.overlayFreshness).toBe("stale");
    expect(stale?.scope.staleEvidence).toBeGreaterThan(0);
    expect(stale?.completeness.verdict).toBe("incomplete");
    store.close();
  });

  it("revalidates authorization inside the writer flow before publication", async () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const daemon = new LocalAtlasDaemon(store, undefined, {
      persistentExtractorCache: false
    });
    let blocked: ReturnType<AtlasEngine["index"]> | undefined;

    await expect(
      daemon.indexAndPublish(
        root,
        ["node:test"],
        "full",
        undefined,
        undefined,
        undefined,
        (index) => {
          blocked = index;
          throw new Error("authorization changed");
        }
      )
    ).rejects.toThrow("authorization changed");

    expect(blocked).toBeDefined();
    if (blocked === undefined) {
      throw new Error("The pre-publication callback was not reached.");
    }
    expect(
      store.readGeneration(blocked.graph.snapshotId)
    ).toBeUndefined();
    expect(
      store.readCurrentGeneration({
        projectId: blocked.scope.projectId,
        worktreeId: blocked.scope.worktreeId,
        canonicalRoot: blocked.workspace.identity.root,
        profiles: blocked.scope.profiles
      })
    ).toBeUndefined();
    store.close();
  });

  it("runs a bounded long-lived JSONL writer daemon", async () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n"
    });
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const daemon = new LocalAtlasDaemon(store);
    let outputText = "";
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        outputText += chunk.toString("utf8");
        callback();
      }
    });

    await runJsonlDaemon({
      root,
      databasePath: dbPath,
      daemon,
      input: Readable.from([
        '{"id":"bad","command":"unknown"}\n',
        '{"id":"one","command":"index","profiles":["node:test"],"mode":"full"}\n',
        '{"id":"two","command":"status","profiles":["node:test"]}\n',
        '{"id":"done","command":"shutdown"}\n'
      ]),
      output
    });

    const messages = outputText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages[0]?.type).toBe("ready");
    expect(messages[1]?.ok).toBe(false);
    expect(messages[2]?.id).toBe("one");
    expect(messages[2]?.ok).toBe(true);
    expect(messages[3]?.indexed).toBe(true);
    expect(messages[4]?.shutdown).toBe(true);
    store.close();
  });

  it("reuses the content-addressed extractor cache across engine processes", () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": 'import "./a.js";\nexport const b = true;\n'
    });
    const store = new SqliteAtlasStore(databasePath());
    const first = new AtlasEngine({ extractorCache: store }).index(
      root,
      ["node:test"],
      "full"
    );
    const second = new AtlasEngine({ extractorCache: store }).index(
      root,
      ["node:test"],
      "full"
    );

    expect(first.statistics.persistentCacheHits).toBe(0);
    expect(second.statistics.persistentCacheHits).toBe(2);
    expect(second.statistics.changedFiles).toEqual([]);
    expect(second.statistics.reusedFiles).toEqual([
      "src/a.ts",
      "src/b.ts"
    ]);
    expect(semanticGraphSignature(second.graph)).toBe(
      semanticGraphSignature(first.graph)
    );
    store.close();
  });

  it("compacts cache payloads, reads legacy JSON, and rejects batch collisions atomically", () => {
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const repetitive = {
      facts: Array.from({ length: 2_000 }, (_, index) => ({
        index,
        path: "src/repeated.ts",
        detail: "bounded repeated extractor evidence"
      }))
    };
    store.putMany([
      { cacheKey: "compact", payload: repetitive },
      { cacheKey: "stable", payload: { value: 1 } }
    ]);

    const raw = new DatabaseSync(dbPath);
    const compactRow = raw.prepare(
      "SELECT payload_json FROM extractor_cache WHERE cache_key = 'compact'"
    ).get() as { payload_json: string };
    expect(JSON.parse(compactRow.payload_json)).toMatchObject({
      codec: "deflate-raw-base64-v1"
    });
    const legacyJson = JSON.stringify({ legacy: true });
    const legacyHash = createHash("sha256").update(legacyJson).digest("hex");
    raw.prepare(
      `INSERT INTO extractor_cache(
         cache_key, payload_json, payload_hash, created_at, last_used_at
       ) VALUES (?, ?, ?, 1, 1)`
    ).run("legacy", legacyJson, legacyHash);
    raw.close();

    expect(store.getMany(["compact", "legacy"])).toEqual(new Map<string, unknown>([
      ["compact", repetitive],
      ["legacy", { legacy: true }]
    ]));
    expect(() => store.putMany([
      { cacheKey: "rolled-back", payload: { value: 2 } },
      { cacheKey: "stable", payload: { value: 3 } }
    ])).toThrow("identity collision");
    expect(store.get("rolled-back")).toBeUndefined();
    expect(store.get("stable")).toEqual({ value: 1 });
    store.close();
  });

  it("isolates current generations for linked worktrees in one database", () => {
    const root = repository({
      "src/value.ts": "export const value = 'main';\n"
    });
    git(root, "branch", "linked-fixture");
    const parent = mkdtempSync(path.join(tmpdir(), "impact-atlas-sqlite-wt-"));
    temporaryDirectories.push(parent);
    const linkedRoot = path.join(parent, "linked");
    git(root, "worktree", "add", linkedRoot, "linked-fixture");
    writeFileSync(
      path.join(linkedRoot, "src", "value.ts"),
      "export const value = 'linked';\n",
      "utf8"
    );

    const store = new SqliteAtlasStore(databasePath());
    const main = new AtlasEngine().index(root, ["node:test"], "full");
    const linked = new AtlasEngine().index(
      linkedRoot,
      ["node:test"],
      "full"
    );
    lockAndPublish(store, main, "main-writer");
    lockAndPublish(store, linked, "linked-writer");

    expect(main.scope.projectId).toBe(linked.scope.projectId);
    expect(main.scope.worktreeId).not.toBe(linked.scope.worktreeId);
    expect(
      store.readCurrentGeneration({
        projectId: main.scope.projectId,
        worktreeId: main.scope.worktreeId,
        canonicalRoot: main.workspace.identity.root,
        profiles: main.scope.profiles
      })?.graph.snapshotId
    ).toBe(main.graph.snapshotId);
    expect(
      store.readCurrentGeneration({
        projectId: linked.scope.projectId,
        worktreeId: linked.scope.worktreeId,
        canonicalRoot: linked.workspace.identity.root,
        profiles: linked.scope.profiles
      })?.graph.snapshotId
    ).toBe(linked.graph.snapshotId);
    store.close();
  });

  it("isolates current generations by database analysis context", () => {
    const root = repository({
      "src/value.ts": "export const value = true;\n"
    });
    let now = 1_000;
    const store = new SqliteAtlasStore(databasePath(), { clock: () => now });
    const source = new AtlasEngine().index(
      root,
      ["node:test"],
      "full",
      "source-only-v1"
    );
    const staging = new AtlasEngine().index(
      root,
      ["node:test"],
      "full",
      "db-context:staging"
    );
    lockAndPublish(store, source, "source-writer");
    now += 1;
    lockAndPublish(store, staging, "staging-writer");

    const lookup = {
      projectId: source.scope.projectId,
      worktreeId: source.scope.worktreeId,
      canonicalRoot: source.workspace.identity.root,
      profiles: source.scope.profiles
    };
    expect(
      store.readCurrentGeneration(lookup)?.graph.snapshotId
    ).toBe(source.graph.snapshotId);
    expect(
      store.readCurrentGeneration({
        ...lookup,
        analysisContextId: "db-context:staging"
      })?.graph.snapshotId
    ).toBe(staging.graph.snapshotId);
    expect(
      store.readLatestCurrentGeneration(lookup)?.graph.snapshotId
    ).toBe(staging.graph.snapshotId);
    store.close();
  });

  it("paginates entities with bounded opaque cursors", () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export const b = 2;\n",
      "src/c.ts": "export const c = 3;\n"
    });
    const store = new SqliteAtlasStore(databasePath());
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    lockAndPublish(store, index);

    const first = store.listEntities(index.graph.snapshotId, { limit: 2 });
    const second = store.listEntities(index.graph.snapshotId, {
      limit: 2,
      ...(first.nextCursor === undefined
        ? {}
        : { cursor: first.nextCursor })
    });

    expect(first.items).toHaveLength(2);
    expect(
      second.items.some((item) =>
        first.items.some((firstItem) => firstItem.id === item.id)
      )
    ).toBe(false);
    expect(() =>
      store.listEntities(index.graph.snapshotId, { limit: 501 })
    ).toThrow("limit");
    expect(() =>
      store.listEntities(index.graph.snapshotId, {
        limit: 2,
        cursor: "not-a-valid-cursor"
      })
    ).toThrow("cursor");
    store.close();
  });
});
