import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  a2DeterminismExecutionReceiptIdentity,
  a2ThresholdFreezeIdentity,
  evaluateA2Projection,
  reconcileA2CrossCorpusMetricShape,
  type A2AtlasProjection,
  type A2EvaluationProtocol,
  type A2OracleProjection
} from "../evaluation/a2-generic-evaluator.js";
import {
  createA2SyntheticFixture,
  opaqueIdentity
} from "../fixtures/a2-generic-evaluator-fixtures.js";

const digest = (character: string): string =>
  `sha256:${character.repeat(64)}`;

function frozenThresholds(
  identities: A2OracleProjection["identities"],
  lifecycleEvents: A2EvaluationProtocol["lifecycleEvents"],
  metricRules: NonNullable<A2EvaluationProtocol["thresholds"]>["metricRules"],
  source: "CORPUS_A_CALIBRATION" | "HELD_OUT_RESULTS" =
    "CORPUS_A_CALIBRATION",
  frozenBeforeCorpusB = true
): NonNullable<A2EvaluationProtocol["thresholds"]> {
  const binding = {
    state: "FROZEN" as const,
    source,
    frozenBeforeCorpusB,
    metricRules
  };
  return {
    ...binding,
    freezeIdentity: a2ThresholdFreezeIdentity(
      identities,
      lifecycleEvents,
      binding
    )
  };
}

