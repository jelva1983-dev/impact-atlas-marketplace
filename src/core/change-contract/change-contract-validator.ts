import { normalizeWorkspaceRelativePath } from "../workspace/bounded-workspace-file.js";
import {
  AMENDMENT_KINDS,
  AMENDMENT_REASON_CODES,
  BUDGET_CODES,
  CAPABILITY_CODES,
  CHANGE_CONTRACT_LIMITS_VERSION,
  CHANGE_CONTRACT_POLICY_VERSION,
  CHANGE_CONTRACT_REVISION_PREFIX,
  CHANGE_CONTRACT_SCHEMA_VERSION,
  CHANGE_CONTRACT_V1_LIMITS,
  EVIDENCE_KINDS,
  GATE_KINDS,
  MANDATORY_PROHIBITION_CODES,
  PROHIBITION_CODES,
  PURPOSE_CODES,
  SCOPE_OPERATIONS,
  SCOPE_SELECTOR_KINDS,
  type AmendmentKind,
  type AmendmentReasonCode,
  type AuthorityRequirementV1,
  type BudgetCode,
  type CapabilityCode,
  type ChangeContractBudgetV1,
  type ChangeContractDiagnostic,
  type ChangeContractDiagnosticCode,
  type ChangeContractGateV1,
  type ChangeContractValidationResult,
  type ChangeContractV1,
  type EvidenceKind,
  type GateKind,
  type ProhibitionCode,
  type ScopeOperation,
  type ScopeSelectorKind,
  type ScopeSelectorV1
} from "./change-contract-domain.js";
import {
  admitChangeContractJsonTextV1,
  canonicalValidatedChangeContractJsonV1,
  computeValidatedChangeContractRevisionIdV1,
  isCanonicalChangeContractStringV1,
  type ParsedValidatedChangeContractSemanticProjectionV1,
  type ParsedValidatedChangeContractV1
} from "./change-contract-canonical-json.js";
import {
  compareScopeSelectorsV1,
  deriveRequiredFilesystemCapabilitiesV1,
  effectiveScopeOperationsV1
} from "./change-contract-scope.js";

type CanonicalValue = import("./change-contract-canonical-json.js")
  .ChangeContractCanonicalValue;
type CanonicalRecord = Record<string, CanonicalValue>;

interface PhaseDiagnostic extends ChangeContractDiagnostic {
  readonly phase: number;
}

const PROHIBITED_CONTENT_KEYS = new Set([
  "rawPrompt",
  "conversation",
  "transcript",
  "source",
  "patch",
  "sql",
  "terminalOutput",
  "toolPayload",
  "secret",
  "privateReasoning",
  "arbitraryMetadata",
  "receipt",
  "result",
  "outcome",
  "runtimeEvidence"
]);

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

function pathAt(parent: string, key: string | number): string {
  return `${parent}/${key}`;
}

function publicPath(path: string): string {
  return path === "" ? "/" : path;
}

function addDiagnostic(
  diagnostics: PhaseDiagnostic[],
  phase: number,
  code: ChangeContractDiagnosticCode,
  fieldPath: string
): void {
  if (diagnostics.length < CHANGE_CONTRACT_V1_LIMITS.diagnostics) {
    diagnostics.push({
      code,
      fieldPath: publicPath(fieldPath),
      severity: "error",
      phase
    });
  }
}

function finishDiagnostics(
  diagnostics: readonly PhaseDiagnostic[]
): readonly ChangeContractDiagnostic[] {
  const sorted = [...diagnostics].sort(
    (left, right) =>
      left.phase - right.phase ||
      compareCodePoints(left.fieldPath, right.fieldPath) ||
      compareCodePoints(left.code, right.code)
  ).slice(0, CHANGE_CONTRACT_V1_LIMITS.diagnostics);
  return Object.freeze(sorted.map(({ phase: _phase, ...diagnostic }) =>
    Object.freeze(diagnostic)
  ));
}

function failure(
  diagnostics: readonly PhaseDiagnostic[]
): ChangeContractValidationResult {
  return Object.freeze({
    ok: false as const,
    diagnostics: finishDiagnostics(diagnostics)
  });
}

function freezeValidatedValue(value: CanonicalValue): CanonicalValue {
  if (value !== null && typeof value === "object") {
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      freezeValidatedValue(child);
    }
    Object.freeze(value);
  }
  return value;
}

function isRecord(value: CanonicalValue | undefined): value is CanonicalRecord {
  return value !== undefined && value !== null && !Array.isArray(value) &&
    typeof value === "object";
}

function checkKeys(
  value: CanonicalRecord,
  expected: readonly string[],
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): void {
  const keys = Object.keys(value);
  const expectedSet = new Set(expected);
  const unknown = keys.filter((key) => !expectedSet.has(key));
  if (unknown.length > 0) {
    addDiagnostic(
      diagnostics,
      2,
      unknown.some((key) => PROHIBITED_CONTENT_KEYS.has(key))
        ? "B1_CONTRACT_PROHIBITED_CONTENT"
        : "B1_CONTRACT_FIELD_UNKNOWN",
      fieldPath
    );
  }
  for (const key of expected) {
    if (!Object.hasOwn(value, key)) {
      addDiagnostic(
        diagnostics,
        2,
        "B1_CONTRACT_FIELD_MISSING",
        pathAt(fieldPath, key)
      );
    }
  }
}

function expectRecord(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): CanonicalRecord | undefined {
  if (!isRecord(value)) {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    return undefined;
  }
  return value;
}

