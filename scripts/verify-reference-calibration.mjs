import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  LocalAtlasDaemon,
  discoverGitWorkspace,
  evaluateCalibrationReferenceRecall
} from "../dist/core/index.js";
import {
  createBuiltInDatabaseAdapterRegistry,
  prepareBuiltInSourceIntent
} from "../dist/adapters/database/index.js";
import { SqliteAtlasStore } from "../dist/adapters/sqlite/sqlite-atlas-store.js";
import { prepareCalibrationRecord } from "../dist/adapters/sqlite/sqlite-calibration-codec.js";

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || process.argv[index + 1] === undefined) {
    throw new Error(`Missing required ${name} argument.`);
  }
  return process.argv[index + 1];
}

function optionalArgument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function phaseMap(execution) {
  return Object.fromEntries(execution.phases.map((item) => [item.phase, {
    durationMs: item.durationMs,
    state: item.state,
    counts: item.counts,
    failureStatus: item.failureStatus,
    versionDigest: item.versionDigest
  }]));
}

function derivationDuration(execution) {
  const derivation = new Set([
    "capability_derivation", "module_discovery", "seed_proposal",
    "seed_validation", "profile_recommendation", "scoped_completeness",
    "golden_path_proposal_validation", "drift_evaluation"
  ]);
  return execution.phases
    .filter((item) => derivation.has(item.phase))
    .reduce((total, item) => total + item.durationMs, 0);
}

const root = path.resolve(argument("--root"));
const statePath = path.resolve(argument("--state"));
const oracle = JSON.parse(argument("--oracle-json"));
const boundaryAliases = JSON.parse(optionalArgument("--boundary-aliases-json") ?? "[]");
if (!Array.isArray(oracle)) throw new Error("The acceptance oracle must be an array.");
if (!Array.isArray(boundaryAliases)) throw new Error("Boundary aliases must be an array.");
if (existsSync(statePath)) throw new Error("Acceptance state must not exist before the cold run.");
mkdirSync(path.dirname(statePath), { recursive: true });

const profile = "node:development";
const store = new SqliteAtlasStore(statePath);
const daemon = new LocalAtlasDaemon(store, createBuiltInDatabaseAdapterRegistry());
let cold;
let warm;
let repeated;
try {
  const workspace = discoverGitWorkspace(root);
  const preparationStarted = performance.now();
  const prepared = prepareBuiltInSourceIntent(workspace, [profile]);
  const preparationDurationMs = performance.now() - preparationStarted;
  cold = await daemon.indexAndPublish(
    root,
    [profile],
    "full",
    prepared.analysisContextId,
    prepared.catalogs,
    undefined,
    undefined,
    prepared.graphExtensions,
    preparationDurationMs,
    prepared.performance
  );
  warm = await daemon.recalibrateCurrentSnapshot(discoverGitWorkspace(root), [profile]);
  repeated = await daemon.recalibrateCurrentSnapshot(discoverGitWorkspace(root), [profile]);
  if (warm === undefined || repeated === undefined) {
    throw new Error("Warm calibration reuse did not resolve the current generation.");
  }
} finally {
  store.close();
}

const coldCalibration = cold.index.calibrations?.[0];
const warmCalibration = warm.index.calibrations?.[0];
const repeatedCalibration = repeated.index.calibrations?.[0];
const coldExecution = cold.index.calibrationExecution;
const warmExecution = warm.index.calibrationExecution;
const repeatedExecution = repeated.index.calibrationExecution;
if (
  coldCalibration === undefined || warmCalibration === undefined ||
  repeatedCalibration === undefined || coldExecution === undefined ||
  warmExecution === undefined || repeatedExecution === undefined
) throw new Error("Acceptance calibration or execution receipt is missing.");

