export const RELATION_DIAGNOSTIC_SCHEMA_VERSION = "1" as const;
export const RELATION_DIAGNOSTIC_TAXONOMY_VERSION = "mechanical-relation-taxonomy-v7" as const;
export const POSTGRES_PREDECESSOR_TAXONOMY_VERSION = "mechanical-relation-taxonomy-v6" as const;
export const ARGUMENT_PREDECESSOR_TAXONOMY_VERSION = "mechanical-relation-taxonomy-v5" as const;
export const LEGACY_RELATION_DIAGNOSTIC_TAXONOMY_VERSION =
  "mechanical-relation-taxonomy-v4" as const;
export const RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION =
  "built-in-relation-producers-v7" as const;
export const POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION =
  "built-in-relation-producers-v6" as const;
type RelationDiagnosticTaxonomyVersion = typeof RELATION_DIAGNOSTIC_TAXONOMY_VERSION |
  typeof POSTGRES_PREDECESSOR_TAXONOMY_VERSION | typeof ARGUMENT_PREDECESSOR_TAXONOMY_VERSION |
  typeof LEGACY_RELATION_DIAGNOSTIC_TAXONOMY_VERSION;
type RelationDiagnosticProducerSetVersion = typeof RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION |
  typeof POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION;
export const RELATION_DIAGNOSTIC_BOUNDS_VERSION = "adr-0007-v1" as const;
export const RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION =
  "deterministic-stratified-minhash-v1" as const;

export const RELATION_DIAGNOSTIC_BOUNDS = Object.freeze({
  maxProducers: 32,
  maxPrimaryReasons: 64,
  maxCells: 2_048,
  maxCrossTabs: 8,
  maxExemplarsPerProducerReason: 4,
  maxExemplars: 256,
  maxSummaryBytes: 512 * 1_024
});

// Diagnostic counters keep their identity when an extractor adds graph evidence.
export const GENERATED_TYPES_DIAGNOSTIC_PRODUCER =
  Object.freeze({ id: "supabase_generated_database_types", version: "0.3.0" } as const);

export const RELATION_DIAGNOSTIC_PRODUCERS = Object.freeze([
  Object.freeze({ id: "typescript_extractor", version: "2" }),
  Object.freeze({ id: "typescript_graph_builder", version: "4" }),
  Object.freeze({ id: "database_catalog_graph", version: "3" }),
  Object.freeze({ id: "application_query_linker", version: "2" }),
  Object.freeze({ id: "supabase_application_database", version: "3" }),
  GENERATED_TYPES_DIAGNOSTIC_PRODUCER,
  Object.freeze({ id: "nextjs_route_action_test", version: "2" }),
  Object.freeze({ id: "postgresql_source_intent_reducer", version: "2" })
] as const);

export type RelationDiagnosticProducerId =
  (typeof RELATION_DIAGNOSTIC_PRODUCERS)[number]["id"];