function expectArray(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[],
  maximum: number
): readonly CanonicalValue[] | undefined {
  if (!Array.isArray(value)) {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    return undefined;
  }
  if (value.length > maximum) {
    addDiagnostic(diagnostics, 3, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
  }
  return value;
}

function boundedCollectionForPreflight(
  value: CanonicalValue | undefined,
  maximum: number,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): readonly CanonicalValue[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  if (value.length > maximum) {
    addDiagnostic(
      diagnostics,
      1,
      "B1_CONTRACT_LIMIT_EXCEEDED",
      fieldPath
    );
    return undefined;
  }
  return value;
}

function preflightParsedCollectionLimits(
  root: CanonicalRecord,
  diagnostics: PhaseDiagnostic[]
): void {
  const baseline = isRecord(root.baseline) ? root.baseline : undefined;
  boundedCollectionForPreflight(
    baseline?.profiles,
    CHANGE_CONTRACT_V1_LIMITS.profiles,
    "/baseline/profiles",
    diagnostics
  );

  const scope = isRecord(root.scope) ? root.scope : undefined;
  for (const [key, maximum] of [
    ["included", CHANGE_CONTRACT_V1_LIMITS.includedSelectors],
    ["excluded", CHANGE_CONTRACT_V1_LIMITS.excludedSelectors]
  ] as const) {
    const selectors = boundedCollectionForPreflight(
      scope?.[key],
      maximum,
      `/scope/${key}`,
      diagnostics
    );
    for (let index = 0; index < (selectors?.length ?? 0); index += 1) {
      const selector = selectors?.[index];
      const selectorRecord = isRecord(selector) ? selector : undefined;
      boundedCollectionForPreflight(
        selectorRecord?.operations,
        CHANGE_CONTRACT_V1_LIMITS.operationsPerSelector,
        `/scope/${key}/${index}/operations`,
        diagnostics
      );
    }
  }

  const constraints = isRecord(root.constraints) ? root.constraints : undefined;
  for (const [key, maximum] of [
    ["authorityRequirements", CHANGE_CONTRACT_V1_LIMITS.authorityRequirements],
    ["budgets", CHANGE_CONTRACT_V1_LIMITS.budgets],
    ["prohibitions", CHANGE_CONTRACT_V1_LIMITS.prohibitions]
  ] as const) {
    boundedCollectionForPreflight(
      constraints?.[key],
      maximum,
      `/constraints/${key}`,
      diagnostics
    );
  }

  const gates = isRecord(root.gates) ? root.gates : undefined;
  for (const [key, maximum] of [
    ["entry", CHANGE_CONTRACT_V1_LIMITS.entryGates],
    ["exit", CHANGE_CONTRACT_V1_LIMITS.exitGates]
  ] as const) {
    const gateValues = boundedCollectionForPreflight(
      gates?.[key],
      maximum,
      `/gates/${key}`,
      diagnostics
    );
    for (let index = 0; index < (gateValues?.length ?? 0); index += 1) {
      const gate = gateValues?.[index];
      const gateRecord = isRecord(gate) ? gate : undefined;
      boundedCollectionForPreflight(
        gateRecord?.expectedEvidence,
        CHANGE_CONTRACT_V1_LIMITS.expectedEvidencePerGate,
        `/gates/${key}/${index}/expectedEvidence`,
        diagnostics
      );
    }
  }
}

function expectLiteral<T extends string | boolean>(
  value: CanonicalValue | undefined,
  expected: T,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[],
  code: ChangeContractDiagnosticCode = "B1_CONTRACT_VALUE_INVALID"
): value is T {
  if (value !== expected) {
    addDiagnostic(diagnostics, 2, code, fieldPath);
    return false;
  }
  return true;
}

function expectVocabulary<T extends string>(
  value: CanonicalValue | undefined,
  vocabulary: readonly T[],
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): value is T {
  if (typeof value !== "string" || !vocabulary.includes(value as T)) {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    return false;
  }
  return true;
}

function validOpaqueId(value: CanonicalValue | undefined): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value, "utf8") <= CHANGE_CONTRACT_V1_LIMITS.identityBytes &&
    /^[a-z][a-z0-9._:-]{0,255}$/u.test(value)
  );
}

function expectOpaqueId(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): value is string {
  if (!validOpaqueId(value)) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_IDENTITY_INVALID", fieldPath);
    return false;
  }
  return true;
}

function validRevisionId(value: CanonicalValue | undefined): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value, "utf8") <= CHANGE_CONTRACT_V1_LIMITS.identityBytes &&
    new RegExp(`^${CHANGE_CONTRACT_REVISION_PREFIX}[0-9a-f]{64}$`, "u").test(value)
  );
}

function expectRevisionId(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): value is string {
  if (!validRevisionId(value)) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_IDENTITY_INVALID", fieldPath);
    return false;
  }
  return true;
}

function expectPositiveSafeInteger(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[],
  maximum = Number.MAX_SAFE_INTEGER
): value is number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximum ||
    Object.is(value, -0)
  ) {
    addDiagnostic(
      diagnostics,
      value !== undefined && typeof value === "number" && value > maximum
        ? 3
        : 2,
      value !== undefined && typeof value === "number" && value > maximum
        ? "B1_CONTRACT_LIMIT_EXCEEDED"
        : "B1_CONTRACT_VALUE_INVALID",
      fieldPath
    );
    return false;
  }
  return true;
}

function expectBoundedText(
  value: CanonicalValue | undefined,
  maximumBytes: number,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    /[\r\n]/u.test(value) ||
    !isCanonicalChangeContractStringV1(value)
  ) {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    return false;
  }
  if (Buffer.byteLength(value, "utf8") > maximumBytes) {
    addDiagnostic(diagnostics, 3, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
    return false;
  }
  return true;
}