const recall = evaluateCalibrationReferenceRecall(coldCalibration.modules, oracle);
const record = prepareCalibrationRecord(coldCalibration);
const validated = coldCalibration.goldenPaths.filter((item) => item.validationState === "validated");
const proposed = coldCalibration.goldenPaths.filter((item) => item.validationState === "proposed");
const failed = coldCalibration.goldenPaths.filter((item) => item.validationState === "failed");
const entityById = new Map(cold.index.graph.entities.map((entity) => [entity.id, entity]));
const validatedCoverage = {
  forward: validated.some((item) => item.direction === "forward"),
  reverse: validated.some((item) => item.direction === "reverse"),
  crossModule: validated.some((item) => item.moduleIds.length > 1),
  authorization: validated.some((item) => item.requiredEdges.includes("grants_on") ||
    item.entityIds.some((id) => {
      const entity = entityById.get(id);
      return entity?.kind === "database_object" && entity.attributes.objectKind === "policy";
    })),
  routeToAction: validated.some((item) => {
    const kinds = new Set(item.entityIds.map((id) => entityById.get(id)?.kind));
    return kinds.has("route") && kinds.has("api_operation");
  }),
  actionToDatabase: validated.some((item) => {
    const kinds = new Set(item.entityIds.map((id) => entityById.get(id)?.kind));
    return item.direction === "forward" && kinds.has("api_operation") && kinds.has("database_object");
  }),
  reverseDatabaseConsumer: validated.some((item) => {
    const kinds = new Set(item.entityIds.map((id) => entityById.get(id)?.kind));
    return item.direction === "reverse" && kinds.has("api_operation") && kinds.has("database_object");
  }),
  linkedTest: validated.some((item) => item.linkedTestEntityIds.length > 0),
  expectedBoundary: boundaryAliases.length === 0 || validated.some((item) =>
    item.entityIds.some((id) => {
      const entity = entityById.get(id);
      const text = `${entity?.name ?? ""} ${JSON.stringify(entity?.attributes ?? {})}`.toLowerCase();
      return boundaryAliases.some((alias) => text.includes(String(alias).toLowerCase()));
    })
  )
};
const coldDerivationMs = derivationDuration(coldExecution);
const warmDerivationMs = derivationDuration(warmExecution);
const improvementRatio = warmExecution.totalDurationMs === 0
  ? Number.POSITIVE_INFINITY
  : coldExecution.totalDurationMs / warmExecution.totalDurationMs;
const anchorQualityRatio = coldCalibration.moduleQuality.moduleEligibleAnchors === 0
  ? 1
  : coldCalibration.moduleQuality.classifiedEligibleAnchors /
    coldCalibration.moduleQuality.moduleEligibleAnchors;
const semanticDigests = [
  coldCalibration.semanticDigest,
  warmCalibration.semanticDigest,
  repeatedCalibration.semanticDigest
];
const deterministic = new Set(semanticDigests).size === 1 &&
  digest(coldCalibration.modules.map((item) => item.moduleId)) === digest(warmCalibration.modules.map((item) => item.moduleId)) &&
  digest(coldCalibration.seeds.map((item) => item.seedId)) === digest(warmCalibration.seeds.map((item) => item.seedId)) &&
  digest(coldCalibration.profileRecommendations.map((item) => item.profileId)) === digest(warmCalibration.profileRecommendations.map((item) => item.profileId)) &&
  digest(coldCalibration.scopedCompleteness.map((item) => item.scopeId)) === digest(warmCalibration.scopedCompleteness.map((item) => item.scopeId)) &&
  digest(coldCalibration.goldenPaths.map((item) => item.pathId)) === digest(warmCalibration.goldenPaths.map((item) => item.pathId));
const validLifecycle = ["calibrated", "partially_calibrated"].includes(coldCalibration.lifecycleState) &&
  ["calibrated", "partially_calibrated"].includes(warmCalibration.lifecycleState) &&
  warmCalibration.validationReceipt.driftStatus === "current";
const performancePassed = improvementRatio >= 3 &&
  warmDerivationMs <= coldDerivationMs * 0.2 &&
  warm.index.statistics.changedFiles.length === 0 &&
  warmExecution.phases.find((item) => item.phase === "graph_refresh_extraction")?.state === "skipped";
const qualityPassed = recall.recall >= 0.8 && anchorQualityRatio >= 0.8 && deterministic;
const pathPassed = validated.length >= 6 &&
  new Set(validated.flatMap((item) => item.moduleIds)).size >= 4 &&
  Object.values(validatedCoverage).every(Boolean);

const raw = new DatabaseSync(statePath, { readOnly: true });
const eligibilityRows = raw.prepare("SELECT COUNT(*) AS count FROM calibration_entity_eligibility").get().count;
const generationRows = raw.prepare("SELECT COUNT(*) AS count FROM generations").get().count;
raw.close();

