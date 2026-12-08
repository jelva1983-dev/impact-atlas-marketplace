import {
  CAPABILITY_CODES,
  CHANGE_CONTRACT_REVISION_PREFIX,
  CHANGE_CONTRACT_V1_LIMITS,
  type AuthorityRequirementV1,
  type CapabilityAuthorityFactV1,
  type CapabilityCode,
  type ChangeContractDiagnostic,
  type ChangeContractDiagnosticCode,
  type ChangeContractRevisionId,
  type ChangeContractV1,
  type CurrentBaselineFactsV1,
  type KnownIdentity,
  type NotApplicableIdentity,
  type OpaqueId,
  type TrustedPredecessorFactsV1
} from "../../core/change-contract/change-contract-domain.js";
import {
  CHANGE_CONTRACT_ADAPTER_V1_LIMITS,
  assembleChangeContractCandidateV1,
  buildChangeContractProposalV1,
  deriveChangeContractProposalChangedSectionsV1,
  hasDuplicateChangeContractJsonObjectMembersV1,
  prepareChangeContractProposalTermsV1,
  type ChangeContractProposalV1
} from "../../core/change-contract/change-contract-proposal.js";
import {
  admitChangeContractPlainDataJsonTextV1,
  canonicalizeValidatedChangeContractPlainDataV1,
  canonicalValidatedChangeContractSemanticJsonV1,
  computeValidatedChangeContractSemanticRevisionIdV1,
  type ChangeContractCanonicalValue,
  type ChangeContractPlainDataLimitsV1
} from "../../core/change-contract/change-contract-canonical-json.js";
import {
  compareChangeContractBaselineV1,
  evaluateChangeContractAuthorityV1,
  validateChangeContractPredecessorV1
} from "../../core/change-contract/change-contract-context-validation.js";
import {
  deriveRequiredFilesystemCapabilitiesV1
} from "../../core/change-contract/change-contract-scope.js";
import {
  validateChangeContractSemanticProjectionV1,
  validateChangeContractV1
} from "../../core/change-contract/change-contract-validator.js";

/**
 * Closed result returned by every injected trusted read-only provider.
 * Providers do not throw as part of this contract; orchestration nevertheless
 * treats a thrown or rejected value as a bounded provider outage.
 */
export type TrustedProviderResultV1<T> =
  | Readonly<{ ok: true; value: T }>
  | Readonly<{
      ok: false;
      reason: "unavailable" | "invalid_response";
    }>;

/** Exact read-only current-baseline acquisition boundary. */
export interface CurrentBaselineProviderV1 {
  getCurrentBaseline(): Promise<
    TrustedProviderResultV1<CurrentBaselineFactsV1>
  >;
}

export type CurrentContractAuthorityVerificationRequestV1 = Readonly<{
  revisionId: ChangeContractRevisionId;
  approvalRef: KnownIdentity;
  approvedAt: string;
  policyOwnerRef: KnownIdentity;
  commissioningAuthorityRef: KnownIdentity;
  delegationRef: KnownIdentity | NotApplicableIdentity;
}>;

export type CurrentContractAuthorityVerificationV1 =
  | Readonly<{ state: "active" }>
  | Readonly<{ state: "policy_owner_invalid" }>
  | Readonly<{ state: "approval_invalid" }>
  | Readonly<{ state: "approval_revoked" }>;

/**
 * One coherent trusted decision over policy owner, commissioning/delegation,
 * exact revision/reference/time approval binding, and current revocation.
 */
export interface CurrentContractAuthorityVerifierV1 {
  verifyCurrentAuthority(
    input: CurrentContractAuthorityVerificationRequestV1
  ): Promise<TrustedProviderResultV1<
    CurrentContractAuthorityVerificationV1
  >>;
}

/** Complete batch current-authority acquisition boundary. */
export interface CurrentCapabilityAuthorityVerifierV1 {
  verifyCurrentCapabilities(
    requirements: readonly AuthorityRequirementV1[]
  ): Promise<TrustedProviderResultV1<
    readonly CapabilityAuthorityFactV1[]
  >>;
}

export type CurrentPredecessorRequestV1 = Readonly<{
  contractId: OpaqueId;
  sequence: number;
  predecessorRevisionId: ChangeContractRevisionId | null;
}>;

/**
 * Closed current-predecessor evidence returned by the fourth trusted port.
 * The serialized artifact remains untrusted until B1.1 validation succeeds.
 */
export type CurrentPredecessorResultV1 = Readonly<{
  readonly facts: TrustedPredecessorFactsV1 | null;
  readonly serializedPredecessor: string | null;
}>;