function expectKnownIdentity(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): void {
  const record = expectRecord(value, fieldPath, diagnostics);
  if (record === undefined) {
    return;
  }
  checkKeys(record, ["state", "value"], fieldPath, diagnostics);
  expectLiteral(record.state, "known", pathAt(fieldPath, "state"), diagnostics);
  expectOpaqueId(record.value, pathAt(fieldPath, "value"), diagnostics);
}

function expectGenerationIdentity(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): void {
  const record = expectRecord(value, fieldPath, diagnostics);
  if (record === undefined) {
    return;
  }
  checkKeys(record, ["state", "value"], fieldPath, diagnostics);
  if (record.state === "known") {
    expectOpaqueId(record.value, pathAt(fieldPath, "value"), diagnostics);
    return;
  }
  if (
    record.state !== "unknown" &&
    record.state !== "unavailable" &&
    record.state !== "not_applicable"
  ) {
    addDiagnostic(
      diagnostics,
      2,
      "B1_CONTRACT_VALUE_INVALID",
      pathAt(fieldPath, "state")
    );
  }
  if (record.value !== null) {
    addDiagnostic(
      diagnostics,
      2,
      "B1_CONTRACT_VALUE_INVALID",
      pathAt(fieldPath, "value")
    );
  }
}

function expectCanonicalTimestamp(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): void {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
  }
}

function expectWorkspacePath(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): value is string {
  if (typeof value !== "string") {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    return false;
  }
  const normalized = normalizeWorkspaceRelativePath(value);
  if (normalized === undefined || normalized !== value) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_IDENTITY_INVALID", fieldPath);
    return false;
  }
  if (
    Buffer.byteLength(value, "utf8") > CHANGE_CONTRACT_V1_LIMITS.workspacePathBytes ||
    value.split("/").length > CHANGE_CONTRACT_V1_LIMITS.workspacePathSegments
  ) {
    addDiagnostic(diagnostics, 3, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
    return false;
  }
  return true;
}

function validateAuthorityIdentityFields(
  record: CanonicalRecord,
  path: string,
  diagnostics: PhaseDiagnostic[]
): void {
  expectKnownIdentity(
    record.commissioningAuthorityRef,
    `${path}/commissioningAuthorityRef`,
    diagnostics
  );
  const delegation = expectRecord(record.delegationRef, `${path}/delegationRef`, diagnostics);
  if (delegation !== undefined) {
    checkKeys(delegation, ["state", "value"], `${path}/delegationRef`, diagnostics);
    if (delegation.state === "known") {
      expectOpaqueId(delegation.value, `${path}/delegationRef/value`, diagnostics);
    } else {
      expectLiteral(
        delegation.state,
        "not_applicable",
        `${path}/delegationRef/state`,
        diagnostics
      );
      if (delegation.value !== null) {
        addDiagnostic(
          diagnostics,
          2,
          "B1_CONTRACT_VALUE_INVALID",
          `${path}/delegationRef/value`
        );
      }
    }
  }
  expectKnownIdentity(record.policyOwnerRef, `${path}/policyOwnerRef`, diagnostics);
}

function validateAuthority(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): void {
  const path = "/authority";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_AUTHORITY_MISSING", path);
    return;
  }
  checkKeys(record, [
    "approvalRef",
    "approvedAt",
    "commissioningAuthorityRef",
    "delegationRef",
    "policyOwnerRef"
  ], path, diagnostics);
  expectKnownIdentity(record.approvalRef, `${path}/approvalRef`, diagnostics);
  expectCanonicalTimestamp(record.approvedAt, `${path}/approvedAt`, diagnostics);
  validateAuthorityIdentityFields(record, path, diagnostics);
}

function validateSemanticAuthority(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): void {
  const path = "/authority";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_AUTHORITY_MISSING", path);
    return;
  }
  checkKeys(record, [
    "commissioningAuthorityRef",
    "delegationRef",
    "policyOwnerRef"
  ], path, diagnostics);
  validateAuthorityIdentityFields(record, path, diagnostics);
}

function validateTask(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): void {
  const path = "/task";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    return;
  }
  checkKeys(record, ["purposeCode", "summary"], path, diagnostics);
  expectVocabulary(record.purposeCode, PURPOSE_CODES, `${path}/purposeCode`, diagnostics);
  expectBoundedText(
    record.summary,
    CHANGE_CONTRACT_V1_LIMITS.taskSummaryBytes,
    `${path}/summary`,
    diagnostics
  );
}

function validateBaseline(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): void {
  const path = "/baseline";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    return;
  }
  checkKeys(record, [
    "analysisContextId",
    "binding",
    "canonicalRootHash",
    "generationId",
    "overlayId",
    "profiles",
    "projectId",
    "revision",
    "stagedOverlayId",
    "unstagedOverlayId",
    "worktreeId"
  ], path, diagnostics);
  expectOpaqueId(record.analysisContextId, `${path}/analysisContextId`, diagnostics);
  expectLiteral(record.binding, "exact_at_activation", `${path}/binding`, diagnostics);
  if (
    typeof record.canonicalRootHash !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.canonicalRootHash)
  ) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_IDENTITY_INVALID", `${path}/canonicalRootHash`);
  }
  expectGenerationIdentity(record.generationId, `${path}/generationId`, diagnostics);
  expectOpaqueId(record.overlayId, `${path}/overlayId`, diagnostics);
  const profiles = expectArray(
    record.profiles,
    `${path}/profiles`,
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.profiles
  );
  if (profiles !== undefined) {
    const strings: string[] = [];
    for (let index = 0; index < profiles.length; index += 1) {
      const profile = profiles[index];
      if (expectOpaqueId(profile, `${path}/profiles/${index}`, diagnostics)) {
        strings.push(profile);
      }
    }
    if (
      strings.length !== new Set(strings).size ||
      strings.some((item, index) => index > 0 && compareCodePoints(strings[index - 1] ?? "", item) >= 0)
    ) {
      addDiagnostic(diagnostics, 3, "B1_CONTRACT_CANONICAL_FORM_INVALID", `${path}/profiles`);
    }
  }
  expectOpaqueId(record.projectId, `${path}/projectId`, diagnostics);
  if (
    typeof record.revision !== "string" ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(record.revision)
  ) {
    addDiagnostic(diagnostics, 4, "B1_CONTRACT_IDENTITY_INVALID", `${path}/revision`);
  }
  expectOpaqueId(record.stagedOverlayId, `${path}/stagedOverlayId`, diagnostics);
  expectOpaqueId(record.unstagedOverlayId, `${path}/unstagedOverlayId`, diagnostics);
  expectOpaqueId(record.worktreeId, `${path}/worktreeId`, diagnostics);
}

