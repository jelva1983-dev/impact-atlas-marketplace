import { createHash } from "node:crypto";

import {
  ARGUMENT_PREDECESSOR_TAXONOMY_VERSION,
  LEGACY_RELATION_DIAGNOSTIC_TAXONOMY_VERSION,
  POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION,
  POSTGRES_PREDECESSOR_TAXONOMY_VERSION,
  RELATION_DIAGNOSTIC_BOUNDS,
  RELATION_DIAGNOSTIC_BOUNDS_VERSION,
  RELATION_DIAGNOSTIC_COMPLETENESS_IMPACTS,
  RELATION_DIAGNOSTIC_EVENT_BOUNDS_STATES,
  RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION,
  RELATION_DIAGNOSTIC_LANGUAGE_FILE_FAMILIES,
  RELATION_DIAGNOSTIC_ORIGIN_CLASSES,
  RELATION_DIAGNOSTIC_PRIMARY_REASONS,
  RELATION_DIAGNOSTIC_PRODUCERS,
  RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
  RELATION_DIAGNOSTIC_REFERENCE_FAMILIES,
  RELATION_DIAGNOSTIC_RESOLUTION_OUTCOMES,
  RELATION_DIAGNOSTIC_SAFE_LOCATION_CLASSES,
  RELATION_DIAGNOSTIC_SCHEMA_VERSION,
  RELATION_DIAGNOSTIC_SUPPORTED_BOUNDARY_CLASSES,
  RELATION_DIAGNOSTIC_TAXONOMY_VERSION,
  type FinalizedRelationDiagnostics,
  type RelationDiagnosticAttempt,
  type RelationDiagnosticBinding,
  type RelationDiagnosticCountAdmission,
  type RelationDiagnosticCrossTab,
  type RelationDiagnosticCrossTabCell,
  type RelationDiagnosticCrossTabId,
  type RelationDiagnosticExemplar,
  type RelationDiagnosticFacets,
  type RelationDiagnosticPrimaryReason,
  type RelationDiagnosticPrimaryReasonTotal,
  type RelationDiagnosticProducerId,
  type RelationDiagnosticProducerTotal,
  type RelationDiagnosticSummary
} from "../domain/relation-diagnostics.js";

const DIGEST_DOMAIN = "impact-atlas.relation-diagnostics.aggregate.v1";
const LEGACY_RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION =
  "built-in-relation-producers-v5" as const;

export const RELATION_DIAGNOSTIC_GENERATION_PROVENANCE_KEY =
  `relation-diagnostics:${RELATION_DIAGNOSTIC_SCHEMA_VERSION}:` +
  `${RELATION_DIAGNOSTIC_TAXONOMY_VERSION}:` +
  `${RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION}:` +
  `${RELATION_DIAGNOSTIC_BOUNDS_VERSION}`;

export const RELATION_DIAGNOSTIC_DISABLED_GENERATION_PROVENANCE_KEY =
  `relation-diagnostics-disabled:${RELATION_DIAGNOSTIC_SCHEMA_VERSION}:` +
  `${RELATION_DIAGNOSTIC_TAXONOMY_VERSION}:` +
  `${RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION}:` +
  `${RELATION_DIAGNOSTIC_BOUNDS_VERSION}`;

export const RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY = Object.freeze({
  state: "diagnostics_disabled" as const,
  schemaVersion: RELATION_DIAGNOSTIC_SCHEMA_VERSION,
  taxonomyVersion: RELATION_DIAGNOSTIC_TAXONOMY_VERSION,
  producerSetVersion: RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
  boundsVersion: RELATION_DIAGNOSTIC_BOUNDS_VERSION
});

type FacetName =
  | "primaryReason"
  | "referenceFamily"
  | "originClass"
  | "languageFileFamily"
  | "supportedBoundaryClass"
  | "resolutionOutcome"
  | "completenessImpact"
  | "safeLocationClass";

interface ProducerDefinition {
  readonly id: string;
  readonly version: string;
}

interface CrossTabDefinition {
  readonly id: string;
  readonly facet: FacetName;
  readonly values: readonly string[];
}

interface RelationDiagnosticDefinition {
  readonly producers: readonly ProducerDefinition[];
  readonly primaryReasons: readonly string[];
  readonly crossTabs: readonly CrossTabDefinition[];
}

interface NormalizedAttempt {
  readonly producerId: string;
  readonly producerVersion: string;
  readonly primaryReason: string;
  readonly facets: RelationDiagnosticFacets;
}

interface ExemplarCandidate {
  readonly stratum: string;
  readonly stratumScore: string;
  readonly score: string;
  readonly canonical: string;
  readonly exemplar: RelationDiagnosticExemplar;
}

const CROSS_TABS: readonly CrossTabDefinition[] = Object.freeze([
  Object.freeze({
    id: "producer_by_primary_reason",
    facet: "primaryReason",
    values: RELATION_DIAGNOSTIC_PRIMARY_REASONS
  }),
  Object.freeze({
    id: "producer_by_reference_family",
    facet: "referenceFamily",
    values: RELATION_DIAGNOSTIC_REFERENCE_FAMILIES
  }),
  Object.freeze({
    id: "producer_by_origin_class",
    facet: "originClass",
    values: RELATION_DIAGNOSTIC_ORIGIN_CLASSES
  }),
  Object.freeze({
    id: "producer_by_language_file_family",
    facet: "languageFileFamily",
    values: RELATION_DIAGNOSTIC_LANGUAGE_FILE_FAMILIES
  }),
  Object.freeze({
    id: "producer_by_supported_boundary",
    facet: "supportedBoundaryClass",
    values: RELATION_DIAGNOSTIC_SUPPORTED_BOUNDARY_CLASSES
  }),
  Object.freeze({
    id: "producer_by_resolution_outcome",
    facet: "resolutionOutcome",
    values: RELATION_DIAGNOSTIC_RESOLUTION_OUTCOMES
  }),
  Object.freeze({
    id: "producer_by_completeness_impact",
    facet: "completenessImpact",
    values: RELATION_DIAGNOSTIC_COMPLETENESS_IMPACTS
  }),
  Object.freeze({
    id: "producer_by_safe_location",
    facet: "safeLocationClass",
    values: RELATION_DIAGNOSTIC_SAFE_LOCATION_CLASSES
  })
]);

