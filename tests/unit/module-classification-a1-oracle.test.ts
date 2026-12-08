import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { discoverNextProjects } from "../../src/adapters/nextjs/nextjs-source-model.js";
import {
  A1_ORACLE_LIMITS,
  A1_FIXTURE_FAMILIES,
  FROZEN_A1_ORACLE,
  FROZEN_A1_ORACLE_DIGEST,
  MODULE_CLASSIFICATION_A1_ORACLE_VERSION,
  canonicalA1Serialization,
  createFrozenA1Oracle,
  domainSeparatedA1Digest,
  validateA1Oracle,
  type A1OracleDefinition
} from "../fixtures/module-classification-a1-oracle.js";
import {
  A1_PRODUCTION_POLICY_VERSIONS,
  evaluateA1C05ContainmentDiagnostics,
  evaluateA1Oracle
} from "../fixtures/module-classification-a1-evaluator.js";

type A1EvaluationReceipt = ReturnType<typeof evaluateA1Oracle>["receipt"];
type A1RuntimeIdentity = A1EvaluationReceipt["runtimeIdentity"];

interface RetainedA1Receipt {
  readonly schemaVersion: string;
  readonly oracleDigest: string;
  readonly fixtureDigest: string;
  readonly productionPolicyDigest: string;
  readonly evaluationDigest: string;
  readonly runtimeIdentity: A1RuntimeIdentity;
  readonly aggregateCounts: A1EvaluationReceipt["aggregateCounts"];
  readonly cases: readonly {
    readonly caseId: string;
    readonly comparisonState: string;
    readonly mismatchReasonCodes: readonly string[];
  }[];
}

const A1_EVALUATION_DIGEST_DOMAIN =
  "impact-atlas:module-classification-a1-evaluation:v1";
const RETAINED_WINDOWS_EVALUATION_DIGEST =
  "18db02647a65dadf020c7aa1e38a893e8f73f3b9b977b2f753059f547fcc9b4d";
// Resolving constant import specifiers changes the extraction receipts for
// A1-C10 and A1-X03. The oracle cases and their comparison states stay frozen.
const CURRENT_WINDOWS_EVALUATION_DIGEST =
  "97c410e9ebc29c04859544060b3269cdca2c6d3c499b70404bdd352d4a051b4c";
const RETAINED_WINDOWS_RUNTIME_IDENTITY = Object.freeze({
  node: "v24.18.0",
  platform: "win32",
  architecture: "x64",
  napi: "10"
}) satisfies A1RuntimeIdentity;
const REPRESENTED_LINUX_RUNTIME_IDENTITY = Object.freeze({
  ...RETAINED_WINDOWS_RUNTIME_IDENTITY,
  platform: "linux"
}) satisfies A1RuntimeIdentity;

function mutableOracle(): A1OracleDefinition {
  return structuredClone(FROZEN_A1_ORACLE) as A1OracleDefinition;
}

function retainedReceipt(): RetainedA1Receipt {
  return JSON.parse(readFileSync(
    new URL("../fixtures/module-classification-a1-v4-receipt.json", import.meta.url),
    "utf8"
  )) as RetainedA1Receipt;
}

function retainedProjection(actual: A1EvaluationReceipt): RetainedA1Receipt {
  return {
    schemaVersion: "module-classification-a1-v4-implementation-receipt-v1",
    oracleDigest: actual.oracleDigest,
    fixtureDigest: actual.fixtureDigest,
    productionPolicyDigest: actual.productionPolicyDigest,
    evaluationDigest: actual.evaluationDigest,
    runtimeIdentity: actual.runtimeIdentity,
    aggregateCounts: actual.aggregateCounts,
    cases: actual.cases.map((item) => ({
      caseId: item.caseId,
      comparisonState: item.comparisonState,
      mismatchReasonCodes: item.mismatchReasonCodes
    }))
  };
}

function invariantRetainedProjection(receipt: RetainedA1Receipt): unknown {
  return {
    schemaVersion: receipt.schemaVersion,
    oracleDigest: receipt.oracleDigest,
    fixtureDigest: receipt.fixtureDigest,
    productionPolicyDigest: receipt.productionPolicyDigest,
    aggregateCounts: receipt.aggregateCounts,
    cases: receipt.cases
  };
}