interface ValidatedSelector extends ScopeSelectorV1 {}

function validateSelector(
  value: CanonicalValue,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): ValidatedSelector | undefined {
  const record = expectRecord(value, fieldPath, diagnostics);
  if (record === undefined) {
    return undefined;
  }
  checkKeys(record, ["kind", "operations", "path", "selectorId"], fieldPath, diagnostics);
  const kindValid = expectVocabulary(
    record.kind,
    SCOPE_SELECTOR_KINDS,
    `${fieldPath}/kind`,
    diagnostics
  );
  const idValid = expectOpaqueId(record.selectorId, `${fieldPath}/selectorId`, diagnostics);
  let pathValid = false;
  if (kindValid && record.kind === "repository") {
    pathValid = record.path === null;
    if (!pathValid) {
      addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", `${fieldPath}/path`);
    }
  } else {
    pathValid = expectWorkspacePath(record.path, `${fieldPath}/path`, diagnostics);
  }
  const operations = expectArray(
    record.operations,
    `${fieldPath}/operations`,
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.operationsPerSelector
  );
  const acceptedOperations: ScopeOperation[] = [];
  if (operations !== undefined) {
    if (operations.length === 0) {
      addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", `${fieldPath}/operations`);
    }
    for (let index = 0; index < operations.length; index += 1) {
      const operation = operations[index];
      if (expectVocabulary(
        operation,
        SCOPE_OPERATIONS,
        `${fieldPath}/operations/${index}`,
        diagnostics
      )) {
        acceptedOperations.push(operation);
      }
    }
    const ranks = acceptedOperations.map((operation) => SCOPE_OPERATIONS.indexOf(operation));
    if (
      ranks.length !== new Set(ranks).size ||
      ranks.some((rank, index) => index > 0 && (ranks[index - 1] ?? -1) >= rank)
    ) {
      addDiagnostic(
        diagnostics,
        3,
        "B1_CONTRACT_CANONICAL_FORM_INVALID",
        `${fieldPath}/operations`
      );
    }
  }
  if (
    kindValid &&
    idValid &&
    pathValid &&
    operations !== undefined &&
    acceptedOperations.length === operations.length &&
    acceptedOperations.length > 0
  ) {
    return {
      selectorId: record.selectorId as string,
      kind: record.kind as ScopeSelectorKind,
      path: record.path as string | null,
      operations: acceptedOperations
    };
  }
  return undefined;
}

function validateSelectorCollection(
  value: CanonicalValue | undefined,
  fieldPath: string,
  maximum: number,
  diagnostics: PhaseDiagnostic[]
): readonly ValidatedSelector[] {
  const items = expectArray(value, fieldPath, diagnostics, maximum);
  if (items === undefined) {
    return [];
  }
  const selectors = items.map((item, index) =>
    validateSelector(item, `${fieldPath}/${index}`, diagnostics)
  ).filter((selector): selector is ValidatedSelector => selector !== undefined);
  if (
    selectors.length === items.length &&
    selectors.some((selector, index) =>
      index > 0 && compareScopeSelectorsV1(selectors[index - 1] as ValidatedSelector, selector) >= 0
    )
  ) {
    addDiagnostic(diagnostics, 3, "B1_CONTRACT_CANONICAL_FORM_INVALID", fieldPath);
  }
  const semanticSelectors = new Set<string>();
  for (const selector of selectors) {
    const semanticKey = [
      selector.kind,
      selector.path ?? "",
      selector.operations.join("\u0000")
    ].join("\u0001");
    if (semanticSelectors.has(semanticKey)) {
      addDiagnostic(
        diagnostics,
        6,
        "B1_CONTRACT_SCOPE_CONFLICT",
        fieldPath
      );
      break;
    }
    semanticSelectors.add(semanticKey);
  }
  return selectors;
}

function validateScope(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): { readonly included: readonly ValidatedSelector[]; readonly excluded: readonly ValidatedSelector[] } {
  const path = "/scope";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    return { included: [], excluded: [] };
  }
  checkKeys(record, ["excluded", "included", "resolution"], path, diagnostics);
  expectLiteral(record.resolution, "exclusion_wins", `${path}/resolution`, diagnostics);
  const included = validateSelectorCollection(
    record.included,
    `${path}/included`,
    CHANGE_CONTRACT_V1_LIMITS.includedSelectors,
    diagnostics
  );
  const excluded = validateSelectorCollection(
    record.excluded,
    `${path}/excluded`,
    CHANGE_CONTRACT_V1_LIMITS.excludedSelectors,
    diagnostics
  );
  const ids = new Set<string>();
  for (const selector of [...included, ...excluded]) {
    if (ids.has(selector.selectorId)) {
      addDiagnostic(diagnostics, 6, "B1_CONTRACT_SCOPE_CONFLICT", path);
      break;
    }
    ids.add(selector.selectorId);
  }
  const effective = effectiveScopeOperationsV1({
    resolution: "exclusion_wins",
    included,
    excluded
  });
  if (effective.length === 0) {
    addDiagnostic(diagnostics, 6, "B1_CONTRACT_SCOPE_EMPTY", path);
  }
  return { included, excluded };
}

