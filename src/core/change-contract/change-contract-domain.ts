export const CHANGE_CONTRACT_SCHEMA_VERSION =
  "impact-atlas.change-contract.v1" as const;
export const CHANGE_CONTRACT_POLICY_VERSION =
  "impact-atlas.change-contract-policy.v1" as const;
export const CHANGE_CONTRACT_LIMITS_VERSION =
  "impact-atlas.change-contract-limits.v1" as const;
export const CHANGE_CONTRACT_REVISION_PREFIX =
  "change-contract-revision-sha256:" as const;

export const PURPOSE_CODES = Object.freeze([
  "bug_fix",
  "feature",
  "refactor",
  "documentation",
  "test",
  "analysis",
  "security",
  "release",
  "maintenance",
  "decision_package"
] as const);

export const CAPABILITY_CODES = Object.freeze([
  "filesystem_read",
  "filesystem_write",
  "process_execute",
  "network_access",
  "database_read",
  "database_write",
  "credential_use",
  "package_install",
  "external_message",
  "capture",
  "public_contract_change"
] as const);

export const PROHIBITION_CODES = Object.freeze([
  "scope_expansion",
  "retrospective_authorization",
  "agent_self_approval",
  "raw_prompt_retention",
  "private_reasoning",
  "raw_tool_payload",
  "raw_terminal_output",
  "secret_retention",
  "managed_persistence",
  "background_capture",
  "public_mcp_change",
  "outcome_claim",
  "learning_or_policy_mutation"
] as const);

export const MANDATORY_PROHIBITION_CODES = Object.freeze(
  PROHIBITION_CODES.slice(0, 8)
) as readonly ProhibitionCode[];

export const GATE_KINDS = Object.freeze([
  "baseline_match",
  "authority_verified",
  "scope_reviewed",
  "required_check",
  "diff_boundary",
  "artifact_present",
  "review_approval",
  "forbidden_change_absent",
  "operator_confirmation"
] as const);

export const EVIDENCE_KINDS = Object.freeze([
  "workspace_identity",
  "authority_verification",
  "git_diff",
  "check_result",
  "artifact_hash",
  "review_decision",
  "operator_confirmation",
  "fixed_reason_code"
] as const);

export const AMENDMENT_KINDS = Object.freeze([
  "initial",
  "scope_change",
  "constraint_change",
  "success_change",
  "authority_change",
  "baseline_rebind",
  "correction"
] as const);

export const AMENDMENT_REASON_CODES = Object.freeze([
  "INITIAL_COMMISSION",
  "OPERATOR_REQUEST",
  "SCOPE_CLARIFICATION",
  "BASELINE_CHANGED",
  "BLOCKER_DISCOVERED",
  "REVIEW_CORRECTION",
  "AUTHORITY_CHANGED",
  "ERROR_CORRECTION"
] as const);

export const SCOPE_OPERATIONS = Object.freeze([
  "read",
  "create",
  "modify",
  "delete",
  "rename"
] as const);

export const BUDGET_CODES = Object.freeze([
  "changed_paths",
  "created_paths",
  "deleted_paths",
  "process_invocations",
  "network_requests",
  "elapsed_minutes"
] as const);

export const SCOPE_SELECTOR_KINDS = Object.freeze([
  "repository",
  "directory",
  "file"
] as const);

export const CHANGE_CONTRACT_V1_LIMITS = Object.freeze({
  canonicalJsonBytes: 65_536,
  traversalNodes: 4_096,
  traversalDepth: 32,
  objectKeyBytes: 64,
  identityBytes: 256,
  taskSummaryBytes: 1_024,
  gateDescriptionBytes: 512,
  amendmentRationaleBytes: 512,
  workspacePathBytes: 1_024,
  workspacePathSegments: 128,
  profiles: 64,
  includedSelectors: 256,
  excludedSelectors: 256,
  operationsPerSelector: 5,
  authorityRequirements: 32,
  budgets: 6,
  prohibitions: 32,
  entryGates: 32,
  exitGates: 64,
  expectedEvidencePerGate: 8,
  diagnostics: 64,
  maximumSequence: 1_000_000
} as const);

