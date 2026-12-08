import { createHash } from "node:crypto";

import {
  REPORT_CAPABILITIES,
  REPORT_SOURCE_KINDS,
  type CapabilityResult,
  type InternalReportV01,
  type ReportCapability,
  type ReportDiagnostic,
  type ReportEvidenceReference,
  type ReportFact,
  type ReportProducerVersion,
  type ReportSourceKind
} from "./report-domain.js";

export type CanonicalReportPrimitive = null | boolean | number | string;
export type CanonicalReportValue =
  | CanonicalReportPrimitive
  | readonly CanonicalReportValue[]
  | { readonly [key: string]: CanonicalReportValue };

export interface CanonicalReportBounds {
  readonly maxFieldBytes: number;
  readonly maxAggregateBytes: number;
  readonly maxNodes: number;
}

export const DEFAULT_CANONICAL_REPORT_BOUNDS: CanonicalReportBounds =
  Object.freeze({
    maxFieldBytes: 16 * 1024,
    maxAggregateBytes: 8 * 1024 * 1024,
    maxNodes: 1_000_000
  });

export const REPORT_HASH_DOMAIN = "impact-atlas.public-report.v0.1";
export const REPORT_PAGE_HASH_DOMAIN = "impact-atlas.public-report-page.v0.1";
export const REPORT_PROJECTION_HASH_DOMAIN =
  "impact-atlas.public-report-source.v1";

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
}

function validateBounds(bounds: CanonicalReportBounds): void {
  assertPositiveSafeInteger(bounds.maxFieldBytes, "Field byte bound");
  assertPositiveSafeInteger(bounds.maxAggregateBytes, "Aggregate byte bound");
  assertPositiveSafeInteger(bounds.maxNodes, "Node bound");
}

interface CanonicalState {
  readonly active: Set<object>;
  readonly bounds: CanonicalReportBounds;
  nodes: number;
}