export const RELATION_DIAGNOSTIC_PRIMARY_REASONS = Object.freeze([
  "UNATTRIBUTED",
  "TS_CALL_TARGET_ABSENT",
  "TS_CALL_ARGUMENT_TARGET_SET_OPEN",
  "TS_WASM_CALL_RUNTIME_DEPENDENT",
  "TS_CALL_CALLER_AND_TARGET_ABSENT",
  "TS_CALL_CALLER_ABSENT",
  "TS_IMPORT_BINDING_EXPORT_ABSENT",
  "TS_REEXPORT_REQUESTED_EXPORT_ABSENT",
  "TS_IMPORT_TARGET_UNRESOLVED",
  "TS_LOCAL_EXPORT_SYMBOL_ABSENT",
  "TS_REEXPORT_TARGET_EXPORT_MAP_UNAVAILABLE",
  "TS_EXTRACT_IMPORT_SPECIFIER_NONLITERAL",
  "TS_EXTRACT_EXPORT_TARGET_NONLITERAL",
  "TS_EXTRACT_DYNAMIC_IMPORT_ARGUMENT_NONLITERAL",
  "TS_EXTRACT_REQUIRE_ARGUMENT_NONLITERAL",
  "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED",
  "TS_EXTRACT_NEW_CALLEE_UNSUPPORTED",
  "TS_EXTRACT_COMMONJS_EXPORT_ASSIGNMENT",
  "DB_REFERENCE_TARGET_ABSENT",
  "DB_REFERENCE_RELATION_UNSUPPORTED",
  "DB_REFERENCE_TARGET_AND_RELATION_UNSUPPORTED",
  "AQ_STATIC_SOURCE_ENTITY_ABSENT",
  "AQ_PROFILE_ABSENT",
  "AQ_POLICY_BINDING_ABSENT",
  "AQ_ANALYSIS_STATUS_UNSUPPORTED",
  "AQ_DATABASE_INDEX_TRUNCATED",
  "AQ_LINK_BUDGET_EXHAUSTED",
  "AQ_TARGET_MATCH_ABSENT",
  "AQ_TARGET_EVIDENCE_NOT_CURRENT",
  "AQ_DYNAMIC_TEMPLATE_SUBSTITUTION",
  "AQ_DYNAMIC_CONCATENATION",
  "AQ_DYNAMIC_NONLITERAL",
  "AQ_MISSING_ARGUMENT",
  "AQ_SQL_TOO_LARGE",
  "AQ_MALFORMED_SQL",
  "SUPABASE_ANALYSIS_IDENTITY_MISMATCH",
  "SUPABASE_PROFILE_ABSENT",
  "SUPABASE_TARGET_SET_EMPTY",
  "SUPABASE_CATALOG_TARGET_ABSENT",
  "SUPABASE_REFERENCE_CONFIDENCE_UNKNOWN",
  "SUPABASE_REFERENCE_CONFIDENCE_MAY",
  "SUPABASE_STATIC_TARGET_UNRESOLVED",
  "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED",
  "NEXT_RESULT_IDENTITY_MISMATCH",
  "NEXT_ROUTE_SOURCE_ABSENT",
  "NEXT_ROUTE_PROFILE_ABSENT",
  "NEXT_ACTION_SOURCE_ABSENT",
  "NEXT_ACTION_PROFILE_ABSENT",
  "NEXT_SUPABASE_ENTRY_ABSENT",
  "NEXT_SUPABASE_PROFILE_ABSENT",
  "NEXT_SUPABASE_QUERY_ABSENT",
  "NEXT_SUPABASE_CONFIDENCE_NOT_CONFIRMED",
  "NEXT_TEST_ENTRY_ABSENT",
  "NEXT_TEST_ENTITY_ABSENT",
  "NEXT_TEST_PROFILE_ABSENT",
  "PG_SOURCE_COLUMN_PARENT_TABLE_ABSENT",
  "PG_SOURCE_CONSTRAINT_PARENT_TABLE_ABSENT",
  "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED",
  "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED",
  "PG_SOURCE_INDEX_PARENT_TABLE_ABSENT",
  "PG_SOURCE_TRIGGER_PARENT_TABLE_ABSENT",
  "PG_SOURCE_OWNERSHIP_TARGET_ABSENT",
  "PG_SOURCE_RLS_TABLE_ABSENT",
  "PG_SOURCE_POLICY_TABLE_ABSENT"
] as const);

export type RelationDiagnosticPrimaryReason =
  (typeof RELATION_DIAGNOSTIC_PRIMARY_REASONS)[number];

export const RELATION_DIAGNOSTIC_REFERENCE_FAMILIES = Object.freeze([
  "call",
  "import",
  "export",
  "re_export",
  "extraction",
  "database_reference",
  "application_query",
  "framework_link",
  "unattributed"
] as const);
export type RelationDiagnosticReferenceFamily =
  (typeof RELATION_DIAGNOSTIC_REFERENCE_FAMILIES)[number];

export const RELATION_DIAGNOSTIC_ORIGIN_CLASSES = Object.freeze([
  "workspace_input",
  "dependency_input",
  "generated_input",
  "external_input",
  "unknown_origin",
  "unattributed"
] as const);
export type RelationDiagnosticOriginClass =
  (typeof RELATION_DIAGNOSTIC_ORIGIN_CLASSES)[number];

export const RELATION_DIAGNOSTIC_LANGUAGE_FILE_FAMILIES = Object.freeze([
  "typescript_javascript",
  "sql",
  "configuration",
  "other",
  "unattributed"
] as const);
export type RelationDiagnosticLanguageFileFamily =
  (typeof RELATION_DIAGNOSTIC_LANGUAGE_FILE_FAMILIES)[number];

export const RELATION_DIAGNOSTIC_SUPPORTED_BOUNDARY_CLASSES = Object.freeze([
  "declared_supported",
  "declared_partial",
  "declared_unsupported",
  "boundary_unknown",
  "unattributed"
] as const);
export type RelationDiagnosticSupportedBoundaryClass =
  (typeof RELATION_DIAGNOSTIC_SUPPORTED_BOUNDARY_CLASSES)[number];

export const RELATION_DIAGNOSTIC_RESOLUTION_OUTCOMES = Object.freeze([
  "target_absent",
  "source_absent",
  "source_and_target_absent",
  "symbol_absent",
  "export_map_absent",
  "requested_export_absent",
  "unresolved",
  "unattributed"
] as const);
export type RelationDiagnosticResolutionOutcome =
  (typeof RELATION_DIAGNOSTIC_RESOLUTION_OUTCOMES)[number];