function evaluationInput(
  receipt: A1EvaluationReceipt
): Omit<A1EvaluationReceipt, "evaluationDigest"> {
  const input = structuredClone(receipt) as {
    -readonly [Key in keyof A1EvaluationReceipt]?: A1EvaluationReceipt[Key];
  };
  delete input.evaluationDigest;
  return input as Omit<A1EvaluationReceipt, "evaluationDigest">;
}

function recomputeEvaluationDigest(receipt: A1EvaluationReceipt): string {
  return domainSeparatedA1Digest(A1_EVALUATION_DIGEST_DOMAIN, evaluationInput(receipt));
}

function runtimeRepresentation(
  receipt: A1EvaluationReceipt,
  runtimeIdentity: A1RuntimeIdentity
): A1EvaluationReceipt {
  const representedInput = {
    ...evaluationInput(receipt),
    runtimeIdentity: structuredClone(runtimeIdentity)
  };
  return {
    ...representedInput,
    evaluationDigest: domainSeparatedA1Digest(A1_EVALUATION_DIGEST_DOMAIN, representedInput)
  };
}

function executingRuntimeIdentity(): A1RuntimeIdentity {
  return {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    napi: process.versions.napi ?? "UNAVAILABLE"
  };
}

function assertRetainedOracleContract(
  actual: A1EvaluationReceipt,
  expectedRuntimeIdentity: A1RuntimeIdentity
): void {
  const retained = retainedReceipt();
  expect(retained.runtimeIdentity).toEqual(RETAINED_WINDOWS_RUNTIME_IDENTITY);
  expect(retained.evaluationDigest).toBe(RETAINED_WINDOWS_EVALUATION_DIGEST);
  expect(invariantRetainedProjection(retainedProjection(actual)))
    .toEqual(invariantRetainedProjection(retained));
  expect(actual.runtimeIdentity).toEqual(expectedRuntimeIdentity);
  expect(actual.evaluationDigest).toBe(recomputeEvaluationDigest(actual));

  const windowsReceipt = runtimeRepresentation(actual, retained.runtimeIdentity);
  expect(windowsReceipt.evaluationDigest).toBe(CURRENT_WINDOWS_EVALUATION_DIGEST);
}

function mutableReceipt(receipt: A1EvaluationReceipt): A1EvaluationReceipt {
  return structuredClone(receipt) as A1EvaluationReceipt;
}

function windowsRepresentation(): A1EvaluationReceipt {
  return runtimeRepresentation(baselineRun.receipt, RETAINED_WINDOWS_RUNTIME_IDENTITY);
}

function linuxRepresentation(): A1EvaluationReceipt {
  return runtimeRepresentation(baselineRun.receipt, REPRESENTED_LINUX_RUNTIME_IDENTITY);
}

const baselineRun = evaluateA1Oracle();