interface ValidatedConstraints {
  readonly requirements: readonly AuthorityRequirementV1[];
  readonly prohibitions: readonly ProhibitionCode[];
}

function validateConstraints(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[],
  scope: { readonly included: readonly ValidatedSelector[]; readonly excluded: readonly ValidatedSelector[] }
): ValidatedConstraints {
  const path = "/constraints";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    return { requirements: [], prohibitions: [] };
  }
  checkKeys(record, [
    "authorityRequirements",
    "budgets",
    "prohibitions",
    "unspecifiedCapability"
  ], path, diagnostics);
  expectLiteral(
    record.unspecifiedCapability,
    "prohibited",
    `${path}/unspecifiedCapability`,
    diagnostics
  );

  const requirementsValue = expectArray(
    record.authorityRequirements,
    `${path}/authorityRequirements`,
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.authorityRequirements
  );
  const requirements: AuthorityRequirementV1[] = [];
  if (requirementsValue !== undefined) {
    for (let index = 0; index < requirementsValue.length; index += 1) {
      const itemPath = `${path}/authorityRequirements/${index}`;
      const requirement = expectRecord(requirementsValue[index], itemPath, diagnostics);
      if (requirement === undefined) {
        continue;
      }
      checkKeys(requirement, ["authorityRef", "capability"], itemPath, diagnostics);
      const capabilityValid = expectVocabulary(
        requirement.capability,
        CAPABILITY_CODES,
        `${itemPath}/capability`,
        diagnostics
      );
      expectKnownIdentity(requirement.authorityRef, `${itemPath}/authorityRef`, diagnostics);
      const authority = requirement.authorityRef;
      if (
        capabilityValid &&
        isRecord(authority) &&
        authority.state === "known" &&
        validOpaqueId(authority.value)
      ) {
        requirements.push({
          capability: requirement.capability as CapabilityCode,
          authorityRef: { state: "known", value: authority.value }
        });
      }
    }
    const canonical = [...requirements].sort((left, right) =>
      CAPABILITY_CODES.indexOf(left.capability) - CAPABILITY_CODES.indexOf(right.capability) ||
      compareCodePoints(left.authorityRef.value, right.authorityRef.value)
    );
    if (
      requirements.length === requirementsValue.length &&
      requirements.some((requirement, index) =>
        requirement !== canonical[index]
      )
    ) {
      addDiagnostic(
        diagnostics,
        3,
        "B1_CONTRACT_CANONICAL_FORM_INVALID",
        `${path}/authorityRequirements`
      );
    }
    const capabilities = requirements.map((requirement) => requirement.capability);
    if (capabilities.length !== new Set(capabilities).size) {
      addDiagnostic(diagnostics, 6, "B1_CONTRACT_SCOPE_CONFLICT", `${path}/authorityRequirements`);
    }
  }

  const budgetsValue = expectArray(
    record.budgets,
    `${path}/budgets`,
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.budgets
  );
  const budgets: ChangeContractBudgetV1[] = [];
  if (budgetsValue !== undefined) {
    for (let index = 0; index < budgetsValue.length; index += 1) {
      const itemPath = `${path}/budgets/${index}`;
      const budget = expectRecord(budgetsValue[index], itemPath, diagnostics);
      if (budget === undefined) {
        continue;
      }
      checkKeys(budget, ["budgetCode", "maximum"], itemPath, diagnostics);
      const codeValid = expectVocabulary(
        budget.budgetCode,
        BUDGET_CODES,
        `${itemPath}/budgetCode`,
        diagnostics
      );
      const maximumValid = expectPositiveSafeInteger(
        budget.maximum,
        `${itemPath}/maximum`,
        diagnostics
      );
      if (codeValid && maximumValid) {
        budgets.push({
          budgetCode: budget.budgetCode as BudgetCode,
          maximum: budget.maximum as number
        });
      }
    }
    if (
      budgets.length === budgetsValue.length &&
      budgets.some((budget, index) =>
        index > 0 &&
        BUDGET_CODES.indexOf(budgets[index - 1]?.budgetCode as BudgetCode) >=
          BUDGET_CODES.indexOf(budget.budgetCode)
      )
    ) {
      addDiagnostic(diagnostics, 3, "B1_CONTRACT_CANONICAL_FORM_INVALID", `${path}/budgets`);
    }
    if (new Set(budgets.map((budget) => budget.budgetCode)).size !== budgets.length) {
      addDiagnostic(diagnostics, 6, "B1_CONTRACT_SCOPE_CONFLICT", `${path}/budgets`);
    }
  }

  const prohibitionsValue = expectArray(
    record.prohibitions,
    `${path}/prohibitions`,
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.prohibitions
  );
  const prohibitions: ProhibitionCode[] = [];
  if (prohibitionsValue !== undefined) {
    for (let index = 0; index < prohibitionsValue.length; index += 1) {
      const prohibition = prohibitionsValue[index];
      if (expectVocabulary(
        prohibition,
        PROHIBITION_CODES,
        `${path}/prohibitions/${index}`,
        diagnostics
      )) {
        prohibitions.push(prohibition);
      }
    }
    const ranks = prohibitions.map((item) => PROHIBITION_CODES.indexOf(item));
    if (
      ranks.length !== new Set(ranks).size ||
      ranks.some((rank, index) => index > 0 && (ranks[index - 1] ?? -1) >= rank)
    ) {
      addDiagnostic(diagnostics, 3, "B1_CONTRACT_CANONICAL_FORM_INVALID", `${path}/prohibitions`);
    }
    for (const mandatory of MANDATORY_PROHIBITION_CODES) {
      if (!prohibitions.includes(mandatory)) {
        addDiagnostic(diagnostics, 6, "B1_CONTRACT_PROHIBITED_CONTENT", `${path}/prohibitions`);
      }
    }
  }

  const requiredCapabilities = deriveRequiredFilesystemCapabilitiesV1({
    resolution: "exclusion_wins",
    included: scope.included,
    excluded: scope.excluded
  });
  for (const capability of requiredCapabilities) {
    if (!requirements.some((requirement) => requirement.capability === capability)) {
      addDiagnostic(
        diagnostics,
        6,
        "B1_CONTRACT_CAPABILITY_UNAUTHORIZED",
        `${path}/authorityRequirements`
      );
    }
  }
  if (
    (requirements.some((item) => item.capability === "capture") &&
      prohibitions.includes("background_capture")) ||
    (requirements.some((item) => item.capability === "public_contract_change") &&
      prohibitions.includes("public_mcp_change"))
  ) {
    addDiagnostic(diagnostics, 6, "B1_CONTRACT_SCOPE_CONFLICT", path);
  }
  return { requirements, prohibitions };
}

