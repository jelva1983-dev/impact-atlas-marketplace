import {
  AMENDMENT_KINDS,
  BUDGET_CODES,
  CAPABILITY_CODES,
  CHANGE_CONTRACT_LIMITS_VERSION,
  CHANGE_CONTRACT_POLICY_VERSION,
  CHANGE_CONTRACT_SCHEMA_VERSION,
  CHANGE_CONTRACT_V1_LIMITS,
  EVIDENCE_KINDS,
  GATE_KINDS,
  PROHIBITION_CODES,
  SCOPE_OPERATIONS,
  SCOPE_SELECTOR_KINDS,
  type ChangeContractAmendmentV1,
  type ChangeContractAuthorityV1,
  type ChangeContractConstraintsV1,
  type ChangeContractDiagnostic,
  type ChangeContractGatesV1,
  type ChangeContractRevisionId,
  type ChangeContractScopeV1,
  type ChangeContractSemanticProjectionV1,
  type ChangeContractV1,
  type CurrentBaselineFactsV1,
  type KnownIdentity,
  type OpaqueId,
  type PurposeCode,
  type ScopeSelectorV1
} from "./change-contract-domain.js";
import {
  admitChangeContractJsonTextV1,
  canonicalizeValidatedChangeContractPlainDataV1,
  canonicalValidatedChangeContractSemanticJsonV1,
  computeValidatedChangeContractSemanticRevisionIdV1,
  type ChangeContractCanonicalValue
} from "./change-contract-canonical-json.js";
import {
  compareScopeSelectorsV1,
  deriveRequiredFilesystemCapabilitiesV1
} from "./change-contract-scope.js";
import {
  validateChangeContractSemanticProjectionV1,
  validateChangeContractV1
} from "./change-contract-validator.js";

export const CHANGE_CONTRACT_ADAPTER_V1_LIMITS = Object.freeze({
  proposalTermsJsonBytes: 65_536,
  predecessorCanonicalJsonBytes: 65_536,
  proposalJsonBytes: 262_144,
  approvalDecisionJsonBytes: 2_048,
  proposalTermsTraversalNodes: 4_096,
  proposalTraversalNodes: 4_256,
  approvalDecisionTraversalNodes: 32,
  proposalTermsTraversalDepth: 32,
  proposalTraversalDepth: 36,
  approvalDecisionTraversalDepth: 8,
  objectKeyBytes: 64
} as const);

export interface ChangeContractCommissioningIntentV1 {
  readonly purposeCode: PurposeCode;
  readonly summary: string;
}

export interface ChangeContractProposalTermsV1 {
  readonly contractId: OpaqueId;
  readonly sequence: number;
  readonly predecessorRevisionId: ChangeContractRevisionId | null;
  readonly authority: Omit<
    ChangeContractAuthorityV1,
    "approvalRef" | "approvedAt"
  >;
  readonly intent: ChangeContractCommissioningIntentV1;
  readonly scope: ChangeContractScopeV1;
  readonly constraints: ChangeContractConstraintsV1;
  readonly gates: ChangeContractGatesV1;
  readonly amendment: ChangeContractAmendmentV1;
}

export type ChangeContractProposalChangedSectionV1 =
  | "authority"
  | "task"
  | "baseline"
  | "scope"
  | "constraints"
  | "gates"
  | "amendment";

export interface ChangeContractProposalReviewV1 {
  readonly limits: typeof CHANGE_CONTRACT_V1_LIMITS;
  readonly requiredFilesystemCapabilities: readonly (
    | "filesystem_read"
    | "filesystem_write"
  )[];
  readonly predecessor: Readonly<{
    state: "initial" | "successor";
    changedSections: readonly ChangeContractProposalChangedSectionV1[];
  }>;
}

export interface ChangeContractProposalV1 {
  readonly kind: "change_contract_v1_proposal";
  readonly state: "pending_approval";
  readonly semanticProjection: ChangeContractSemanticProjectionV1;
  readonly canonicalSemanticJson: string;
  readonly candidateRevisionId: ChangeContractRevisionId;
  readonly approval: Readonly<{
    state: "pending";
    approvalRef: null;
    approvedAt: null;
  }>;
  readonly review: ChangeContractProposalReviewV1;
}