/** Current predecessor/fork fact and canonical-artifact acquisition boundary. */
export interface CurrentPredecessorProviderV1 {
  getCurrentPredecessorFacts(
    input: CurrentPredecessorRequestV1
  ): Promise<TrustedProviderResultV1<CurrentPredecessorResultV1>>;
}

/** The complete accepted four-port dependency set. */
export interface ChangeContractAdapterDependenciesV1 {
  readonly baseline: CurrentBaselineProviderV1;
  readonly authority: CurrentContractAuthorityVerifierV1;
  readonly capabilities: CurrentCapabilityAuthorityVerifierV1;
  readonly predecessor: CurrentPredecessorProviderV1;
}

export type ChangeContractApprovalDecisionV1 =
  | Readonly<{ state: "cancelled" }>
  | Readonly<{ state: "rejected" }>
  | Readonly<{
      state: "submitted";
      revisionId: ChangeContractRevisionId;
      approvalRef: KnownIdentity;
      approvedAt: string;
    }>;

export type ChangeContractAdapterFailureV1 =
  | Readonly<{
      code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID";
      stage: "proposal_input";
    }>
  | Readonly<{
      code: "B1_ADAPTER_PROPOSAL_LIMIT_EXCEEDED";
      stage: "proposal_input";
    }>
  | Readonly<{
      code: "B1_ADAPTER_APPROVAL_DECISION_INVALID";
      stage: "approval_decision";
    }>
  | Readonly<{
      code: "B1_ADAPTER_APPROVAL_DECISION_LIMIT_EXCEEDED";
      stage: "approval_decision";
    }>
  | Readonly<{
      code: "B1_ADAPTER_BASELINE_UNAVAILABLE";
      stage: "baseline";
    }>
  | Readonly<{
      code: "B1_ADAPTER_CONTRACT_AUTHORITY_UNAVAILABLE";
      stage: "authority";
    }>
  | Readonly<{
      code: "B1_ADAPTER_POLICY_AUTHORITY_INVALID";
      stage: "authority";
    }>
  | Readonly<{
      code: "B1_ADAPTER_CAPABILITY_VERIFICATION_UNAVAILABLE";
      stage: "capability";
    }>
  | Readonly<{
      code: "B1_ADAPTER_PREDECESSOR_UNAVAILABLE";
      stage: "predecessor";
    }>
  | Readonly<{
      code: "B1_ADAPTER_TRUSTED_RESPONSE_INVALID";
      stage: "baseline" | "authority" | "capability" | "predecessor";
    }>;

export type ChangeContractProposalResultV1 =
  | Readonly<{
      ok: true;
      kind: "proposal";
      proposal: ChangeContractProposalV1;
      proposalJson: string;
    }>
  | Readonly<{
      ok: false;
      kind: "contract_rejected";
      diagnostics: readonly ChangeContractDiagnostic[];
    }>
  | Readonly<{
      ok: false;
      kind: "adapter_failure";
      failure: ChangeContractAdapterFailureV1;
    }>;

export type ChangeContractFinalizationResultV1 =
  | Readonly<{
      ok: true;
      kind: "approved";
      contract: ChangeContractV1;
    }>
  | Readonly<{
      ok: false;
      kind: "not_approved";
      decision: "cancelled" | "rejected";
    }>
  | Readonly<{
      ok: false;
      kind: "contract_rejected";
      diagnostics: readonly ChangeContractDiagnostic[];
    }>
  | Readonly<{
      ok: false;
      kind: "adapter_failure";
      failure: ChangeContractAdapterFailureV1;
    }>;

type ProviderStageV1 = "baseline" | "authority" | "capability" | "predecessor";
type ProviderUnavailableCodeV1 =
  | "B1_ADAPTER_BASELINE_UNAVAILABLE"
  | "B1_ADAPTER_CONTRACT_AUTHORITY_UNAVAILABLE"
  | "B1_ADAPTER_CAPABILITY_VERIFICATION_UNAVAILABLE"
  | "B1_ADAPTER_PREDECESSOR_UNAVAILABLE";
type CanonicalRecord = Record<string, ChangeContractCanonicalValue>;

const PROPOSAL_WORKFLOW_LIMITS: ChangeContractPlainDataLimitsV1 = Object.freeze({
  canonicalJsonBytes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.proposalJsonBytes,
  objectKeyBytes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.objectKeyBytes,
  traversalDepth: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.proposalTraversalDepth,
  traversalNodes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.proposalTraversalNodes
});

const APPROVAL_DECISION_LIMITS: ChangeContractPlainDataLimitsV1 = Object.freeze({
  canonicalJsonBytes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.approvalDecisionJsonBytes,
  objectKeyBytes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.objectKeyBytes,
  traversalDepth: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.approvalDecisionTraversalDepth,
  traversalNodes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.approvalDecisionTraversalNodes
});

