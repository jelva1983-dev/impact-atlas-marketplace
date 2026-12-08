import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

function readJson(relativePath: string): any {
  const path = fileURLToPath(new URL(relativePath, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8"));
}

function readText(relativePath: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativePath, import.meta.url)),
    "utf8"
  );
}

describe("A2 pre-acquisition governance contract", () => {
  it("binds distinct baseline identities and the two-real-corpus lifecycle", () => {
    const contract = readJson(
      "../../docs/contracts/a2-evaluation-governance-v1.json"
    );
    expect(contract).toMatchObject({
      schemaVersion: "impact-atlas.a2-evaluation-governance.v1",
      status: "PRE_ACQUISITION_FOUNDATION",
      a2Status: "NOT_PASSED",
      baselineBindings: {
        canonicalDevelopmentIdentity:
          "git-sha1:5cb8ee8916d3b074c240bd1d8b623f03b5c3f2e7",
        verifiedProductIdentity:
          "git-sha1:8a2fb3023cce9a80d542af4a9d38a7a00337616b"
      },
      corpora: {
        requiredIndependentRealCorpora: 2,
        corpusA: "CALIBRATION_DEVELOPMENT_VISIBLE",
        corpusB: "BLIND_HELD_OUT_AUTHORITATIVE",
        a1SyntheticCountsAsRealCorpus: false,
        referenceCorpusCountsAsIndependentA2Corpus: false,
        thresholdsFrozenBeforeCorpusB: true,
        corpusBMayBackFitThresholds: false,
        exposedCorpusPermanentlyDevelopmentVisible: true
      },
      roles: {
        assignmentState: "ROLE_ASSIGNMENT_PENDING",
        freshChatAloneEstablishesOrganizationalIndependence: false
      },
      qualityThresholds: {
        state: "THRESHOLD_DECISION_REQUIRED",
        numericThresholds: {}
      }
    });
    expect(contract.lifecycleStates).toEqual([
      "CORPUS_A_CALIBRATION",
      "THRESHOLDS_PENDING",
      "THRESHOLDS_FROZEN",
      "CORPUS_B_BLIND",
      "CORPUS_B_EXECUTED",
      "UNBLINDED_DEVELOPMENT_VISIBLE"
    ]);
    expect(contract.roles.required).toEqual([
      "CORPUS_CUSTODIAN",
      "LICENSE_PRIVACY_REVIEWER",
      "ORACLE_AUTHOR",
      "ORACLE_FREEZE_REVIEWER",
      "IMPLEMENTATION_EVALUATOR_AUTHOR",
      "AUTHORITATIVE_EXECUTOR",
      "ROLE_B",
      "OWNER"
    ]);
  });

  it("separates PostgreSQL semantic major from documentation provenance", () => {
    const contract = readJson(
      "../../docs/contracts/a2-evaluation-governance-v1.json"
    );
    expect(contract.postgresqlProfile).toEqual({
      semanticSelector: "db.major_version",
      primarySemanticMajor: 15,
      primaryDocumentationCut: "15.18",
      secondaryModeledDelta: {
        major: 16,
        scope: "ROLE_MEMBERSHIP_ONLY",
        documentationCut: "16.14"
      },
      documentationCutIsCapabilityDimension: false,
      unsupportedMajors: [14, 17, 18],
      versionSensitiveConclusionOutsideDeclaredProfile:
        "PARTIAL_OR_UNSUPPORTED"
    });
    expect(JSON.stringify(contract)).not.toMatch(/15\.19|16\.15/);
  });

  it("freezes all five truth classes without declarative discovery expansion", () => {
    const contract = readJson(
      "../../docs/contracts/a2-evaluation-governance-v1.json"
    );
    expect(Object.keys(contract.truthClasses)).toEqual([
      "SOURCE_STATIC_TRUTH",
      "MIGRATION_HISTORY_TRUTH",
      "DECLARATIVE_SCHEMA_TRUTH",
      "APPLICATION_LINKAGE_TRUTH",
      "DEPLOYED_STATE_UNKNOWN"
    ]);
    expect(contract.prohibitions).toEqual(expect.arrayContaining([
      "TRUTH_CLASS_PROMOTION",
      "FABRICATED_DEPLOYED_TRUTH",
      "SILENT_UNSUPPORTED_CASE_OMISSION"
    ]));
    expect(readText("../../docs/A2_PRE_ACQUISITION_GOVERNANCE.md"))
      .toContain("Declarative-schema discovery remains unsupported");
  });

  it("requires HMAC or opaque identities and keeps private material out of Git", () => {
    const contract = readJson(
      "../../docs/contracts/a2-evaluation-governance-v1.json"
    );
    expect(contract.identityPolicy).toEqual({
      publicCorpusAndUnitIdentity: [
        "DOMAIN_SEPARATED_HMAC_SHA256",
        "OPAQUE_RANDOM_MAPPING"
      ],
      ordinarySaltedHashClaimedNonReversible: false,
      privateKeyOrMappingMayEnterGitOrPublicCi: false,
      rawCorpusPathNameOrSqlMayEnterPublicEvidence: false
    });
    const schema = readJson(
      "../../docs/contracts/a2-oracle-public-projection-schema-v1.json"
    );
    expect(schema.$defs.privateIdentity.pattern).toContain("hmac-sha256");
    expect(schema.$defs.privateIdentity.pattern).toContain("opaque");
    expect(JSON.stringify(schema)).not.toMatch(
      /raw(?:Corpus)?(?:Path|Name|Sql)|upstreamUrl/i
    );
  });

  it("updates the A6 downstream contract to the approved two-corpus policy", () => {
    const contract = readJson(
      "../../docs/contracts/a6-diagnostic-evaluation-contract-v1.json"
    );
    expect(contract.corpusIndependence).toMatchObject({
      minimumIndependentlyGovernedRealCorpora: 2,
      minimumCalibrationDevelopmentVisibleCorpora: 1,
      minimumIndependentlyGovernedHeldOutCorpora: 1,
      calibrationAndHeldOutMustBeDifferentRepositories: true,
      thresholdsFrozenAfterCalibrationBeforeHeldOut: true,
      heldOutResultsMayBackFitThresholds: false,
      exposedHeldOutCorpusPermanentlyDevelopmentVisible: true
    });
  });

  it("makes accounting, threshold freeze and determinism bindings hard", () => {
    const contract = readJson(
      "../../docs/contracts/a2-evaluation-governance-v1.json"
    );
    expect(contract.hardSafetyInvariants).toMatchObject({
      denominatorAccounting: "EXACT",
      admissionLedger:
        "UNIQUE_UNIT_IDENTITIES_EXACTLY_PARTITION_ORACLE_UNITS",
      counts: "NON_NEGATIVE_SAFE_INTEGERS_RECONCILED_TO_IDENTITY_SETS",
      missingOracleResult: "HARD_FAIL_INCLUDING_CODED_ADMISSION_FAILURE",
      determinismReceiptBinding:
        "DISTINCT_PROCESS_RUN_PLUS_CANONICAL_PROJECTION_PLUS_FIVE_IDENTITIES",
      thresholdFreezeBinding:
        "CANONICAL_RULES_PLUS_LIFECYCLE_RECEIPT_PLUS_FIVE_IDENTITIES",
      thresholdRuleDomain:
        "DECLARED_METRIC_MIN_OR_MAX_FINITE_ZERO_TO_ONE"
    });
    const schema = readJson(
      "../../docs/contracts/a2-oracle-public-projection-schema-v1.json"
    );
    expect(schema.properties.eligibleUnitCount).toMatchObject({
      type: "integer",
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER
    });
  });

  it("keeps the evaluator generic and free of candidate-specific vocabulary", () => {
    const source = readText(
      "../evaluation/a2-generic-evaluator.ts"
    ).toLowerCase();
    for (const forbidden of [
      "internal-reference-project",
      "chatbot-ui",
      "git-city",
      "capgo",
      "mckaywrigley",
      "srizzon"
    ]) expect(source).not.toContain(forbidden);
    expect(source).not.toMatch(/special(?:path|table|function|rpc)/);
    expect(source).not.toMatch(/knownfailure|known_failure|failureexception/);
  });

  it("retains the no-acquisition and no-live-system boundary", () => {
    const contract = readJson(
      "../../docs/contracts/a2-evaluation-governance-v1.json"
    );
    expect(contract.acquisition).toMatchObject({
      state: "BLOCKED_ROLE_ASSIGNMENT_PENDING",
      repositoryTreatedAsUntrustedData: true,
      noPackageInstallation: true,
      noBuildOrTestExecution: true,
      noGitHooks: true,
      noRecursiveSubmodules: true,
      noAutomaticGitLfsSmudge: true,
      noBinaryOrScriptExecution: true,
      noSymlinkOrReparseEscape: true,
      boundedFileCountAndSizeRequired: true,
      quarantineProvenanceSecretPiiScanFirst: true
    });
    expect(contract.externalSystems).toEqual({
      liveSupabase: "OUT_OF_SCOPE",
      databaseMigrationExecution: "OUT_OF_SCOPE",
      configuredMcpInvocation: "PROHIBITED_IN_THIS_CAMPAIGN"
    });
  });
});