export type ChangeContractProposalInputFailureV1 = Readonly<{
  code:
    | "B1_ADAPTER_PROPOSAL_INPUT_INVALID"
    | "B1_ADAPTER_PROPOSAL_LIMIT_EXCEEDED";
  stage: "proposal_input";
}>;

type ChangeContractProposalCoreFailureV1 =
  | Readonly<{
      ok: false;
      kind: "contract_rejected";
      diagnostics: readonly ChangeContractDiagnostic[];
    }>
  | Readonly<{
      ok: false;
      kind: "adapter_failure";
      failure: ChangeContractProposalInputFailureV1;
    }>;

declare const PREPARED_CHANGE_CONTRACT_PROPOSAL_TERMS_V1: unique symbol;
export type PreparedChangeContractProposalTermsV1 = Readonly<{
  normalizedTerms: Readonly<Record<string, ChangeContractCanonicalValue>>;
  predecessor: ChangeContractV1 | null;
  readonly [PREPARED_CHANGE_CONTRACT_PROPOSAL_TERMS_V1]: true;
}>;

export type ChangeContractProposalPreparationResultV1 =
  | Readonly<{
      ok: true;
      prepared: PreparedChangeContractProposalTermsV1;
    }>
  | ChangeContractProposalCoreFailureV1;

export type ChangeContractProposalBuildResultV1 =
  | Readonly<{
      ok: true;
      kind: "proposal";
      proposal: ChangeContractProposalV1;
      proposalJson: string;
    }>
  | ChangeContractProposalCoreFailureV1;

type CanonicalRecord = Record<string, ChangeContractCanonicalValue>;

const PROPOSAL_SECTION_ORDER = Object.freeze([
  "authority",
  "task",
  "baseline",
  "scope",
  "constraints",
  "gates",
  "amendment"
] as const satisfies readonly ChangeContractProposalChangedSectionV1[]);

const PROPOSAL_WORKFLOW_LIMITS = Object.freeze({
  canonicalJsonBytes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.proposalJsonBytes,
  traversalNodes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.proposalTraversalNodes,
  traversalDepth: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.proposalTraversalDepth,
  objectKeyBytes: CHANGE_CONTRACT_ADAPTER_V1_LIMITS.objectKeyBytes
});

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

function isRecord(value: ChangeContractCanonicalValue): value is CanonicalRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(
  value: ChangeContractCanonicalValue,
  expected: readonly string[]
): value is CanonicalRecord {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value).sort(compareCodePoints);
  const sortedExpected = [...expected].sort(compareCodePoints);
  return keys.length === sortedExpected.length &&
    keys.every((key, index) => key === sortedExpected[index]);
}

function arrayHasShape(
  value: ChangeContractCanonicalValue,
  predicate: (item: ChangeContractCanonicalValue) => boolean
): boolean {
  return Array.isArray(value) && value.every(predicate);
}

function identityHasShape(value: ChangeContractCanonicalValue): boolean {
  return hasExactKeys(value, ["state", "value"]);
}

function selectorHasShape(value: ChangeContractCanonicalValue): boolean {
  return hasExactKeys(value, ["kind", "operations", "path", "selectorId"]) &&
    Array.isArray(value.operations);
}

function requirementHasShape(value: ChangeContractCanonicalValue): boolean {
  return hasExactKeys(value, ["authorityRef", "capability"]) &&
    identityHasShape(value.authorityRef as ChangeContractCanonicalValue);
}

function budgetHasShape(value: ChangeContractCanonicalValue): boolean {
  return hasExactKeys(value, ["budgetCode", "maximum"]);
}

function gateHasShape(value: ChangeContractCanonicalValue): boolean {
  return hasExactKeys(value, [
    "description",
    "expectedEvidence",
    "gateId",
    "kind"
  ]) && Array.isArray(value.expectedEvidence as ChangeContractCanonicalValue);
}

