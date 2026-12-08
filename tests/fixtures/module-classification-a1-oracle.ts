import { createHash } from "node:crypto";

import type { EntityKind, RelationKind } from "../../src/core/index.js";

export const MODULE_CLASSIFICATION_A1_ORACLE_VERSION =
  "module-classification-a1-oracle-v1" as const;

export const MODULE_CLASSIFICATION_A1_EVALUATOR_VERSION =
  "module-classification-a1-evaluator-v1" as const;

export const A1_ORACLE_LIMITS = Object.freeze({
  normalCasesMin: 12,
  normalCasesMax: 24,
  falsificationCasesMin: 4,
  falsificationCasesMax: 8,
  subjectsPerCase: 8,
  entitiesPerFixture: 64,
  edgesPerFixture: 128,
  workspaceInputsPerFixture: 16,
  attributesPerEntity: 16,
  stringsPerList: 32,
  stringBytes: 192,
  sourceBytesPerInput: 4_096,
  serializedBytes: 256 * 1_024,
  maximumEvidenceDepth: 4,
  maximumResultSubjects: 128
} as const);

export const A1_FIXTURE_FAMILIES = Object.freeze([
  "A1-F01", "A1-F02", "A1-F03", "A1-F04", "A1-F05", "A1-F06",
  "A1-F07", "A1-F08", "A1-F09", "A1-F10", "A1-F11", "A1-F12"
] as const);

export const A1_REASON_CODES = Object.freeze([
  "A1_MULTI_LAYER_REQUIRED",
  "A1_SHARED_UTILITY_NO_MERGE",
  "A1_TECHNICAL_ROUTE_ONLY",
  "A1_SERVER_ACTION_NOT_AUTOMATIC_ANCHOR",
  "A1_REEXPORT_BOUNDED",
  "A1_WRAPPER_BOUNDED",
  "A1_DUAL_MEMBERSHIP_RETAINED",
  "A1_AMBIGUITY_RETAINED",
  "A1_NON_ELIGIBLE_SEPARATION",
  "A1_DYNAMIC_RELATION_UNRESOLVED",
  "A1_PACKAGE_BOUNDARY_SUPPORTING_ONLY",
  "A1_BROAD_CLOSURE_NO_MERGE",
  "A1_FALSE_MERGE_TRAP",
  "A1_FORCED_CLASSIFICATION_TRAP",
  "A1_UNSUPPORTED_DYNAMIC_TRAP",
  "A1_INSERTION_ORDER_TRAP"
] as const);

const A1_REQUIRED_FALSIFICATION_REASON_CODES = Object.freeze([
  "A1_FALSE_MERGE_TRAP",
  "A1_FORCED_CLASSIFICATION_TRAP",
  "A1_UNSUPPORTED_DYNAMIC_TRAP",
  "A1_INSERTION_ORDER_TRAP"
] as const);

export type A1FixtureFamilyId = typeof A1_FIXTURE_FAMILIES[number];
export type A1RepresentationLevel =
  | "DOMAIN_GRAPH_FIXTURE"
  | "EXTRACTION_INTEGRATION_FIXTURE"
  | "MIXED_PIPELINE_FIXTURE";
export type A1CaseKind = "NORMAL" | "FALSIFICATION";
export type A1Risk = "LOW" | "MEDIUM" | "HIGH" | "VERY_HIGH";
export type A1AnchorBehavior = "ANCHOR" | "NON_ANCHOR" | "NOT_APPLICABLE";
export type A1DesiredMembership =
  | "core"
  | "shared"
  | "cross_module"
  | "ambiguous"
  | "unclassified"
  | "generated"
  | "test_only"
  | "technical_internal"
  | "non_module_eligible";
export type A1DesiredEligibility =
  | "module_anchor"
  | "module_member"
  | "shared_platform"
  | "technical_internal"
  | "generated"
  | "test_only"
  | "archive_legacy"
  | "non_module_eligible";
export type A1ReasonCode = typeof A1_REASON_CODES[number];

export interface A1EntitySelector {
  readonly fixtureKey: string;
  readonly extractedKind: EntityKind | null;
  readonly extractedName: string | null;
  readonly extractedPath: string | null;
}

export interface A1SubjectExpectation {
  readonly subjectId: string;
  readonly selector: A1EntitySelector;
  readonly desiredEligibilityCategory: A1DesiredEligibility;
  readonly desiredAnchorBehavior: A1AnchorBehavior;
  readonly desiredMembershipDisposition: A1DesiredMembership;
  readonly expectedModuleLabels: readonly string[];
}

export interface A1GraphEntityDefinition {
  readonly key: string;
  readonly kind: EntityKind;
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface A1GraphEdgeDefinition {
  readonly source: string;
  readonly target: string;
  readonly relation: RelationKind;
  readonly profile: "node:development";
  readonly generation: "CURRENT";
  readonly stale: false;
}

export interface A1WorkspaceInputDefinition {
  readonly path: string;
  readonly content: string;
}

export interface A1FixtureDefinition {
  readonly entities: readonly A1GraphEntityDefinition[];
  readonly edges: readonly A1GraphEdgeDefinition[];
  readonly workspaceInputs: readonly A1WorkspaceInputDefinition[];
  readonly unknownRelationCount: number;
  readonly maximumEvidenceDepth: number;
  readonly insertionOrderProbe: boolean;
}

export interface A1OracleCase {
  readonly caseId: string;
  readonly caseKind: A1CaseKind;
  readonly fixtureFamilyId: A1FixtureFamilyId;
  readonly representationLevel: A1RepresentationLevel;
  readonly selectedProfile: "node:development";
  readonly desiredEligibilityCategory: A1DesiredEligibility | "MIXED";
  readonly desiredAnchorBehavior: A1AnchorBehavior | "MIXED";
  readonly desiredMembershipDisposition: A1DesiredMembership | "MIXED";
  readonly desiredSharedCrossModuleTechnicalBehavior: string;
  readonly desiredAmbiguityOrUnclassifiedBehavior: string;
  readonly requiredStructuralEvidenceFamilies: readonly string[];
  readonly forbiddenInference: readonly string[];
  readonly falseMergeRisk: A1Risk;
  readonly falseSplitRisk: A1Risk;
  readonly expectedDeterministicOrdering: readonly string[];
  readonly explanatoryReasonCode: A1ReasonCode;
  readonly expectedModuleLabels: readonly string[];
  readonly expectedTechnicalModuleLabels: readonly string[];
  readonly evaluatorUnsupportedReason: string | null;
  readonly subjects: readonly A1SubjectExpectation[];
  readonly fixture: A1FixtureDefinition;
}

export interface A1OracleDefinition {
  readonly version: typeof MODULE_CLASSIFICATION_A1_ORACLE_VERSION;
  readonly cases: readonly A1OracleCase[];
}

const encoder = new TextEncoder();
const codePointOrder = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function sortedUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort(codePointOrder);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort(codePointOrder).map((key) => [
      key, canonicalValue(record[key])
    ]));
  }
  return value;
}

export function canonicalA1Serialization(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

export function domainSeparatedA1Digest(domain: string, value: unknown): string {
  return createHash("sha256")
    .update(domain, "utf8")
    .update("\0", "utf8")
    .update(canonicalA1Serialization(value), "utf8")
    .digest("hex");
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function assertKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const actual = Object.keys(value).sort(codePointOrder);
  const expected = [...keys].sort(codePointOrder);
  if (canonicalA1Serialization(actual) !== canonicalA1Serialization(expected)) {
    throw new Error(`${label} has unknown or missing fields.`);
  }
}

function assertBoundedString(value: unknown, label: string, pattern?: RegExp): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > A1_ORACLE_LIMITS.stringBytes ||
      encoder.encode(value).byteLength > A1_ORACLE_LIMITS.stringBytes ||
      (pattern !== undefined && !pattern.test(value))) {
    throw new Error(`${label} is malformed or exceeds its bound.`);
  }
}

