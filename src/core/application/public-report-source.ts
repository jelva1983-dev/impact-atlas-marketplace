import {
  canonicalReportData,
  canonicalReportJson,
  domainSeparatedReportHash,
  immutableCanonicalReportData,
  normalizeSemanticCollection,
  REPORT_PROJECTION_HASH_DOMAIN
} from "../report/canonical-report-json.js";
import {
  REPORT_CAPABILITIES,
  CAPABILITY_SUPPORT_STATES,
  REPORT_CERTAINTIES,
  REPORT_FACT_KINDS,
  REPORT_FIXED_REASON_CODES,
  REPORT_LIMITS_VERSION,
  REPORT_ORDERING_VERSION,
  REPORT_PROJECTION_VERSION,
  REPORT_SOURCE_KINDS,
  RESULT_COVERAGE_STATES,
  type CapabilityResult,
  type ReportCapability,
  type ReportDiagnostic,
  type ReportEvidenceReference,
  type ReportFact,
  type ReportFixedReasonCode,
  type ReportProducerVersion
} from "../report/report-domain.js";

export const PUBLIC_REPORT_SOURCE_DEFAULT_SERIALIZED_BYTES = 2 * 1024 * 1024;
export const PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES = 8 * 1024 * 1024;
export const PUBLIC_REPORT_SOURCE_MAX_FACTS = 50_000;
export const PUBLIC_REPORT_SOURCE_MAX_EVIDENCE = 20_000;
export const PUBLIC_REPORT_SOURCE_MAX_DIAGNOSTICS = 1_000;
export const PUBLIC_REPORT_SOURCE_DEFAULT_WORK = 250_000;
export const PUBLIC_REPORT_SOURCE_HARD_WORK = 1_000_000;

const CAPABILITIES = new Set<ReportCapability>(REPORT_CAPABILITIES);
const REASON_CODES = new Set<ReportFixedReasonCode>(REPORT_FIXED_REASON_CODES);
const FACT_KINDS = new Set(REPORT_FACT_KINDS);
const SOURCE_KINDS = new Set(REPORT_SOURCE_KINDS);
const CERTAINTIES = new Set(REPORT_CERTAINTIES);
const SUPPORT_STATES = new Set(CAPABILITY_SUPPORT_STATES);
const COVERAGE_STATES = new Set(RESULT_COVERAGE_STATES);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/u;
const OPAQUE_STABLE_ID =
  /^(?:[A-Za-z][A-Za-z0-9._-]{0,63}:[a-f0-9]{24}|[a-f0-9]{40,64})$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const PROHIBITED_CONTENT =
  /(?:https?:\/\/|eyJ[A-Za-z0-9_-]{10,}\.|(?:api[_-]?key|secret|token|cookie|authorization|session|password|jwt)|\b(?:select|insert|update|delete|create|alter|drop)\s+|\bignore\s+(?:all\s+)?previous\b|\bsystem\s+prompt\b)/iu;

export interface PublicReportSourceIdentity {
  readonly generationId: string;
  readonly projectId: string;
  readonly canonicalRootHash: string;
  readonly revision: string;
  readonly worktreeId: string;
  readonly overlayId: string;
  readonly stagedOverlayId: string;
  readonly unstagedOverlayId: string;
  readonly profiles: readonly string[];
  readonly analysisContextId: string;
  readonly generatedAt: string;
  readonly publishedAt: string;
  readonly analysisIds: readonly string[];
  readonly catalogIds: readonly string[];
}

export interface PublicReportSourceLimits {
  readonly maxSerializedBytes?: number;
  readonly maxFacts?: number;
  readonly maxEvidenceReferences?: number;
  readonly maxDiagnostics?: number;
  readonly maxAggregateWork?: number;
}

export interface PublicReportSourceInput {
  readonly identity: PublicReportSourceIdentity;
  readonly capabilityMatrix: readonly CapabilityResult[];
  readonly facts: readonly ReportFact[];
  readonly evidenceReferences: readonly ReportEvidenceReference[];
  readonly diagnostics: readonly ReportDiagnostic[];
  readonly producerVersions: readonly ReportProducerVersion[];
  readonly analyzedWork: number;
  readonly limits?: PublicReportSourceLimits;
}

export interface PublicReportProjectionContribution {
  readonly capabilityMatrix: readonly CapabilityResult[];
  readonly facts: readonly ReportFact[];
  readonly evidenceReferences: readonly ReportEvidenceReference[];
  readonly diagnostics: readonly ReportDiagnostic[];
  readonly producerVersions: readonly ReportProducerVersion[];
  readonly analysisIds: readonly string[];
  readonly catalogIds: readonly string[];
  readonly analyzedWork: number;
}

const SUPPORT_RANK = new Map(CAPABILITY_SUPPORT_STATES.map(
  (value, index) => [value, index] as const
));
const COVERAGE_RANK = new Map(RESULT_COVERAGE_STATES.map(
  (value, index) => [value, index] as const
));

