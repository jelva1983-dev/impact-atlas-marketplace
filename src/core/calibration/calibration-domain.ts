import type {
  EntityId,
  EntityKind,
  RelationConfidence,
  RelationKind,
  SnapshotId
} from "../domain/index.js";

export const LEGACY_CALIBRATION_SCHEMA_VERSION = "1" as const;
export const CALIBRATION_SCHEMA_VERSION = "2" as const;
export const CALIBRATION_STATUS_SCHEMA_VERSION = "1" as const;
export type CalibrationSchemaVersion =
  | typeof LEGACY_CALIBRATION_SCHEMA_VERSION
  | typeof CALIBRATION_SCHEMA_VERSION;
export const CALIBRATION_CAPABILITY_POLICY_VERSION =
  "workspace-capabilities-v1" as const;
export const CALIBRATION_MODULE_POLICY_VERSION =
  "deterministic-modules-v4" as const;
export const CALIBRATION_ELIGIBILITY_POLICY_VERSION =
  "module-eligibility-v2" as const;
export const CALIBRATION_SEED_POLICY_VERSION =
  "canonical-seeds-v2" as const;
export const CALIBRATION_PROFILE_POLICY_VERSION =
  "evidence-profiles-v1" as const;
export const CALIBRATION_COMPLETENESS_POLICY_VERSION =
  "scoped-completeness-v2" as const;
export const CALIBRATION_GOLDEN_PATH_POLICY_VERSION =
  "source-backed-golden-paths-v3" as const;
export const CALIBRATION_DRIFT_POLICY_VERSION =
  "selective-drift-v2" as const;

export const CALIBRATION_MODULE_POLICY = Object.freeze({
  traversalDepth: 4,
  traversalEntities: 512,
  traversalAnchorsPerModule: 4,
  membershipThreshold: 50,
  propagationThreshold: 30,
  ambiguityDelta: 3,
  multiLayerThreshold: 3,
  goldenPathDepth: 6
} as const);

export const CALIBRATION_LIMITS = Object.freeze({
  technologies: 64,
  capabilities: 64,
  modules: 128,
  membershipEvidence: 2_048,
  memberships: 2_048,
  seeds: 1_024,
  profileRecommendations: 9,
  scopedCompleteness: 256,
  goldenPaths: 128,
  testMappings: 512,
  driftObservations: 256,
  evidencePerItem: 8,
  receiptEvidence: 512,
  eligibilityProjection: 2_048,
  reasonBytes: 1_024,
  recordBytes: 4 * 1024 * 1024,
  receiptBytes: 256 * 1024
} as const);

export const CALIBRATION_PROJECTION_LIMITS = Object.freeze({
  membershipEvidence: 1_024,
  memberships: 1_024,
  testMappings: 256
} as const);

export type CalibrationLifecycleState =
  | "not_calibrated"
  | "calibrating"
  | "calibrated"
  | "partially_calibrated"
  | "stale"
  | "incompatible"
  | "blocked"
  | "unsupported";

export type CalibrationCapabilityStatus =
  | "supported"
  | "partial"
  | "unsupported"
  | "failed"
  | "not_applicable"
  | "not_checked";

export type CalibrationCapabilityId =
  | "file_discovery"
  | "parsing"
  | "file_identity"
  | "symbol_identity"
  | "imports"
  | "exports"
  | "calls"
  | "routes"
  | "server_actions"
  | "route_handlers"
  | "browser_boundaries"
  | "node_boundaries"
  | "edge_boundaries"
  | "database_relations"
  | "rpc_calls"
  | "database_functions"
  | "tables"
  | "views"
  | "materialized_views"
  | "policies"
  | "rls"
  | "triggers"
  | "migrations"
  | "dynamic_sql"
  | "generated_contracts"
  | "tests"
  | "runtime_evidence";

export type CalibrationEvidenceCategory =
  | "explicit_route"
  | "explicit_entrypoint"
  | "exact_file"
  | "exact_import"
  | "exact_export"
  | "call"
  | "server_action"
  | "route_handler"
  | "database_usage"
  | "inbound_consumer"
  | "outbound_dependency"
  | "test"
  | "shared_service"
  | "directory_support";

