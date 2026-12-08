import type { PostgresSourceIntentFact } from
  "./postgres-source-intent-reducer.js";
import {
  effectiveRolesFor
} from "./postgres-role-privilege-analysis.js";
import {
  addPostgresFinding,
  consumeSecurityWork,
  degradeSecurityCoverage,
  type PostgresSecurityState
} from "./postgres-security-analysis-types.js";

export type RlsCommand =
  | "delete"
  | "insert"
  | "references"
  | "select"
  | "truncate"
  | "update";

export interface RlsEvaluation {
  readonly result:
    | "bypass"
    | "default_deny"
    | "disabled"
    | "policy_applies"
    | "unknown"
    | "not_applicable";
  readonly complete: boolean;
  readonly evidence: readonly PostgresSourceIntentFact[];
}

function policiesFor(
  state: PostgresSecurityState,
  table: PostgresSourceIntentFact
): readonly PostgresSourceIntentFact[] {
  return state.facts.filter((fact) =>
    fact.kind === "policy" &&
    fact.identity.namespace[0] === table.identity.namespace[0] &&
    fact.references.some((reference) =>
      reference.target.kind === "table" &&
      reference.target.name === table.identity.name &&
      reference.target.namespace[0] === table.identity.namespace[0]
    )
  );
}

function policyTargets(
  policy: PostgresSourceIntentFact
): readonly string[] {
  const roles = policy.attributes.roles;
  return Array.isArray(roles)
    ? roles.filter((role): role is string => typeof role === "string")
    : [];
}

function policyCommandApplies(
  policy: PostgresSourceIntentFact,
  command: RlsCommand
): boolean {
  const selected = policy.attributes.command;
  return selected === "all" || selected === command;
}

function expressionClass(
  policy: PostgresSourceIntentFact,
  command: RlsCommand
): string {
  const normalized = (value: unknown): string =>
    value === "absent" || value === undefined
      ? "constant_true"
      : String(value);
  if (command === "insert") {
    return normalized(policy.attributes.checkExpressionClass);
  }
  if (command === "update") {
    const using = normalized(policy.attributes.usingExpressionClass);
    const rawCheck = policy.attributes.checkExpressionClass;
    const check = rawCheck === "absent" || rawCheck === undefined
      ? using
      : normalized(rawCheck);
    return using === "constant_false" || check === "constant_false"
      ? "constant_false"
      : using === "constant_true" && check === "constant_true"
        ? "constant_true"
        : "present_unknown";
  }
  return normalized(policy.attributes.usingExpressionClass);
}

function knownBypass(
  state: PostgresSecurityState,
  principal: string,
  table: PostgresSourceIntentFact
): { readonly bypass: boolean; readonly complete: boolean } {
  const role = state.roles.get(principal);
  const superuser = role?.attributes.superuser;
  const bypassRls = role?.attributes.bypassRls;
  const owner = table.attributes.owner;
  const ownerKnown = table.attributes.ownerKnown === true;
  const forced = table.attributes.forceRowLevelSecurity === true;
  if (superuser === true || bypassRls === true) {
    return { bypass: true, complete: true };
  }
  if (ownerKnown && owner === principal && !forced) {
    return { bypass: true, complete: true };
  }
  if (typeof superuser !== "boolean" || typeof bypassRls !== "boolean") {
    degradeSecurityCoverage(state, ["role_attributes"]);
  }
  return {
    bypass: false,
    complete:
      (typeof superuser === "boolean" && typeof bypassRls === "boolean") &&
      (ownerKnown || state.coverage.get("ownership") === "supported")
  };
}

export function evaluateRlsFor(
  state: PostgresSecurityState,
  principal: string,
  table: PostgresSourceIntentFact,
  command: RlsCommand
): RlsEvaluation {
  if (command === "truncate" || command === "references") {
    return { result: "not_applicable", complete: true, evidence: [table] };
  }
  if (table.attributes.rowLevelSecurity !== true) {
    return {
      result: "disabled",
      complete: state.coverage.get("row_level_security") === "supported",
      evidence: [table]
    };
  }
  const bypass = knownBypass(state, principal, table);
  if (bypass.bypass) {
    return { result: "bypass", complete: bypass.complete, evidence: [table] };
  }
  const closure = effectiveRolesFor(state, principal);
  const applicable = policiesFor(state, table).filter((policy) => {
    if (!policyCommandApplies(policy, command)) {
      return false;
    }
    const targets = policyTargets(policy);
    return targets.includes("public") ||
      targets.some((role) => closure.roles.has(role));
  });
  const permissive = applicable.filter((policy) =>
    policy.attributes.permissive !== false
  );
  if (permissive.length === 0) {
    return {
      result: "default_deny",
      complete: bypass.complete && closure.complete &&
        state.coverage.get("policy_applicability") === "supported",
      evidence: [table, ...applicable]
    };
  }
  const restrictive = applicable.filter((policy) =>
    policy.attributes.permissive === false
  );
  const permissiveClasses = permissive.map((policy) =>
    expressionClass(policy, command)
  );
  const restrictiveClasses = restrictive.map((policy) =>
    expressionClass(policy, command)
  );
  const provenPermissive = permissiveClasses.includes("constant_true");
  const restrictiveDenied = restrictiveClasses.includes("constant_false");
  const unresolved = [...permissiveClasses, ...restrictiveClasses].some(
    (value) => !["constant_false", "constant_true"].includes(value)
  );
  return {
    result: provenPermissive && !restrictiveDenied
      ? "policy_applies"
      : unresolved
        ? "unknown"
        : "default_deny",
    complete: bypass.complete && closure.complete && !unresolved &&
      state.coverage.get("policy_applicability") === "supported",
    evidence: [table, ...applicable, ...closure.evidence]
  };
}