export const RELATION_DIAGNOSTIC_COMPLETENESS_IMPACTS = Object.freeze([
  "blocks_complete",
  "preserves_existing_incomplete",
  "no_additional_impact",
  "unattributed"
] as const);
export type RelationDiagnosticCompletenessImpact =
  (typeof RELATION_DIAGNOSTIC_COMPLETENESS_IMPACTS)[number];

export const RELATION_DIAGNOSTIC_SAFE_LOCATION_CLASSES = Object.freeze([
  "file",
  "declaration",
  "import_site",
  "export_site",
  "re_export_site",
  "call_site",
  "database_object",
  "framework_entry",
  "location_unknown",
  "unattributed"
] as const);
export type RelationDiagnosticSafeLocationClass =
  (typeof RELATION_DIAGNOSTIC_SAFE_LOCATION_CLASSES)[number];

export const RELATION_DIAGNOSTIC_EVENT_BOUNDS_STATES = Object.freeze([
  "within_bounds",
  "producer_bounded",
  "analysis_truncated",
  "unattributed"
] as const);
export type RelationDiagnosticEventBoundsState =
  (typeof RELATION_DIAGNOSTIC_EVENT_BOUNDS_STATES)[number];

export interface RelationDiagnosticFacets {
  readonly referenceFamily: RelationDiagnosticReferenceFamily;
  readonly originClass: RelationDiagnosticOriginClass;
  readonly languageFileFamily: RelationDiagnosticLanguageFileFamily;
  readonly supportedBoundaryClass: RelationDiagnosticSupportedBoundaryClass;
  readonly resolutionOutcome: RelationDiagnosticResolutionOutcome;
  readonly completenessImpact: RelationDiagnosticCompletenessImpact;
  readonly safeLocationClass: RelationDiagnosticSafeLocationClass;
  readonly boundsState: RelationDiagnosticEventBoundsState;
}

export interface RelationDiagnosticAttempt {
  readonly producerId: RelationDiagnosticProducerId;
  readonly producerVersion: string;
  readonly primaryReasons: readonly RelationDiagnosticPrimaryReason[];
  readonly facets: RelationDiagnosticFacets;
  readonly exemplarSafe: boolean;
}

export interface RelationDiagnosticCountAdmission {
  readonly producerId: RelationDiagnosticProducerId;
  readonly producerVersion: string;
  readonly primaryReason: RelationDiagnosticPrimaryReason;
  readonly count: number;
  readonly facets: RelationDiagnosticFacets;
}

export interface RelationDiagnosticAggregate {
  readonly primaryReason: RelationDiagnosticPrimaryReason;
  readonly count: number;
  readonly facets: RelationDiagnosticFacets;
}

export interface RelationDiagnosticBinding {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly profiles: readonly string[];
  readonly generationId: string;
}

export interface RelationDiagnosticProducerTotal {
  readonly producerId: RelationDiagnosticProducerId;
  readonly producerVersion: string;
  readonly count: number;
}

export interface RelationDiagnosticPrimaryReasonTotal {
  readonly primaryReason: RelationDiagnosticPrimaryReason;
  readonly count: number;
}

export type RelationDiagnosticCrossTabId =
  | "producer_by_primary_reason"
  | "producer_by_reference_family"
  | "producer_by_origin_class"
  | "producer_by_language_file_family"
  | "producer_by_supported_boundary"
  | "producer_by_resolution_outcome"
  | "producer_by_completeness_impact"
  | "producer_by_safe_location";

export interface RelationDiagnosticCrossTabCell {
  readonly producerId: RelationDiagnosticProducerId;
  readonly value: string;
  readonly count: number;
}

export interface RelationDiagnosticCrossTab {
  readonly id: RelationDiagnosticCrossTabId;
  readonly denominator: "total_attempts";
  readonly cells: readonly RelationDiagnosticCrossTabCell[];
  readonly overflowCount: number;
  readonly total: number;
}

export interface RelationDiagnosticExemplar extends RelationDiagnosticFacets {
  readonly producerId: RelationDiagnosticProducerId;
  readonly producerVersion: string;
  readonly primaryReason: RelationDiagnosticPrimaryReason;
}

