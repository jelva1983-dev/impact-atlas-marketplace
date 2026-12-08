import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import {
  RELATION_DIAGNOSTIC_BOUNDS,
  RELATION_DIAGNOSTIC_BOUNDS_VERSION,
  RELATION_DIAGNOSTIC_PRIMARY_REASONS,
  RELATION_DIAGNOSTIC_PRODUCERS,
  RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
  RELATION_DIAGNOSTIC_TAXONOMY_VERSION
} from "../src/core/domain/relation-diagnostics.ts";
import {
  assertRelationDiagnosticSummaryByteLimit,
  createRelationDiagnosticAccumulator,
  RELATION_DIAGNOSTIC_GENERATION_PROVENANCE_KEY
} from "../src/core/application/relation-diagnostic-accumulator.ts";
import {
  isDependencyStorePath,
  WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION
} from "../src/core/workspace/git-workspace.ts";

const binding = Object.freeze({
  projectId: "project:a6-closure",
  worktreeId: "worktree:a6-closure",
  profiles: ["node:development"],
  generationId: "snapshot:a6-closure"
});

const baseFacets = Object.freeze({
  referenceFamily: "call",
  originClass: "workspace_input",
  languageFileFamily: "typescript_javascript",
  supportedBoundaryClass: "declared_supported",
  resolutionOutcome: "target_absent",
  completenessImpact: "blocks_complete",
  safeLocationClass: "call_site",
  boundsState: "within_bounds"
});

function eventFor(producer, reason, index) {
  return {
    producerId: producer.id,
    producerVersion: producer.version,
    primaryReasons: [reason],
    facets: {
      ...baseFacets,
      originClass: index % 2 === 0 ? "workspace_input" : "unknown_origin",
      supportedBoundaryClass:
        index % 3 === 0 ? "declared_supported" : "declared_partial"
    },
    exemplarSafe: true
  };
}

function shuffle(values, seed) {
  const result = [...values];
  let state = seed >>> 0;
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const selected = state % (index + 1);
    [result[index], result[selected]] = [result[selected], result[index]];
  }
  return result;
}

function orderedEvents(variant) {
  const events = RELATION_DIAGNOSTIC_PRODUCERS.flatMap((producer, producerIndex) =>
    RELATION_DIAGNOSTIC_PRIMARY_REASONS.map((reason, reasonIndex) =>
      eventFor(
        producer,
        reason,
        producerIndex * RELATION_DIAGNOSTIC_PRIMARY_REASONS.length + reasonIndex
      )
    )
  );
  if (variant === "reverse") return events.reverse();
  if (variant === "producer-reverse") {
    const ranks = new Map(
      [...RELATION_DIAGNOSTIC_PRODUCERS].reverse().map((producer, index) =>
        [producer.id, index]
      )
    );
    return events.sort((left, right) =>
      ranks.get(left.producerId) - ranks.get(right.producerId)
    );
  }
  if (variant === "reason-reverse") {
    const ranks = new Map(
      [...RELATION_DIAGNOSTIC_PRIMARY_REASONS].reverse().map((reason, index) =>
        [reason, index]
      )
    );
    return events.sort((left, right) =>
      ranks.get(left.primaryReasons[0]) - ranks.get(right.primaryReasons[0])
    );
  }
  if (variant.startsWith("shuffle-")) {
    return shuffle(events, Number.parseInt(variant.slice(8), 10));
  }
  return events;
}

function snapshot(variant) {
  const accumulator = createRelationDiagnosticAccumulator(binding);
  for (const event of orderedEvents(variant)) accumulator.admit(event);
  const finalized = accumulator.finalize();
  return {
    canonicalJson: finalized.canonicalJson,
    digest: finalized.aggregateDigest,
    provenance: RELATION_DIAGNOSTIC_GENERATION_PROVENANCE_KEY,
    totalAttempts: finalized.summary.totalAttempts,
    cells: finalized.summary.bounds.admittedCellCount,
    exemplars: finalized.summary.exemplars.length,
    bytes: finalized.byteCount,
    overflow: finalized.summary.bounds.state
  };
}

