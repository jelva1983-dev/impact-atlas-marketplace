import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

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
  PROHIBITION_CODES,
  PURPOSE_CODES,
  SCOPE_OPERATIONS,
  compareChangeContractBaselineV1,
  deriveRequiredFilesystemCapabilitiesV1,
  evaluateChangeContractActivationV1,
  evaluateChangeContractAuthorityV1,
  isChangeContractActionInScopeV1,
  validateChangeContractPredecessorV1,
  validateChangeContractV1 as validateChangeContractJsonTextV1,
  type ChangeContractDiagnosticCode,
  type ChangeContractV1,
  type CurrentBaselineFactsV1,
  type TrustedAuthorityFactsV1
} from "../../src/core/change-contract/index.js";

const GOLDEN_SEMANTIC_JSON =
  '{"amendment":{"kind":"initial","prospectiveOnly":true,"rationale":"Initial reviewed commission","reasonCode":"INITIAL_COMMISSION"},"authority":{"commissioningAuthorityRef":{"state":"known","value":"human:commissioner"},"delegationRef":{"state":"not_applicable","value":null},"policyOwnerRef":{"state":"known","value":"owner:repository"}},"baseline":{"analysisContextId":"context:source-only","binding":"exact_at_activation","canonicalRootHash":"1111111111111111111111111111111111111111111111111111111111111111","generationId":{"state":"known","value":"generation:one"},"overlayId":"overlay:all","profiles":["node:development"],"projectId":"project:atlas","revision":"2222222222222222222222222222222222222222","stagedOverlayId":"overlay:staged","unstagedOverlayId":"overlay:unstaged","worktreeId":"worktree:b1-1"},"constraints":{"authorityRequirements":[{"authorityRef":{"state":"known","value":"authority:filesystem-read"},"capability":"filesystem_read"},{"authorityRef":{"state":"known","value":"authority:filesystem-write"},"capability":"filesystem_write"}],"budgets":[{"budgetCode":"changed_paths","maximum":25}],"prohibitions":["scope_expansion","retrospective_authorization","agent_self_approval","raw_prompt_retention","private_reasoning","raw_tool_payload","raw_terminal_output","secret_retention"],"unspecifiedCapability":"prohibited"},"contractId":"contract:golden","gates":{"entry":[{"description":"Exact baseline matches","expectedEvidence":["workspace_identity"],"gateId":"gate:baseline","kind":"baseline_match"},{"description":"Authority is current","expectedEvidence":["authority_verification"],"gateId":"gate:authority","kind":"authority_verified"},{"description":"Scope reviewed","expectedEvidence":["git_diff"],"gateId":"gate:scope","kind":"scope_reviewed"}],"evaluation":"all_required","exit":[{"description":"Focused checks pass","expectedEvidence":["check_result"],"gateId":"gate:checks","kind":"required_check"}]},"limitsVersion":"impact-atlas.change-contract-limits.v1","policyVersion":"impact-atlas.change-contract-policy.v1","predecessorRevisionId":null,"schemaVersion":"impact-atlas.change-contract.v1","scope":{"excluded":[],"included":[{"kind":"repository","operations":["read","modify"],"path":null,"selectorId":"selector:repository"}],"resolution":"exclusion_wins"},"sequence":1,"task":{"purposeCode":"feature","summary":"Implement the pure Change Contract v1 domain"}}';
const GOLDEN_REVISION_ID =
  "change-contract-revision-sha256:74b340c4f049a5f1752de53e15861bbc8b745386935fba0f7a700dc367c0ddc4";

function ordered<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => ordered(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, item]) => [key, ordered(item)])
    ) as T;
  }
  return value;
}

function goldenContract(): ChangeContractV1 {
  const semantic = JSON.parse(GOLDEN_SEMANTIC_JSON) as Record<string, unknown>;
  const authority = semantic.authority as Record<string, unknown>;
  return ordered({
    ...semantic,
    authority: {
      ...authority,
      approvalRef: { state: "known", value: "approval:golden" },
      approvedAt: "2026-08-09T12:34:56.789Z"
    },
    revisionId: GOLDEN_REVISION_ID
  }) as unknown as ChangeContractV1;
}

function mutableContract(): Record<string, any> {
  return structuredClone(goldenContract()) as Record<string, any>;
}

function semanticProjectionFixture(
  contract: ChangeContractV1
): Record<string, unknown> {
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
  return ordered({ ...contractRest, authority: semanticAuthority });
}

function independentRevisionId(contract: ChangeContractV1): string {
  const semanticJson = JSON.stringify(semanticProjectionFixture(contract));
  const bytes = Buffer.from(semanticJson, "utf8");
  return `${CHANGE_CONTRACT_REVISION_PREFIX}${createHash("sha256")
    .update(CHANGE_CONTRACT_SCHEMA_VERSION, "utf8")
    .update(Buffer.from([0]))
    .update(String(bytes.length), "ascii")
    .update(Buffer.from([0]))
    .update(bytes)
    .digest("hex")}`;
}

function refinalize(input: Record<string, any>): ChangeContractV1 {
  const provisional = ordered({
    ...input,
    revisionId: `${CHANGE_CONTRACT_REVISION_PREFIX}${"0".repeat(64)}`
  }) as unknown as ChangeContractV1;
  const revisionId = independentRevisionId(provisional);
  return ordered({ ...provisional, revisionId }) as ChangeContractV1;
}

function fixtureJson(input: unknown): string {
  const json = JSON.stringify(input);
  if (typeof json !== "string") {
    throw new TypeError("Test fixture is not JSON serializable.");
  }
  return json;
}

function validateChangeContractV1(input: unknown) {
  return validateChangeContractJsonTextV1(fixtureJson(input));
}

function expectFailure(
  input: unknown,
  code: ChangeContractDiagnosticCode
): void {
  const result = validateChangeContractV1(input);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.diagnostics.map((item) => item.code)).toContain(code);
    expect(result.diagnostics.every((item) =>
      Object.keys(item).sort().join(",") === "code,fieldPath,severity"
    )).toBe(true);
  }
}