function validateEvidence(
  value: CanonicalValue | undefined,
  fieldPath: string,
  diagnostics: PhaseDiagnostic[]
): readonly EvidenceKind[] {
  const items = expectArray(
    value,
    fieldPath,
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.expectedEvidencePerGate
  );
  if (items === undefined) {
    return [];
  }
  if (items.length === 0) {
    addDiagnostic(diagnostics, 2, "B1_CONTRACT_VALUE_INVALID", fieldPath);
  }
  const result: EvidenceKind[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (expectVocabulary(item, EVIDENCE_KINDS, `${fieldPath}/${index}`, diagnostics)) {
      result.push(item);
    }
  }
  const ranks = result.map((item) => EVIDENCE_KINDS.indexOf(item));
  if (
    ranks.length !== new Set(ranks).size ||
    ranks.some((rank, index) => index > 0 && (ranks[index - 1] ?? -1) >= rank)
  ) {
    addDiagnostic(diagnostics, 3, "B1_CONTRACT_CANONICAL_FORM_INVALID", fieldPath);
  }
  return result;
}

function validateGateCollection(
  value: CanonicalValue | undefined,
  fieldPath: string,
  maximum: number,
  diagnostics: PhaseDiagnostic[]
): readonly ChangeContractGateV1[] {
  const items = expectArray(value, fieldPath, diagnostics, maximum);
  if (items === undefined) {
    return [];
  }
  const gates: ChangeContractGateV1[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = `${fieldPath}/${index}`;
    const gate = expectRecord(items[index], itemPath, diagnostics);
    if (gate === undefined) {
      continue;
    }
    checkKeys(gate, ["description", "expectedEvidence", "gateId", "kind"], itemPath, diagnostics);
    const descriptionValid = expectBoundedText(
      gate.description,
      CHANGE_CONTRACT_V1_LIMITS.gateDescriptionBytes,
      `${itemPath}/description`,
      diagnostics
    );
    const evidence = validateEvidence(gate.expectedEvidence, `${itemPath}/expectedEvidence`, diagnostics);
    const idValid = expectOpaqueId(gate.gateId, `${itemPath}/gateId`, diagnostics);
    const kindValid = expectVocabulary(gate.kind, GATE_KINDS, `${itemPath}/kind`, diagnostics);
    if (descriptionValid && idValid && kindValid && evidence.length > 0) {
      gates.push({
        description: gate.description as string,
        expectedEvidence: evidence,
        gateId: gate.gateId as string,
        kind: gate.kind as GateKind
      });
    }
  }
  if (
    gates.length === items.length &&
    gates.some((gate, index) => {
      if (index === 0) {
        return false;
      }
      const prior = gates[index - 1];
      if (prior === undefined) {
        return false;
      }
      const kind = GATE_KINDS.indexOf(prior.kind) - GATE_KINDS.indexOf(gate.kind);
      return kind > 0 || (kind === 0 && compareCodePoints(prior.gateId, gate.gateId) >= 0);
    })
  ) {
    addDiagnostic(diagnostics, 3, "B1_CONTRACT_CANONICAL_FORM_INVALID", fieldPath);
  }
  return gates;
}

function validateGates(
  value: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): void {
  const path = "/gates";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    return;
  }
  checkKeys(record, ["entry", "evaluation", "exit"], path, diagnostics);
  expectLiteral(record.evaluation, "all_required", `${path}/evaluation`, diagnostics);
  const entry = validateGateCollection(
    record.entry,
    `${path}/entry`,
    CHANGE_CONTRACT_V1_LIMITS.entryGates,
    diagnostics
  );
  const exit = validateGateCollection(
    record.exit,
    `${path}/exit`,
    CHANGE_CONTRACT_V1_LIMITS.exitGates,
    diagnostics
  );
  const ids = new Set<string>();
  for (const gate of [...entry, ...exit]) {
    if (ids.has(gate.gateId)) {
      addDiagnostic(diagnostics, 7, "B1_CONTRACT_VALUE_INVALID", path);
      break;
    }
    ids.add(gate.gateId);
  }
  for (const required of ["baseline_match", "authority_verified", "scope_reviewed"] as const) {
    if (entry.filter((gate) => gate.kind === required).length !== 1) {
      addDiagnostic(diagnostics, 7, "B1_CONTRACT_VALUE_INVALID", `${path}/entry`);
    }
  }
  if (exit.length === 0) {
    addDiagnostic(diagnostics, 7, "B1_CONTRACT_VALUE_INVALID", `${path}/exit`);
  }
}