function proposalTermsHaveClosedShape(
  value: ChangeContractCanonicalValue
): value is CanonicalRecord {
  if (!hasExactKeys(value, [
    "amendment",
    "authority",
    "constraints",
    "contractId",
    "gates",
    "intent",
    "predecessorRevisionId",
    "scope",
    "sequence"
  ])) {
    return false;
  }
  const authority = value.authority as ChangeContractCanonicalValue;
  const intent = value.intent as ChangeContractCanonicalValue;
  const scope = value.scope as ChangeContractCanonicalValue;
  const constraints = value.constraints as ChangeContractCanonicalValue;
  const gates = value.gates as ChangeContractCanonicalValue;
  const amendment = value.amendment as ChangeContractCanonicalValue;
  if (!hasExactKeys(authority, [
      "commissioningAuthorityRef",
      "delegationRef",
      "policyOwnerRef"
    ]) || !hasExactKeys(intent, ["purposeCode", "summary"]) ||
    !hasExactKeys(scope, ["excluded", "included", "resolution"]) ||
    !hasExactKeys(constraints, [
      "authorityRequirements",
      "budgets",
      "prohibitions",
      "unspecifiedCapability"
    ]) || !hasExactKeys(gates, ["entry", "evaluation", "exit"]) ||
    !hasExactKeys(amendment, [
      "kind",
      "prospectiveOnly",
      "rationale",
      "reasonCode"
    ])) {
    return false;
  }
  return identityHasShape(authority.commissioningAuthorityRef as ChangeContractCanonicalValue) &&
    identityHasShape(authority.delegationRef as ChangeContractCanonicalValue) &&
    identityHasShape(authority.policyOwnerRef as ChangeContractCanonicalValue) &&
    arrayHasShape(scope.included as ChangeContractCanonicalValue, selectorHasShape) &&
    arrayHasShape(scope.excluded as ChangeContractCanonicalValue, selectorHasShape) &&
    arrayHasShape(
      constraints.authorityRequirements as ChangeContractCanonicalValue,
      requirementHasShape
    ) &&
    arrayHasShape(constraints.budgets as ChangeContractCanonicalValue, budgetHasShape) &&
    Array.isArray(constraints.prohibitions as ChangeContractCanonicalValue) &&
    arrayHasShape(gates.entry as ChangeContractCanonicalValue, gateHasShape) &&
    arrayHasShape(gates.exit as ChangeContractCanonicalValue, gateHasShape);
}

function scanJsonStringEnd(input: string, start: number): number {
  let escaped = false;
  for (let index = start + 1; index < input.length; index += 1) {
    const current = input[index];
    if (escaped) {
      escaped = false;
    } else if (current === "\\") {
      escaped = true;
    } else if (current === '"') {
      return index + 1;
    }
  }
  return -1;
}

interface JsonObjectFrame {
  readonly kind: "object";
  readonly keys: Set<string>;
  state: "key_or_end" | "colon" | "value" | "comma_or_end";
}

interface JsonArrayFrame {
  readonly kind: "array";
  state: "value_or_end" | "comma_or_end";
}

type JsonFrame = JsonObjectFrame | JsonArrayFrame;