const PROPOSAL_CHANGED_SECTIONS = Object.freeze([
  "authority",
  "task",
  "baseline",
  "scope",
  "constraints",
  "gates",
  "amendment"
] as const);

function compareCodePoints(left: string, right: string): number {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  while (true) {
    const leftNext = leftIterator.next();
    const rightNext = rightIterator.next();
    if (leftNext.done || rightNext.done) {
      return leftNext.done === rightNext.done ? 0 : leftNext.done ? -1 : 1;
    }
    const compared =
      (leftNext.value.codePointAt(0) ?? 0) -
      (rightNext.value.codePointAt(0) ?? 0);
    if (compared !== 0) {
      return compared;
    }
  }
}

function isCanonicalRecord(
  value: ChangeContractCanonicalValue | undefined
): value is CanonicalRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
  value: Record<string, unknown> | CanonicalRecord,
  expected: readonly string[]
): boolean {
  const keys = Object.keys(value).sort(compareCodePoints);
  const expectedKeys = [...expected].sort(compareCodePoints);
  return keys.length === expectedKeys.length &&
    keys.every((key, index) => key === expectedKeys[index]);
}

function cloneAndFreezePlainData<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(
      value.map((item) => cloneAndFreezePlainData(item))
    ) as T;
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      copy[key] = cloneAndFreezePlainData(
        (value as Record<string, unknown>)[key]
      );
    }
    return Object.freeze(copy) as T;
  }
  return value;
}

function adapterFailure(
  code: ChangeContractAdapterFailureV1["code"],
  stage: ChangeContractAdapterFailureV1["stage"]
): Readonly<{
  ok: false;
  kind: "adapter_failure";
  failure: ChangeContractAdapterFailureV1;
}> {
  return Object.freeze({
    failure: Object.freeze({ code, stage } as ChangeContractAdapterFailureV1),
    kind: "adapter_failure" as const,
    ok: false as const
  });
}

function contractFailure(
  diagnostics: readonly ChangeContractDiagnostic[]
): Readonly<{
  ok: false;
  kind: "contract_rejected";
  diagnostics: readonly ChangeContractDiagnostic[];
}> {
  return Object.freeze({
    diagnostics: Object.freeze(diagnostics.map((item) => Object.freeze({ ...item }))),
    kind: "contract_rejected" as const,
    ok: false as const
  });
}

function oneDiagnostic(
  code: ChangeContractDiagnosticCode,
  fieldPath: string
): ReturnType<typeof contractFailure> {
  return contractFailure([{ code, fieldPath, severity: "error" }]);
}

function validOpaqueId(value: unknown): value is string {
  return typeof value === "string" &&
    Buffer.byteLength(value, "utf8") <= CHANGE_CONTRACT_V1_LIMITS.identityBytes &&
    /^[a-z][a-z0-9._:-]{0,255}$/u.test(value);
}

function validRevisionId(value: unknown): value is ChangeContractRevisionId {
  return typeof value === "string" &&
    Buffer.byteLength(value, "utf8") <= CHANGE_CONTRACT_V1_LIMITS.identityBytes &&
    new RegExp(`^${CHANGE_CONTRACT_REVISION_PREFIX}[0-9a-f]{64}$`, "u").test(value);
}

function validKnownIdentity(value: unknown): value is KnownIdentity {
  return isPlainRecord(value) &&
    hasExactKeys(value, ["state", "value"]) &&
    value.state === "known" &&
    validOpaqueId(value.value);
}

