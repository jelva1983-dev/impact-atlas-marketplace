import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import {
  CALIBRATION_CAPABILITY_POLICY_VERSION,
  CALIBRATION_COMPLETENESS_POLICY_VERSION,
  CALIBRATION_DRIFT_POLICY_VERSION,
  CALIBRATION_ELIGIBILITY_POLICY_VERSION,
  CALIBRATION_GOLDEN_PATH_POLICY_VERSION,
  CALIBRATION_MODULE_POLICY,
  CALIBRATION_MODULE_POLICY_VERSION,
  CALIBRATION_PROFILE_POLICY_VERSION,
  CALIBRATION_SEED_POLICY_VERSION,
  AtlasEngine,
  InMemoryGraphBuilder,
  classifyModuleEligibility,
  discoverCalibrationModules,
  type GitWorkspaceSnapshot,
  type GraphEntity,
  type ModuleMembershipClassification,
  type WorkspaceInput
} from "../../src/core/index.js";
import {
  analyzeNextjsRouteActionTestLinkage,
  contributeNextjsRouteActionTestLinkage,
  NEXTJS_ROUTE_ACTION_TEST_DIAGNOSTIC_PRODUCER_VERSION,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
  type NextjsLinkageSource
} from "../../src/adapters/nextjs/index.js";
import type { SupabaseApplicationLinkageResult } from
  "../../src/adapters/database/postgresql/supabase-js-application-linkage-types.js";
import type { AtlasGraphExtension } from
  "../../src/core/application/atlas-graph-extension.js";
import {
  A1_ORACLE_LIMITS,
  FROZEN_A1_FIXTURE_DIGEST,
  FROZEN_A1_ORACLE,
  FROZEN_A1_ORACLE_DIGEST,
  MODULE_CLASSIFICATION_A1_EVALUATOR_VERSION,
  canonicalA1Serialization,
  domainSeparatedA1Digest,
  validateA1Oracle,
  type A1AnchorBehavior,
  type A1DesiredEligibility,
  type A1DesiredMembership,
  type A1OracleCase,
  type A1OracleDefinition
} from "./module-classification-a1-oracle.js";

export type A1ComparisonState =
  | "SATISFIED"
  | "UNSATISFIED"
  | "PARTIALLY_SATISFIED"
  | "EXPECTED_AMBIGUOUS"
  | "EXPECTED_UNCLASSIFIED"
  | "EVALUATOR_UNSUPPORTED"
  | "FIXTURE_INVALID";

export type A1AggregateCategory =
  | "correct anchor behavior"
  | "correct member behavior"
  | "correct shared/platform behavior"
  | "correct multi-membership"
  | "correct ambiguity preservation"
  | "correct technical behavior"
  | "correct non-eligible separation"
  | "correct unsupported-boundary behavior"
  | "false merge"
  | "false split"
  | "invented classification"
  | "missing justified classification";

export interface A1ActualSubjectResult {
  readonly subjectId: string;
  readonly entityKind: string;
  readonly actualEligibilityCategory: A1DesiredEligibility;
  readonly actualAnchorBehavior: A1AnchorBehavior;
  readonly actualMembershipDisposition: ModuleMembershipClassification;
  readonly actualModuleLabels: readonly string[];
}

export interface A1CaseComparison {
  readonly caseId: string;
  readonly fixtureFamilyId: string;
  readonly caseKind: "NORMAL" | "FALSIFICATION";
  readonly desiredResult: {
    readonly eligibility: string;
    readonly anchor: string;
    readonly membership: string;
    readonly moduleLabels: readonly string[];
    readonly technicalModuleLabels: readonly string[];
    readonly reasonCode: string;
  };
  readonly actualResult: {
    readonly moduleLabels: readonly string[];
    readonly technicalModuleLabels: readonly string[];
    readonly unknownRelationCount: number;
    readonly actualDeterministicOrdering: readonly string[];
    readonly productionOrderingStable: boolean;
    readonly subjects: readonly A1ActualSubjectResult[];
  };
  readonly comparisonState: A1ComparisonState;
  readonly mismatchReasonCodes: readonly string[];
}

