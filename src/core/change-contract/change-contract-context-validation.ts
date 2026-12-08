import {
  type ChangeContractActivationContextV1,
  type ChangeContractDecision,
  type ChangeContractDiagnostic,
  type ChangeContractDiagnosticCode,
  type ChangeContractV1,
  type CurrentBaselineFactsV1,
  type TrustedAuthorityFactsV1,
  type TrustedPredecessorFactsV1
} from "./change-contract-domain.js";
import { isChangeContractActionInScopeV1 } from "./change-contract-scope.js";
import { validateChangeContractV1 } from "./change-contract-validator.js";

function diagnostic(
  code: ChangeContractDiagnosticCode,
  fieldPath: string
): ChangeContractDiagnostic {
  return Object.freeze({ code, fieldPath, severity: "error" as const });
}

function decision(
  diagnostics: readonly ChangeContractDiagnostic[]
): ChangeContractDecision {
  return Object.freeze({
    ok: diagnostics.length === 0,
    diagnostics: Object.freeze([...diagnostics])
  });
}

function sameGeneration(
  left: ChangeContractV1["baseline"]["generationId"],
  right: CurrentBaselineFactsV1["generationId"]
): boolean {
  return left.state === right.state && left.value === right.value;
}

export function compareChangeContractBaselineV1(
  contract: ChangeContractV1,
  current: CurrentBaselineFactsV1
): ChangeContractDecision {
  const baseline = contract.baseline;
  const profilesMatch =
    baseline.profiles.length === current.profiles.length &&
    baseline.profiles.every((profile, index) => profile === current.profiles[index]);
  const matches =
    baseline.projectId === current.projectId &&
    baseline.canonicalRootHash === current.canonicalRootHash &&
    baseline.worktreeId === current.worktreeId &&
    baseline.revision === current.revision &&
    baseline.overlayId === current.overlayId &&
    baseline.stagedOverlayId === current.stagedOverlayId &&
    baseline.unstagedOverlayId === current.unstagedOverlayId &&
    profilesMatch &&
    baseline.analysisContextId === current.analysisContextId &&
    sameGeneration(baseline.generationId, current.generationId);
  return decision(matches
    ? []
    : [diagnostic("B1_CONTRACT_BASELINE_STALE", "/baseline")]
  );
}

export function evaluateChangeContractAuthorityV1(
  contract: ChangeContractV1,
  facts: TrustedAuthorityFactsV1
): ChangeContractDecision {
  if (!facts.approvalValid) {
    return decision([
      diagnostic("B1_CONTRACT_APPROVAL_INVALID", "/authority/approvalRef")
    ]);
  }
  if (facts.approvalRevoked) {
    return decision([
      diagnostic("B1_CONTRACT_APPROVAL_REVOKED", "/authority/approvalRef")
    ]);
  }
  const authorities = new Map<string, boolean>();
  for (const fact of facts.capabilityAuthorities) {
    const key = `${fact.capability}\u0000${fact.authorityRef}`;
    const prior = authorities.get(key);
    authorities.set(key, prior === undefined ? fact.valid : prior && fact.valid);
  }
  const invalid = contract.constraints.authorityRequirements.some(
    (requirement) =>
      authorities.get(
        `${requirement.capability}\u0000${requirement.authorityRef.value}`
      ) !== true
  );
  return decision(invalid
    ? [diagnostic(
        "B1_CONTRACT_CAPABILITY_UNAUTHORIZED",
        "/constraints/authorityRequirements"
      )]
    : []
  );
}

export function validateChangeContractPredecessorV1(
  contract: ChangeContractV1,
  facts: TrustedPredecessorFactsV1 | null
): ChangeContractDecision {
  if (facts?.forkDetected === true) {
    return decision([
      diagnostic("B1_CONTRACT_AMENDMENT_FORK", "/predecessorRevisionId")
    ]);
  }
  if (contract.sequence === 1) {
    const noPredecessor =
      facts === null ||
      (
        !facts.resolved &&
        facts.contractId === null &&
        facts.revisionId === null &&
        facts.sequence === null
      );
    return decision(noPredecessor
      ? []
      : [diagnostic(
          "B1_CONTRACT_AMENDMENT_CHAIN_INVALID",
          "/predecessorRevisionId"
        )]
    );
  }
  const matches =
    facts !== null &&
    facts.resolved &&
    facts.contractId === contract.contractId &&
    facts.revisionId === contract.predecessorRevisionId &&
    facts.sequence === contract.sequence - 1;
  return decision(matches
    ? []
    : [diagnostic(
        "B1_CONTRACT_AMENDMENT_CHAIN_INVALID",
        "/predecessorRevisionId"
      )]
  );
}

export function evaluateChangeContractActivationV1(
  input: string,
  context: ChangeContractActivationContextV1
): ChangeContractDecision {
  const validated = validateChangeContractV1(input);
  if (!validated.ok) {
    return decision(validated.diagnostics);
  }
  const contract = validated.contract;
  const diagnostics: ChangeContractDiagnostic[] = [];

  const baseline = compareChangeContractBaselineV1(
    contract,
    context.currentBaseline
  );
  diagnostics.push(...baseline.diagnostics);

  const authority = evaluateChangeContractAuthorityV1(
    contract,
    context.authority
  );
  diagnostics.push(...authority.diagnostics);

  if (!isChangeContractActionInScopeV1(contract.scope, context.action)) {
    diagnostics.push(diagnostic("B1_CONTRACT_SCOPE_CONFLICT", "/scope"));
  }

  const satisfied = new Set(context.satisfiedEntryGateIds);
  if (contract.gates.entry.some((gate) => !satisfied.has(gate.gateId))) {
    diagnostics.push(diagnostic("B1_CONTRACT_VALUE_INVALID", "/gates/entry"));
  }
  if (context.fatalConflict) {
    diagnostics.push(diagnostic("B1_CONTRACT_SCOPE_CONFLICT", "/scope"));
  }

  const predecessor = validateChangeContractPredecessorV1(
    contract,
    context.predecessor
  );
  diagnostics.push(...predecessor.diagnostics);
  return decision(diagnostics);
}
