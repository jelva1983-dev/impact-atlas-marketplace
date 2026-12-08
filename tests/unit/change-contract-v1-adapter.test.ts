import { describe, expect, it } from "vitest";

import {
  CHANGE_CONTRACT_V1_LIMITS,
  isChangeContractActionInScopeV1,
  validateChangeContractV1,
  type ChangeContractV1,
  type CurrentBaselineFactsV1
} from "../../src/core/change-contract/index.js";
import {
  CHANGE_CONTRACT_ADAPTER_V1_LIMITS,
  assembleChangeContractCandidateV1,
  buildChangeContractProposalV1,
  prepareChangeContractProposalTermsV1,
  type ChangeContractProposalBuildResultV1
} from "../../src/core/change-contract/change-contract-proposal.js";
import {
  canonicalizeValidatedChangeContractPlainDataV1,
  type ChangeContractCanonicalValue
} from "../../src/core/change-contract/change-contract-canonical-json.js";
import {
  createChangeContractProposalV1,
  finalizeChangeContractProposalV1,
  type CurrentContractAuthorityVerificationRequestV1,
  type CurrentPredecessorRequestV1,
  type CurrentPredecessorResultV1
} from "../../src/adapters/change-contract/change-contract-proposal-adapter.js";
import {
  createFakeChangeContractProvidersV1
} from "../support/change-contract-v1-adapter-fakes.js";

const GOLDEN_REVISION_ID =
  "change-contract-revision-sha256:74b340c4f049a5f1752de53e15861bbc8b745386935fba0f7a700dc367c0ddc4";

function baseline(): CurrentBaselineFactsV1 {
  return {
    analysisContextId: "context:source-only",
    canonicalRootHash: "1".repeat(64),
    generationId: { state: "known", value: "generation:one" },
    overlayId: "overlay:all",
    profiles: ["node:development"],
    projectId: "project:atlas",
    revision: "2".repeat(40),
    stagedOverlayId: "overlay:staged",
    unstagedOverlayId: "overlay:unstaged",
    worktreeId: "worktree:b1-1"
  };
}

function initialTerms(): Record<string, any> {
  return {
    amendment: {
      kind: "initial",
      prospectiveOnly: true,
      rationale: "Initial reviewed commission",
      reasonCode: "INITIAL_COMMISSION"
    },
    authority: {
      commissioningAuthorityRef: {
        state: "known",
        value: "human:commissioner"
      },
      delegationRef: { state: "not_applicable", value: null },
      policyOwnerRef: { state: "known", value: "owner:repository" }
    },
    constraints: {
      authorityRequirements: [
        {
          authorityRef: {
            state: "known",
            value: "authority:filesystem-read"
          },
          capability: "filesystem_read"
        },
        {
          authorityRef: {
            state: "known",
            value: "authority:filesystem-write"
          },
          capability: "filesystem_write"
        }
      ],
      budgets: [{ budgetCode: "changed_paths", maximum: 25 }],
      prohibitions: [
        "scope_expansion",
        "retrospective_authorization",
        "agent_self_approval",
        "raw_prompt_retention",
        "private_reasoning",
        "raw_tool_payload",
        "raw_terminal_output",
        "secret_retention"
      ],
      unspecifiedCapability: "prohibited"
    },
    contractId: "contract:golden",
    gates: {
      entry: [
        {
          description: "Exact baseline matches",
          expectedEvidence: ["workspace_identity"],
          gateId: "gate:baseline",
          kind: "baseline_match"
        },
        {
          description: "Authority is current",
          expectedEvidence: ["authority_verification"],
          gateId: "gate:authority",
          kind: "authority_verified"
        },
        {
          description: "Scope reviewed",
          expectedEvidence: ["git_diff"],
          gateId: "gate:scope",
          kind: "scope_reviewed"
        }
      ],
      evaluation: "all_required",
      exit: [{
        description: "Focused checks pass",
        expectedEvidence: ["check_result"],
        gateId: "gate:checks",
        kind: "required_check"
      }]
    },
    intent: {
      purposeCode: "feature",
      summary: "Implement the pure Change Contract v1 domain"
    },
    predecessorRevisionId: null,
    scope: {
      excluded: [],
      included: [{
        kind: "repository",
        operations: ["read", "modify"],
        path: null,
        selectorId: "selector:repository"
      }],
      resolution: "exclusion_wins"
    },
    sequence: 1
  };
}

function buildProposal(
  terms: Record<string, any> = initialTerms(),
  predecessorCanonicalJson: string | null = null,
  currentBaseline: CurrentBaselineFactsV1 = baseline()
): ChangeContractProposalBuildResultV1 {
  const prepared = prepareChangeContractProposalTermsV1(
    JSON.stringify(terms),
    predecessorCanonicalJson
  );
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) {
    throw new Error("Proposal fixture preparation failed.");
  }
  return buildChangeContractProposalV1(prepared.prepared, currentBaseline);
}

function approvedCanonicalJson(result: ChangeContractProposalBuildResultV1): string {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("Proposal fixture build failed.");
  }
  const candidate = assembleChangeContractCandidateV1(
    result.proposal,
    { state: "known", value: "approval:golden" },
    "2026-08-09T12:34:56.789Z"
  );
  const canonical = canonicalizeValidatedChangeContractPlainDataV1(
    candidate,
    CHANGE_CONTRACT_V1_LIMITS
  );
  expect(canonical.ok).toBe(true);
  if (!canonical.ok) {
    throw new Error("Approved fixture canonicalization failed.");
  }
  return canonical.json;
}