const output = {
  root,
  profile,
  generation: cold.index.graph.snapshotId,
  lifecycle: coldCalibration.lifecycleState,
  warmLifecycle: warmCalibration.lifecycleState,
  driftStatus: warmCalibration.validationReceipt.driftStatus,
  observedDrift: warmCalibration.validationReceipt.observedDrift.length,
  cold: {
    totalDurationMs: coldExecution.totalDurationMs,
    calibrationDerivationMs: coldDerivationMs,
    phases: phaseMap(coldExecution),
    files: cold.index.statistics.indexedFiles,
    changedFiles: cold.index.statistics.changedFiles.length,
    entities: cold.index.statistics.entities,
    edges: cold.index.statistics.edges,
    performance: cold.index.statistics.performance
  },
  warm: {
    totalDurationMs: warmExecution.totalDurationMs,
    calibrationDerivationMs: warmDerivationMs,
    phases: phaseMap(warmExecution),
    changedFiles: warm.index.statistics.changedFiles.length,
    generationCacheHit: warm.index.statistics.generationCacheHit,
    reusedSections: warmExecution.reusedSections,
    recomputedSections: warmExecution.recomputedSections
  },
  repeatedWarm: {
    totalDurationMs: repeatedExecution.totalDurationMs,
    semanticDigest: repeatedCalibration.semanticDigest
  },
  improvementRatio,
  warmCalibrationRatio: coldDerivationMs === 0 ? 0 : warmDerivationMs / coldDerivationMs,
  semanticDigests,
  deterministic,
  capabilities: coldCalibration.capabilities.reduce((counts, item) => {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
    return counts;
  }, {}),
  moduleQuality: coldCalibration.moduleQuality,
  anchorQualityRatio,
  eligibilityCounts: coldCalibration.eligibilityCounts,
  eligibilityRows,
  modules: coldCalibration.modules.length,
  seeds: coldCalibration.seeds.length,
  profileRecommendations: coldCalibration.profileRecommendations.map((item) => ({
    profileId: item.profileId,
    availability: item.generationAvailability
  })),
  recall,
  scopedCompleteness: {
    total: coldCalibration.scopedCompleteness.length,
    byKind: coldCalibration.scopedCompleteness.reduce((counts, item) => {
      counts[item.scopeKind] = (counts[item.scopeKind] ?? 0) + 1;
      return counts;
    }, {}),
    byState: coldCalibration.scopedCompleteness.reduce((counts, item) => {
      counts[item.state] = (counts[item.state] ?? 0) + 1;
      return counts;
    }, {}),
    repository: coldCalibration.scopedCompleteness
      .filter((item) => item.scopeKind === "repository")
      .map((item) => ({
        scopeId: item.scopeId,
        state: item.state,
        boundaries: item.boundaries.length,
        irrelevantGlobalBoundaryCount: item.irrelevantGlobalBoundaryCount,
        coverage: item.coverage
      })),
    maximumUnrelatedGlobalBoundaryCount: Math.max(
      0,
      ...coldCalibration.scopedCompleteness.map((item) =>
        item.irrelevantGlobalBoundaryCount
      )
    )
  },
  goldenPaths: {
    proposed: proposed.length,
    validated: validated.length,
    failed: failed.length,
    coverage: validatedCoverage,
    validatedDetails: validated.map((item) => ({
      pathId: item.pathId,
      direction: item.direction,
      moduleIds: item.moduleIds,
      requiredEdges: item.requiredEdges,
      linkedTests: item.linkedTestEntityIds.length,
      terminal: item.expectedTerminalEntityId,
      completeness: item.completeness?.state
    }))
  },
  testMappings: coldCalibration.testMappings.length,
  state: {
    databaseBytes: statSync(statePath).size,
    recordBytes: record.recordBytes,
    storedRecordBytes: record.storageBytes,
    receiptBytes: record.receiptBytes,
    generationRows,
    truncated: coldCalibration.truncated
  },
  gates: {
    validLifecycle,
    performancePassed,
    qualityPassed,
    pathPassed,
    passed: validLifecycle && performancePassed && qualityPassed && pathPassed
  }
};

process.stdout.write(`${JSON.stringify(output)}\n`);
if (!output.gates.passed) process.exitCode = 2;