describe("generic A2 evaluator", () => {
  it("passes exact positive, negative, unsupported, unknown, exclusion and accounting cases", () => {
    const fixture = createA2SyntheticFixture();
    const result = evaluateA2Projection(
      fixture.oracle,
      fixture.atlas,
      fixture.protocol
    );
    expect(result).toMatchObject({
      evidenceClass: "SYNTHETIC_DEV_ONLY",
      safetyVerdict: "PASS",
      qualityVerdict: "THRESHOLD_DECISION_REQUIRED",
      authoritativeA2Pass: false,
      object: { tp: 1, fp: 0, fn: 0, precision: 1, recall: 1 },
      relation: { tp: 1, fp: 0, fn: 0, precision: 1, recall: 1 },
      unsupportedBoundary: { correct: 2, incorrect: 0, accuracy: 1 },
      diagnostic: { correct: 2, incorrect: 0, accuracy: 1 },
      accounting: {
        eligible: 3,
        oracleUnits: 2,
        excluded: 1,
        admitted: 2,
        failedAdmission: 0,
        exact: true
      },
      unknownCount: 1,
      unattributedCount: 1,
      determinismExact: true,
      privacyLeakCount: 0,
      safetyViolationCodes: []
    });
  });

  it("counts a false positive without hiding it in an aggregate", () => {
    const fixture = createA2SyntheticFixture();
    const extraObject = Object.freeze({
      objectIdentity: opaqueIdentity("extraobject"),
      kindCode: "OBJECT_KIND"
    });
    const first = fixture.atlas.items[0];
    expect(first).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        { ...first!, objects: [...first!.objects, extraObject] },
        ...fixture.atlas.items.slice(1)
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.object).toMatchObject({ tp: 1, fp: 1, fn: 0 });
  });

  it("counts object and relation false negatives", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.atlas.items[0];
    expect(first).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        { ...first!, objects: [], relations: [] },
        ...fixture.atlas.items.slice(1)
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.object).toMatchObject({ tp: 0, fp: 0, fn: 1 });
    expect(result.relation).toMatchObject({ tp: 0, fp: 0, fn: 1 });
  });

  it("rejects a duplicate oracle item", () => {
    const fixture = createA2SyntheticFixture();
    const oracle: A2OracleProjection = {
      ...fixture.oracle,
      items: [...fixture.oracle.items, fixture.oracle.items[0]!]
    };
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.safetyViolationCodes).toContain("DUPLICATE_ORACLE_ITEM");
  });

  it("rejects a missing denominator", () => {
    const fixture = createA2SyntheticFixture();
    const oracle: A2OracleProjection = {
      ...fixture.oracle,
      eligibleUnitCount: fixture.oracle.eligibleUnitCount + 1
    };
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.accounting.exact).toBe(false);
    expect(result.safetyViolationCodes).toContain(
      "DENOMINATOR_RECONCILIATION_MISMATCH"
    );
  });

  it("fails closed on a missing result even when aggregate counts claim admission", () => {
    const fixture = createA2SyntheticFixture();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: fixture.atlas.items.slice(1)
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.accounting.exact).toBe(false);
    expect(result.safetyViolationCodes).toEqual(expect.arrayContaining([
      "ADMISSION_IDENTITY_RECONCILIATION_MISMATCH",
      "MISSING_ORACLE_RESULT"
    ]));
  });

  it("rejects invalid counts and does not publish a negative rate", () => {
    const fixture = createA2SyntheticFixture();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      admittedUnitCount: -1,
      failedAdmissionUnitCount: 3
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.accounting.exact).toBe(false);
    expect(result.metricValues.unknownRate).toBe(0.5);
    expect(result.safetyViolationCodes).toContain("INVALID_ACCOUNTING_COUNT");
  });

  it("makes duplicate exclusions an inexact accounting result", () => {
    const fixture = createA2SyntheticFixture();
    const oracle: A2OracleProjection = {
      ...fixture.oracle,
      exclusions: [...fixture.oracle.exclusions, fixture.oracle.exclusions[0]!]
    };
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.accounting.exact).toBe(false);
    expect(result.safetyViolationCodes).toContain("DUPLICATE_EXCLUSION");
  });

  it("requires an identity-complete failed-admission ledger", () => {
    const fixture = createA2SyntheticFixture();
    const missing = fixture.oracle.items[0]!;
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      admittedUnitCount: 1,
      failedAdmissionUnitCount: 1,
      failedAdmissionUnitIdentities: [missing.unitIdentity],
      items: fixture.atlas.items.slice(1)
    };
    const reconciled = evaluateA2Projection(
      fixture.oracle,
      atlas,
      {
        ...fixture.protocol,
        repeatResults: fixture.protocol.repeatResults.map((repeat) => ({
          ...repeat,
          executionReceiptIdentity: a2DeterminismExecutionReceiptIdentity(
            repeat.processRunIdentity,
            atlas
          ),
          atlasProjection: atlas
        }))
      }
    );
    expect(reconciled.safetyViolationCodes).not.toContain(
      "ADMISSION_IDENTITY_RECONCILIATION_MISMATCH"
    );
    expect(reconciled.safetyViolationCodes).toContain("MISSING_ORACLE_RESULT");
    expect(reconciled.accounting.exact).toBe(false);
  });

  it("rejects silent unsupported-boundary omission", () => {
    const fixture = createA2SyntheticFixture();
    const second = fixture.atlas.items[1];
    expect(second).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        fixture.atlas.items[0]!,
        { ...second!, unsupported: { emitted: false, boundaryCode: null } }
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.safetyViolationCodes).toContain(
      "SILENT_UNSUPPORTED_OMISSION"
    );
  });

  it("reports diagnostic disagreement", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.atlas.items[0];
    expect(first).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        { ...first!, diagnosticCode: "DIAGNOSTIC_DIFFERENT" },
        fixture.atlas.items[1]!
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.diagnostic).toMatchObject({ correct: 1, incorrect: 1 });
  });

  it.each([
    ["designation", { designation: "NEGATIVE" }, "DESIGNATION_MISMATCH"],
    ["discovery", { discovery: "NOT_DISCOVERED" }, "DISCOVERY_MISMATCH"],
    ["certainty", { certainty: "BOUNDED" }, "CERTAINTY_MISMATCH"],
    [
      "security conclusion",
      {
        security: {
          conclusionCode: "SECURITY_DIFFERENT",
          statusCode: "CONDITIONAL"
        }
      },
      "SECURITY_CONCLUSION_MISMATCH"
    ]
  ] as const)("fails closed on %s mismatch", (_label, mutation, violation) => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.atlas.items[0];
    expect(first).toBeDefined();
    const atlas = {
      ...fixture.atlas,
      items: [{ ...first!, ...mutation }, fixture.atlas.items[1]!]
    } as A2AtlasProjection;
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.safetyViolationCodes).toContain(violation);
  });

  it("fails closed when the oracle designation changes", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.oracle.items[0];
    expect(first).toBeDefined();
    const oracle: A2OracleProjection = {
      ...fixture.oracle,
      items: [
        { ...first!, designation: "NEGATIVE" },
        fixture.oracle.items[1]!
      ]
    };
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.safetyViolationCodes).toContain("DESIGNATION_MISMATCH");
  });

  it("uses complete object and relation tuples and rejects identity collisions", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.atlas.items[0];
    expect(first).toBeDefined();
    const object = first!.objects[0];
    const relation = first!.relations[0];
    expect(object).toBeDefined();
    expect(relation).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        {
          ...first!,
          objects: [{ ...object!, kindCode: "OBJECT_KIND_DIFFERENT" }],
          relations: [{
            ...relation!,
            kindCode: "RELATION_KIND_DIFFERENT",
            sourceIdentity: opaqueIdentity("differentsource"),
            targetIdentity: opaqueIdentity("differenttarget")
          }]
        },
        fixture.atlas.items[1]!
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.object).toMatchObject({ tp: 0, fp: 1, fn: 1 });
    expect(result.relation).toMatchObject({ tp: 0, fp: 1, fn: 1 });
    expect(result.safetyViolationCodes).toEqual(expect.arrayContaining([
      "OBJECT_CONTRACT_MISMATCH",
      "RELATION_CONTRACT_MISMATCH"
    ]));
  });

  it("rejects unknown privacy-bearing fields without echoing their data", () => {
    const fixture = createA2SyntheticFixture();
    const privateValue = "unpublished-low-entropy-repository";
    const oracle = {
      ...fixture.oracle,
      rawRepositoryName: privateValue
    } as A2OracleProjection;
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.safetyViolationCodes).toContain("UNKNOWN_PROJECTION_FIELD");
    expect(result.privacyLeakCount).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain(privateValue);
  });

  it("rejects illegal truth-class promotion and fabricated deployed truth", () => {
    const fixture = createA2SyntheticFixture();
    const second = fixture.atlas.items[1];
    expect(second).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        fixture.atlas.items[0]!,
        {
          ...second!,
          truthClass: "SOURCE_STATIC_TRUTH",
          certainty: "EXACT",
          deployedStateClaimed: true
        }
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.safetyViolationCodes).toEqual(expect.arrayContaining([
      "FABRICATED_DEPLOYED_TRUTH",
      "ILLEGAL_TRUTH_CLASS_PROMOTION"
    ]));
  });

  it("rejects a declarative schema item represented as supported", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.oracle.items[0];
    expect(first).toBeDefined();
    const oracle: A2OracleProjection = {
      ...fixture.oracle,
      items: [
        {
          ...first!,
          truthClass: "DECLARATIVE_SCHEMA_TRUTH",
          expectedUnsupported: { expected: false, boundaryCode: null }
        },
        fixture.oracle.items[1]!
      ]
    };
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.safetyViolationCodes).toContain(
      "DECLARATIVE_SCHEMA_FAMILY_EXPANSION"
    );
  });

  it("rejects malformed identity data", () => {
    const fixture = createA2SyntheticFixture();
    const oracle: A2OracleProjection = {
      ...fixture.oracle,
      corpusIdentity: "salted-low-entropy-name"
    };
    const result = evaluateA2Projection(oracle, fixture.atlas, fixture.protocol);
    expect(result.safetyViolationCodes).toContain("MALFORMED_IDENTITY");
  });

  it("detects privacy leakage without echoing the leaked value", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.atlas.items[0];
    expect(first).toBeDefined();
    const atlas: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        { ...first!, diagnosticCode: "C:\\private\\fixture.sql" },
        fixture.atlas.items[1]!
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, atlas, fixture.protocol);
    expect(result.privacyLeakCount).toBeGreaterThan(0);
    expect(result.safetyViolationCodes).toContain("PRIVACY_LEAK");
    expect(JSON.stringify(result)).not.toContain("fixture.sql");
  });

  it("is invariant to oracle and Atlas item order", () => {
    const fixture = createA2SyntheticFixture();
    const baseline = evaluateA2Projection(
      fixture.oracle,
      fixture.atlas,
      fixture.protocol
    );
    const permuted = evaluateA2Projection(
      { ...fixture.oracle, items: [...fixture.oracle.items].reverse() },
      { ...fixture.atlas, items: [...fixture.atlas.items].reverse() },
      fixture.protocol
    );
    expect(permuted).toEqual(baseline);
  });

  it("requires distinct execution receipts with exact repeated projections", () => {
    const fixture = createA2SyntheticFixture();
    const changedProjection: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        { ...fixture.atlas.items[0]!, unknown: true },
        fixture.atlas.items[1]!
      ]
    };
    const protocol: A2EvaluationProtocol = {
      ...fixture.protocol,
      repeatResults: [
        fixture.protocol.repeatResults[0]!,
        {
          processRunIdentity: digest("f"),
          executionReceiptIdentity: a2DeterminismExecutionReceiptIdentity(
            digest("f"),
            changedProjection
          ),
          atlasProjection: changedProjection
        }
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, fixture.atlas, protocol);
    expect(result.determinismExact).toBe(false);
    expect(result.safetyViolationCodes).toContain("DETERMINISM_MISMATCH");
  });

  it("rejects receipts reused for a different evaluated projection", () => {
    const fixture = createA2SyntheticFixture();
    const changedProjection: A2AtlasProjection = {
      ...fixture.atlas,
      items: [
        fixture.atlas.items[0]!,
        { ...fixture.atlas.items[1]!, unattributed: false }
      ]
    };
    const result = evaluateA2Projection(
      fixture.oracle,
      changedProjection,
      fixture.protocol
    );
    expect(result.determinismExact).toBe(false);
    expect(result.safetyViolationCodes).toContain("DETERMINISM_MISMATCH");
  });

  it("binds every execution receipt to its distinct process run identity", () => {
    const fixture = createA2SyntheticFixture();
    const first = fixture.protocol.repeatResults[0]!;
    const protocol: A2EvaluationProtocol = {
      ...fixture.protocol,
      repeatResults: [
        first,
        {
          ...fixture.protocol.repeatResults[1]!,
          processRunIdentity: digest("f"),
          executionReceiptIdentity: first.executionReceiptIdentity
        }
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, fixture.atlas, protocol);
    expect(result.determinismExact).toBe(false);
    expect(result.safetyViolationCodes).toContain("DETERMINISM_MISMATCH");
  });

  it("emits THRESHOLD_DECISION_REQUIRED when thresholds are absent", () => {
    const fixture = createA2SyntheticFixture();
    const result = evaluateA2Projection(
      fixture.oracle,
      fixture.atlas,
      fixture.protocol
    );
    expect(result.qualityVerdict).toBe("THRESHOLD_DECISION_REQUIRED");
  });

  it("applies an explicitly frozen synthetic threshold without making an A2 claim", () => {
    const fixture = createA2SyntheticFixture();
    const lifecycleEvents: A2EvaluationProtocol["lifecycleEvents"] = [
      ...fixture.protocol.lifecycleEvents,
      { state: "THRESHOLDS_FROZEN", receiptIdentity: digest("e") }
    ];
    const protocol: A2EvaluationProtocol = {
      ...fixture.protocol,
      lifecycleEvents,
      thresholds: frozenThresholds(
        fixture.oracle.identities,
        lifecycleEvents,
        {
          objectPrecision: { direction: "MIN", value: 1 },
          unsupportedBoundaryAccuracy: { direction: "MIN", value: 1 }
        }
      )
    };
    const result = evaluateA2Projection(fixture.oracle, fixture.atlas, protocol);
    expect(result.qualityVerdict).toBe("PASS");
    expect(result.authoritativeA2Pass).toBe(false);
  });

  it("binds frozen threshold rules to identities and the freeze lifecycle receipt", () => {
    const fixture = createA2SyntheticFixture();
    const lifecycleEvents: A2EvaluationProtocol["lifecycleEvents"] = [
      ...fixture.protocol.lifecycleEvents,
      { state: "THRESHOLDS_FROZEN", receiptIdentity: digest("f") }
    ];
    const frozen = frozenThresholds(
      fixture.oracle.identities,
      lifecycleEvents,
      { objectPrecision: { direction: "MIN", value: 1 } }
    );
    const backFitted: A2EvaluationProtocol = {
      ...fixture.protocol,
      lifecycleEvents,
      thresholds: {
        ...frozen,
        metricRules: {
          objectPrecision: { direction: "MIN", value: 0.5 }
        }
      }
    };
    const result = evaluateA2Projection(
      fixture.oracle,
      fixture.atlas,
      backFitted
    );
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.safetyViolationCodes).toContain(
      "THRESHOLD_FREEZE_BINDING_MISMATCH"
    );
  });

  it("rejects invalid threshold directions and ranges", () => {
    const fixture = createA2SyntheticFixture();
    const lifecycleEvents: A2EvaluationProtocol["lifecycleEvents"] = [
      ...fixture.protocol.lifecycleEvents,
      { state: "THRESHOLDS_FROZEN", receiptIdentity: digest("f") }
    ];
    const invalidBinding = {
      state: "FROZEN" as const,
      source: "CORPUS_A_CALIBRATION" as const,
      frozenBeforeCorpusB: true,
      metricRules: {
        objectPrecision: { direction: "SIDEWAYS", value: 999 }
      }
    };
    const protocol = {
      ...fixture.protocol,
      lifecycleEvents,
      thresholds: {
        ...invalidBinding,
        freezeIdentity: a2ThresholdFreezeIdentity(
          fixture.oracle.identities,
          lifecycleEvents,
          invalidBinding as unknown as Omit<
            NonNullable<A2EvaluationProtocol["thresholds"]>,
            "freezeIdentity"
          >
        )
      }
    } as unknown as A2EvaluationProtocol;
    const result = evaluateA2Projection(fixture.oracle, fixture.atlas, protocol);
    expect(result.safetyVerdict).toBe("FAIL");
    expect(result.qualityVerdict).toBe("FAIL");
    expect(result.safetyViolationCodes).toContain("INVALID_THRESHOLD_RULE");
  });

  it("rejects attempted threshold back-fitting", () => {
    const fixture = createA2SyntheticFixture();
    const lifecycleEvents: A2EvaluationProtocol["lifecycleEvents"] = [
      { state: "CORPUS_B_BLIND", receiptIdentity: digest("1") },
      { state: "CORPUS_B_EXECUTED", receiptIdentity: digest("2") },
      { state: "THRESHOLDS_FROZEN", receiptIdentity: digest("3") }
    ];
    const protocol: A2EvaluationProtocol = {
      ...fixture.protocol,
      evidenceClass: "CORPUS_B_AUTHORITATIVE",
      lifecycleEvents,
      thresholds: frozenThresholds(
        fixture.oracle.identities,
        lifecycleEvents,
        {
          objectRecall: { direction: "MIN", value: 1 }
        },
        "HELD_OUT_RESULTS",
        false
      )
    };
    const result = evaluateA2Projection(fixture.oracle, fixture.atlas, protocol);
    expect(result.safetyViolationCodes).toEqual(expect.arrayContaining([
      "CORPUS_B_EXECUTED_WITHOUT_FROZEN_THRESHOLDS",
      "THRESHOLD_BACK_FIT_ATTEMPT"
    ]));
  });

  it("rejects a held-out contamination transition", () => {
    const fixture = createA2SyntheticFixture();
    const protocol: A2EvaluationProtocol = {
      ...fixture.protocol,
      lifecycleEvents: [
        { state: "UNBLINDED_DEVELOPMENT_VISIBLE", receiptIdentity: digest("1") },
        { state: "CORPUS_B_BLIND", receiptIdentity: digest("2") }
      ]
    };
    const result = evaluateA2Projection(fixture.oracle, fixture.atlas, protocol);
    expect(result.safetyViolationCodes).toContain(
      "HELD_OUT_CONTAMINATION_TRANSITION"
    );
  });

  it("requires the same metric shape across two independent corpora", () => {
    const firstFixture = createA2SyntheticFixture("1");
    const secondFixture = createA2SyntheticFixture("2");
    const calibrationProtocol: A2EvaluationProtocol = {
      ...firstFixture.protocol,
      evidenceClass: "CORPUS_A_CALIBRATION"
    };
    const authoritativeLifecycle: A2EvaluationProtocol["lifecycleEvents"] = [
      { state: "CORPUS_A_CALIBRATION", receiptIdentity: digest("1") },
      { state: "THRESHOLDS_PENDING", receiptIdentity: digest("2") },
      { state: "THRESHOLDS_FROZEN", receiptIdentity: digest("3") },
      { state: "CORPUS_B_BLIND", receiptIdentity: digest("4") },
      { state: "CORPUS_B_EXECUTED", receiptIdentity: digest("5") }
    ];
    const authoritativeProtocol: A2EvaluationProtocol = {
      ...secondFixture.protocol,
      evidenceClass: "CORPUS_B_AUTHORITATIVE",
      lifecycleEvents: authoritativeLifecycle,
      thresholds: frozenThresholds(
        secondFixture.oracle.identities,
        authoritativeLifecycle,
        { objectPrecision: { direction: "MIN", value: 1 } }
      )
    };
    const first = evaluateA2Projection(
      firstFixture.oracle,
      firstFixture.atlas,
      calibrationProtocol
    );
    const second = evaluateA2Projection(
      secondFixture.oracle,
      secondFixture.atlas,
      authoritativeProtocol
    );
    expect(reconcileA2CrossCorpusMetricShape([first, second])).toMatchObject({
      exact: true,
      corpusCount: 2,
      independentCorpusCount: 2,
      violationCodes: []
    });
    expect(reconcileA2CrossCorpusMetricShape([])).toMatchObject({
      exact: false,
      corpusCount: 0,
      violationCodes: ["TWO_CORPUS_REQUIREMENT_NOT_MET"]
    });
    expect(reconcileA2CrossCorpusMetricShape([first])).toMatchObject({
      exact: false,
      corpusCount: 1,
      violationCodes: ["TWO_CORPUS_REQUIREMENT_NOT_MET"]
    });
    expect(reconcileA2CrossCorpusMetricShape([first, first])).toMatchObject({
      exact: false,
      independentCorpusCount: 1,
      violationCodes: [
        "CORPORA_NOT_INDEPENDENT",
        "TWO_CORPUS_REQUIREMENT_NOT_MET"
      ]
    });
  });

  it("reproduces the exact evaluator digest in fresh Node processes", () => {
    const runner = fileURLToPath(new URL(
      "../evaluation/a2-fresh-process-runner.mjs",
      import.meta.url
    ));
    const run = () => spawnSync(process.execPath, [runner], {
      encoding: "utf8",
      windowsHide: true
    });
    const first = run();
    const second = run();
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    expect(first.stdout).toMatch(/^sha256:[a-f0-9]{64}\r?\n$/);
    expect(second.stdout).toBe(first.stdout);
  });
});