export function hasDuplicateChangeContractJsonObjectMembersV1(
  input: string
): boolean {
  const frames: JsonFrame[] = [];
  let rootConsumed = false;
  let index = 0;

  const beginValue = (): void => {
    const parent = frames.at(-1);
    if (parent === undefined) {
      rootConsumed = true;
    } else if (parent.kind === "object") {
      parent.state = "comma_or_end";
    } else {
      parent.state = "comma_or_end";
    }
  };

  while (index < input.length) {
    const current = input[index];
    if (/\s/u.test(current ?? "")) {
      index += 1;
      continue;
    }
    const frame = frames.at(-1);
    if (frame?.kind === "object" && frame.state === "key_or_end") {
      if (current === "}") {
        frames.pop();
        index += 1;
        continue;
      }
      if (current !== '"') {
        return true;
      }
      const end = scanJsonStringEnd(input, index);
      if (end < 0) {
        return true;
      }
      const key = JSON.parse(input.slice(index, end)) as string;
      if (frame.keys.has(key)) {
        return true;
      }
      frame.keys.add(key);
      frame.state = "colon";
      index = end;
      continue;
    }
    if (frame?.kind === "object" && frame.state === "colon") {
      if (current !== ":") {
        return true;
      }
      frame.state = "value";
      index += 1;
      continue;
    }
    if (
      frame !== undefined &&
      ((frame.kind === "object" && frame.state === "comma_or_end") ||
        (frame.kind === "array" && frame.state === "comma_or_end"))
    ) {
      const closing = frame.kind === "object" ? "}" : "]";
      if (current === closing) {
        frames.pop();
        index += 1;
        continue;
      }
      if (current !== ",") {
        return true;
      }
      frame.state = frame.kind === "object" ? "key_or_end" : "value_or_end";
      index += 1;
      continue;
    }
    if (frame?.kind === "array" && frame.state === "value_or_end" && current === "]") {
      frames.pop();
      index += 1;
      continue;
    }
    if (frame === undefined && rootConsumed) {
      return true;
    }
    beginValue();
    if (current === "{") {
      frames.push({ kind: "object", keys: new Set<string>(), state: "key_or_end" });
      index += 1;
    } else if (current === "[") {
      frames.push({ kind: "array", state: "value_or_end" });
      index += 1;
    } else if (current === '"') {
      const end = scanJsonStringEnd(input, index);
      if (end < 0) {
        return true;
      }
      index = end;
    } else {
      while (index < input.length && !/[\s,\]}]/u.test(input[index] ?? "")) {
        index += 1;
      }
    }
  }
  return frames.length !== 0 || !rootConsumed;
}

function cloneCanonicalValue<T extends ChangeContractCanonicalValue>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneCanonicalValue(item)) as unknown as T;
  }
  if (isRecord(value)) {
    const result: CanonicalRecord = {};
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      result[key] = cloneCanonicalValue(value[key] as ChangeContractCanonicalValue);
    }
    return result as T;
  }
  return value;
}

function deepFreezePlainData<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      deepFreezePlainData(child);
    }
    Object.freeze(value);
  }
  return value;
}

function exactCanonicalKey(value: ChangeContractCanonicalValue): string {
  return JSON.stringify(value);
}

function dedupeExact<T extends ChangeContractCanonicalValue>(
  values: readonly T[]
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    const key = exactCanonicalKey(value);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(value);
    }
  }
  return result;
}

function normalizeVocabularyValues(
  values: readonly ChangeContractCanonicalValue[],
  vocabulary: readonly string[]
): ChangeContractCanonicalValue[] {
  const deduplicated = dedupeExact(values.map((value) => cloneCanonicalValue(value)));
  if (!deduplicated.every((value) =>
    typeof value === "string" && vocabulary.includes(value)
  )) {
    return deduplicated;
  }
  return deduplicated.sort((left, right) =>
    vocabulary.indexOf(left as string) - vocabulary.indexOf(right as string)
  );
}

function normalizeSelector(value: ChangeContractCanonicalValue): ChangeContractCanonicalValue {
  if (!isRecord(value) || !Array.isArray(value.operations)) {
    return cloneCanonicalValue(value);
  }
  return {
    ...cloneCanonicalValue(value),
    operations: normalizeVocabularyValues(value.operations, SCOPE_OPERATIONS)
  };
}

function normalizedSelectors(
  values: readonly ChangeContractCanonicalValue[]
): ChangeContractCanonicalValue[] {
  const normalized = dedupeExact(values.map(normalizeSelector));
  if (!normalized.every((value) => {
    if (!isRecord(value) || !Array.isArray(value.operations)) {
      return false;
    }
    return typeof value.selectorId === "string" &&
      SCOPE_SELECTOR_KINDS.includes(value.kind as (typeof SCOPE_SELECTOR_KINDS)[number]) &&
      (value.path === null || typeof value.path === "string") &&
      value.operations.every((operation) =>
        typeof operation === "string" &&
        SCOPE_OPERATIONS.includes(operation as (typeof SCOPE_OPERATIONS)[number])
      );
  })) {
    return normalized;
  }
  return normalized.sort((left, right) =>
    compareScopeSelectorsV1(left as unknown as ScopeSelectorV1, right as unknown as ScopeSelectorV1)
  );
}