export const CALIBRATION_EVIDENCE_WEIGHTS: Readonly<
  Record<CalibrationEvidenceCategory, number>
> = Object.freeze({
  explicit_route: 100,
  explicit_entrypoint: 95,
  exact_file: 85,
  exact_import: 80,
  exact_export: 75,
  call: 70,
  server_action: 90,
  route_handler: 90,
  database_usage: 65,
  inbound_consumer: 55,
  outbound_dependency: 50,
  test: 55,
  shared_service: 35,
  directory_support: 10
});

export interface CalibrationIdentity {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly profileId: string;
  readonly schemaVersion: CalibrationSchemaVersion;
}

export interface CalibrationLogicalEquivalence {
  readonly format: "impact-atlas.calibration-logical-equivalence.v1";
  readonly logicalDigest: string;
  readonly schema1Digest: string;
}

export interface CalibrationEvidenceReference {
  readonly evidenceId: string;
  readonly category: CalibrationEvidenceCategory | "technology" | "capability";
  readonly subject: string;
  readonly path?: string;
  readonly entityId?: EntityId;
  readonly relation?: RelationKind;
  readonly detail: string;
}

export interface RepositoryTechnologyObservation {
  readonly technologyId: string;
  readonly category:
    | "language"
    | "runtime"
    | "framework"
    | "database"
    | "workspace"
    | "testing"
    | "unsupported_input";
  readonly name: string;
  readonly status: "detected" | "possible" | "unsupported";
  readonly confidence: RelationConfidence;
  readonly evidence: readonly CalibrationEvidenceReference[];
}

export interface CalibrationCapabilityResult {
  readonly capabilityId: CalibrationCapabilityId;
  readonly status: CalibrationCapabilityStatus;
  readonly reason: string;
  readonly evidence: readonly CalibrationEvidenceReference[];
  readonly componentId: string;
  readonly componentVersion: string;
  readonly profileId: string;
  readonly intersectsRequestedScope: boolean;
}

export interface CalibrationModuleCandidate {
  readonly moduleId: string;
  readonly key: string;
  readonly label: string;
  readonly anchorEntityIds: readonly EntityId[];
  readonly evidenceCategories: readonly CalibrationEvidenceCategory[];
  readonly entityCount: number;
  readonly seedCount: number;
  readonly profileId: string;
  readonly generation: SnapshotId;
  readonly candidateClass:
    | "domain_module"
    | "shared_platform"
    | "technical_endpoint"
    | "ambiguous_cluster";
  readonly confidence: RelationConfidence;
  readonly evidenceLayerCount: number;
  readonly routeOnly: boolean;
}

export type ModuleEligibilityClass =
  | "module_anchor"
  | "module_member"
  | "shared_platform"
  | "technical_internal"
  | "generated"
  | "test_only"
  | "archive_legacy"
  | "non_module_eligible";

export interface CalibrationEntityEligibility {
  readonly entityId: EntityId;
  readonly eligibilityClass: ModuleEligibilityClass;
  readonly moduleEligible: boolean;
  readonly reason: string;
  readonly evidence: readonly CalibrationEvidenceReference[];
  readonly profileId: string;
  readonly generation: SnapshotId;
}

export interface ModuleMembershipEvidence {
  readonly evidenceId: string;
  readonly sourceEntityId: EntityId;
  readonly moduleId: string;
  readonly category: CalibrationEvidenceCategory;
  readonly weight: number;
  readonly confidence: RelationConfidence;
  readonly profileId: string;
  readonly generation: SnapshotId;
  readonly explanation: string;
}

export type ModuleMembershipClassification =
  | "core"
  | "shared"
  | "cross_module"
  | "ambiguous"
  | "unclassified"
  | "legacy_archive"
  | "technical_internal"
  | "generated"
  | "test_only"
  | "non_module_eligible";

export interface CalibrationModuleMembership {
  readonly entityId: EntityId;
  readonly moduleIds: readonly string[];
  readonly classification: ModuleMembershipClassification;
  readonly evidenceIds: readonly string[];
}

export type CalibrationSeedValidationStatus =
  | "valid"
  | "invalid"
  | "ambiguous"
  | "missing"
  | "not_checked";