function expectFailureCodeFromJson(
  input: string,
  code: ChangeContractDiagnosticCode
): void {
  const result = validateChangeContractJsonTextV1(input);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.diagnostics.map((item) => item.code)).toContain(code);
  }
}

function currentBaseline(contract = goldenContract()): CurrentBaselineFactsV1 {
  const { binding: _binding, ...current } = structuredClone(contract.baseline);
  return current;
}

function authorityFacts(
  contract = goldenContract(),
  approvalValid = true,
  approvalRevoked = false
): TrustedAuthorityFactsV1 {
  return {
    approvalValid,
    approvalRevoked,
    capabilityAuthorities: contract.constraints.authorityRequirements.map(
      (requirement) => ({
        capability: requirement.capability,
        authorityRef: requirement.authorityRef.value,
        valid: true
      })
    )
  };
}

describe("ChangeContractV1 identities and independent golden vector", () => {
  it("exports the exact independent schema, policy, limits, and revision identities", () => {
    expect(CHANGE_CONTRACT_SCHEMA_VERSION).toBe("impact-atlas.change-contract.v1");
    expect(CHANGE_CONTRACT_POLICY_VERSION).toBe(
      "impact-atlas.change-contract-policy.v1"
    );
    expect(CHANGE_CONTRACT_LIMITS_VERSION).toBe(
      "impact-atlas.change-contract-limits.v1"
    );
    expect(CHANGE_CONTRACT_REVISION_PREFIX).toBe(
      "change-contract-revision-sha256:"
    );
  });

  it("matches the hard-coded canonical semantic bytes and independently reviewed SHA-256", () => {
    const contract = goldenContract();
    const projection = semanticProjectionFixture(contract);
    expect(JSON.stringify(projection)).toBe(
      GOLDEN_SEMANTIC_JSON
    );
    expect(Buffer.byteLength(GOLDEN_SEMANTIC_JSON, "utf8")).toBe(2_398);

    const bytes = Buffer.from(GOLDEN_SEMANTIC_JSON, "utf8");
    const independent = createHash("sha256")
      .update(CHANGE_CONTRACT_SCHEMA_VERSION, "utf8")
      .update(Buffer.from([0]))
      .update(String(bytes.length), "ascii")
      .update(Buffer.from([0]))
      .update(bytes)
      .digest("hex");
    expect(`${CHANGE_CONTRACT_REVISION_PREFIX}${independent}`).toBe(
      GOLDEN_REVISION_ID
    );
    expect(independentRevisionId(contract)).toBe(GOLDEN_REVISION_ID);
    expect(validateChangeContractV1(contract)).toEqual({
      ok: true,
      contract
    });
  });

  it("separates semantic identity from approval reference and time", () => {
    const first = goldenContract();
    const second = mutableContract();
    second.authority.approvalRef.value = "approval:second";
    second.authority.approvedAt = "2026-08-10T01:02:03.004Z";
    const approvedAgain = ordered(second) as ChangeContractV1;

    expect(validateChangeContractV1(approvedAgain).ok).toBe(true);
    expect(approvedAgain.revisionId).toBe(first.revisionId);
    expect(fixtureJson(approvedAgain)).not.toBe(
      fixtureJson(first)
    );
  });
});