describe("ChangeContractProposalV1 domain and canonical preview", () => {
  it("constructs the minimal valid initial proposal with exact golden identity", () => {
    const result = buildProposal();
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.proposal.kind).toBe("change_contract_v1_proposal");
    expect(result.proposal.state).toBe("pending_approval");
    expect(result.proposal.approval).toEqual({
      approvalRef: null,
      approvedAt: null,
      state: "pending"
    });
    expect(result.proposal.candidateRevisionId).toBe(GOLDEN_REVISION_ID);
    expect(Buffer.byteLength(result.proposal.canonicalSemanticJson, "utf8"))
      .toBe(2_398);
    expect(result.proposal.review.requiredFilesystemCapabilities).toEqual([
      "filesystem_read",
      "filesystem_write"
    ]);
    expect(result.proposal.review.predecessor).toEqual({
      changedSections: [
        "authority",
        "task",
        "baseline",
        "scope",
        "constraints",
        "gates",
        "amendment"
      ],
      state: "initial"
    });
  });

  it("is deterministic for reordered members and exact set-like duplicates", () => {
    const first = buildProposal();
    const reordered = initialTerms();
    reordered.scope.included[0].operations = ["modify", "read", "modify"];
    reordered.scope.included.push(structuredClone(reordered.scope.included[0]));
    reordered.constraints.authorityRequirements = [
      reordered.constraints.authorityRequirements[1],
      reordered.constraints.authorityRequirements[0],
      structuredClone(reordered.constraints.authorityRequirements[0])
    ];
    reordered.constraints.prohibitions = [
      ...reordered.constraints.prohibitions.toReversed(),
      "scope_expansion"
    ];
    reordered.gates.entry = reordered.gates.entry.toReversed();
    const second = buildProposal(reordered);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.proposal.canonicalSemanticJson)
        .toBe(first.proposal.canonicalSemanticJson);
      expect(second.proposal.candidateRevisionId)
        .toBe(first.proposal.candidateRevisionId);
      expect(second.proposalJson).toBe(first.proposalJson);
    }
  });

  it("constructs a prospective successor and reports bounded changed sections", () => {
    const initial = buildProposal();
    const predecessorJson = approvedCanonicalJson(initial);
    const successor = initialTerms();
    successor.sequence = 2;
    successor.predecessorRevisionId = GOLDEN_REVISION_ID;
    successor.amendment = {
      kind: "correction",
      prospectiveOnly: true,
      rationale: "Prospective correction",
      reasonCode: "ERROR_CORRECTION"
    };
    const result = buildProposal(successor, predecessorJson);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proposal.review.predecessor).toEqual({
        changedSections: ["amendment"],
        state: "successor"
      });
      expect(result.proposal.semanticProjection.contractId)
        .toBe("contract:golden");
      expect(result.proposal.semanticProjection.sequence).toBe(2);
      expect(result.proposal.candidateRevisionId).not.toBe(GOLDEN_REVISION_ID);
    }
  });

  it("keeps proposal, approved contract, and approval evidence structurally distinct", () => {
    const result = buildProposal();
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect("revisionId" in result.proposal).toBe(false);
    expect("approvalRef" in result.proposal.semanticProjection.authority).toBe(false);
    expect("approvedAt" in result.proposal.semanticProjection.authority).toBe(false);
    const candidate = JSON.parse(approvedCanonicalJson(result)) as ChangeContractV1;
    expect(candidate.revisionId).toBe(result.proposal.candidateRevisionId);
    expect(candidate.authority.approvalRef.value).toBe("approval:golden");
    expect(validateChangeContractV1(approvedCanonicalJson(result))).toEqual({
      ok: true,
      contract: candidate
    });
    expect(JSON.stringify(result.proposal)).not.toContain("approval:golden");
  });

  it("returns detached recursively frozen plain proposal data", () => {
    const terms = initialTerms();
    const currentBaseline = baseline();
    const result = buildProposal(terms, null, currentBaseline);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    terms.intent.summary = "caller mutation";
    (currentBaseline as unknown as { profiles: string[] }).profiles = [
      "mutated:profile"
    ];
    expect(result.proposal.semanticProjection.task.summary)
      .toBe("Implement the pure Change Contract v1 domain");
    expect(result.proposal.semanticProjection.baseline.profiles)
      .toEqual(["node:development"]);
    for (const value of [
      result,
      result.proposal,
      result.proposal.approval,
      result.proposal.semanticProjection,
      result.proposal.semanticProjection.authority,
      result.proposal.semanticProjection.baseline,
      result.proposal.semanticProjection.baseline.profiles,
      result.proposal.review,
      result.proposal.review.limits,
      result.proposal.review.predecessor,
      result.proposal.review.predecessor.changedSections
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(() => {
      (result.proposal as any).state = "approved";
    }).toThrow();
    expect(() => {
      (result.proposal.semanticProjection.baseline.profiles as any).push("x");
    }).toThrow();
  });

  it("rejects unknown/prohibited intent fields without retaining privacy canaries", () => {
    const terms = initialTerms();
    terms.rawPrompt = "SECRET_PROMPT_CANARY";
    terms.secret = "SECRET_CREDENTIAL_CANARY";
    terms.rawTerminalOutput = "SECRET_TERMINAL_CANARY";
    const result = prepareChangeContractProposalTermsV1(
      JSON.stringify(terms),
      null
    );
    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        stage: "proposal_input"
      },
      kind: "adapter_failure",
      ok: false
    });
    expect(JSON.stringify(result)).not.toContain("rawPrompt");
    expect(JSON.stringify(result)).not.toContain("SECRET_PROMPT_CANARY");
    expect(JSON.stringify(result)).not.toContain("SECRET_CREDENTIAL_CANARY");
    expect(JSON.stringify(result)).not.toContain("SECRET_TERMINAL_CANARY");
  });

  it("rejects duplicate JSON members before semantic construction", () => {
    const raw = JSON.stringify(initialTerms()).replace(
      '"sequence":1',
      '"sequence":1,"sequence":1'
    );
    expect(prepareChangeContractProposalTermsV1(raw, null)).toEqual({
      failure: {
        code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        stage: "proposal_input"
      },
      kind: "adapter_failure",
      ok: false
    });
  });

  it("maps aggregate and semantic intent bounds distinctly", () => {
    const semanticOversize = initialTerms();
    semanticOversize.intent.summary = "a".repeat(1_025);
    const built = buildProposal(semanticOversize);
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.kind).toBe("contract_rejected");
      if (built.kind === "contract_rejected") {
        expect(built.diagnostics.map((item) => item.code))
          .toContain("B1_CONTRACT_LIMIT_EXCEEDED");
      }
    }

    const aggregateOversize = initialTerms();
    aggregateOversize.intent.summary = "a".repeat(70_000);
    expect(prepareChangeContractProposalTermsV1(
      JSON.stringify(aggregateOversize),
      null
    )).toEqual({
      failure: {
        code: "B1_ADAPTER_PROPOSAL_LIMIT_EXCEEDED",
        stage: "proposal_input"
      },
      kind: "adapter_failure",
      ok: false
    });
  });

  it("rejects Unicode/path aliases and conflicting duplicates without repair", () => {
    const unicode = initialTerms();
    unicode.intent.summary = "e\u0301";
    const unicodeResult = prepareChangeContractProposalTermsV1(
      JSON.stringify(unicode),
      null
    );
    expect(unicodeResult.ok).toBe(false);
    if (!unicodeResult.ok && unicodeResult.kind === "contract_rejected") {
      expect(unicodeResult.diagnostics.map((item) => item.code))
        .toContain("B1_CONTRACT_CANONICAL_FORM_INVALID");
    }

    const pathAlias = initialTerms();
    pathAlias.scope.included = [{
      kind: "file",
      operations: ["read"],
      path: "src\\alias.ts",
      selectorId: "selector:path"
    }];
    const pathResult = buildProposal(pathAlias);
    expect(pathResult.ok).toBe(false);
    if (!pathResult.ok && pathResult.kind === "contract_rejected") {
      expect(pathResult.diagnostics.map((item) => item.code))
        .toContain("B1_CONTRACT_IDENTITY_INVALID");
    }

    const conflicting = initialTerms();
    conflicting.constraints.authorityRequirements.push({
      authorityRef: { state: "known", value: "authority:other-read" },
      capability: "filesystem_read"
    });
    const conflictResult = buildProposal(conflicting);
    expect(conflictResult.ok).toBe(false);
    if (!conflictResult.ok && conflictResult.kind === "contract_rejected") {
      expect(conflictResult.diagnostics.map((item) => item.code))
        .toContain("B1_CONTRACT_SCOPE_CONFLICT");
    }
  });

  it("rejects missing, extra, and mismatched predecessor artifacts", () => {
    const successor = initialTerms();
    successor.sequence = 2;
    successor.predecessorRevisionId = GOLDEN_REVISION_ID;
    successor.amendment = {
      kind: "correction",
      prospectiveOnly: true,
      rationale: "Prospective correction",
      reasonCode: "ERROR_CORRECTION"
    };
    const missing = prepareChangeContractProposalTermsV1(
      JSON.stringify(successor),
      null
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok && missing.kind === "contract_rejected") {
      expect(missing.diagnostics[0]?.code)
        .toBe("B1_CONTRACT_AMENDMENT_CHAIN_INVALID");
    }

    const initial = buildProposal();
    const predecessorJson = approvedCanonicalJson(initial);
    successor.contractId = "contract:different";
    const mismatch = prepareChangeContractProposalTermsV1(
      JSON.stringify(successor),
      predecessorJson
    );
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok && mismatch.kind === "contract_rejected") {
      expect(mismatch.diagnostics[0]?.code)
        .toBe("B1_CONTRACT_AMENDMENT_CHAIN_INVALID");
    }

    expect(prepareChangeContractProposalTermsV1(
      JSON.stringify(initialTerms()),
      predecessorJson
    ).ok).toBe(false);
  });

  it("fixes every non-caller-adjustable adapter admission limit", () => {
    expect(CHANGE_CONTRACT_ADAPTER_V1_LIMITS).toEqual({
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
    });
  });

  it("emits only canonical plain workflow JSON", () => {
    const result = buildProposal();
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const parsed = JSON.parse(result.proposalJson) as ChangeContractCanonicalValue;
    expect(parsed).toEqual(result.proposal);
    expect(result.proposalJson.startsWith('{"approval"')).toBe(true);
    expect(result.proposalJson).not.toContain("rawPrompt");
    expect(result.proposalJson).not.toContain("runtimeEvidence");
  });
});