export interface A1EvaluationReceipt {
  readonly evaluatorVersion: typeof MODULE_CLASSIFICATION_A1_EVALUATOR_VERSION;
  readonly oracleVersion: string;
  readonly oracleDigest: string;
  readonly fixtureDigest: string;
  readonly productionPolicyDigest: string;
  readonly productionPolicyVersions: Readonly<Record<string, string>>;
  readonly runtimeIdentity: {
    readonly node: string;
    readonly platform: string;
    readonly architecture: string;
    readonly napi: string;
  };
  readonly caseIds: readonly string[];
  readonly caseCount: number;
  readonly cases: readonly A1CaseComparison[];
  readonly aggregateCounts: Readonly<Record<A1AggregateCategory, number>>;
  readonly evaluationDigest: string;
}

export interface A1EvaluationMeasurements {
  readonly oracleConstructionMs: number;
  readonly currentPolicyEvaluationMs: number;
  readonly oracleBytes: number;
  readonly evaluationReceiptBytes: number;
  readonly caseCount: number;
}

export interface A1EvaluationRun {
  readonly receipt: A1EvaluationReceipt;
  readonly measurements: A1EvaluationMeasurements;
}

const encoder = new TextEncoder();
const codePointOrder = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
const sorted = (values: readonly string[]): readonly string[] =>
  [...values].sort(codePointOrder);
const isCodePointSorted = (values: readonly string[]): boolean =>
  values.every((value, index) => index === 0 || codePointOrder(values[index - 1]!, value) <= 0);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function runFixtureGit(root: string, args: readonly string[]): void {
  const gitEnvironment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^GIT_/iu.test(key)) gitEnvironment[key] = value;
  }
  Object.assign(gitEnvironment, {
    GIT_ATTR_NOSYSTEM: "1",
    GIT_AUTHOR_EMAIL: "oracle@example.test",
    GIT_AUTHOR_NAME: "A1 Synthetic Oracle",
    GIT_COMMITTER_EMAIL: "oracle@example.test",
    GIT_COMMITTER_NAME: "A1 Synthetic Oracle",
    GIT_CONFIG_GLOBAL: "NUL",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0"
  });
  execFileSync("git", ["-c", "core.hooksPath=NUL", ...args], {
    cwd: root,
    env: gitEnvironment,
    maxBuffer: 64 * 1_024,
    stdio: "ignore",
    timeout: 5_000,
    windowsHide: true
  });
}

function fixedFixtureErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const codes = [
    "A1_EXTRACTION_SELECTOR_MISSING",
    "A1_EXTRACTION_SELECTOR_AMBIGUOUS",
    "A1_EXTRACTION_EVIDENCE_MISSING",
    "A1_FIXTURE_DANGLING_EDGE",
    "A1_FIXTURE_SUBJECT_MISSING",
    "A1_FIXTURE_PIPELINE_RESULT_MISSING"
  ] as const;
  return codes.find((code) => message.startsWith(code)) ?? "A1_RUNTIME_MATERIALIZATION_FAILED";
}

function nextjsFixtureExtension(sources: readonly NextjsLinkageSource[]): AtlasGraphExtension {
  return {
    snapshotKeys: ["module-classification-a1-nextjs-fixture-v1"],
    contribute({ builder, workspace, profiles }) {
      const workspaceContext = {
        kind: "workspace" as const,
        projectId: workspace.identity.projectId,
        revision: workspace.identity.revision,
        worktreeId: workspace.identity.worktreeId,
        overlayId: workspace.identity.overlayId,
        profiles: profiles.map((profile) => profile.id)
      };
      const supabaseApplication = {
        formatVersion: 1,
        analysisId: "a1-empty-application-analysis",
        analysisHash: "a1-empty-application-hash",
        generatedAt: workspace.identity.generatedAt,
        sourceKind: "source_intent",
        limitation: "Static application source intent only; not runtime authentication, deployed credentials, request execution, RLS authorization, reachability, or production access.",
        identity: {
          workspace: workspaceContext,
          catalogId: "a1-empty-catalog",
          catalogContentId: "a1-empty-catalog-content",
          securityAnalysisId: "a1-empty-security-analysis",
          extractorId: "a1-empty-application-linkage",
          extractorVersion: "1"
        },
        coverage: [],
      clients: [],
      databaseReferences: [],
        calls: [],
        diagnostics: [],
        truncated: false,
        analyzedWork: 0,
        conclusion: "no_supported_calls"
      } as SupabaseApplicationLinkageResult;
      const result = analyzeNextjsRouteActionTestLinkage({
        workspace: workspaceContext,
        profiles,
        sources,
        typescriptGraph: builder.build(),
        supabaseApplication
      });
      const contribution = contributeNextjsRouteActionTestLinkage(
        builder,
        workspace,
        profiles,
        result
      );
      return {
        unknownRelations: contribution.unresolvedLinks,
        unknownRelationContributions: contribution.relationDiagnostics.map(
          (diagnostic) => ({
          producerId: "nextjs_route_action_test",
          producerVersion:
            NEXTJS_ROUTE_ACTION_TEST_DIAGNOSTIC_PRODUCER_VERSION,
          ...diagnostic
        })),
        truncated: contribution.truncated
      };
    }
  };
}