describe("closed vocabularies and exact shape", () => {
  it("publishes every accepted closed vocabulary without aliases", () => {
    expect(PURPOSE_CODES).toEqual([
      "bug_fix", "feature", "refactor", "documentation", "test", "analysis",
      "security", "release", "maintenance", "decision_package"
    ]);
    expect(CAPABILITY_CODES).toHaveLength(11);
    expect(PROHIBITION_CODES).toHaveLength(13);
    expect(GATE_KINDS).toHaveLength(9);
    expect(EVIDENCE_KINDS).toHaveLength(8);
    expect(AMENDMENT_KINDS).toHaveLength(7);
    expect(AMENDMENT_REASON_CODES).toHaveLength(8);
    expect(SCOPE_OPERATIONS).toEqual(["read", "create", "modify", "delete", "rename"]);
    expect(BUDGET_CODES).toHaveLength(6);
  });

  it.each(PURPOSE_CODES)("accepts PurposeCode %s", (purposeCode) => {
    const input = mutableContract();
    input.task.purposeCode = purposeCode;
    expect(validateChangeContractV1(refinalize(input)).ok).toBe(true);
  });

  it.each(CAPABILITY_CODES)("accepts CapabilityCode %s", (capability) => {
    const input = mutableContract();
    if (!input.constraints.authorityRequirements.some(
      (item: { capability: string }) => item.capability === capability
    )) {
      input.constraints.authorityRequirements.push({
        authorityRef: {
          state: "known",
          value: `authority:${capability.replaceAll("_", "-")}`
        },
        capability
      });
      input.constraints.authorityRequirements.sort(
        (left: { capability: string }, right: { capability: string }) =>
          CAPABILITY_CODES.indexOf(left.capability as (typeof CAPABILITY_CODES)[number]) -
          CAPABILITY_CODES.indexOf(right.capability as (typeof CAPABILITY_CODES)[number])
      );
    }
    expect(validateChangeContractV1(refinalize(input)).ok).toBe(true);
  });

  it("accepts every capability, budget, prohibition, gate, evidence, and scope value", () => {
    const input = mutableContract();
    input.constraints.authorityRequirements = CAPABILITY_CODES.map(
      (capability) => ({
        authorityRef: { state: "known", value: `authority:${capability.replaceAll("_", "-")}` },
        capability
      })
    );
    input.constraints.budgets = BUDGET_CODES.map((budgetCode, index) => ({
      budgetCode,
      maximum: index + 1
    }));
    input.constraints.prohibitions = [...PROHIBITION_CODES];
    input.constraints.authorityRequirements = input.constraints.authorityRequirements
      .filter((item: { capability: string }) =>
        item.capability !== "capture" && item.capability !== "public_contract_change"
      );
    input.scope.included[0].operations = [...SCOPE_OPERATIONS];
    input.gates.exit = GATE_KINDS.map((kind, index) => ({
      description: `Exit gate ${index}`,
      expectedEvidence: index === 0 ? [...EVIDENCE_KINDS] : ["check_result"],
      gateId: `gate:exit-${index.toString().padStart(2, "0")}`,
      kind
    }));
    expect(validateChangeContractV1(refinalize(input)).ok).toBe(true);
  });

  it.each(AMENDMENT_KINDS.slice(1))(
    "accepts later AmendmentKind %s",
    (kind) => {
      const input = mutableContract();
      input.sequence = 2;
      input.predecessorRevisionId = GOLDEN_REVISION_ID;
      input.amendment = {
        kind,
        prospectiveOnly: true,
        rationale: "Prospective amendment",
        reasonCode: "OPERATOR_REQUEST"
      };
      expect(validateChangeContractV1(refinalize(input)).ok).toBe(true);
    }
  );

  it.each(AMENDMENT_REASON_CODES.slice(1))(
    "accepts later AmendmentReasonCode %s",
    (reasonCode) => {
      const input = mutableContract();
      input.sequence = 2;
      input.predecessorRevisionId = GOLDEN_REVISION_ID;
      input.amendment = {
        kind: "correction",
        prospectiveOnly: true,
        rationale: "Prospective amendment",
        reasonCode
      };
      expect(validateChangeContractV1(refinalize(input)).ok).toBe(true);
    }
  );

  it("rejects unknown and missing fields without echoing their content", () => {
    const unknown = mutableContract();
    unknown.task.unaccepted = "PRIVATE_CANARY_DO_NOT_ECHO";
    const unknownResult = validateChangeContractV1(ordered(unknown));
    expect(unknownResult.ok).toBe(false);
    expect(JSON.stringify(unknownResult)).not.toContain("PRIVATE_CANARY_DO_NOT_ECHO");
    expect(JSON.stringify(unknownResult)).not.toContain("unaccepted");
    expectFailure(ordered(unknown), "B1_CONTRACT_FIELD_UNKNOWN");

    const missing = mutableContract();
    delete missing.task.summary;
    expectFailure(ordered(missing), "B1_CONTRACT_FIELD_MISSING");
  });

  it("fails closed for unsupported schema, policy, and limits versions", () => {
    for (const [field, code] of [
      ["schemaVersion", "B1_CONTRACT_VERSION_UNSUPPORTED"],
      ["policyVersion", "B1_CONTRACT_POLICY_UNSUPPORTED"],
      ["limitsVersion", "B1_CONTRACT_LIMITS_UNSUPPORTED"]
    ] as const) {
      const input = mutableContract();
      input[field] = `${input[field]}.unknown`;
      expectFailure(ordered(input), code);
    }
  });
});

describe("plain-data, Unicode, canonical form, and lexical JSON safety", () => {
  it("rejects every hostile non-string before getters, traps, or callbacks", () => {
    const sparse = new Array(2);
    sparse[0] = true;
    let getterCalls = 0;
    let ownKeysCalls = 0;
    let otherTrapCalls = 0;
    let callbackCalls = 0;
    const accessor = Object.defineProperty({}, "value", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "CANARY";
      }
    });
    const throwingProxy = new Proxy(accessor, {
      get() {
        otherTrapCalls += 1;
        throw new Error("get trap must not execute");
      },
      getOwnPropertyDescriptor() {
        otherTrapCalls += 1;
        throw new Error("descriptor trap must not execute");
      },
      getPrototypeOf() {
        otherTrapCalls += 1;
        throw new Error("prototype trap must not execute");
      },
      ownKeys() {
        ownKeysCalls += 1;
        throw new Error("ownKeys trap must not execute");
      }
    });
    const callbackCarrier = {
      toJSON() {
        callbackCalls += 1;
        throw new Error("toJSON callback must not execute");
      },
      valueOf() {
        callbackCalls += 1;
        throw new Error("valueOf callback must not execute");
      },
      [Symbol.iterator]() {
        callbackCalls += 1;
        throw new Error("iterator callback must not execute");
      }
    };
    const hugeOwnKeySet = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`key${index}`, true])
    );
    const hostile = [
      throwingProxy,
      accessor,
      hugeOwnKeySet,
      new Date(),
      new Map(),
      new Set(),
      Object.create({ customPrototype: true }),
      sparse,
      callbackCarrier
    ];
    for (const value of hostile) {
      const result = validateChangeContractJsonTextV1(
        value as unknown as string
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostics.map((item) => item.code)).toContain(
          "B1_CONTRACT_VALUE_INVALID"
        );
      }
    }
    expect(getterCalls).toBe(0);
    expect(ownKeysCalls).toBe(0);
    expect(otherTrapCalls).toBe(0);
    expect(callbackCalls).toBe(0);
  });

  it("preserves __proto__ as an own field for exact unknown-key rejection", () => {
    const input = mutableContract();
    Object.defineProperty(input, "__proto__", {
      value: "must-not-disappear",
      enumerable: true,
      writable: true,
      configurable: true
    });
    expectFailure(ordered(input), "B1_CONTRACT_FIELD_UNKNOWN");
  });

  it("never places an attacker-controlled unknown key into a diagnostic path", () => {
    const canaryKey = "PRIVATE_KEY_CANARY_MUST_NOT_ECHO";
    const input = mutableContract();
    input[canaryKey] = true;
    const result = validateChangeContractV1(ordered(input));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(canaryKey);
  });

  it("rejects a parsed wide object at the node budget", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 4_096 }, (_, index) => [`k${index}`, true])
    );
    const json = fixtureJson(wide);
    expect(Buffer.byteLength(json, "utf8")).toBeLessThan(65_536);
    const result = validateChangeContractJsonTextV1(json);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics.map((item) => item.code)).toContain(
        "B1_CONTRACT_LIMIT_EXCEEDED"
      );
    }
  });

  it.each([0, -0, -1, 1.5, Number.NaN, Infinity, -Infinity])(
    "rejects invalid numeric value %s",
    (value) => {
      const input = mutableContract();
      input.sequence = value;
      expectFailure(input, "B1_CONTRACT_VALUE_INVALID");
    }
  );

  it.each([
    "e\u0301",
    "control\u0000",
    "control\u0085",
    "control\u007f",
    "line\u2028separator",
    "line\u2029separator",
    " leading",
    "trailing ",
    "line\nfeed",
    "unpaired\ud800"
  ])("rejects non-canonical string %j", (summary) => {
    const input = mutableContract();
    input.task.summary = summary;
    expect(validateChangeContractV1(input).ok).toBe(false);
  });

  it("rejects timestamps without exact millisecond UTC syntax or real dates", () => {
    for (const timestamp of [
      "2026-08-09T12:34:56Z",
      "2026-08-09T12:34:56.789+00:00",
      "2026-02-30T12:34:56.789Z"
    ]) {
      const input = mutableContract();
      input.authority.approvedAt = timestamp;
      expectFailure(ordered(input), "B1_CONTRACT_VALUE_INVALID");
    }
  });

  it("rejects non-canonical object and semantic collection ordering", () => {
    const valid = goldenContract();
    const { task, ...rest } = valid;
    expectFailure({ task, ...rest }, "B1_CONTRACT_CANONICAL_FORM_INVALID");

    const profiles = mutableContract();
    profiles.baseline.profiles = ["z:profile", "a:profile"];
    expectFailure(ordered(profiles), "B1_CONTRACT_CANONICAL_FORM_INVALID");

    const operations = mutableContract();
    operations.scope.included[0].operations = ["modify", "read"];
    expectFailure(ordered(operations), "B1_CONTRACT_CANONICAL_FORM_INVALID");
  });

  it("rejects whitespace, exponent notation, duplicate members, and noncanonical escapes in raw JSON", () => {
    const json = fixtureJson(goldenContract());
    for (const raw of [
      ` ${json}`,
      json.replace('"sequence":1', '"sequence":1e0'),
      json.replace('"sequence":1', '"sequence":1,"sequence":1'),
      json.replace("feature", "\\u0066eature")
    ]) {
      const result = validateChangeContractJsonTextV1(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostics.map((item) => item.code)).toContain(
          "B1_CONTRACT_CANONICAL_FORM_INVALID"
        );
      }
    }
    expect(validateChangeContractJsonTextV1(json).ok).toBe(true);
  });
});