const BUILT_IN_DEFINITION: RelationDiagnosticDefinition = Object.freeze({
  producers: RELATION_DIAGNOSTIC_PRODUCERS,
  primaryReasons: RELATION_DIAGNOSTIC_PRIMARY_REASONS,
  crossTabs: CROSS_TABS
});

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function safeAdd(left: number, right: number): number {
  if (
    !Number.isSafeInteger(left) || left < 0 ||
    !Number.isSafeInteger(right) || right < 0 ||
    left > Number.MAX_SAFE_INTEGER - right
  ) {
    throw new RangeError("Relation diagnostic count exceeds safe integer bounds.");
  }
  return left + right;
}

function assertExactKeys(
  value: object,
  expected: readonly string[],
  label: string
): void {
  const keys = Object.keys(value);
  const allowed = new Set(expected);
  if (keys.length !== expected.length || keys.some((key) => !allowed.has(key))) {
    throw new TypeError(`${label} has an invalid shape.`);
  }
}

function assertSafeBinding(binding: RelationDiagnosticBinding): void {
  assertExactKeys(
    binding,
    ["projectId", "worktreeId", "profiles", "generationId"],
    "Relation diagnostic binding"
  );
  if (
    typeof binding.projectId !== "string" || binding.projectId.length === 0 ||
    typeof binding.worktreeId !== "string" || binding.worktreeId.length === 0 ||
    typeof binding.generationId !== "string" || binding.generationId.length === 0 ||
    !Array.isArray(binding.profiles) || binding.profiles.length === 0 ||
    binding.profiles.some((profile) =>
      typeof profile !== "string" || profile.length === 0
    )
  ) {
    throw new TypeError("Relation diagnostic binding is invalid.");
  }
}

function assertDefinition(definition: RelationDiagnosticDefinition): void {
  if (
    definition.producers.length === 0 ||
    definition.producers.length > RELATION_DIAGNOSTIC_BOUNDS.maxProducers
  ) {
    throw new RangeError("Relation diagnostic producer registry exceeds its bound.");
  }
  if (
    definition.primaryReasons.length === 0 ||
    definition.primaryReasons.length >
      RELATION_DIAGNOSTIC_BOUNDS.maxPrimaryReasons
  ) {
    throw new RangeError("Relation diagnostic reason registry exceeds its bound.");
  }
  if (definition.crossTabs.length > RELATION_DIAGNOSTIC_BOUNDS.maxCrossTabs) {
    throw new RangeError("Relation diagnostic cross-tab registry exceeds its bound.");
  }
  const producers = new Set<string>();
  for (const producer of definition.producers) {
    if (
      !/^[a-z][a-z0-9_]{0,63}$/u.test(producer.id) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(producer.version) ||
      producers.has(producer.id)
    ) {
      throw new TypeError("Relation diagnostic producer registry is invalid.");
    }
    producers.add(producer.id);
  }
  const reasons = new Set<string>();
  for (const reason of definition.primaryReasons) {
    if (!/^[A-Z][A-Z0-9_]{0,95}$/u.test(reason) || reasons.has(reason)) {
      throw new TypeError("Relation diagnostic reason registry is invalid.");
    }
    reasons.add(reason);
  }
  const tabs = new Set<string>();
  for (const tab of definition.crossTabs) {
    if (
      !/^[a-z][a-z0-9_]{0,95}$/u.test(tab.id) ||
      tabs.has(tab.id) ||
      tab.values.length === 0 ||
      new Set(tab.values).size !== tab.values.length
    ) {
      throw new TypeError("Relation diagnostic cross-tab registry is invalid.");
    }
    tabs.add(tab.id);
  }
}

function framedHash(domain: string, value: string): string {
  const bytes = Buffer.from(value, "utf8");
  return createHash("sha256")
    .update(domain, "utf8")
    .update("\u0000", "utf8")
    .update(String(bytes.length), "ascii")
    .update("\u0000", "utf8")
    .update(bytes)
    .digest("hex");
}

function facetValue(
  attempt: NormalizedAttempt,
  facet: FacetName
): string {
  return facet === "primaryReason"
    ? attempt.primaryReason
    : attempt.facets[facet];
}

function canonicalExemplar(exemplar: RelationDiagnosticExemplar): string {
  return JSON.stringify({
    producerId: exemplar.producerId,
    producerVersion: exemplar.producerVersion,
    primaryReason: exemplar.primaryReason,
    referenceFamily: exemplar.referenceFamily,
    originClass: exemplar.originClass,
    languageFileFamily: exemplar.languageFileFamily,
    supportedBoundaryClass: exemplar.supportedBoundaryClass,
    resolutionOutcome: exemplar.resolutionOutcome,
    completenessImpact: exemplar.completenessImpact,
    safeLocationClass: exemplar.safeLocationClass,
    boundsState: exemplar.boundsState
  });
}

function versionedSemanticSummary(
  input: Omit<RelationDiagnosticSummary, "aggregateDigest" | "byteCount">
): string {
  return JSON.stringify(input);
}

function summaryWithStableByteCount(
  input: Omit<RelationDiagnosticSummary, "byteCount">
): { readonly summary: RelationDiagnosticSummary; readonly json: string } {
  let byteCount = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const summary = { ...input, byteCount } as RelationDiagnosticSummary;
    const json = JSON.stringify(summary);
    const measured = Buffer.byteLength(json, "utf8");
    if (measured === byteCount) {
      return { summary, json };
    }
    byteCount = measured;
  }
  throw new Error("Relation diagnostic byte count did not converge.");
}

function semanticSummaryFromFinalized(
  summary: RelationDiagnosticSummary
): Omit<RelationDiagnosticSummary, "aggregateDigest" | "byteCount"> {
  const {
    aggregateDigest: _aggregateDigest,
    byteCount: _byteCount,
    ...semantic
  } = summary;
  return semantic;
}