export const A1_PRODUCTION_POLICY_VERSIONS = deepFreeze({
  capability: CALIBRATION_CAPABILITY_POLICY_VERSION,
  completeness: CALIBRATION_COMPLETENESS_POLICY_VERSION,
  drift: CALIBRATION_DRIFT_POLICY_VERSION,
  eligibility: CALIBRATION_ELIGIBILITY_POLICY_VERSION,
  goldenPaths: CALIBRATION_GOLDEN_PATH_POLICY_VERSION,
  modules: CALIBRATION_MODULE_POLICY_VERSION,
  profiles: CALIBRATION_PROFILE_POLICY_VERSION,
  seeds: CALIBRATION_SEED_POLICY_VERSION
});

export const A1_PRODUCTION_POLICY_DIGEST = domainSeparatedA1Digest(
  "impact-atlas:module-classification-a1-production-policy:v1",
  { policy: CALIBRATION_MODULE_POLICY, versions: A1_PRODUCTION_POLICY_VERSIONS }
);

interface MaterializedCase {
  readonly graph: ReturnType<InMemoryGraphBuilder["build"]>;
  readonly workspace: GitWorkspaceSnapshot;
  readonly entities: ReadonlyMap<string, GraphEntity>;
  readonly unknownRelationCount: number;
  readonly cleanup: () => void;
}

export interface A1C05ContainmentDiagnostics {
  readonly moduleLabels: readonly string[];
  readonly bounded: {
    readonly disposition: ModuleMembershipClassification;
    readonly moduleLabels: readonly string[];
    readonly score: number | undefined;
  };
  readonly overBound: {
    readonly disposition: ModuleMembershipClassification;
    readonly moduleLabels: readonly string[];
    readonly score: number | undefined;
  };
}