function mergeCapabilityResult(
  left: CapabilityResult,
  right: CapabilityResult
): CapabilityResult {
  const support = (SUPPORT_RANK.get(left.support) ?? 0) >=
      (SUPPORT_RANK.get(right.support) ?? 0)
    ? left.support
    : right.support;
  const coverage = (COVERAGE_RANK.get(left.coverage) ?? 0) >=
      (COVERAGE_RANK.get(right.coverage) ?? 0)
    ? left.coverage
    : right.coverage;
  const weaker = left.support === support && left.coverage === coverage
    ? left
    : right;
  return {
    capabilityId: left.capabilityId,
    support,
    coverage,
    reasonCode: weaker.reasonCode,
    evidenceIds: [...new Set([
      ...left.evidenceIds,
      ...right.evidenceIds
    ])].sort(compareCodePoints).slice(0, 4),
    fresh: left.fresh && right.fresh,
    unresolvedCount: Math.min(
      Number.MAX_SAFE_INTEGER,
      left.unresolvedCount + right.unresolvedCount
    ),
    skippedUnknown: left.skippedUnknown || right.skippedUnknown,
    truncated: left.truncated || right.truncated
  };
}

export function mergePublicReportProjectionContributions(
  contributions: readonly PublicReportProjectionContribution[]
): PublicReportProjectionContribution {
  if (contributions.length > 64) {
    throw new RangeError("Projection contributions exceed the item bound.");
  }
  const capabilities = new Map<ReportCapability, CapabilityResult>();
  const facts: ReportFact[] = [];
  const evidenceReferences: ReportEvidenceReference[] = [];
  const diagnostics: ReportDiagnostic[] = [];
  const producerVersions: ReportProducerVersion[] = [];
  const analysisIds: string[] = [];
  const catalogIds: string[] = [];
  let analyzedWork = 0;
  for (const contribution of contributions) {
    for (const result of contribution.capabilityMatrix) {
      const prior = capabilities.get(result.capabilityId);
      capabilities.set(
        result.capabilityId,
        prior === undefined ? result : mergeCapabilityResult(prior, result)
      );
    }
    facts.push(...contribution.facts);
    evidenceReferences.push(...contribution.evidenceReferences);
    diagnostics.push(...contribution.diagnostics);
    producerVersions.push(...contribution.producerVersions);
    analysisIds.push(...contribution.analysisIds);
    catalogIds.push(...contribution.catalogIds);
    analyzedWork = Math.min(
      Number.MAX_SAFE_INTEGER,
      analyzedWork + contribution.analyzedWork
    );
  }
  return {
    capabilityMatrix: [...capabilities.values()].sort((left, right) =>
      compareCodePoints(left.capabilityId, right.capabilityId)
    ),
    facts,
    evidenceReferences,
    diagnostics,
    producerVersions,
    analysisIds: [...new Set(analysisIds)].sort(compareCodePoints),
    catalogIds: [...new Set(catalogIds)].sort(compareCodePoints),
    analyzedWork
  };
}

export interface PublicReportSourceV1 {
  readonly projectionVersion: typeof REPORT_PROJECTION_VERSION;
  readonly orderingVersion: typeof REPORT_ORDERING_VERSION;
  readonly limitsVersion: typeof REPORT_LIMITS_VERSION;
  readonly identity: PublicReportSourceIdentity;
  readonly capabilityMatrix: readonly CapabilityResult[];
  readonly facts: readonly ReportFact[];
  readonly evidenceReferences: readonly ReportEvidenceReference[];
  readonly diagnostics: readonly ReportDiagnostic[];
  readonly producerVersions: readonly ReportProducerVersion[];
  readonly truncation: {
    readonly truncated: boolean;
    readonly reasonCodes: readonly ReportFixedReasonCode[];
    readonly affectedCapabilities: readonly ReportCapability[];
  };
  readonly analyzedWork: number;
  readonly byteCount: number;
  readonly projectionHash: string;
}

interface ValidatedLimits {
  readonly maxSerializedBytes: number;
  readonly maxFacts: number;
  readonly maxEvidenceReferences: number;
  readonly maxDiagnostics: number;
  readonly maxAggregateWork: number;
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertExactKeys(
  value: object,
  allowed: readonly string[],
  label: string
): void {
  const expected = new Set(allowed);
  const keys = Object.keys(value);
  if (
    keys.length !== expected.size ||
    keys.some((key) => !expected.has(key))
  ) {
    throw new TypeError(`${label} contains an unknown or missing field.`);
  }
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  hard: number,
  label: string
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0 || selected > hard) {
    throw new RangeError(`${label} is outside its approved bound.`);
  }
  return selected;
}

