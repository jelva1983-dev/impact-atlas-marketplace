export const REPORT_SCHEMA_VERSION = "0.1" as const;
export const REPORT_CAPABILITY_POLICY_VERSION =
  "public-report-capabilities-v1" as const;
export const REPORT_ORDERING_VERSION = "public-report-ordering-v1" as const;
export const REPORT_LIMITS_VERSION = "public-report-limits-v1" as const;
export const REPORT_PROJECTION_VERSION = "public-report-source-v1" as const;

export const REPORT_KINDS = Object.freeze(
  ["status", "impact", "explain", "path"] as const
);
export const REPORT_SOURCE_KINDS = Object.freeze(
  ["static", "replayed", "live", "observed"] as const
);
export const REPORT_CERTAINTIES = Object.freeze(
  ["confirmed", "may", "unknown"] as const
);
export const CAPABILITY_SUPPORT_STATES = Object.freeze([
  "supported",
  "partial",
  "unsupported",
  "not_applicable",
  "failed"
] as const);
export const RESULT_COVERAGE_STATES = Object.freeze([
  "complete",
  "partial",
  "unknown",
  "skipped",
  "failed",
  "stale",
  "truncated"
] as const);

export type ReportKind = typeof REPORT_KINDS[number];
export type ReportSourceKind = typeof REPORT_SOURCE_KINDS[number];
export type ReportCertainty = typeof REPORT_CERTAINTIES[number];
export type CapabilitySupport = typeof CAPABILITY_SUPPORT_STATES[number];
export type ResultCoverage = typeof RESULT_COVERAGE_STATES[number];

export const REPORT_SUBJECT_KINDS = Object.freeze([
  "repository",
  "typescript_file",
  "typescript_module",
  "typescript_symbol",
  "migration",
  "database_relation",
  "database_view",
  "database_routine",
  "supabase_call",
  "nextjs_route",
  "nextjs_server_action",
  "direct_test"
] as const);
export type ReportSubjectKind = typeof REPORT_SUBJECT_KINDS[number];

export const REPORT_FACT_KINDS = Object.freeze([
  "generation",
  "graph_entity",
  "impact",
  "unresolved",
  "request_exclusion",
  "database_object",
  "security_finding",
  "security_control",
  "supabase_call",
  "nextjs_route",
  "nextjs_server_action",
  "test_relevance",
  "validation_recommendation"
] as const);
export type ReportFactKind = typeof REPORT_FACT_KINDS[number];

export const REPORT_FIXED_REASON_CODES = Object.freeze([
  "ANALYSIS_COMPLETE",
  "ANALYSIS_FAILED",
  "ANALYSIS_INCOMPLETE",
  "ANALYSIS_UNAVAILABLE",
  "ANALYZER_DIAGNOSTIC",
  "CAPABILITY_INCOMPLETE",
  "DIAGNOSTIC_LIMIT",
  "EVIDENCE_LIMIT",
  "FACT_LIMIT",
  "PROHIBITED_CONTENT_WITHHELD",
  "PROJECTION_SERIALIZED_LIMIT",
  "SOURCE_KIND_UNRESOLVED",
  "WORK_LIMIT"
] as const);
export type ReportFixedReasonCode = typeof REPORT_FIXED_REASON_CODES[number];

export const REPORT_CAPABILITIES = Object.freeze([
  "identity.generation",
  "typescript.file",
  "typescript.module",
  "typescript.symbol",
  "database.source_intent",
  "database.configuration",
  "database.migration_history",
  "database.object",
  "database.dependencies",
  "security.exposed_schemas",
  "security.schema_privileges",
  "security.object_privileges",
  "security.role_membership",
  "security.role_attributes",
  "security.ownership",
  "security.row_level_security",
  "security.policies",
  "security.default_privileges",
  "security.view",
  "security.routine",
  "security.routine_execute",
  "application.supabase_call",
  "framework.nextjs_route",
  "framework.nextjs_server_action",
  "framework.entry_call_path",
  "test.direct_relevance",
  "replay.schema",
  "live.introspection",
  "runtime.observation"
] as const);
export type ReportCapability = typeof REPORT_CAPABILITIES[number];

export const COMPLETENESS_REASON_CODES = Object.freeze([
  "CAPABILITY_FAILED",
  "CAPABILITY_PARTIAL",
  "CAPABILITY_UNSUPPORTED",
  "EVIDENCE_STALE",
  "GENERATION_STALE",
  "REQUIRED_EVIDENCE_MISSING",
  "RESULT_FAILED",
  "RESULT_PARTIAL",
  "RESULT_SKIPPED_UNKNOWN",
  "RESULT_STALE",
  "RESULT_TRUNCATED",
  "RESULT_UNKNOWN",
  "SOURCE_KIND_UNRESOLVED"
] as const);
export type CompletenessReasonCode =
  typeof COMPLETENESS_REASON_CODES[number];

export interface ReportSubject {
  readonly kind: ReportSubjectKind;
  readonly subjectId: string;
}

export interface ReportRequestIdentity {
  readonly requestId: string;
  readonly semanticRequestHash: string;
  readonly policyVersion: typeof REPORT_CAPABILITY_POLICY_VERSION;
  readonly selectedBounds: Readonly<Record<string, number>>;
}

export interface ReportRepositoryIdentity {
  readonly projectId: string;
  readonly canonicalRootHash: string;
  readonly revision: string;
  readonly worktreeId: string;
  readonly overlayId: string;
  readonly stagedOverlayId: string;
  readonly unstagedOverlayId: string;
  readonly profiles: readonly string[];
  readonly analysisContextId: string;
}