function normalizedStructuredCollection(
  values: readonly ChangeContractCanonicalValue[],
  compare: (left: CanonicalRecord, right: CanonicalRecord) => number,
  valid: (value: ChangeContractCanonicalValue) => value is CanonicalRecord
): ChangeContractCanonicalValue[] {
  const normalized = dedupeExact(values.map((value) => cloneCanonicalValue(value)));
  return normalized.every(valid)
    ? normalized.sort((left, right) => compare(left as CanonicalRecord, right as CanonicalRecord))
    : normalized;
}

function normalizeGate(value: ChangeContractCanonicalValue): ChangeContractCanonicalValue {
  if (!isRecord(value) || !Array.isArray(value.expectedEvidence)) {
    return cloneCanonicalValue(value);
  }
  return {
    ...cloneCanonicalValue(value),
    expectedEvidence: normalizeVocabularyValues(value.expectedEvidence, EVIDENCE_KINDS)
  };
}

function normalizeTerms(value: CanonicalRecord): CanonicalRecord {
  const scope = value.scope as CanonicalRecord;
  const constraints = value.constraints as CanonicalRecord;
  const gates = value.gates as CanonicalRecord;
  const normalizeGates = (items: readonly ChangeContractCanonicalValue[]) =>
    normalizedStructuredCollection(
      items.map(normalizeGate),
      (left, right) =>
        GATE_KINDS.indexOf(left.kind as (typeof GATE_KINDS)[number]) -
          GATE_KINDS.indexOf(right.kind as (typeof GATE_KINDS)[number]) ||
        compareCodePoints(left.gateId as string, right.gateId as string),
      (item): item is CanonicalRecord => isRecord(item) &&
        typeof item.gateId === "string" &&
        GATE_KINDS.includes(item.kind as (typeof GATE_KINDS)[number])
    );
  return {
    amendment: cloneCanonicalValue(value.amendment as ChangeContractCanonicalValue),
    authority: cloneCanonicalValue(value.authority as ChangeContractCanonicalValue),
    constraints: {
      authorityRequirements: normalizedStructuredCollection(
        constraints.authorityRequirements as readonly ChangeContractCanonicalValue[],
        (left, right) =>
          CAPABILITY_CODES.indexOf(left.capability as (typeof CAPABILITY_CODES)[number]) -
            CAPABILITY_CODES.indexOf(right.capability as (typeof CAPABILITY_CODES)[number]) ||
          compareCodePoints(
            (left.authorityRef as CanonicalRecord).value as string,
            (right.authorityRef as CanonicalRecord).value as string
          ),
        (item): item is CanonicalRecord => isRecord(item) &&
          CAPABILITY_CODES.includes(item.capability as (typeof CAPABILITY_CODES)[number]) &&
          isRecord(item.authorityRef as ChangeContractCanonicalValue) &&
          typeof (item.authorityRef as CanonicalRecord).value === "string"
      ),
      budgets: normalizedStructuredCollection(
        constraints.budgets as readonly ChangeContractCanonicalValue[],
        (left, right) =>
          BUDGET_CODES.indexOf(left.budgetCode as (typeof BUDGET_CODES)[number]) -
          BUDGET_CODES.indexOf(right.budgetCode as (typeof BUDGET_CODES)[number]),
        (item): item is CanonicalRecord => isRecord(item) &&
          BUDGET_CODES.includes(item.budgetCode as (typeof BUDGET_CODES)[number])
      ),
      prohibitions: normalizeVocabularyValues(
        constraints.prohibitions as readonly ChangeContractCanonicalValue[],
        PROHIBITION_CODES
      ),
      unspecifiedCapability: cloneCanonicalValue(
        constraints.unspecifiedCapability as ChangeContractCanonicalValue
      )
    },
    contractId: cloneCanonicalValue(value.contractId as ChangeContractCanonicalValue),
    gates: {
      entry: normalizeGates(gates.entry as readonly ChangeContractCanonicalValue[]),
      evaluation: cloneCanonicalValue(gates.evaluation as ChangeContractCanonicalValue),
      exit: normalizeGates(gates.exit as readonly ChangeContractCanonicalValue[])
    },
    intent: cloneCanonicalValue(value.intent as ChangeContractCanonicalValue),
    predecessorRevisionId: cloneCanonicalValue(
      value.predecessorRevisionId as ChangeContractCanonicalValue
    ),
    scope: {
      excluded: normalizedSelectors(
        scope.excluded as readonly ChangeContractCanonicalValue[]
      ),
      included: normalizedSelectors(
        scope.included as readonly ChangeContractCanonicalValue[]
      ),
      resolution: cloneCanonicalValue(scope.resolution as ChangeContractCanonicalValue)
    },
    sequence: cloneCanonicalValue(value.sequence as ChangeContractCanonicalValue)
  };
}

