import { sha256 } from "../infrastructure/hash.js";
import {
  CHANGE_CONTRACT_REVISION_PREFIX,
  CHANGE_CONTRACT_SCHEMA_VERSION,
  CHANGE_CONTRACT_V1_LIMITS,
  type ChangeContractDiagnosticCode,
  type ChangeContractSemanticProjectionV1,
  type ChangeContractV1
} from "./change-contract-domain.js";

export type ChangeContractCanonicalPrimitive = null | boolean | number | string;
export type ChangeContractCanonicalValue =
  | ChangeContractCanonicalPrimitive
  | readonly ChangeContractCanonicalValue[]
  | { readonly [key: string]: ChangeContractCanonicalValue };

declare const PARSED_VALIDATED_CHANGE_CONTRACT_V1: unique symbol;
export type ParsedValidatedChangeContractV1 = ChangeContractV1 & {
  readonly [PARSED_VALIDATED_CHANGE_CONTRACT_V1]: true;
};

declare const PARSED_VALIDATED_CHANGE_CONTRACT_SEMANTIC_PROJECTION_V1: unique symbol;
export type ParsedValidatedChangeContractSemanticProjectionV1 =
  ChangeContractSemanticProjectionV1 & {
    readonly [PARSED_VALIDATED_CHANGE_CONTRACT_SEMANTIC_PROJECTION_V1]: true;
  };

export interface ChangeContractPlainDataLimitsV1 {
  readonly canonicalJsonBytes: number;
  readonly traversalNodes: number;
  readonly traversalDepth: number;
  readonly objectKeyBytes: number;
}

export interface ChangeContractPlainDataIssue {
  readonly code: ChangeContractDiagnosticCode;
  readonly fieldPath: string;
}

export type ChangeContractJsonAdmission =
  | {
      readonly ok: true;
      readonly value: ChangeContractCanonicalValue;
      readonly text: string;
      readonly utf8Bytes: number;
      readonly nodes: number;
      readonly depth: number;
    }
  | {
      readonly ok: false;
      readonly issues: readonly ChangeContractPlainDataIssue[];
    };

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

const SAFE_DIAGNOSTIC_KEYS = new Set([
  "amendment", "analysisContextId", "approvalRef", "approvedAt",
  "authority", "authorityRef", "authorityRequirements", "baseline",
  "binding", "budgetCode", "budgets", "canonicalRootHash", "capability",
  "commissioningAuthorityRef", "constraints", "contractId", "delegationRef",
  "description", "entry", "evaluation", "excluded", "exit",
  "expectedEvidence", "gates", "gateId", "generationId", "included", "kind",
  "limitsVersion", "maximum", "operations", "overlayId", "path",
  "policyOwnerRef", "policyVersion", "predecessorRevisionId", "profiles",
  "projectId", "prohibitions", "prospectiveOnly", "purposeCode", "rationale",
  "reasonCode", "resolution", "revision", "revisionId", "schemaVersion",
  "scope", "selectorId", "sequence", "stagedOverlayId", "state", "summary",
  "task", "unspecifiedCapability", "unstagedOverlayId", "value", "worktreeId"
]);

type BoundedUtf8Length = number | "INVALID_SCALAR" | "LIMIT_EXCEEDED";

function boundedUtf8Length(
  value: string,
  maximum: number
): BoundedUtf8Length {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const current = value.charCodeAt(index);
    if (current <= 0x7f) {
      bytes += 1;
    } else if (current <= 0x7ff) {
      bytes += 2;
    } else if (current >= 0xd800 && current <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) {
        return "INVALID_SCALAR";
      }
      bytes += 4;
      index += 1;
    } else if (current >= 0xdc00 && current <= 0xdfff) {
      return "INVALID_SCALAR";
    } else {
      bytes += 3;
    }
    if (bytes > maximum) {
      return "LIMIT_EXCEEDED";
    }
  }
  return bytes;
}