describe("hard v1 bounds", () => {
  it("fixes every accepted non-caller-raiseable limit", () => {
    expect(CHANGE_CONTRACT_V1_LIMITS).toEqual({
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
    });
  });

  it("bounds raw UTF-8 text at 65,536 bytes before parse", () => {
    const canonical = fixtureJson(goldenContract());
    const padded = (bytes: number): string =>
      `${" ".repeat(bytes - Buffer.byteLength(canonical, "utf8"))}${canonical}`;

    for (const bytes of [65_535, 65_536]) {
      const raw = padded(bytes);
      expect(Buffer.byteLength(raw, "utf8")).toBe(bytes);
      const result = validateChangeContractJsonTextV1(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostics.map((item) => item.code)).toContain(
          "B1_CONTRACT_CANONICAL_FORM_INVALID"
        );
        expect(result.diagnostics.map((item) => item.code)).not.toContain(
          "B1_CONTRACT_LIMIT_EXCEEDED"
        );
      }
    }

    const oversized = padded(65_537);
    const result = validateChangeContractJsonTextV1(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics).toEqual([{
        code: "B1_CONTRACT_LIMIT_EXCEEDED",
        fieldPath: "/",
        severity: "error"
      }]);
    }
  });

  it("counts two-, three-, and four-byte Unicode scalars at the raw bound", () => {
    for (const [scalar, scalarBytes] of [
      ["é", 2],
      ["€", 3],
      ["😀", 4]
    ] as const) {
      const admittedCount = Math.floor((65_536 - 2) / scalarBytes);
      const admitted = JSON.stringify(scalar.repeat(admittedCount));
      expect(Buffer.byteLength(admitted, "utf8")).toBeLessThanOrEqual(65_536);
      const admittedResult = validateChangeContractJsonTextV1(admitted);
      expect(admittedResult.ok).toBe(false);
      if (!admittedResult.ok) {
        expect(admittedResult.diagnostics.map((item) => item.code)).not.toContain(
          "B1_CONTRACT_LIMIT_EXCEEDED"
        );
      }

      const oversized = JSON.stringify(scalar.repeat(admittedCount + 1));
      expect(Buffer.byteLength(oversized, "utf8")).toBeGreaterThan(65_536);
      expectFailureCodeFromJson(oversized, "B1_CONTRACT_LIMIT_EXCEEDED");
    }
  });

  it("enforces parsed node/depth gates and stresses bounded key enumeration", () => {
    const nestedJson = (levels: number): string =>
      `${"[".repeat(levels)}null${"]".repeat(levels)}`;
    const atDepth = validateChangeContractJsonTextV1(nestedJson(31));
    expect(atDepth.ok).toBe(false);
    if (!atDepth.ok) {
      expect(atDepth.diagnostics.map((item) => item.code)).not.toContain(
        "B1_CONTRACT_LIMIT_EXCEEDED"
      );
    }
    for (const levels of [32, 33]) {
      const result = validateChangeContractJsonTextV1(nestedJson(levels));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostics.map((item) => item.code)).toContain(
          "B1_CONTRACT_LIMIT_EXCEEDED"
        );
      }
    }

    const manyTinyKeys = Object.fromEntries(
      Array.from(
        { length: 4_095 },
        (_, index) => [`k${index.toString().padStart(4, "0")}`, true]
      )
    );
    const manyTinyKeysJson = fixtureJson(manyTinyKeys);
    expect(Buffer.byteLength(manyTinyKeysJson, "utf8")).toBeLessThan(65_536);
    const atNodeLimit = validateChangeContractJsonTextV1(manyTinyKeysJson);
    expect(atNodeLimit.ok).toBe(false);
    if (!atNodeLimit.ok) {
      expect(atNodeLimit.diagnostics.map((item) => item.code)).not.toContain(
        "B1_CONTRACT_LIMIT_EXCEEDED"
      );
    }

    const aboveNodeLimitJson = fixtureJson({ ...manyTinyKeys, extra: true });
    expect(Buffer.byteLength(aboveNodeLimitJson, "utf8")).toBeLessThan(65_536);
    expectFailureCodeFromJson(
      aboveNodeLimitJson,
      "B1_CONTRACT_LIMIT_EXCEEDED"
    );
  });

  it("enforces ASCII/multibyte key-byte bounds and malformed scalars", () => {
    for (const acceptedKey of ["a".repeat(64), "é".repeat(32)]) {
      const result = validateChangeContractJsonTextV1(
        fixtureJson({ [acceptedKey]: true })
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.diagnostics.map((item) => item.code)).not.toContain(
          "B1_CONTRACT_LIMIT_EXCEEDED"
        );
      }
    }
    for (const rejectedKey of ["a".repeat(65), "é".repeat(33)]) {
      expectFailureCodeFromJson(
        fixtureJson({ [rejectedKey]: true }),
        "B1_CONTRACT_LIMIT_EXCEEDED"
      );
    }

    for (const malformedScalar of ['"\ud800"', '"\udc00"']) {
      expectFailureCodeFromJson(
        malformedScalar,
        "B1_CONTRACT_VALUE_INVALID"
      );
    }
  });

  it("enforces text, identity, sequence, path byte, and segment bounds ±1", () => {
    for (const [field, accepted, rejected] of [
      ["summary", "a".repeat(1_024), "a".repeat(1_025)],
      ["description", "a".repeat(512), "a".repeat(513)],
      ["rationale", "a".repeat(512), "a".repeat(513)]
    ] as const) {
      const atLimit = mutableContract();
      const above = mutableContract();
      if (field === "summary") {
        atLimit.task.summary = accepted;
        above.task.summary = rejected;
      } else if (field === "description") {
        atLimit.gates.exit[0].description = accepted;
        above.gates.exit[0].description = rejected;
      } else {
        atLimit.amendment.rationale = accepted;
        above.amendment.rationale = rejected;
      }
      expect(validateChangeContractV1(refinalize(atLimit)).ok).toBe(true);
      expectFailure(ordered(above), "B1_CONTRACT_LIMIT_EXCEEDED");
    }

    const identityAtLimit = mutableContract();
    identityAtLimit.contractId = "a".repeat(256);
    expect(validateChangeContractV1(refinalize(identityAtLimit)).ok).toBe(true);
    const identityAbove = mutableContract();
    identityAbove.contractId = "a".repeat(257);
    expectFailure(ordered(identityAbove), "B1_CONTRACT_IDENTITY_INVALID");

    const maximumSequence = mutableContract();
    maximumSequence.sequence = 1_000_000;
    maximumSequence.predecessorRevisionId = GOLDEN_REVISION_ID;
    maximumSequence.amendment = {
      kind: "correction",
      prospectiveOnly: true,
      rationale: "Maximum sequence",
      reasonCode: "ERROR_CORRECTION"
    };
    expect(validateChangeContractV1(refinalize(maximumSequence)).ok).toBe(true);
    const sequenceAbove = structuredClone(maximumSequence);
    sequenceAbove.sequence = 1_000_001;
    expectFailure(ordered(sequenceAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const pathAtLimit = mutableContract();
    pathAtLimit.scope.included = [{
      kind: "file",
      operations: ["read"],
      path: "a".repeat(1_024),
      selectorId: "selector:path"
    }];
    expect(validateChangeContractV1(refinalize(pathAtLimit)).ok).toBe(true);
    const pathAbove = structuredClone(pathAtLimit);
    pathAbove.scope.included[0].path = "a".repeat(1_025);
    expectFailure(ordered(pathAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const segmentsAtLimit = mutableContract();
    segmentsAtLimit.scope.included = [{
      kind: "file",
      operations: ["read"],
      path: new Array(128).fill("a").join("/"),
      selectorId: "selector:segments"
    }];
    expect(validateChangeContractV1(refinalize(segmentsAtLimit)).ok).toBe(true);
    const segmentsAbove = structuredClone(segmentsAtLimit);
    segmentsAbove.scope.included[0].path = new Array(129).fill("a").join("/");
    expectFailure(ordered(segmentsAbove), "B1_CONTRACT_LIMIT_EXCEEDED");
  });

  it("enforces collection bounds and caps diagnostics at 64", () => {
    const profilesAtLimit = mutableContract();
    profilesAtLimit.baseline.profiles = Array.from(
      { length: 64 },
      (_, index) => `profile:${index.toString().padStart(3, "0")}`
    );
    expect(validateChangeContractV1(refinalize(profilesAtLimit)).ok).toBe(true);
    const profilesAbove = structuredClone(profilesAtLimit);
    profilesAbove.baseline.profiles.push("profile:064");
    expectFailure(ordered(profilesAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const selectors = (count: number, excluded = false): Record<string, any>[] =>
      Array.from({ length: count }, (_, index) => ({
        kind: excluded ? "directory" : "file",
        operations: ["read"],
        path: `${excluded ? "excluded" : "included"}/${index.toString().padStart(3, "0")}`,
        selectorId: `selector:${excluded ? "x" : "i"}-${index.toString().padStart(3, "0")}`
      }));
    const includedAtLimit = mutableContract();
    includedAtLimit.scope.included = selectors(256);
    expect(validateChangeContractV1(refinalize(includedAtLimit)).ok).toBe(true);
    const includedAbove = mutableContract();
    includedAbove.scope.included = selectors(257);
    expectFailure(ordered(includedAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const excludedAtLimit = mutableContract();
    excludedAtLimit.scope.excluded = selectors(256, true);
    expect(validateChangeContractV1(refinalize(excludedAtLimit)).ok).toBe(true);
    const excludedAbove = mutableContract();
    excludedAbove.scope.excluded = selectors(257, true);
    expectFailure(ordered(excludedAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const gates = (count: number): Record<string, any>[] =>
      Array.from({ length: count }, (_, index) => ({
        description: `Check ${index}`,
        expectedEvidence: ["check_result"],
        gateId: `gate:check-${index.toString().padStart(3, "0")}`,
        kind: "required_check"
      }));
    const entryAtLimit = mutableContract();
    entryAtLimit.gates.entry.push(...gates(29));
    expect(validateChangeContractV1(refinalize(entryAtLimit)).ok).toBe(true);
    const entryAbove = mutableContract();
    entryAbove.gates.entry.push(...gates(30));
    expectFailure(ordered(entryAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const exitAtLimit = mutableContract();
    exitAtLimit.gates.exit = gates(64);
    expect(validateChangeContractV1(refinalize(exitAtLimit)).ok).toBe(true);
    const exitAbove = mutableContract();
    exitAbove.gates.exit = gates(65);
    expectFailure(ordered(exitAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const authorityAbove = mutableContract();
    authorityAbove.constraints.authorityRequirements = Array.from(
      { length: 33 },
      (_, index) => ({
        authorityRef: { state: "known", value: `authority:${index}` },
        capability: "filesystem_read"
      })
    );
    expectFailure(ordered(authorityAbove), "B1_CONTRACT_LIMIT_EXCEEDED");

    const diagnosticFlood = mutableContract();
    const rawProfileCanary = "RAW_PROFILE_CANARY_MUST_NOT_ECHO";
    diagnosticFlood.baseline.profiles = new Array(65).fill(rawProfileCanary);
    const result = validateChangeContractV1(ordered(diagnosticFlood));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics.length).toBeLessThanOrEqual(
        CHANGE_CONTRACT_V1_LIMITS.diagnostics
      );
      expect(result.diagnostics).toContainEqual({
        code: "B1_CONTRACT_LIMIT_EXCEEDED",
        fieldPath: "/baseline/profiles",
        severity: "error"
      });
      expect(result.diagnostics.every((item) =>
        Object.keys(item).sort().join(",") === "code,fieldPath,severity"
      )).toBe(true);
      expect(JSON.stringify(result.diagnostics)).not.toContain(rawProfileCanary);
    }

    const orderedFailures = mutableContract();
    orderedFailures.task.purposeCode = "invalid";
    orderedFailures.task.summary = "";
    const orderedResult = validateChangeContractV1(ordered(orderedFailures));
    expect(orderedResult.ok).toBe(false);
    if (!orderedResult.ok) {
      expect(orderedResult.diagnostics).toEqual([
        {
          code: "B1_CONTRACT_VALUE_INVALID",
          fieldPath: "/task/purposeCode",
          severity: "error"
        },
        {
          code: "B1_CONTRACT_VALUE_INVALID",
          fieldPath: "/task/summary",
          severity: "error"
        }
      ]);
    }
  });
});

describe("identifier, path, ordering, duplicate, scope, and capability policy", () => {
  it.each([
    "../escape",
    "./alias",
    "src\\alias.ts",
    "/absolute",
    "C:/drive",
    "src//empty",
    "src/con.txt",
    "src/trailing.",
    "src/trailing "
  ])("rejects noncanonical workspace path %s", (path) => {
    const input = mutableContract();
    input.scope.included = [{
      kind: "file",
      operations: ["read"],
      path,
      selectorId: "selector:path"
    }];
    expect(validateChangeContractV1(ordered(input)).ok).toBe(false);
  });

  it("rejects duplicate IDs, capabilities, budgets, gates, evidence, and scalars", () => {
    const cases: Record<string, any>[] = [];
    const selector = mutableContract();
    selector.scope.excluded = [{
      kind: "file",
      operations: ["read"],
      path: "src/file.ts",
      selectorId: "selector:repository"
    }];
    cases.push(selector);
    const capability = mutableContract();
    capability.constraints.authorityRequirements.push(
      structuredClone(capability.constraints.authorityRequirements[0])
    );
    cases.push(capability);
    const budget = mutableContract();
    budget.constraints.budgets.push(structuredClone(budget.constraints.budgets[0]));
    cases.push(budget);
    const gate = mutableContract();
    gate.gates.exit[0].gateId = "gate:baseline";
    cases.push(gate);
    const evidence = mutableContract();
    evidence.gates.exit[0].expectedEvidence = ["check_result", "check_result"];
    cases.push(evidence);
    const scalar = mutableContract();
    scalar.baseline.profiles = ["node:development", "node:development"];
    cases.push(scalar);
    for (const input of cases) {
      expect(validateChangeContractV1(ordered(input)).ok).toBe(false);
    }
  });

  it("uses Unicode code-point order and rejects semantic selector duplicates under new IDs", () => {
    const orderedPaths = mutableContract();
    orderedPaths.scope.included = [
      {
        kind: "file",
        operations: ["read"],
        path: "\ue000",
        selectorId: "selector:bmp"
      },
      {
        kind: "file",
        operations: ["read"],
        path: "\u{10000}",
        selectorId: "selector:astral"
      }
    ];
    expect(validateChangeContractV1(refinalize(orderedPaths)).ok).toBe(true);

    const reversed = structuredClone(orderedPaths);
    reversed.scope.included.reverse();
    expectFailure(ordered(reversed), "B1_CONTRACT_CANONICAL_FORM_INVALID");

    const duplicate = mutableContract();
    duplicate.scope.included = [
      {
        kind: "file",
        operations: ["read"],
        path: "src/file.ts",
        selectorId: "selector:first"
      },
      {
        kind: "file",
        operations: ["read"],
        path: "src/file.ts",
        selectorId: "selector:second"
      }
    ];
    expectFailure(refinalize(duplicate), "B1_CONTRACT_SCOPE_CONFLICT");
  });

  it("implements exclusion-wins, nested exclusions, and empty effective scope", () => {
    const input = mutableContract();
    input.scope = {
      excluded: [{
        kind: "directory",
        operations: ["read", "rename"],
        path: "src/private",
        selectorId: "selector:private"
      }],
      included: [{
        kind: "directory",
        operations: ["read", "rename"],
        path: "src",
        selectorId: "selector:src"
      }],
      resolution: "exclusion_wins"
    };
    input.constraints.authorityRequirements = [
      { authorityRef: { state: "known", value: "authority:read" }, capability: "filesystem_read" },
      { authorityRef: { state: "known", value: "authority:write" }, capability: "filesystem_write" }
    ];
    const contract = refinalize(input);
    expect(validateChangeContractV1(contract).ok).toBe(true);
    expect(isChangeContractActionInScopeV1(contract.scope, {
      operation: "read",
      path: "src/public/file.ts"
    })).toBe(true);
    expect(isChangeContractActionInScopeV1(contract.scope, {
      operation: "read",
      path: "src/private/file.ts"
    })).toBe(false);
    expect(isChangeContractActionInScopeV1(contract.scope, {
      operation: "rename",
      sourcePath: "src/public/a.ts",
      destinationPath: "src/public/b.ts"
    })).toBe(true);
    expect(isChangeContractActionInScopeV1(contract.scope, {
      operation: "rename",
      sourcePath: "src/public/a.ts",
      destinationPath: "src/private/a.ts"
    })).toBe(false);

    const empty = mutableContract();
    empty.scope.excluded = [{
      kind: "repository",
      operations: ["read", "modify"],
      path: null,
      selectorId: "selector:exclude-all"
    }];
    expectFailure(refinalize(empty), "B1_CONTRACT_SCOPE_EMPTY");
  });

  it("maps read to filesystem_read and every write operation to filesystem_write", () => {
    for (const operation of SCOPE_OPERATIONS) {
      const scope = {
        resolution: "exclusion_wins" as const,
        excluded: [],
        included: [{
          kind: "repository" as const,
          operations: [operation],
          path: null,
          selectorId: `selector:${operation}`
        }]
      };
      expect(deriveRequiredFilesystemCapabilitiesV1(scope)).toEqual([
        operation === "read" ? "filesystem_read" : "filesystem_write"
      ]);
    }
  });

  it("rejects missing mapped capability while preventing authority from broadening scope", () => {
    const missing = mutableContract();
    missing.constraints.authorityRequirements = [];
    expectFailure(refinalize(missing), "B1_CONTRACT_CAPABILITY_UNAUTHORIZED");

    const readOnly = mutableContract();
    readOnly.scope.included[0].operations = ["read"];
    const contract = refinalize(readOnly);
    expect(validateChangeContractV1(contract).ok).toBe(true);
    expect(isChangeContractActionInScopeV1(contract.scope, {
      operation: "modify",
      path: "src/file.ts"
    })).toBe(false);
  });
});

describe("baseline, authority, activation, amendments, privacy, and immutability", () => {
  it("compares every exact baseline binding only to caller-supplied facts", () => {
    const contract = goldenContract();
    expect(compareChangeContractBaselineV1(contract, currentBaseline()).ok).toBe(true);
    for (const field of [
      "projectId", "canonicalRootHash", "worktreeId", "revision", "overlayId",
      "stagedOverlayId", "unstagedOverlayId", "analysisContextId"
    ] as const) {
      const stale = structuredClone(currentBaseline()) as Record<string, any>;
      stale[field] = field === "canonicalRootHash"
        ? "f".repeat(64)
        : field === "revision"
          ? "e".repeat(40)
          : "changed:value";
      expect(compareChangeContractBaselineV1(
        contract,
        stale as CurrentBaselineFactsV1
      ).diagnostics[0]?.code)
        .toBe("B1_CONTRACT_BASELINE_STALE");
    }
    const staleProfiles = structuredClone(currentBaseline()) as Record<string, any>;
    staleProfiles.profiles = ["different:profile"];
    expect(compareChangeContractBaselineV1(
      contract,
      staleProfiles as CurrentBaselineFactsV1
    ).ok).toBe(false);
    const staleGeneration = structuredClone(currentBaseline()) as Record<string, any>;
    staleGeneration.generationId = { state: "unknown", value: null };
    expect(compareChangeContractBaselineV1(
      contract,
      staleGeneration as CurrentBaselineFactsV1
    ).ok).toBe(false);
  });

  it("keeps invalid approval, revoked approval, and capability authority distinct", () => {
    const contract = goldenContract();
    expect(evaluateChangeContractAuthorityV1(
      contract,
      authorityFacts(contract, false, false)
    ).diagnostics[0]?.code).toBe("B1_CONTRACT_APPROVAL_INVALID");
    expect(evaluateChangeContractAuthorityV1(
      contract,
      authorityFacts(contract, true, true)
    ).diagnostics[0]?.code).toBe("B1_CONTRACT_APPROVAL_REVOKED");
    const unauthorized = authorityFacts(contract);
    const invalidCapability: TrustedAuthorityFactsV1 = {
      ...unauthorized,
      capabilityAuthorities: unauthorized.capabilityAuthorities.map((fact, index) => ({
        ...fact,
        valid: index !== 0
      }))
    };
    expect(evaluateChangeContractAuthorityV1(
      contract,
      invalidCapability
    ).diagnostics[0]?.code).toBe("B1_CONTRACT_CAPABILITY_UNAUTHORIZED");
  });

  it("activates only the complete pure caller-fact conjunction", () => {
    const contract = goldenContract();
    const contractJson = fixtureJson(contract);
    const context = {
      currentBaseline: currentBaseline(contract),
      authority: authorityFacts(contract),
      action: { operation: "modify" as const, path: "src/file.ts" },
      satisfiedEntryGateIds: contract.gates.entry.map((gate) => gate.gateId),
      fatalConflict: false,
      predecessor: null
    };
    expect(evaluateChangeContractActivationV1(contractJson, context).ok).toBe(true);
    expect(evaluateChangeContractActivationV1(contractJson, {
      ...context,
      satisfiedEntryGateIds: []
    }).ok).toBe(false);
    expect(evaluateChangeContractActivationV1(contractJson, {
      ...context,
      fatalConflict: true
    }).ok).toBe(false);
    expect(evaluateChangeContractActivationV1(contractJson, {
      ...context,
      action: { operation: "delete", path: "../outside" }
    }).ok).toBe(false);
  });

  it("validates initial/later predecessor facts and detects forks without persistence", () => {
    const initial = goldenContract();
    expect(validateChangeContractPredecessorV1(initial, null).ok).toBe(true);

    const input = mutableContract();
    input.sequence = 2;
    input.predecessorRevisionId = initial.revisionId;
    input.amendment = {
      kind: "scope_change",
      prospectiveOnly: true,
      rationale: "Add reviewed scope",
      reasonCode: "SCOPE_CLARIFICATION"
    };
    const later = refinalize(input);
    expect(validateChangeContractV1(later).ok).toBe(true);
    expect(validateChangeContractPredecessorV1(later, {
      resolved: true,
      forkDetected: false,
      contractId: initial.contractId,
      revisionId: initial.revisionId,
      sequence: 1
    }).ok).toBe(true);
    expect(validateChangeContractPredecessorV1(later, {
      resolved: true,
      forkDetected: true,
      contractId: initial.contractId,
      revisionId: initial.revisionId,
      sequence: 1
    }).diagnostics[0]?.code).toBe("B1_CONTRACT_AMENDMENT_FORK");
    expect(validateChangeContractPredecessorV1(later, {
      resolved: true,
      forkDetected: false,
      contractId: initial.contractId,
      revisionId: `${CHANGE_CONTRACT_REVISION_PREFIX}${"f".repeat(64)}`,
      sequence: 1
    }).diagnostics[0]?.code).toBe("B1_CONTRACT_AMENDMENT_CHAIN_INVALID");

    const retrospective = mutableContract();
    retrospective.amendment.prospectiveOnly = false;
    expectFailure(ordered(retrospective), "B1_CONTRACT_RETROSPECTIVE_AUTHORITY_REJECTED");
  });

  it("rejects privacy canary fields and never echoes their key or content", () => {
    for (const key of [
      "rawPrompt", "conversation", "transcript", "source", "patch", "sql",
      "terminalOutput", "toolPayload", "secret", "privateReasoning",
      "arbitraryMetadata", "receipt", "result", "outcome", "runtimeEvidence"
    ]) {
      const input = mutableContract();
      input[key] = "ULTRA_PRIVATE_CANARY_DO_NOT_ECHO";
      const result = validateChangeContractV1(ordered(input));
      expect(result.ok).toBe(false);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(key);
      expect(serialized).not.toContain("ULTRA_PRIVATE_CANARY_DO_NOT_ECHO");
      if (!result.ok) {
        expect(result.diagnostics.map((item) => item.code)).toContain(
          "B1_CONTRACT_PROHIBITED_CONTENT"
        );
      }
    }
  });

  it("requires all non-waivable prohibitions and rejects known authority conflicts", () => {
    const missing = mutableContract();
    missing.constraints.prohibitions = missing.constraints.prohibitions.slice(1);
    expectFailure(refinalize(missing), "B1_CONTRACT_PROHIBITED_CONTENT");

    const capture = mutableContract();
    capture.constraints.authorityRequirements.push({
      authorityRef: { state: "known", value: "authority:capture" },
      capability: "capture"
    });
    capture.constraints.authorityRequirements.sort(
      (left: { capability: string }, right: { capability: string }) =>
        CAPABILITY_CODES.indexOf(left.capability as (typeof CAPABILITY_CODES)[number]) -
        CAPABILITY_CODES.indexOf(right.capability as (typeof CAPABILITY_CODES)[number])
    );
    capture.constraints.prohibitions.push("background_capture");
    expectFailure(refinalize(capture), "B1_CONTRACT_SCOPE_CONFLICT");
  });

  it("deeply freezes every successful nested domain section", () => {
    const result = validateChangeContractV1(goldenContract());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const contract = result.contract;
    const original = fixtureJson(contract);
    expect(Object.isFrozen(contract)).toBe(true);
    for (const nested of [
      contract.authority,
      contract.authority.approvalRef,
      contract.baseline,
      contract.baseline.profiles,
      contract.scope,
      contract.scope.included,
      contract.scope.included[0],
      contract.constraints,
      contract.gates,
      contract.gates.entry,
      contract.gates.entry[0],
      contract.amendment
    ]) {
      expect(Object.isFrozen(nested)).toBe(true);
    }
    expect(() => {
      (contract as any).revisionId = "changed";
    }).toThrow();
    expect(() => {
      (contract.scope.included[0] as any).path = "changed";
    }).toThrow();
    expect(() => {
      (contract.authority.approvalRef as any).value = "changed";
    }).toThrow();
    expect(() => {
      (contract.baseline.profiles as any).push("changed");
    }).toThrow();
    expect(() => {
      (contract.gates.entry[0] as any).description = "changed";
    }).toThrow();
    expect(() => {
      (contract.amendment as any).rationale = "changed";
    }).toThrow();
    expect(fixtureJson(contract)).toBe(original);
  });
});