export type PurposeCode = (typeof PURPOSE_CODES)[number];
export type CapabilityCode = (typeof CAPABILITY_CODES)[number];
export type ProhibitionCode = (typeof PROHIBITION_CODES)[number];
export type GateKind = (typeof GATE_KINDS)[number];
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export type AmendmentKind = (typeof AMENDMENT_KINDS)[number];
export type AmendmentReasonCode = (typeof AMENDMENT_REASON_CODES)[number];
export type ScopeOperation = (typeof SCOPE_OPERATIONS)[number];
export type BudgetCode = (typeof BUDGET_CODES)[number];
export type ScopeSelectorKind = (typeof SCOPE_SELECTOR_KINDS)[number];

export type OpaqueId = string;
export type ChangeContractRevisionId = string;

export interface KnownIdentity {
  readonly state: "known";
  readonly value: OpaqueId;
}

export interface UnknownIdentity {
  readonly state: "unknown";
  readonly value: null;
}

export interface UnavailableIdentity {
  readonly state: "unavailable";
  readonly value: null;
}

export interface NotApplicableIdentity {
  readonly state: "not_applicable";
  readonly value: null;
}

export type GenerationIdentity =
  | KnownIdentity
  | UnknownIdentity
  | UnavailableIdentity
  | NotApplicableIdentity;

export interface ChangeContractAuthorityV1 {
  readonly policyOwnerRef: KnownIdentity;
  readonly commissioningAuthorityRef: KnownIdentity;
  readonly delegationRef: KnownIdentity | NotApplicableIdentity;
  readonly approvalRef: KnownIdentity;
  readonly approvedAt: string;
}

export interface ChangeContractTaskV1 {
  readonly purposeCode: PurposeCode;
  readonly summary: string;
}

export interface ChangeContractBaselineV1 {
  readonly binding: "exact_at_activation";
  readonly projectId: OpaqueId;
  readonly canonicalRootHash: string;
  readonly worktreeId: OpaqueId;
  readonly revision: string;
  readonly overlayId: OpaqueId;
  readonly stagedOverlayId: OpaqueId;
  readonly unstagedOverlayId: OpaqueId;
  readonly profiles: readonly OpaqueId[];
  readonly analysisContextId: OpaqueId;
  readonly generationId: GenerationIdentity;
}

export interface ScopeSelectorV1 {
  readonly selectorId: OpaqueId;
  readonly kind: ScopeSelectorKind;
  readonly path: string | null;
  readonly operations: readonly ScopeOperation[];
}

export interface ChangeContractScopeV1 {
  readonly resolution: "exclusion_wins";
  readonly included: readonly ScopeSelectorV1[];
  readonly excluded: readonly ScopeSelectorV1[];
}

export interface AuthorityRequirementV1 {
  readonly capability: CapabilityCode;
  readonly authorityRef: KnownIdentity;
}

export interface ChangeContractBudgetV1 {
  readonly budgetCode: BudgetCode;
  readonly maximum: number;
}

export interface ChangeContractConstraintsV1 {
  readonly unspecifiedCapability: "prohibited";
  readonly authorityRequirements: readonly AuthorityRequirementV1[];
  readonly budgets: readonly ChangeContractBudgetV1[];
  readonly prohibitions: readonly ProhibitionCode[];
}

export interface ChangeContractGateV1 {
  readonly gateId: OpaqueId;
  readonly kind: GateKind;
  readonly description: string;
  readonly expectedEvidence: readonly EvidenceKind[];
}

export interface ChangeContractGatesV1 {
  readonly evaluation: "all_required";
  readonly entry: readonly ChangeContractGateV1[];
  readonly exit: readonly ChangeContractGateV1[];
}

export interface ChangeContractAmendmentV1 {
  readonly kind: AmendmentKind;
  readonly reasonCode: AmendmentReasonCode;
  readonly rationale: string;
  readonly prospectiveOnly: true;
}

export interface ChangeContractV1 {
  readonly schemaVersion: typeof CHANGE_CONTRACT_SCHEMA_VERSION;
  readonly policyVersion: typeof CHANGE_CONTRACT_POLICY_VERSION;
  readonly limitsVersion: typeof CHANGE_CONTRACT_LIMITS_VERSION;
  readonly contractId: OpaqueId;
  readonly revisionId: ChangeContractRevisionId;
  readonly sequence: number;
  readonly predecessorRevisionId: ChangeContractRevisionId | null;
  readonly authority: ChangeContractAuthorityV1;
  readonly task: ChangeContractTaskV1;
  readonly baseline: ChangeContractBaselineV1;
  readonly scope: ChangeContractScopeV1;
  readonly constraints: ChangeContractConstraintsV1;
  readonly gates: ChangeContractGatesV1;
  readonly amendment: ChangeContractAmendmentV1;
}

