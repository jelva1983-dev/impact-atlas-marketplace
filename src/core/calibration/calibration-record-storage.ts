import { deflateRawSync, inflateRawSync } from "node:zlib";

import { sha256 } from "../infrastructure/hash.js";
import {
  CALIBRATION_LIMITS,
  CALIBRATION_SCHEMA_VERSION,
  LEGACY_CALIBRATION_SCHEMA_VERSION,
  type CalibrationLogicalEquivalence,
  type WorkspaceCalibration
} from "./calibration-domain.js";

export const CALIBRATION_STORAGE_FORMAT =
  "impact-atlas.calibration-storage.v2" as const;
export const CALIBRATION_LOGICAL_EQUIVALENCE_FORMAT =
  "impact-atlas.calibration-logical-equivalence.v1" as const;
export const CALIBRATION_INTERNAL_REPRESENTATION_VERSION = "3" as const;

interface CalibrationStorageEnvelope {
  readonly format: typeof CALIBRATION_STORAGE_FORMAT;
  readonly decodedBytes: number;
  readonly payload: string;
}

interface CalibrationSemanticContext {
  readonly generation: string;
}

const FULL_KEYS = Object.freeze({
  capability: ["capabilityId", "status", "reason", "evidence", "componentId", "componentVersion", "profileId", "intersectsRequestedScope"],
  module: ["moduleId", "key", "label", "anchorEntityIds", "evidenceCategories", "entityCount", "seedCount", "profileId", "generation", "candidateClass", "confidence", "evidenceLayerCount", "routeOnly"],
  membershipEvidence: ["evidenceId", "sourceEntityId", "moduleId", "category", "weight", "confidence", "profileId", "generation", "explanation"],
  membership: ["entityId", "moduleIds", "classification", "evidenceIds"],
  eligibility: ["entityId", "eligibilityClass", "moduleEligible", "reason", "evidence", "profileId", "generation"],
  seed: ["seedId", "locator", "stableEntityId", "entityType", "moduleId", "relation", "reason", "evidenceIds", "validationStatus", "profileId", "generation", "lastValidatedRevision", "driftStatus"],
  completeness: ["scopeId", "scopeKind", "profileId", "entityIds", "state", "boundaries", "irrelevantGlobalBoundaryCount", "conclusion", "coverage"],
  goldenPath: ["pathId", "workspaceIdentity", "moduleIds", "sourceEntityId", "expectedIntermediateEntityClasses", "expectedTerminalEntityId", "expectedInvariant", "direction", "profileId", "requiredEdges", "optionalEdges", "uncertaintyBoundaries", "linkedTestEntityIds", "validationState", "driftState", "entityIds", "edgeIds", "validationEvidenceIds", "lastSuccessfulGeneration", "completeness", "failureReason"],
  testMapping: ["mappingId", "testEntityId", "targetEntityIds", "moduleIds", "profileId", "generation", "driftStatus"]
} as const);

const NORMALIZED_KEYS = Object.freeze({
  capability: FULL_KEYS.capability.filter((key) => key !== "profileId"),
  module: FULL_KEYS.module.filter((key) => key !== "profileId" && key !== "generation"),
  membershipEvidence: FULL_KEYS.membershipEvidence.filter((key) => key !== "profileId" && key !== "generation"),
  membership: FULL_KEYS.membership,
  eligibility: FULL_KEYS.eligibility.filter((key) => key !== "profileId" && key !== "generation"),
  seed: FULL_KEYS.seed.filter((key) => key !== "profileId" && key !== "generation"),
  completeness: FULL_KEYS.completeness.filter((key) => key !== "profileId"),
  goldenPath: FULL_KEYS.goldenPath.filter((key) => key !== "workspaceIdentity" && key !== "profileId"),
  testMapping: FULL_KEYS.testMapping.filter((key) => key !== "profileId" && key !== "generation")
} as const);

