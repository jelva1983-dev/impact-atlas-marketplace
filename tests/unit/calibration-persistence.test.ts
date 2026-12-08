import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  CALIBRATION_LIMITS,
  CALIBRATION_SCHEMA_VERSION,
  LocalAtlasDaemon,
  calibrationSemanticRecordJson,
  calibrationSemanticRecordBytes,
  discoverGitWorkspace,
  projectLegacyCalibrationRecord,
  type SnapshotId
} from "../../src/core/index.js";
import { SqliteAtlasStore } from "../../src/adapters/sqlite/sqlite-atlas-store.js";
import {
  decodeCalibrationRecord,
  prepareCalibrationRecord
} from "../../src/adapters/sqlite/sqlite-calibration-codec.js";
import {
  CALIBRATION_INTERNAL_REPRESENTATION_VERSION,
  calibrationMembershipReferenceTable,
  historicalSchema2CalibrationRecordJson
} from "../../src/core/calibration/calibration-record-storage.js";

const temporaryDirectories: string[] = [];

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function repository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-calibration-store-repo-"));
  temporaryDirectories.push(root);
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "calibration-store-fixture",
    main: "./src/index.ts"
  }), "utf8");
  writeFileSync(path.join(root, "src", "dependency.ts"), "export const dependency = 1;\n", "utf8");
  writeFileSync(path.join(root, "src", "index.ts"), "export { dependency } from './dependency.js';\n", "utf8");
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