function adapterFailure(
  code: ChangeContractProposalInputFailureV1["code"]
): ChangeContractProposalCoreFailureV1 {
  return Object.freeze({
    ok: false as const,
    kind: "adapter_failure" as const,
    failure: Object.freeze({ code, stage: "proposal_input" as const })
  });
}

function contractFailure(
  diagnostics: readonly ChangeContractDiagnostic[]
): ChangeContractProposalCoreFailureV1 {
  return Object.freeze({
    ok: false as const,
    kind: "contract_rejected" as const,
    diagnostics: Object.freeze(diagnostics.map((item) => Object.freeze({ ...item })))
  });
}

function amendmentChainFailure(): ChangeContractProposalCoreFailureV1 {
  return contractFailure([{
    code: "B1_CONTRACT_AMENDMENT_CHAIN_INVALID",
    fieldPath: "/predecessorRevisionId",
    severity: "error"
  }]);
}

/**
 * Admits only bounded serialized proposal terms and an independently canonical
 * predecessor artifact. No baseline or authority provider is touched here.
 */
export function prepareChangeContractProposalTermsV1(
  termsJson: string,
  predecessorCanonicalJson: string | null
): ChangeContractProposalPreparationResultV1 {
  const admitted = admitChangeContractJsonTextV1(termsJson);
  if (!admitted.ok) {
    if (admitted.issues.some((issue) => issue.code === "B1_CONTRACT_LIMIT_EXCEEDED")) {
      return adapterFailure("B1_ADAPTER_PROPOSAL_LIMIT_EXCEEDED");
    }
    if (typeof termsJson !== "string") {
      return adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID");
    }
    try {
      JSON.parse(termsJson);
    } catch {
      return adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID");
    }
    return contractFailure(admitted.issues.map((issue) => ({
      code: issue.code,
      fieldPath: issue.fieldPath === "" ? "/" : issue.fieldPath,
      severity: "error" as const
    })));
  }
  if (
    hasDuplicateChangeContractJsonObjectMembersV1(termsJson) ||
    !proposalTermsHaveClosedShape(admitted.value)
  ) {
    return adapterFailure("B1_ADAPTER_PROPOSAL_INPUT_INVALID");
  }
  const normalizedTerms = normalizeTerms(admitted.value);
  const sequence = normalizedTerms.sequence;
  let predecessor: ChangeContractV1 | null = null;
  if (sequence === 1) {
    if (predecessorCanonicalJson !== null) {
      return amendmentChainFailure();
    }
  } else if (typeof sequence === "number" && sequence > 1) {
    if (predecessorCanonicalJson === null) {
      return amendmentChainFailure();
    }
    const validatedPredecessor = validateChangeContractV1(predecessorCanonicalJson);
    if (!validatedPredecessor.ok) {
      return contractFailure(validatedPredecessor.diagnostics);
    }
    predecessor = validatedPredecessor.contract;
    if (
      normalizedTerms.contractId !== predecessor.contractId ||
      normalizedTerms.predecessorRevisionId !== predecessor.revisionId ||
      sequence !== predecessor.sequence + 1
    ) {
      return amendmentChainFailure();
    }
  } else if (predecessorCanonicalJson !== null) {
    const validatedPredecessor = validateChangeContractV1(predecessorCanonicalJson);
    if (!validatedPredecessor.ok) {
      return contractFailure(validatedPredecessor.diagnostics);
    }
    predecessor = validatedPredecessor.contract;
  }
  const prepared = deepFreezePlainData({
    normalizedTerms,
    predecessor
  }) as unknown as PreparedChangeContractProposalTermsV1;
  return Object.freeze({ ok: true as const, prepared });
}