describe("frozen A1 module classification oracle", () => {
  it("materializes the exact 12 frozen families plus four bounded falsification cases", () => {
    expect(FROZEN_A1_ORACLE.version).toBe(MODULE_CLASSIFICATION_A1_ORACLE_VERSION);
    const normal = FROZEN_A1_ORACLE.cases.filter((item) => item.caseKind === "NORMAL");
    const falsification = FROZEN_A1_ORACLE.cases.filter((item) => item.caseKind === "FALSIFICATION");
    expect(normal).toHaveLength(12);
    expect(normal.map((item) => item.fixtureFamilyId)).toEqual(A1_FIXTURE_FAMILIES);
    expect(falsification.map((item) => item.caseId)).toEqual([
      "A1-X01", "A1-X02", "A1-X03", "A1-X04"
    ]);
    expect(new Set(falsification.map((item) => domainSeparatedA1Digest(
      "impact-atlas:a1-falsification-fixture:v1", item.fixture
    ))).size).toBe(4);
    expect(FROZEN_A1_ORACLE_DIGEST).toMatch(/^[a-f0-9]{64}$/u);
    expect(Object.isFrozen(FROZEN_A1_ORACLE)).toBe(true);
    expect(Object.isFrozen(FROZEN_A1_ORACLE.cases[0]?.fixture.entities)).toBe(true);
  });

  it("evaluates the real v4 pipeline deterministically, including reverse insertion order", () => {
    const first = baselineRun;
    const repeated = evaluateA1Oracle();
    const reversed = evaluateA1Oracle({ reverseInsertion: true });
    const c05Definition = FROZEN_A1_ORACLE.cases.find((item) => item.caseId === "A1-C05")!;
    const c05 = first.receipt.cases.find((item) => item.caseId === "A1-C05")!;
    const reversedC05 = reversed.receipt.cases.find((item) => item.caseId === "A1-C05")!;
    const c05Diagnostics = evaluateA1C05ContainmentDiagnostics();
    const reversedC05Diagnostics = evaluateA1C05ContainmentDiagnostics(true);
    const packageJson = JSON.parse(c05Definition.fixture.workspaceInputs
      .find((input) => input.path === "package.json")!.content) as {
        dependencies: { next: string };
      };
    const packageLock = JSON.parse(c05Definition.fixture.workspaceInputs
      .find((input) => input.path === "package-lock.json")!.content) as {
        lockfileVersion: number;
        packages: Record<string, { version?: string }>;
      };
    const nextProject = discoverNextProjects(c05Definition.fixture.workspaceInputs.map((input) => ({
      path: input.path,
      content: input.content,
      contentHash: domainSeparatedA1Digest("impact-atlas:a1-c05-source:v1", input.content)
    })))[0];
    if (process.env.A1_PRINT_MEASUREMENTS === "1") {
      console.log(`A1_MEASUREMENTS=${JSON.stringify({
        first: first.measurements,
        repeated: repeated.measurements,
        reverseInsertion: reversed.measurements
      })}`);
    }
    expect(first.receipt.evaluationDigest).toBe(repeated.receipt.evaluationDigest);
    expect(first.receipt.evaluationDigest).toBe(reversed.receipt.evaluationDigest);
    expect(canonicalA1Serialization(first.receipt)).toBe(canonicalA1Serialization(repeated.receipt));
    expect(first.receipt.cases.every((item) => item.comparisonState !== "FIXTURE_INVALID")).toBe(true);
    expect(first.receipt.cases.find((item) => item.caseId === "A1-X03")?.comparisonState)
      .toBe("EVALUATOR_UNSUPPORTED");
    expect(first.receipt.cases.find((item) => item.caseId === "A1-X03")?.actualResult)
      .toMatchObject({ unknownRelationCount: expect.any(Number) });
    expect(first.receipt.cases.find((item) => item.caseId === "A1-X03")
      ?.actualResult.subjects[0]?.actualMembershipDisposition).toBe("unclassified");
    expect(nextProject).toMatchObject({
      packageFamily: "next", packageMajor: 16, packageVersionStatus: "known"
    });
    expect(packageJson.dependencies.next).toBe("16.0.0");
    expect(packageLock.lockfileVersion).toBe(3);
    expect(packageLock.packages["node_modules/next"]?.version).toBe("16.0.0");
    expect(c05Definition.representationLevel).toBe("EXTRACTION_INTEGRATION_FIXTURE");
    expect(c05.actualResult.moduleLabels).toEqual(["alpha"]);
    expect(c05.actualResult.subjects.find((item) => item.subjectId === "member-bounded"))
      .toMatchObject({ actualMembershipDisposition: "core", actualModuleLabels: ["alpha"] });
    expect(c05.actualResult.subjects.find((item) => item.subjectId === "member-over-bound"))
      .toMatchObject({ actualMembershipDisposition: "unclassified", actualModuleLabels: [] });
    expect(c05Definition.subjects.find((item) => item.subjectId === "member-over-bound"))
      .toMatchObject({ desiredMembershipDisposition: "unclassified", expectedModuleLabels: [] });
    expect(c05.comparisonState).toBe("PARTIALLY_SATISFIED");
    expect(c05.mismatchReasonCodes).toEqual(["A1_TECHNICAL_SET_MISMATCH"]);
    expect(c05Diagnostics).toEqual({
      moduleLabels: ["alpha"],
      bounded: { disposition: "core", moduleLabels: ["alpha"], score: 80 },
      overBound: { disposition: "unclassified", moduleLabels: [], score: undefined }
    });
    expect(c05Diagnostics).toEqual(reversedC05Diagnostics);
    expect(canonicalA1Serialization(c05)).toBe(canonicalA1Serialization(reversedC05));
  }, 90_000);

  it("matches the retained current-v4 receipt without rewriting desired expectations", () => {
    const actual = baselineRun.receipt;
    if (process.env.A1_PRINT_RECEIPT === "1") {
      console.log(`A1_RECEIPT_JSON=${canonicalA1Serialization(actual)}`);
    }
    if (process.env.A1_PRINT_COUNTS === "1") {
      console.log(`A1_UNKNOWN_COUNTS=${JSON.stringify(actual.cases
        .filter((item) => ["A1-C10", "A1-X03"].includes(item.caseId))
        .map((item) => ({ caseId: item.caseId, count: item.actualResult.unknownRelationCount })))}`);
    }
    assertRetainedOracleContract(actual, executingRuntimeIdentity());
    expect(actual.oracleDigest).toBe(FROZEN_A1_ORACLE_DIGEST);
    expect(actual.productionPolicyVersions).toEqual({
      capability: "workspace-capabilities-v1",
      completeness: "scoped-completeness-v2",
      drift: "selective-drift-v2",
      eligibility: "module-eligibility-v2",
      goldenPaths: "source-backed-golden-paths-v3",
      modules: "deterministic-modules-v4",
      profiles: "evidence-profiles-v1",
      seeds: "canonical-seeds-v2"
    });
    expect(A1_PRODUCTION_POLICY_VERSIONS.modules).toBe("deterministic-modules-v4");
    expect(actual.cases.some((item) =>
      item.comparisonState === "UNSATISFIED" || item.comparisonState === "PARTIALLY_SATISFIED"
    )).toBe(true);
  });

  it("keeps the historical Windows v4 receipt unchanged", () => {
    const retained = retainedReceipt();
    expect(retained.runtimeIdentity).toEqual(RETAINED_WINDOWS_RUNTIME_IDENTITY);
    expect(retained.evaluationDigest).toBe(RETAINED_WINDOWS_EVALUATION_DIGEST);
    expect(invariantRetainedProjection(retainedProjection(windowsRepresentation())))
      .toEqual(invariantRetainedProjection(retained));
    expect(windowsRepresentation().evaluationDigest).toBe(CURRENT_WINDOWS_EVALUATION_DIGEST);
  });

  it("accepts represented Linux provenance without rewriting v4 semantic truth", () => {
    const linux = linuxRepresentation();
    expect(linux.runtimeIdentity.platform).toBe("linux");
    expect(linux.evaluationDigest).toBe(recomputeEvaluationDigest(linux));
    expect(() => assertRetainedOracleContract(
      linux, REPRESENTED_LINUX_RUNTIME_IDENTITY
    )).not.toThrow();
  });

  it("rejects crossed Windows and Linux runtime identities", () => {
    expect(() => assertRetainedOracleContract(
      windowsRepresentation(), REPRESENTED_LINUX_RUNTIME_IDENTITY
    )).toThrow();
    expect(() => assertRetainedOracleContract(
      linuxRepresentation(), RETAINED_WINDOWS_RUNTIME_IDENTITY
    )).toThrow();
  });

  it("rejects resealed semantic and policy identity drift", () => {
    const mutations: Array<(receipt: A1EvaluationReceipt) => void> = [
      (receipt) => {
        (receipt.cases[0]!.desiredResult as { reasonCode: string }).reasonCode =
          "A1_MUTATED_REASON";
      },
      (receipt) => {
        (receipt as unknown as { oracleDigest: string }).oracleDigest = "0".repeat(64);
      },
      (receipt) => {
        (receipt as unknown as { fixtureDigest: string }).fixtureDigest = "1".repeat(64);
      },
      (receipt) => {
        (receipt as unknown as { productionPolicyDigest: string })
          .productionPolicyDigest = "2".repeat(64);
      },
      (receipt) => {
        (receipt.productionPolicyVersions as Record<string, string>).modules =
          "deterministic-modules-mutated";
      }
    ];

    for (const mutate of mutations) {
      const changed = mutableReceipt(windowsRepresentation());
      mutate(changed);
      const resealed = runtimeRepresentation(changed, RETAINED_WINDOWS_RUNTIME_IDENTITY);
      expect(() => assertRetainedOracleContract(
        resealed, RETAINED_WINDOWS_RUNTIME_IDENTITY
      )).toThrow();
    }
  });

  it("rejects runtime and evaluation-digest tampering", () => {
    for (const runtimeIdentity of [
      { ...RETAINED_WINDOWS_RUNTIME_IDENTITY, node: "v24.18.1" },
      { ...RETAINED_WINDOWS_RUNTIME_IDENTITY, architecture: "arm64" },
      { ...RETAINED_WINDOWS_RUNTIME_IDENTITY, napi: "11" }
    ]) {
      const changed = runtimeRepresentation(windowsRepresentation(), runtimeIdentity);
      expect(() => assertRetainedOracleContract(
        changed, RETAINED_WINDOWS_RUNTIME_IDENTITY
      )).toThrow();
    }

    for (const digest of [
      `${RETAINED_WINDOWS_EVALUATION_DIGEST.slice(0, -1)}0`,
      "3".repeat(64),
      "4".repeat(64)
    ]) {
      const changed = mutableReceipt(windowsRepresentation()) as unknown as {
        evaluationDigest: string;
      };
      changed.evaluationDigest = digest;
      expect(() => assertRetainedOracleContract(
        changed as unknown as A1EvaluationReceipt,
        RETAINED_WINDOWS_RUNTIME_IDENTITY
      )).toThrow();
    }
  });

  it("rejects stale cross-platform digests and missing provenance", () => {
    const staleWindowsDigest = mutableReceipt(linuxRepresentation()) as unknown as {
      evaluationDigest: string;
    };
    staleWindowsDigest.evaluationDigest = RETAINED_WINDOWS_EVALUATION_DIGEST;
    expect(() => assertRetainedOracleContract(
      staleWindowsDigest as unknown as A1EvaluationReceipt,
      REPRESENTED_LINUX_RUNTIME_IDENTITY
    )).toThrow();

    const omittedRuntime = mutableReceipt(windowsRepresentation()) as unknown as {
      runtimeIdentity?: A1RuntimeIdentity;
    };
    delete omittedRuntime.runtimeIdentity;
    expect(() => assertRetainedOracleContract(
      omittedRuntime as A1EvaluationReceipt, RETAINED_WINDOWS_RUNTIME_IDENTITY
    )).toThrow();

    const omittedDigest = mutableReceipt(windowsRepresentation()) as unknown as {
      evaluationDigest?: string;
    };
    delete omittedDigest.evaluationDigest;
    expect(() => assertRetainedOracleContract(
      omittedDigest as A1EvaluationReceipt, RETAINED_WINDOWS_RUNTIME_IDENTITY
    )).toThrow();
  });

  it("keeps aggregate categories separate and byte-bounds the harness", () => {
    const run = baselineRun;
    expect(Object.keys(run.receipt.aggregateCounts).sort()).toEqual([
      "correct ambiguity preservation",
      "correct anchor behavior",
      "correct member behavior",
      "correct multi-membership",
      "correct non-eligible separation",
      "correct shared/platform behavior",
      "correct technical behavior",
      "correct unsupported-boundary behavior",
      "false merge",
      "false split",
      "invented classification",
      "missing justified classification"
    ]);
    expect(run.measurements.caseCount).toBe(16);
    expect(run.measurements.oracleBytes).toBeLessThanOrEqual(A1_ORACLE_LIMITS.serializedBytes);
    expect(run.measurements.evaluationReceiptBytes).toBeLessThanOrEqual(A1_ORACLE_LIMITS.serializedBytes);
  });

  it("rejects duplicate IDs and conflicting duplicate evidence", () => {
    const duplicateCase = mutableOracle();
    (duplicateCase.cases as unknown as unknown[]).push(structuredClone(duplicateCase.cases[0]));
    expect(() => validateA1Oracle(duplicateCase)).toThrow(/unique code-point ordering/u);

    const duplicateEntity = mutableOracle();
    const first = duplicateEntity.cases[0]!;
    (first.fixture.entities as unknown as unknown[]).push(structuredClone(first.fixture.entities[0]));
    expect(() => validateA1Oracle(duplicateEntity)).toThrow(/unique code-point ordering/u);

    const conflictingEvidence = mutableOracle();
    const evidenceCase = conflictingEvidence.cases[0]!;
    (evidenceCase.fixture.edges as unknown as unknown[]).push({
      ...structuredClone(evidenceCase.fixture.edges[0]), profile: "node:test"
    });
    expect(() => validateA1Oracle(conflictingEvidence)).toThrow();
  });

  it("rejects stale, wrong-generation, over-depth, and conflicting semantic inputs", () => {
    const stale = mutableOracle();
    (stale.cases[0]!.fixture.edges[0] as unknown as { stale: boolean }).stale = true;
    expect(() => validateA1Oracle(stale)).toThrow(/stale/u);

    const wrongGeneration = mutableOracle();
    (wrongGeneration.cases[0]!.fixture.edges[0] as unknown as { generation: string }).generation = "OLD";
    expect(() => validateA1Oracle(wrongGeneration)).toThrow(/wrong-generation/u);

    const overDepth = mutableOracle();
    (overDepth.cases[0]!.fixture as unknown as { maximumEvidenceDepth: number }).maximumEvidenceDepth = 5;
    expect(() => validateA1Oracle(overDepth)).toThrow(/fixture bound/u);

    const conflicting = mutableOracle();
    const firstSubject = conflicting.cases[0]!.subjects[0] as unknown as {
      desiredEligibilityCategory: string;
    };
    firstSubject.desiredEligibilityCategory = "generated";
    expect(() => validateA1Oracle(conflicting)).toThrow(/conflicting eligibility/u);
  });

  it("rejects result exhaustion, excessive cases, and malformed fields", () => {
    const exhausted = mutableOracle();
    for (const item of exhausted.cases) {
      const base = item.subjects[0]!;
      (item as unknown as { subjects: unknown[] }).subjects = Array.from({ length: 8 }, (_, index) => ({
        ...structuredClone(base), subjectId: `${base.subjectId}-${index}`
      }));
    }
    const extra = structuredClone(exhausted.cases.at(-1)!);
    (extra as unknown as { caseId: string }).caseId = "A1-X05";
    (exhausted.cases as unknown as unknown[]).push(extra);
    expect(() => validateA1Oracle(exhausted)).toThrow(/result subject bound/u);

    const excessive = mutableOracle();
    for (let index = 13; index <= 25; index += 1) {
      const extraNormal = structuredClone(excessive.cases[0]!);
      (extraNormal as unknown as { caseId: string }).caseId = `A1-C${index}`;
      (excessive.cases as unknown as unknown[]).push(extraNormal);
    }
    (excessive as unknown as { cases: unknown[] }).cases = [...excessive.cases].sort((left, right) =>
      String((left as { caseId: string }).caseId).localeCompare(String((right as { caseId: string }).caseId))
    );
    expect(() => validateA1Oracle(excessive)).toThrow(/case count/u);

    const missingFalsification = mutableOracle();
    (missingFalsification as unknown as { cases: unknown[] }).cases = missingFalsification.cases
      .filter((item) => item.caseId !== "A1-X01");
    expect(() => validateA1Oracle(missingFalsification)).toThrow(/case count|falsification/u);

    const malformed = mutableOracle() as unknown as { version: string; cases: unknown[]; injected?: string };
    malformed.injected = "not allowed";
    expect(() => validateA1Oracle(malformed as unknown as A1OracleDefinition)).toThrow(/unknown or missing/u);

    const malformedNested = mutableOracle();
    (malformedNested.cases[0]!.subjects[0] as unknown as { desiredMembershipDisposition: string })
      .desiredMembershipDisposition = "invented";
    expect(() => validateA1Oracle(malformedNested)).toThrow(/enum value/u);

    const malformedReason = mutableOracle();
    (malformedReason.cases[0] as unknown as { explanatoryReasonCode: string })
      .explanatoryReasonCode = "A1_INVENTED_REASON";
    expect(() => validateA1Oracle(malformedReason)).toThrow(/explanatoryReasonCode/u);

    const malformedRelation = mutableOracle();
    (malformedRelation.cases[0]!.fixture.edges[0] as unknown as { relation: string }).relation = "invented";
    expect(() => validateA1Oracle(malformedRelation)).toThrow(/edge.relation/u);

    const unsafeInput = mutableOracle();
    const extractionCase = unsafeInput.cases.find((item) => item.caseId === "A1-C05")!;
    (extractionCase.fixture.workspaceInputs[0] as unknown as { path: string }).path = "../escape.ts";
    expect(() => validateA1Oracle(unsafeInput)).toThrow(/safe relative fixture path/u);

    const unsafeSelector = mutableOracle();
    const extractedSubject = unsafeSelector.cases.find((item) => item.caseId === "A1-C05")!.subjects[0]!;
    (extractedSubject.selector as unknown as { extractedPath: string }).extractedPath = "../escape.ts";
    expect(() => validateA1Oracle(unsafeSelector)).toThrow(/safe relative fixture path/u);

    const gitControlInput = mutableOracle();
    const gitControlCase = gitControlInput.cases.find((item) => item.caseId === "A1-C05")!;
    (gitControlCase.fixture.workspaceInputs[0] as unknown as { path: string }).path = ".GIT/config";
    expect(() => validateA1Oracle(gitControlInput)).toThrow(/forbidden Git control path/u);

    const windowsAliasInput = mutableOracle();
    const windowsAliasCase = windowsAliasInput.cases.find((item) => item.caseId === "A1-C05")!;
    (windowsAliasCase.fixture.workspaceInputs[0] as unknown as { path: string }).path = ".git./config";
    expect(() => validateA1Oracle(windowsAliasInput)).toThrow(/safe relative fixture path/u);

    const windowsDeviceInput = mutableOracle();
    const windowsDeviceCase = windowsDeviceInput.cases.find((item) => item.caseId === "A1-C05")!;
    (windowsDeviceCase.fixture.workspaceInputs[0] as unknown as { path: string }).path = "NUL.txt";
    expect(() => validateA1Oracle(windowsDeviceInput)).toThrow(/Windows device path/u);

    const excessiveAttributes = mutableOracle();
    (excessiveAttributes.cases[0]!.fixture.entities[0] as unknown as {
      attributes: Record<string, string>;
    }).attributes = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`key${index}`, "value"]));
    expect(() => validateA1Oracle(excessiveAttributes)).toThrow(/attribute bound/u);
  });

  it("fails closed before aggregate or digest emission when runtime fixture materialization is invalid", () => {
    const isolatedTemp = mkdtempSync(path.join(tmpdir(), "impact-atlas-a1-test-"));
    const previousTemp = process.env.TEMP;
    const previousTmp = process.env.TMP;
    const invalid = mutableOracle();
    const extractionCase = invalid.cases.find((item) => item.caseId === "A1-C05")!;
    (extractionCase.subjects[0]!.selector as unknown as { extractedName: string }).extractedName = "missingSymbol";
    const frozenInvalid = createFrozenA1Oracle(invalid);
    let thrown: unknown;
    try {
      process.env.TEMP = isolatedTemp;
      process.env.TMP = isolatedTemp;
      try {
        evaluateA1Oracle({ oracle: frozenInvalid });
      } catch (error) {
        thrown = error;
      }
    } finally {
      if (previousTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = previousTemp;
      if (previousTmp === undefined) delete process.env.TMP;
      else process.env.TMP = previousTmp;
    }
    try {
      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toMatch(/A1_EVALUATION_FIXTURE_INVALID:A1-C05/u);
      expect(message).not.toMatch(/missingSymbol|impact-atlas-a1-oracle-/u);
      expect(readdirSync(isolatedTemp)).toEqual([]);
    } finally {
      rmSync(isolatedTemp, { recursive: true, force: true });
    }
  }, 90_000);

  it("revalidates and deeply freezes a canonical clone", () => {
    const rebuilt = createFrozenA1Oracle(mutableOracle());
    expect(canonicalA1Serialization(rebuilt)).toBe(canonicalA1Serialization(FROZEN_A1_ORACLE));
    expect(Object.isFrozen(rebuilt.cases[0]?.subjects[0]?.selector)).toBe(true);
  });
});