describe("Change Contract v1 accepted trusted ports and deterministic fakes", () => {
  const authorityRequest: CurrentContractAuthorityVerificationRequestV1 = {
    approvalRef: { state: "known", value: "approval:one" },
    approvedAt: "2026-08-09T12:34:56.789Z",
    commissioningAuthorityRef: {
      state: "known",
      value: "human:commissioner"
    },
    delegationRef: { state: "not_applicable", value: null },
    policyOwnerRef: { state: "known", value: "owner:repository" },
    revisionId: GOLDEN_REVISION_ID
  };
  const requirements = Object.freeze([{
    authorityRef: {
      state: "known" as const,
      value: "authority:filesystem-read"
    },
    capability: "filesystem_read" as const
  }]);
  const predecessorRequest: CurrentPredecessorRequestV1 = {
    contractId: "contract:golden",
    predecessorRevisionId: GOLDEN_REVISION_ID,
    sequence: 2
  };

  it("exposes exactly the accepted four read-only provider roles", () => {
    const fake = createFakeChangeContractProvidersV1({
      authority: [{ kind: "return", result: {
        ok: true,
        value: { state: "active" }
      } }],
      baseline: [{ kind: "return", result: {
        ok: true,
        value: baseline()
      } }],
      capabilities: [{ kind: "return", result: {
        ok: true,
        value: []
      } }],
      predecessor: [{ kind: "return", result: {
        ok: true,
        value: { facts: null, serializedPredecessor: null }
      } }]
    });

    expect(Object.keys(fake.dependencies).sort()).toEqual([
      "authority",
      "baseline",
      "capabilities",
      "predecessor"
    ]);
    expect(Object.keys(fake.dependencies.baseline)).toEqual([
      "getCurrentBaseline"
    ]);
    expect(Object.keys(fake.dependencies.authority)).toEqual([
      "verifyCurrentAuthority"
    ]);
    expect(Object.keys(fake.dependencies.capabilities)).toEqual([
      "verifyCurrentCapabilities"
    ]);
    expect(Object.keys(fake.dependencies.predecessor)).toEqual([
      "getCurrentPredecessorFacts"
    ]);
    expect("clock" in fake.dependencies).toBe(false);
    expect("execute" in fake.dependencies).toBe(false);
    expect("write" in fake.dependencies).toBe(false);
  });

  it("scripts success, drift, invalid/revoked/denied, mismatch, fork, outage, and malformed facts", async () => {
    const configuredBaseline = baseline();
    const driftedBaseline = { ...baseline(), revision: "3".repeat(40) };
    const capabilityValid = [{
      authorityRef: "authority:filesystem-read",
      capability: "filesystem_read" as const,
      valid: true
    }];
    const capabilityDenied = [{
      authorityRef: "authority:filesystem-read",
      capability: "filesystem_read" as const,
      valid: false
    }];
    const predecessorMismatch = {
      contractId: "contract:other",
      forkDetected: false,
      resolved: true,
      revisionId: GOLDEN_REVISION_ID,
      sequence: 1
    };
    const predecessorFork = {
      contractId: "contract:golden",
      forkDetected: true,
      resolved: true,
      revisionId: GOLDEN_REVISION_ID,
      sequence: 1
    };
    const initialPredecessor = {
      facts: null,
      serializedPredecessor: null
    };
    const mismatchedPredecessor = {
      facts: predecessorMismatch,
      serializedPredecessor: "CANONICAL_PREDECESSOR_ARTIFACT"
    };
    const forkedPredecessor = {
      facts: predecessorFork,
      serializedPredecessor: "CANONICAL_PREDECESSOR_ARTIFACT"
    };
    const fake = createFakeChangeContractProvidersV1({
      authority: [
        { kind: "return", result: { ok: true, value: { state: "active" } } },
        { kind: "return", result: {
          ok: true,
          value: { state: "approval_invalid" }
        } },
        { kind: "return", result: {
          ok: true,
          value: { state: "approval_revoked" }
        } },
        { kind: "return", result: { ok: false, reason: "unavailable" } },
        { kind: "malformed", value: { ok: true, providerPayload: "CANARY" } }
      ],
      baseline: [
        { kind: "return", result: { ok: true, value: configuredBaseline } },
        { kind: "return", result: { ok: true, value: driftedBaseline } },
        { kind: "return", result: { ok: false, reason: "unavailable" } },
        { kind: "malformed", value: "MALFORMED_BASELINE_CANARY" }
      ],
      capabilities: [
        { kind: "return", result: { ok: true, value: capabilityValid } },
        { kind: "return", result: { ok: true, value: capabilityDenied } },
        { kind: "return", result: { ok: false, reason: "unavailable" } },
        { kind: "malformed", value: { ok: true, value: "CANARY" } }
      ],
      predecessor: [
        { kind: "return", result: { ok: true, value: initialPredecessor } },
        { kind: "return", result: {
          ok: true,
          value: mismatchedPredecessor
        } },
        { kind: "return", result: { ok: true, value: forkedPredecessor } },
        { kind: "return", result: { ok: false, reason: "unavailable" } },
        { kind: "malformed", value: { ok: true, value: "CANARY" } }
      ]
    });

    (configuredBaseline as unknown as { profiles: string[] }).profiles = [
      "mutated"
    ];
    expect(await fake.dependencies.baseline.getCurrentBaseline()).toEqual({
      ok: true,
      value: baseline()
    });
    expect(await fake.dependencies.baseline.getCurrentBaseline()).toEqual({
      ok: true,
      value: driftedBaseline
    });
    expect(await fake.dependencies.baseline.getCurrentBaseline()).toEqual({
      ok: false,
      reason: "unavailable"
    });
    expect(await fake.dependencies.baseline.getCurrentBaseline() as any)
      .toBe("MALFORMED_BASELINE_CANARY");

    expect(await fake.dependencies.authority.verifyCurrentAuthority(
      authorityRequest
    )).toEqual({ ok: true, value: { state: "active" } });
    expect(await fake.dependencies.authority.verifyCurrentAuthority(
      authorityRequest
    )).toEqual({ ok: true, value: { state: "approval_invalid" } });
    expect(await fake.dependencies.authority.verifyCurrentAuthority(
      authorityRequest
    )).toEqual({ ok: true, value: { state: "approval_revoked" } });
    expect(await fake.dependencies.authority.verifyCurrentAuthority(
      authorityRequest
    )).toEqual({ ok: false, reason: "unavailable" });
    expect(await fake.dependencies.authority.verifyCurrentAuthority(
      authorityRequest
    ) as any).toEqual({ ok: true, providerPayload: "CANARY" });

    expect(await fake.dependencies.capabilities.verifyCurrentCapabilities(
      requirements
    )).toEqual({ ok: true, value: capabilityValid });
    expect(await fake.dependencies.capabilities.verifyCurrentCapabilities(
      requirements
    )).toEqual({ ok: true, value: capabilityDenied });
    expect(await fake.dependencies.capabilities.verifyCurrentCapabilities(
      requirements
    )).toEqual({ ok: false, reason: "unavailable" });
    expect(await fake.dependencies.capabilities.verifyCurrentCapabilities(
      requirements
    ) as any).toEqual({ ok: true, value: "CANARY" });

    expect(await fake.dependencies.predecessor.getCurrentPredecessorFacts(
      predecessorRequest
    )).toEqual({ ok: true, value: initialPredecessor });
    expect(await fake.dependencies.predecessor.getCurrentPredecessorFacts(
      predecessorRequest
    )).toEqual({ ok: true, value: mismatchedPredecessor });
    expect(await fake.dependencies.predecessor.getCurrentPredecessorFacts(
      predecessorRequest
    )).toEqual({ ok: true, value: forkedPredecessor });
    expect(await fake.dependencies.predecessor.getCurrentPredecessorFacts(
      predecessorRequest
    )).toEqual({ ok: false, reason: "unavailable" });
    expect(await fake.dependencies.predecessor.getCurrentPredecessorFacts(
      predecessorRequest
    ) as any).toEqual({ ok: true, value: "CANARY" });

    expect(fake.callCounts()).toEqual({
      authority: 5,
      baseline: 4,
      capability: 4,
      predecessor: 5
    });
    expect(fake.calls().map((call) => call.order)).toEqual(
      Array.from({ length: 18 }, (_, index) => index + 1)
    );
    expect(fake.calls().map((call) => call.port)).toEqual([
      "baseline", "baseline", "baseline", "baseline",
      "authority", "authority", "authority", "authority", "authority",
      "capability", "capability", "capability", "capability",
      "predecessor", "predecessor", "predecessor", "predecessor",
      "predecessor"
    ]);
    expect(Object.isFrozen(fake.calls())).toBe(true);
    expect(Object.isFrozen(fake.calls()[0])).toBe(true);
  });

  it("supports deterministic provider exceptions without journaling thrown payloads", async () => {
    const exceptionCanary = new Error("SECRET_EXCEPTION_CANARY");
    const fake = createFakeChangeContractProvidersV1({
      authority: [{ kind: "throw", value: exceptionCanary }],
      baseline: [{ kind: "throw", value: exceptionCanary }],
      capabilities: [{ kind: "throw", value: exceptionCanary }],
      predecessor: [{ kind: "throw", value: exceptionCanary }]
    });

    await expect(fake.dependencies.baseline.getCurrentBaseline())
      .rejects.toBe(exceptionCanary);
    await expect(fake.dependencies.authority.verifyCurrentAuthority(
      authorityRequest
    )).rejects.toBe(exceptionCanary);
    await expect(fake.dependencies.capabilities.verifyCurrentCapabilities(
      requirements
    )).rejects.toBe(exceptionCanary);
    await expect(fake.dependencies.predecessor.getCurrentPredecessorFacts(
      predecessorRequest
    )).rejects.toBe(exceptionCanary);

    const journalJson = JSON.stringify(fake.calls());
    expect(journalJson).not.toContain("SECRET_EXCEPTION_CANARY");
    expect(fake.callCounts()).toEqual({
      authority: 1,
      baseline: 1,
      capability: 1,
      predecessor: 1
    });
  });
});