function baselineProjection(
  baseline: CurrentBaselineFactsV1
): ChangeContractCanonicalValue {
  return {
    analysisContextId: baseline.analysisContextId,
    binding: "exact_at_activation",
    canonicalRootHash: baseline.canonicalRootHash,
    generationId: {
      state: baseline.generationId.state,
      value: baseline.generationId.value
    },
    overlayId: baseline.overlayId,
    profiles: [...baseline.profiles],
    projectId: baseline.projectId,
    revision: baseline.revision,
    stagedOverlayId: baseline.stagedOverlayId,
    unstagedOverlayId: baseline.unstagedOverlayId,
    worktreeId: baseline.worktreeId
  };
}

function semanticProjection(
  prepared: PreparedChangeContractProposalTermsV1,
  baseline: CurrentBaselineFactsV1
): ChangeContractCanonicalValue {
  const terms = cloneCanonicalValue(prepared.normalizedTerms);
  const intent = terms.intent as CanonicalRecord;
  return {
    amendment: cloneCanonicalValue(terms.amendment as ChangeContractCanonicalValue),
    authority: cloneCanonicalValue(terms.authority as ChangeContractCanonicalValue),
    baseline: baselineProjection(baseline),
    constraints: cloneCanonicalValue(terms.constraints as ChangeContractCanonicalValue),
    contractId: cloneCanonicalValue(terms.contractId as ChangeContractCanonicalValue),
    gates: cloneCanonicalValue(terms.gates as ChangeContractCanonicalValue),
    limitsVersion: CHANGE_CONTRACT_LIMITS_VERSION,
    policyVersion: CHANGE_CONTRACT_POLICY_VERSION,
    predecessorRevisionId: cloneCanonicalValue(
      terms.predecessorRevisionId as ChangeContractCanonicalValue
    ),
    schemaVersion: CHANGE_CONTRACT_SCHEMA_VERSION,
    scope: cloneCanonicalValue(terms.scope as ChangeContractCanonicalValue),
    sequence: cloneCanonicalValue(terms.sequence as ChangeContractCanonicalValue),
    task: {
      purposeCode: cloneCanonicalValue(intent.purposeCode as ChangeContractCanonicalValue),
      summary: cloneCanonicalValue(intent.summary as ChangeContractCanonicalValue)
    }
  };
}

function canonicalSectionJson(value: ChangeContractCanonicalValue): string {
  const canonical = canonicalizeValidatedChangeContractPlainDataV1(
    value,
    CHANGE_CONTRACT_V1_LIMITS
  );
  return canonical.ok ? canonical.json : "";
}

/**
 * Derives the canonical human-review section delta from validated predecessor
 * semantics and a validated successor semantic projection. This metadata is
 * deliberately outside ChangeContractV1 revision identity.
 */