function validCanonicalTimestamp(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

function invalidAdmissionIsLimit(
  issues: readonly { readonly code: ChangeContractDiagnosticCode }[]
): boolean {
  return issues.some((issue) => issue.code === "B1_CONTRACT_LIMIT_EXCEEDED");
}

type DecisionAdmissionV1 =
  | Readonly<{ ok: true; decision: ChangeContractApprovalDecisionV1 }>
  | Readonly<{
      ok: false;
      result: Extract<ChangeContractFinalizationResultV1, { kind: "adapter_failure" }>;
    }>;

function admitApprovalDecisionV1(decisionJson: string): DecisionAdmissionV1 {
  const admitted = admitChangeContractPlainDataJsonTextV1(
    decisionJson,
    APPROVAL_DECISION_LIMITS
  );
  if (!admitted.ok) {
    const limit = invalidAdmissionIsLimit(admitted.issues);
    return Object.freeze({
      ok: false as const,
      result: adapterFailure(
        limit
          ? "B1_ADAPTER_APPROVAL_DECISION_LIMIT_EXCEEDED"
          : "B1_ADAPTER_APPROVAL_DECISION_INVALID",
        "approval_decision"
      )
    });
  }
  if (
    hasDuplicateChangeContractJsonObjectMembersV1(decisionJson) ||
    !isCanonicalRecord(admitted.value)
  ) {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure(
        "B1_ADAPTER_APPROVAL_DECISION_INVALID",
        "approval_decision"
      )
    });
  }
  const value = admitted.value;
  if (
    (value.state === "cancelled" || value.state === "rejected") &&
    hasExactKeys(value, ["state"])
  ) {
    return Object.freeze({
      decision: Object.freeze({ state: value.state }),
      ok: true as const
    });
  }
  if (
    value.state !== "submitted" ||
    !hasExactKeys(value, ["approvalRef", "approvedAt", "revisionId", "state"]) ||
    !validRevisionId(value.revisionId) ||
    !validKnownIdentity(value.approvalRef) ||
    !validCanonicalTimestamp(value.approvedAt)
  ) {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure(
        "B1_ADAPTER_APPROVAL_DECISION_INVALID",
        "approval_decision"
      )
    });
  }
  return Object.freeze({
    decision: cloneAndFreezePlainData({
      approvalRef: value.approvalRef,
      approvedAt: value.approvedAt,
      revisionId: value.revisionId,
      state: "submitted" as const
    }),
    ok: true as const
  });
}

function proposalReviewHasValidShape(
  value: ChangeContractCanonicalValue,
  projection: ChangeContractProposalV1["semanticProjection"]
): boolean {
  if (!isCanonicalRecord(value) || !hasExactKeys(value, [
    "limits",
    "predecessor",
    "requiredFilesystemCapabilities"
  ])) {
    return false;
  }
  const limits = value.limits;
  const predecessor = value.predecessor;
  const capabilities = value.requiredFilesystemCapabilities;
  if (
    !isCanonicalRecord(limits) ||
    !hasExactKeys(limits, Object.keys(CHANGE_CONTRACT_V1_LIMITS)) ||
    Object.entries(CHANGE_CONTRACT_V1_LIMITS).some(
      ([key, expected]) => limits[key] !== expected
    ) ||
    !isCanonicalRecord(predecessor) ||
    !hasExactKeys(predecessor, ["changedSections", "state"]) ||
    !Array.isArray(predecessor.changedSections) ||
    !Array.isArray(capabilities)
  ) {
    return false;
  }
  const expectedCapabilities = deriveRequiredFilesystemCapabilitiesV1(
    projection.scope
  ).filter(
    (capability): capability is "filesystem_read" | "filesystem_write" =>
      capability === "filesystem_read" || capability === "filesystem_write"
  );
  if (
    capabilities.length !== expectedCapabilities.length ||
    !capabilities.every((item, index) => item === expectedCapabilities[index])
  ) {
    return false;
  }
  const changed = predecessor.changedSections;
  if (
    !changed.every((item) =>
      typeof item === "string" && PROPOSAL_CHANGED_SECTIONS.includes(
        item as (typeof PROPOSAL_CHANGED_SECTIONS)[number]
      )
    ) ||
    new Set(changed).size !== changed.length ||
    changed.some((item, index) => index > 0 &&
      PROPOSAL_CHANGED_SECTIONS.indexOf(
        changed[index - 1] as (typeof PROPOSAL_CHANGED_SECTIONS)[number]
      ) >= PROPOSAL_CHANGED_SECTIONS.indexOf(
        item as (typeof PROPOSAL_CHANGED_SECTIONS)[number]
      )
    )
  ) {
    return false;
  }
  if (projection.sequence === 1) {
    return predecessor.state === "initial" &&
      changed.length === PROPOSAL_CHANGED_SECTIONS.length &&
      changed.every((item, index) => item === PROPOSAL_CHANGED_SECTIONS[index]);
  }
  return predecessor.state === "successor";
}

type ProposalAdmissionV1 =
  | Readonly<{ ok: true; proposal: ChangeContractProposalV1 }>
  | Readonly<{
      ok: false;
      result: Extract<ChangeContractFinalizationResultV1, { ok: false }>;
    }>;

