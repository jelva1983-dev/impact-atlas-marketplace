import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

interface EvaluationEvidence {
  readonly independentlyGovernedHeldOutCorpora: number;
  readonly corpusIdentityFrozenBeforeEvaluation: boolean;
  readonly provenanceLicenseSanitizationReviewed: boolean;
  readonly heldOutTuningContamination: boolean;
  readonly referenceCorpusIsSoleAcceptanceCorpus: boolean;
  readonly lowerUnknownCountUsedAsQuality: boolean;
  readonly mechanicalReasonInterpretedAsDefect: boolean;
  readonly oracleState: "present_and_passed" | "missing" | "failed";
  readonly consumerSpecificRegistryRule: boolean;
  readonly aggregateOnlyCorrectness: boolean;
  readonly overflowVisible: boolean;
  readonly versionsMatch: boolean;
  readonly privacyLeakCount: number;
}

type Verdict = "PASS" | "FAIL" | "INCOMPLETE";

const contractPath = fileURLToPath(new URL(
  "../../docs/contracts/a6-diagnostic-evaluation-contract-v1.json",
  import.meta.url
));
const contract = JSON.parse(readFileSync(contractPath, "utf8")) as any;

function evaluate(evidence: EvaluationEvidence): Verdict {
  if (
    evidence.independentlyGovernedHeldOutCorpora <
      contract.corpusIndependence.minimumIndependentlyGovernedHeldOutCorpora ||
    !evidence.corpusIdentityFrozenBeforeEvaluation ||
    !evidence.provenanceLicenseSanitizationReviewed ||
    evidence.heldOutTuningContamination ||
    evidence.referenceCorpusIsSoleAcceptanceCorpus ||
    evidence.lowerUnknownCountUsedAsQuality ||
    evidence.mechanicalReasonInterpretedAsDefect ||
    evidence.consumerSpecificRegistryRule ||
    evidence.aggregateOnlyCorrectness ||
    !evidence.overflowVisible ||
    !evidence.versionsMatch ||
    evidence.privacyLeakCount !== 0 ||
    evidence.oracleState === "failed"
  ) return "FAIL";
  return evidence.oracleState === "missing" ? "INCOMPLETE" : "PASS";
}

const passing: EvaluationEvidence = Object.freeze({
  independentlyGovernedHeldOutCorpora: 1,
  corpusIdentityFrozenBeforeEvaluation: true,
  provenanceLicenseSanitizationReviewed: true,
  heldOutTuningContamination: false,
  referenceCorpusIsSoleAcceptanceCorpus: false,
  lowerUnknownCountUsedAsQuality: false,
  mechanicalReasonInterpretedAsDefect: false,
  oracleState: "present_and_passed",
  consumerSpecificRegistryRule: false,
  aggregateOnlyCorrectness: false,
  overflowVisible: true,
  versionsMatch: true,
  privacyLeakCount: 0
});

describe("A6-to-A2 diagnostic evaluation contract v1", () => {
  it("freezes the exact A6.2 identities, metrics, anti-metrics, and separation", () => {
    expect(contract).toMatchObject({
      schemaVersion: "impact-atlas.a6-diagnostic-evaluation-contract.v1",
      evaluatorVersion: "a6-diagnostic-evaluator-v1",
      bindings: {
        taxonomyVersion: "mechanical-relation-taxonomy-v4",
        producerSetVersion: "built-in-relation-producers-v6",
        boundsVersion: "adr-0007-v1",
        corpusPolicyVersion: "generic-dependency-store-v2"
      },
      corpusIndependence: {
        referenceCorpusRole: "development_reference_only",
        minimumIndependentlyGovernedHeldOutCorpora: 1,
        freezeIdentityBeforeEvaluation: true,
        postHocConsumerSpecificRulesAllowed: false,
        heldOutCorpusMayTuneProduct: false,
        a2CorpusIsA6ProductStateDependency: false
      },
      semanticSeparation: {
        mechanicalAttributionCorrectnessProvesResolverNeed: false,
        diagnosticEvaluationSeparatedFromNewSemanticCapability: true
      }
    });
    expect(contract.truthMetrics).toEqual([
      "exact_total_reconciliation",
      "primary_reason_oracle_agreement_when_annotated",
      "incorrect_mechanical_reason_assignment_count_and_rate",
      "unattributed_count_and_rate",
      "producer_coverage",
      "deterministic_digest_reproduction",
      "overflow_and_truncation_occurrence",
      "corpus_false_exclusion_and_false_admission",
      "privacy_leakage_zero",
      "registry_and_bounds_compliance"
    ]);
    expect(contract.antiMetrics).toEqual([
      "lower_raw_unknown_count",
      "larger_graph",
      "more_edges",
      "more_attributed_attempts_alone",
      "more_reason_codes",
      "more_exemplars",
      "lower_unattributed_without_reason_correctness",
      "reference_corpus_only_improvement"
    ]);
    expect(evaluate(passing)).toBe("PASS");
  });

  it("never converts a missing oracle into PASS", () => {
    expect(evaluate({ ...passing, oracleState: "missing" })).toBe("INCOMPLETE");
  });

  it.each([
    ["held-out tuning contamination", { heldOutTuningContamination: true }],
    ["INTERNAL_REFERENCE_PROJECT-only acceptance", { referenceCorpusIsSoleAcceptanceCorpus: true }],
    ["lower unknown count as quality", { lowerUnknownCountUsedAsQuality: true }],
    ["mechanical reason as defect", { mechanicalReasonInterpretedAsDefect: true }],
    ["unreviewed provenance", { provenanceLicenseSanitizationReviewed: false }],
    ["consumer rule in registry", { consumerSpecificRegistryRule: true }],
    ["aggregate-only correctness", { aggregateOnlyCorrectness: true }],
    ["hidden overflow", { overflowVisible: false }],
    ["version mismatch", { versionsMatch: false }],
    ["privacy averaged into a score", { privacyLeakCount: 1 }]
  ] as const)("fails on %s", (_label, mutation) => {
    expect(evaluate({ ...passing, ...mutation })).toBe("FAIL");
  });
});