function submittedDecisionJson(
  proposal: Extract<ChangeContractProposalBuildResultV1, { ok: true }>,
  overrides: Partial<{
    approvalRef: { state: "known"; value: string };
    approvedAt: string;
    revisionId: string;
  }> = {}
): string {
  return JSON.stringify({
    approvalRef: overrides.approvalRef ?? {
      state: "known",
      value: "approval:golden"
    },
    approvedAt: overrides.approvedAt ?? "2026-08-09T12:34:56.789Z",
    revisionId: overrides.revisionId ?? proposal.proposal.candidateRevisionId,
    state: "submitted"
  });
}

function currentCapabilityFacts(valid = true) {
  return [
    {
      authorityRef: "authority:filesystem-read",
      capability: "filesystem_read" as const,
      valid
    },
    {
      authorityRef: "authority:filesystem-write",
      capability: "filesystem_write" as const,
      valid
    }
  ];
}

function successfulProviderFake(
  repeats = 1,
  currentBaseline: CurrentBaselineFactsV1 = baseline(),
  predecessor: CurrentPredecessorResultV1 = Object.freeze({
    facts: null,
    serializedPredecessor: null
  })
) {
  return createFakeChangeContractProvidersV1({
    authority: Array.from({ length: repeats }, () => ({
      kind: "return" as const,
      result: { ok: true as const, value: { state: "active" as const } }
    })),
    baseline: Array.from({ length: repeats }, () => ({
      kind: "return" as const,
      result: { ok: true as const, value: currentBaseline }
    })),
    capabilities: Array.from({ length: repeats }, () => ({
      kind: "return" as const,
      result: { ok: true as const, value: currentCapabilityFacts() }
    })),
    predecessor: Array.from({ length: repeats }, () => ({
      kind: "return" as const,
      result: { ok: true as const, value: predecessor }
    }))
  });
}

type SuccessfulProposalFixtureV1 = Extract<
  ChangeContractProposalBuildResultV1,
  { ok: true }
>;

function successorFixture(
  mutateTerms?: (terms: Record<string, any>) => void
): Readonly<{
  initial: SuccessfulProposalFixtureV1;
  predecessorJson: string;
  successor: SuccessfulProposalFixtureV1;
}> {
  const initial = buildProposal();
  if (!initial.ok) {
    throw new Error("Initial proposal fixture failed.");
  }
  const predecessorJson = approvedCanonicalJson(initial);
  const terms = initialTerms();
  terms.sequence = 2;
  terms.predecessorRevisionId = GOLDEN_REVISION_ID;
  terms.amendment = {
    kind: "correction",
    prospectiveOnly: true,
    rationale: "Prospective correction",
    reasonCode: "ERROR_CORRECTION"
  };
  mutateTerms?.(terms);
  const successor = buildProposal(terms, predecessorJson);
  if (!successor.ok) {
    throw new Error("Successor proposal fixture failed.");
  }
  return Object.freeze({ initial, predecessorJson, successor });
}

function predecessorEvidence(
  serializedPredecessor: string,
  overrides: Partial<NonNullable<CurrentPredecessorResultV1["facts"]>> = {}
): CurrentPredecessorResultV1 {
  return Object.freeze({
    facts: Object.freeze({
      contractId: overrides.contractId ?? "contract:golden",
      forkDetected: overrides.forkDetected ?? false,
      resolved: overrides.resolved ?? true,
      revisionId: overrides.revisionId ?? GOLDEN_REVISION_ID,
      sequence: overrides.sequence ?? 1
    }),
    serializedPredecessor
  });
}

function proposalJsonWithChangedSections(
  proposal: SuccessfulProposalFixtureV1,
  changedSections: readonly string[]
): string {
  const parsed = JSON.parse(proposal.proposalJson) as {
    review: { predecessor: { changedSections: string[] } };
  };
  parsed.review.predecessor.changedSections = [...changedSections];
  return JSON.stringify(parsed);
}