function admitProposalWorkflowV1(proposalJson: string): ProposalAdmissionV1 {
  const admitted = admitChangeContractPlainDataJsonTextV1(
    proposalJson,
    PROPOSAL_WORKFLOW_LIMITS
  );
  if (!admitted.ok) {
    const limit = invalidAdmissionIsLimit(admitted.issues);
    return Object.freeze({
      ok: false as const,
      result: adapterFailure(
        limit
          ? "B1_ADAPTER_PROPOSAL_LIMIT_EXCEEDED"
          : "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        "proposal_input"
      )
    });
  }
  const canonical = canonicalizeValidatedChangeContractPlainDataV1(
    admitted.value,
    PROPOSAL_WORKFLOW_LIMITS
  );
  if (
    !canonical.ok ||
    canonical.json !== proposalJson ||
    hasDuplicateChangeContractJsonObjectMembersV1(proposalJson) ||
    !isCanonicalRecord(admitted.value) ||
    !hasExactKeys(admitted.value, [
      "approval",
      "candidateRevisionId",
      "canonicalSemanticJson",
      "kind",
      "review",
      "semanticProjection",
      "state"
    ])
  ) {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID", "proposal_input")
    });
  }
  const value = admitted.value;
  const approval = value.approval;
  const semanticProjectionValue = value.semanticProjection;
  const review = value.review;
  if (
    value.kind !== "change_contract_v1_proposal" ||
    value.state !== "pending_approval" ||
    !isCanonicalRecord(approval) ||
    !hasExactKeys(approval, ["approvalRef", "approvedAt", "state"]) ||
    approval.state !== "pending" ||
    approval.approvalRef !== null ||
    approval.approvedAt !== null ||
    typeof value.canonicalSemanticJson !== "string" ||
    !validRevisionId(value.candidateRevisionId) ||
    semanticProjectionValue === undefined ||
    review === undefined
  ) {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID", "proposal_input")
    });
  }
  const validatedProjection = validateChangeContractSemanticProjectionV1(
    semanticProjectionValue
  );
  if (!validatedProjection.ok) {
    return Object.freeze({
      ok: false as const,
      result: contractFailure(validatedProjection.diagnostics)
    });
  }
  let canonicalSemanticJson: string;
  let candidateRevisionId: ChangeContractRevisionId;
  try {
    canonicalSemanticJson = canonicalValidatedChangeContractSemanticJsonV1(
      validatedProjection.projection
    );
    candidateRevisionId = computeValidatedChangeContractSemanticRevisionIdV1(
      validatedProjection.projection
    );
  } catch {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID", "proposal_input")
    });
  }
  if (
    canonicalSemanticJson !== value.canonicalSemanticJson ||
    candidateRevisionId !== value.candidateRevisionId ||
    !proposalReviewHasValidShape(review, validatedProjection.projection)
  ) {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID", "proposal_input")
    });
  }
  return Object.freeze({
    ok: true as const,
    proposal: cloneAndFreezePlainData({
      approval: {
        approvalRef: null,
        approvedAt: null,
        state: "pending" as const
      },
      candidateRevisionId,
      canonicalSemanticJson,
      kind: "change_contract_v1_proposal" as const,
      review,
      semanticProjection: validatedProjection.projection,
      state: "pending_approval" as const
    }) as unknown as ChangeContractProposalV1
  });
}

type SettledProviderV1 =
  | Readonly<{ ok: true; value: unknown }>
  | Readonly<{
      ok: false;
      result: Extract<ChangeContractFinalizationResultV1, { kind: "adapter_failure" }>;
    }>;

async function settleProviderV1(
  call: () => Promise<unknown>,
  stage: ProviderStageV1,
  unavailableCode: ProviderUnavailableCodeV1
): Promise<SettledProviderV1> {
  let response: unknown;
  try {
    response = await call();
  } catch {
    return Object.freeze({
      ok: false as const,
      result: adapterFailure(unavailableCode, stage)
    });
  }
  try {
    if (!isPlainRecord(response)) {
      throw new TypeError();
    }
    if (response.ok === false && hasExactKeys(response, ["ok", "reason"])) {
      if (response.reason === "unavailable") {
        return Object.freeze({
          ok: false as const,
          result: adapterFailure(unavailableCode, stage)
        });
      }
      if (response.reason === "invalid_response") {
        return Object.freeze({
          ok: false as const,
          result: adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", stage)
        });
      }
    }
    if (response.ok === true && hasExactKeys(response, ["ok", "value"])) {
      return Object.freeze({ ok: true as const, value: response.value });
    }
  } catch {
    // The provider returned a value that cannot satisfy the closed contract.
  }
  return Object.freeze({
    ok: false as const,
    result: adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", stage)
  });
}

function validGenerationIdentity(value: unknown): boolean {
  if (!isPlainRecord(value) || !hasExactKeys(value, ["state", "value"])) {
    return false;
  }
  if (value.state === "known") {
    return validOpaqueId(value.value);
  }
  return (
    value.state === "unknown" ||
    value.state === "unavailable" ||
    value.state === "not_applicable"
  ) && value.value === null;
}