export interface CalibrationSeed {
  readonly seedId: string;
  readonly locator: string;
  readonly stableEntityId?: EntityId;
  readonly entityType: EntityKind;
  readonly moduleId: string;
  readonly relation:
    | "anchor"
    | "member"
    | "dependency"
    | "consumer"
    | "test";
  readonly reason: string;
  readonly evidenceIds: readonly string[];
  readonly validationStatus: CalibrationSeedValidationStatus;
  readonly profileId: string;
  readonly generation: SnapshotId;
  readonly lastValidatedRevision: string;
  readonly driftStatus: "current" | "stale" | "missing" | "renamed";
}

export interface SeedRepairReceipt {
  readonly rejectedLocator: string;
  readonly status: "CALLER_INPUT_ERROR_REPAIRED" | "ENTITY_SEED_RESOLUTION_FAILED";
  readonly repairedLocator?: string;
  readonly attempts: number;
  readonly errors: readonly string[];
}

export interface ProfileGenerationAvailability {
  readonly state: "available" | "unavailable";
  readonly checked: "checked" | "not_checked";
  readonly generation?: SnapshotId;
  readonly freshness?: "fresh" | "stale" | "unknown";
  readonly completeness?: "complete" | "incomplete";
}

export interface CalibrationProfileRecommendation {
  readonly profileId: string;
  readonly reason: string;
  readonly confidence: RelationConfidence;
  readonly evidence: readonly CalibrationEvidenceReference[];
  readonly generationAvailability: ProfileGenerationAvailability;
}

export type CalibrationScopeKind =
  | "repository"
  | "module"
  | "review_unit"
  | "impact_closure"
  | "entity_set"
  | "profile";

export interface ScopedCompletenessBoundary {
  readonly code:
    | "parse_failure"
    | "skipped_input"
    | "unknown_relation"
    | "dynamic_boundary"
    | "unsupported_capability"
    | "stale_evidence"
    | "truncated_traversal"
    | "unresolved_frontier"
    | "failed_reducer"
    | "partial_reducer"
    | "failed_linkage"
    | "partial_linkage"
    | "profile_exclusion";
  readonly subject: string;
  readonly detail: string;
  readonly evidenceIds: readonly string[];
}

export interface ScopedCompletenessProjection {
  readonly scopeId: string;
  readonly scopeKind: CalibrationScopeKind;
  readonly profileId: string;
  readonly entityIds: readonly EntityId[];
  readonly state: "complete" | "incomplete" | "not_checked";
  readonly boundaries: readonly ScopedCompletenessBoundary[];
  readonly irrelevantGlobalBoundaryCount: number;
  readonly conclusion: string;
  readonly coverage: {
    readonly application: "complete" | "partial" | "not_checked";
    readonly browser: "complete" | "partial" | "not_checked";
    readonly database: "complete" | "partial" | "not_checked";
    readonly runtime: "complete" | "partial" | "not_checked";
    readonly recommendedProfilesUnchecked: number;
  };
}

export interface CalibrationGoldenPath {
  readonly pathId: string;
  readonly workspaceIdentity: CalibrationIdentity;
  readonly moduleIds: readonly string[];
  readonly sourceEntityId: EntityId;
  readonly expectedIntermediateEntityClasses: readonly EntityKind[];
  readonly expectedTerminalEntityId?: EntityId;
  readonly expectedInvariant?: string;
  readonly direction: "forward" | "reverse";
  readonly profileId: string;
  readonly requiredEdges: readonly RelationKind[];
  readonly optionalEdges: readonly RelationKind[];
  readonly uncertaintyBoundaries: readonly string[];
  readonly linkedTestEntityIds: readonly EntityId[];
  readonly lastSuccessfulGeneration?: SnapshotId;
  readonly validationState: "proposed" | "validated" | "failed" | "not_checked";
  readonly driftState: "current" | "stale" | "missing" | "not_checked";
  readonly entityIds: readonly EntityId[];
  readonly edgeIds: readonly string[];
  readonly validationEvidenceIds: readonly string[];
  readonly completeness?: ScopedCompletenessProjection;
  readonly failureReason?: string;
}