function validateAmendment(
  value: CanonicalValue | undefined,
  sequence: CanonicalValue | undefined,
  predecessorRevisionId: CanonicalValue | undefined,
  diagnostics: PhaseDiagnostic[]
): void {
  const path = "/amendment";
  const record = expectRecord(value, path, diagnostics);
  if (record === undefined) {
    return;
  }
  checkKeys(record, ["kind", "prospectiveOnly", "rationale", "reasonCode"], path, diagnostics);
  const kindValid = expectVocabulary(record.kind, AMENDMENT_KINDS, `${path}/kind`, diagnostics);
  if (record.prospectiveOnly !== true) {
    addDiagnostic(
      diagnostics,
      8,
      "B1_CONTRACT_RETROSPECTIVE_AUTHORITY_REJECTED",
      `${path}/prospectiveOnly`
    );
  }
  expectBoundedText(
    record.rationale,
    CHANGE_CONTRACT_V1_LIMITS.amendmentRationaleBytes,
    `${path}/rationale`,
    diagnostics
  );
  const reasonValid = expectVocabulary(
    record.reasonCode,
    AMENDMENT_REASON_CODES,
    `${path}/reasonCode`,
    diagnostics
  );
  if (typeof sequence !== "number" || !kindValid || !reasonValid) {
    return;
  }
  if (sequence === 1) {
    if (
      predecessorRevisionId !== null ||
      record.kind !== "initial" ||
      record.reasonCode !== "INITIAL_COMMISSION"
    ) {
      addDiagnostic(diagnostics, 8, "B1_CONTRACT_AMENDMENT_CHAIN_INVALID", path);
    }
  } else if (
    !validRevisionId(predecessorRevisionId) ||
    record.kind === "initial" ||
    record.reasonCode === "INITIAL_COMMISSION"
  ) {
    addDiagnostic(diagnostics, 8, "B1_CONTRACT_AMENDMENT_CHAIN_INVALID", path);
  }
}

export type ChangeContractSemanticProjectionValidationResultV1 =
  | Readonly<{
      ok: true;
      projection: ParsedValidatedChangeContractSemanticProjectionV1;
    }>
  | Readonly<{
      ok: false;
      diagnostics: readonly ChangeContractDiagnostic[];
    }>;

function validateParsedChangeContractSemanticProjectionV1(
  root: CanonicalRecord
): ChangeContractSemanticProjectionValidationResultV1 {
  const diagnostics: PhaseDiagnostic[] = [];
  checkKeys(root, [
    "amendment",
    "authority",
    "baseline",
    "constraints",
    "contractId",
    "gates",
    "limitsVersion",
    "policyVersion",
    "predecessorRevisionId",
    "schemaVersion",
    "scope",
    "sequence",
    "task"
  ], "", diagnostics);
  expectLiteral(
    root.schemaVersion,
    CHANGE_CONTRACT_SCHEMA_VERSION,
    "/schemaVersion",
    diagnostics,
    "B1_CONTRACT_VERSION_UNSUPPORTED"
  );
  expectLiteral(
    root.policyVersion,
    CHANGE_CONTRACT_POLICY_VERSION,
    "/policyVersion",
    diagnostics,
    "B1_CONTRACT_POLICY_UNSUPPORTED"
  );
  expectLiteral(
    root.limitsVersion,
    CHANGE_CONTRACT_LIMITS_VERSION,
    "/limitsVersion",
    diagnostics,
    "B1_CONTRACT_LIMITS_UNSUPPORTED"
  );
  expectOpaqueId(root.contractId, "/contractId", diagnostics);
  const sequenceValid = expectPositiveSafeInteger(
    root.sequence,
    "/sequence",
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.maximumSequence
  );
  if (root.predecessorRevisionId !== null) {
    expectRevisionId(root.predecessorRevisionId, "/predecessorRevisionId", diagnostics);
  }
  validateSemanticAuthority(root.authority, diagnostics);
  validateTask(root.task, diagnostics);
  validateBaseline(root.baseline, diagnostics);
  const scope = validateScope(root.scope, diagnostics);
  validateConstraints(root.constraints, diagnostics, scope);
  validateGates(root.gates, diagnostics);
  validateAmendment(
    root.amendment,
    sequenceValid ? root.sequence : undefined,
    root.predecessorRevisionId,
    diagnostics
  );
  if (diagnostics.length > 0) {
    return Object.freeze({
      ok: false as const,
      diagnostics: finishDiagnostics(diagnostics)
    });
  }
  return Object.freeze({
    ok: true as const,
    projection: freezeValidatedValue(root) as unknown as
      ParsedValidatedChangeContractSemanticProjectionV1
  });
}

/**
 * Internal parsed-JSON semantic validation used by the B1.2 proposal builder.
 * The input must already have crossed a bounded serialized JSON boundary or
 * have been assembled exclusively from such admitted data and validated facts.
 */