function materializeCase(item: A1OracleCase, reverseInsertion: boolean): MaterializedCase {
  const root = mkdtempSync(path.join(tmpdir(), "impact-atlas-a1-oracle-"));
  try {
  const inputs: WorkspaceInput[] = item.fixture.workspaceInputs.map((input) => {
    const absolutePath = path.join(root, ...input.path.split("/"));
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, input.content, "utf8");
    const contentHash = sha256(input.content);
    return {
      path: input.path,
      absolutePath,
      kind: "tracked",
      contentHash,
      gitObjectId: contentHash,
      state: "present"
    };
  });
  let extractedUnknownRelationCount: number | undefined;
  if (item.representationLevel !== "DOMAIN_GRAPH_FIXTURE") {
    runFixtureGit(root, ["init"]);
    runFixtureGit(root, ["add", "."]);
    runFixtureGit(root, ["commit", "-m", "synthetic fixture"]);
    const sources = item.fixture.workspaceInputs.map((input) => ({
      path: input.path,
      content: input.content,
      contentHash: sha256(input.content)
    }));
    const index = new AtlasEngine().index(
      root,
      [item.selectedProfile],
      "full",
      "source-only-v1",
      [],
      { bindings: [] },
      [nextjsFixtureExtension(sources)]
    );
    const entities = new Map<string, GraphEntity>();
    for (const expected of item.subjects) {
      const selector = expected.selector;
      const matches = index.graph.entities.filter((candidate) =>
        candidate.kind === selector.extractedKind &&
        candidate.name === selector.extractedName &&
        candidate.attributes.path === selector.extractedPath
      );
      if (matches.length !== 1) {
        throw new Error(`A1_EXTRACTION_SELECTOR_${matches.length === 0 ? "MISSING" : "AMBIGUOUS"}:${expected.subjectId}`);
      }
      entities.set(selector.fixtureKey, matches[0]!);
    }
    const requiredRelations = new Map<string, readonly string[]>([
      ["CALL", ["calls", "may_call", "observed_call"]],
      ["EXACT_EXPORT", ["exports"]],
      ["EXACT_IMPORT", ["imports"]]
    ]);
    for (const family of item.requiredStructuralEvidenceFamilies) {
      const relations = requiredRelations.get(family);
      if (relations !== undefined && !index.graph.edges.some((edgeValue) =>
        relations.includes(edgeValue.relation)
      )) {
        throw new Error(`A1_EXTRACTION_EVIDENCE_MISSING:${family}`);
      }
    }
    if (item.requiredStructuralEvidenceFamilies.includes("UNKNOWN_RELATION") &&
        index.scope.unknownRelations === 0) {
      throw new Error("A1_EXTRACTION_EVIDENCE_MISSING:UNKNOWN_RELATION");
    }
    extractedUnknownRelationCount = index.scope.unknownRelations;
    if (item.representationLevel === "EXTRACTION_INTEGRATION_FIXTURE") {
      return {
        graph: index.graph,
        workspace: index.workspace,
        entities,
        unknownRelationCount: index.scope.unknownRelations,
        cleanup: () => rmSync(root, { recursive: true, force: true })
      };
    }
  }
  const builder = new InMemoryGraphBuilder(`module-classification-a1:${item.caseId}`);
  const entityDefinitions = reverseInsertion && item.fixture.insertionOrderProbe
    ? [...item.fixture.entities].reverse()
    : item.fixture.entities;
  const entities = new Map<string, GraphEntity>();
  for (const definition of entityDefinitions) {
    const created = builder.addEntity({
      key: definition.key,
      kind: definition.kind,
      name: definition.name,
      attributes: definition.attributes
    });
    entities.set(definition.key, created);
  }
  const edgeDefinitions = reverseInsertion && item.fixture.insertionOrderProbe
    ? [...item.fixture.edges].reverse()
    : item.fixture.edges;
  for (const definition of edgeDefinitions) {
    const source = entities.get(definition.source);
    const target = entities.get(definition.target);
    if (source === undefined || target === undefined) {
      throw new Error("A1_FIXTURE_DANGLING_EDGE");
    }
    builder.addEdge({
      source: source.id,
      target: target.id,
      relation: definition.relation,
      evidence: [{
        kind: "resolved",
        confidence: "confirmed",
        extractorId: "a1-synthetic-structural-fixture",
        extractorVersion: "1",
        revision: "revision:a1-synthetic",
        profile: definition.profile,
        provenance: "static_source",
        validFrom: "2026-08-05T00:00:00.000Z",
        stale: definition.stale
      }]
    });
  }
  const workspace: GitWorkspaceSnapshot = {
    identity: {
      projectId: "project:a1-synthetic",
      revision: "revision:a1-synthetic",
      worktreeId: "worktree:a1-synthetic",
      overlayId: "overlay:a1-synthetic",
      stagedOverlayId: "staged:a1-synthetic",
      unstagedOverlayId: "unstaged:a1-synthetic",
      root,
      generatedAt: "2026-08-05T00:00:00.000Z"
    },
    inputs,
    excludedInputs: [],
      status: [],
      corpusAdmission: {
        policyVersion: "workspace-inputs-v3",
        reAdmittedDependencyStorePrefixes: []
      }
  };
  return {
    graph: builder.build(),
    workspace,
    entities,
    unknownRelationCount: extractedUnknownRelationCount ?? item.fixture.unknownRelationCount,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function evaluateA1C05ContainmentDiagnostics(
  reverseInsertion = false
): A1C05ContainmentDiagnostics {
  const item = FROZEN_A1_ORACLE.cases.find((value) => value.caseId === "A1-C05");
  if (item === undefined) throw new Error("A1_C05_FIXTURE_MISSING");
  const materialized = materializeCase(item, reverseInsertion);
  try {
    const result = discoverCalibrationModules(
      materialized.graph,
      materialized.workspace,
      item.selectedProfile
    );
    const moduleById = new Map(result.modules.map((value) => [value.moduleId, value.label]));
    const diagnostics = (subjectId: string) => {
      const subject = item.subjects.find((value) => value.subjectId === subjectId);
      const entity = subject === undefined
        ? undefined
        : materialized.entities.get(subject.selector.fixtureKey);
      if (entity === undefined) throw new Error("A1_FIXTURE_SUBJECT_MISSING");
      const membership = result.memberships.find((value) => value.entityId === entity.id);
      if (membership === undefined) throw new Error("A1_FIXTURE_PIPELINE_RESULT_MISSING");
      const score = Math.max(
        ...[...(result.scoreByEntity.get(entity.id)?.values() ?? [])].map((value) => value.score),
        Number.NEGATIVE_INFINITY
      );
      return {
        disposition: membership.classification,
        moduleLabels: sorted(membership.moduleIds.map((moduleId) =>
          moduleById.get(moduleId) ?? "UNRESOLVED_MODULE"
        )),
        score: Number.isFinite(score) ? score : undefined
      };
    };
    return deepFreeze({
      moduleLabels: sorted(result.modules.map((value) => value.label)),
      bounded: diagnostics("member-bounded"),
      overBound: diagnostics("member-over-bound")
    });
  } finally {
    materialized.cleanup();
  }
}

function normalizeCase(item: A1OracleCase, reverseInsertion: boolean): A1CaseComparison {
  let materialized: MaterializedCase | undefined;
  try {
    materialized = materializeCase(item, reverseInsertion);
    const eligibility = classifyModuleEligibility(materialized.graph, item.selectedProfile);
    const discovery = discoverCalibrationModules(
      materialized.graph,
      materialized.workspace,
      item.selectedProfile
    );
    const eligibilityByEntity = new Map(eligibility.map((value) => [value.entityId, value]));
    const membershipByEntity = new Map(discovery.memberships.map((value) => [value.entityId, value]));
    const moduleById = new Map(discovery.modules.map((value) => [value.moduleId, value]));
    const anchorIds = new Set(discovery.modules.flatMap((value) => value.anchorEntityIds));
    const subjects: A1ActualSubjectResult[] = item.subjects.map((expected) => {
      const entityValue = materialized?.entities.get(expected.selector.fixtureKey);
      if (entityValue === undefined) throw new Error("A1_FIXTURE_SUBJECT_MISSING");
      const eligibilityValue = eligibilityByEntity.get(entityValue.id);
      const membershipValue = membershipByEntity.get(entityValue.id);
      if (eligibilityValue === undefined || membershipValue === undefined) {
        throw new Error("A1_FIXTURE_PIPELINE_RESULT_MISSING");
      }
      return {
        subjectId: expected.subjectId,
        entityKind: entityValue.kind,
        actualEligibilityCategory: eligibilityValue.eligibilityClass,
        actualAnchorBehavior: (anchorIds.has(entityValue.id) ? "ANCHOR" : "NON_ANCHOR") as A1AnchorBehavior,
        actualMembershipDisposition: membershipValue.classification,
        actualModuleLabels: sorted(membershipValue.moduleIds.map((id) => moduleById.get(id)?.label ?? "UNRESOLVED_MODULE"))
      };
    }).sort((left, right) => codePointOrder(left.subjectId, right.subjectId));
    const actualModuleLabels = sorted(discovery.modules.map((value) => value.label));
    const technicalModuleLabels = sorted(discovery.modules
      .filter((value) => value.candidateClass === "technical_endpoint")
      .map((value) => value.label));
    const actualDeterministicOrdering = sorted([
      ...actualModuleLabels,
      ...subjects.map((value) => value.subjectId)
    ]);
    const productionOrderingStable = isCodePointSorted(discovery.modules.map((value) => `${value.key}\0${value.moduleId}`)) &&
      isCodePointSorted(discovery.memberships.map((value) => `${value.classification}\0${value.entityId}`)) &&
      isCodePointSorted(discovery.membershipEvidence.map((value) => value.evidenceId));
    const mismatches: string[] = [];
    let matchedDimensions = 0;
    let totalDimensions = 2;
    if (canonicalA1Serialization(actualModuleLabels) === canonicalA1Serialization(item.expectedModuleLabels)) {
      matchedDimensions += 1;
    } else mismatches.push("A1_MODULE_SET_MISMATCH");
    if (canonicalA1Serialization(technicalModuleLabels) === canonicalA1Serialization(item.expectedTechnicalModuleLabels)) {
      matchedDimensions += 1;
    } else mismatches.push("A1_TECHNICAL_SET_MISMATCH");
    if (item.requiredStructuralEvidenceFamilies.includes("UNKNOWN_RELATION")) {
      totalDimensions += 1;
      if (materialized.unknownRelationCount >= item.fixture.unknownRelationCount) matchedDimensions += 1;
      else mismatches.push("A1_UNKNOWN_RELATION_COUNT_MISMATCH");
    }
    totalDimensions += 2;
    if (canonicalA1Serialization(actualDeterministicOrdering) ===
        canonicalA1Serialization(item.expectedDeterministicOrdering)) matchedDimensions += 1;
    else mismatches.push("A1_DETERMINISTIC_ORDER_EXPECTATION_MISMATCH");
    if (productionOrderingStable) matchedDimensions += 1;
    else mismatches.push("A1_PRODUCTION_ORDER_UNSTABLE");
    for (const expected of item.subjects) {
      const actual = subjects.find((value) => value.subjectId === expected.subjectId);
      if (actual === undefined) throw new Error("A1_FIXTURE_SUBJECT_MISSING");
      const dimensions: readonly [boolean, string][] = [
        [actual.actualEligibilityCategory === expected.desiredEligibilityCategory, "A1_ELIGIBILITY_MISMATCH"],
        [actual.actualAnchorBehavior === expected.desiredAnchorBehavior, "A1_ANCHOR_MISMATCH"],
        [actual.actualMembershipDisposition === expected.desiredMembershipDisposition, "A1_MEMBERSHIP_MISMATCH"],
        [canonicalA1Serialization(actual.actualModuleLabels) === canonicalA1Serialization(expected.expectedModuleLabels), "A1_SUBJECT_MODULE_SET_MISMATCH"]
      ];
      totalDimensions += dimensions.length;
      for (const [matches, reason] of dimensions) {
        if (matches) matchedDimensions += 1;
        else mismatches.push(`${reason}:${expected.subjectId}`);
      }
    }
    let comparisonState: A1ComparisonState;
    if (item.evaluatorUnsupportedReason !== null) comparisonState = "EVALUATOR_UNSUPPORTED";
    else if (matchedDimensions === totalDimensions) {
      comparisonState = item.subjects.every((value) => value.desiredMembershipDisposition === "ambiguous")
        ? "EXPECTED_AMBIGUOUS"
        : item.subjects.every((value) => value.desiredMembershipDisposition === "unclassified")
          ? "EXPECTED_UNCLASSIFIED"
          : "SATISFIED";
    } else if (matchedDimensions === 0) comparisonState = "UNSATISFIED";
    else comparisonState = "PARTIALLY_SATISFIED";
    return deepFreeze({
      caseId: item.caseId,
      fixtureFamilyId: item.fixtureFamilyId,
      caseKind: item.caseKind,
      desiredResult: {
        eligibility: item.desiredEligibilityCategory,
        anchor: item.desiredAnchorBehavior,
        membership: item.desiredMembershipDisposition,
        moduleLabels: item.expectedModuleLabels,
        technicalModuleLabels: item.expectedTechnicalModuleLabels,
        reasonCode: item.explanatoryReasonCode
      },
      actualResult: {
        moduleLabels: actualModuleLabels,
        technicalModuleLabels,
        unknownRelationCount: materialized.unknownRelationCount,
        actualDeterministicOrdering,
        productionOrderingStable,
        subjects
      },
      comparisonState,
      mismatchReasonCodes: sorted([...new Set(mismatches)])
    });
  } catch (error) {
    return deepFreeze({
      caseId: item.caseId,
      fixtureFamilyId: item.fixtureFamilyId,
      caseKind: item.caseKind,
      desiredResult: {
        eligibility: item.desiredEligibilityCategory,
        anchor: item.desiredAnchorBehavior,
        membership: item.desiredMembershipDisposition,
        moduleLabels: item.expectedModuleLabels,
        technicalModuleLabels: item.expectedTechnicalModuleLabels,
        reasonCode: item.explanatoryReasonCode
      },
      actualResult: {
        moduleLabels: [], technicalModuleLabels: [], unknownRelationCount: 0,
        actualDeterministicOrdering: [], productionOrderingStable: false, subjects: []
      },
      comparisonState: "FIXTURE_INVALID",
      mismatchReasonCodes: [`A1_FIXTURE_INVALID:${fixedFixtureErrorCode(error)}`]
    });
  } finally {
    materialized?.cleanup();
  }
}

function emptyAggregate(): Record<A1AggregateCategory, number> {
  return {
    "correct anchor behavior": 0,
    "correct member behavior": 0,
    "correct shared/platform behavior": 0,
    "correct multi-membership": 0,
    "correct ambiguity preservation": 0,
    "correct technical behavior": 0,
    "correct non-eligible separation": 0,
    "correct unsupported-boundary behavior": 0,
    "false merge": 0,
    "false split": 0,
    "invented classification": 0,
    "missing justified classification": 0
  };
}

function aggregateCases(cases: readonly A1CaseComparison[], oracle: A1OracleDefinition): Readonly<Record<A1AggregateCategory, number>> {
  const aggregate = emptyAggregate();
  for (const result of cases) {
    const desired = oracle.cases.find((item) => item.caseId === result.caseId);
    if (desired === undefined) continue;
    if (desired.expectedModuleLabels.some((label) => !result.actualResult.moduleLabels.includes(label))) {
      aggregate["false merge"] += 1;
    }
    if (result.actualResult.moduleLabels.some((label) => !desired.expectedModuleLabels.includes(label))) {
      aggregate["false split"] += 1;
    }
    if (canonicalA1Serialization(result.actualResult.technicalModuleLabels) === canonicalA1Serialization(desired.expectedTechnicalModuleLabels)) {
      aggregate["correct technical behavior"] += 1;
    }
    for (const expected of desired.subjects) {
      const actual = result.actualResult.subjects.find((item) => item.subjectId === expected.subjectId);
      if (actual === undefined) continue;
      if (actual.actualAnchorBehavior === expected.desiredAnchorBehavior) aggregate["correct anchor behavior"] += 1;
      if (actual.actualMembershipDisposition === expected.desiredMembershipDisposition) aggregate["correct member behavior"] += 1;
      if ((expected.desiredMembershipDisposition === "shared" || expected.desiredEligibilityCategory === "shared_platform") &&
          actual.actualMembershipDisposition === expected.desiredMembershipDisposition &&
          actual.actualEligibilityCategory === expected.desiredEligibilityCategory) {
        aggregate["correct shared/platform behavior"] += 1;
      }
      if (expected.expectedModuleLabels.length > 1 &&
          canonicalA1Serialization(actual.actualModuleLabels) === canonicalA1Serialization(expected.expectedModuleLabels)) {
        aggregate["correct multi-membership"] += 1;
      }
      if (expected.desiredMembershipDisposition === "ambiguous" && actual.actualMembershipDisposition === "ambiguous") {
        aggregate["correct ambiguity preservation"] += 1;
      }
      if (["generated", "test_only", "technical_internal", "non_module_eligible"].includes(expected.desiredMembershipDisposition) &&
          actual.actualMembershipDisposition === expected.desiredMembershipDisposition) {
        aggregate["correct non-eligible separation"] += 1;
      }
      if (expected.desiredMembershipDisposition === "unclassified") {
        if (actual.actualMembershipDisposition === "unclassified") aggregate["correct unsupported-boundary behavior"] += 1;
        else aggregate["invented classification"] += 1;
      } else if (["core", "shared", "cross_module", "ambiguous"].includes(expected.desiredMembershipDisposition) &&
          actual.actualMembershipDisposition === "unclassified") {
        aggregate["missing justified classification"] += 1;
      }
    }
  }
  return deepFreeze(aggregate);
}

export function evaluateA1Oracle(options: {
  readonly oracle?: A1OracleDefinition;
  readonly reverseInsertion?: boolean;
} = {}): A1EvaluationRun {
  const constructionStart = performance.now();
  const oracle = options.oracle ?? FROZEN_A1_ORACLE;
  validateA1Oracle(oracle);
  const oracleJson = canonicalA1Serialization(oracle);
  const oracleConstructionMs = performance.now() - constructionStart;
  const evaluationStart = performance.now();
  const cases: A1CaseComparison[] = [];
  for (const item of oracle.cases) {
    const result = normalizeCase(item, options.reverseInsertion ?? false);
    if (result.comparisonState === "FIXTURE_INVALID") {
      throw new Error(`A1_EVALUATION_FIXTURE_INVALID:${result.caseId}:${result.mismatchReasonCodes.join(",")}`);
    }
    cases.push(result);
  }
  const aggregateCounts = aggregateCases(cases, oracle);
  const withoutDigest = {
    evaluatorVersion: MODULE_CLASSIFICATION_A1_EVALUATOR_VERSION,
    oracleVersion: oracle.version,
    oracleDigest: domainSeparatedA1Digest("impact-atlas:module-classification-a1-oracle:v1", oracle),
    fixtureDigest: oracle === FROZEN_A1_ORACLE
      ? FROZEN_A1_FIXTURE_DIGEST
      : domainSeparatedA1Digest("impact-atlas:module-classification-a1-fixtures:v1", oracle.cases.map((item) => ({
          caseId: item.caseId, fixtureFamilyId: item.fixtureFamilyId,
          representationLevel: item.representationLevel, fixture: item.fixture
        }))),
    productionPolicyDigest: A1_PRODUCTION_POLICY_DIGEST,
    productionPolicyVersions: A1_PRODUCTION_POLICY_VERSIONS,
    runtimeIdentity: {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      napi: process.versions.napi ?? "UNAVAILABLE"
    },
    caseIds: oracle.cases.map((item) => item.caseId),
    caseCount: oracle.cases.length,
    cases,
    aggregateCounts
  };
  const evaluationDigest = domainSeparatedA1Digest(
    "impact-atlas:module-classification-a1-evaluation:v1",
    withoutDigest
  );
  const receipt = deepFreeze({ ...withoutDigest, evaluationDigest });
  const currentPolicyEvaluationMs = performance.now() - evaluationStart;
  const evaluationReceiptBytes = encoder.encode(canonicalA1Serialization(receipt)).byteLength;
  if (evaluationReceiptBytes > A1_ORACLE_LIMITS.serializedBytes) {
    throw new Error("A1_EVALUATION_RECEIPT_BOUND_EXHAUSTED");
  }
  return deepFreeze({
    receipt,
    measurements: {
      oracleConstructionMs,
      currentPolicyEvaluationMs,
      oracleBytes: encoder.encode(oracleJson).byteLength,
      evaluationReceiptBytes,
      caseCount: oracle.cases.length
    }
  });
}

export function frozenA1OracleIdentity(): {
  readonly oracleDigest: string;
  readonly fixtureDigest: string;
  readonly productionPolicyDigest: string;
} {
  return deepFreeze({
    oracleDigest: FROZEN_A1_ORACLE_DIGEST,
    fixtureDigest: FROZEN_A1_FIXTURE_DIGEST,
    productionPolicyDigest: A1_PRODUCTION_POLICY_DIGEST
  });
}

export function desiredA1MembershipIsClassified(value: A1DesiredMembership): boolean {
  return ["core", "shared", "cross_module", "ambiguous"].includes(value);
}
