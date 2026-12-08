import { describe, expect, it } from "vitest";

import * as corePackageExports from "../../src/core/index.js";
import {
  GENERATED_TYPES_DIAGNOSTIC_PRODUCER,
  RELATION_DIAGNOSTIC_BOUNDS,
  RELATION_DIAGNOSTIC_PRIMARY_REASONS,
  RELATION_DIAGNOSTIC_PRODUCERS,
  type RelationDiagnosticAttempt,
  type RelationDiagnosticFacets
} from "../../src/core/domain/relation-diagnostics.js";
import {
  assertRelationDiagnosticSummaryByteLimit,
  createRelationDiagnosticAccumulator,
  RelationDiagnosticAccumulator,
  RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS,
  validatePersistedRelationDiagnostics
} from "../../src/core/application/relation-diagnostic-accumulator.js";

const binding = Object.freeze({
  projectId: "project:test",
  worktreeId: "worktree:test",
  profiles: ["node:development"],
  generationId: "snapshot:test"
});

const baseFacets: RelationDiagnosticFacets = Object.freeze({
  referenceFamily: "call",
  originClass: "workspace_input",
  languageFileFamily: "typescript_javascript",
  supportedBoundaryClass: "declared_supported",
  resolutionOutcome: "target_absent",
  completenessImpact: "blocks_complete",
  safeLocationClass: "call_site",
  boundsState: "within_bounds"
});

function attempt(
  primaryReason: RelationDiagnosticAttempt["primaryReasons"][number] =
    "TS_CALL_TARGET_ABSENT",
  facets: RelationDiagnosticFacets = baseFacets,
  exemplarSafe = true
): RelationDiagnosticAttempt {
  return {
    producerId: "typescript_graph_builder",
    producerVersion: "4",
    primaryReasons: [primaryReason],
    facets,
    exemplarSafe
  };
}

function fixedShuffle<T>(values: readonly T[]): T[] {
  const result = [...values];
  let state = 0x5eed1234;
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const selected = state % (index + 1);
    [result[index], result[selected]] = [result[selected]!, result[index]!];
  }
  return result;
}

function digestFor(events: readonly RelationDiagnosticAttempt[]): {
  readonly digest: string;
  readonly exemplars: unknown;
  readonly json: string;
} {
  const accumulator = createRelationDiagnosticAccumulator(binding);
  for (const event of events) accumulator.admit(event);
  const finalized = accumulator.finalize();
  return {
    digest: finalized.aggregateDigest,
    exemplars: finalized.summary.exemplars,
    json: finalized.canonicalJson
  };
}

function syntheticDefinition(
  producerCount: number,
  reasonCount: number,
  crossTabCount: number
): any {
  const producers = Array.from({ length: producerCount }, (_, index) => ({
    id: `test_producer_${String(index + 1).padStart(2, "0")}`,
    version: "1"
  }));
  const primaryReasons = Array.from(
    { length: reasonCount },
    (_, index) => `TEST_REASON_${String(index + 1).padStart(2, "0")}`
  );
  return {
    producers,
    primaryReasons,
    crossTabs: Array.from({ length: crossTabCount }, (_, index) => ({
      id: `test_tab_${String(index + 1).padStart(2, "0")}`,
      facet: "primaryReason",
      values: primaryReasons
    }))
  };
}

function syntheticAttempt(
  producerId: string,
  primaryReason: string,
  facets: RelationDiagnosticFacets = baseFacets
): any {
  return {
    producerId,
    producerVersion: "1",
    primaryReasons: [primaryReason],
    facets,
    exemplarSafe: true
  };
}