export function validateChangeContractSemanticProjectionV1(
  input: CanonicalValue
): ChangeContractSemanticProjectionValidationResultV1 {
  if (!isRecord(input)) {
    return Object.freeze({
      ok: false as const,
      diagnostics: finishDiagnostics([{
        code: "B1_CONTRACT_VALUE_INVALID",
        fieldPath: "/",
        severity: "error",
        phase: 2
      }])
    });
  }
  const resourceDiagnostics: PhaseDiagnostic[] = [];
  preflightParsedCollectionLimits(input, resourceDiagnostics);
  if (resourceDiagnostics.length > 0) {
    return Object.freeze({
      ok: false as const,
      diagnostics: finishDiagnostics(resourceDiagnostics)
    });
  }
  if (
    typeof input.schemaVersion === "string" &&
    input.schemaVersion !== CHANGE_CONTRACT_SCHEMA_VERSION
  ) {
    return Object.freeze({
      ok: false as const,
      diagnostics: finishDiagnostics([{
        code: "B1_CONTRACT_VERSION_UNSUPPORTED",
        fieldPath: "/schemaVersion",
        severity: "error",
        phase: 0
      }])
    });
  }
  return validateParsedChangeContractSemanticProjectionV1(input);
}

function validateParsedChangeContractV1(
  root: CanonicalRecord
): ChangeContractValidationResult {
  const diagnostics: PhaseDiagnostic[] = [];
  checkKeys(root, [
    "amendment",
    "authority",
    "baseline",
    "constraints",
    "contractId",
    "gates",
    "limitsVersion",
    "policyVersion",
    "predecessorRevisionId",
    "revisionId",
    "schemaVersion",
    "scope",
    "sequence",
    "task"
  ], "", diagnostics);
  expectLiteral(
    root.schemaVersion,
    CHANGE_CONTRACT_SCHEMA_VERSION,
    "/schemaVersion",
    diagnostics,
    "B1_CONTRACT_VERSION_UNSUPPORTED"
  );
  expectLiteral(
    root.policyVersion,
    CHANGE_CONTRACT_POLICY_VERSION,
    "/policyVersion",
    diagnostics,
    "B1_CONTRACT_POLICY_UNSUPPORTED"
  );
  expectLiteral(
    root.limitsVersion,
    CHANGE_CONTRACT_LIMITS_VERSION,
    "/limitsVersion",
    diagnostics,
    "B1_CONTRACT_LIMITS_UNSUPPORTED"
  );
  expectOpaqueId(root.contractId, "/contractId", diagnostics);
  const revisionValid = expectRevisionId(root.revisionId, "/revisionId", diagnostics);
  const sequenceValid = expectPositiveSafeInteger(
    root.sequence,
    "/sequence",
    diagnostics,
    CHANGE_CONTRACT_V1_LIMITS.maximumSequence
  );
  if (root.predecessorRevisionId !== null) {
    expectRevisionId(root.predecessorRevisionId, "/predecessorRevisionId", diagnostics);
  }
  validateAuthority(root.authority, diagnostics);
  validateTask(root.task, diagnostics);
  validateBaseline(root.baseline, diagnostics);
  const scope = validateScope(root.scope, diagnostics);
  validateConstraints(root.constraints, diagnostics, scope);
  validateGates(root.gates, diagnostics);
  validateAmendment(
    root.amendment,
    sequenceValid ? root.sequence : undefined,
    root.predecessorRevisionId,
    diagnostics
  );

  if (diagnostics.length > 0) {
    return failure(diagnostics);
  }
  const candidate = root as unknown as ParsedValidatedChangeContractV1;
  if (revisionValid) {
    const expected = computeValidatedChangeContractRevisionIdV1(candidate);
    if (candidate.revisionId !== expected) {
      addDiagnostic(diagnostics, 9, "B1_CONTRACT_HASH_MISMATCH", "/revisionId");
    }
  }
  if (diagnostics.length > 0) {
    return failure(diagnostics);
  }
  return Object.freeze({
    ok: true as const,
    contract: freezeValidatedValue(root) as unknown as ChangeContractV1
  });
}

/**
 * The sole untrusted Change Contract v1 ingress.
 *
 * Runtime callers must supply bounded canonical JSON text. Non-string values
 * are rejected before reflection, property access, or semantic inspection.
 */
export function validateChangeContractV1(
  input: string
): ChangeContractValidationResult {
  const admitted = admitChangeContractJsonTextV1(input);
  if (!admitted.ok) {
    const diagnostics: PhaseDiagnostic[] = [];
    for (const issue of admitted.issues) {
      addDiagnostic(diagnostics, 1, issue.code, issue.fieldPath);
    }
    return failure(diagnostics);
  }
  if (!isRecord(admitted.value)) {
    return failure([{
      code: "B1_CONTRACT_VALUE_INVALID",
      fieldPath: "/",
      severity: "error",
      phase: 2
    }]);
  }

  const resourceDiagnostics: PhaseDiagnostic[] = [];
  preflightParsedCollectionLimits(admitted.value, resourceDiagnostics);
  if (resourceDiagnostics.length > 0) {
    return failure(resourceDiagnostics);
  }

  if (
    typeof admitted.value.schemaVersion === "string" &&
    admitted.value.schemaVersion !== CHANGE_CONTRACT_SCHEMA_VERSION
  ) {
    return failure([{
      code: "B1_CONTRACT_VERSION_UNSUPPORTED",
      fieldPath: "/schemaVersion",
      severity: "error",
      phase: 0
    }]);
  }

  const validated = validateParsedChangeContractV1(admitted.value);
  if (!validated.ok) {
    return validated;
  }

  // The admitted text is well-formed scalar data, so string equality here is
  // exactly equivalent to equality of its UTF-8 bytes.
  if (
    canonicalValidatedChangeContractJsonV1(
      validated.contract as ParsedValidatedChangeContractV1
    ) !== admitted.text
  ) {
    return failure([{
      code: "B1_CONTRACT_CANONICAL_FORM_INVALID",
      fieldPath: "/",
      severity: "error",
      phase: 3
    }]);
  }
  return validated;
}