const MEMBERSHIP_EVIDENCE_REFERENCE_KEYS = Object.freeze([
  "evidenceId",
  "sourceEntityId",
  "moduleId",
  "category",
  "confidence",
  "explanation"
] as const);
const MEMBERSHIP_REFERENCE_KEYS = Object.freeze([
  "entityId",
  "classification"
] as const);
const MEMBERSHIP_REFERENCE_ARRAY_KEYS = Object.freeze([
  "moduleIds",
  "evidenceIds"
] as const);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} is invalid.`);
  return value;
}

function records(value: unknown, label: string): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new TypeError(`${label} is invalid.`);
  return value.map((item) => record(item, label));
}

function own(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function project(
  value: Record<string, unknown>,
  keys: readonly string[],
  replacements: Readonly<Record<string, unknown>> = {}
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (own(replacements as Record<string, unknown>, key)) {
      result[key] = replacements[key];
    } else if (own(value, key)) {
      result[key] = value[key];
    }
  }
  return result;
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new TypeError(`${label} does not match calibration context.`);
}

function assertAbsent(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  if (keys.some((key) => own(value, key))) {
    throw new TypeError(`${label} repeats non-canonical calibration context.`);
  }
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} is invalid.`);
  return value;
}

function stringValues(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value as readonly string[];
}

function membershipReferenceCounts(
  membershipEvidence: readonly Record<string, unknown>[],
  memberships: readonly Record<string, unknown>[]
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const add = (value: string): void => {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  };
  for (const item of membershipEvidence) {
    for (const key of MEMBERSHIP_EVIDENCE_REFERENCE_KEYS) {
      add(stringValue(item[key], `Membership evidence ${key}`));
    }
  }
  for (const item of memberships) {
    for (const key of MEMBERSHIP_REFERENCE_KEYS) {
      add(stringValue(item[key], `Membership ${key}`));
    }
    for (const key of MEMBERSHIP_REFERENCE_ARRAY_KEYS) {
      for (const value of stringValues(item[key], `Membership ${key}`)) add(value);
    }
  }
  return counts;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function membershipReferenceTable(
  membershipEvidence: readonly Record<string, unknown>[],
  memberships: readonly Record<string, unknown>[]
): readonly string[] {
  const counts = membershipReferenceCounts(membershipEvidence, memberships);
  let values = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([value]) => value)
    .sort();
  for (;;) {
    const selected = values.filter((value, index) => {
      const occurrences = counts.get(value) ?? 0;
      const inlineBytes = occurrences * utf8Bytes(JSON.stringify(value));
      const tableBytes = utf8Bytes(JSON.stringify(value)) + 1;
      const referenceBytes = occurrences * String(-(index + 1)).length;
      return tableBytes + referenceBytes < inlineBytes;
    });
    if (sameStrings(values, selected)) return Object.freeze(selected);
    values = selected;
  }
}

export function calibrationMembershipReferenceTable(
  membershipEvidence: readonly Record<string, unknown>[],
  memberships: readonly Record<string, unknown>[]
): readonly string[] {
  return membershipReferenceTable(membershipEvidence, memberships);
}

function referenceIndexes(table: readonly string[]): ReadonlyMap<string, number> {
  return new Map(table.map((value, index) => [value, -(index + 1)]));
}

function encodeReference(value: unknown, indexes: ReadonlyMap<string, number>, label: string): string | number {
  const text = stringValue(value, label);
  return indexes.get(text) ?? text;
}

function encodeReferenceArray(value: unknown, indexes: ReadonlyMap<string, number>, label: string): readonly (string | number)[] {
  return stringValues(value, label).map((item) => indexes.get(item) ?? item);
}

function encodeMembershipReferenceSections(
  membershipEvidence: readonly Record<string, unknown>[],
  memberships: readonly Record<string, unknown>[]
): {
  readonly table: readonly string[];
  readonly membershipEvidence: readonly Record<string, unknown>[];
  readonly memberships: readonly Record<string, unknown>[];
} {
  const table = membershipReferenceTable(membershipEvidence, memberships);
  const indexes = referenceIndexes(table);
  return {
    table,
    membershipEvidence: membershipEvidence.map((item) => project(
      item,
      NORMALIZED_KEYS.membershipEvidence,
      Object.fromEntries(MEMBERSHIP_EVIDENCE_REFERENCE_KEYS.map((key) => [
        key,
        encodeReference(item[key], indexes, `Membership evidence ${key}`)
      ]))
    )),
    memberships: memberships.map((item) => project(
      item,
      NORMALIZED_KEYS.membership,
      {
        ...Object.fromEntries(MEMBERSHIP_REFERENCE_KEYS.map((key) => [
          key,
          encodeReference(item[key], indexes, `Membership ${key}`)
        ])),
        ...Object.fromEntries(MEMBERSHIP_REFERENCE_ARRAY_KEYS.map((key) => [
          key,
          encodeReferenceArray(item[key], indexes, `Membership ${key}`)
        ]))
      }
    ))
  };
}