export function analyzeRlsAndPolicies(state: PostgresSecurityState): void {
  const policies = state.facts.filter((fact) => fact.kind === "policy");
  if (policies.length > state.limits.maxPolicies) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      ["policy_applicability", "row_level_security"],
      "failed"
    );
    return;
  }
  for (const policy of policies) {
    if (!consumeSecurityWork(state, 1, ["policy_applicability"])) {
      return;
    }
    const table = state.facts.find((fact) =>
      fact.kind === "table" &&
      policy.references.some((reference) =>
        reference.target.kind === "table" &&
        reference.target.name === fact.identity.name &&
        reference.target.namespace[0] === fact.identity.namespace[0]
      )
    );
    if (table === undefined) {
      degradeSecurityCoverage(state, ["policy_applicability"]);
      continue;
    }
    if (table.attributes.rowLevelSecurity !== true) {
      addPostgresFinding(state, {
        code: "PG_POLICY_INEFFECTIVE_RLS_DISABLED",
        category: "policy_applicability",
        severity: "info",
        status: "confirmed",
        reasonCode: "POLICY_RETAINED_BUT_RLS_DISABLED",
        affected: table,
        control: "row_level_security",
        requiredCapabilities: [
          "policy_applicability",
          "row_level_security"
        ],
        evidenceFacts: [table, policy],
        uncertainty:
          "The policy is retained in source intent but PostgreSQL ignores it while RLS is disabled."
      });
    }
    const roles = policyTargets(policy);
    const broadRole = roles.includes("public") ||
      roles.includes("anon") ||
      roles.includes("authenticated");
    const command = String(policy.attributes.command ?? "all");
    const using = String(
      policy.attributes.usingExpressionClass ?? "absent"
    );
    const check = String(
      policy.attributes.checkExpressionClass ?? "absent"
    );
    if (
      broadRole &&
      (
        using === "constant_true" ||
        using === "absent" ||
        (["insert", "update", "all"].includes(command) &&
          (check === "constant_true" || check === "absent"))
      )
    ) {
      addPostgresFinding(state, {
        code: "PG_BROAD_CONSTANT_TRUE_POLICY",
        category: "policy_applicability",
        severity: "warning",
        status: table.attributes.rowLevelSecurity === true
          ? "confirmed"
          : "conditional",
        reasonCode: "BROAD_POLICY_PREDICATE_CONSTANT_TRUE",
        affected: table,
        control: "policy_predicate",
        requiredCapabilities: [
          "policy_applicability",
          "row_level_security"
        ],
        evidenceFacts: [table, policy],
        uncertainty: table.attributes.rowLevelSecurity === true
          ? "A broad target role has a statically proven constant-true policy predicate."
          : "The predicate is broad, but the policy is ineffective while RLS is disabled."
      });
    }
  }

  for (const table of state.facts.filter((fact) => fact.kind === "table")) {
    if (table.attributes.rowLevelSecurity !== true) {
      continue;
    }
    for (const principal of ["anon", "authenticated"]) {
      const evaluation = evaluateRlsFor(
        state,
        principal,
        table,
        "select"
      );
      if (evaluation.result === "default_deny") {
        addPostgresFinding(state, {
          code: "PG_RLS_DEFAULT_DENY",
          category: "row_level_security",
          severity: "info",
          status: evaluation.complete ? "default_deny" : "unresolved",
          reasonCode: "NO_APPLICABLE_PERMISSIVE_POLICY",
          affected: table,
          principal,
          control: `data_api_role.${principal}`,
          requiredCapabilities: [
            "row_level_security",
            "policy_applicability",
            "effective_role_membership",
            "role_attributes",
            "ownership"
          ],
          evidenceFacts: evaluation.evidence,
          uncertainty: evaluation.complete
            ? "RLS is enabled and no applicable permissive SELECT policy exists for this ordinary source role."
            : "Default-deny policy state is visible, but bypass or role facts remain incomplete."
        });
      } else if (evaluation.result === "bypass") {
        addPostgresFinding(state, {
          code: "PG_RLS_BYPASS_PATH",
          category: "row_level_security",
          severity: "warning",
          status: evaluation.complete ? "confirmed" : "conditional",
          reasonCode: table.attributes.forceRowLevelSecurity === true
            ? "KNOWN_ROLE_BYPASSES_RLS"
            : "KNOWN_OWNER_OR_ROLE_BYPASSES_RLS",
          affected: table,
          principal,
          control: `data_api_role.${principal}`,
          requiredCapabilities: [
            "row_level_security",
            "role_attributes",
            "ownership"
          ],
          evidenceFacts: evaluation.evidence,
          uncertainty:
            "A known PostgreSQL owner, superuser, or BYPASSRLS path can bypass ordinary policy evaluation."
        });
      }
    }
  }
}