function databasePath(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "atlas-calibration-store-state-"));
  temporaryDirectories.push(directory);
  return path.join(directory, "atlas.sqlite");
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("workspace calibration persistence", () => {
  it("reuses one versioned identity across revisions and records immutable selective-drift receipts", async () => {
    const root = repository();
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const daemon = new LocalAtlasDaemon(store);
    const first = await daemon.indexAndPublish(root, ["node:test"], "full");
    const firstCalibration = daemon.readCalibration(root, "node:test");
    expect(store.getSchemaVersion()).toBe(8);
    expect(firstCalibration?.identity).toMatchObject({
      projectId: first.index.scope.projectId,
      worktreeId: first.index.scope.worktreeId,
      profileId: "node:test",
      schemaVersion: CALIBRATION_SCHEMA_VERSION
    });

    writeFileSync(
      path.join(root, "src", "dependency.ts"),
      "export const dependency = 2;\n",
      "utf8"
    );
    const second = await daemon.indexAndPublish(root, ["node:test"], "incremental");
    const secondCalibration = daemon.readCalibration(root, "node:test");
    expect(second.index.graph.snapshotId).not.toBe(first.index.graph.snapshotId);
    expect(secondCalibration?.validationReceipt.validationSequence).toBeGreaterThan(
      firstCalibration?.validationReceipt.validationSequence ?? 0
    );

    rmSync(path.join(root, "src", "index.ts"));
    await daemon.indexAndPublish(root, ["node:test"], "incremental");
    const thirdCalibration = daemon.readCalibration(root, "node:test");
    expect(thirdCalibration?.validationReceipt.observedDrift.some((item) =>
      item.reason === "stable_entity_missing" || item.reason === "seed_deleted"
    )).toBe(true);
    expect(thirdCalibration?.drift).toEqual([]);
    expect(thirdCalibration?.lifecycleState).toBe("partially_calibrated");
    expect(thirdCalibration?.modules).toHaveLength(0);
    expect(existsSync(path.join(root, ".atlas"))).toBe(false);

    store.close();
    const raw = new DatabaseSync(dbPath);
    expect(raw.prepare("SELECT COUNT(*) AS count FROM workspace_calibrations").get()).toEqual({ count: 1 });
    expect(raw.prepare("SELECT COUNT(*) AS count FROM calibration_validation_receipts").get()).toEqual({ count: 3 });
    expect((raw.prepare("SELECT COUNT(*) AS count FROM calibration_entity_eligibility").get() as { count: number }).count).toBeGreaterThan(0);
    const eligibilityPrimaryKey = raw.prepare(
      "PRAGMA table_info(calibration_entity_eligibility)"
    ).all() as Array<{ name: string; pk: number }>;
    expect(eligibilityPrimaryKey.find((column) =>
      column.name === "eligibility_policy_version"
    )?.pk).toBeGreaterThan(0);
    raw.prepare(
      `INSERT INTO calibration_entity_eligibility(
         project_id, worktree_id, profile_id, calibration_schema_version,
         eligibility_policy_version, generation, entity_id,
         eligibility_class, module_eligible, reason, evidence_json, decision_hash
       )
       SELECT project_id, worktree_id, profile_id, calibration_schema_version,
         'future-policy-fixture', generation, entity_id,
         eligibility_class, module_eligible, reason, evidence_json, decision_hash
       FROM calibration_entity_eligibility LIMIT 1`
    ).run();
    expect(() => raw.prepare(
      "UPDATE calibration_validation_receipts SET validated_at = 'changed'"
    ).run()).toThrow("immutable calibration validation receipt");
    raw.close();
  });

  it("reuses a no-change generation and calibration without graph extraction or semantic drift", async () => {
    const root = repository();
    const store = new SqliteAtlasStore(databasePath());
    const daemon = new LocalAtlasDaemon(store);
    const cold = await daemon.indexAndPublish(root, ["node:test"], "full");
    const coldCalibration = daemon.readCalibration(root, "node:test");
    const warm = await daemon.recalibrateCurrentSnapshot(
      discoverGitWorkspace(root),
      ["node:test"]
    );
    expect(warm?.index.graph.snapshotId).toBe(cold.index.graph.snapshotId);
    expect(warm?.index.statistics.changedFiles).toEqual([]);
    expect(warm?.index.statistics.generationCacheHit).toBe(true);
    expect(warm?.index.calibrationExecution?.mode).toBe("warm");
    expect(warm?.index.calibrationExecution?.phases.find((item) => item.phase === "graph_refresh_extraction")?.state).toBe("skipped");
    expect(warm?.index.calibrationExecution?.phases.find((item) => item.phase === "drift_evaluation")?.state).toBe("reused");
    expect(warm?.index.calibrationExecution?.recomputedSections).toEqual([]);
    expect(warm?.index.calibrations?.[0]?.semanticDigest).toBe(coldCalibration?.semanticDigest);
    expect(warm?.index.calibrations?.[0]?.validationReceipt.driftStatus).toBe("current");
    expect(warm?.index.calibrationEligibility).toEqual(
      cold.index.calibrationEligibility
    );
    store.close();
  });

  it("stores compact calibration records and remains compatible with legacy raw JSON", async () => {
    const root = repository();
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const published = await new LocalAtlasDaemon(store).indexAndPublish(
      root,
      ["node:test"],
      "full"
    );
    const calibration = published.index.calibrations?.[0];
    expect(calibration).toBeDefined();
    store.close();

    const raw = new DatabaseSync(dbPath);
    const compact = raw.prepare(
      "SELECT record_json, byte_count FROM workspace_calibrations"
    ).get() as { record_json: string; byte_count: number };
    expect(JSON.parse(compact.record_json)).toMatchObject({
      format: "impact-atlas.calibration-storage.v2"
    });
    expect(compact.byte_count).toBeLessThan(
      calibrationSemanticRecordBytes(calibration!)
    );
    expect(published.index.calibrationSummary?.profiles[0]?.recordBytes).toBe(
      calibrationSemanticRecordBytes(calibration!)
    );
    const legacy = projectLegacyCalibrationRecord(calibration!);
    expect(() => prepareCalibrationRecord(legacy)).toThrow(/writer/u);
    const legacyJson = JSON.stringify(legacy);
    const legacyHash = createHash("sha256").update(legacyJson).digest("hex");
    raw.prepare(
      `UPDATE workspace_calibrations
       SET calibration_schema_version = ?, record_json = ?, record_hash = ?, byte_count = ?`
    ).run(legacy.identity.schemaVersion, legacyJson, legacyHash, Buffer.byteLength(legacyJson, "utf8"));
    raw.close();

    const compatible = new SqliteAtlasStore(dbPath, { readOnly: true });
    expect(compatible.readCalibration(legacy.identity)?.semanticDigest)
      .toBe(legacy.semanticDigest);
    compatible.close();
    const afterRead = new DatabaseSync(dbPath, { readOnly: true });
    expect((afterRead.prepare(
      "SELECT record_json FROM workspace_calibrations"
    ).get() as { record_json: string }).record_json).toBe(legacyJson);
    afterRead.close();

    const writer = new SqliteAtlasStore(dbPath);
    let recalibrated: Awaited<ReturnType<LocalAtlasDaemon["recalibrateCurrentSnapshot"]>>;
    try {
      recalibrated = await new LocalAtlasDaemon(writer)
        .recalibrateCurrentSnapshot(discoverGitWorkspace(root), ["node:test"]);
    } finally {
      writer.close();
    }
    expect(recalibrated?.index.calibrations?.[0]?.identity.schemaVersion)
      .toBe(CALIBRATION_SCHEMA_VERSION);

    const afterPublication = new DatabaseSync(dbPath);
    const retained = afterPublication.prepare(
      `SELECT calibration_schema_version, record_json
       FROM workspace_calibrations
       ORDER BY calibration_schema_version`
    ).all() as Array<{ calibration_schema_version: string; record_json: string }>;
    expect(retained.map((item) => item.calibration_schema_version)).toEqual(["1", "2"]);
    expect(retained[0]?.record_json).toBe(legacyJson);

    const current = recalibrated?.index.calibrations?.[0];
    expect(current).toBeDefined();
    const corrupt = JSON.parse(calibrationSemanticRecordJson(current!)) as {
      semanticDigest: string;
    };
    corrupt.semanticDigest = "0".repeat(64);
    const corruptJson = JSON.stringify(corrupt);
    afterPublication.prepare(
      `UPDATE workspace_calibrations
       SET record_json = ?, record_hash = ?, byte_count = ?
       WHERE calibration_schema_version = ?`
    ).run(
      corruptJson,
      createHash("sha256").update(corruptJson).digest("hex"),
      Buffer.byteLength(corruptJson, "utf8"),
      CALIBRATION_SCHEMA_VERSION
    );
    afterPublication.close();

    const failClosed = new SqliteAtlasStore(dbPath, { readOnly: true });
    expect(() => new LocalAtlasDaemon(failClosed).readCalibration(root, "node:test"))
      .toThrow(/digest/u);
    failClosed.close();
  });

  it("normalizes schema-2 context deterministically and rejects substitutions", async () => {
    const root = repository();
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const published = await new LocalAtlasDaemon(store).indexAndPublish(
      root,
      ["node:test"],
      "full"
    );
    const calibration = published.index.calibrations?.[0];
    expect(calibration).toBeDefined();
    const prepared = prepareCalibrationRecord(calibration!);
    const representation = JSON.parse(calibrationSemanticRecordJson(calibration!)) as {
      representationVersion: string;
      membershipReferenceTable: string[];
      membershipEvidence: Array<Record<string, unknown>>;
      memberships: Array<Record<string, unknown>>;
    };
    expect(representation.representationVersion).toBe(
      CALIBRATION_INTERNAL_REPRESENTATION_VERSION
    );
    expect(representation.membershipReferenceTable.length).toBeGreaterThan(0);
    expect(calibrationMembershipReferenceTable(
      calibration!.membershipEvidence.slice().reverse() as unknown as readonly Record<string, unknown>[],
      calibration!.memberships.slice().reverse() as unknown as readonly Record<string, unknown>[]
    )).toEqual(representation.membershipReferenceTable);
    const expandedBytes = Buffer.byteLength(JSON.stringify(calibration), "utf8");
    expect(prepared.recordBytes).toBe(calibrationSemanticRecordBytes(calibration!));
    expect(prepared.recordBytes).toBeLessThan(expandedBytes);
    expect(calibration?.logicalEquivalence?.schema1Digest).toBe(
      projectLegacyCalibrationRecord(calibration!).semanticDigest
    );
    expect(decodeCalibrationRecord(
      prepared.recordJson,
      prepared.recordHash,
      calibration!.identity
    )).toEqual(calibration);
    expect(prepareCalibrationRecord(calibration!).recordJson).toBe(prepared.recordJson);

    const firstModule = calibration!.modules[0];
    expect(firstModule).toBeDefined();
    const wrongContext = {
      ...calibration!,
      modules: [{
        ...firstModule!,
        generation: "snapshot:wrong" as SnapshotId
      }, ...calibration!.modules.slice(1)]
    };
    expect(() => prepareCalibrationRecord(wrongContext)).toThrow(/context/u);

    const nonCanonical = JSON.parse(
      calibrationSemanticRecordJson(calibration!)
    ) as { capabilities: Array<Record<string, unknown>> };
    nonCanonical.capabilities[0]!.profileId = calibration!.identity.profileId;
    const nonCanonicalJson = JSON.stringify(nonCanonical);
    expect(() => decodeCalibrationRecord(
      nonCanonicalJson,
      createHash("sha256").update(nonCanonicalJson).digest("hex"),
      calibration!.identity
    )).toThrow(/non-canonical/u);

    const corrupt = JSON.parse(
      calibrationSemanticRecordJson(calibration!)
    ) as { semanticDigest: string };
    corrupt.semanticDigest = "0".repeat(64);
    const corruptJson = JSON.stringify(corrupt);
    expect(() => decodeCalibrationRecord(
      corruptJson,
      createHash("sha256").update(corruptJson).digest("hex"),
      calibration!.identity
    )).toThrow(/digest/u);

    expect(() => decodeCalibrationRecord(
      prepared.recordJson,
      prepared.recordHash,
      { ...calibration!.identity, profileId: "node:other" }
    )).toThrow(/identity/u);
    store.close();
  });

  it("reads historical schema-2 records without rewrite and rejects malformed representation-3 references", async () => {
    const root = repository();
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const published = await new LocalAtlasDaemon(store).indexAndPublish(
      root,
      ["node:test"],
      "full"
    );
    const calibration = published.index.calibrations?.[0];
    expect(calibration).toBeDefined();
    store.close();

    const historicalJson = historicalSchema2CalibrationRecordJson(calibration!);
    const historicalHash = createHash("sha256").update(historicalJson).digest("hex");
    expect(decodeCalibrationRecord(
      historicalJson,
      historicalHash,
      calibration!.identity
    )).toEqual(calibration);

    const raw = new DatabaseSync(dbPath);
    raw.prepare(
      `UPDATE workspace_calibrations
       SET record_json = ?, record_hash = ?, byte_count = ?
       WHERE calibration_schema_version = ?`
    ).run(
      historicalJson,
      historicalHash,
      Buffer.byteLength(historicalJson, "utf8"),
      CALIBRATION_SCHEMA_VERSION
    );
    raw.close();
    const historicalReader = new SqliteAtlasStore(dbPath, { readOnly: true });
    expect(historicalReader.readCalibration(calibration!.identity)).toEqual(calibration);
    historicalReader.close();
    const unchanged = new DatabaseSync(dbPath, { readOnly: true });
    expect((unchanged.prepare(
      "SELECT record_json FROM workspace_calibrations WHERE calibration_schema_version = ?"
    ).get(CALIBRATION_SCHEMA_VERSION) as { record_json: string }).record_json).toBe(historicalJson);
    unchanged.close();

    const current = JSON.parse(calibrationSemanticRecordJson(calibration!)) as {
      representationVersion: string;
      membershipReferenceTable: string[];
      membershipEvidence: Array<Record<string, unknown>>;
      memberships: Array<Record<string, unknown>>;
    };
    expect(current.membershipReferenceTable.length).toBeGreaterThan(1);
    const reject = (value: unknown, pattern: RegExp): void => {
      const json = JSON.stringify(value);
      expect(() => decodeCalibrationRecord(
        json,
        createHash("sha256").update(json).digest("hex"),
        calibration!.identity
      )).toThrow(pattern);
    };

    reject({ ...current, representationVersion: "unknown" }, /representation/u);
    const missing = structuredClone(current);
    missing.memberships[0]!.entityId = -(missing.membershipReferenceTable.length + 1);
    reject(missing, /missing/u);
    const invalidIndex = structuredClone(current);
    invalidIndex.memberships[0]!.entityId = Number.MIN_SAFE_INTEGER - 1;
    reject(invalidIndex, /invalid/u);
    const duplicate = structuredClone(current);
    duplicate.membershipReferenceTable.splice(1, 0, duplicate.membershipReferenceTable[0]!);
    reject(duplicate, /canonical/u);
    const reordered = structuredClone(current);
    [reordered.membershipReferenceTable[0], reordered.membershipReferenceTable[1]] =
      [reordered.membershipReferenceTable[1]!, reordered.membershipReferenceTable[0]!];
    reject(reordered, /canonical/u);
    const collision = structuredClone(current);
    collision.membershipReferenceTable[1] = collision.membershipReferenceTable[0]!;
    reject(collision, /canonical/u);
  });

  it("keeps the exact decoded hard bound and target headroom arithmetic unchanged", () => {
    const exact = "x".repeat(CALIBRATION_LIMITS.recordBytes);
    const exactHash = createHash("sha256").update(exact).digest("hex");
    try {
      decodeCalibrationRecord(exact, exactHash, {
        projectId: "project:bound",
        worktreeId: "worktree:bound",
        profileId: "node:test",
        schemaVersion: CALIBRATION_SCHEMA_VERSION
      });
      throw new Error("The non-JSON boundary fixture unexpectedly decoded.");
    } catch (error) {
      expect(String(error)).not.toMatch(/bounded hash contract/u);
    }
    const over = `${exact}x`;
    expect(() => decodeCalibrationRecord(
      over,
      createHash("sha256").update(over).digest("hex"),
      {
        projectId: "project:bound",
        worktreeId: "worktree:bound",
        profileId: "node:test",
        schemaVersion: CALIBRATION_SCHEMA_VERSION
      }
    )).toThrow(/bounded hash contract/u);
    expect(CALIBRATION_LIMITS.recordBytes - 524_288).toBe(3_670_016);
  });

  it("rolls back calibration, receipt, generation, and current pointer atomically", async () => {
    const root = repository();
    const dbPath = databasePath();
    const initialStore = new SqliteAtlasStore(dbPath);
    const initialDaemon = new LocalAtlasDaemon(initialStore);
    const first = await initialDaemon.indexAndPublish(root, ["node:test"], "full");
    const priorCalibration = initialDaemon.readCalibration(root, "node:test");
    initialStore.close();

    writeFileSync(path.join(root, "src", "dependency.ts"), "export const dependency = 3;\n", "utf8");
    const faultyStore = new SqliteAtlasStore(dbPath, {
      faultInjector(step) {
        if (step === "after_calibration_upsert") throw new Error("calibration interruption");
      }
    });
    const faultyDaemon = new LocalAtlasDaemon(faultyStore);
    await expect(
      faultyDaemon.indexAndPublish(root, ["node:test"], "incremental")
    ).rejects.toThrow("calibration interruption");
    faultyStore.close();

    const reader = new SqliteAtlasStore(dbPath, { readOnly: true });
    const current = reader.readCurrentGeneration({
      projectId: first.index.scope.projectId,
      worktreeId: first.index.scope.worktreeId,
      canonicalRoot: first.index.workspace.identity.root,
      profiles: ["node:test"]
    });
    const persisted = reader.readCalibration(priorCalibration!.identity);
    expect(current?.graph.snapshotId).toBe(first.index.graph.snapshotId);
    expect(persisted?.validationReceipt.receiptId).toBe(
      priorCalibration?.validationReceipt.receiptId
    );
    reader.close();
  });

  it("isolates calibration identities for linked worktrees", async () => {
    const root = repository();
    git(root, "branch", "linked-calibration");
    const linkedRoot = mkdtempSync(path.join(tmpdir(), "atlas-calibration-linked-"));
    rmSync(linkedRoot, { recursive: true, force: true });
    temporaryDirectories.push(linkedRoot);
    git(root, "worktree", "add", linkedRoot, "linked-calibration");
    const dbPath = databasePath();
    const store = new SqliteAtlasStore(dbPath);
    const daemon = new LocalAtlasDaemon(store);
    await daemon.indexAndPublish(root, ["node:test"], "full");
    await daemon.indexAndPublish(linkedRoot, ["node:test"], "full");
    const main = daemon.readCalibration(root, "node:test");
    const linked = daemon.readCalibration(linkedRoot, "node:test");
    expect(main?.identity.projectId).toBe(linked?.identity.projectId);
    expect(main?.identity.worktreeId).not.toBe(linked?.identity.worktreeId);
    store.close();
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    expect(raw.prepare("SELECT COUNT(*) AS count FROM workspace_calibrations").get()).toEqual({ count: 2 });
    raw.close();
    git(root, "worktree", "remove", "--force", linkedRoot);
  });
});