function validCurrentBaseline(value: unknown): value is CurrentBaselineFactsV1 {
  if (!isPlainRecord(value) || !hasExactKeys(value, [
    "analysisContextId",
    "canonicalRootHash",
    "generationId",
    "overlayId",
    "profiles",
    "projectId",
    "revision",
    "stagedOverlayId",
    "unstagedOverlayId",
    "worktreeId"
  ])) {
    return false;
  }
  const profiles = value.profiles;
  if (
    !validOpaqueId(value.analysisContextId) ||
    typeof value.canonicalRootHash !== "string" ||
    !/^[0-9a-f]{64}$/u.test(value.canonicalRootHash) ||
    !validGenerationIdentity(value.generationId) ||
    !validOpaqueId(value.overlayId) ||
    !Array.isArray(profiles) ||
    profiles.length > CHANGE_CONTRACT_V1_LIMITS.profiles ||
    !profiles.every(validOpaqueId) ||
    new Set(profiles).size !== profiles.length ||
    profiles.some((item, index) => index > 0 &&
      compareCodePoints(profiles[index - 1] as string, item as string) >= 0
    ) ||
    !validOpaqueId(value.projectId) ||
    typeof value.revision !== "string" ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value.revision) ||
    !validOpaqueId(value.stagedOverlayId) ||
    !validOpaqueId(value.unstagedOverlayId) ||
    !validOpaqueId(value.worktreeId)
  ) {
    return false;
  }
  return true;
}

function validAuthorityVerification(
  value: unknown
): value is CurrentContractAuthorityVerificationV1 {
  return isPlainRecord(value) &&
    hasExactKeys(value, ["state"]) &&
    (
      value.state === "active" ||
      value.state === "policy_owner_invalid" ||
      value.state === "approval_invalid" ||
      value.state === "approval_revoked"
    );
}

function validCapabilityFact(value: unknown): value is CapabilityAuthorityFactV1 {
  return isPlainRecord(value) &&
    hasExactKeys(value, ["authorityRef", "capability", "valid"]) &&
    typeof value.capability === "string" &&
    CAPABILITY_CODES.includes(value.capability as CapabilityCode) &&
    validOpaqueId(value.authorityRef) &&
    typeof value.valid === "boolean";
}

function capabilityFactsExactlyCover(
  requirements: readonly AuthorityRequirementV1[],
  value: unknown
): value is readonly CapabilityAuthorityFactV1[] {
  if (!Array.isArray(value) || value.length !== requirements.length) {
    return false;
  }
  const expected = new Set(requirements.map((requirement) =>
    `${requirement.capability}\u0000${requirement.authorityRef.value}`
  ));
  const actual = new Set<string>();
  for (const fact of value) {
    if (!validCapabilityFact(fact)) {
      return false;
    }
    const key = `${fact.capability}\u0000${fact.authorityRef}`;
    if (!expected.has(key) || actual.has(key)) {
      return false;
    }
    actual.add(key);
  }
  return actual.size === expected.size;
}

function validPredecessorFacts(
  value: unknown
): value is TrustedPredecessorFactsV1 | null {
  if (value === null) {
    return true;
  }
  if (!isPlainRecord(value) || !hasExactKeys(value, [
    "contractId",
    "forkDetected",
    "resolved",
    "revisionId",
    "sequence"
  ])) {
    return false;
  }
  return typeof value.resolved === "boolean" &&
    typeof value.forkDetected === "boolean" &&
    (value.contractId === null || validOpaqueId(value.contractId)) &&
    (value.revisionId === null || validRevisionId(value.revisionId)) &&
    (
      value.sequence === null ||
      (
        typeof value.sequence === "number" &&
        Number.isSafeInteger(value.sequence) &&
        value.sequence > 0 &&
        value.sequence <= CHANGE_CONTRACT_V1_LIMITS.maximumSequence
      )
    );
}

function validCurrentPredecessorResult(
  value: unknown
): value is CurrentPredecessorResultV1 {
  return isPlainRecord(value) &&
    hasExactKeys(value, ["facts", "serializedPredecessor"]) &&
    validPredecessorFacts(value.facts) &&
    (
      value.serializedPredecessor === null ||
      typeof value.serializedPredecessor === "string"
    );
}

function predecessorArtifactMatchesCurrentFacts(
  successor: ChangeContractV1,
  predecessor: ChangeContractV1 | null,
  facts: TrustedPredecessorFactsV1 | null
): boolean {
  if (successor.sequence === 1) {
    return predecessor === null && (
      facts === null ||
      (
        !facts.resolved &&
        facts.contractId === null &&
        facts.revisionId === null &&
        facts.sequence === null
      )
    );
  }
  return predecessor !== null &&
    facts !== null &&
    predecessor.contractId === successor.contractId &&
    predecessor.revisionId === successor.predecessorRevisionId &&
    predecessor.sequence === successor.sequence - 1 &&
    facts.contractId === predecessor.contractId &&
    facts.revisionId === predecessor.revisionId &&
    facts.sequence === predecessor.sequence;
}