export interface CalibrationTestMapping {
  readonly mappingId: string;
  readonly testEntityId: EntityId;
  readonly targetEntityIds: readonly EntityId[];
  readonly moduleIds: readonly string[];
  readonly profileId: string;
  readonly generation: SnapshotId;
  readonly driftStatus: "current" | "stale" | "missing";
}

export type CalibrationDriftArea =
  | "capabilities"
  | "module_eligibility"
  | "module_evidence"
  | "module_membership"
  | "seeds"
  | "profile_recommendations"
  | "scoped_completeness"
  | "test_mappings"
  | "golden_paths"
  | "extractor_versions"
  | "reducer_versions"
  | "linkage_versions"
  | "schema";

export interface CalibrationDriftObservation {
  readonly driftId: string;
  readonly area: CalibrationDriftArea;
  readonly reason:
    | "seed_deleted"
    | "seed_renamed"
    | "stable_entity_missing"
    | "route_changed"
    | "module_membership_changed"
    | "profile_evidence_changed"
    | "database_object_changed"
    | "test_mapping_changed"
    | "golden_path_unresolved"
    | "extractor_version_changed"
    | "reducer_version_changed"
    | "linkage_version_changed"
    | "calibration_schema_changed"
    | "policy_version_changed";
  readonly previousGeneration?: SnapshotId;
  readonly currentGeneration: SnapshotId;
  readonly requiredRecalibrationScope: string;
  readonly evidenceIds: readonly string[];
}

export interface CalibrationComponentVersion {
  readonly componentId: string;
  readonly componentVersion: string;
  readonly role: "extractor" | "reducer" | "linkage" | "policy";
}

export interface CalibrationValidationReceipt {
  readonly receiptId: string;
  readonly calibrationIdentity: CalibrationIdentity;
  readonly validationSequence: number;
  readonly validatedAt: string;
  readonly generation: SnapshotId;
  readonly revision: string;
  readonly overlayId: string;
  readonly stagedOverlayId: string;
  readonly unstagedOverlayId: string;
  readonly componentVersions: readonly CalibrationComponentVersion[];
  readonly driftStatus: "current" | "selectively_stale" | "incompatible";
  readonly evidenceIds: readonly string[];
  readonly observedDrift: readonly CalibrationDriftObservation[];
  readonly recalibratedAreas: readonly CalibrationDriftArea[];
}

export type CalibrationPhaseName =
  | "repository_inventory"
  | "generation_lookup"
  | "graph_refresh_extraction"
  | "capability_derivation"
  | "module_discovery"
  | "seed_proposal"
  | "seed_validation"
  | "profile_recommendation"
  | "scoped_completeness"
  | "golden_path_proposal_validation"
  | "drift_evaluation"
  | "persistence"
  | "status_report_projection"
  | "total";

export interface CalibrationPhaseReceipt {
  readonly phase: CalibrationPhaseName;
  readonly durationMs: number;
  readonly state: "reused" | "recomputed" | "skipped";
  readonly inputGeneration: SnapshotId;
  readonly versionDigest: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly failureStatus: "ok" | "failed";
}

export interface CalibrationExecutionReceipt {
  readonly mode: "cold" | "warm" | "selective";
  readonly phases: readonly CalibrationPhaseReceipt[];
  readonly totalDurationMs: number;
  readonly semanticDigest: string;
  readonly reusedSections: readonly string[];
  readonly recomputedSections: readonly string[];
  readonly skippedSections: readonly string[];
}

export interface CalibrationModuleQuality {
  readonly moduleEligibleEntities: number;
  readonly classifiedEligibleEntities: number;
  readonly unclassifiedEligibleEntities: number;
  readonly ambiguousEligibleEntities: number;
  readonly moduleEligibleAnchors: number;
  readonly classifiedEligibleAnchors: number;
  readonly unclassifiedEligibleAnchors: number;
  readonly ambiguousEligibleAnchors: number;
  readonly nonEligibleEntities: number;
  readonly sharedPlatformEntities: number;
  readonly crossModuleEntities: number;
  readonly routeOnlyCandidates: number;
  readonly multiLayerCandidates: number;
  readonly evidenceCategoryCoverage: number;
}

export interface CalibrationReferenceExpectation {
  readonly areaId: string;
  readonly aliases: readonly string[];
}