function parseMembershipReferenceTable(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > CALIBRATION_LIMITS.recordBytes) {
    throw new TypeError("Calibration membership reference table is invalid.");
  }
  const table = value.map((item) => stringValue(item, "Calibration membership reference"));
  for (let index = 0; index < table.length; index += 1) {
    const current = table[index]!;
    if (utf8Bytes(current) > CALIBRATION_LIMITS.recordBytes) {
      throw new TypeError("Calibration membership reference is oversized.");
    }
    if (index > 0 && table[index - 1]! >= current) {
      throw new TypeError("Calibration membership reference table is not canonical.");
    }
  }
  return table;
}

function decodeReference(value: unknown, table: readonly string[], label: string): string {
  if (typeof value === "string") return value;
  if (!Number.isSafeInteger(value) || typeof value !== "number" || value >= 0) {
    throw new TypeError(`${label} reference is invalid.`);
  }
  const index = -value - 1;
  const resolved = table[index];
  if (resolved === undefined) throw new TypeError(`${label} reference is missing.`);
  return resolved;
}

function decodeReferenceArray(value: unknown, table: readonly string[], label: string): readonly string[] {
  if (!Array.isArray(value) || value.length > CALIBRATION_LIMITS.recordBytes) {
    throw new TypeError(`${label} references are invalid.`);
  }
  return value.map((item) => decodeReference(item, table, label));
}

function decodeMembershipReferenceSections(value: Record<string, unknown>): {
  readonly membershipEvidence: readonly Record<string, unknown>[];
  readonly memberships: readonly Record<string, unknown>[];
} {
  const table = parseMembershipReferenceTable(value.membershipReferenceTable);
  const membershipEvidence = records(value.membershipEvidence, "Membership evidence").map((item) => project(
    item,
    NORMALIZED_KEYS.membershipEvidence,
    Object.fromEntries(MEMBERSHIP_EVIDENCE_REFERENCE_KEYS.map((key) => [
      key,
      decodeReference(item[key], table, `Membership evidence ${key}`)
    ]))
  ));
  const memberships = records(value.memberships, "Memberships").map((item) => project(
    item,
    NORMALIZED_KEYS.membership,
    {
      ...Object.fromEntries(MEMBERSHIP_REFERENCE_KEYS.map((key) => [
        key,
        decodeReference(item[key], table, `Membership ${key}`)
      ])),
      ...Object.fromEntries(MEMBERSHIP_REFERENCE_ARRAY_KEYS.map((key) => [
        key,
        decodeReferenceArray(item[key], table, `Membership ${key}`)
      ]))
    }
  ));
  return { membershipEvidence, memberships };
}

function identityForSchema(
  identity: WorkspaceCalibration["identity"],
  schemaVersion?: "1"
): Record<string, unknown> {
  return {
    projectId: identity.projectId,
    worktreeId: identity.worktreeId,
    profileId: identity.profileId,
    ...(schemaVersion === undefined ? {} : { schemaVersion })
  };
}

function schemaIdentity(
  identity: WorkspaceCalibration["identity"],
  schemaVersion: "1" | "2"
): Record<string, unknown> {
  return {
    projectId: identity.projectId,
    worktreeId: identity.worktreeId,
    profileId: identity.profileId,
    schemaVersion
  };
}

function semanticContext(calibration: WorkspaceCalibration): CalibrationSemanticContext {
  const receipt = calibration.validationReceipt;
  assertEqual(receipt.calibrationIdentity.projectId, calibration.identity.projectId, "Calibration receipt project");
  assertEqual(receipt.calibrationIdentity.worktreeId, calibration.identity.worktreeId, "Calibration receipt worktree");
  assertEqual(receipt.calibrationIdentity.profileId, calibration.identity.profileId, "Calibration receipt profile");
  assertEqual(receipt.calibrationIdentity.schemaVersion, calibration.identity.schemaVersion, "Calibration receipt schema");
  return { generation: receipt.generation };
}