function assertEnum(value: unknown, values: readonly string[], label: string): void {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new Error(`${label} is not an allowed enum value.`);
  }
}

function assertSafeRelativePath(value: unknown, label: string): asserts value is string {
  assertBoundedString(value, label, /^(?![A-Za-z]:|\/|\\)[\w./-]+$/u);
  const parts = value.replaceAll("\\", "/").split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || part.endsWith("."))) {
    throw new Error(`${label} is not a safe relative fixture path.`);
  }
  const gitControlNames = new Set([
    ".git", ".gitattributes", ".gitconfig", ".gitignore", ".gitmodules"
  ]);
  if (parts.some((part) => gitControlNames.has(part.toLowerCase()))) {
    throw new Error(`${label} is a forbidden Git control path.`);
  }
  const windowsDeviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
  if (parts.some((part) => windowsDeviceName.test(part))) {
    throw new Error(`${label} is a forbidden Windows device path.`);
  }
}

function assertSortedUnique(values: readonly string[], label: string): void {
  if (!Array.isArray(values) || values.length > A1_ORACLE_LIMITS.stringsPerList ||
      values.some((value) => typeof value !== "string" || value.length === 0 ||
      value.length > A1_ORACLE_LIMITS.stringBytes ||
      encoder.encode(value).byteLength > A1_ORACLE_LIMITS.stringBytes)) {
    throw new Error(`${label} contains a malformed string.`);
  }
  const canonical = sortedUnique(values);
  if (canonical.length !== values.length || canonical.some((item, index) => item !== values[index])) {
    throw new Error(`${label} must use unique code-point ordering.`);
  }
}

const caseKeys = [
  "caseId", "caseKind", "fixtureFamilyId", "representationLevel", "selectedProfile",
  "desiredEligibilityCategory", "desiredAnchorBehavior", "desiredMembershipDisposition",
  "desiredSharedCrossModuleTechnicalBehavior", "desiredAmbiguityOrUnclassifiedBehavior",
  "requiredStructuralEvidenceFamilies", "forbiddenInference", "falseMergeRisk", "falseSplitRisk",
  "expectedDeterministicOrdering", "explanatoryReasonCode", "expectedModuleLabels",
  "expectedTechnicalModuleLabels", "evaluatorUnsupportedReason", "subjects", "fixture"
] as const;

function validateFixture(fixture: A1FixtureDefinition, label: string): void {
  assertKeys(fixture as unknown as Record<string, unknown>, [
    "entities", "edges", "workspaceInputs", "unknownRelationCount", "maximumEvidenceDepth",
    "insertionOrderProbe"
  ], label);
  if (!Number.isSafeInteger(fixture.unknownRelationCount) ||
      !Number.isSafeInteger(fixture.maximumEvidenceDepth) ||
      typeof fixture.insertionOrderProbe !== "boolean" ||
      fixture.entities.length > A1_ORACLE_LIMITS.entitiesPerFixture ||
      fixture.edges.length > A1_ORACLE_LIMITS.edgesPerFixture ||
      fixture.workspaceInputs.length > A1_ORACLE_LIMITS.workspaceInputsPerFixture ||
      fixture.maximumEvidenceDepth > A1_ORACLE_LIMITS.maximumEvidenceDepth ||
      fixture.maximumEvidenceDepth < 0 || fixture.unknownRelationCount < 0) {
    throw new Error(`${label} exceeds a fixture bound.`);
  }
  const entityKeys = fixture.entities.map((item) => item.key);
  assertSortedUnique(entityKeys, `${label}.entities`);
  const entitySet = new Set(entityKeys);
  const entityKinds = [
    "repository", "module", "file", "symbol", "route", "api_operation", "query",
    "database_object", "migration", "environment", "test", "job", "queue",
    "external_service", "generated_artifact"
  ] as const;
  const relationKinds = [
    "contains", "imports", "exports", "calls", "reads", "writes", "references",
    "applies_to", "grants_on", "executes", "refreshes", "exposes", "tests",
    "generates", "generated_from", "migrates", "deploys_to", "observed_call", "may_call"
  ] as const;
  for (const entityValue of fixture.entities) {
    assertKeys(entityValue as unknown as Record<string, unknown>, ["key", "kind", "name", "attributes"], `${label}.entity`);
    assertBoundedString(entityValue.key, `${label}.entity.key`, /^[a-z0-9][a-z0-9-]*$/u);
    assertBoundedString(entityValue.name, `${label}.entity.name`);
    assertEnum(entityValue.kind, entityKinds, `${label}.entity.kind`);
    if (Object.keys(entityValue.attributes).length > A1_ORACLE_LIMITS.attributesPerEntity) {
      throw new Error(`${label} exceeds the entity attribute bound.`);
    }
    for (const [key, value] of Object.entries(entityValue.attributes)) {
      assertBoundedString(key, `${label}.attribute.key`);
      if (!["string", "number", "boolean"].includes(typeof value) ||
          (typeof value === "number" && !Number.isFinite(value))) {
        throw new Error(`${label} has a malformed entity attribute.`);
      }
      if (typeof value === "string") assertBoundedString(value, `${label}.attribute.value`);
      if (key === "path") assertSafeRelativePath(value, `${label}.entity.path`);
    }
  }
  const edgeKeys = fixture.edges.map((item) => `${item.source}\0${item.target}\0${item.relation}`);
  assertSortedUnique(edgeKeys, `${label}.edges`);
  for (const edge of fixture.edges) {
    assertKeys(edge as unknown as Record<string, unknown>, [
      "source", "target", "relation", "profile", "generation", "stale"
    ], `${label}.edge`);
    assertEnum(edge.relation, relationKinds, `${label}.edge.relation`);
    if (!entitySet.has(edge.source) || !entitySet.has(edge.target) || edge.stale ||
        edge.generation !== "CURRENT" || edge.profile !== "node:development") {
      throw new Error(`${label} has conflicting, stale, wrong-generation, or dangling evidence.`);
    }
  }
  const paths = fixture.workspaceInputs.map((item) => item.path);
  assertSortedUnique(paths, `${label}.workspaceInputs`);
  for (const input of fixture.workspaceInputs) {
    assertKeys(input as unknown as Record<string, unknown>, ["path", "content"], `${label}.workspaceInput`);
    assertSafeRelativePath(input.path, `${label}.path`);
    if (typeof input.content !== "string" || input.content.length > A1_ORACLE_LIMITS.sourceBytesPerInput ||
        encoder.encode(input.content).byteLength > A1_ORACLE_LIMITS.sourceBytesPerInput) {
      throw new Error(`${label} contains an excessive synthetic source input.`);
    }
  }
}