export type ReportGeneration =
  | {
    readonly indexed: false;
    readonly reasonCode: "GENERATION_NOT_FOUND";
  }
  | {
    readonly indexed: true;
    readonly generationId: string;
    readonly generatedAt: string;
    readonly publishedAt: string;
    readonly selectedAsCurrentAtFirstPage: boolean;
  };

export interface CapabilityResult {
  readonly capabilityId: ReportCapability;
  readonly support: CapabilitySupport;
  readonly coverage: ResultCoverage;
  readonly reasonCode: ReportFixedReasonCode;
  readonly evidenceIds: readonly string[];
  readonly fresh: boolean;
  readonly unresolvedCount: number;
  readonly skippedUnknown: boolean;
  readonly truncated: boolean;
}

export interface CapabilitySummary {
  readonly supported: number;
  readonly partial: number;
  readonly unsupported: number;
  readonly notApplicable: number;
  readonly failed: number;
  readonly complete: number;
  readonly incomplete: number;
}

export interface ReportFact {
  readonly stableId: string;
  readonly factKind: ReportFactKind;
  readonly subjectId: string;
  readonly sourceKind: ReportSourceKind;
  readonly certainty: ReportCertainty;
  readonly profileIds: readonly string[];
  readonly generationId: string;
  readonly capabilityIds: readonly ReportCapability[];
  readonly controlIds: readonly string[];
  readonly relatedIds: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly reasonCodes: readonly ReportFixedReasonCode[];
  readonly legacyConfidence?: "observed";
  readonly scopeQualification?:
    "request_generation_profiles_capabilities_bounds_only";
  readonly relevanceOnly?: true;
  readonly recommendationOnly?: true;
}

export interface ReportExclusionFact extends ReportFact {
  readonly factKind: "request_exclusion";
  readonly scopeQualification:
    "request_generation_profiles_capabilities_bounds_only";
}

export interface ReportTestRelevanceFact extends ReportFact {
  readonly factKind: "test_relevance";
  readonly relevanceOnly: true;
}

export interface ReportValidationRecommendationFact extends ReportFact {
  readonly factKind: "validation_recommendation";
  readonly recommendationOnly: true;
}

export interface ReportEvidenceReference {
  readonly evidenceId: string;
  readonly sourceKind: ReportSourceKind;
  readonly certainty: ReportCertainty;
  readonly profileIds: readonly string[];
  readonly generationId: string;
  readonly producerId: string;
}

export interface ReportDiagnostic {
  readonly diagnosticId: string;
  readonly code: ReportFixedReasonCode;
  readonly severity: "info" | "warning" | "error";
  readonly capabilityId: ReportCapability;
  readonly subjectId?: string;
  readonly evidenceIds: readonly string[];
}

export interface ReportFreshness {
  readonly generationFresh: boolean;
  readonly evidenceFresh: boolean;
  readonly selectedAsCurrentAtFirstPage: boolean;
  readonly currentAtPageRead: boolean;
}

export interface ReportTruncation {
  readonly truncated: boolean;
  readonly reasonCodes: readonly ReportFixedReasonCode[];
  readonly affectedCapabilities: readonly ReportCapability[];
}

export interface ReportProducerVersion {
  readonly producerId: string;
  readonly version: string;
}

export interface ReportSummary {
  readonly confirmedImpact: number;
  readonly possibleImpact: number;
  readonly unresolvedFrontier: number;
  readonly excludedFromCurrentResult: number;
  readonly securityControls: number;
  readonly entryPoints: number;
  readonly testRelevance: number;
  readonly validationRecommendations: number;
  readonly diagnostics: number;
  readonly evidence: number;
}

export interface InternalReportV01 {
  readonly schemaVersion: typeof REPORT_SCHEMA_VERSION;
  readonly reportKind: ReportKind;
  readonly subject: ReportSubject;
  readonly request: ReportRequestIdentity;
  readonly repository: ReportRepositoryIdentity;
  readonly generation: ReportGeneration;
  readonly sourceKindsRepresented: readonly ReportSourceKind[];
  readonly requestedCapabilities: readonly ReportCapability[];
  readonly availableCapabilities: readonly ReportCapability[];
  readonly requiredCapabilities: readonly ReportCapability[];
  readonly capabilityMatrix: readonly CapabilityResult[];
  readonly capabilitySummary: CapabilitySummary;
  readonly summary: ReportSummary;
  readonly confirmedImpact: readonly ReportFact[];
  readonly possibleImpact: readonly ReportFact[];
  readonly unresolvedFrontier: readonly ReportFact[];
  readonly excludedFromCurrentResult: readonly ReportExclusionFact[];
  readonly securityControlReferences: readonly ReportFact[];
  readonly entryPointReferences: readonly ReportFact[];
  readonly testRelevanceReferences: readonly ReportTestRelevanceFact[];
  readonly validationRecommendations:
    readonly ReportValidationRecommendationFact[];
  readonly diagnostics: readonly ReportDiagnostic[];
  readonly freshness: ReportFreshness;
  readonly truncation: ReportTruncation;
  readonly evidenceReferences: readonly ReportEvidenceReference[];
  readonly producerVersions: readonly ReportProducerVersion[];
  readonly semanticReportHash: string;
}

export interface QueryRelativeCompleteness {
  readonly state: "complete" | "incomplete";
  readonly requiredCapabilities: readonly ReportCapability[];
  readonly reasons: readonly {
    readonly code: CompletenessReasonCode;
    readonly capabilityId: ReportCapability;
    readonly evidenceIds: readonly string[];
  }[];
}