function canonicalize(
  value: unknown,
  state: CanonicalState,
  label: string
): CanonicalReportValue {
  state.nodes += 1;
  if (state.nodes > state.bounds.maxNodes) {
    throw new RangeError("Canonical value exceeds the aggregate work bound.");
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > state.bounds.maxFieldBytes) {
      throw new RangeError(`${label} exceeds the UTF-8 field byte bound.`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${label} contains a non-finite number.`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol" ||
    typeof value === "bigint"
  ) {
    throw new TypeError(`${label} contains an unsupported value.`);
  }
  if (typeof value !== "object") {
    throw new TypeError(`${label} is not plain data.`);
  }
  if (state.active.has(value)) {
    throw new TypeError(`${label} contains a cycle.`);
  }
  state.active.add(value);
  try {
    if (Array.isArray(value)) {
      const keys = Reflect.ownKeys(value);
      if (keys.some((key) => typeof key === "symbol")) {
        throw new TypeError(`${label} contains a symbol key.`);
      }
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
      if (
        lengthDescriptor === undefined ||
        typeof lengthDescriptor.value !== "number"
      ) {
        throw new TypeError(`${label} has an invalid length descriptor.`);
      }
      const result: CanonicalReportValue[] = [];
      for (const key of keys as string[]) {
        if (key === "length") {
          continue;
        }
        if (!/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length) {
          throw new TypeError(`${label} has a non-index property.`);
        }
        const descriptor = descriptors[key];
        if (
          descriptor === undefined ||
          descriptor.get !== undefined ||
          descriptor.set !== undefined ||
          !Object.hasOwn(descriptor, "value")
        ) {
          throw new TypeError(`${label}[${key}] is an accessor.`);
        }
      }
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (descriptor === undefined) {
          throw new TypeError(`${label} contains a sparse array slot.`);
        }
        result.push(canonicalize(
          descriptor.value,
          state,
          `${label}[${index}]`
        ));
      }
      return result;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new TypeError(`${label} has an unsupported prototype.`);
    }
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key === "symbol")) {
      throw new TypeError(`${label} contains a symbol key.`);
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const result: Record<string, CanonicalReportValue> = {};
    for (const key of (ownKeys as string[]).sort(compareCodePoints)) {
      if (Buffer.byteLength(key, "utf8") > state.bounds.maxFieldBytes) {
        throw new RangeError(`${label} contains an oversized key.`);
      }
      const descriptor = descriptors[key];
      if (
        descriptor === undefined ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined ||
        !Object.hasOwn(descriptor, "value")
      ) {
        throw new TypeError(`${label}.${key} is an accessor.`);
      }
      result[key] = canonicalize(
        descriptor.value,
        state,
        `${label}.${key}`
      );
    }
    return result;
  } finally {
    state.active.delete(value);
  }
}

export function canonicalReportData(
  value: unknown,
  bounds: CanonicalReportBounds = DEFAULT_CANONICAL_REPORT_BOUNDS
): CanonicalReportValue {
  validateBounds(bounds);
  return canonicalize(
    value,
    { active: new Set(), bounds, nodes: 0 },
    "Canonical value"
  );
}

export function canonicalReportJson(
  value: unknown,
  bounds: CanonicalReportBounds = DEFAULT_CANONICAL_REPORT_BOUNDS
): string {
  const json = JSON.stringify(canonicalReportData(value, bounds));
  if (Buffer.byteLength(json, "utf8") > bounds.maxAggregateBytes) {
    throw new RangeError("Canonical value exceeds the aggregate UTF-8 bound.");
  }
  return json;
}

export function domainSeparatedReportHash(
  domain: string,
  value: unknown,
  bounds: CanonicalReportBounds = DEFAULT_CANONICAL_REPORT_BOUNDS
): string {
  if (
    domain.length === 0 ||
    domain.includes("\u0000") ||
    Buffer.byteLength(domain, "utf8") > 256
  ) {
    throw new TypeError("Hash domain is invalid.");
  }
  const canonical = canonicalReportJson(value, bounds);
  const bytes = Buffer.from(canonical, "utf8");
  return createHash("sha256")
    .update(domain, "utf8")
    .update("\u0000", "utf8")
    .update(String(bytes.length), "ascii")
    .update("\u0000", "utf8")
    .update(bytes)
    .digest("hex");
}

function freezeDeep(value: CanonicalReportValue): CanonicalReportValue {
  if (value !== null && typeof value === "object") {
    for (const child of Array.isArray(value)
      ? value
      : Object.values(value)) {
      freezeDeep(child);
    }
    Object.freeze(value);
  }
  return value;
}

export function immutableCanonicalReportData<T>(
  value: T,
  bounds: CanonicalReportBounds = DEFAULT_CANONICAL_REPORT_BOUNDS
): Readonly<T> {
  return freezeDeep(canonicalReportData(value, bounds)) as Readonly<T>;
}

export function normalizeSemanticCollection<T extends { readonly stableId: string }>(
  values: readonly T[],
  semanticTuple: (value: T) => readonly string[],
  bounds: CanonicalReportBounds = DEFAULT_CANONICAL_REPORT_BOUNDS
): readonly Readonly<T>[] {
  const prepared = values.map((value) => ({
    canonical: canonicalReportJson(value, bounds),
    semantic: semanticTuple(value).join("\u0000"),
    value
  })).sort((left, right) =>
    compareCodePoints(left.semantic, right.semantic) ||
    compareCodePoints(left.value.stableId, right.value.stableId) ||
    compareCodePoints(left.canonical, right.canonical)
  );
  const byStableId = new Map<string, string>();
  const exact = new Set<string>();
  const result: Readonly<T>[] = [];
  for (const item of prepared) {
    const prior = byStableId.get(item.value.stableId);
    if (prior !== undefined && prior !== item.canonical) {
      throw new TypeError(
        `Conflicting duplicate stable ID: ${item.value.stableId}.`
      );
    }
    byStableId.set(item.value.stableId, item.canonical);
    if (exact.has(item.canonical)) {
      continue;
    }
    exact.add(item.canonical);
    result.push(immutableCanonicalReportData(item.value, bounds) as Readonly<T>);
  }
  return Object.freeze(result);
}

function reportSemanticInput(
  report: Omit<InternalReportV01, "semanticReportHash"> | InternalReportV01
): CanonicalReportValue {
  const canonical = canonicalReportData(report);
  if (
    canonical === null ||
    Array.isArray(canonical) ||
    typeof canonical !== "object"
  ) {
    throw new TypeError("Report hash input must be an object.");
  }
  const record = canonical as {
    readonly [key: string]: CanonicalReportValue;
  };
  const {
    semanticReportHash: _semanticReportHash,
    freshness,
    ...rest
  } = record;
  if (
    freshness === null ||
    Array.isArray(freshness) ||
    typeof freshness !== "object"
  ) {
    throw new TypeError("Report freshness is invalid.");
  }
  const freshnessRecord = freshness as {
    readonly [key: string]: CanonicalReportValue;
  };
  const {
    currentAtPageRead: _currentAtPageRead,
    ...stableFreshness
  } = freshnessRecord;
  return { ...rest, freshness: stableFreshness };
}

export function semanticReportHash(
  report: Omit<InternalReportV01, "semanticReportHash"> | InternalReportV01
): string {
  return domainSeparatedReportHash(REPORT_HASH_DOMAIN, reportSemanticInput(report));
}

export function reportPageHash(pageContent: unknown): string {
  return domainSeparatedReportHash(REPORT_PAGE_HASH_DOMAIN, pageContent);
}

const REPORT_CAPABILITY_SET = new Set<ReportCapability>(REPORT_CAPABILITIES);
const REPORT_SOURCE_KIND_SET = new Set<ReportSourceKind>(REPORT_SOURCE_KINDS);

function assertReportKeys(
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

function uniqueSortedReportStrings(
  values: readonly string[],
  label: string,
  maximum: number
): readonly string[] {
  if (values.length > maximum) {
    throw new RangeError(`${label} exceeds its item bound.`);
  }
  for (const value of values) {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      Buffer.byteLength(value, "utf8") > 16 * 1024
    ) {
      throw new TypeError(`${label} contains an invalid value.`);
    }
  }
  return Object.freeze([...new Set(values)].sort(compareCodePoints));
}

function normalizeReportCapabilities(
  values: readonly ReportCapability[]
): readonly ReportCapability[] {
  const normalized = uniqueSortedReportStrings(
    values,
    "Report capabilities",
    128
  ) as readonly ReportCapability[];
  if (normalized.some((value) => !REPORT_CAPABILITY_SET.has(value))) {
    throw new TypeError("Report capabilities contain an unknown value.");
  }
  return normalized;
}

function normalizeReportFactValue<T extends ReportFact>(fact: T): T {
  assertReportKeys(fact, [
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
  ], "Report fact");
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
    throw new TypeError("Report fact qualification marker is invalid.");
  }
  return {
    ...fact,
    profileIds: uniqueSortedReportStrings(
      fact.profileIds,
      "Report fact profiles",
      64
    ),
    capabilityIds: normalizeReportCapabilities(fact.capabilityIds),
    controlIds: uniqueSortedReportStrings(
      fact.controlIds,
      "Report fact controls",
      8
    ),
    relatedIds: uniqueSortedReportStrings(
      fact.relatedIds,
      "Report fact relations",
      32
    ),
    evidenceIds: uniqueSortedReportStrings(
      fact.evidenceIds,
      "Report fact evidence",
      8
    ),
    reasonCodes: uniqueSortedReportStrings(
      fact.reasonCodes,
      "Report fact reasons",
      8
    ) as ReportFact["reasonCodes"]
  } as T;
}

function normalizeReportFacts<T extends ReportFact>(
  facts: readonly T[]
): readonly T[] {
  return normalizeSemanticCollection(
    facts.map(normalizeReportFactValue),
    (fact) => [
      "public-report-facts-v1",
      fact.factKind,
      fact.subjectId,
      fact.sourceKind,
      fact.certainty,
      fact.profileIds.join(","),
      fact.generationId,
      fact.capabilityIds.join(","),
      fact.controlIds.join(","),
      fact.evidenceIds.join(",")
    ]
  ) as readonly T[];
}

function normalizeCapabilityMatrix(
  values: readonly CapabilityResult[]
): readonly CapabilityResult[] {
  if (values.length > 128) {
    throw new RangeError("Report capability matrix exceeds its item bound.");
  }
  const map = new Map<ReportCapability, string>();
  const result: CapabilityResult[] = [];
  for (const value of values) {
    assertReportKeys(value, [
      "capabilityId",
      "support",
      "coverage",
      "reasonCode",
      "evidenceIds",
      "fresh",
      "unresolvedCount",
      "skippedUnknown",
      "truncated"
    ], "Report capability");
    if (!REPORT_CAPABILITY_SET.has(value.capabilityId)) {
      throw new TypeError("Report capability matrix has an unknown ID.");
    }
    const normalized = {
      ...value,
      evidenceIds: uniqueSortedReportStrings(
        value.evidenceIds,
        "Capability evidence",
        4
      )
    };
    const canonical = canonicalReportJson(normalized);
    const prior = map.get(value.capabilityId);
    if (prior !== undefined && prior !== canonical) {
      throw new TypeError(
        `Conflicting duplicate capability ID: ${value.capabilityId}.`
      );
    }
    if (prior === undefined) {
      map.set(value.capabilityId, canonical);
      result.push(normalized);
    }
  }
  return immutableCanonicalReportData(result.sort((left, right) =>
    compareCodePoints(left.capabilityId, right.capabilityId)
  )) as readonly CapabilityResult[];
}

function normalizeReportEvidence(
  values: readonly ReportEvidenceReference[]
): readonly ReportEvidenceReference[] {
  const wrapped = values.map((value) => ({
    ...(assertReportKeys(value, [
      "evidenceId",
      "sourceKind",
      "certainty",
      "profileIds",
      "generationId",
      "producerId"
    ], "Report evidence"), {}),
    ...value,
    profileIds: uniqueSortedReportStrings(
      value.profileIds,
      "Report evidence profiles",
      64
    ),
    stableId: value.evidenceId
  }));
  return normalizeSemanticCollection(wrapped, (value) => [
    "public-report-evidence-v1",
    value.sourceKind,
    value.evidenceId,
    value.certainty,
    value.profileIds.join(","),
    value.generationId,
    value.producerId
  ]).map(({ stableId: _stableId, ...value }) => value);
}

function normalizeReportDiagnostics(
  values: readonly ReportDiagnostic[]
): readonly ReportDiagnostic[] {
  const wrapped = values.map((value) => ({
    ...(assertReportKeys(value, [
      "diagnosticId",
      "code",
      "severity",
      "capabilityId",
      ...(value.subjectId === undefined ? [] : ["subjectId"]),
      "evidenceIds"
    ], "Report diagnostic"), {}),
    ...value,
    evidenceIds: uniqueSortedReportStrings(
      value.evidenceIds,
      "Report diagnostic evidence",
      4
    ),
    stableId: value.diagnosticId
  }));
  return normalizeSemanticCollection(wrapped, (value) => [
    "public-report-diagnostics-v1",
    value.severity,
    value.code,
    value.subjectId ?? "",
    value.capabilityId,
    value.evidenceIds.join(",")
  ]).map(({ stableId: _stableId, ...value }) => value);
}

function normalizeReportProducers(
  values: readonly ReportProducerVersion[]
): readonly ReportProducerVersion[] {
  if (values.length > 64) {
    throw new RangeError("Report producers exceed their item bound.");
  }
  const versions = new Map<string, string>();
  for (const value of values) {
    assertReportKeys(value, ["producerId", "version"], "Report producer");
    const prior = versions.get(value.producerId);
    if (prior !== undefined && prior !== value.version) {
      throw new TypeError("Conflicting duplicate report producer ID.");
    }
    versions.set(value.producerId, value.version);
  }
  return immutableCanonicalReportData(
    [...versions].map(([producerId, version]) => ({ producerId, version }))
      .sort((left, right) =>
        compareCodePoints(left.producerId, right.producerId)
      )
  ) as readonly ReportProducerVersion[];
}

function assertReportFactIdsDoNotConflict(
  collections: readonly (readonly ReportFact[])[]
): void {
  const facts = new Map<string, string>();
  for (const collection of collections) {
    for (const fact of collection) {
      const canonical = canonicalReportJson(fact);
      const prior = facts.get(fact.stableId);
      if (prior !== undefined) {
        throw new TypeError(
          prior === canonical
            ? `Duplicate stable ID across report sections: ${fact.stableId}.`
            : `Conflicting stable ID across report sections: ${fact.stableId}.`
        );
      }
      facts.set(fact.stableId, canonical);
    }
  }
}

export function finalizeInternalReport(
  input: Omit<InternalReportV01, "semanticReportHash">
): InternalReportV01 {
  canonicalReportData(input);
  assertReportKeys(input, [
    "schemaVersion",
    "reportKind",
    "subject",
    "request",
    "repository",
    "generation",
    "sourceKindsRepresented",
    "requestedCapabilities",
    "availableCapabilities",
    "requiredCapabilities",
    "capabilityMatrix",
    "capabilitySummary",
    "summary",
    "confirmedImpact",
    "possibleImpact",
    "unresolvedFrontier",
    "excludedFromCurrentResult",
    "securityControlReferences",
    "entryPointReferences",
    "testRelevanceReferences",
    "validationRecommendations",
    "diagnostics",
    "freshness",
    "truncation",
    "evidenceReferences",
    "producerVersions"
  ], "Report");
  assertReportKeys(input.subject, ["kind", "subjectId"], "Report subject");
  assertReportKeys(input.request, [
    "requestId",
    "semanticRequestHash",
    "policyVersion",
    "selectedBounds"
  ], "Report request");
  assertReportKeys(input.repository, [
    "projectId",
    "canonicalRootHash",
    "revision",
    "worktreeId",
    "overlayId",
    "stagedOverlayId",
    "unstagedOverlayId",
    "profiles",
    "analysisContextId"
  ], "Report repository");
  assertReportKeys(
    input.generation,
    input.generation.indexed
      ? [
        "indexed",
        "generationId",
        "generatedAt",
        "publishedAt",
        "selectedAsCurrentAtFirstPage"
      ]
      : ["indexed", "reasonCode"],
    "Report generation"
  );
  assertReportKeys(input.freshness, [
    "generationFresh",
    "evidenceFresh",
    "selectedAsCurrentAtFirstPage",
    "currentAtPageRead"
  ], "Report freshness");
  assertReportKeys(input.truncation, [
    "truncated",
    "reasonCodes",
    "affectedCapabilities"
  ], "Report truncation");
  const capabilityMatrix = normalizeCapabilityMatrix(input.capabilityMatrix);
  const confirmedImpact = normalizeReportFacts(input.confirmedImpact);
  const possibleImpact = normalizeReportFacts(input.possibleImpact);
  const unresolvedFrontier = normalizeReportFacts(input.unresolvedFrontier);
  const excludedFromCurrentResult = normalizeReportFacts(
    input.excludedFromCurrentResult
  );
  const securityControlReferences = normalizeReportFacts(
    input.securityControlReferences
  );
  const entryPointReferences = normalizeReportFacts(input.entryPointReferences);
  const testRelevanceReferences = normalizeReportFacts(
    input.testRelevanceReferences
  );
  const validationRecommendations = normalizeReportFacts(
    input.validationRecommendations
  );
  const factCollections = [
    confirmedImpact,
    possibleImpact,
    unresolvedFrontier,
    excludedFromCurrentResult,
    securityControlReferences,
    entryPointReferences,
    testRelevanceReferences,
    validationRecommendations
  ] as const;
  assertReportFactIdsDoNotConflict(factCollections);
  const diagnostics = normalizeReportDiagnostics(input.diagnostics);
  const evidenceReferences = normalizeReportEvidence(input.evidenceReferences);
  const producerVersions = normalizeReportProducers(input.producerVersions);
  const represented = new Set<ReportSourceKind>();
  for (const collection of factCollections) {
    collection.forEach((fact) => represented.add(fact.sourceKind));
  }
  evidenceReferences.forEach((evidence) =>
    represented.add(evidence.sourceKind)
  );
  if (
    input.sourceKindsRepresented.some((value) =>
      !REPORT_SOURCE_KIND_SET.has(value)
    )
  ) {
    throw new TypeError("Report contains an unknown source kind.");
  }
  const sourceKindsRepresented = Object.freeze(
    REPORT_SOURCE_KINDS.filter((value) => represented.has(value))
  );
  const supportCounts = {
    supported: capabilityMatrix.filter((value) =>
      value.support === "supported"
    ).length,
    partial: capabilityMatrix.filter((value) =>
      value.support === "partial"
    ).length,
    unsupported: capabilityMatrix.filter((value) =>
      value.support === "unsupported"
    ).length,
    notApplicable: capabilityMatrix.filter((value) =>
      value.support === "not_applicable"
    ).length,
    failed: capabilityMatrix.filter((value) =>
      value.support === "failed"
    ).length,
    complete: capabilityMatrix.filter((value) =>
      value.coverage === "complete"
    ).length,
    incomplete: capabilityMatrix.filter((value) =>
      value.coverage !== "complete"
    ).length
  };
  const summary = {
    confirmedImpact: confirmedImpact.length,
    possibleImpact: possibleImpact.length,
    unresolvedFrontier: unresolvedFrontier.length,
    excludedFromCurrentResult: excludedFromCurrentResult.length,
    securityControls: securityControlReferences.length,
    entryPoints: entryPointReferences.length,
    testRelevance: testRelevanceReferences.length,
    validationRecommendations: validationRecommendations.length,
    diagnostics: diagnostics.length,
    evidence: evidenceReferences.length
  };
  const normalized = {
    ...input,
    repository: {
      ...input.repository,
      profiles: uniqueSortedReportStrings(
        input.repository.profiles,
        "Report repository profiles",
        64
      )
    },
    sourceKindsRepresented,
    requestedCapabilities: normalizeReportCapabilities(
      input.requestedCapabilities
    ),
    availableCapabilities: normalizeReportCapabilities(
      input.availableCapabilities
    ),
    requiredCapabilities: normalizeReportCapabilities(
      input.requiredCapabilities
    ),
    capabilityMatrix,
    capabilitySummary: supportCounts,
    summary,
    confirmedImpact,
    possibleImpact,
    unresolvedFrontier,
    excludedFromCurrentResult,
    securityControlReferences,
    entryPointReferences,
    testRelevanceReferences,
    validationRecommendations,
    diagnostics,
    truncation: {
      ...input.truncation,
      reasonCodes: uniqueSortedReportStrings(
        input.truncation.reasonCodes,
        "Report truncation reasons",
        16
      ) as InternalReportV01["truncation"]["reasonCodes"],
      affectedCapabilities: normalizeReportCapabilities(
        input.truncation.affectedCapabilities
      )
    },
    evidenceReferences,
    producerVersions
  } satisfies Omit<InternalReportV01, "semanticReportHash">;
  const semanticHash = semanticReportHash(normalized);
  return immutableCanonicalReportData({
    ...normalized,
    semanticReportHash: semanticHash
  }) as InternalReportV01;
}