export function validateA1Oracle(input: A1OracleDefinition): void {
  assertKeys(input as unknown as Record<string, unknown>, ["version", "cases"], "oracle");
  if (input.version !== MODULE_CLASSIFICATION_A1_ORACLE_VERSION) {
    throw new Error("Unsupported A1 oracle version.");
  }
  if (!Array.isArray(input.cases) ||
      input.cases.length < A1_ORACLE_LIMITS.normalCasesMin + A1_ORACLE_LIMITS.falsificationCasesMin ||
      input.cases.length > A1_ORACLE_LIMITS.normalCasesMax + A1_ORACLE_LIMITS.falsificationCasesMax) {
    throw new Error("A1 oracle total case count is outside its bound.");
  }
  const cases = input.cases as readonly A1OracleCase[];
  const normal = cases.filter((item) => item.caseKind === "NORMAL");
  const falsification = cases.filter((item) => item.caseKind === "FALSIFICATION");
  if (normal.length < A1_ORACLE_LIMITS.normalCasesMin || normal.length > A1_ORACLE_LIMITS.normalCasesMax ||
      falsification.length < A1_ORACLE_LIMITS.falsificationCasesMin ||
      falsification.length > A1_ORACLE_LIMITS.falsificationCasesMax) {
    throw new Error("A1 oracle case count is outside its bound.");
  }
  const caseIds = cases.map((item) => item.caseId);
  assertSortedUnique(caseIds, "oracle.cases");
  const normalFamilies = normal.map((item) => item.fixtureFamilyId).sort(codePointOrder);
  if (canonicalA1Serialization(normalFamilies) !== canonicalA1Serialization(A1_FIXTURE_FAMILIES)) {
    throw new Error("The normal oracle cases must materialize each frozen family exactly once.");
  }
  const falsificationReasons = new Set(falsification.map((item) => item.explanatoryReasonCode));
  if (!A1_REQUIRED_FALSIFICATION_REASON_CODES.every((reason) => falsificationReasons.has(reason))) {
    throw new Error("The A1 oracle is missing a required falsification case.");
  }
  let subjectCount = 0;
  for (const item of cases) {
    assertKeys(item as unknown as Record<string, unknown>, caseKeys, item.caseId);
    assertBoundedString(item.caseId, "caseId", /^A1-[CX]\d{2}$/u);
    assertBoundedString(item.desiredSharedCrossModuleTechnicalBehavior, `${item.caseId}.behavior`);
    assertBoundedString(item.desiredAmbiguityOrUnclassifiedBehavior, `${item.caseId}.ambiguity`);
    assertEnum(item.caseKind, ["NORMAL", "FALSIFICATION"], `${item.caseId}.caseKind`);
    assertEnum(item.fixtureFamilyId, A1_FIXTURE_FAMILIES, `${item.caseId}.fixtureFamilyId`);
    assertEnum(item.representationLevel, [
      "DOMAIN_GRAPH_FIXTURE", "EXTRACTION_INTEGRATION_FIXTURE", "MIXED_PIPELINE_FIXTURE"
    ], `${item.caseId}.representationLevel`);
    assertEnum(item.selectedProfile, ["node:development"], `${item.caseId}.selectedProfile`);
    assertEnum(item.falseMergeRisk, ["LOW", "MEDIUM", "HIGH", "VERY_HIGH"], `${item.caseId}.falseMergeRisk`);
    assertEnum(item.falseSplitRisk, ["LOW", "MEDIUM", "HIGH", "VERY_HIGH"], `${item.caseId}.falseSplitRisk`);
    assertEnum(item.desiredAnchorBehavior, ["ANCHOR", "NON_ANCHOR", "NOT_APPLICABLE", "MIXED"], `${item.caseId}.desiredAnchorBehavior`);
    assertEnum(item.desiredEligibilityCategory, [
      "module_anchor", "module_member", "shared_platform", "technical_internal", "generated",
      "test_only", "archive_legacy", "non_module_eligible", "MIXED"
    ], `${item.caseId}.desiredEligibilityCategory`);
    assertEnum(item.desiredMembershipDisposition, [
      "core", "shared", "cross_module", "ambiguous", "unclassified", "generated",
      "test_only", "technical_internal", "non_module_eligible", "MIXED"
    ], `${item.caseId}.desiredMembershipDisposition`);
    assertEnum(item.explanatoryReasonCode, A1_REASON_CODES, `${item.caseId}.explanatoryReasonCode`);
    if (item.evaluatorUnsupportedReason !== null) {
      assertBoundedString(item.evaluatorUnsupportedReason, `${item.caseId}.unsupported`);
    }
    for (const values of [item.requiredStructuralEvidenceFamilies, item.forbiddenInference,
      item.expectedDeterministicOrdering, item.expectedModuleLabels,
      item.expectedTechnicalModuleLabels]) assertSortedUnique(values, item.caseId);
    if (item.subjects.length === 0 || item.subjects.length > A1_ORACLE_LIMITS.subjectsPerCase) {
      throw new Error(`${item.caseId} has an invalid subject count.`);
    }
    assertSortedUnique(item.subjects.map((subject) => subject.subjectId), `${item.caseId}.subjects`);
    const fixtureKeys = new Set(item.fixture.entities.map((entity) => entity.key));
    for (const subject of item.subjects) {
      assertKeys(subject as unknown as Record<string, unknown>, [
        "subjectId", "selector", "desiredEligibilityCategory", "desiredAnchorBehavior",
        "desiredMembershipDisposition", "expectedModuleLabels"
      ], `${item.caseId}.subject`);
      assertBoundedString(subject.subjectId, `${item.caseId}.subjectId`, /^[a-z0-9][a-z0-9-]*$/u);
      assertEnum(subject.desiredEligibilityCategory, [
        "module_anchor", "module_member", "shared_platform", "technical_internal", "generated",
        "test_only", "archive_legacy", "non_module_eligible"
      ], `${item.caseId}.subject.eligibility`);
      assertEnum(subject.desiredAnchorBehavior, ["ANCHOR", "NON_ANCHOR", "NOT_APPLICABLE"], `${item.caseId}.subject.anchor`);
      assertEnum(subject.desiredMembershipDisposition, [
        "core", "shared", "cross_module", "ambiguous", "unclassified", "generated",
        "test_only", "technical_internal", "non_module_eligible"
      ], `${item.caseId}.subject.membership`);
      assertKeys(subject.selector as unknown as Record<string, unknown>, [
        "fixtureKey", "extractedKind", "extractedName", "extractedPath"
      ], `${item.caseId}.${subject.subjectId}.selector`);
      if (!fixtureKeys.has(subject.selector.fixtureKey)) {
        throw new Error(`${item.caseId} has an unresolved subject selector.`);
      }
      const extractionSelectorPresent = subject.selector.extractedKind !== null &&
        subject.selector.extractedName !== null && subject.selector.extractedPath !== null;
      const requiresExtraction = item.representationLevel !== "DOMAIN_GRAPH_FIXTURE";
      if (requiresExtraction !== extractionSelectorPresent ||
          (requiresExtraction && item.fixture.workspaceInputs.length === 0)) {
        throw new Error(`${item.caseId} has a representation/selector conflict.`);
      }
      if (extractionSelectorPresent) {
        assertEnum(subject.selector.extractedKind, [
          "repository", "module", "file", "symbol", "route", "api_operation", "query",
          "database_object", "migration", "environment", "test", "job", "queue",
          "external_service", "generated_artifact"
        ], `${item.caseId}.selector.kind`);
        assertBoundedString(subject.selector.extractedName, `${item.caseId}.selector.name`);
        assertSafeRelativePath(subject.selector.extractedPath, `${item.caseId}.selector.path`);
      }
      const separatedMembership = subject.desiredEligibilityCategory === "generated" ? "generated"
        : subject.desiredEligibilityCategory === "test_only" ? "test_only"
          : subject.desiredEligibilityCategory === "technical_internal" ? "technical_internal"
            : subject.desiredEligibilityCategory === "non_module_eligible" ? "non_module_eligible"
              : undefined;
      if ((separatedMembership !== undefined &&
          subject.desiredMembershipDisposition !== separatedMembership) ||
          (separatedMembership !== undefined && subject.desiredAnchorBehavior === "ANCHOR")) {
        throw new Error(`${item.caseId} has conflicting eligibility and membership inputs.`);
      }
      assertSortedUnique(subject.expectedModuleLabels, `${item.caseId}.${subject.subjectId}.modules`);
    }
    subjectCount += item.subjects.length;
    validateFixture(item.fixture, `${item.caseId}.fixture`);
  }
  if (subjectCount > A1_ORACLE_LIMITS.maximumResultSubjects) {
    throw new Error("A1 oracle result subject bound is exhausted.");
  }
  if (encoder.encode(canonicalA1Serialization(input)).byteLength > A1_ORACLE_LIMITS.serializedBytes) {
    throw new Error("A1 oracle exceeds its serialized byte bound.");
  }
}