describe("Change Contract v1 proposal/approval adapter orchestration", () => {
  it("creates a proposal through one fresh validated baseline observation", async () => {
    const fake = successfulProviderFake();
    const result = await createChangeContractProposalV1(
      JSON.stringify(initialTerms()),
      null,
      { baseline: fake.dependencies.baseline }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.proposal.candidateRevisionId).toBe(GOLDEN_REVISION_ID);
      expect(result.proposal.approval).toEqual({
        approvalRef: null,
        approvedAt: null,
        state: "pending"
      });
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.proposal)).toBe(true);
    }
    expect(fake.callCounts()).toEqual({
      authority: 0,
      baseline: 1,
      capability: 0,
      predecessor: 0
    });
  });

  it("rejects invalid terms before baseline acquisition", async () => {
    const fake = successfulProviderFake();
    const terms = initialTerms();
    terms.rawPrompt = "SECRET_PROPOSAL_INPUT_CANARY";
    const result = await createChangeContractProposalV1(
      JSON.stringify(terms),
      null,
      { baseline: fake.dependencies.baseline }
    );
    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        stage: "proposal_input"
      },
      kind: "adapter_failure",
      ok: false
    });
    expect(JSON.stringify(result)).not.toContain("SECRET_PROPOSAL_INPUT_CANARY");
    expect(fake.callCounts().baseline).toBe(0);
  });

  it("maps baseline outage, malformed response, and throw without payload leakage", async () => {
    const canary = "SECRET_BASELINE_PROVIDER_CANARY";
    const fake = createFakeChangeContractProvidersV1({
      authority: [],
      baseline: [
        { kind: "return", result: { ok: false, reason: "unavailable" } },
        { kind: "malformed", value: { ok: true, value: { canary } } },
        { kind: "throw", value: new Error(canary) }
      ],
      capabilities: [],
      predecessor: []
    });
    const results = [];
    for (let index = 0; index < 3; index += 1) {
      results.push(await createChangeContractProposalV1(
        JSON.stringify(initialTerms()),
        null,
        { baseline: fake.dependencies.baseline }
      ));
    }
    expect(results.map((result) => result.ok
      ? "ok"
      : result.kind === "adapter_failure"
        ? result.failure.code
        : result.kind
    )).toEqual([
      "B1_ADAPTER_BASELINE_UNAVAILABLE",
      "B1_ADAPTER_TRUSTED_RESPONSE_INVALID",
      "B1_ADAPTER_BASELINE_UNAVAILABLE"
    ]);
    expect(JSON.stringify(results)).not.toContain(canary);
  });

  it("finalizes an approved initial contract in exact provider order", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contract.revisionId).toBe(GOLDEN_REVISION_ID);
      expect(result.contract.authority.approvalRef.value).toBe("approval:golden");
      expect(result.contract.authority.approvedAt)
        .toBe("2026-08-09T12:34:56.789Z");
      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result.contract)).toBe(true);
      expect(() => {
        (result.contract.scope.included as any).push("mutate");
      }).toThrow();
    }
    expect(fake.calls().map((call) => call.port)).toEqual([
      "baseline",
      "authority",
      "capability",
      "predecessor"
    ]);
    expect(fake.calls()[1]).toMatchObject({
      input: {
        approvalRef: { state: "known", value: "approval:golden" },
        approvedAt: "2026-08-09T12:34:56.789Z",
        commissioningAuthorityRef: {
          state: "known",
          value: "human:commissioner"
        },
        delegationRef: { state: "not_applicable", value: null },
        policyOwnerRef: { state: "known", value: "owner:repository" },
        revisionId: GOLDEN_REVISION_ID
      }
    });
    expect(fake.calls()[2]).toMatchObject({
      requirements: proposal.proposal.semanticProjection.constraints
        .authorityRequirements
    });
  });

  it("accepts the existing unresolved no-predecessor facts for an initial contract", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = successfulProviderFake(1, baseline(), {
      facts: {
        contractId: null,
        forkDetected: false,
        resolved: false,
        revisionId: null,
        sequence: null
      },
      serializedPredecessor: null
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(true);
    expect(fake.callCounts()).toEqual({
      authority: 1,
      baseline: 1,
      capability: 1,
      predecessor: 1
    });
  });

  it("passes explicit delegated commissioning identity to the one authority verifier", async () => {
    const terms = initialTerms();
    terms.authority.delegationRef = {
      state: "known",
      value: "delegation:reviewer"
    };
    const proposal = buildProposal(terms);
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(true);
    expect(fake.calls().filter((call) => call.port === "authority"))
      .toEqual([expect.objectContaining({
        input: expect.objectContaining({
          commissioningAuthorityRef: {
            state: "known",
            value: "human:commissioner"
          },
          delegationRef: {
            state: "known",
            value: "delegation:reviewer"
          }
        })
      })]);
  });

  it("finalizes a complete prospective successor against exact current predecessor facts", async () => {
    const initial = buildProposal();
    const successorTerms = initialTerms();
    successorTerms.sequence = 2;
    successorTerms.predecessorRevisionId = GOLDEN_REVISION_ID;
    successorTerms.amendment = {
      kind: "correction",
      prospectiveOnly: true,
      rationale: "Prospective correction",
      reasonCode: "ERROR_CORRECTION"
    };
    const successor = buildProposal(
      successorTerms,
      approvedCanonicalJson(initial)
    );
    expect(successor.ok).toBe(true);
    if (!successor.ok) {
      return;
    }
    const fake = successfulProviderFake(1, baseline(), {
      facts: {
        contractId: "contract:golden",
        forkDetected: false,
        resolved: true,
        revisionId: GOLDEN_REVISION_ID,
        sequence: 1
      },
      serializedPredecessor: approvedCanonicalJson(initial)
    });
    const result = await finalizeChangeContractProposalV1(
      successor.proposalJson,
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contract.sequence).toBe(2);
      expect(result.contract.predecessorRevisionId).toBe(GOLDEN_REVISION_ID);
      expect(result.contract.revisionId).toBe(successor.proposal.candidateRevisionId);
    }
  });

  it("predecessor review integrity rejects the exact original [amendment] to [] tampering with the same revisionId", async () => {
    const { predecessorJson, successor } = successorFixture();
    expect(successor.proposal.review.predecessor.changedSections)
      .toEqual(["amendment"]);
    const tamperedProposalJson = proposalJsonWithChangedSections(successor, []);
    const tampered = JSON.parse(tamperedProposalJson) as {
      candidateRevisionId: string;
      review: { predecessor: { changedSections: string[] } };
    };
    expect(tampered.candidateRevisionId)
      .toBe(successor.proposal.candidateRevisionId);
    expect(tampered.review.predecessor.changedSections).toEqual([]);

    const fake = successfulProviderFake(
      1,
      baseline(),
      predecessorEvidence(predecessorJson)
    );
    const result = await finalizeChangeContractProposalV1(
      tamperedProposalJson,
      submittedDecisionJson(successor),
      fake.dependencies
    );

    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        stage: "proposal_input"
      },
      kind: "adapter_failure",
      ok: false
    });
    expect(fake.callCounts()).toEqual({
      authority: 1,
      baseline: 1,
      capability: 1,
      predecessor: 1
    });
  });

  it("predecessor review integrity rejects an invented amendment section when no review section changed", async () => {
    const second = successorFixture();
    const thirdTerms = initialTerms();
    thirdTerms.sequence = 3;
    thirdTerms.predecessorRevisionId = second.successor.proposal.candidateRevisionId;
    thirdTerms.amendment = {
      kind: "correction",
      prospectiveOnly: true,
      rationale: "Prospective correction",
      reasonCode: "ERROR_CORRECTION"
    };
    const predecessorJson = approvedCanonicalJson(second.successor);
    const third = buildProposal(thirdTerms, predecessorJson);
    expect(third.ok).toBe(true);
    if (!third.ok) {
      return;
    }
    expect(third.proposal.review.predecessor.changedSections).toEqual([]);

    const fake = successfulProviderFake(1, baseline(), predecessorEvidence(
      predecessorJson,
      {
        revisionId: second.successor.proposal.candidateRevisionId,
        sequence: 2
      }
    ));
    const result = await finalizeChangeContractProposalV1(
      proposalJsonWithChangedSections(third, ["amendment"]),
      submittedDecisionJson(third),
      fake.dependencies
    );
    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        stage: "proposal_input"
      },
      kind: "adapter_failure",
      ok: false
    });
  });

  it("predecessor review integrity rejects an omitted section from a multiple-section successor review", async () => {
    const { predecessorJson, successor } = successorFixture((terms) => {
      terms.intent.summary = "Implement the corrected successor review binding";
    });
    expect(successor.proposal.review.predecessor.changedSections)
      .toEqual(["task", "amendment"]);
    const fake = successfulProviderFake(
      1,
      baseline(),
      predecessorEvidence(predecessorJson)
    );
    const result = await finalizeChangeContractProposalV1(
      proposalJsonWithChangedSections(successor, ["amendment"]),
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "adapter_failure") {
      expect(result.failure).toEqual({
        code: "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
        stage: "proposal_input"
      });
    }
  });

  it("predecessor review integrity rejects an added unchanged section in canonical order", async () => {
    const { predecessorJson, successor } = successorFixture();
    const fake = successfulProviderFake(
      1,
      baseline(),
      predecessorEvidence(predecessorJson)
    );
    const result = await finalizeChangeContractProposalV1(
      proposalJsonWithChangedSections(successor, ["scope", "amendment"]),
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "adapter_failure") {
      expect(result.failure.code).toBe("B1_ADAPTER_PROPOSAL_INPUT_INVALID");
    }
  });

  it("predecessor review integrity rejects a duplicate changed section before provider calls", async () => {
    const { successor } = successorFixture((terms) => {
      terms.intent.summary = "Implement the corrected successor review binding";
    });
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      proposalJsonWithChangedSections(
        successor,
        ["task", "amendment", "amendment"]
      ),
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    expect(fake.calls()).toEqual([]);
  });

  it("predecessor review integrity rejects changed sections in the wrong canonical order before providers", async () => {
    const { successor } = successorFixture((terms) => {
      terms.intent.summary = "Implement the corrected successor review binding";
    });
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      proposalJsonWithChangedSections(successor, ["amendment", "task"]),
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    expect(fake.calls()).toEqual([]);
  });

  it("predecessor review integrity rejects missing predecessor review data before provider calls", async () => {
    const { successor } = successorFixture();
    const parsed = JSON.parse(successor.proposalJson) as {
      review: { predecessor: { changedSections?: string[] } };
    };
    delete parsed.review.predecessor.changedSections;
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      JSON.stringify(parsed),
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    expect(fake.calls()).toEqual([]);
  });

  it.each([
    ["invalid", '{"privateData":"PREDECESSOR_PRIVATE_DATA_CANARY"}'],
    ["noncanonical", "pretty"]
  ] as const)("predecessor review integrity rejects an %s predecessor artifact without content leakage", async (
    variant,
    configuredArtifact
  ) => {
    const { predecessorJson, successor } = successorFixture();
    const artifact = configuredArtifact === "pretty"
      ? JSON.stringify(JSON.parse(predecessorJson), null, 2)
      : configuredArtifact;
    const fake = successfulProviderFake(
      1,
      baseline(),
      predecessorEvidence(artifact)
    );
    const result = await finalizeChangeContractProposalV1(
      successor.proposalJson,
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_TRUSTED_RESPONSE_INVALID",
        stage: "predecessor"
      },
      kind: "adapter_failure",
      ok: false
    });
    expect(JSON.stringify(result)).not.toContain("PREDECESSOR_PRIVATE_DATA_CANARY");
    expect(JSON.stringify(result)).not.toContain(artifact);
    expect(variant.length).toBeGreaterThan(0);
  });

  it.each(["contractId", "revisionId", "sequence"] as const)(
    "predecessor review integrity rejects a valid predecessor artifact with a %s mismatch",
    async (mismatch) => {
      const current = successorFixture();
      let mismatchedArtifact: string;
      if (mismatch === "contractId") {
        const terms = initialTerms();
        terms.contractId = "contract:other";
        mismatchedArtifact = approvedCanonicalJson(buildProposal(terms));
      } else if (mismatch === "revisionId") {
        const terms = initialTerms();
        terms.intent.summary = "A different valid predecessor revision";
        mismatchedArtifact = approvedCanonicalJson(buildProposal(terms));
      } else {
        mismatchedArtifact = approvedCanonicalJson(current.successor);
      }
      const fake = successfulProviderFake(
        1,
        baseline(),
        predecessorEvidence(mismatchedArtifact)
      );
      const result = await finalizeChangeContractProposalV1(
        current.successor.proposalJson,
        submittedDecisionJson(current.successor),
        fake.dependencies
      );
      expect(result.ok).toBe(false);
      if (!result.ok && result.kind === "contract_rejected") {
        expect(result.diagnostics[0]?.code)
          .toBe("B1_CONTRACT_AMENDMENT_CHAIN_INVALID");
      }
    }
  );

  it.each([
    ["stale", false, `change-contract-revision-sha256:${"0".repeat(64)}`],
    ["fork", true, GOLDEN_REVISION_ID]
  ] as const)("predecessor review integrity rejects %s current predecessor/fork facts", async (
    _variant,
    forkDetected,
    revisionId
  ) => {
    const { predecessorJson, successor } = successorFixture();
    const fake = successfulProviderFake(1, baseline(), predecessorEvidence(
      predecessorJson,
      { forkDetected, revisionId }
    ));
    const result = await finalizeChangeContractProposalV1(
      successor.proposalJson,
      submittedDecisionJson(successor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "contract_rejected") {
      expect(result.diagnostics[0]?.code).toBe(
        forkDetected
          ? "B1_CONTRACT_AMENDMENT_FORK"
          : "B1_CONTRACT_AMENDMENT_CHAIN_INVALID"
      );
    }
  });

  it("predecessor review integrity rejects a copied predecessor artifact from another successor chain", async () => {
    const alternativeTerms = initialTerms();
    alternativeTerms.intent.summary = "Alternative valid predecessor";
    const alternativeInitial = buildProposal(alternativeTerms);
    expect(alternativeInitial.ok).toBe(true);
    if (!alternativeInitial.ok) {
      return;
    }
    const alternativePredecessorJson = approvedCanonicalJson(alternativeInitial);
    const successorTerms = initialTerms();
    successorTerms.intent.summary = alternativeTerms.intent.summary;
    successorTerms.sequence = 2;
    successorTerms.predecessorRevisionId =
      alternativeInitial.proposal.candidateRevisionId;
    successorTerms.amendment = {
      kind: "correction",
      prospectiveOnly: true,
      rationale: "Prospective correction",
      reasonCode: "ERROR_CORRECTION"
    };
    const alternativeSuccessor = buildProposal(
      successorTerms,
      alternativePredecessorJson
    );
    expect(alternativeSuccessor.ok).toBe(true);
    if (!alternativeSuccessor.ok) {
      return;
    }
    const copiedArtifact = successorFixture().predecessorJson;
    const fake = successfulProviderFake(1, baseline(), predecessorEvidence(
      copiedArtifact,
      { revisionId: alternativeInitial.proposal.candidateRevisionId }
    ));
    const result = await finalizeChangeContractProposalV1(
      alternativeSuccessor.proposalJson,
      submittedDecisionJson(alternativeSuccessor),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "contract_rejected") {
      expect(result.diagnostics[0]?.code)
        .toBe("B1_CONTRACT_AMENDMENT_CHAIN_INVALID");
    }
  });

  it.each(["cancelled", "rejected"] as const)(
    "returns %s before proposal parsing with zero provider calls",
    async (state) => {
      const fake = successfulProviderFake();
      const result = await finalizeChangeContractProposalV1(
        "SECRET_UNPARSED_PROPOSAL_CANARY",
        JSON.stringify({ state }),
        fake.dependencies
      );
      expect(result).toEqual({
        decision: state,
        kind: "not_approved",
        ok: false
      });
      expect(Object.isFrozen(result)).toBe(true);
      expect(() => {
        (result as any).decision = "submitted";
      }).toThrow();
      expect(JSON.stringify(result)).not.toContain("SECRET_UNPARSED_PROPOSAL_CANARY");
      expect(fake.callCounts()).toEqual({
        authority: 0,
        baseline: 0,
        capability: 0,
        predecessor: 0
      });
    }
  );

  it("rejects malformed/unknown/oversized decisions before proposal or providers", async () => {
    const fake = successfulProviderFake();
    const invalid = await finalizeChangeContractProposalV1(
      "SECRET_UNPARSED_PROPOSAL_CANARY",
      JSON.stringify({ rawApprovalPayload: "SECRET_APPROVAL_CANARY", state: "cancelled" }),
      fake.dependencies
    );
    const oversized = await finalizeChangeContractProposalV1(
      "SECRET_UNPARSED_PROPOSAL_CANARY",
      JSON.stringify({ state: "cancelled", unknown: "x".repeat(2_100) }),
      fake.dependencies
    );
    expect(invalid).toEqual({
      failure: {
        code: "B1_ADAPTER_APPROVAL_DECISION_INVALID",
        stage: "approval_decision"
      },
      kind: "adapter_failure",
      ok: false
    });
    expect(oversized).toEqual({
      failure: {
        code: "B1_ADAPTER_APPROVAL_DECISION_LIMIT_EXCEEDED",
        stage: "approval_decision"
      },
      kind: "adapter_failure",
      ok: false
    });
    expect(JSON.stringify([invalid, oversized])).not.toContain("SECRET_APPROVAL_CANARY");
    expect(fake.callCounts().baseline).toBe(0);
  });

  it("rejects proposal semantic tampering and candidate identity tampering before providers", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const semanticTamper = JSON.parse(proposal.proposalJson);
    semanticTamper.semanticProjection.task.summary = "Tampered reviewed meaning";
    const identityTamper = JSON.parse(proposal.proposalJson);
    identityTamper.candidateRevisionId =
      `change-contract-revision-sha256:${"f".repeat(64)}`;
    const fake = successfulProviderFake();
    const semanticResult = await finalizeChangeContractProposalV1(
      JSON.stringify(semanticTamper),
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    const identityResult = await finalizeChangeContractProposalV1(
      JSON.stringify(identityTamper),
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect([semanticResult, identityResult].map((result) =>
      result.ok ? "ok" : result.kind === "adapter_failure" ? result.failure.code : result.kind
    )).toEqual([
      "B1_ADAPTER_PROPOSAL_INPUT_INVALID",
      "B1_ADAPTER_PROPOSAL_INPUT_INVALID"
    ]);
    expect(fake.callCounts().baseline).toBe(0);
  });

  it("rejects a submitted revision mismatch as approval invalid before providers", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal, {
        revisionId: `change-contract-revision-sha256:${"f".repeat(64)}`
      }),
      fake.dependencies
    );
    expect(result).toEqual({
      diagnostics: [{
        code: "B1_CONTRACT_APPROVAL_INVALID",
        fieldPath: "/authority/approvalRef",
        severity: "error"
      }],
      kind: "contract_rejected",
      ok: false
    });
    expect(fake.callCounts().baseline).toBe(0);
  });

  it("rejects approval copied from another actual proposal revision", async () => {
    const firstProposal = buildProposal();
    const changedTerms = initialTerms();
    changedTerms.intent.summary = "A separately reviewed semantic revision";
    const secondProposal = buildProposal(changedTerms);
    expect(firstProposal.ok && secondProposal.ok).toBe(true);
    if (!firstProposal.ok || !secondProposal.ok) {
      return;
    }
    expect(firstProposal.proposal.candidateRevisionId)
      .not.toBe(secondProposal.proposal.candidateRevisionId);
    const fake = successfulProviderFake();
    const result = await finalizeChangeContractProposalV1(
      secondProposal.proposalJson,
      submittedDecisionJson(firstProposal),
      fake.dependencies
    );
    expect(result).toEqual({
      diagnostics: [{
        code: "B1_CONTRACT_APPROVAL_INVALID",
        fieldPath: "/authority/approvalRef",
        severity: "error"
      }],
      kind: "contract_rejected",
      ok: false
    });
    expect(fake.callCounts()).toEqual({
      authority: 0,
      baseline: 0,
      capability: 0,
      predecessor: 0
    });
  });

  it.each([
    ["approval_invalid", "B1_CONTRACT_APPROVAL_INVALID"],
    ["approval_revoked", "B1_CONTRACT_APPROVAL_REVOKED"]
  ] as const)("maps current authority state %s distinctly", async (state, code) => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: [{ kind: "return", result: { ok: true, value: { state } } }],
      baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
      capabilities: [],
      predecessor: []
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "contract_rejected") {
      expect(result.diagnostics[0]?.code).toBe(code);
    }
    expect(fake.calls().map((call) => call.port)).toEqual([
      "baseline",
      "authority"
    ]);
  });

  it("maps policy-owner failure separately from invalid approval", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: [{ kind: "return", result: {
        ok: true,
        value: { state: "policy_owner_invalid" }
      } }],
      baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
      capabilities: [],
      predecessor: []
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_POLICY_AUTHORITY_INVALID",
        stage: "authority"
      },
      kind: "adapter_failure",
      ok: false
    });
  });

  it("rejects exact baseline drift without rebinding or proposal mutation", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const originalProposalJson = proposal.proposalJson;
    const drifted = { ...baseline(), revision: "3".repeat(40) };
    const fake = successfulProviderFake(1, drifted);
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "contract_rejected") {
      expect(result.diagnostics[0]?.code).toBe("B1_CONTRACT_BASELINE_STALE");
    }
    expect(proposal.proposalJson).toBe(originalProposalJson);
    expect(proposal.proposal.semanticProjection.baseline.revision)
      .toBe("2".repeat(40));
    expect(fake.calls().map((call) => call.port)).toEqual(["baseline"]);
  });

  it("rejects capability denial and missing/extra/duplicate batch coverage distinctly", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: Array.from({ length: 4 }, () => ({
        kind: "return" as const,
        result: { ok: true as const, value: { state: "active" as const } }
      })),
      baseline: Array.from({ length: 4 }, () => ({
        kind: "return" as const,
        result: { ok: true as const, value: baseline() }
      })),
      capabilities: [
        { kind: "return", result: {
          ok: true,
          value: currentCapabilityFacts().map((fact) => ({ ...fact, valid: false }))
        } },
        { kind: "return", result: {
          ok: true,
          value: [currentCapabilityFacts()[0] as any]
        } },
        { kind: "return", result: {
          ok: true,
          value: [
            ...currentCapabilityFacts(),
            {
              authorityRef: "authority:capture",
              capability: "capture",
              valid: true
            }
          ]
        } },
        { kind: "return", result: {
          ok: true,
          value: [
            currentCapabilityFacts()[0] as any,
            { ...currentCapabilityFacts()[0] as any }
          ]
        } }
      ],
      predecessor: []
    });
    const denied = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    const missing = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    const extra = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    const duplicate = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok && denied.kind === "contract_rejected") {
      expect(denied.diagnostics[0]?.code)
        .toBe("B1_CONTRACT_CAPABILITY_UNAUTHORIZED");
    }
    for (const malformedCoverage of [missing, extra, duplicate]) {
      expect(malformedCoverage).toEqual({
        failure: {
          code: "B1_ADAPTER_TRUSTED_RESPONSE_INVALID",
          stage: "capability"
        },
        kind: "adapter_failure",
        ok: false
      });
    }
    expect(fake.callCounts()).toEqual({
      authority: 4,
      baseline: 4,
      capability: 4,
      predecessor: 0
    });
  });

  it.each(["filesystem_read", "filesystem_write"] as const)(
    "rejects a proposal missing required %s authority",
    async (missingCapability) => {
      const terms = initialTerms();
      terms.constraints.authorityRequirements =
        terms.constraints.authorityRequirements.filter(
          (requirement: any) => requirement.capability !== missingCapability
        );
      const fake = successfulProviderFake();
      const result = await createChangeContractProposalV1(
        JSON.stringify(terms),
        null,
        { baseline: fake.dependencies.baseline }
      );
      expect(result.ok).toBe(false);
      if (!result.ok && result.kind === "contract_rejected") {
        expect(result.diagnostics.map((item) => item.code))
          .toContain("B1_CONTRACT_CAPABILITY_UNAUTHORIZED");
      }
      expect(fake.callCounts().baseline).toBe(1);
    }
  );

  it("passes exact approver/time/revision binding and rejects verifier-declared mismatches", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: Array.from({ length: 2 }, () => ({
        kind: "return" as const,
        result: {
          ok: true as const,
          value: { state: "approval_invalid" as const }
        }
      })),
      baseline: Array.from({ length: 2 }, () => ({
        kind: "return" as const,
        result: { ok: true as const, value: baseline() }
      })),
      capabilities: [],
      predecessor: []
    });
    const wrongApprover = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal, {
        approvalRef: { state: "known", value: "approval:wrong-human" }
      }),
      fake.dependencies
    );
    const wrongTime = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal, {
        approvedAt: "2026-08-09T12:34:57.789Z"
      }),
      fake.dependencies
    );
    for (const result of [wrongApprover, wrongTime]) {
      expect(result.ok).toBe(false);
      if (!result.ok && result.kind === "contract_rejected") {
        expect(result.diagnostics[0]?.code).toBe("B1_CONTRACT_APPROVAL_INVALID");
      }
    }
    const authorityCalls = fake.calls().filter(
      (call) => call.port === "authority"
    );
    expect(authorityCalls).toHaveLength(2);
    expect(authorityCalls[0]).toMatchObject({
      input: {
        approvalRef: { state: "known", value: "approval:wrong-human" },
        approvedAt: "2026-08-09T12:34:56.789Z",
        revisionId: GOLDEN_REVISION_ID
      }
    });
    expect(authorityCalls[1]).toMatchObject({
      input: {
        approvalRef: { state: "known", value: "approval:golden" },
        approvedAt: "2026-08-09T12:34:57.789Z",
        revisionId: GOLDEN_REVISION_ID
      }
    });
  });

  it("rechecks the complete capability batch and observes later revocation", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: Array.from({ length: 2 }, () => ({
        kind: "return" as const,
        result: { ok: true as const, value: { state: "active" as const } }
      })),
      baseline: Array.from({ length: 2 }, () => ({
        kind: "return" as const,
        result: { ok: true as const, value: baseline() }
      })),
      capabilities: [
        { kind: "return", result: { ok: true, value: currentCapabilityFacts() } },
        { kind: "return", result: {
          ok: true,
          value: currentCapabilityFacts().map((fact) => ({ ...fact, valid: false }))
        } }
      ],
      predecessor: [{ kind: "return", result: {
        ok: true,
        value: { facts: null, serializedPredecessor: null }
      } }]
    });
    const decision = submittedDecisionJson(proposal);
    const first = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      decision,
      fake.dependencies
    );
    const second = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      decision,
      fake.dependencies
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok && second.kind === "contract_rejected") {
      expect(second.diagnostics[0]?.code)
        .toBe("B1_CONTRACT_CAPABILITY_UNAUTHORIZED");
    }
    expect(fake.callCounts().capability).toBe(2);
    expect(fake.callCounts().predecessor).toBe(1);
  });

  it.each(["authority", "capability", "predecessor"] as const)(
    "maps malformed %s provider payloads to one fixed non-echoing failure",
    async (stage) => {
      const proposal = buildProposal();
      expect(proposal.ok).toBe(true);
      if (!proposal.ok) {
        return;
      }
      const canary = `SECRET_${stage.toUpperCase()}_PAYLOAD_CANARY`;
      const fake = createFakeChangeContractProvidersV1({
        authority: [{
          kind: "malformed",
          value: stage === "authority"
            ? { ok: true, value: { providerPayload: canary, state: "active" } }
            : { ok: true, value: { state: "active" } }
        }],
        baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
        capabilities: [{
          kind: "malformed",
          value: stage === "capability"
            ? { ok: true, value: [{ providerPayload: canary }] }
            : { ok: true, value: currentCapabilityFacts() }
        }],
        predecessor: [{
          kind: "malformed",
        value: stage === "predecessor"
          ? { ok: true, value: { providerPayload: canary } }
            : {
                ok: true,
                value: { facts: null, serializedPredecessor: null }
              }
        }]
      });
      const result = await finalizeChangeContractProposalV1(
        proposal.proposalJson,
        submittedDecisionJson(proposal),
        fake.dependencies
      );
      expect(result).toEqual({
        failure: {
          code: "B1_ADAPTER_TRUSTED_RESPONSE_INVALID",
          stage
        },
        kind: "adapter_failure",
        ok: false
      });
      expect(JSON.stringify(result)).not.toContain(canary);
    }
  );

  it.each([
    ["authority", "B1_ADAPTER_CONTRACT_AUTHORITY_UNAVAILABLE"],
    ["capability", "B1_ADAPTER_CAPABILITY_VERIFICATION_UNAVAILABLE"],
    ["predecessor", "B1_ADAPTER_PREDECESSOR_UNAVAILABLE"]
  ] as const)("maps an unavailable %s provider to its fixed bounded failure", async (
    stage,
    code
  ) => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: [{
        kind: "return",
        result: stage === "authority"
          ? { ok: false, reason: "unavailable" }
          : { ok: true, value: { state: "active" } }
      }],
      baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
      capabilities: [{
        kind: "return",
        result: stage === "capability"
          ? { ok: false, reason: "unavailable" }
          : { ok: true, value: currentCapabilityFacts() }
      }],
      predecessor: [{
        kind: "return",
        result: stage === "predecessor"
          ? { ok: false, reason: "unavailable" }
          : {
              ok: true,
              value: { facts: null, serializedPredecessor: null }
            }
      }]
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result).toEqual({
      failure: { code, stage },
      kind: "adapter_failure",
      ok: false
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen((result as any).failure)).toBe(true);
  });

  it.each([
    [false, "B1_CONTRACT_AMENDMENT_CHAIN_INVALID"],
    [true, "B1_CONTRACT_AMENDMENT_FORK"]
  ] as const)("rejects predecessor mismatch/fork=%s", async (forkDetected, code) => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = successfulProviderFake(1, baseline(), {
      facts: {
        contractId: "contract:other",
        forkDetected,
        resolved: true,
        revisionId: GOLDEN_REVISION_ID,
        sequence: 1
      },
      serializedPredecessor: null
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "contract_rejected") {
      expect(result.diagnostics[0]?.code).toBe(code);
    }
  });

  it.each([
    ["authority", "B1_ADAPTER_CONTRACT_AUTHORITY_UNAVAILABLE"],
    ["capability", "B1_ADAPTER_CAPABILITY_VERIFICATION_UNAVAILABLE"],
    ["predecessor", "B1_ADAPTER_PREDECESSOR_UNAVAILABLE"]
  ] as const)("maps a throwing %s provider without exception leakage", async (stage, code) => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const canary = `SECRET_${stage.toUpperCase()}_EXCEPTION_CANARY`;
    const fake = createFakeChangeContractProvidersV1({
      authority: [{
        kind: stage === "authority" ? "throw" as const : "return" as const,
        ...(stage === "authority"
          ? { value: new Error(canary) }
          : { result: { ok: true as const, value: { state: "active" as const } } })
      } as any],
      baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
      capabilities: [{
        kind: stage === "capability" ? "throw" as const : "return" as const,
        ...(stage === "capability"
          ? { value: new Error(canary) }
          : { result: { ok: true as const, value: currentCapabilityFacts() } })
      } as any],
      predecessor: [{
        kind: stage === "predecessor" ? "throw" as const : "return" as const,
        ...(stage === "predecessor"
          ? { value: new Error(canary) }
          : { result: {
              ok: true as const,
              value: { facts: null, serializedPredecessor: null }
            } })
      } as any]
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.kind === "adapter_failure") {
      expect(result.failure.code).toBe(code);
      expect(result.failure.stage).toBe(stage);
    }
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("repeats all current checks on duplicate finalization and observes revocation", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: [
        { kind: "return", result: { ok: true, value: { state: "active" } } },
        { kind: "return", result: {
          ok: true,
          value: { state: "approval_revoked" }
        } }
      ],
      baseline: [
        { kind: "return", result: { ok: true, value: baseline() } },
        { kind: "return", result: { ok: true, value: baseline() } }
      ],
      capabilities: [{ kind: "return", result: {
        ok: true,
        value: currentCapabilityFacts()
      } }],
      predecessor: [{ kind: "return", result: {
        ok: true,
        value: { facts: null, serializedPredecessor: null }
      } }]
    });
    const decision = submittedDecisionJson(proposal);
    const first = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      decision,
      fake.dependencies
    );
    const second = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      decision,
      fake.dependencies
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (!second.ok && second.kind === "contract_rejected") {
      expect(second.diagnostics[0]?.code).toBe("B1_CONTRACT_APPROVAL_REVOKED");
    }
    expect(fake.callCounts()).toEqual({
      authority: 2,
      baseline: 2,
      capability: 1,
      predecessor: 1
    });
  });

  it("is stateless across duplicate success and concurrent independent proposals", async () => {
    const firstProposal = buildProposal();
    const secondTerms = initialTerms();
    secondTerms.contractId = "contract:concurrent";
    const secondProposal = buildProposal(secondTerms);
    expect(firstProposal.ok && secondProposal.ok).toBe(true);
    if (!firstProposal.ok || !secondProposal.ok) {
      return;
    }
    const duplicateFake = successfulProviderFake(2);
    const firstDecision = submittedDecisionJson(firstProposal);
    const duplicateOne = await finalizeChangeContractProposalV1(
      firstProposal.proposalJson,
      firstDecision,
      duplicateFake.dependencies
    );
    const duplicateTwo = await finalizeChangeContractProposalV1(
      firstProposal.proposalJson,
      firstDecision,
      duplicateFake.dependencies
    );
    expect(duplicateOne).toEqual(duplicateTwo);
    expect(duplicateFake.callCounts()).toEqual({
      authority: 2,
      baseline: 2,
      capability: 2,
      predecessor: 2
    });

    const firstFake = successfulProviderFake();
    const secondFake = successfulProviderFake();
    const [firstResult, secondResult] = await Promise.all([
      finalizeChangeContractProposalV1(
        firstProposal.proposalJson,
        firstDecision,
        firstFake.dependencies
      ),
      finalizeChangeContractProposalV1(
        secondProposal.proposalJson,
        submittedDecisionJson(secondProposal),
        secondFake.dependencies
      )
    ]);
    expect(firstResult.ok).toBe(true);
    expect(secondResult.ok).toBe(true);
    expect(firstFake.callCounts()).toEqual({
      authority: 1,
      baseline: 1,
      capability: 1,
      predecessor: 1
    });
    expect(secondFake.callCounts()).toEqual({
      authority: 1,
      baseline: 1,
      capability: 1,
      predecessor: 1
    });
    if (firstResult.ok && secondResult.ok) {
      expect(firstResult.contract.contractId).toBe("contract:golden");
      expect(secondResult.contract.contractId).toBe("contract:concurrent");
      expect(firstResult.contract.revisionId)
        .not.toBe(secondResult.contract.revisionId);
    }
  });

  it("does not consult Date.now and ambient clock mutation cannot change a decision", async () => {
    const proposal = buildProposal();
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const originalDateNow = Date.now;
    try {
      Date.now = () => 0;
      const earlyResult = await finalizeChangeContractProposalV1(
        proposal.proposalJson,
        submittedDecisionJson(proposal),
        successfulProviderFake().dependencies
      );
      Date.now = () => Number.MAX_SAFE_INTEGER;
      const lateResult = await finalizeChangeContractProposalV1(
        proposal.proposalJson,
        submittedDecisionJson(proposal),
        successfulProviderFake().dependencies
      );
      expect(earlyResult).toEqual(lateResult);
      Date.now = () => {
        throw new Error("SECRET_AMBIENT_CLOCK_CANARY");
      };
      const noClockResult = await finalizeChangeContractProposalV1(
        proposal.proposalJson,
        submittedDecisionJson(proposal),
        successfulProviderFake().dependencies
      );
      expect(noClockResult).toEqual(earlyResult);
      expect(JSON.stringify(noClockResult))
        .not.toContain("SECRET_AMBIENT_CLOCK_CANARY");
    } finally {
      Date.now = originalDateNow;
    }
  });

  it("rejects undeclared capture facts and keeps excluded targets denied", async () => {
    const terms = initialTerms();
    terms.scope.excluded = [{
      kind: "directory",
      operations: ["read", "modify"],
      path: "private",
      selectorId: "selector:private"
    }];
    const proposal = buildProposal(terms);
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    expect(isChangeContractActionInScopeV1(
      proposal.proposal.semanticProjection.scope,
      { operation: "read", path: "private/secret.txt" }
    )).toBe(false);
    expect(isChangeContractActionInScopeV1(
      proposal.proposal.semanticProjection.scope,
      { operation: "modify", path: "private/secret.txt" }
    )).toBe(false);
    expect(isChangeContractActionInScopeV1(
      proposal.proposal.semanticProjection.scope,
      { operation: "read", path: "public/readme.md" }
    )).toBe(true);
    expect(proposal.proposal.semanticProjection.constraints.authorityRequirements
      .map((requirement) => requirement.capability)).not.toContain("capture");

    const fake = createFakeChangeContractProvidersV1({
      authority: [{ kind: "return", result: {
        ok: true,
        value: { state: "active" }
      } }],
      baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
      capabilities: [{ kind: "return", result: {
        ok: true,
        value: [
          ...currentCapabilityFacts(),
          { authorityRef: "authority:capture", capability: "capture", valid: true }
        ]
      } }],
      predecessor: []
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result).toEqual({
      failure: {
        code: "B1_ADAPTER_TRUSTED_RESPONSE_INVALID",
        stage: "capability"
      },
      kind: "adapter_failure",
      ok: false
    });
  });

  it("keeps scope, exclusions, and capture declarations independent from authority facts", async () => {
    const terms = initialTerms();
    terms.scope.excluded = [{
      kind: "directory",
      operations: ["read", "modify"],
      path: "private",
      selectorId: "selector:private"
    }];
    terms.constraints.authorityRequirements.push({
      authorityRef: { state: "known", value: "authority:capture" },
      capability: "capture"
    });
    const proposal = buildProposal(terms);
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) {
      return;
    }
    const fake = createFakeChangeContractProvidersV1({
      authority: [{ kind: "return", result: {
        ok: true,
        value: { state: "active" }
      } }],
      baseline: [{ kind: "return", result: { ok: true, value: baseline() } }],
      capabilities: [{ kind: "return", result: {
        ok: true,
        value: [
          ...currentCapabilityFacts(),
          { authorityRef: "authority:capture", capability: "capture", valid: true }
        ]
      } }],
      predecessor: [{ kind: "return", result: {
        ok: true,
        value: { facts: null, serializedPredecessor: null }
      } }]
    });
    const result = await finalizeChangeContractProposalV1(
      proposal.proposalJson,
      submittedDecisionJson(proposal),
      fake.dependencies
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contract.scope.excluded).toEqual(terms.scope.excluded);
      expect(result.contract.constraints.authorityRequirements.map(
        (requirement) => requirement.capability
      )).toContain("capture");
    }
    expect(fake.calls()[2]).toMatchObject({
      requirements: proposal.proposal.semanticProjection.constraints
        .authorityRequirements
    });
  });
});