export interface RelationDiagnosticSummary {
  readonly schemaVersion: typeof RELATION_DIAGNOSTIC_SCHEMA_VERSION;
  readonly taxonomyVersion: RelationDiagnosticTaxonomyVersion;
  readonly producerSetVersion: RelationDiagnosticProducerSetVersion;
  readonly boundsVersion: typeof RELATION_DIAGNOSTIC_BOUNDS_VERSION;
  readonly exemplarSelectionVersion:
    typeof RELATION_DIAGNOSTIC_EXEMPLAR_SELECTION_VERSION;
  readonly binding: RelationDiagnosticBinding;
  readonly availability: "available";
  readonly failureStatus: "ok";
  readonly totalAttempts: number;
  readonly producerTotals: readonly RelationDiagnosticProducerTotal[];
  readonly primaryReasonTotals:
    readonly RelationDiagnosticPrimaryReasonTotal[];
  readonly crossTabs: readonly RelationDiagnosticCrossTab[];
  readonly exemplars: readonly RelationDiagnosticExemplar[];
  readonly exemplarWithheldCount: number;
  readonly bounds: {
    readonly state: "within_bounds" | "bounded" | "overflow";
    readonly admittedCellCount: number;
    readonly crossTabOverflowCount: number;
    readonly exemplarCount: number;
    readonly exemplarWithheldCount: number;
  };
  readonly aggregateDigest: string;
  readonly byteCount: number;
}

export interface FinalizedRelationDiagnostics {
  readonly summary: RelationDiagnosticSummary;
  readonly canonicalJson: string;
  readonly aggregateDigest: string;
  readonly byteCount: number;
}

export type RelationDiagnosticAvailability =
  | {
      readonly state: "available";
      readonly summary: RelationDiagnosticSummary;
    }
  | { readonly state: "diagnostics_not_available_legacy" }
  | {
      readonly state: "diagnostics_disabled";
      readonly schemaVersion: typeof RELATION_DIAGNOSTIC_SCHEMA_VERSION;
      readonly taxonomyVersion: RelationDiagnosticTaxonomyVersion;
      readonly producerSetVersion: RelationDiagnosticProducerSetVersion;
      readonly boundsVersion: typeof RELATION_DIAGNOSTIC_BOUNDS_VERSION;
    }
  | {
      readonly state: "failed";
      readonly reason: "invalid" | "corrupt" | "oversized" | "mismatch";
    };

export const APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_SCHEMA_VERSION =
  "1" as const;

export const APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_IDENTITIES =
  Object.freeze([
    Object.freeze({
      code: "SUPABASE_DYNAMIC_DATABASE_TARGET",
      graphReason: "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED"
    }),
    Object.freeze({
      code: "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED",
      graphReason: "SUPABASE_STATIC_TARGET_UNRESOLVED"
    })
  ] as const);

export type ApplicationDatabaseReferenceDiagnosticCode =
  (typeof APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_IDENTITIES)[number]["code"];

export interface ApplicationDatabaseReferenceDiagnosticCount {
  readonly code: ApplicationDatabaseReferenceDiagnosticCode;
  readonly graphReason:
    | "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED"
    | "SUPABASE_STATIC_TARGET_UNRESOLVED";
  readonly count: number;
}

export type ApplicationDatabaseReferenceDiagnosticVisibility =
  | {
      readonly schemaVersion:
        typeof APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_SCHEMA_VERSION;
      readonly availability: "available";
      readonly generationId: string;
      readonly sourceAggregateDigest: string;
      readonly totalCount: number;
      readonly diagnostics:
        readonly ApplicationDatabaseReferenceDiagnosticCount[];
    }
  | {
      readonly schemaVersion:
        typeof APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_SCHEMA_VERSION;
      readonly availability:
        | "diagnostics_not_available_legacy"
        | "diagnostics_disabled"
        | "failed";
    };

export function projectApplicationDatabaseReferenceDiagnostics(
  availability: RelationDiagnosticAvailability | undefined
): ApplicationDatabaseReferenceDiagnosticVisibility | undefined {
  if (availability === undefined) return undefined;
  if (availability.state !== "available") {
    return {
      schemaVersion: APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_SCHEMA_VERSION,
      availability: availability.state
    };
  }
  const counts = new Map(
    availability.summary.primaryReasonTotals.map((entry) => [
      entry.primaryReason,
      entry.count
    ])
  );
  const diagnostics = APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_IDENTITIES
    .map((identity) => ({
      ...identity,
      count: counts.get(identity.graphReason) ?? 0
    }));
  return {
    schemaVersion: APPLICATION_DATABASE_REFERENCE_DIAGNOSTIC_SCHEMA_VERSION,
    availability: "available",
    generationId: availability.summary.binding.generationId,
    sourceAggregateDigest: availability.summary.aggregateDigest,
    totalCount: diagnostics.reduce((total, entry) => total + entry.count, 0),
    diagnostics
  };
}