function changedSectionsExactlyMatch(
  submitted: ChangeContractProposalV1["review"]["predecessor"]["changedSections"],
  expected: ChangeContractProposalV1["review"]["predecessor"]["changedSections"]
): boolean {
  return submitted.length === expected.length &&
    submitted.every((section, index) => section === expected[index]);
}

/**
 * Creates one non-authoritative proposal after a fresh, exact baseline read.
 * It performs no approval submission, task action, persistence, or export.
 */
export async function createChangeContractProposalV1(
  termsJson: string,
  predecessorCanonicalJson: string | null,
  dependencies: Pick<ChangeContractAdapterDependenciesV1, "baseline">
): Promise<ChangeContractProposalResultV1> {
  const prepared = prepareChangeContractProposalTermsV1(
    termsJson,
    predecessorCanonicalJson
  );
  if (!prepared.ok) {
    return prepared;
  }
  const baselineResult = await settleProviderV1(
    () => dependencies.baseline.getCurrentBaseline(),
    "baseline",
    "B1_ADAPTER_BASELINE_UNAVAILABLE"
  );
  if (!baselineResult.ok) {
    return baselineResult.result;
  }
  let currentBaseline: CurrentBaselineFactsV1;
  try {
    if (!validCurrentBaseline(baselineResult.value)) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "baseline");
    }
    currentBaseline = cloneAndFreezePlainData(baselineResult.value);
  } catch {
    return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "baseline");
  }
  return buildChangeContractProposalV1(prepared.prepared, currentBaseline);
}

/**
 * Finalizes an admitted proposal only after the accepted sequential current
 * fact checks. A successful result is an approved artifact, never action
 * authority, and this function has no action-capable dependency.
 */