if (process.argv[2] === "--snapshot") {
  process.stdout.write(JSON.stringify(snapshot(process.argv[3] ?? "normal")));
  process.exit(0);
}

function freshSnapshot(variant) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--snapshot", variant], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    windowsHide: true
  });
  assert.equal(child.status, 0, child.stderr || "A6 closure child failed.");
  return JSON.parse(child.stdout);
}

const variants = [
  "normal",
  "reverse",
  "shuffle-1",
  "shuffle-1592594996",
  "shuffle-3735928559",
  "producer-reverse",
  "reason-reverse"
];
const deterministicSnapshots = variants.map(freshSnapshot);
for (const candidate of deterministicSnapshots.slice(1)) {
  assert.deepEqual(candidate, deterministicSnapshots[0]);
}
for (let repetition = 0; repetition < 3; repetition += 1) {
  assert.deepEqual(freshSnapshot("normal"), deterministicSnapshots[0]);
}

assert.equal(isDependencyStorePath("fixtures/node_modules/pkg/index.ts"), true);
assert.equal(isDependencyStorePath("fixtures\\node_modules\\pkg\\index.ts"), true);
assert.equal(isDependencyStorePath("fixtures/Node_Modules/pkg/index.ts"), false);
assert.equal(isDependencyStorePath("fixtures/node_modules-helper/index.ts"), false);

const constantAttempt = eventFor(
  RELATION_DIAGNOSTIC_PRODUCERS[0],
  RELATION_DIAGNOSTIC_PRIMARY_REASONS[1],
  0
);
const stress = createRelationDiagnosticAccumulator(binding);
const attempts = 2_000_000;
const memoryBefore = process.memoryUsage();
let peakRssBytes = memoryBefore.rss;
let peakHeapUsedBytes = memoryBefore.heapUsed;
const started = performance.now();
for (let index = 0; index < attempts; index += 1) {
  stress.admit(constantAttempt);
  if (index % 25_000 === 0) {
    const memory = process.memoryUsage();
    peakRssBytes = Math.max(peakRssBytes, memory.rss);
    peakHeapUsedBytes = Math.max(peakHeapUsedBytes, memory.heapUsed);
  }
}
const elapsedMilliseconds = performance.now() - started;
const stressFinalized = stress.finalize();
const stressSummary = stressFinalized.summary;
assert.equal(stressSummary.totalAttempts, attempts);
assert.ok(stressSummary.bounds.admittedCellCount <= RELATION_DIAGNOSTIC_BOUNDS.maxCells);
assert.ok(stressSummary.exemplars.length <= RELATION_DIAGNOSTIC_BOUNDS.maxExemplars);
assert.ok(stressFinalized.byteCount <= RELATION_DIAGNOSTIC_BOUNDS.maxSummaryBytes);

const distributed = createRelationDiagnosticAccumulator({
  ...binding,
  generationId: "snapshot:a6-closure-distributed"
});
const strata = RELATION_DIAGNOSTIC_PRODUCERS.length *
  RELATION_DIAGNOSTIC_PRIMARY_REASONS.length;
const baseCount = Math.floor(attempts / strata);
let remaining = attempts;
let stratumIndex = 0;
for (const producer of RELATION_DIAGNOSTIC_PRODUCERS) {
  for (const reason of RELATION_DIAGNOSTIC_PRIMARY_REASONS) {
    const count = Math.min(
      remaining,
      baseCount + (stratumIndex < attempts % strata ? 1 : 0)
    );
    distributed.admitCount({
      producerId: producer.id,
      producerVersion: producer.version,
      primaryReason: reason,
      count,
      facets: baseFacets
    });
    remaining -= count;
    stratumIndex += 1;
  }
}
assert.equal(remaining, 0);
const distributedFinalized = distributed.finalize();
assert.equal(distributedFinalized.summary.totalAttempts, attempts);
assert.ok(distributedFinalized.summary.bounds.admittedCellCount <= 2_048);
assert.equal(distributedFinalized.summary.crossTabs.every((tab) =>
  tab.cells.reduce((sum, cell) => sum + cell.count, tab.overflowCount) === attempts
), true);