function assertExpandedContext(calibration: WorkspaceCalibration): CalibrationSemanticContext {
  const context = semanticContext(calibration);
  const profileId = calibration.identity.profileId;
  const generation = context.generation;
  for (const item of calibration.capabilities) assertEqual(item.profileId, profileId, "Capability profile");
  for (const item of calibration.modules) {
    assertEqual(item.profileId, profileId, "Module profile");
    assertEqual(item.generation, generation, "Module generation");
  }
  for (const item of calibration.membershipEvidence) {
    assertEqual(item.profileId, profileId, "Membership evidence profile");
    assertEqual(item.generation, generation, "Membership evidence generation");
  }
  for (const item of calibration.eligibility) {
    assertEqual(item.profileId, profileId, "Eligibility profile");
    assertEqual(item.generation, generation, "Eligibility generation");
  }
  for (const item of calibration.seeds) {
    assertEqual(item.profileId, profileId, "Seed profile");
    assertEqual(item.generation, generation, "Seed generation");
  }
  for (const item of calibration.scopedCompleteness) assertEqual(item.profileId, profileId, "Completeness profile");
  for (const item of calibration.testMappings) {
    assertEqual(item.profileId, profileId, "Test mapping profile");
    assertEqual(item.generation, generation, "Test mapping generation");
  }
  for (const item of calibration.goldenPaths) {
    assertEqual(item.workspaceIdentity.projectId, calibration.identity.projectId, "Golden path project");
    assertEqual(item.workspaceIdentity.worktreeId, calibration.identity.worktreeId, "Golden path worktree");
    assertEqual(item.workspaceIdentity.profileId, profileId, "Golden path workspace profile");
    assertEqual(item.workspaceIdentity.schemaVersion, calibration.identity.schemaVersion, "Golden path schema");
    assertEqual(item.profileId, profileId, "Golden path profile");
    if (item.validationState === "validated") {
      assertEqual(item.lastSuccessfulGeneration, generation, "Validated golden path generation");
    }
    if (item.completeness !== undefined) assertEqual(item.completeness.profileId, profileId, "Golden path completeness profile");
  }
  return context;
}

function normalizeCompleteness(value: Record<string, unknown>): Record<string, unknown> {
  return project(value, NORMALIZED_KEYS.completeness);
}

function normalizeGoldenPath(value: Record<string, unknown>): Record<string, unknown> {
  const replacements = own(value, "completeness")
    ? { completeness: normalizeCompleteness(record(value.completeness, "Golden path completeness")) }
    : {};
  const keys = value.validationState === "validated"
    ? NORMALIZED_KEYS.goldenPath.filter((key) => key !== "lastSuccessfulGeneration")
    : NORMALIZED_KEYS.goldenPath;
  return project(value, keys, replacements);
}

function normalizedSections(calibration: WorkspaceCalibration): Record<string, unknown> {
  return {
    technologies: calibration.technologies,
    capabilities: calibration.capabilities.map((item) => project(item as unknown as Record<string, unknown>, NORMALIZED_KEYS.capability)),
    modules: calibration.modules.map((item) => project(item as unknown as Record<string, unknown>, NORMALIZED_KEYS.module)),
    membershipEvidence: calibration.membershipEvidence.map((item) => project(item as unknown as Record<string, unknown>, NORMALIZED_KEYS.membershipEvidence)),
    memberships: calibration.memberships,
    eligibility: calibration.eligibility.map((item) => project(item as unknown as Record<string, unknown>, NORMALIZED_KEYS.eligibility)),
    eligibilityCounts: calibration.eligibilityCounts,
    moduleQuality: calibration.moduleQuality,
    membershipCounts: calibration.membershipCounts,
    seeds: calibration.seeds.map((item) => project(item as unknown as Record<string, unknown>, NORMALIZED_KEYS.seed)),
    profileRecommendations: calibration.profileRecommendations,
    scopedCompleteness: calibration.scopedCompleteness.map((item) => normalizeCompleteness(item as unknown as Record<string, unknown>)),
    goldenPaths: calibration.goldenPaths.map((item) => normalizeGoldenPath(item as unknown as Record<string, unknown>)),
    testMappings: calibration.testMappings.map((item) => project(item as unknown as Record<string, unknown>, NORMALIZED_KEYS.testMapping)),
    drift: calibration.drift
  };
}