export function isCanonicalChangeContractStringV1(value: string): boolean {
  return (
    boundedUtf8Length(value, Number.MAX_SAFE_INTEGER) !== "INVALID_SCALAR" &&
    value.normalize("NFC") === value &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value) &&
    value.trim() === value
  );
}

function exceedsLexicalJsonDepth(
  value: string,
  maximumDepth: number
): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const current = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (current === "\\") {
        escaped = true;
      } else if (current === '"') {
        inString = false;
      }
      continue;
    }
    if (current === '"') {
      inString = true;
    } else if (current === "{" || current === "[") {
      depth += 1;
      if (depth > maximumDepth) {
        return true;
      }
    } else if ((current === "}" || current === "]") && depth > 0) {
      depth -= 1;
    }
  }
  return false;
}

interface ScanState {
  readonly issues: ChangeContractPlainDataIssue[];
  readonly limits: ChangeContractPlainDataLimitsV1;
  nodes: number;
  maximumDepth: number;
}

function addIssue(
  state: ScanState,
  code: ChangeContractDiagnosticCode,
  fieldPath: string
): void {
  if (state.issues.length < CHANGE_CONTRACT_V1_LIMITS.diagnostics) {
    state.issues.push({ code, fieldPath });
  }
}

// PARSED_JSON_VALUE_ONLY: every value reaching this function is created by
// JSON.parse after the serialized UTF-8 admission bound has passed. Therefore
// property reads and Object.keys cannot invoke attacker-controlled callbacks.
function scanParsedJsonValue(
  input: unknown,
  fieldPath: string,
  depth: number,
  state: ScanState
): ChangeContractCanonicalValue | undefined {
  state.nodes += 1;
  state.maximumDepth = Math.max(state.maximumDepth, depth);
  if (state.nodes > state.limits.traversalNodes) {
    addIssue(state, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
    return undefined;
  }
  if (depth > state.limits.traversalDepth) {
    addIssue(state, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
    return undefined;
  }
  if (input === null || typeof input === "boolean") {
    return input;
  }
  if (typeof input === "string") {
    if (!isCanonicalChangeContractStringV1(input)) {
      addIssue(state, "B1_CONTRACT_CANONICAL_FORM_INVALID", fieldPath);
      return undefined;
    }
    return input;
  }
  if (typeof input === "number") {
    if (!Number.isSafeInteger(input) || input <= 0 || Object.is(input, -0)) {
      addIssue(state, "B1_CONTRACT_VALUE_INVALID", fieldPath);
      return undefined;
    }
    return input;
  }
  if (typeof input !== "object") {
    addIssue(state, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    return undefined;
  }

  if (Array.isArray(input)) {
    if (input.length > state.limits.traversalNodes - state.nodes) {
      addIssue(state, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
      return undefined;
    }
    const result: ChangeContractCanonicalValue[] = [];
    for (let index = 0; index < input.length; index += 1) {
      const child = scanParsedJsonValue(
        input[index],
        `${fieldPath}/${index}`,
        depth + 1,
        state
      );
      if (child !== undefined) {
        result.push(child);
      }
    }
    return result;
  }

  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > state.limits.traversalNodes - state.nodes) {
    addIssue(state, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
    return undefined;
  }
  for (const key of keys) {
    const keyBytes = boundedUtf8Length(key, state.limits.objectKeyBytes);
    if (keyBytes === "LIMIT_EXCEEDED") {
      addIssue(state, "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath);
    } else if (keyBytes === "INVALID_SCALAR") {
      addIssue(state, "B1_CONTRACT_VALUE_INVALID", fieldPath);
    }
  }
  const result: Record<string, ChangeContractCanonicalValue> = {};
  for (const key of [...keys].sort(compareCodePoints)) {
    const child = scanParsedJsonValue(
      record[key],
      SAFE_DIAGNOSTIC_KEYS.has(key) ? `${fieldPath}/${key}` : fieldPath,
      depth + 1,
      state
    );
    if (child !== undefined) {
      Object.defineProperty(result, key, {
        value: child,
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
  }
  return result;
}

/**
 * Internal bounded plain-JSON ingress support for closed Change Contract
 * workflow schemas. Callers must still perform their exact schema validation.
 */
export function admitChangeContractPlainDataJsonTextV1(
  input: string,
  limits: ChangeContractPlainDataLimitsV1
): ChangeContractJsonAdmission {
  // This runtime guard must remain the first operation on input.
  if (typeof input !== "string") {
    return {
      ok: false,
      issues: [{ code: "B1_CONTRACT_VALUE_INVALID", fieldPath: "" }]
    };
  }
  const utf8Bytes = boundedUtf8Length(
    input,
    limits.canonicalJsonBytes
  );
  if (utf8Bytes === "INVALID_SCALAR") {
    return {
      ok: false,
      issues: [{ code: "B1_CONTRACT_VALUE_INVALID", fieldPath: "" }]
    };
  }
  if (utf8Bytes === "LIMIT_EXCEEDED") {
    return {
      ok: false,
      issues: [{ code: "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath: "" }]
    };
  }
  if (exceedsLexicalJsonDepth(input, limits.traversalDepth)) {
    return {
      ok: false,
      issues: [{ code: "B1_CONTRACT_LIMIT_EXCEEDED", fieldPath: "" }]
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input) as unknown;
  } catch {
    return {
      ok: false,
      issues: [{ code: "B1_CONTRACT_CANONICAL_FORM_INVALID", fieldPath: "" }]
    };
  }

  const state: ScanState = {
    issues: [],
    limits,
    nodes: 0,
    maximumDepth: 0
  };
  const value = scanParsedJsonValue(parsed, "", 1, state);
  if (state.issues.length > 0 || value === undefined) {
    return { ok: false, issues: Object.freeze([...state.issues]) };
  }
  return {
    ok: true,
    value,
    text: input,
    utf8Bytes,
    nodes: state.nodes,
    depth: state.maximumDepth
  };
}

/** Internal canonical ingress support; the public validator is the sole API. */
export function admitChangeContractJsonTextV1(
  input: string
): ChangeContractJsonAdmission {
  return admitChangeContractPlainDataJsonTextV1(
    input,
    CHANGE_CONTRACT_V1_LIMITS
  );
}

function canonicalValidatedChangeContractValueV1(
  input:
    | ParsedValidatedChangeContractV1
    | ParsedValidatedChangeContractSemanticProjectionV1
    | ChangeContractSemanticProjectionV1,
  limits: ChangeContractPlainDataLimitsV1 = CHANGE_CONTRACT_V1_LIMITS
): ChangeContractCanonicalValue {
  const state: ScanState = {
    issues: [],
    limits,
    nodes: 0,
    maximumDepth: 0
  };
  const value = scanParsedJsonValue(input, "", 1, state);
  if (state.issues.length > 0 || value === undefined) {
    throw new TypeError("Change Contract value is not bounded canonical plain data.");
  }
  return value;
}

function canonicalValidatedChangeContractJsonValueV1(
  input:
    | ParsedValidatedChangeContractV1
    | ParsedValidatedChangeContractSemanticProjectionV1
    | ChangeContractSemanticProjectionV1
): string {
  const json = JSON.stringify(canonicalValidatedChangeContractValueV1(input));
  const bytes = boundedUtf8Length(json, CHANGE_CONTRACT_V1_LIMITS.canonicalJsonBytes);
  if (bytes === "LIMIT_EXCEEDED") {
    throw new RangeError("Change Contract exceeds the canonical JSON byte limit.");
  }
  if (bytes === "INVALID_SCALAR") {
    throw new TypeError("Change Contract contains malformed Unicode scalar data.");
  }
  return json;
}

/** VALIDATED_PARSED_JSON_ONLY: not an untrusted object ingress. */
export function canonicalValidatedChangeContractJsonV1(
  contract: ParsedValidatedChangeContractV1
): string {
  return canonicalValidatedChangeContractJsonValueV1(contract);
}

/** VALIDATED_SEMANTIC_PROJECTION_ONLY: not an untrusted object ingress. */
export function canonicalValidatedChangeContractSemanticJsonV1(
  projection: ParsedValidatedChangeContractSemanticProjectionV1
): string {
  return canonicalValidatedChangeContractJsonValueV1(projection);
}

export type ChangeContractPlainDataCanonicalizationV1 =
  | Readonly<{
      ok: true;
      json: string;
      nodes: number;
      depth: number;
    }>
  | Readonly<{
      ok: false;
      issues: readonly ChangeContractPlainDataIssue[];
    }>;

/** VALIDATED_INTERNAL_PLAIN_DATA_ONLY: not an untrusted object ingress. */
export function canonicalizeValidatedChangeContractPlainDataV1(
  input: ChangeContractCanonicalValue,
  limits: ChangeContractPlainDataLimitsV1
): ChangeContractPlainDataCanonicalizationV1 {
  const state: ScanState = {
    issues: [],
    limits,
    nodes: 0,
    maximumDepth: 0
  };
  const value = scanParsedJsonValue(input, "", 1, state);
  if (state.issues.length > 0 || value === undefined) {
    return Object.freeze({
      ok: false as const,
      issues: Object.freeze(state.issues.map((issue) => Object.freeze({ ...issue })))
    });
  }
  const json = JSON.stringify(value);
  const bytes = boundedUtf8Length(json, limits.canonicalJsonBytes);
  if (bytes === "LIMIT_EXCEEDED") {
    return Object.freeze({
      ok: false as const,
      issues: Object.freeze([Object.freeze({
        code: "B1_CONTRACT_LIMIT_EXCEEDED" as const,
        fieldPath: ""
      })])
    });
  }
  if (bytes === "INVALID_SCALAR") {
    return Object.freeze({
      ok: false as const,
      issues: Object.freeze([Object.freeze({
        code: "B1_CONTRACT_VALUE_INVALID" as const,
        fieldPath: ""
      })])
    });
  }
  return Object.freeze({
    ok: true as const,
    json,
    nodes: state.nodes,
    depth: state.maximumDepth
  });
}

function changeContractSemanticProjectionV1(
  contract: ParsedValidatedChangeContractV1
): ChangeContractSemanticProjectionV1 {
  const {
    revisionId: _revisionId,
    authority,
    ...contractRest
  } = contract;
  const {
    approvalRef: _approvalRef,
    approvedAt: _approvedAt,
    ...semanticAuthority
  } = authority;
  return {
    ...contractRest,
    authority: semanticAuthority
  };
}

/** VALIDATED_PARSED_JSON_ONLY: not an untrusted object ingress. */
export function computeValidatedChangeContractRevisionIdV1(
  contract: ParsedValidatedChangeContractV1
): string {
  const semanticProjection = changeContractSemanticProjectionV1(contract);
  return computeChangeContractSemanticRevisionIdV1(semanticProjection);
}

function computeChangeContractSemanticRevisionIdV1(
  semanticProjection: ChangeContractSemanticProjectionV1
): string {
  const json = canonicalValidatedChangeContractJsonValueV1(semanticProjection);
  const bytes = Buffer.from(json, "utf8");
  const framed = Buffer.concat([
    Buffer.from(CHANGE_CONTRACT_SCHEMA_VERSION, "utf8"),
    Buffer.from([0]),
    Buffer.from(String(bytes.length), "ascii"),
    Buffer.from([0]),
    bytes
  ]);
  return `${CHANGE_CONTRACT_REVISION_PREFIX}${sha256(framed)}`;
}

/** VALIDATED_SEMANTIC_PROJECTION_ONLY: uses the B1.1 framing/hash implementation. */
export function computeValidatedChangeContractSemanticRevisionIdV1(
  projection: ParsedValidatedChangeContractSemanticProjectionV1
): string {
  return computeChangeContractSemanticRevisionIdV1(projection);
}