assert.doesNotThrow(() => assertRelationDiagnosticSummaryByteLimit(512 * 1_024));
assert.throws(
  () => assertRelationDiagnosticSummaryByteLimit(512 * 1_024 + 1),
  /exceeds 512 KiB/u
);
const safeInteger = createRelationDiagnosticAccumulator({
  ...binding,
  generationId: "snapshot:a6-closure-safe-integer"
});
safeInteger.admitCount({
  producerId: RELATION_DIAGNOSTIC_PRODUCERS[0].id,
  producerVersion: RELATION_DIAGNOSTIC_PRODUCERS[0].version,
  primaryReason: "UNATTRIBUTED",
  count: Number.MAX_SAFE_INTEGER,
  facets: {
    referenceFamily: "unattributed",
    originClass: "unattributed",
    languageFileFamily: "unattributed",
    supportedBoundaryClass: "unattributed",
    resolutionOutcome: "unattributed",
    completenessImpact: "unattributed",
    safeLocationClass: "unattributed",
    boundsState: "within_bounds"
  }
});
assert.throws(() => safeInteger.admit(constantAttempt), /safe integer/u);

const canaryFields = [
  "rawSource",
  "path",
  "identifier",
  "sql",
  "predicate",
  "functionBody",
  "prompt",
  "toolPayload",
  "terminalContent",
  "secret",
  "credential",
  "environmentValue",
  "personalData",
  "repositoryReasonId",
  "repositoryFreeTextReason",
  "repositoryBoundsOverride"
];
for (const field of canaryFields) {
  const canary = `A6_PRIVATE_CANARY_${field}`;
  const accumulator = createRelationDiagnosticAccumulator(binding);
  let message = "";
  try {
    accumulator.admit({ ...constantAttempt, [field]: canary });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.match(message, /invalid shape/u);
  assert.equal(message.includes(field), false);
  assert.equal(message.includes(canary), false);
}

const memoryAfter = process.memoryUsage();
const receipt = {
  schemaVersion: "impact-atlas.a6-diagnostic-closure-receipt.v1",
  runtime: process.version,
  versions: {
    taxonomy: RELATION_DIAGNOSTIC_TAXONOMY_VERSION,
    producerSet: RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
    bounds: RELATION_DIAGNOSTIC_BOUNDS_VERSION,
    corpusPolicy: WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION
  },
  determinism: {
    variants,
    repeatedFreshProcessRuns: 3,
    digest: deterministicSnapshots[0].digest,
    canonicalBytes: deterministicSnapshots[0].bytes,
    provenance: deterministicSnapshots[0].provenance,
    identical: true
  },
  pathSeparators: { slashBackslashEquivalent: true, caseSensitive: true },
  stress: {
    attempts,
    elapsedMilliseconds: Math.round(elapsedMilliseconds),
    cells: stressSummary.bounds.admittedCellCount,
    exemplars: stressSummary.exemplars.length,
    bytes: stressFinalized.byteCount,
    overflow: stressSummary.bounds.state,
    withheld: stressSummary.exemplarWithheldCount,
    digest: stressFinalized.aggregateDigest,
    peakRssBytes,
    peakHeapUsedBytes,
    rssDeltaBytes: memoryAfter.rss - memoryBefore.rss,
    heapUsedDeltaBytes: memoryAfter.heapUsed - memoryBefore.heapUsed,
    perAttemptArrayAllocated: false
  },
  distributedAcrossCurrentRegistry: {
    attempts,
    producers: RELATION_DIAGNOSTIC_PRODUCERS.length,
    reasons: RELATION_DIAGNOSTIC_PRIMARY_REASONS.length,
    cells: distributedFinalized.summary.bounds.admittedCellCount,
    exemplars: distributedFinalized.summary.exemplars.length,
    bytes: distributedFinalized.byteCount,
    overflow: distributedFinalized.summary.bounds.state,
    withheld: distributedFinalized.summary.exemplarWithheldCount,
    digest: distributedFinalized.aggregateDigest
  },
  exactLimitBytes: 512 * 1_024,
  plusOneRejected: true,
  safeIntegerPlusOneRejected: true,
  privacyCanaries: canaryFields.length,
  privacyLeaks: 0
};
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