function logicalSections(calibration: WorkspaceCalibration, legacy: boolean): Record<string, unknown> {
  const goldenPaths = calibration.goldenPaths.map((item) => {
    const workspaceIdentity = legacy
      ? schemaIdentity(item.workspaceIdentity, LEGACY_CALIBRATION_SCHEMA_VERSION)
      : identityForSchema(item.workspaceIdentity);
    return { ...item, workspaceIdentity };
  });
  return {
    technologies: calibration.technologies,
    capabilities: calibration.capabilities,
    modules: calibration.modules,
    membershipEvidence: calibration.membershipEvidence,
    memberships: calibration.memberships,
    eligibility: calibration.eligibility,
    eligibilityCounts: calibration.eligibilityCounts,
    moduleQuality: calibration.moduleQuality,
    membershipCounts: calibration.membershipCounts,
    seeds: calibration.seeds,
    profileRecommendations: calibration.profileRecommendations,
    scopedCompleteness: calibration.scopedCompleteness,
    goldenPaths,
    testMappings: calibration.testMappings,
    drift: calibration.drift
  };
}

function logicalProjection(calibration: WorkspaceCalibration): Record<string, unknown> {
  return {
    identity: identityForSchema(calibration.identity),
    lifecycleState: calibration.lifecycleState,
    policyVersions: calibration.policyVersions,
    ...logicalSections(calibration, false),
    evidenceDigest: calibration.evidenceDigest,
    truncated: calibration.truncated
  };
}

function schema1Projection(calibration: WorkspaceCalibration): Record<string, unknown> {
  return {
    identity: schemaIdentity(calibration.identity, LEGACY_CALIBRATION_SCHEMA_VERSION),
    lifecycleState: calibration.lifecycleState,
    policyVersions: calibration.policyVersions,
    ...logicalSections(calibration, true),
    evidenceDigest: calibration.evidenceDigest,
    truncated: calibration.truncated
  };
}

export function createCalibrationSemanticDigests(
  calibration: WorkspaceCalibration
): { readonly logicalEquivalence: CalibrationLogicalEquivalence; readonly semanticDigest: string } {
  const context = assertExpandedContext(calibration);
  const logicalEquivalence: CalibrationLogicalEquivalence = Object.freeze({
    format: CALIBRATION_LOGICAL_EQUIVALENCE_FORMAT,
    logicalDigest: sha256(JSON.stringify(logicalProjection(calibration))),
    schema1Digest: sha256(JSON.stringify(schema1Projection(calibration)))
  });
  const representation = {
    identity: schemaIdentity(calibration.identity, CALIBRATION_SCHEMA_VERSION),
    lifecycleState: calibration.lifecycleState,
    policyVersions: calibration.policyVersions,
    semanticContext: context,
    ...normalizedSections(calibration),
    evidenceDigest: calibration.evidenceDigest,
    truncated: calibration.truncated,
    logicalEquivalence
  };
  return Object.freeze({
    logicalEquivalence,
    semanticDigest: sha256(JSON.stringify(representation))
  });
}

export function projectLegacyCalibrationRecord(
  calibration: WorkspaceCalibration
): WorkspaceCalibration {
  const schema1 = schema1Projection(calibration);
  const calibrationIdentity = schemaIdentity(
    calibration.validationReceipt.calibrationIdentity,
    LEGACY_CALIBRATION_SCHEMA_VERSION
  );
  const validationReceipt = {
    ...calibration.validationReceipt,
    calibrationIdentity
  };
  return {
    ...schema1,
    validationReceipt,
    semanticDigest: sha256(JSON.stringify(schema1))
  } as unknown as WorkspaceCalibration;
}