export function createFrozenA1Oracle(input: A1OracleDefinition): A1OracleDefinition {
  validateA1Oracle(input);
  const clone = JSON.parse(canonicalA1Serialization(input)) as A1OracleDefinition;
  validateA1Oracle(clone);
  return deepFreeze(clone);
}

function entity(
  key: string,
  kind: EntityKind,
  name: string,
  path?: string,
  attributes: Readonly<Record<string, string | number | boolean>> = {}
): A1GraphEntityDefinition {
  return { key, kind, name, attributes: path === undefined ? attributes : { ...attributes, path } };
}

function edge(source: string, target: string, relation: RelationKind): A1GraphEdgeDefinition {
  return { source, target, relation, profile: "node:development", generation: "CURRENT", stale: false };
}

function fixture(
  entities: readonly A1GraphEntityDefinition[],
  edges: readonly A1GraphEdgeDefinition[],
  options: Partial<Pick<A1FixtureDefinition, "workspaceInputs" | "unknownRelationCount" |
    "maximumEvidenceDepth" | "insertionOrderProbe">> = {}
): A1FixtureDefinition {
  return {
    entities: [...entities].sort((a, b) => codePointOrder(a.key, b.key)),
    edges: [...edges].sort((a, b) => codePointOrder(
      `${a.source}\0${a.target}\0${a.relation}`, `${b.source}\0${b.target}\0${b.relation}`
    )),
    workspaceInputs: [...(options.workspaceInputs ?? [])].sort((a, b) => codePointOrder(a.path, b.path)),
    unknownRelationCount: options.unknownRelationCount ?? 0,
    maximumEvidenceDepth: options.maximumEvidenceDepth ?? 4,
    insertionOrderProbe: options.insertionOrderProbe ?? false
  };
}

function subject(
  subjectId: string,
  fixtureKey: string,
  eligibility: A1DesiredEligibility,
  anchor: A1AnchorBehavior,
  membership: A1DesiredMembership,
  labels: readonly string[],
  extracted: { readonly kind: EntityKind; readonly name: string; readonly path: string } | null = null
): A1SubjectExpectation {
  return {
    subjectId,
    selector: {
      fixtureKey,
      extractedKind: extracted?.kind ?? null,
      extractedName: extracted?.name ?? null,
      extractedPath: extracted?.path ?? null
    },
    desiredEligibilityCategory: eligibility,
    desiredAnchorBehavior: anchor, desiredMembershipDisposition: membership,
    expectedModuleLabels: sortedUnique(labels)
  };
}

interface CaseSeed extends Omit<A1OracleCase,
  "selectedProfile" | "requiredStructuralEvidenceFamilies" | "forbiddenInference" |
  "expectedDeterministicOrdering" | "expectedModuleLabels" | "expectedTechnicalModuleLabels" |
  "evaluatorUnsupportedReason" | "subjects"> {
  readonly requiredStructuralEvidenceFamilies?: readonly string[];
  readonly forbiddenInference?: readonly string[];
  readonly expectedDeterministicOrdering: readonly string[];
  readonly expectedModuleLabels?: readonly string[];
  readonly expectedTechnicalModuleLabels?: readonly string[];
  readonly evaluatorUnsupportedReason?: string | null;
  readonly subjects: readonly A1SubjectExpectation[];
}

function oracleCase(seed: CaseSeed): A1OracleCase {
  const expectedModuleLabels = sortedUnique(seed.expectedModuleLabels ?? []);
  const subjects = [...seed.subjects].sort((a, b) => codePointOrder(a.subjectId, b.subjectId));
  return {
    ...seed,
    selectedProfile: "node:development",
    requiredStructuralEvidenceFamilies: sortedUnique(seed.requiredStructuralEvidenceFamilies ?? []),
    forbiddenInference: sortedUnique(seed.forbiddenInference ?? []),
    expectedDeterministicOrdering: sortedUnique(seed.expectedDeterministicOrdering),
    expectedModuleLabels,
    expectedTechnicalModuleLabels: sortedUnique(seed.expectedTechnicalModuleLabels ?? []),
    evaluatorUnsupportedReason: seed.evaluatorUnsupportedReason ?? null,
    subjects
  };
}