export function assertRelationDiagnosticSummaryByteLimit(
  byteCount: number
): void {
  if (!Number.isSafeInteger(byteCount) || byteCount < 0) {
    throw new TypeError("Relation diagnostic byte count is invalid.");
  }
  if (byteCount > RELATION_DIAGNOSTIC_BOUNDS.maxSummaryBytes) {
    throw new RangeError("Relation diagnostic summary exceeds 512 KiB.");
  }
}

function assertNonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function assertKnownValue(
  value: unknown,
  values: readonly string[],
  label: string
): string {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function isLegacyGeneratedTypesProducerVersion(
  producerId: unknown,
  producerVersion: unknown,
  currentVersion: string | undefined
): boolean {
  return producerId === "supabase_generated_database_types" &&
    (
      (producerVersion === "0.1.0" &&
        ["0.2.0", "0.3.0"].includes(currentVersion ?? "")) ||
      (producerVersion === "0.2.0" && currentVersion === "0.3.0")
    );
}

function normalizedPersistedSummary(
  value: unknown,
  expectedBinding?: RelationDiagnosticBinding,
  allowLegacyTaxonomy = false
): RelationDiagnosticSummary {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Stored relation diagnostics are invalid.");
  }
  const input = value as Record<string, unknown>;
  assertExactKeys(input, [
    "schemaVersion",
    "taxonomyVersion",
    "producerSetVersion",
    "boundsVersion",
    "exemplarSelectionVersion",
    "binding",
    "availability",
    "failureStatus",
    "totalAttempts",
    "producerTotals",
    "primaryReasonTotals",
    "crossTabs",
    "exemplars",
    "exemplarWithheldCount",
    "bounds",
    "aggregateDigest",
    "byteCount"
  ], "Stored relation diagnostics");
  const previousPostgresTaxonomy = allowLegacyTaxonomy &&
    input.taxonomyVersion === POSTGRES_PREDECESSOR_TAXONOMY_VERSION;
  const previousTaxonomy = allowLegacyTaxonomy &&
    input.taxonomyVersion === ARGUMENT_PREDECESSOR_TAXONOMY_VERSION;
  const legacyTaxonomy = allowLegacyTaxonomy &&
    input.taxonomyVersion === LEGACY_RELATION_DIAGNOSTIC_TAXONOMY_VERSION;
  const historicalTaxonomy = previousPostgresTaxonomy || previousTaxonomy || legacyTaxonomy;
  const legacyProducerSet = (previousTaxonomy || legacyTaxonomy) &&
    input.producerSetVersion === LEGACY_RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION;
  const matchingCurrentVersions = input.taxonomyVersion === RELATION_DIAGNOSTIC_TAXONOMY_VERSION &&
    input.producerSetVersion === RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION;
  const matchingHistoricalVersions = historicalTaxonomy &&
    (input.producerSetVersion === POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION || legacyProducerSet);
  if (
    input.schemaVersion !== RELATION_DIAGNOSTIC_SCHEMA_VERSION ||
    (!matchingCurrentVersions && !matchingHistoricalVersions) ||
    input.boundsVersion !== RELATION_DIAGNOSTIC_BOUNDS_VERSION ||
    input.exemplarSelectionVersion !==
      RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION ||
    input.availability !== "available" ||
    input.failureStatus !== "ok" ||
    typeof input.aggregateDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(input.aggregateDigest)
  ) {
    throw new TypeError("Stored relation diagnostics are invalid.");
  }
  const primaryReasons = RELATION_DIAGNOSTIC_PRIMARY_REASONS.filter(reason =>
    (!historicalTaxonomy || (reason !== "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED" &&
      reason !== "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED")) &&
    (!(previousTaxonomy || legacyTaxonomy) || reason !== "TS_CALL_ARGUMENT_TARGET_SET_OPEN") &&
    (!legacyTaxonomy || reason !== "TS_WASM_CALL_RUNTIME_DEPENDENT"));
  const validProducerVersion = (id: string, version: unknown) => {
    const expected = producerVersions.get(id);
    if (historicalTaxonomy && id === "postgresql_source_intent_reducer") return version === "1";
    if (previousTaxonomy && id === "typescript_graph_builder") return version === "3";
    if (legacyTaxonomy && id === "typescript_graph_builder") return version === "2";
    return expected !== undefined && (expected === version ||
      (historicalTaxonomy && isLegacyGeneratedTypesProducerVersion(id, version, expected)));
  };
  const binding = input.binding as RelationDiagnosticBinding;
  assertSafeBinding(binding);
  const normalizedBinding: RelationDiagnosticBinding = Object.freeze({
    projectId: binding.projectId,
    worktreeId: binding.worktreeId,
    profiles: Object.freeze([...new Set(binding.profiles)].sort(compareCodePoints)),
    generationId: binding.generationId
  });
  if (
    expectedBinding !== undefined &&
    (
      normalizedBinding.projectId !== expectedBinding.projectId ||
      normalizedBinding.worktreeId !== expectedBinding.worktreeId ||
      normalizedBinding.generationId !== expectedBinding.generationId ||
      JSON.stringify(normalizedBinding.profiles) !==
        JSON.stringify([...new Set(expectedBinding.profiles)].sort(compareCodePoints))
    )
  ) {
    throw new Error("Stored relation diagnostics do not match their generation binding.");
  }
  const totalAttempts = assertNonNegativeSafeInteger(
    input.totalAttempts,
    "Stored relation diagnostic total"
  );
  const producerVersions = new Map<string, string>(
    RELATION_DIAGNOSTIC_PRODUCERS.map((producer) => [
      producer.id,
      producer.version
    ])
  );
  if (!Array.isArray(input.producerTotals)) {
    throw new TypeError("Stored relation diagnostic producer totals are invalid.");
  }
  const producerIds = new Set<string>();
  const producerTotals = input.producerTotals.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TypeError("Stored relation diagnostic producer totals are invalid.");
    }
    assertExactKeys(
      item,
      ["producerId", "producerVersion", "count"],
      "Stored relation diagnostic producer total"
    );
    const row = item as Record<string, unknown>;
    if (
      typeof row.producerId !== "string" ||
      producerIds.has(row.producerId) ||
      !validProducerVersion(row.producerId, row.producerVersion)
    ) {
      throw new TypeError("Stored relation diagnostic producer totals are invalid.");
    }
    const count = assertNonNegativeSafeInteger(
      row.count,
      "Stored relation diagnostic producer count"
    );
    if (count === 0) {
      throw new TypeError("Stored relation diagnostic producer totals are invalid.");
    }
    producerIds.add(row.producerId);
    return {
      producerId: row.producerId as RelationDiagnosticProducerId,
      producerVersion: row.producerVersion as string,
      count
    };
  }).sort((left, right) => compareCodePoints(left.producerId, right.producerId));

  if (!Array.isArray(input.primaryReasonTotals)) {
    throw new TypeError("Stored relation diagnostic reason totals are invalid.");
  }
  const reasonIds = new Set<string>();
  const primaryReasonTotals = input.primaryReasonTotals.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TypeError("Stored relation diagnostic reason totals are invalid.");
    }
    assertExactKeys(
      item,
      ["primaryReason", "count"],
      "Stored relation diagnostic reason total"
    );
    const row = item as Record<string, unknown>;
    const primaryReason = assertKnownValue(
      row.primaryReason,
      primaryReasons,
      "Stored relation diagnostic primary reason"
    );
    if (reasonIds.has(primaryReason)) {
      throw new TypeError("Stored relation diagnostic reason totals are invalid.");
    }
    const count = assertNonNegativeSafeInteger(
      row.count,
      "Stored relation diagnostic reason count"
    );
    if (count === 0) {
      throw new TypeError("Stored relation diagnostic reason totals are invalid.");
    }
    reasonIds.add(primaryReason);
    return {
      primaryReason: primaryReason as RelationDiagnosticPrimaryReason,
      count
    };
  }).sort((left, right) =>
    compareCodePoints(left.primaryReason, right.primaryReason)
  );
  if (
    producerTotals.reduce((sum, item) => safeAdd(sum, item.count), 0) !==
      totalAttempts ||
    primaryReasonTotals.reduce((sum, item) => safeAdd(sum, item.count), 0) !==
      totalAttempts
  ) {
    throw new Error("Stored relation diagnostic global reconciliation failed.");
  }

  if (!Array.isArray(input.crossTabs) || input.crossTabs.length !== CROSS_TABS.length) {
    throw new TypeError("Stored relation diagnostic cross-tabs are invalid.");
  }
  const tabById = new Map(CROSS_TABS.map((tab) => [tab.id, tab]));
  const tabIds = new Set<string>();
  const crossTabs = input.crossTabs.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TypeError("Stored relation diagnostic cross-tabs are invalid.");
    }
    assertExactKeys(
      item,
      ["id", "denominator", "cells", "overflowCount", "total"],
      "Stored relation diagnostic cross-tab"
    );
    const row = item as Record<string, unknown>;
    if (
      typeof row.id !== "string" ||
      tabIds.has(row.id) ||
      row.denominator !== "total_attempts" ||
      !Array.isArray(row.cells)
    ) {
      throw new TypeError("Stored relation diagnostic cross-tabs are invalid.");
    }
    const definition = tabById.get(row.id);
    if (definition === undefined) {
      throw new TypeError("Stored relation diagnostic cross-tabs are invalid.");
    }
    tabIds.add(row.id);
    const cellIds = new Set<string>();
    const cells = row.cells.map((cell) => {
      if (typeof cell !== "object" || cell === null || Array.isArray(cell)) {
        throw new TypeError("Stored relation diagnostic cross-tab cells are invalid.");
      }
      assertExactKeys(
        cell,
        ["producerId", "value", "count"],
        "Stored relation diagnostic cross-tab cell"
      );
      const cellRow = cell as Record<string, unknown>;
      if (
        typeof cellRow.producerId !== "string" ||
        !producerVersions.has(cellRow.producerId) ||
        typeof cellRow.value !== "string" ||
        !(definition.facet === "primaryReason" ? (primaryReasons as readonly string[]) : definition.values)
          .includes(cellRow.value)
      ) {
        throw new TypeError("Stored relation diagnostic cross-tab cells are invalid.");
      }
      const cellId = `${cellRow.producerId}\u0000${cellRow.value}`;
      if (cellIds.has(cellId)) {
        throw new TypeError("Stored relation diagnostic cross-tab cells are invalid.");
      }
      cellIds.add(cellId);
      const count = assertNonNegativeSafeInteger(
        cellRow.count,
        "Stored relation diagnostic cross-tab count"
      );
      if (count === 0) {
        throw new TypeError("Stored relation diagnostic cross-tab cells are invalid.");
      }
      return {
        producerId: cellRow.producerId as RelationDiagnosticProducerId,
        value: cellRow.value,
        count
      };
    }).sort((left, right) =>
      compareCodePoints(left.producerId, right.producerId) ||
      compareCodePoints(left.value, right.value)
    );
    const overflowCount = assertNonNegativeSafeInteger(
      row.overflowCount,
      "Stored relation diagnostic cross-tab overflow"
    );
    const total = assertNonNegativeSafeInteger(
      row.total,
      "Stored relation diagnostic cross-tab total"
    );
    if (
      total !== totalAttempts ||
      cells.reduce((sum, cell) => safeAdd(sum, cell.count), overflowCount) !==
        total
    ) {
      throw new Error("Stored relation diagnostic cross-tab reconciliation failed.");
    }
    return {
      id: row.id as RelationDiagnosticCrossTabId,
      denominator: "total_attempts" as const,
      cells,
      overflowCount,
      total
    };
  }).sort((left, right) =>
    CROSS_TABS.findIndex((tab) => tab.id === left.id) -
    CROSS_TABS.findIndex((tab) => tab.id === right.id)
  );

  if (!Array.isArray(input.exemplars)) {
    throw new TypeError("Stored relation diagnostic exemplars are invalid.");
  }
  const exemplarIds = new Set<string>();
  const stratumCounts = new Map<string, number>();
  const exemplars = input.exemplars.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TypeError("Stored relation diagnostic exemplars are invalid.");
    }
    assertExactKeys(item, [
      "producerId",
      "producerVersion",
      "primaryReason",
      "referenceFamily",
      "originClass",
      "languageFileFamily",
      "supportedBoundaryClass",
      "resolutionOutcome",
      "completenessImpact",
      "safeLocationClass",
      "boundsState"
    ], "Stored relation diagnostic exemplar");
    const row = item as Record<string, unknown>;
    if (
      typeof row.producerId !== "string" ||
      !validProducerVersion(row.producerId, row.producerVersion)
    ) {
      throw new TypeError("Stored relation diagnostic exemplars are invalid.");
    }
    const primaryReason = assertKnownValue(
      row.primaryReason,
      primaryReasons,
      "Stored relation diagnostic exemplar reason"
    );
    const exemplar = {
      producerId: row.producerId as RelationDiagnosticProducerId,
      producerVersion: row.producerVersion as string,
      primaryReason: primaryReason as RelationDiagnosticPrimaryReason,
      referenceFamily: assertKnownValue(
        row.referenceFamily,
        RELATION_DIAGNOSTIC_REFERENCE_FAMILIES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["referenceFamily"],
      originClass: assertKnownValue(
        row.originClass,
        RELATION_DIAGNOSTIC_ORIGIN_CLASSES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["originClass"],
      languageFileFamily: assertKnownValue(
        row.languageFileFamily,
        RELATION_DIAGNOSTIC_LANGUAGE_FILE_FAMILIES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["languageFileFamily"],
      supportedBoundaryClass: assertKnownValue(
        row.supportedBoundaryClass,
        RELATION_DIAGNOSTIC_SUPPORTED_BOUNDARY_CLASSES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["supportedBoundaryClass"],
      resolutionOutcome: assertKnownValue(
        row.resolutionOutcome,
        RELATION_DIAGNOSTIC_RESOLUTION_OUTCOMES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["resolutionOutcome"],
      completenessImpact: assertKnownValue(
        row.completenessImpact,
        RELATION_DIAGNOSTIC_COMPLETENESS_IMPACTS,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["completenessImpact"],
      safeLocationClass: assertKnownValue(
        row.safeLocationClass,
        RELATION_DIAGNOSTIC_SAFE_LOCATION_CLASSES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["safeLocationClass"],
      boundsState: assertKnownValue(
        row.boundsState,
        RELATION_DIAGNOSTIC_EVENT_BOUNDS_STATES,
        "Stored relation diagnostic exemplar facet"
      ) as RelationDiagnosticExemplar["boundsState"]
    };
    const canonical = canonicalExemplar(exemplar);
    if (exemplarIds.has(canonical)) {
      throw new TypeError("Stored relation diagnostic exemplars are invalid.");
    }
    exemplarIds.add(canonical);
    const stratum = `${exemplar.producerId}\u0000${exemplar.primaryReason}`;
    const nextStratumCount = (stratumCounts.get(stratum) ?? 0) + 1;
    if (
      nextStratumCount >
        RELATION_DIAGNOSTIC_BOUNDS.maxExemplarsPerProducerReason
    ) {
      throw new RangeError("Stored relation diagnostic exemplar bound was exceeded.");
    }
    stratumCounts.set(stratum, nextStratumCount);
    return exemplar;
  });
  if (exemplars.length > RELATION_DIAGNOSTIC_BOUNDS.maxExemplars) {
    throw new RangeError("Stored relation diagnostic exemplar bound was exceeded.");
  }
  const exemplarWithheldCount = assertNonNegativeSafeInteger(
    input.exemplarWithheldCount,
    "Stored relation diagnostic exemplar withheld count"
  );
  if (
    totalAttempts < exemplars.length ||
    totalAttempts - exemplars.length !== exemplarWithheldCount
  ) {
    throw new Error("Stored relation diagnostic exemplar reconciliation failed.");
  }

  if (typeof input.bounds !== "object" || input.bounds === null || Array.isArray(input.bounds)) {
    throw new TypeError("Stored relation diagnostic bounds are invalid.");
  }
  assertExactKeys(input.bounds, [
    "state",
    "admittedCellCount",
    "crossTabOverflowCount",
    "exemplarCount",
    "exemplarWithheldCount"
  ], "Stored relation diagnostic bounds");
  const bounds = input.bounds as Record<string, unknown>;
  if (
    bounds.state !== "within_bounds" &&
    bounds.state !== "bounded" &&
    bounds.state !== "overflow"
  ) {
    throw new TypeError("Stored relation diagnostic bounds are invalid.");
  }
  const admittedCellCount = assertNonNegativeSafeInteger(
    bounds.admittedCellCount,
    "Stored relation diagnostic admitted cell count"
  );
  const crossTabOverflowCount = assertNonNegativeSafeInteger(
    bounds.crossTabOverflowCount,
    "Stored relation diagnostic cross-tab overflow count"
  );
  const expectedCellCount = producerTotals.length + primaryReasonTotals.length +
    crossTabs.reduce((sum, tab) => sum + tab.cells.length + 1, 0);
  const expectedCrossTabOverflow = crossTabs.reduce(
    (sum, tab) => safeAdd(sum, tab.overflowCount),
    0
  );
  if (
    admittedCellCount !== expectedCellCount ||
    admittedCellCount > RELATION_DIAGNOSTIC_BOUNDS.maxCells ||
    crossTabOverflowCount !== expectedCrossTabOverflow ||
    bounds.exemplarCount !== exemplars.length ||
    bounds.exemplarWithheldCount !== exemplarWithheldCount ||
    bounds.state !== (
      crossTabOverflowCount > 0
        ? "overflow"
        : exemplarWithheldCount > 0
          ? "bounded"
          : "within_bounds"
    )
  ) {
    throw new Error("Stored relation diagnostic bounds are inconsistent.");
  }

  const normalizedWithoutByteCount: Omit<RelationDiagnosticSummary, "byteCount"> = {
    schemaVersion: RELATION_DIAGNOSTIC_SCHEMA_VERSION,
    taxonomyVersion: input.taxonomyVersion as RelationDiagnosticSummary["taxonomyVersion"],
    producerSetVersion: input.producerSetVersion as RelationDiagnosticSummary["producerSetVersion"],
    boundsVersion: RELATION_DIAGNOSTIC_BOUNDS_VERSION,
    exemplarSelectionVersion: RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION,
    binding: normalizedBinding,
    availability: "available",
    failureStatus: "ok",
    totalAttempts,
    producerTotals,
    primaryReasonTotals,
    crossTabs,
    exemplars,
    exemplarWithheldCount,
    bounds: {
      state: bounds.state,
      admittedCellCount,
      crossTabOverflowCount,
      exemplarCount: exemplars.length,
      exemplarWithheldCount
    },
    aggregateDigest: input.aggregateDigest
  };
  const finalized = summaryWithStableByteCount(normalizedWithoutByteCount);
  if (finalized.summary.byteCount !== input.byteCount) {
    throw new Error("Stored relation diagnostic byte count is inconsistent.");
  }
  assertRelationDiagnosticSummaryByteLimit(finalized.summary.byteCount);
  const expectedDigest = framedHash(
    DIGEST_DOMAIN,
    versionedSemanticSummary(
      semanticSummaryFromFinalized(finalized.summary)
    )
  );
  if (expectedDigest !== input.aggregateDigest) {
    throw new Error("Stored relation diagnostic aggregate digest is inconsistent.");
  }
  if (legacyProducerSet) {
    const {
      aggregateDigest: _legacyDigest,
      byteCount: _legacyByteCount,
      ...legacySemantic
    } = finalized.summary;
    const predecessorSemantic = {
      ...legacySemantic,
      producerSetVersion: POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION
    };
    const aggregateDigest = framedHash(
      DIGEST_DOMAIN,
      versionedSemanticSummary(predecessorSemantic)
    );
    const current = summaryWithStableByteCount({
      ...predecessorSemantic,
      aggregateDigest
    });
    assertRelationDiagnosticSummaryByteLimit(current.summary.byteCount);
    return Object.freeze(current.summary);
  }
  return Object.freeze(finalized.summary);
}

export function validatePersistedRelationDiagnostics(
  value: unknown,
  expectedBinding?: RelationDiagnosticBinding,
  options?: { readonly allowLegacyTaxonomy: boolean }
): FinalizedRelationDiagnostics {
  const summary = normalizedPersistedSummary(value, expectedBinding, options?.allowLegacyTaxonomy);
  const canonicalJson = JSON.stringify(summary);
  return Object.freeze({
    summary,
    canonicalJson,
    aggregateDigest: summary.aggregateDigest,
    byteCount: summary.byteCount
  });
}

export class RelationDiagnosticAccumulator {
  readonly #definition: RelationDiagnosticDefinition;
  readonly #binding: RelationDiagnosticBinding;
  readonly #producerVersions: ReadonlyMap<string, string>;
  readonly #primaryReasonSet: ReadonlySet<string>;
  readonly #admittedCrossTabCells: ReadonlySet<string>;
  readonly #producerTotals = new Map<string, number>();
  readonly #primaryReasonTotals = new Map<string, number>();
  readonly #crossTabCells = new Map<string, number>();
  readonly #crossTabOverflow = new Map<string, number>();
  readonly #exemplarCandidates = new Map<string, ExemplarCandidate[]>();
  #totalAttempts = 0;
  #finalized: FinalizedRelationDiagnostics | undefined;

  private constructor(
    binding: RelationDiagnosticBinding,
    definition: RelationDiagnosticDefinition
  ) {
    assertSafeBinding(binding);
    assertDefinition(definition);
    this.#binding = Object.freeze({
      projectId: binding.projectId,
      worktreeId: binding.worktreeId,
      profiles: Object.freeze([...new Set(binding.profiles)].sort(compareCodePoints)),
      generationId: binding.generationId
    });
    this.#definition = definition;
    this.#producerVersions = new Map(
      definition.producers.map((producer) => [producer.id, producer.version])
    );
    this.#primaryReasonSet = new Set(definition.primaryReasons);
    const reservedMarginalCells =
      definition.producers.length + definition.primaryReasons.length;
    const reservedOverflowCells = definition.crossTabs.length;
    const crossTabCapacity = Math.max(
      0,
      RELATION_DIAGNOSTIC_BOUNDS.maxCells -
        reservedMarginalCells - reservedOverflowCells
    );
    const canonicalCells = definition.crossTabs.flatMap((tab) =>
      definition.producers.flatMap((producer) =>
        tab.values.map((value) => `${tab.id}\u0000${producer.id}\u0000${value}`)
      )
    ).sort(compareCodePoints);
    this.#admittedCrossTabCells = new Set(
      canonicalCells.slice(0, crossTabCapacity)
    );
  }

  static create(binding: RelationDiagnosticBinding): RelationDiagnosticAccumulator {
    return new RelationDiagnosticAccumulator(binding, BUILT_IN_DEFINITION);
  }

  /** @internal Explicitly bounded test fixture hook; not exported by core/index. */
  static createForDefinition(
    binding: RelationDiagnosticBinding,
    definition: RelationDiagnosticDefinition
  ): RelationDiagnosticAccumulator {
    return new RelationDiagnosticAccumulator(binding, definition);
  }

  get totalAttempts(): number {
    return this.#totalAttempts;
  }

  #assertMutable(): void {
    if (this.#finalized !== undefined) {
      throw new Error("Relation diagnostic accumulator is already finalized.");
    }
  }

  #normalizeAttempt(attempt: RelationDiagnosticAttempt): NormalizedAttempt {
    assertExactKeys(
      attempt,
      [
        "producerId",
        "producerVersion",
        "primaryReasons",
        "facets",
        "exemplarSafe"
      ],
      "Relation diagnostic attempt"
    );
    assertExactKeys(
      attempt.facets,
      [
        "referenceFamily",
        "originClass",
        "languageFileFamily",
        "supportedBoundaryClass",
        "resolutionOutcome",
        "completenessImpact",
        "safeLocationClass",
        "boundsState"
      ],
      "Relation diagnostic facets"
    );
    if (
      attempt.primaryReasons.length !== 1 ||
      !this.#primaryReasonSet.has(attempt.primaryReasons[0] ?? "")
    ) {
      throw new TypeError(
        "Relation diagnostic attempt must contain exactly one registered primary reason."
      );
    }
    const expectedVersion = this.#producerVersions.get(attempt.producerId);
    if (
      expectedVersion === undefined ||
      attempt.producerVersion !== expectedVersion
    ) {
      throw new TypeError("Relation diagnostic producer identity is invalid.");
    }
    const facetSets: readonly (readonly string[])[] = [
      RELATION_DIAGNOSTIC_REFERENCE_FAMILIES,
      RELATION_DIAGNOSTIC_ORIGIN_CLASSES,
      RELATION_DIAGNOSTIC_LANGUAGE_FILE_FAMILIES,
      RELATION_DIAGNOSTIC_SUPPORTED_BOUNDARY_CLASSES,
      RELATION_DIAGNOSTIC_RESOLUTION_OUTCOMES,
      RELATION_DIAGNOSTIC_COMPLETENESS_IMPACTS,
      RELATION_DIAGNOSTIC_SAFE_LOCATION_CLASSES,
      RELATION_DIAGNOSTIC_EVENT_BOUNDS_STATES
    ];
    const facetValues = [
      attempt.facets.referenceFamily,
      attempt.facets.originClass,
      attempt.facets.languageFileFamily,
      attempt.facets.supportedBoundaryClass,
      attempt.facets.resolutionOutcome,
      attempt.facets.completenessImpact,
      attempt.facets.safeLocationClass,
      attempt.facets.boundsState
    ];
    if (
      typeof attempt.exemplarSafe !== "boolean" ||
      facetValues.some((value, index) =>
        !facetSets[index]?.includes(value)
      )
    ) {
      throw new TypeError("Relation diagnostic attempt contains an invalid facet.");
    }
    return {
      producerId: attempt.producerId,
      producerVersion: attempt.producerVersion,
      primaryReason: attempt.primaryReasons[0]!,
      facets: attempt.facets
    };
  }

  #admitNormalized(attempt: NormalizedAttempt, count: number): void {
    this.#totalAttempts = safeAdd(this.#totalAttempts, count);
    this.#producerTotals.set(
      attempt.producerId,
      safeAdd(this.#producerTotals.get(attempt.producerId) ?? 0, count)
    );
    this.#primaryReasonTotals.set(
      attempt.primaryReason,
      safeAdd(this.#primaryReasonTotals.get(attempt.primaryReason) ?? 0, count)
    );
    for (const tab of this.#definition.crossTabs) {
      const value = facetValue(attempt, tab.facet);
      const cellKey = `${tab.id}\u0000${attempt.producerId}\u0000${value}`;
      if (this.#admittedCrossTabCells.has(cellKey)) {
        this.#crossTabCells.set(
          cellKey,
          safeAdd(this.#crossTabCells.get(cellKey) ?? 0, count)
        );
      } else {
        this.#crossTabOverflow.set(
          tab.id,
          safeAdd(this.#crossTabOverflow.get(tab.id) ?? 0, count)
        );
      }
    }
  }

  #considerExemplar(attempt: NormalizedAttempt): void {
    const exemplar: RelationDiagnosticExemplar = {
      producerId: attempt.producerId as RelationDiagnosticProducerId,
      producerVersion: attempt.producerVersion,
      primaryReason: attempt.primaryReason as RelationDiagnosticPrimaryReason,
      referenceFamily: attempt.facets.referenceFamily,
      originClass: attempt.facets.originClass,
      languageFileFamily: attempt.facets.languageFileFamily,
      supportedBoundaryClass: attempt.facets.supportedBoundaryClass,
      resolutionOutcome: attempt.facets.resolutionOutcome,
      completenessImpact: attempt.facets.completenessImpact,
      safeLocationClass: attempt.facets.safeLocationClass,
      boundsState: attempt.facets.boundsState
    };
    const canonical = canonicalExemplar(exemplar);
    const stratum = `${attempt.producerId}\u0000${attempt.primaryReason}`;
    const candidate: ExemplarCandidate = {
      stratum,
      stratumScore: framedHash(
        `${DIGEST_DOMAIN}.stratum.${RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION}`,
        stratum
      ),
      score: framedHash(
        `${DIGEST_DOMAIN}.candidate.${RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION}`,
        canonical
      ),
      canonical,
      exemplar
    };
    const current = this.#exemplarCandidates.get(stratum) ?? [];
    if (current.some((item) => item.canonical === canonical)) {
      return;
    }
    this.#exemplarCandidates.set(
      stratum,
      [...current, candidate]
        .sort((left, right) =>
          compareCodePoints(left.score, right.score) ||
          compareCodePoints(left.canonical, right.canonical)
        )
        .slice(0, RELATION_DIAGNOSTIC_BOUNDS.maxExemplarsPerProducerReason)
    );
  }

  admit(attempt: RelationDiagnosticAttempt): void {
    this.#assertMutable();
    const normalized = this.#normalizeAttempt(attempt);
    this.#admitNormalized(normalized, 1);
    if (attempt.exemplarSafe) {
      this.#considerExemplar(normalized);
    }
  }

  admitCount(admission: RelationDiagnosticCountAdmission): void {
    this.#assertMutable();
    assertExactKeys(
      admission,
      ["producerId", "producerVersion", "primaryReason", "count", "facets"],
      "Relation diagnostic count admission"
    );
    if (
      !Number.isSafeInteger(admission.count) ||
      admission.count <= 0
    ) {
      throw new TypeError("Relation diagnostic count admission is invalid.");
    }
    const normalized = this.#normalizeAttempt({
      producerId: admission.producerId,
      producerVersion: admission.producerVersion,
      primaryReasons: [admission.primaryReason],
      facets: admission.facets,
      exemplarSafe: false
    });
    this.#admitNormalized(normalized, admission.count);
  }

  #selectedExemplars(): readonly RelationDiagnosticExemplar[] {
    const ranked = [...this.#exemplarCandidates.values()].flatMap((items) =>
      items.map((item, rank) => ({ item, rank }))
    ).sort((left, right) =>
      left.rank - right.rank ||
      compareCodePoints(left.item.stratumScore, right.item.stratumScore) ||
      compareCodePoints(left.item.score, right.item.score) ||
      compareCodePoints(left.item.canonical, right.item.canonical)
    ).slice(0, RELATION_DIAGNOSTIC_BOUNDS.maxExemplars);
    return Object.freeze(ranked.map(({ item }) => Object.freeze(item.exemplar)));
  }

  #producerTotalRows(): readonly RelationDiagnosticProducerTotal[] {
    return Object.freeze([...this.#producerTotals].map(([producerId, count]) => ({
      producerId: producerId as RelationDiagnosticProducerId,
      producerVersion: this.#producerVersions.get(producerId)!,
      count
    })).sort((left, right) => compareCodePoints(left.producerId, right.producerId)));
  }

  #reasonTotalRows(): readonly RelationDiagnosticPrimaryReasonTotal[] {
    return Object.freeze([...this.#primaryReasonTotals].map(
      ([primaryReason, count]) => ({
        primaryReason: primaryReason as RelationDiagnosticPrimaryReason,
        count
      })
    ).sort((left, right) =>
      compareCodePoints(left.primaryReason, right.primaryReason)
    ));
  }

  #crossTabRows(): readonly RelationDiagnosticCrossTab[] {
    return Object.freeze(this.#definition.crossTabs.map((tab) => {
      const prefix = `${tab.id}\u0000`;
      const cells: RelationDiagnosticCrossTabCell[] = [...this.#crossTabCells]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, count]) => {
          const [, producerId, value] = key.split("\u0000");
          return {
            producerId: producerId as RelationDiagnosticProducerId,
            value: value!,
            count
          };
        })
        .sort((left, right) =>
          compareCodePoints(left.producerId, right.producerId) ||
          compareCodePoints(left.value, right.value)
        );
      const overflowCount = this.#crossTabOverflow.get(tab.id) ?? 0;
      const total = cells.reduce(
        (sum, cell) => safeAdd(sum, cell.count),
        overflowCount
      );
      if (total !== this.#totalAttempts) {
        throw new Error("Relation diagnostic cross-tab reconciliation failed.");
      }
      return Object.freeze({
        id: tab.id as RelationDiagnosticCrossTabId,
        denominator: "total_attempts" as const,
        cells: Object.freeze(cells),
        overflowCount,
        total
      });
    }));
  }

  finalize(): FinalizedRelationDiagnostics {
    if (this.#finalized !== undefined) {
      return this.#finalized;
    }
    const producerTotals = this.#producerTotalRows();
    const primaryReasonTotals = this.#reasonTotalRows();
    const producerSum = producerTotals.reduce(
      (sum, item) => safeAdd(sum, item.count),
      0
    );
    const reasonSum = primaryReasonTotals.reduce(
      (sum, item) => safeAdd(sum, item.count),
      0
    );
    if (producerSum !== this.#totalAttempts || reasonSum !== this.#totalAttempts) {
      throw new Error("Relation diagnostic global reconciliation failed.");
    }
    const crossTabs = this.#crossTabRows();
    const exemplars = this.#selectedExemplars();
    const exemplarWithheldCount = this.#totalAttempts - exemplars.length;
    const crossTabOverflowCount = crossTabs.reduce(
      (sum, tab) => safeAdd(sum, tab.overflowCount),
      0
    );
    const admittedCellCount =
      producerTotals.length +
      primaryReasonTotals.length +
      crossTabs.reduce((sum, tab) => sum + tab.cells.length + 1, 0);
    if (admittedCellCount > RELATION_DIAGNOSTIC_BOUNDS.maxCells) {
      throw new Error("Relation diagnostic admitted cell bound was exceeded.");
    }
    const boundsState = crossTabOverflowCount > 0
      ? "overflow" as const
      : exemplarWithheldCount > 0
        ? "bounded" as const
        : "within_bounds" as const;
    const semantic = Object.freeze({
      schemaVersion: RELATION_DIAGNOSTIC_SCHEMA_VERSION,
      taxonomyVersion: RELATION_DIAGNOSTIC_TAXONOMY_VERSION,
      producerSetVersion: RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
      boundsVersion: RELATION_DIAGNOSTIC_BOUNDS_VERSION,
      exemplarSelectionVersion:
        RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION,
      binding: this.#binding,
      availability: "available" as const,
      failureStatus: "ok" as const,
      totalAttempts: this.#totalAttempts,
      producerTotals,
      primaryReasonTotals,
      crossTabs,
      exemplars,
      exemplarWithheldCount,
      bounds: Object.freeze({
        state: boundsState,
        admittedCellCount,
        crossTabOverflowCount,
        exemplarCount: exemplars.length,
        exemplarWithheldCount
      })
    });
    const aggregateDigest = framedHash(
      DIGEST_DOMAIN,
      versionedSemanticSummary(semantic)
    );
    const finalized = summaryWithStableByteCount({
      ...semantic,
      aggregateDigest
    });
    assertRelationDiagnosticSummaryByteLimit(finalized.summary.byteCount);
    this.#finalized = Object.freeze({
      summary: Object.freeze(finalized.summary),
      canonicalJson: finalized.json,
      aggregateDigest,
      byteCount: finalized.summary.byteCount
    });
    return this.#finalized;
  }
}

export function createRelationDiagnosticAccumulator(
  binding: RelationDiagnosticBinding
): RelationDiagnosticAccumulator {
  return RelationDiagnosticAccumulator.create(binding);
}

export const RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS:
  RelationDiagnosticFacets = Object.freeze({
    referenceFamily: "unattributed",
    originClass: "unattributed",
    languageFileFamily: "unattributed",
    supportedBoundaryClass: "unattributed",
    resolutionOutcome: "unattributed",
    completenessImpact: "unattributed",
    safeLocationClass: "unattributed",
    boundsState: "unattributed"
  });