function historicalSchema2SemanticRecord(calibration: WorkspaceCalibration): Record<string, unknown> {
  if (calibration.identity.schemaVersion === LEGACY_CALIBRATION_SCHEMA_VERSION) {
    return calibration as unknown as Record<string, unknown>;
  }
  if (calibration.identity.schemaVersion !== CALIBRATION_SCHEMA_VERSION) {
    throw new TypeError("Calibration semantic schema is unsupported.");
  }
  const context = assertExpandedContext(calibration);
  const expected = createCalibrationSemanticDigests(calibration);
  if (
    calibration.logicalEquivalence?.format !== expected.logicalEquivalence.format ||
    calibration.logicalEquivalence.logicalDigest !== expected.logicalEquivalence.logicalDigest ||
    calibration.logicalEquivalence.schema1Digest !== expected.logicalEquivalence.schema1Digest ||
    calibration.semanticDigest !== expected.semanticDigest
  ) {
    throw new TypeError("Calibration semantic digest contract is invalid.");
  }
  return {
    identity: schemaIdentity(calibration.identity, CALIBRATION_SCHEMA_VERSION),
    lifecycleState: calibration.lifecycleState,
    policyVersions: calibration.policyVersions,
    semanticContext: context,
    ...normalizedSections(calibration),
    evidenceDigest: calibration.evidenceDigest,
    truncated: calibration.truncated,
    validationReceipt: calibration.validationReceipt,
    logicalEquivalence: calibration.logicalEquivalence,
    semanticDigest: calibration.semanticDigest
  };
}

function normalizedSemanticRecord(calibration: WorkspaceCalibration): Record<string, unknown> {
  if (calibration.identity.schemaVersion === LEGACY_CALIBRATION_SCHEMA_VERSION) {
    return calibration as unknown as Record<string, unknown>;
  }
  if (calibration.identity.schemaVersion !== CALIBRATION_SCHEMA_VERSION) {
    throw new TypeError("Calibration semantic schema is unsupported.");
  }
  const context = assertExpandedContext(calibration);
  const expected = createCalibrationSemanticDigests(calibration);
  if (
    calibration.logicalEquivalence?.format !== expected.logicalEquivalence.format ||
    calibration.logicalEquivalence.logicalDigest !== expected.logicalEquivalence.logicalDigest ||
    calibration.logicalEquivalence.schema1Digest !== expected.logicalEquivalence.schema1Digest ||
    calibration.semanticDigest !== expected.semanticDigest
  ) {
    throw new TypeError("Calibration semantic digest contract is invalid.");
  }
  const sections = normalizedSections(calibration);
  const encodedMemberships = encodeMembershipReferenceSections(
    records(sections.membershipEvidence, "Membership evidence"),
    records(sections.memberships, "Memberships")
  );
  return {
    identity: schemaIdentity(calibration.identity, CALIBRATION_SCHEMA_VERSION),
    representationVersion: CALIBRATION_INTERNAL_REPRESENTATION_VERSION,
    lifecycleState: calibration.lifecycleState,
    policyVersions: calibration.policyVersions,
    semanticContext: context,
    technologies: sections.technologies,
    capabilities: sections.capabilities,
    modules: sections.modules,
    membershipReferenceTable: encodedMemberships.table,
    membershipEvidence: encodedMemberships.membershipEvidence,
    memberships: encodedMemberships.memberships,
    eligibility: sections.eligibility,
    eligibilityCounts: sections.eligibilityCounts,
    moduleQuality: sections.moduleQuality,
    membershipCounts: sections.membershipCounts,
    seeds: sections.seeds,
    profileRecommendations: sections.profileRecommendations,
    scopedCompleteness: sections.scopedCompleteness,
    goldenPaths: sections.goldenPaths,
    testMappings: sections.testMappings,
    drift: sections.drift,
    evidenceDigest: calibration.evidenceDigest,
    truncated: calibration.truncated,
    validationReceipt: calibration.validationReceipt,
    logicalEquivalence: calibration.logicalEquivalence,
    semanticDigest: calibration.semanticDigest
  };
}

export function calibrationSemanticRecordJson(calibration: WorkspaceCalibration): string {
  return JSON.stringify(normalizedSemanticRecord(calibration));
}

export function historicalSchema2CalibrationRecordJson(calibration: WorkspaceCalibration): string {
  return JSON.stringify(historicalSchema2SemanticRecord(calibration));
}