export function deriveChangeContractProposalChangedSectionsV1(
  projection: ChangeContractSemanticProjectionV1,
  predecessor: ChangeContractV1 | null
): readonly ChangeContractProposalChangedSectionV1[] {
  if (predecessor === null) {
    return Object.freeze([...PROPOSAL_SECTION_ORDER]);
  }
  const predecessorSections: Record<
    ChangeContractProposalChangedSectionV1,
    ChangeContractCanonicalValue
  > = {
    authority: {
      commissioningAuthorityRef: predecessor.authority.commissioningAuthorityRef,
      delegationRef: predecessor.authority.delegationRef,
      policyOwnerRef: predecessor.authority.policyOwnerRef
    },
    task: predecessor.task,
    baseline: predecessor.baseline,
    scope: predecessor.scope,
    constraints: predecessor.constraints,
    gates: predecessor.gates,
    amendment: predecessor.amendment
  } as unknown as Record<
    ChangeContractProposalChangedSectionV1,
    ChangeContractCanonicalValue
  >;
  return Object.freeze(PROPOSAL_SECTION_ORDER.filter((section) =>
    canonicalSectionJson(
      projection[section] as unknown as ChangeContractCanonicalValue
    ) !==
      canonicalSectionJson(predecessorSections[section])
  ));
}

/**
 * Constructs the canonical non-authoritative preview from prepared terms and
 * one already validated current-baseline observation.
 */
export function buildChangeContractProposalV1(
  prepared: PreparedChangeContractProposalTermsV1,
  baseline: CurrentBaselineFactsV1
): ChangeContractProposalBuildResultV1 {
  const validated = validateChangeContractSemanticProjectionV1(
    semanticProjection(prepared, baseline)
  );
  if (!validated.ok) {
    return contractFailure(validated.diagnostics);
  }
  const projection = validated.projection;
  if (prepared.predecessor !== null && (
    projection.contractId !== prepared.predecessor.contractId ||
    projection.predecessorRevisionId !== prepared.predecessor.revisionId ||
    projection.sequence !== prepared.predecessor.sequence + 1
  )) {
    return amendmentChainFailure();
  }
  const canonicalSemanticJson =
    canonicalValidatedChangeContractSemanticJsonV1(projection);
  const candidateRevisionId =
    computeValidatedChangeContractSemanticRevisionIdV1(projection);
  const proposal = deepFreezePlainData({
    approval: {
      approvalRef: null,
      approvedAt: null,
      state: "pending" as const
    },
    candidateRevisionId,
    canonicalSemanticJson,
    kind: "change_contract_v1_proposal" as const,
    review: {
      limits: { ...CHANGE_CONTRACT_V1_LIMITS },
      predecessor: {
        changedSections: deriveChangeContractProposalChangedSectionsV1(
          projection,
          prepared.predecessor
        ),
        state: prepared.predecessor === null ? "initial" as const : "successor" as const
      },
      requiredFilesystemCapabilities:
        deriveRequiredFilesystemCapabilitiesV1(projection.scope).filter(
          (capability): capability is "filesystem_read" | "filesystem_write" =>
            capability === "filesystem_read" || capability === "filesystem_write"
        )
    },
    semanticProjection: projection,
    state: "pending_approval" as const
  }) satisfies ChangeContractProposalV1;
  const canonicalProposal = canonicalizeValidatedChangeContractPlainDataV1(
    proposal as unknown as ChangeContractCanonicalValue,
    PROPOSAL_WORKFLOW_LIMITS
  );
  if (!canonicalProposal.ok) {
    return adapterFailure("B1_ADAPTER_PROPOSAL_LIMIT_EXCEEDED");
  }
  return Object.freeze({
    ok: true as const,
    kind: "proposal" as const,
    proposal,
    proposalJson: canonicalProposal.json
  });
}

/** INTERNAL_VALIDATED_PROPOSAL_ONLY: pure candidate assembly, never approval. */
export function assembleChangeContractCandidateV1(
  proposal: ChangeContractProposalV1,
  approvalRef: KnownIdentity,
  approvedAt: string
): ChangeContractCanonicalValue {
  const projection = cloneCanonicalValue(
    proposal.semanticProjection as unknown as ChangeContractCanonicalValue
  ) as CanonicalRecord;
  const semanticAuthority = projection.authority as CanonicalRecord;
  return deepFreezePlainData({
    ...projection,
    authority: {
      ...semanticAuthority,
      approvalRef: {
        state: approvalRef.state,
        value: approvalRef.value
      },
      approvedAt
    },
    revisionId: proposal.candidateRevisionId
  });
}