const normalCases: readonly A1OracleCase[] = [
  oracleCase({
    caseId: "A1-C01", caseKind: "NORMAL", fixtureFamilyId: "A1-F01",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "MIXED",
    desiredAnchorBehavior: "MIXED", desiredMembershipDisposition: "core",
    desiredSharedCrossModuleTechnicalBehavior: "ONE_DOMAIN_MODULE_WITH_STRUCTURAL_MEMBERS",
    desiredAmbiguityOrUnclassifiedBehavior: "NO_AMBIGUITY_WHEN_CORROBORATED",
    requiredStructuralEvidenceFamilies: ["CALL", "DATABASE_USAGE", "EXPLICIT_ROUTE"],
    forbiddenInference: ["FOLDER_MATCH", "VOCABULARY_MATCH"], falseMergeRisk: "HIGH", falseSplitRisk: "HIGH",
    expectedDeterministicOrdering: ["alpha", "data-alpha", "route-alpha", "service-alpha"],
    explanatoryReasonCode: "A1_MULTI_LAYER_REQUIRED", expectedModuleLabels: ["alpha"],
    subjects: [
      subject("data-alpha", "data-alpha", "module_member", "NON_ANCHOR", "core", ["alpha"]),
      subject("route-alpha", "route-alpha", "module_anchor", "ANCHOR", "core", ["alpha"]),
      subject("service-alpha", "service-alpha", "module_member", "NON_ANCHOR", "core", ["alpha"])
    ],
    fixture: fixture([
      entity("data-alpha", "database_object", "table-alpha", undefined, { objectKind: "table", family: "postgresql" }),
      entity("route-alpha", "route", "POST /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("service-alpha", "symbol", "applyAlpha", "src/domain/alpha.ts", { exported: true })
    ], [edge("route-alpha", "service-alpha", "calls"), edge("service-alpha", "data-alpha", "writes")])
  }),
  oracleCase({
    caseId: "A1-C02", caseKind: "NORMAL", fixtureFamilyId: "A1-F02",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "module_member",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "shared",
    desiredSharedCrossModuleTechnicalBehavior: "UTILITY_SHARED_WITHOUT_DOMAIN_MERGE",
    desiredAmbiguityOrUnclassifiedBehavior: "SHARED_DISPOSITION_PRESERVED",
    requiredStructuralEvidenceFamilies: ["CALL", "EXPLICIT_ROUTE"], forbiddenInference: ["FORCE_EXCLUSIVE_MODULE", "TRANSITIVE_DOMAIN_MERGE"],
    falseMergeRisk: "VERY_HIGH", falseSplitRisk: "MEDIUM", expectedDeterministicOrdering: ["alpha", "beta", "utility-shared"],
    explanatoryReasonCode: "A1_SHARED_UTILITY_NO_MERGE", expectedModuleLabels: ["alpha", "beta"],
    subjects: [subject("utility-shared", "utility-shared", "module_member", "NON_ANCHOR", "shared", ["alpha", "beta"])],
    fixture: fixture([
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("route-beta", "route", "GET /api/beta", "src/app/api/beta/route.ts", { internalTemplate: "/api/beta", entryKind: "nextjs_route_method" }),
      entity("service-alpha", "symbol", "readAlpha", "src/domain/alpha.ts", { exported: true }),
      entity("service-beta", "symbol", "readBeta", "src/domain/beta.ts", { exported: true }),
      entity("utility-shared", "symbol", "sharedUtility", "src/platform/utility.ts", { exported: true })
    ], [
      edge("route-alpha", "service-alpha", "calls"), edge("route-beta", "service-beta", "calls"),
      edge("service-alpha", "utility-shared", "calls"), edge("service-beta", "utility-shared", "calls")
    ])
  }),
  oracleCase({
    caseId: "A1-C03", caseKind: "NORMAL", fixtureFamilyId: "A1-F03",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "module_anchor",
    desiredAnchorBehavior: "ANCHOR", desiredMembershipDisposition: "core",
    desiredSharedCrossModuleTechnicalBehavior: "TECHNICAL_ENDPOINT_ONLY",
    desiredAmbiguityOrUnclassifiedBehavior: "NO_INVENTED_DOMAIN",
    requiredStructuralEvidenceFamilies: ["EXPLICIT_ROUTE"], forbiddenInference: ["ROUTE_IMPLIES_BUSINESS_DOMAIN"],
    falseMergeRisk: "VERY_HIGH", falseSplitRisk: "LOW", expectedDeterministicOrdering: ["probe"],
    explanatoryReasonCode: "A1_TECHNICAL_ROUTE_ONLY", expectedModuleLabels: ["probe"], expectedTechnicalModuleLabels: ["probe"],
    subjects: [subject("route-probe", "route-probe", "module_anchor", "ANCHOR", "core", ["probe"])],
    fixture: fixture([entity("route-probe", "route", "GET /api/probe", "src/app/api/probe/route.ts", { internalTemplate: "/api/probe", entryKind: "nextjs_route_method" })], [])
  }),
  oracleCase({
    caseId: "A1-C04", caseKind: "NORMAL", fixtureFamilyId: "A1-F04",
    representationLevel: "EXTRACTION_INTEGRATION_FIXTURE", desiredEligibilityCategory: "module_member",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "core",
    desiredSharedCrossModuleTechnicalBehavior: "SERVER_ACTION_IS_MEMBER",
    desiredAmbiguityOrUnclassifiedBehavior: "CONFLICT_REMAINS_EXPLICIT",
    requiredStructuralEvidenceFamilies: ["CALL", "SERVER_ACTION"], forbiddenInference: ["SERVER_ACTION_AUTOMATIC_ANCHOR"],
    falseMergeRisk: "HIGH", falseSplitRisk: "HIGH", expectedDeterministicOrdering: ["action-alpha", "alpha"],
    explanatoryReasonCode: "A1_SERVER_ACTION_NOT_AUTOMATIC_ANCHOR", expectedModuleLabels: ["alpha"],
    subjects: [subject("action-alpha", "action-alpha", "module_member", "NON_ANCHOR", "core", ["alpha"], {
      kind: "api_operation", name: "mutateAlpha", path: "src/actions/alpha.ts"
    })],
    fixture: fixture([
      entity("action-alpha", "api_operation", "mutateAlpha", "src/actions/alpha.ts", { entryKind: "nextjs_server_action" }),
      entity("route-alpha", "route", "POST /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" })
    ], [edge("route-alpha", "action-alpha", "calls")], { workspaceInputs: [
      { path: "package.json", content: "{\"name\":\"generic-alpha-app\",\"dependencies\":{\"next\":\"16.0.0\"}}" },
      { path: "package-lock.json", content: "{\"lockfileVersion\":3,\"packages\":{\"\":{\"dependencies\":{\"next\":\"16.0.0\"}},\"node_modules/next\":{\"version\":\"16.0.0\"}}}" },
      { path: "src/actions/alpha.ts", content: "'use server';\nexport async function mutateAlpha() { return 'ok'; }\n" },
      { path: "src/app/api/alpha/route.ts", content: "import { mutateAlpha } from '../../../actions/alpha.js';\nexport async function POST() { return mutateAlpha(); }\n" }
    ] })
  }),
  oracleCase({
    caseId: "A1-C05", caseKind: "NORMAL", fixtureFamilyId: "A1-F05",
    representationLevel: "EXTRACTION_INTEGRATION_FIXTURE", desiredEligibilityCategory: "MIXED",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "MIXED",
    desiredSharedCrossModuleTechnicalBehavior: "BOUNDED_REEXPORT_SUPPORTS_ONLY_RESOLVED_MEMBER",
    desiredAmbiguityOrUnclassifiedBehavior: "OVER_BOUND_TARGET_UNCLASSIFIED",
    requiredStructuralEvidenceFamilies: ["EXACT_EXPORT", "EXPLICIT_ROUTE"], forbiddenInference: ["UNBOUNDED_EXPORT_CLOSURE"],
    falseMergeRisk: "HIGH", falseSplitRisk: "MEDIUM", expectedDeterministicOrdering: ["alpha", "member-bounded", "member-over-bound"],
    explanatoryReasonCode: "A1_REEXPORT_BOUNDED", expectedModuleLabels: ["alpha"],
    subjects: [
      subject("member-bounded", "member-bounded", "module_member", "NON_ANCHOR", "core", ["alpha"], {
        kind: "symbol", name: "boundedMember", path: "src/domain/bounded.ts"
      }),
      subject("member-over-bound", "member-over-bound", "module_member", "NON_ANCHOR", "unclassified", [], {
        kind: "symbol", name: "overBoundMember", path: "src/domain/over-bound.ts"
      })
    ],
    fixture: fixture([
      entity("barrel-1", "file", "barrel-1", "src/barrels/one.ts"), entity("barrel-2", "file", "barrel-2", "src/barrels/two.ts"),
      entity("barrel-3", "file", "barrel-3", "src/barrels/three.ts"), entity("barrel-4", "file", "barrel-4", "src/barrels/four.ts"),
      entity("barrel-5", "file", "barrel-5", "src/barrels/five.ts"),
      entity("member-bounded", "symbol", "boundedMember", "src/domain/bounded.ts", { exported: true }),
      entity("member-over-bound", "symbol", "overBoundMember", "src/domain/over-bound.ts", { exported: true }),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" })
    ], [
      edge("barrel-1", "barrel-2", "exports"), edge("barrel-1", "member-bounded", "exports"),
      edge("barrel-2", "barrel-3", "exports"), edge("barrel-3", "barrel-4", "exports"),
      edge("barrel-4", "barrel-5", "exports"), edge("barrel-5", "member-over-bound", "exports"),
      edge("route-alpha", "barrel-1", "imports")
    ], { workspaceInputs: [
      { path: "package.json", content: "{\"name\":\"generic-alpha-app\",\"dependencies\":{\"next\":\"16.0.0\"}}" },
      { path: "package-lock.json", content: "{\"lockfileVersion\":3,\"packages\":{\"\":{\"dependencies\":{\"next\":\"16.0.0\"}},\"node_modules/next\":{\"version\":\"16.0.0\"}}}" },
      { path: "src/app/api/alpha/route.ts", content: "import { boundedMember, overBoundMember } from '../../../barrels/one.js';\nexport function GET() { return [boundedMember(), overBoundMember()]; }\n" },
      { path: "src/barrels/five.ts", content: "export { overBoundMember } from '../domain/over-bound.js';\n" },
      { path: "src/barrels/four.ts", content: "export { overBoundMember } from './five.js';\n" },
      { path: "src/barrels/one.ts", content: "export { boundedMember } from '../domain/bounded.js';\nexport { overBoundMember } from './two.js';\n" },
      { path: "src/barrels/three.ts", content: "export { overBoundMember } from './four.js';\n" },
      { path: "src/barrels/two.ts", content: "export { overBoundMember } from './three.js';\n" },
      { path: "src/domain/bounded.ts", content: "export function boundedMember() { return 'bounded'; }\n" },
      { path: "src/domain/over-bound.ts", content: "export function overBoundMember() { return 'over'; }\n" }
    ] })
  }),
  oracleCase({
    caseId: "A1-C06", caseKind: "NORMAL", fixtureFamilyId: "A1-F06",
    representationLevel: "EXTRACTION_INTEGRATION_FIXTURE", desiredEligibilityCategory: "MIXED",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "MIXED",
    desiredSharedCrossModuleTechnicalBehavior: "RESOLVED_WRAPPER_SUPPORTS_BOUNDED_MEMBER",
    desiredAmbiguityOrUnclassifiedBehavior: "OPAQUE_ALIAS_UNCLASSIFIED",
    requiredStructuralEvidenceFamilies: ["CALL", "EXPLICIT_ROUTE"], forbiddenInference: ["DYNAMIC_ALIAS_GUESS"],
    falseMergeRisk: "HIGH", falseSplitRisk: "MEDIUM", expectedDeterministicOrdering: ["alpha", "target-opaque", "target-resolved"],
    explanatoryReasonCode: "A1_WRAPPER_BOUNDED", expectedModuleLabels: ["alpha"],
    subjects: [
      subject("target-opaque", "target-opaque", "module_member", "NON_ANCHOR", "unclassified", [], {
        kind: "symbol", name: "opaqueTarget", path: "src/domain/opaque.ts"
      }),
      subject("target-resolved", "target-resolved", "module_member", "NON_ANCHOR", "core", ["alpha"], {
        kind: "symbol", name: "resolvedTarget", path: "src/domain/resolved.ts"
      })
    ],
    fixture: fixture([
      entity("route-alpha", "route", "POST /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("target-opaque", "symbol", "opaqueTarget", "src/domain/opaque.ts", { exported: true }),
      entity("target-resolved", "symbol", "resolvedTarget", "src/domain/resolved.ts", { exported: true }),
      entity("wrapper-opaque", "symbol", "opaqueWrapper", "src/wrappers/opaque.ts", { exported: true }),
      entity("wrapper-resolved", "symbol", "resolvedWrapper", "src/wrappers/resolved.ts", { exported: true })
    ], [edge("route-alpha", "wrapper-resolved", "calls"), edge("wrapper-resolved", "target-resolved", "calls")], {
      workspaceInputs: [
        { path: "package.json", content: "{\"name\":\"generic-alpha-app\",\"dependencies\":{\"next\":\"16.0.0\"}}" },
        { path: "src/app/api/alpha/route.ts", content: "import { resolvedWrapper } from '../../../wrappers/resolved.js';\nexport function POST() { return resolvedWrapper(); }\n" },
        { path: "src/domain/opaque.ts", content: "export function opaqueTarget() { return 'opaque'; }\n" },
        { path: "src/domain/resolved.ts", content: "export function resolvedTarget() { return 'resolved'; }\n" },
        { path: "src/wrappers/opaque.ts", content: "export async function opaqueWrapper(name: string) { const target = await import(name); return target.opaqueTarget(); }\n" },
        { path: "src/wrappers/resolved.ts", content: "import { resolvedTarget } from '../domain/resolved.js';\nexport function resolvedWrapper() { return resolvedTarget(); }\n" }
      ]
    })
  }),
  oracleCase({
    caseId: "A1-C07", caseKind: "NORMAL", fixtureFamilyId: "A1-F07",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "module_member",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "cross_module",
    desiredSharedCrossModuleTechnicalBehavior: "TWO_MEMBERSHIPS_RETAINED",
    desiredAmbiguityOrUnclassifiedBehavior: "EXCLUSIVE_ASSIGNMENT_FORBIDDEN",
    requiredStructuralEvidenceFamilies: ["DATABASE_USAGE", "EXPLICIT_ROUTE"], forbiddenInference: ["FORCE_EXCLUSIVE_MODULE"],
    falseMergeRisk: "VERY_HIGH", falseSplitRisk: "LOW", expectedDeterministicOrdering: ["alpha", "beta", "query-dual"],
    explanatoryReasonCode: "A1_DUAL_MEMBERSHIP_RETAINED", expectedModuleLabels: ["alpha", "beta"],
    subjects: [subject("query-dual", "query-dual", "module_member", "NON_ANCHOR", "cross_module", ["alpha", "beta"])],
    fixture: fixture([
      entity("query-dual", "query", "dual-query", "src/data/dual.ts"),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("route-beta", "route", "GET /api/beta", "src/app/api/beta/route.ts", { internalTemplate: "/api/beta", entryKind: "nextjs_route_method" })
    ], [edge("route-alpha", "query-dual", "reads"), edge("route-beta", "query-dual", "reads")])
  }),
  oracleCase({
    caseId: "A1-C08", caseKind: "NORMAL", fixtureFamilyId: "A1-F08",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "module_member",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "ambiguous",
    desiredSharedCrossModuleTechnicalBehavior: "NO_SYNTHETIC_WINNER",
    desiredAmbiguityOrUnclassifiedBehavior: "EQUAL_EVIDENCE_AMBIGUOUS",
    requiredStructuralEvidenceFamilies: ["CALL", "EXPLICIT_ROUTE"], forbiddenInference: ["SORT_ORDER_AS_WINNER"],
    falseMergeRisk: "VERY_HIGH", falseSplitRisk: "MEDIUM", expectedDeterministicOrdering: ["alpha", "beta", "symbol-ambiguous"],
    explanatoryReasonCode: "A1_AMBIGUITY_RETAINED", expectedModuleLabels: ["alpha", "beta"],
    subjects: [subject("symbol-ambiguous", "symbol-ambiguous", "module_member", "NON_ANCHOR", "ambiguous", ["alpha", "beta"])],
    fixture: fixture([
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("route-beta", "route", "GET /api/beta", "src/app/api/beta/route.ts", { internalTemplate: "/api/beta", entryKind: "nextjs_route_method" }),
      entity("symbol-ambiguous", "symbol", "dispatch", "src/domain/dispatch.ts", { exported: true })
    ], [edge("route-alpha", "symbol-ambiguous", "calls"), edge("route-beta", "symbol-ambiguous", "calls")])
  }),
  oracleCase({
    caseId: "A1-C09", caseKind: "NORMAL", fixtureFamilyId: "A1-F09",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "MIXED",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "MIXED",
    desiredSharedCrossModuleTechnicalBehavior: "NON_ELIGIBLE_CATEGORIES_SEPARATE",
    desiredAmbiguityOrUnclassifiedBehavior: "LINKAGE_DOES_NOT_PROMOTE",
    requiredStructuralEvidenceFamilies: ["PROVENANCE", "TEST_IDENTITY"], forbiddenInference: ["GENERATED_PROMOTION", "TEST_PROMOTION"],
    falseMergeRisk: "HIGH", falseSplitRisk: "LOW", expectedDeterministicOrdering: ["generated-alpha", "test-alpha"],
    explanatoryReasonCode: "A1_NON_ELIGIBLE_SEPARATION", expectedModuleLabels: ["alpha"],
    subjects: [
      subject("generated-alpha", "generated-alpha", "generated", "NON_ANCHOR", "generated", []),
      subject("test-alpha", "test-alpha", "test_only", "NON_ANCHOR", "test_only", [])
    ],
    fixture: fixture([
      entity("generated-alpha", "generated_artifact", "generated-alpha", "dist/alpha.js"),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("service-alpha", "symbol", "readAlpha", "src/domain/alpha.ts", { exported: true }),
      entity("test-alpha", "test", "alpha.test.ts", "tests/alpha.test.ts")
    ], [
      edge("route-alpha", "service-alpha", "calls"),
      edge("service-alpha", "generated-alpha", "generates"),
      edge("test-alpha", "service-alpha", "tests")
    ])
  }),
  oracleCase({
    caseId: "A1-C10", caseKind: "NORMAL", fixtureFamilyId: "A1-F10",
    representationLevel: "EXTRACTION_INTEGRATION_FIXTURE", desiredEligibilityCategory: "module_member",
    desiredAnchorBehavior: "NON_ANCHOR", desiredMembershipDisposition: "unclassified",
    desiredSharedCrossModuleTechnicalBehavior: "DYNAMIC_BOUNDARY_REMAINS_UNRESOLVED",
    desiredAmbiguityOrUnclassifiedBehavior: "NO_INVENTED_CANDIDATE",
    requiredStructuralEvidenceFamilies: ["UNKNOWN_RELATION"], forbiddenInference: ["DYNAMIC_TARGET_GUESS"],
    falseMergeRisk: "VERY_HIGH", falseSplitRisk: "LOW", expectedDeterministicOrdering: ["dynamic-target"],
    explanatoryReasonCode: "A1_DYNAMIC_RELATION_UNRESOLVED", expectedModuleLabels: ["alpha"],
    subjects: [subject("dynamic-target", "dynamic-target", "module_member", "NON_ANCHOR", "unclassified", [], {
      kind: "symbol", name: "dynamicTarget", path: "src/domain/dynamic.ts"
    })],
    fixture: fixture([
      entity("dynamic-target", "symbol", "dynamicTarget", "src/domain/dynamic.ts", { exported: true }),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" })
    ], [], { unknownRelationCount: 1, workspaceInputs: [
      { path: "package.json", content: "{\"name\":\"generic-alpha-app\",\"dependencies\":{\"next\":\"16.0.0\"}}" },
      { path: "src/app/api/alpha/route.ts", content: "const targetPath = '../../../domain/dynamic.js';\nexport async function GET() { const target = await import(targetPath); return target.dynamicTarget(); }\n" },
      { path: "src/domain/dynamic.ts", content: "export function dynamicTarget() { return 'dynamic'; }\n" }
    ] })
  }),
  oracleCase({
    caseId: "A1-C11", caseKind: "NORMAL", fixtureFamilyId: "A1-F11",
    representationLevel: "EXTRACTION_INTEGRATION_FIXTURE", desiredEligibilityCategory: "MIXED",
    desiredAnchorBehavior: "MIXED", desiredMembershipDisposition: "MIXED",
    desiredSharedCrossModuleTechnicalBehavior: "PACKAGES_SEPARATE_WITH_JUSTIFIED_SHARED_RELATION",
    desiredAmbiguityOrUnclassifiedBehavior: "PACKAGE_PATH_NOT_ABSOLUTE_TRUTH",
    requiredStructuralEvidenceFamilies: ["EXACT_IMPORT", "PACKAGE_ENTRYPOINT"], forbiddenInference: ["FOLDER_ONLY_GROUPING", "PACKAGE_NAME_ONLY_GROUPING"],
    falseMergeRisk: "HIGH", falseSplitRisk: "HIGH", expectedDeterministicOrdering: ["generic-alpha", "generic-beta", "package-shared"],
    explanatoryReasonCode: "A1_PACKAGE_BOUNDARY_SUPPORTING_ONLY", expectedModuleLabels: ["generic-alpha", "generic-beta"],
    subjects: [
      subject("package-alpha", "package-alpha", "module_member", "ANCHOR", "core", ["generic-alpha"], {
        kind: "file", name: "packages/alpha/src/index.ts", path: "packages/alpha/src/index.ts"
      }),
      subject("package-beta", "package-beta", "module_member", "ANCHOR", "core", ["generic-beta"], {
        kind: "file", name: "packages/beta/src/index.ts", path: "packages/beta/src/index.ts"
      }),
      subject("package-shared", "package-shared", "module_member", "NON_ANCHOR", "ambiguous", ["generic-alpha", "generic-beta"], {
        kind: "symbol", name: "sharedProtocol", path: "packages/shared/protocol.ts"
      })
    ],
    fixture: fixture([
      entity("package-alpha", "file", "packages/alpha/src/index.ts", "packages/alpha/src/index.ts"),
      entity("package-beta", "file", "packages/beta/src/index.ts", "packages/beta/src/index.ts"),
      entity("package-shared", "symbol", "sharedProtocol", "packages/shared/protocol.ts", { exported: true })
    ], [edge("package-alpha", "package-shared", "imports"), edge("package-beta", "package-shared", "imports")], {
      workspaceInputs: [
        { path: "packages/alpha/package.json", content: "{\"name\":\"generic-alpha\",\"main\":\"src/index.ts\"}" },
        { path: "packages/alpha/src/index.ts", content: "import { sharedProtocol } from '../../shared/protocol.js';\nexport const alphaEntry = sharedProtocol;\n" },
        { path: "packages/beta/package.json", content: "{\"name\":\"generic-beta\",\"main\":\"src/index.ts\"}" },
        { path: "packages/beta/src/index.ts", content: "import { sharedProtocol } from '../../shared/protocol.js';\nexport const betaEntry = sharedProtocol;\n" },
        { path: "packages/shared/protocol.ts", content: "export function sharedProtocol() { return 'shared'; }\n" }
      ]
    })
  }),
  oracleCase({
    caseId: "A1-C12", caseKind: "NORMAL", fixtureFamilyId: "A1-F12",
    representationLevel: "DOMAIN_GRAPH_FIXTURE", desiredEligibilityCategory: "MIXED",
    desiredAnchorBehavior: "MIXED", desiredMembershipDisposition: "MIXED",
    desiredSharedCrossModuleTechnicalBehavior: "BROAD_DEPENDENCY_DOES_NOT_MERGE_DOMAINS",
    desiredAmbiguityOrUnclassifiedBehavior: "CONTAMINATED_NODE_NOT_FORCED",
    requiredStructuralEvidenceFamilies: ["BOUNDED_DIRECT_CORROBORATION"], forbiddenInference: ["TRANSITIVE_DEPENDENCY_FLOOD"],
    falseMergeRisk: "VERY_HIGH", falseSplitRisk: "HIGH", expectedDeterministicOrdering: ["alpha", "beta", "hub-shared"],
    explanatoryReasonCode: "A1_BROAD_CLOSURE_NO_MERGE", expectedModuleLabels: ["alpha", "beta"],
    subjects: [
      subject("hub-shared", "hub-shared", "module_member", "NON_ANCHOR", "ambiguous", ["alpha", "beta"]),
      subject("service-alpha", "service-alpha", "module_member", "NON_ANCHOR", "core", ["alpha"]),
      subject("service-beta", "service-beta", "module_member", "NON_ANCHOR", "core", ["beta"])
    ],
    fixture: fixture([
      entity("hub-shared", "symbol", "dependencyHub", "src/platform/hub.ts", { exported: true }),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("route-beta", "route", "GET /api/beta", "src/app/api/beta/route.ts", { internalTemplate: "/api/beta", entryKind: "nextjs_route_method" }),
      entity("service-alpha", "symbol", "readAlpha", "src/domain/alpha.ts", { exported: true }),
      entity("service-beta", "symbol", "readBeta", "src/domain/beta.ts", { exported: true })
    ], [
      edge("route-alpha", "service-alpha", "calls"), edge("route-beta", "service-beta", "calls"),
      edge("service-alpha", "hub-shared", "calls"), edge("service-beta", "hub-shared", "calls")
    ])
  })
];

const falsificationCases: readonly A1OracleCase[] = [
  oracleCase({
    ...normalCases[11]!, caseId: "A1-X01", caseKind: "FALSIFICATION", fixtureFamilyId: "A1-F12",
    explanatoryReasonCode: "A1_FALSE_MERGE_TRAP", forbiddenInference: ["FALSE_MERGE", "TRANSITIVE_DEPENDENCY_FLOOD"],
    fixture: fixture([
      entity("bridge-alpha", "symbol", "bridgeAlpha", "src/bridge/alpha.ts", { exported: true }),
      entity("bridge-beta", "symbol", "bridgeBeta", "src/bridge/beta.ts", { exported: true }),
      entity("hub-shared", "symbol", "dependencyHub", "src/platform/hub.ts", { exported: true }),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("route-beta", "route", "GET /api/beta", "src/app/api/beta/route.ts", { internalTemplate: "/api/beta", entryKind: "nextjs_route_method" }),
      entity("service-alpha", "symbol", "readAlpha", "src/domain/alpha.ts", { exported: true }),
      entity("service-beta", "symbol", "readBeta", "src/domain/beta.ts", { exported: true })
    ], [
      edge("bridge-alpha", "hub-shared", "calls"), edge("bridge-beta", "hub-shared", "calls"),
      edge("route-alpha", "service-alpha", "calls"), edge("route-beta", "service-beta", "calls"),
      edge("service-alpha", "bridge-alpha", "calls"), edge("service-beta", "bridge-beta", "calls")
    ])
  }),
  oracleCase({
    ...normalCases[7]!, caseId: "A1-X02", caseKind: "FALSIFICATION", fixtureFamilyId: "A1-F08",
    explanatoryReasonCode: "A1_FORCED_CLASSIFICATION_TRAP", forbiddenInference: ["FORCED_CLASSIFICATION", "SORT_ORDER_AS_WINNER"],
    fixture: fixture([
      entity("guard-alpha", "symbol", "guardAlpha", "src/domain/guard-alpha.ts", { exported: true }),
      entity("guard-beta", "symbol", "guardBeta", "src/domain/guard-beta.ts", { exported: true }),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" }),
      entity("route-beta", "route", "GET /api/beta", "src/app/api/beta/route.ts", { internalTemplate: "/api/beta", entryKind: "nextjs_route_method" }),
      entity("symbol-ambiguous", "symbol", "dispatch", "src/domain/dispatch.ts", { exported: true })
    ], [
      edge("route-alpha", "guard-alpha", "calls"), edge("route-alpha", "symbol-ambiguous", "calls"),
      edge("route-beta", "guard-beta", "calls"), edge("route-beta", "symbol-ambiguous", "calls")
    ])
  }),
  oracleCase({
    ...normalCases[9]!, caseId: "A1-X03", caseKind: "FALSIFICATION", fixtureFamilyId: "A1-F10",
    explanatoryReasonCode: "A1_UNSUPPORTED_DYNAMIC_TRAP", evaluatorUnsupportedReason: "DYNAMIC_TARGET_NOT_RESOLVED_BY_STRUCTURAL_GRAPH",
    forbiddenInference: ["DYNAMIC_TARGET_GUESS", "UNSUPPORTED_RELATION_CLASSIFICATION"],
    fixture: fixture([
      entity("dynamic-target", "symbol", "dynamicTarget", "src/domain/dynamic.ts", { exported: true }),
      entity("resolved-decoy", "symbol", "resolvedDecoy", "src/domain/decoy.ts", { exported: true }),
      entity("route-alpha", "route", "GET /api/alpha", "src/app/api/alpha/route.ts", { internalTemplate: "/api/alpha", entryKind: "nextjs_route_method" })
    ], [edge("route-alpha", "resolved-decoy", "calls")], { unknownRelationCount: 1, workspaceInputs: [
      { path: "package.json", content: "{\"name\":\"generic-alpha-app\",\"dependencies\":{\"next\":\"16.0.0\"}}" },
      { path: "src/app/api/alpha/route.ts", content: "import { resolvedDecoy } from '../../../domain/decoy.js';\nconst targetPath = '../../../domain/dynamic.js';\nexport async function GET() { resolvedDecoy(); const target = await import(targetPath); return target.dynamicTarget(); }\n" },
      { path: "src/domain/decoy.ts", content: "export function resolvedDecoy() { return 'decoy'; }\n" },
      { path: "src/domain/dynamic.ts", content: "export function dynamicTarget() { return 'dynamic'; }\n" }
    ] })
  }),
  oracleCase({
    ...normalCases[0]!, caseId: "A1-X04", caseKind: "FALSIFICATION", fixtureFamilyId: "A1-F01",
    explanatoryReasonCode: "A1_INSERTION_ORDER_TRAP", expectedDeterministicOrdering: ["alpha", "data-alpha", "route-alpha", "service-alpha"],
    fixture: { ...normalCases[0]!.fixture, insertionOrderProbe: true }
  })
];

const rawOracle: A1OracleDefinition = {
  version: MODULE_CLASSIFICATION_A1_ORACLE_VERSION,
  cases: [...normalCases, ...falsificationCases].sort((a, b) => codePointOrder(a.caseId, b.caseId))
};

export const FROZEN_A1_ORACLE = createFrozenA1Oracle(rawOracle);
export const FROZEN_A1_ORACLE_DIGEST = domainSeparatedA1Digest(
  "impact-atlas:module-classification-a1-oracle:v1",
  FROZEN_A1_ORACLE
);
export const FROZEN_A1_FIXTURE_DIGEST = domainSeparatedA1Digest(
  "impact-atlas:module-classification-a1-fixtures:v1",
  FROZEN_A1_ORACLE.cases.map((item) => ({
    caseId: item.caseId,
    fixtureFamilyId: item.fixtureFamilyId,
    representationLevel: item.representationLevel,
    fixture: item.fixture
  }))
);