export async function finalizeChangeContractProposalV1(
  proposalJson: string,
  decisionJson: string,
  dependencies: ChangeContractAdapterDependenciesV1
): Promise<ChangeContractFinalizationResultV1> {
  const admittedDecision = admitApprovalDecisionV1(decisionJson);
  if (!admittedDecision.ok) {
    return admittedDecision.result;
  }
  if (admittedDecision.decision.state !== "submitted") {
    return Object.freeze({
      decision: admittedDecision.decision.state,
      kind: "not_approved" as const,
      ok: false as const
    });
  }

  const admittedProposal = admitProposalWorkflowV1(proposalJson);
  if (!admittedProposal.ok) {
    return admittedProposal.result;
  }
  const proposal = admittedProposal.proposal;
  const decision = admittedDecision.decision;
  if (decision.revisionId !== proposal.candidateRevisionId) {
    return oneDiagnostic(
      "B1_CONTRACT_APPROVAL_INVALID",
      "/authority/approvalRef"
    );
  }

  const candidate = assembleChangeContractCandidateV1(
    proposal,
    decision.approvalRef,
    decision.approvedAt
  );
  const serializedCandidate = canonicalizeValidatedChangeContractPlainDataV1(
    candidate,
    CHANGE_CONTRACT_V1_LIMITS
  );
  if (!serializedCandidate.ok) {
    return adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID", "proposal_input");
  }
  const validatedCandidate = validateChangeContractV1(serializedCandidate.json);
  if (!validatedCandidate.ok) {
    return contractFailure(validatedCandidate.diagnostics);
  }
  const contract = validatedCandidate.contract;

  const baselineResult = await settleProviderV1(
    () => dependencies.baseline.getCurrentBaseline(),
    "baseline",
    "B1_ADAPTER_BASELINE_UNAVAILABLE"
  );
  if (!baselineResult.ok) {
    return baselineResult.result;
  }
  let currentBaseline: CurrentBaselineFactsV1;
  try {
    if (!validCurrentBaseline(baselineResult.value)) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "baseline");
    }
    currentBaseline = cloneAndFreezePlainData(baselineResult.value);
  } catch {
    return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "baseline");
  }
  const baselineDecision = compareChangeContractBaselineV1(
    contract,
    currentBaseline
  );
  if (!baselineDecision.ok) {
    return contractFailure(baselineDecision.diagnostics);
  }

  const authorityRequest = cloneAndFreezePlainData({
    approvalRef: contract.authority.approvalRef,
    approvedAt: contract.authority.approvedAt,
    commissioningAuthorityRef: contract.authority.commissioningAuthorityRef,
    delegationRef: contract.authority.delegationRef,
    policyOwnerRef: contract.authority.policyOwnerRef,
    revisionId: contract.revisionId
  }) satisfies CurrentContractAuthorityVerificationRequestV1;
  const authorityResult = await settleProviderV1(
    () => dependencies.authority.verifyCurrentAuthority(authorityRequest),
    "authority",
    "B1_ADAPTER_CONTRACT_AUTHORITY_UNAVAILABLE"
  );
  if (!authorityResult.ok) {
    return authorityResult.result;
  }
  let authorityVerification: CurrentContractAuthorityVerificationV1;
  try {
    if (!validAuthorityVerification(authorityResult.value)) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "authority");
    }
    authorityVerification = cloneAndFreezePlainData(authorityResult.value);
  } catch {
    return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "authority");
  }
  if (authorityVerification.state === "policy_owner_invalid") {
    return adapterFailure("B1_ADAPTER_POLICY_AUTHORITY_INVALID", "authority");
  }
  if (authorityVerification.state !== "active") {
    const authorityDecision = evaluateChangeContractAuthorityV1(contract, {
      approvalRevoked: authorityVerification.state === "approval_revoked",
      approvalValid: authorityVerification.state === "approval_revoked",
      capabilityAuthorities: []
    });
    return contractFailure(authorityDecision.diagnostics);
  }

  const requirements = cloneAndFreezePlainData(
    contract.constraints.authorityRequirements
  );
  const capabilityResult = await settleProviderV1(
    () => dependencies.capabilities.verifyCurrentCapabilities(requirements),
    "capability",
    "B1_ADAPTER_CAPABILITY_VERIFICATION_UNAVAILABLE"
  );
  if (!capabilityResult.ok) {
    return capabilityResult.result;
  }
  let capabilityFacts: readonly CapabilityAuthorityFactV1[];
  try {
    if (!capabilityFactsExactlyCover(requirements, capabilityResult.value)) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "capability");
    }
    capabilityFacts = cloneAndFreezePlainData(capabilityResult.value);
  } catch {
    return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "capability");
  }
  const capabilityDecision = evaluateChangeContractAuthorityV1(contract, {
    approvalRevoked: false,
    approvalValid: true,
    capabilityAuthorities: capabilityFacts
  });
  if (!capabilityDecision.ok) {
    return contractFailure(capabilityDecision.diagnostics);
  }

  const predecessorRequest = cloneAndFreezePlainData({
    contractId: contract.contractId,
    predecessorRevisionId: contract.predecessorRevisionId,
    sequence: contract.sequence
  }) satisfies CurrentPredecessorRequestV1;
  const predecessorResult = await settleProviderV1(
    () => dependencies.predecessor.getCurrentPredecessorFacts(predecessorRequest),
    "predecessor",
    "B1_ADAPTER_PREDECESSOR_UNAVAILABLE"
  );
  if (!predecessorResult.ok) {
    return predecessorResult.result;
  }
  let currentPredecessor: CurrentPredecessorResultV1;
  try {
    if (!validCurrentPredecessorResult(predecessorResult.value)) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "predecessor");
    }
    currentPredecessor = cloneAndFreezePlainData(predecessorResult.value);
  } catch {
    return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "predecessor");
  }
  let validatedPredecessor: ChangeContractV1 | null = null;
  if (contract.sequence === 1) {
    if (currentPredecessor.serializedPredecessor !== null) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "predecessor");
    }
  } else {
    if (currentPredecessor.serializedPredecessor === null) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "predecessor");
    }
    const validation = validateChangeContractV1(
      currentPredecessor.serializedPredecessor
    );
    if (!validation.ok) {
      return adapterFailure("B1_ADAPTER_TRUSTED_RESPONSE_INVALID", "predecessor");
    }
    validatedPredecessor = validation.contract;
  }
  const predecessorDecision = validateChangeContractPredecessorV1(
    contract,
    currentPredecessor.facts
  );
  if (!predecessorDecision.ok) {
    return contractFailure(predecessorDecision.diagnostics);
  }
  if (!predecessorArtifactMatchesCurrentFacts(
    contract,
    validatedPredecessor,
    currentPredecessor.facts
  )) {
    return oneDiagnostic(
      "B1_CONTRACT_AMENDMENT_CHAIN_INVALID",
      "/predecessorRevisionId"
    );
  }
  const expectedChangedSections =
    deriveChangeContractProposalChangedSectionsV1(
      proposal.semanticProjection,
      validatedPredecessor
    );
  if (!changedSectionsExactlyMatch(
    proposal.review.predecessor.changedSections,
    expectedChangedSections
  )) {
    return adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID", "proposal_input");
  }

  return Object.freeze({
    contract,
    kind: "approved" as const,
    ok: true as const
  });
}