function validateLimits(
  input: PublicReportSourceLimits | undefined
): ValidatedLimits {
  if (input !== undefined) {
    assertExactKeys(input, [
      "maxSerializedBytes",
      "maxFacts",
      "maxEvidenceReferences",
      "maxDiagnostics",
      "maxAggregateWork"
    ].filter((key) => Object.hasOwn(input, key)), "Projection limits");
  }
  return {
    maxSerializedBytes: boundedInteger(
      input?.maxSerializedBytes,
      PUBLIC_REPORT_SOURCE_DEFAULT_SERIALIZED_BYTES,
      PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES,
      "Projection serialized byte limit"
    ),
    maxFacts: boundedInteger(
      input?.maxFacts,
      PUBLIC_REPORT_SOURCE_MAX_FACTS,
      PUBLIC_REPORT_SOURCE_MAX_FACTS,
      "Projection fact limit"
    ),
    maxEvidenceReferences: boundedInteger(
      input?.maxEvidenceReferences,
      PUBLIC_REPORT_SOURCE_MAX_EVIDENCE,
      PUBLIC_REPORT_SOURCE_MAX_EVIDENCE,
      "Projection evidence limit"
    ),
    maxDiagnostics: boundedInteger(
      input?.maxDiagnostics,
      PUBLIC_REPORT_SOURCE_MAX_DIAGNOSTICS,
      PUBLIC_REPORT_SOURCE_MAX_DIAGNOSTICS,
      "Projection diagnostic limit"
    ),
    maxAggregateWork: boundedInteger(
      input?.maxAggregateWork,
      PUBLIC_REPORT_SOURCE_DEFAULT_WORK,
      PUBLIC_REPORT_SOURCE_HARD_WORK,
      "Projection aggregate work limit"
    )
  };
}

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID.test(value) || PROHIBITED_CONTENT.test(value)) {
    throw new TypeError(`${label} is not an admitted stable identifier.`);
  }
}