describe("bounded relation diagnostic accumulator", () => {
  it("reconciles exact totals, canonical cross-tabs, digest, and count admission", () => {
    const accumulator = createRelationDiagnosticAccumulator(binding);
    accumulator.admit(attempt());
    accumulator.admit(attempt("TS_CALL_CALLER_ABSENT", {
      ...baseFacets,
      resolutionOutcome: "source_absent"
    }));
    accumulator.admitCount({
      producerId: "typescript_extractor",
      producerVersion: "2",
      primaryReason: "UNATTRIBUTED",
      count: 7,
      facets: RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS
    });
    const finalized = accumulator.finalize();
    expect(finalized.summary.totalAttempts).toBe(9);
    expect(
      finalized.summary.producerTotals.reduce((sum, item) => sum + item.count, 0)
    ).toBe(9);
    expect(
      finalized.summary.primaryReasonTotals.reduce(
        (sum, item) => sum + item.count,
        0
      )
    ).toBe(9);
    for (const tab of finalized.summary.crossTabs) {
      expect(tab.total).toBe(9);
      expect(
        tab.cells.reduce((sum, cell) => sum + cell.count, tab.overflowCount)
      ).toBe(9);
    }
    expect(finalized.aggregateDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(finalized.byteCount).toBe(
      Buffer.byteLength(finalized.canonicalJson, "utf8")
    );
    expect(finalized.byteCount).toBeLessThanOrEqual(
      RELATION_DIAGNOSTIC_BOUNDS.maxSummaryBytes
    );
    expect(accumulator.finalize()).toBe(finalized);
  });

  it("is stable under forward, reverse, and fixed randomized ordering", () => {
    const variants: RelationDiagnosticFacets[] = [
      baseFacets,
      { ...baseFacets, referenceFamily: "import", safeLocationClass: "import_site" },
      { ...baseFacets, referenceFamily: "export", safeLocationClass: "export_site" },
      { ...baseFacets, originClass: "generated_input" },
      { ...baseFacets, supportedBoundaryClass: "declared_partial" },
      { ...baseFacets, boundsState: "producer_bounded" }
    ];
    const events = variants.flatMap((facets, index) => [
      attempt(
        RELATION_DIAGNOSTIC_PRIMARY_REASONS[
          (index % (RELATION_DIAGNOSTIC_PRIMARY_REASONS.length - 1)) + 1
        ],
        facets
      ),
      attempt("TS_CALL_TARGET_ABSENT", facets)
    ]);
    const forward = digestFor(events);
    const reverse = digestFor([...events].reverse());
    const randomized = digestFor(fixedShuffle(events));
    expect(reverse).toEqual(forward);
    expect(randomized).toEqual(forward);
  });

  it("counts duplicate attempts exactly while deduplicating safe exemplar tuples", () => {
    const accumulator = createRelationDiagnosticAccumulator(binding);
    for (let index = 0; index < 10; index += 1) {
      accumulator.admit(attempt());
    }
    const summary = accumulator.finalize().summary;
    expect(summary.totalAttempts).toBe(10);
    expect(summary.exemplars).toHaveLength(1);
    expect(summary.exemplarWithheldCount).toBe(9);
  });

  it("rejects missing/duplicate reasons, unknown registries, and unsafe integer overflow", () => {
    const missing = createRelationDiagnosticAccumulator(binding);
    expect(() => missing.admit({ ...attempt(), primaryReasons: [] })).toThrow(
      /exactly one registered primary reason/u
    );
    const duplicate = createRelationDiagnosticAccumulator(binding);
    expect(() => duplicate.admit({
      ...attempt(),
      primaryReasons: ["TS_CALL_TARGET_ABSENT", "TS_CALL_TARGET_ABSENT"]
    })).toThrow(/exactly one registered primary reason/u);
    const unknownReason = createRelationDiagnosticAccumulator(binding);
    expect(() => unknownReason.admit({
      ...attempt(),
      primaryReasons: ["REPOSITORY_DEFINED_REASON" as any]
    })).toThrow(/registered primary reason/u);
    const unknownProducer = createRelationDiagnosticAccumulator(binding);
    expect(() => unknownProducer.admit({
      ...attempt(),
      producerId: "repository_defined_producer" as any
    })).toThrow(/producer identity/u);

    const overflow = createRelationDiagnosticAccumulator(binding);
    overflow.admitCount({
      producerId: "typescript_extractor",
      producerVersion: "2",
      primaryReason: "UNATTRIBUTED",
      count: Number.MAX_SAFE_INTEGER,
      facets: RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS
    });
    expect(() => overflow.admit(attempt())).toThrow(/safe integer/u);
  });

  it("applies the fifth-per-stratum and 257th-global exemplar bounds", () => {
    const perStratum = createRelationDiagnosticAccumulator(binding);
    const facets: RelationDiagnosticFacets[] = [
      baseFacets,
      { ...baseFacets, originClass: "generated_input" },
      { ...baseFacets, originClass: "dependency_input" },
      { ...baseFacets, originClass: "external_input" },
      { ...baseFacets, originClass: "unknown_origin" }
    ];
    for (const value of facets) perStratum.admit(attempt(undefined, value));
    const bounded = perStratum.finalize().summary;
    expect(bounded.exemplars).toHaveLength(4);
    expect(bounded.exemplarWithheldCount).toBe(1);

    const definition = syntheticDefinition(32, 64, 1);
    const global = RelationDiagnosticAccumulator.createForDefinition(
      binding,
      definition
    );
    let admitted = 0;
    for (const producer of definition.producers) {
      for (const reason of definition.primaryReasons) {
        global.admit(syntheticAttempt(producer.id, reason));
        admitted += 1;
        if (admitted === 257) break;
      }
      if (admitted === 257) break;
    }
    const globalSummary = global.finalize().summary;
    expect(globalSummary.totalAttempts).toBe(257);
    expect(globalSummary.exemplars).toHaveLength(256);
    expect(globalSummary.exemplarWithheldCount).toBe(1);
  });

  it("fails the 33rd producer, 65th reason, and ninth cross-tab definitions", () => {
    expect(() => RelationDiagnosticAccumulator.createForDefinition(
      binding,
      syntheticDefinition(33, 1, 1)
    )).toThrow(/producer registry exceeds/u);
    expect(() => RelationDiagnosticAccumulator.createForDefinition(
      binding,
      syntheticDefinition(1, 65, 1)
    )).toThrow(/reason registry exceeds/u);
    expect(() => RelationDiagnosticAccumulator.createForDefinition(
      binding,
      syntheticDefinition(1, 1, 9)
    )).toThrow(/cross-tab registry exceeds/u);
    expect(() => RelationDiagnosticAccumulator.createForDefinition(
      binding,
      syntheticDefinition(32, 64, 8)
    )).not.toThrow();
  });

  it("routes the 2,049th combined cell to explicit deterministic overflow", () => {
    const definition = syntheticDefinition(32, 64, 1);
    const accumulator = RelationDiagnosticAccumulator.createForDefinition(
      binding,
      definition
    );
    const events: any[] = definition.producers.flatMap((producer: any) =>
      definition.primaryReasons.map((reason: string) =>
        syntheticAttempt(producer.id, reason)
      )
    );
    for (const event of fixedShuffle(events)) accumulator.admit(event);
    const summary = accumulator.finalize().summary;
    expect(summary.totalAttempts).toBe(2_048);
    expect(summary.bounds.admittedCellCount).toBe(2_048);
    expect(summary.bounds.state).toBe("overflow");
    expect(summary.crossTabs[0]?.overflowCount).toBe(97);
    expect(summary.crossTabs[0]?.total).toBe(2_048);
  });

  it("keeps high-volume input memory/cardinality bounded by cells and exemplars", () => {
    const accumulator = createRelationDiagnosticAccumulator(binding);
    for (let index = 0; index < 50_000; index += 1) {
      accumulator.admit(attempt(
        index % 2 === 0
          ? "TS_CALL_TARGET_ABSENT"
          : "TS_CALL_CALLER_ABSENT",
        index % 3 === 0
          ? baseFacets
          : { ...baseFacets, originClass: "unknown_origin" }
      ));
    }
    const summary = accumulator.finalize().summary;
    expect(summary.totalAttempts).toBe(50_000);
    expect(summary.bounds.admittedCellCount).toBeLessThanOrEqual(2_048);
    expect(summary.exemplars.length).toBeLessThanOrEqual(8);
    expect(summary.byteCount).toBeLessThan(512 * 1_024);
  });

  it("rejects arbitrary privacy/authority fields without echoing their names or values", () => {
    for (const field of [
      "rawPath",
      "sourceBody",
      "sql",
      "policyPredicate",
      "prompt",
      "toolPayload",
      "terminalOutput",
      "secret",
      "credential",
      "environmentValue",
      "privateReasoning",
      "repositoryBounds",
      "repositoryExclusionAuthority"
    ]) {
      const accumulator = createRelationDiagnosticAccumulator(binding);
      const canary = "PRIVATE_CANARY_DO_NOT_RETAIN";
      const invalid = { ...attempt(), [field]: canary };
      let message = "";
      try {
        accumulator.admit(invalid as any);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/invalid shape/u);
      expect(message).not.toContain(field);
      expect(message).not.toContain(canary);
    }
  });

  it("accepts exactly 512 KiB and rejects the plus-one byte count", () => {
    expect(() => assertRelationDiagnosticSummaryByteLimit(512 * 1_024))
      .not.toThrow();
    expect(() => assertRelationDiagnosticSummaryByteLimit(512 * 1_024 + 1))
      .toThrow(/exceeds 512 KiB/u);
  });

  it("rejects project, worktree, profile, and generation binding mismatch", () => {
    const accumulator = createRelationDiagnosticAccumulator(binding);
    accumulator.admit(attempt());
    const summary = accumulator.finalize().summary;
    for (const mismatched of [
      { ...binding, projectId: "project:different" },
      { ...binding, worktreeId: "worktree:different" },
      { ...binding, profiles: ["browser:production"] },
      { ...binding, generationId: "snapshot:different" }
    ]) {
      expect(() => validatePersistedRelationDiagnostics(
        summary,
        mismatched
      )).toThrow(/generation binding/u);
    }
  });

  it("rejects legacy generated-types producers in a current diagnostic summary", () => {
    const accumulator = createRelationDiagnosticAccumulator(binding);
    accumulator.admitCount({
      producerId: GENERATED_TYPES_DIAGNOSTIC_PRODUCER.id,
      producerVersion: GENERATED_TYPES_DIAGNOSTIC_PRODUCER.version,
      primaryReason: "DB_REFERENCE_TARGET_ABSENT",
      count: 1,
      facets: { ...baseFacets, referenceFamily: "database_reference" }
    });
    const current = accumulator.finalize().summary;
    expect(validatePersistedRelationDiagnostics(current, binding).summary).toEqual(current);

    const wrongProducer = {
      ...current,
      producerTotals: current.producerTotals.map((row) => ({ ...row, producerVersion: "0.2.0" }))
    };
    expect(() => validatePersistedRelationDiagnostics(wrongProducer, binding))
      .toThrow(/producer totals are invalid/u);
    expect(() => validatePersistedRelationDiagnostics(wrongProducer, binding, { allowLegacyTaxonomy: true }))
      .toThrow(/producer totals are invalid/u);
  });

  it("keeps the production producer and reason registries closed and bounded", () => {
    expect(RELATION_DIAGNOSTIC_PRODUCERS).toHaveLength(8);
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).toHaveLength(64);
    expect(RELATION_DIAGNOSTIC_PRODUCERS.length).toBeLessThanOrEqual(32);
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS.length).toBeLessThanOrEqual(64);
  });

  it("does not expose test-definition hooks or encode defect/quality inference", () => {
    expect(corePackageExports).not.toHaveProperty("RelationDiagnosticAccumulator");
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).not.toContain("EXPECTED_UNKNOWN");
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).not.toContain("CAPABILITY_GAP");
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).not.toContain("LIKELY_DEFECT");

    const accumulator = createRelationDiagnosticAccumulator(binding);
    accumulator.admit(attempt());
    expect(JSON.stringify(accumulator.finalize().summary)).not.toMatch(
      /EXPECTED_UNKNOWN|CAPABILITY_GAP|LIKELY_DEFECT|defect|quality|severity|confidence/iu
    );
  });
});