function envelope(value: unknown): CalibrationStorageEnvelope | undefined {
  if (!isRecord(value) || value.format !== CALIBRATION_STORAGE_FORMAT) return undefined;
  if (
    !Number.isSafeInteger(value.decodedBytes) ||
    typeof value.decodedBytes !== "number" ||
    value.decodedBytes < 0 ||
    value.decodedBytes > CALIBRATION_LIMITS.recordBytes ||
    typeof value.payload !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value.payload)
  ) throw new TypeError("Calibration storage envelope is invalid.");
  return value as unknown as CalibrationStorageEnvelope;
}

function decodedSemanticJson(recordJson: string): string {
  const parsed: unknown = JSON.parse(recordJson);
  const compact = envelope(parsed);
  if (compact === undefined) return recordJson;
  const compressed = Buffer.from(compact.payload, "base64");
  if (compressed.toString("base64") !== compact.payload) {
    throw new TypeError("Calibration storage payload is not canonical base64.");
  }
  const decoded = inflateRawSync(compressed, { maxOutputLength: CALIBRATION_LIMITS.recordBytes });
  if (decoded.byteLength !== compact.decodedBytes) {
    throw new TypeError("Calibration storage decoded length is invalid.");
  }
  return decoded.toString("utf8");
}

function expandCompleteness(value: Record<string, unknown>, profileId: string): Record<string, unknown> {
  assertAbsent(value, ["profileId"], "Completeness");
  return project(value, FULL_KEYS.completeness, { profileId });
}

function expandSchema2(
  value: Record<string, unknown>,
  sourceJson: string,
  canonicalJson: (calibration: WorkspaceCalibration) => string = historicalSchema2CalibrationRecordJson
): WorkspaceCalibration {
  const identity = record(value.identity, "Calibration identity");
  const receipt = record(value.validationReceipt, "Calibration receipt");
  const receiptIdentity = record(receipt.calibrationIdentity, "Calibration receipt identity");
  const context = record(value.semanticContext, "Calibration semantic context");
  if (
    identity.schemaVersion !== CALIBRATION_SCHEMA_VERSION ||
    typeof identity.projectId !== "string" || typeof identity.worktreeId !== "string" || typeof identity.profileId !== "string" ||
    typeof context.generation !== "string"
  ) throw new TypeError("Calibration semantic context is invalid.");
  assertEqual(receiptIdentity.projectId, identity.projectId, "Calibration receipt project");
  assertEqual(receiptIdentity.worktreeId, identity.worktreeId, "Calibration receipt worktree");
  assertEqual(receiptIdentity.profileId, identity.profileId, "Calibration receipt profile");
  assertEqual(receiptIdentity.schemaVersion, identity.schemaVersion, "Calibration receipt schema");
  assertEqual(receipt.generation, context.generation, "Calibration receipt generation");
  const profileId = identity.profileId;
  const generation = context.generation;
  const capabilities = records(value.capabilities, "Capabilities").map((item) => {
    assertAbsent(item, ["profileId"], "Capability");
    return project(item, FULL_KEYS.capability, { profileId });
  });
  const modules = records(value.modules, "Modules").map((item) => {
    assertAbsent(item, ["profileId", "generation"], "Module");
    return project(item, FULL_KEYS.module, { profileId, generation });
  });
  const membershipEvidence = records(value.membershipEvidence, "Membership evidence").map((item) => {
    assertAbsent(item, ["profileId", "generation"], "Membership evidence");
    return project(item, FULL_KEYS.membershipEvidence, { profileId, generation });
  });
  const eligibility = records(value.eligibility, "Eligibility").map((item) => {
    assertAbsent(item, ["profileId", "generation"], "Eligibility");
    return project(item, FULL_KEYS.eligibility, { profileId, generation });
  });
  const seeds = records(value.seeds, "Seeds").map((item) => {
    assertAbsent(item, ["profileId", "generation"], "Seed");
    return project(item, FULL_KEYS.seed, { profileId, generation });
  });
  const scopedCompleteness = records(value.scopedCompleteness, "Scoped completeness").map((item) => expandCompleteness(item, profileId));
  const goldenPaths = records(value.goldenPaths, "Golden paths").map((item) => {
    assertAbsent(
      item,
      item.validationState === "validated"
        ? ["workspaceIdentity", "profileId", "lastSuccessfulGeneration"]
        : ["workspaceIdentity", "profileId"],
      "Golden path"
    );
    const replacements: Record<string, unknown> = {
      workspaceIdentity: identity,
      profileId,
      ...(item.validationState === "validated" ? { lastSuccessfulGeneration: generation } : {}),
      ...(own(item, "completeness")
        ? { completeness: expandCompleteness(record(item.completeness, "Golden path completeness"), profileId) }
        : {})
    };
    return project(item, FULL_KEYS.goldenPath, replacements);
  });
  const testMappings = records(value.testMappings, "Test mappings").map((item) => {
    assertAbsent(item, ["profileId", "generation"], "Test mapping");
    return project(item, FULL_KEYS.testMapping, { profileId, generation });
  });
  const expanded = {
    identity,
    lifecycleState: value.lifecycleState,
    policyVersions: value.policyVersions,
    technologies: value.technologies,
    capabilities,
    modules,
    membershipEvidence,
    memberships: value.memberships,
    eligibility,
    eligibilityCounts: value.eligibilityCounts,
    moduleQuality: value.moduleQuality,
    membershipCounts: value.membershipCounts,
    seeds,
    profileRecommendations: value.profileRecommendations,
    scopedCompleteness,
    goldenPaths,
    testMappings,
    drift: value.drift,
    evidenceDigest: value.evidenceDigest,
    truncated: value.truncated,
    validationReceipt: receipt,
    logicalEquivalence: value.logicalEquivalence,
    semanticDigest: value.semanticDigest
  } as unknown as WorkspaceCalibration;
  if (canonicalJson(expanded) !== sourceJson) {
    throw new TypeError("Calibration schema-2 record is not canonical.");
  }
  return expanded;
}