function assertQuarantinableText(value: string, label: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 16 * 1024 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${label} is not bounded text.`);
  }
}

function assertOpaqueStableId(value: string, label: string): void {
  if (!OPAQUE_STABLE_ID.test(value) || PROHIBITED_CONTENT.test(value)) {
    throw new TypeError(`${label} is not an opaque stable identifier.`);
  }
}

function assertTimestamp(value: string, label: string): void {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError(`${label} is not a canonical UTC timestamp.`);
  }
}

function uniqueSortedIds(
  values: readonly string[],
  label: string,
  allowEmpty = true,
  quarantineBeforeAdmission = false
): readonly string[] {
  if (!allowEmpty && values.length === 0) {
    throw new TypeError(`${label} must not be empty.`);
  }
  for (const value of values) {
    if (quarantineBeforeAdmission) {
      assertQuarantinableText(value, label);
    } else {
      assertSafeId(value, label);
    }
  }
  return Object.freeze([...new Set(values)].sort(compareCodePoints));
}

function validateIdentity(
  identity: PublicReportSourceIdentity
): PublicReportSourceIdentity {
  assertExactKeys(identity, [
    "generationId",
    "projectId",
    "canonicalRootHash",
    "revision",
    "worktreeId",
    "overlayId",
    "stagedOverlayId",
    "unstagedOverlayId",
    "profiles",
    "analysisContextId",
    "generatedAt",
    "publishedAt",
    "analysisIds",
    "catalogIds"
  ], "Projection identity");
  for (const [label, value] of [
    ["Generation ID", identity.generationId],
    ["Project ID", identity.projectId],
    ["Revision", identity.revision],
    ["Worktree ID", identity.worktreeId],
    ["Overlay ID", identity.overlayId],
    ["Staged overlay ID", identity.stagedOverlayId],
    ["Unstaged overlay ID", identity.unstagedOverlayId],
    ["Analysis context ID", identity.analysisContextId]
  ] as const) {
    assertSafeId(value, label);
  }
  if (!SHA256.test(identity.canonicalRootHash)) {
    throw new TypeError("Canonical root hash must be a lowercase SHA-256.");
  }
  assertTimestamp(identity.generatedAt, "Generation time");
  assertTimestamp(identity.publishedAt, "Publication time");
  if (
    identity.profiles.length > 64 ||
    identity.analysisIds.length > 64 ||
    identity.catalogIds.length > 64
  ) {
    throw new RangeError("Projection identity exceeds an item sub-bound.");
  }
  return immutableCanonicalReportData({
    ...identity,
    profiles: uniqueSortedIds(identity.profiles, "Profile ID", false),
    analysisIds: uniqueSortedIds(identity.analysisIds, "Analysis ID"),
    catalogIds: uniqueSortedIds(identity.catalogIds, "Catalog ID")
  }) as PublicReportSourceIdentity;
}

function containsProhibitedContent(value: unknown): boolean {
  if (typeof value === "string") {
    return PROHIBITED_CONTENT.test(value);
  }
  if (Array.isArray(value)) {
    return value.some(containsProhibitedContent);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).some(containsProhibitedContent);
  }
  return false;
}

function assertCapability(value: ReportCapability): void {
  if (!CAPABILITIES.has(value)) {
    throw new TypeError("Projection contains an unknown capability.");
  }
}

function assertReason(value: ReportFixedReasonCode): void {
  if (!REASON_CODES.has(value)) {
    throw new TypeError("Projection contains an unknown reason code.");
  }
}

function validateCapabilityMatrix(
  values: readonly CapabilityResult[]
): readonly CapabilityResult[] {
  const seen = new Set<ReportCapability>();
  const result = values.map((value) => {
    assertExactKeys(value, [
      "capabilityId",
      "support",
      "coverage",
      "reasonCode",
      "evidenceIds",
      "fresh",
      "unresolvedCount",
      "skippedUnknown",
      "truncated"
    ], "Projection capability");
    assertCapability(value.capabilityId);
    assertReason(value.reasonCode);
    if (
      !SUPPORT_STATES.has(value.support) ||
      !COVERAGE_STATES.has(value.coverage) ||
      typeof value.fresh !== "boolean" ||
      typeof value.skippedUnknown !== "boolean" ||
      typeof value.truncated !== "boolean"
    ) {
      throw new TypeError("Projection capability state is invalid.");
    }
    if (seen.has(value.capabilityId)) {
      throw new TypeError("Projection capability IDs must be unique.");
    }
    seen.add(value.capabilityId);
    if (
      !Number.isSafeInteger(value.unresolvedCount) ||
      value.unresolvedCount < 0
    ) {
      throw new TypeError("Capability unresolved count is invalid.");
    }
    if (value.evidenceIds.length > 4) {
      throw new RangeError("Capability evidence exceeds its item sub-bound.");
    }
    value.evidenceIds.forEach((evidenceId) =>
      assertOpaqueStableId(evidenceId, "Capability evidence ID")
    );
    return {
      ...value,
      evidenceIds: uniqueSortedIds(value.evidenceIds, "Capability evidence ID")
    };
  }).sort((left, right) =>
    compareCodePoints(left.capabilityId, right.capabilityId)
  );
  return immutableCanonicalReportData(result) as readonly CapabilityResult[];
}

function validateFactShape(
  fact: ReportFact,
  identity: PublicReportSourceIdentity
): void {
  assertExactKeys(fact, [
    "stableId",
    "factKind",
    "subjectId",
    "sourceKind",
    "certainty",
    "profileIds",
    "generationId",
    "capabilityIds",
    "controlIds",
    "relatedIds",
    "evidenceIds",
    "reasonCodes",
    ...(fact.legacyConfidence === undefined ? [] : ["legacyConfidence"]),
    ...(fact.scopeQualification === undefined
      ? []
      : ["scopeQualification"]),
    ...(fact.relevanceOnly === undefined ? [] : ["relevanceOnly"]),
    ...(fact.recommendationOnly === undefined ? [] : ["recommendationOnly"])
  ], "Projection fact");
  for (const [label, value] of [
    ["Fact ID", fact.stableId],
    ["Fact subject ID", fact.subjectId]
  ] as const) {
    assertQuarantinableText(value, label);
  }
  assertSafeId(fact.generationId, "Fact generation ID");
  if (fact.generationId !== identity.generationId) {
    throw new TypeError("Projection fact generation binding is invalid.");
  }
  const profiles = uniqueSortedIds(fact.profileIds, "Fact profile ID", false);
  if (profiles.some((profile) => !identity.profiles.includes(profile))) {
    throw new TypeError("Projection fact profile binding is invalid.");
  }
  if (fact.capabilityIds.length === 0) {
    throw new TypeError("Projection facts require a capability.");
  }
  if (
    fact.capabilityIds.length > 29 ||
    fact.profileIds.length > 64 ||
    fact.controlIds.length > 8 ||
    fact.relatedIds.length > 32 ||
    fact.evidenceIds.length > 8 ||
    fact.reasonCodes.length > 8
  ) {
    throw new RangeError("Projection fact exceeds an item sub-bound.");
  }
  fact.capabilityIds.forEach(assertCapability);
  fact.reasonCodes.forEach(assertReason);
  if (
    !FACT_KINDS.has(fact.factKind) ||
    !SOURCE_KINDS.has(fact.sourceKind) ||
    !CERTAINTIES.has(fact.certainty) ||
    (fact.legacyConfidence !== undefined &&
      fact.legacyConfidence !== "observed")
  ) {
    throw new TypeError("Projection fact vocabulary is invalid.");
  }
  if (
    (fact.factKind === "request_exclusion" &&
      fact.scopeQualification !==
        "request_generation_profiles_capabilities_bounds_only") ||
    (fact.factKind !== "request_exclusion" &&
      fact.scopeQualification !== undefined) ||
    (fact.factKind === "test_relevance" && fact.relevanceOnly !== true) ||
    (fact.factKind !== "test_relevance" &&
      fact.relevanceOnly !== undefined) ||
    (fact.factKind === "validation_recommendation" &&
      fact.recommendationOnly !== true) ||
    (fact.factKind !== "validation_recommendation" &&
      fact.recommendationOnly !== undefined)
  ) {
    throw new TypeError("Projection fact qualification marker is invalid.");
  }
  uniqueSortedIds(fact.controlIds, "Control ID", true, true);
  uniqueSortedIds(fact.relatedIds, "Related ID", true, true);
  uniqueSortedIds(fact.evidenceIds, "Fact evidence ID", true, true);
}

function admittedFact(fact: ReportFact): boolean {
  try {
    assertOpaqueStableId(fact.stableId, "Fact ID");
    assertOpaqueStableId(fact.subjectId, "Fact subject ID");
    fact.controlIds.forEach((value) =>
      assertOpaqueStableId(value, "Control ID")
    );
    fact.relatedIds.forEach((value) =>
      assertOpaqueStableId(value, "Related ID")
    );
    fact.evidenceIds.forEach((value) =>
      assertOpaqueStableId(value, "Fact evidence ID")
    );
    return !containsProhibitedContent(fact);
  } catch {
    return false;
  }
}

function normalizeFacts(
  values: readonly ReportFact[],
  identity: PublicReportSourceIdentity
): readonly ReportFact[] {
  const normalized = values.map((value) => {
    validateFactShape(value, identity);
    return {
      ...value,
      profileIds: uniqueSortedIds(value.profileIds, "Fact profile ID", false),
      capabilityIds: Object.freeze(
        [...new Set(value.capabilityIds)].sort(compareCodePoints)
      ),
      controlIds: uniqueSortedIds(
        value.controlIds,
        "Control ID",
        true,
        true
      ),
      relatedIds: uniqueSortedIds(
        value.relatedIds,
        "Related ID",
        true,
        true
      ),
      evidenceIds: uniqueSortedIds(
        value.evidenceIds,
        "Fact evidence ID",
        true,
        true
      ),
      reasonCodes: Object.freeze(
        [...new Set(value.reasonCodes)].sort(compareCodePoints)
      )
    };
  });
  return normalizeSemanticCollection(normalized, (value) => [
    REPORT_ORDERING_VERSION,
    value.factKind,
    value.subjectId,
    value.sourceKind,
    value.certainty,
    [...value.profileIds].sort(compareCodePoints).join(","),
    value.generationId,
    [...value.capabilityIds].sort(compareCodePoints).join(","),
    [...value.controlIds].sort(compareCodePoints).join(","),
    [...value.evidenceIds].sort(compareCodePoints).join(",")
  ]) as readonly ReportFact[];
}

function normalizeEvidence(
  values: readonly ReportEvidenceReference[],
  identity: PublicReportSourceIdentity
): readonly ReportEvidenceReference[] {
  const wrapped = values.map((value) => {
    assertExactKeys(value, [
      "evidenceId",
      "sourceKind",
      "certainty",
      "profileIds",
      "generationId",
      "producerId"
    ], "Projection evidence");
    for (const [label, id] of [
      ["Evidence ID", value.evidenceId],
      ["Evidence producer ID", value.producerId]
    ] as const) {
      assertQuarantinableText(id, label);
    }
    assertSafeId(value.generationId, "Evidence generation ID");
    if (
      !SOURCE_KINDS.has(value.sourceKind) ||
      !CERTAINTIES.has(value.certainty)
    ) {
      throw new TypeError("Projection evidence vocabulary is invalid.");
    }
    if (value.generationId !== identity.generationId) {
      throw new TypeError("Projection evidence generation binding is invalid.");
    }
    const profiles = uniqueSortedIds(
      value.profileIds,
      "Evidence profile ID",
      false
    );
    if (value.profileIds.length > 64) {
      throw new RangeError("Projection evidence profiles exceed their bound.");
    }
    if (profiles.some((profile) => !identity.profiles.includes(profile))) {
      throw new TypeError("Projection evidence profile binding is invalid.");
    }
    return { ...value, profileIds: profiles, stableId: value.evidenceId };
  });
  return normalizeSemanticCollection(wrapped, (value) => [
    REPORT_ORDERING_VERSION,
    value.sourceKind,
    value.evidenceId,
    value.certainty,
    value.profileIds.join(","),
    value.generationId,
    value.producerId
  ]).map(({ stableId: _stableId, ...value }) => value);
}

function isAdmittedEvidence(reference: ReportEvidenceReference): boolean {
  try {
    assertOpaqueStableId(reference.evidenceId, "Evidence ID");
    assertSafeId(reference.producerId, "Evidence producer ID");
    return !containsProhibitedContent(reference);
  } catch {
    return false;
  }
}

function normalizeDiagnostics(
  values: readonly ReportDiagnostic[]
): readonly ReportDiagnostic[] {
  const wrapped = values.map((value) => {
    assertExactKeys(value, [
      "diagnosticId",
      "code",
      "severity",
      "capabilityId",
      ...(value.subjectId === undefined ? [] : ["subjectId"]),
      "evidenceIds"
    ], "Projection diagnostic");
    assertQuarantinableText(value.diagnosticId, "Diagnostic ID");
    assertReason(value.code);
    assertCapability(value.capabilityId);
    if (
      value.severity !== "info" &&
      value.severity !== "warning" &&
      value.severity !== "error"
    ) {
      throw new TypeError("Projection diagnostic severity is invalid.");
    }
    if (value.subjectId !== undefined) {
      assertQuarantinableText(value.subjectId, "Diagnostic subject ID");
    }
    if (value.evidenceIds.length > 4) {
      throw new RangeError("Diagnostic evidence exceeds its item sub-bound.");
    }
    return {
      ...value,
      evidenceIds: uniqueSortedIds(
        value.evidenceIds,
        "Diagnostic evidence ID",
        true,
        true
      ),
      stableId: value.diagnosticId
    };
  });
  return normalizeSemanticCollection(wrapped, (value) => [
    REPORT_ORDERING_VERSION,
    value.severity,
    value.code,
    value.subjectId ?? "",
    value.capabilityId,
    value.evidenceIds.join(",")
  ]).map(({ stableId: _stableId, ...value }) => value);
}

function admittedDiagnostic(diagnostic: ReportDiagnostic): boolean {
  try {
    assertOpaqueStableId(diagnostic.diagnosticId, "Diagnostic ID");
    if (diagnostic.subjectId !== undefined) {
      assertOpaqueStableId(diagnostic.subjectId, "Diagnostic subject ID");
    }
    diagnostic.evidenceIds.forEach((value) =>
      assertOpaqueStableId(value, "Diagnostic evidence ID")
    );
    return !containsProhibitedContent(diagnostic);
  } catch {
    return false;
  }
}

function normalizeProducers(
  values: readonly ReportProducerVersion[]
): readonly ReportProducerVersion[] {
  const map = new Map<string, string>();
  for (const value of values) {
    assertExactKeys(value, ["producerId", "version"], "Projection producer");
    assertSafeId(value.producerId, "Producer ID");
    assertSafeId(value.version, "Producer version");
    const prior = map.get(value.producerId);
    if (prior !== undefined && prior !== value.version) {
      throw new TypeError("Conflicting duplicate producer ID.");
    }
    map.set(value.producerId, value.version);
  }
  return immutableCanonicalReportData(
    [...map].map(([producerId, version]) => ({ producerId, version }))
      .sort((left, right) =>
        compareCodePoints(left.producerId, right.producerId)
      )
  ) as readonly ReportProducerVersion[];
}

function diagnosticId(
  code: ReportFixedReasonCode,
  capabilityId: ReportCapability
): string {
  return `reportdiag:${domainSeparatedReportHash(
    "impact-atlas.public-report-diagnostic.v1",
    { capabilityId, code }
  ).slice(0, 24)}`;
}

function fixedDiagnostic(
  code: ReportFixedReasonCode,
  capabilityId: ReportCapability
): ReportDiagnostic {
  return {
    diagnosticId: diagnosticId(code, capabilityId),
    code,
    severity: "warning",
    capabilityId,
    evidenceIds: []
  };
}

function weakenCapabilities(
  matrix: readonly CapabilityResult[],
  affected: ReadonlySet<ReportCapability>,
  truncated: boolean
): readonly CapabilityResult[] {
  return matrix.map((value) => {
    if (!affected.has(value.capabilityId)) {
      return value;
    }
    return {
      ...value,
      support: value.support === "supported" ? "partial" : value.support,
      coverage: truncated ? "truncated" : (
        value.coverage === "complete" ? "partial" : value.coverage
      ),
      reasonCode: "CAPABILITY_INCOMPLETE",
      truncated: truncated || value.truncated
    };
  });
}

type ProjectionBody = Omit<
  PublicReportSourceV1,
  "projectionHash" | "byteCount"
>;

function finishProjection(body: ProjectionBody): PublicReportSourceV1 {
  const projectionHash = domainSeparatedReportHash(
    REPORT_PROJECTION_HASH_DOMAIN,
    body
  );
  let byteCount = 0;
  let result: PublicReportSourceV1;
  for (let attempts = 0; attempts < 4; attempts += 1) {
    result = { ...body, byteCount, projectionHash };
    const next = Buffer.byteLength(canonicalReportJson(result), "utf8");
    if (next === byteCount) {
      return immutableCanonicalReportData(result) as PublicReportSourceV1;
    }
    byteCount = next;
  }
  result = { ...body, byteCount, projectionHash };
  if (Buffer.byteLength(canonicalReportJson(result), "utf8") !== byteCount) {
    throw new Error("Projection byte count did not converge.");
  }
  return immutableCanonicalReportData(result) as PublicReportSourceV1;
}

function projectionBody(
  identity: PublicReportSourceIdentity,
  matrix: readonly CapabilityResult[],
  facts: readonly ReportFact[],
  evidenceReferences: readonly ReportEvidenceReference[],
  diagnostics: readonly ReportDiagnostic[],
  producerVersions: readonly ReportProducerVersion[],
  analyzedWork: number,
  reasonCodes: ReadonlySet<ReportFixedReasonCode>,
  affected: ReadonlySet<ReportCapability>
): ProjectionBody {
  return {
    projectionVersion: REPORT_PROJECTION_VERSION,
    orderingVersion: REPORT_ORDERING_VERSION,
    limitsVersion: REPORT_LIMITS_VERSION,
    identity,
    capabilityMatrix: weakenCapabilities(
      matrix,
      affected,
      reasonCodes.has("FACT_LIMIT") ||
        reasonCodes.has("EVIDENCE_LIMIT") ||
        reasonCodes.has("DIAGNOSTIC_LIMIT") ||
        reasonCodes.has("WORK_LIMIT") ||
        reasonCodes.has("PROJECTION_SERIALIZED_LIMIT")
    ),
    facts,
    evidenceReferences,
    diagnostics,
    producerVersions,
    truncation: {
      truncated:
        reasonCodes.has("FACT_LIMIT") ||
        reasonCodes.has("EVIDENCE_LIMIT") ||
        reasonCodes.has("DIAGNOSTIC_LIMIT") ||
        reasonCodes.has("WORK_LIMIT") ||
        reasonCodes.has("PROJECTION_SERIALIZED_LIMIT"),
      reasonCodes: [...reasonCodes].sort(compareCodePoints),
      affectedCapabilities: [...affected].sort(compareCodePoints)
    },
    analyzedWork
  };
}

export function projectPublicReportSource(
  input: PublicReportSourceInput
): PublicReportSourceV1 {
  canonicalReportData(input);
  assertNoQueryState(input);
  assertExactKeys(input, [
    "identity",
    "capabilityMatrix",
    "facts",
    "evidenceReferences",
    "diagnostics",
    "producerVersions",
    "analyzedWork",
    ...(input.limits === undefined ? [] : ["limits"])
  ], "Projection input");
  const limits = validateLimits(input.limits);
  if (
    !Number.isSafeInteger(input.analyzedWork) ||
    input.analyzedWork < 0
  ) {
    throw new RangeError("Projection analyzed work is invalid.");
  }
  const identity = validateIdentity(input.identity);
  let matrix = validateCapabilityMatrix(input.capabilityMatrix);
  let facts = normalizeFacts(input.facts, identity);
  let evidence = normalizeEvidence(input.evidenceReferences, identity);
  let diagnostics = normalizeDiagnostics(input.diagnostics);
  const producers = normalizeProducers(input.producerVersions);
  const reasons = new Set<ReportFixedReasonCode>();
  const affected = new Set<ReportCapability>();

  const admittedFacts: ReportFact[] = [];
  let work = Math.min(input.analyzedWork, PUBLIC_REPORT_SOURCE_HARD_WORK);
  if (input.analyzedWork > limits.maxAggregateWork) {
    reasons.add("WORK_LIMIT");
    matrix.forEach((value) => affected.add(value.capabilityId));
  }
  for (const fact of facts) {
    if (work >= limits.maxAggregateWork) {
      reasons.add("WORK_LIMIT");
      fact.capabilityIds.forEach((value) => affected.add(value));
      continue;
    }
    work += 1;
    if (!admittedFact(fact)) {
      reasons.add("PROHIBITED_CONTENT_WITHHELD");
      fact.capabilityIds.forEach((value) => affected.add(value));
      continue;
    }
    if (admittedFacts.length >= limits.maxFacts) {
      reasons.add("FACT_LIMIT");
      fact.capabilityIds.forEach((value) => affected.add(value));
      continue;
    }
    admittedFacts.push(fact);
  }
  facts = Object.freeze(admittedFacts);

  const admittedEvidence: ReportEvidenceReference[] = [];
  for (const reference of evidence) {
    if (work >= limits.maxAggregateWork) {
      reasons.add("WORK_LIMIT");
      matrix.forEach((value) => affected.add(value.capabilityId));
      continue;
    }
    work += 1;
    if (!isAdmittedEvidence(reference)) {
      reasons.add("PROHIBITED_CONTENT_WITHHELD");
      matrix.forEach((value) => affected.add(value.capabilityId));
      continue;
    }
    if (admittedEvidence.length >= limits.maxEvidenceReferences) {
      reasons.add("EVIDENCE_LIMIT");
      matrix.forEach((value) => affected.add(value.capabilityId));
      continue;
    }
    admittedEvidence.push(reference);
  }
  evidence = Object.freeze(admittedEvidence);

  const admittedDiagnostics: ReportDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    if (
      work >= limits.maxAggregateWork ||
      admittedDiagnostics.length >= limits.maxDiagnostics
    ) {
      reasons.add(
        work >= limits.maxAggregateWork ? "WORK_LIMIT" : "DIAGNOSTIC_LIMIT"
      );
      affected.add(diagnostic.capabilityId);
      continue;
    }
    work += 1;
    if (!admittedDiagnostic(diagnostic)) {
      reasons.add("PROHIBITED_CONTENT_WITHHELD");
      affected.add(diagnostic.capabilityId);
      continue;
    }
    admittedDiagnostics.push(diagnostic);
  }
  diagnostics = admittedDiagnostics;

  for (const code of reasons) {
    const capabilityId = [...affected].sort(compareCodePoints)[0] ??
      "identity.generation";
    const generated = fixedDiagnostic(code, capabilityId);
    if (diagnostics.length < limits.maxDiagnostics) {
      diagnostics = [...diagnostics, generated];
    } else if (diagnostics.length > 0) {
      diagnostics = [...diagnostics.slice(0, -1), generated];
    }
  }
  diagnostics = normalizeDiagnostics(diagnostics);

  let body = projectionBody(
    identity,
    matrix,
    facts,
    evidence,
    diagnostics,
    producers,
    work,
    reasons,
    affected
  );
  let projection = finishProjection(body);
  if (projection.byteCount > PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES) {
    throw new RangeError("Projection exceeds the hard serialized byte limit.");
  }
  if (projection.byteCount > limits.maxSerializedBytes) {
    reasons.add("PROJECTION_SERIALIZED_LIMIT");
    matrix.forEach((value) => affected.add(value.capabilityId));
    const serializedDiagnostic = fixedDiagnostic(
      "PROJECTION_SERIALIZED_LIMIT",
      [...affected].sort(compareCodePoints)[0] ?? "identity.generation"
    );
    diagnostics = normalizeDiagnostics([
      ...diagnostics.slice(0, Math.max(0, limits.maxDiagnostics - 1)),
      serializedDiagnostic
    ]);
    while (
      projection.byteCount > limits.maxSerializedBytes &&
      (facts.length > 0 || evidence.length > 0 || diagnostics.length > 1)
    ) {
      if (facts.length > 0) {
        facts = facts.slice(0, -1);
      } else if (evidence.length > 0) {
        evidence = evidence.slice(0, -1);
      } else {
        diagnostics = diagnostics.slice(0, -1);
      }
      body = projectionBody(
        identity,
        matrix,
        facts,
        evidence,
        diagnostics,
        producers,
        work,
        reasons,
        affected
      );
      projection = finishProjection(body);
    }
    if (projection.byteCount > limits.maxSerializedBytes) {
      throw new RangeError(
        "Projection metadata exceeds the selected serialized byte limit."
      );
    }
  }
  return projection;
}

function projectionHashBody(
  value: PublicReportSourceV1
): ProjectionBody {
  const {
    byteCount: _byteCount,
    projectionHash: _projectionHash,
    ...body
  } = value;
  return body;
}

function assertNoQueryState(value: unknown): void {
  if (Array.isArray(value)) {
    value.forEach(assertNoQueryState);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/^(?:query|cursor|token|continuation|savedHandle|page)$/iu.test(key)) {
        throw new TypeError("Projection contains prohibited query state.");
      }
      assertNoQueryState(child);
    }
  }
}

export function validatePublicReportSource(
  value: unknown
): PublicReportSourceV1 {
  canonicalReportData(value);
  assertNoQueryState(value);
  if (
    value === null ||
    Array.isArray(value) ||
    typeof value !== "object"
  ) {
    throw new TypeError("Projection must be an object.");
  }
  const candidate = value as PublicReportSourceV1;
  assertExactKeys(candidate, [
    "projectionVersion",
    "orderingVersion",
    "limitsVersion",
    "identity",
    "capabilityMatrix",
    "facts",
    "evidenceReferences",
    "diagnostics",
    "producerVersions",
    "truncation",
    "analyzedWork",
    "byteCount",
    "projectionHash"
  ], "Projection");
  if (
    candidate.projectionVersion !== REPORT_PROJECTION_VERSION ||
    candidate.orderingVersion !== REPORT_ORDERING_VERSION ||
    candidate.limitsVersion !== REPORT_LIMITS_VERSION
  ) {
    throw new TypeError("Projection version is unsupported.");
  }
  if (
    !Number.isSafeInteger(candidate.byteCount) ||
    candidate.byteCount < 0 ||
    candidate.byteCount > PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES
  ) {
    throw new RangeError("Projection byte count is invalid.");
  }
  const actualBytes = Buffer.byteLength(canonicalReportJson(candidate), "utf8");
  if (actualBytes !== candidate.byteCount) {
    throw new TypeError("Projection byte count mismatch.");
  }
  const expectedHash = domainSeparatedReportHash(
    REPORT_PROJECTION_HASH_DOMAIN,
    projectionHashBody(candidate)
  );
  if (candidate.projectionHash !== expectedHash) {
    throw new TypeError("Projection semantic hash mismatch.");
  }
  if (containsProhibitedContent(candidate)) {
    throw new TypeError("Projection contains prohibited content.");
  }
  validateIdentity(candidate.identity);
  const normalizedMatrix = validateCapabilityMatrix(candidate.capabilityMatrix);
  const normalizedFacts = normalizeFacts(candidate.facts, candidate.identity);
  const normalizedEvidence = normalizeEvidence(
    candidate.evidenceReferences,
    candidate.identity
  );
  const normalizedDiagnostics = normalizeDiagnostics(candidate.diagnostics);
  const normalizedProducers = normalizeProducers(candidate.producerVersions);
  for (const [label, actual, normalized] of [
    ["capability matrix", candidate.capabilityMatrix, normalizedMatrix],
    ["facts", candidate.facts, normalizedFacts],
    ["evidence", candidate.evidenceReferences, normalizedEvidence],
    ["diagnostics", candidate.diagnostics, normalizedDiagnostics],
    ["producer versions", candidate.producerVersions, normalizedProducers]
  ] as const) {
    if (canonicalReportJson(actual) !== canonicalReportJson(normalized)) {
      throw new TypeError(`Projection ${label} is not canonically ordered.`);
    }
  }
  assertExactKeys(candidate.truncation, [
    "truncated",
    "reasonCodes",
    "affectedCapabilities"
  ], "Projection truncation");
  if (
    typeof candidate.truncation.truncated !== "boolean" ||
    !Number.isSafeInteger(candidate.analyzedWork) ||
    candidate.analyzedWork < 0 ||
    candidate.analyzedWork > PUBLIC_REPORT_SOURCE_HARD_WORK
  ) {
    throw new TypeError("Projection work or truncation state is invalid.");
  }
  candidate.truncation.reasonCodes.forEach(assertReason);
  candidate.truncation.affectedCapabilities.forEach(assertCapability);
  return immutableCanonicalReportData(candidate) as PublicReportSourceV1;
}
