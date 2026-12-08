import type { PostgresSourceIntentFact } from
  "./postgres-source-intent-reducer.js";
import {
  addPostgresFinding,
  consumeSecurityWork,
  degradeSecurityCoverage,
  type PostgresSecurityState
} from "./postgres-security-analysis-types.js";

function privileges(fact: PostgresSourceIntentFact): readonly string[] {
  const value = fact.attributes.privileges;
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

export function analyzeDefaultPrivileges(
  state: PostgresSecurityState
): void {
  const defaults = state.facts.filter((fact) =>
    fact.kind === "default_privilege"
  );
  if (defaults.length > state.limits.maxDefaultPrivilegeEvaluations) {
    state.truncated = true;
    degradeSecurityCoverage(state, ["default_privileges"], "failed");
    return;
  }
  for (const fact of defaults) {
    state.defaultPrivilegeEvaluations += 1;
    if (
      state.defaultPrivilegeEvaluations >
        state.limits.maxDefaultPrivilegeEvaluations
    ) {
      state.truncated = true;
      degradeSecurityCoverage(state, ["default_privileges"], "failed");
      return;
    }
    if (!consumeSecurityWork(state, 1, ["default_privileges"])) {
      return;
    }
    const grantee = fact.attributes.grantee;
    const targetKind = String(fact.attributes.targetKind ?? "unknown");
    const granted = privileges(fact);
    if (fact.attributes.forRole === null) {
      degradeSecurityCoverage(state, ["default_privileges"]);
      addPostgresFinding(state, {
        code: "PG_DEFAULT_PRIVILEGE_CREATOR_UNRESOLVED",
        category: "default_privileges",
        severity: "warning",
        status: "unresolved",
        reasonCode: "DEFAULT_PRIVILEGE_CREATOR_ROLE_UNKNOWN",
        affected: fact,
        control: "default_privilege_creator",
        requiredCapabilities: ["default_privileges"],
        uncertainty:
          "The current or creator role is not named, so object-specific inheritance is not asserted."
      });
    }
    if (
      typeof grantee !== "string" ||
      !["public", "anon", "authenticated"].includes(grantee)
    ) {
      continue;
    }
    const broadTable = ["table", "tables"].includes(targetKind) &&
      granted.some((value) =>
        ["DELETE", "INSERT", "SELECT", "UPDATE"].includes(value)
      );
    const broadRoutine = [
      "function",
      "functions",
      "procedure",
      "routine",
      "routines"
    ].includes(targetKind) && granted.includes("EXECUTE");
    if (!broadTable && !broadRoutine) {
      continue;
    }
    addPostgresFinding(state, {
      code: broadRoutine
        ? "PG_FUTURE_ROUTINE_BROAD_EXECUTE"
        : "PG_FUTURE_TABLE_BROAD_PRIVILEGES",
      category: "default_privileges",
      severity: "warning",
      status: fact.attributes.forRole === null
        ? "conditional"
        : "confirmed",
      reasonCode: broadRoutine
        ? "BROAD_FUTURE_ROUTINE_EXECUTE"
        : "BROAD_FUTURE_TABLE_PRIVILEGES",
      affected: fact,
      principal: grantee,
      control: grantee === "public"
        ? "data_api_role.public"
        : `data_api_role.${grantee}`,
      requiredCapabilities: ["default_privileges"],
      uncertainty:
        "Default privileges affect only future objects created by the applicable role; no earlier object is treated as modified."
    });
  }
}