function expandRepresentation3(value: Record<string, unknown>, sourceJson: string): WorkspaceCalibration {
  if (value.representationVersion !== CALIBRATION_INTERNAL_REPRESENTATION_VERSION) {
    throw new TypeError("Calibration internal representation is unsupported.");
  }
  const decoded = decodeMembershipReferenceSections(value);
  return expandSchema2(
    {
      ...value,
      membershipEvidence: decoded.membershipEvidence,
      memberships: decoded.memberships
    },
    sourceJson,
    calibrationSemanticRecordJson
  );
}

export function encodeCalibrationStorageRecord(calibration: WorkspaceCalibration): string {
  const decodedJson = calibrationSemanticRecordJson(calibration);
  const decoded = Buffer.from(decodedJson, "utf8");
  if (decoded.byteLength > CALIBRATION_LIMITS.recordBytes) {
    throw new TypeError("Calibration record exceeds its decoded byte bound.");
  }
  const compact = JSON.stringify({
    format: CALIBRATION_STORAGE_FORMAT,
    decodedBytes: decoded.byteLength,
    payload: deflateRawSync(decoded, { level: 9 }).toString("base64")
  });
  return Buffer.byteLength(compact, "utf8") < decoded.byteLength ? compact : decodedJson;
}

export function decodeCalibrationStorageRecord(recordJson: string): unknown {
  const semanticJson = decodedSemanticJson(recordJson);
  const parsed: unknown = JSON.parse(semanticJson);
  const parsedRecord = record(parsed, "Calibration record");
  const identity = record(parsedRecord.identity, "Calibration identity");
  if (identity.schemaVersion === LEGACY_CALIBRATION_SCHEMA_VERSION) return parsed;
  if (identity.schemaVersion !== CALIBRATION_SCHEMA_VERSION) {
    throw new TypeError("Calibration semantic schema is unsupported.");
  }
  if (!own(parsedRecord, "representationVersion")) {
    return expandSchema2(parsedRecord, semanticJson);
  }
  return expandRepresentation3(parsedRecord, semanticJson);
}

export function calibrationSemanticRecordBytes(calibration: WorkspaceCalibration): number {
  return Buffer.byteLength(calibrationSemanticRecordJson(calibration), "utf8");
}