export interface CalibrationReferenceAreaResult {
  readonly areaId: string;
  readonly status: "detected" | "partially_detected" | "merged" | "ambiguous" | "missing";
  readonly moduleIds: readonly string[];
  readonly evidence: readonly string[];
}

export interface CalibrationReferenceRecall {
  readonly results: readonly CalibrationReferenceAreaResult[];
  readonly represented: number;
  readonly total: number;
  readonly recall: number;
}

export interface WorkspaceCalibration {
  readonly identity: CalibrationIdentity;
  readonly lifecycleState: CalibrationLifecycleState;
  readonly policyVersions: {
    readonly capability: typeof CALIBRATION_CAPABILITY_POLICY_VERSION;
    readonly modules: typeof CALIBRATION_MODULE_POLICY_VERSION;
    readonly eligibility: typeof CALIBRATION_ELIGIBILITY_POLICY_VERSION;
    readonly seeds: typeof CALIBRATION_SEED_POLICY_VERSION;
    readonly profiles: typeof CALIBRATION_PROFILE_POLICY_VERSION;
    readonly completeness: typeof CALIBRATION_COMPLETENESS_POLICY_VERSION;
    readonly goldenPaths: typeof CALIBRATION_GOLDEN_PATH_POLICY_VERSION;
    readonly drift: typeof CALIBRATION_DRIFT_POLICY_VERSION;
  };
  readonly technologies: readonly RepositoryTechnologyObservation[];
  readonly capabilities: readonly CalibrationCapabilityResult[];
  readonly modules: readonly CalibrationModuleCandidate[];
  readonly membershipEvidence: readonly ModuleMembershipEvidence[];
  readonly memberships: readonly CalibrationModuleMembership[];
  readonly eligibility: readonly CalibrationEntityEligibility[];
  readonly eligibilityCounts: Readonly<Record<ModuleEligibilityClass, number>>;
  readonly moduleQuality: CalibrationModuleQuality;
  readonly membershipCounts: Readonly<
    Record<ModuleMembershipClassification, number>
  >;
  readonly seeds: readonly CalibrationSeed[];
  readonly profileRecommendations: readonly CalibrationProfileRecommendation[];
  readonly scopedCompleteness: readonly ScopedCompletenessProjection[];
  readonly goldenPaths: readonly CalibrationGoldenPath[];
  readonly testMappings: readonly CalibrationTestMapping[];
  readonly drift: readonly CalibrationDriftObservation[];
  readonly validationReceipt: CalibrationValidationReceipt;
  readonly evidenceDigest: string;
  readonly logicalEquivalence?: CalibrationLogicalEquivalence;
  readonly semanticDigest: string;
  readonly truncated: boolean;
}

export interface CalibrationProfileSummary {
  readonly profileId: string;
  readonly lifecycleState: CalibrationLifecycleState;
  readonly generation: SnapshotId;
  readonly validationSequence: number;
  readonly driftStatus: CalibrationValidationReceipt["driftStatus"];
  readonly technologies: number;
  readonly capabilities: Readonly<Record<CalibrationCapabilityStatus, number>>;
  readonly modules: number;
  readonly seeds: number;
  readonly recommendedProfiles: readonly string[];
  readonly unclassifiedEntities: number;
  readonly ambiguousEntities: number;
  readonly sharedEntities: number;
  readonly crossModuleEntities: number;
  readonly truncated: boolean;
  readonly moduleQuality: CalibrationModuleQuality;
  readonly proposedPaths: number;
  readonly validatedPaths: number;
  readonly failedPaths: number;
  readonly availableGenerations: readonly string[];
  readonly scopedCompleteness: Readonly<Record<"complete" | "incomplete" | "not_checked", number>>;
  readonly semanticDigest: string;
  readonly recordBytes: number;
  readonly reuse?: {
    readonly mode: CalibrationExecutionReceipt["mode"];
    readonly reusedSections: number;
    readonly recomputedSections: number;
    readonly skippedSections: number;
  };
}

export interface CalibrationStatusSummary {
  readonly schemaVersion: typeof CALIBRATION_STATUS_SCHEMA_VERSION;
  readonly semanticSchemaVersion?: typeof CALIBRATION_SCHEMA_VERSION;
  readonly profiles: readonly CalibrationProfileSummary[];
}