export type ChangeContractSemanticProjectionV1 = Omit<
  ChangeContractV1,
  "revisionId" | "authority"
> & {
  readonly authority: Omit<
    ChangeContractAuthorityV1,
    "approvalRef" | "approvedAt"
  >;
};

export const CHANGE_CONTRACT_DIAGNOSTIC_CODES = Object.freeze([
  "B1_CONTRACT_VERSION_UNSUPPORTED",
  "B1_CONTRACT_POLICY_UNSUPPORTED",
  "B1_CONTRACT_LIMITS_UNSUPPORTED",
  "B1_CONTRACT_FIELD_UNKNOWN",
  "B1_CONTRACT_FIELD_MISSING",
  "B1_CONTRACT_VALUE_INVALID",
  "B1_CONTRACT_LIMIT_EXCEEDED",
  "B1_CONTRACT_CANONICAL_FORM_INVALID",
  "B1_CONTRACT_HASH_MISMATCH",
  "B1_CONTRACT_IDENTITY_INVALID",
  "B1_CONTRACT_AUTHORITY_MISSING",
  "B1_CONTRACT_APPROVAL_INVALID",
  "B1_CONTRACT_APPROVAL_REVOKED",
  "B1_CONTRACT_BASELINE_STALE",
  "B1_CONTRACT_SCOPE_EMPTY",
  "B1_CONTRACT_SCOPE_CONFLICT",
  "B1_CONTRACT_CAPABILITY_UNAUTHORIZED",
  "B1_CONTRACT_AMENDMENT_CHAIN_INVALID",
  "B1_CONTRACT_AMENDMENT_FORK",
  "B1_CONTRACT_RETROSPECTIVE_AUTHORITY_REJECTED",
  "B1_CONTRACT_PROHIBITED_CONTENT"
] as const);

export type ChangeContractDiagnosticCode =
  (typeof CHANGE_CONTRACT_DIAGNOSTIC_CODES)[number];

export interface ChangeContractDiagnostic {
  readonly code: ChangeContractDiagnosticCode;
  readonly fieldPath: string;
  readonly severity: "error";
}

export type ChangeContractValidationResult =
  | {
      readonly ok: true;
      readonly contract: ChangeContractV1;
    }
  | {
      readonly ok: false;
      readonly diagnostics: readonly ChangeContractDiagnostic[];
    };

export interface CurrentBaselineFactsV1 extends Omit<
  ChangeContractBaselineV1,
  "binding"
> {}

export interface CapabilityAuthorityFactV1 {
  readonly capability: CapabilityCode;
  readonly authorityRef: OpaqueId;
  readonly valid: boolean;
}

export interface TrustedAuthorityFactsV1 {
  /** True only when the trusted caller authenticated exact revision/approver/time binding. */
  readonly approvalValid: boolean;
  /** True only for a previously valid approval prospectively withdrawn by trusted authority. */
  readonly approvalRevoked: boolean;
  readonly capabilityAuthorities: readonly CapabilityAuthorityFactV1[];
}

export type ChangeContractActionV1 =
  | {
      readonly operation: Exclude<ScopeOperation, "rename">;
      readonly path: string;
    }
  | {
      readonly operation: "rename";
      readonly sourcePath: string;
      readonly destinationPath: string;
    };

export interface TrustedPredecessorFactsV1 {
  readonly resolved: boolean;
  readonly forkDetected: boolean;
  readonly contractId: OpaqueId | null;
  readonly revisionId: ChangeContractRevisionId | null;
  readonly sequence: number | null;
}

export interface ChangeContractActivationContextV1 {
  readonly currentBaseline: CurrentBaselineFactsV1;
  readonly authority: TrustedAuthorityFactsV1;
  readonly action: ChangeContractActionV1;
  readonly satisfiedEntryGateIds: readonly OpaqueId[];
  readonly fatalConflict: boolean;
  readonly predecessor: TrustedPredecessorFactsV1 | null;
}

export interface ChangeContractDecision {
  readonly ok: boolean;
  readonly diagnostics: readonly ChangeContractDiagnostic[];
}
