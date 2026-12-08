import type { PostgresSourceIntentFact } from
  "./postgres-source-intent-reducer.js";
import {
  effectivePrivilegeFor,
  effectiveSchemaPrivilegeFor
} from "./postgres-role-privilege-analysis.js";
import {
  addPostgresFinding,
  consumeSecurityWork,
  degradeSecurityCoverage,
  type PostgresSecurityState
} from "./postgres-security-analysis-types.js";

function stringArray(
  fact: PostgresSourceIntentFact,
  key: string
): readonly string[] {
  const value = fact.attributes[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function searchPathFinding(
  state: PostgresSecurityState,
  routine: PostgresSourceIntentFact
): void {
  const searchPathState = String(
    routine.attributes.searchPathState ?? "not_set"
  );
  const bodyState = String(
    routine.attributes.bodyReferenceState ?? "unresolved"
  );
  if (searchPathState === "not_set" || searchPathState === "reset") {
    addPostgresFinding(state, {
      code: "PG_SECURITY_DEFINER_SEARCH_PATH_UNPROVEN",
      category: "routine_security",
      severity: "warning",
      status: "confirmed",
      reasonCode: searchPathState === "reset"
        ? "SEARCH_PATH_RESET_OR_INHERITED"
        : "SEARCH_PATH_NOT_SET",
      affected: routine,
      control: "security_definer_search_path",
      requiredCapabilities: ["routine_security", "dependency_visibility"],
      uncertainty:
        "A SECURITY DEFINER routine does not have a proven hardened search_path."
    });
    return;
  }
  if (searchPathState === "explicit_unknown") {
    degradeSecurityCoverage(state, ["routine_security"]);
    addPostgresFinding(state, {
      code: "PG_SECURITY_DEFINER_SEARCH_PATH_UNRESOLVED",
      category: "routine_security",
      severity: "warning",
      status: "unresolved",
      reasonCode: "SEARCH_PATH_UNRESOLVED",
      affected: routine,
      control: "security_definer_search_path",
      requiredCapabilities: ["routine_security"],
      uncertainty:
        "The routine has a search_path setting whose sanitized components could not be established."
    });
    return;
  }
  const path = stringArray(routine, "searchPath");
  if (path.length === 0) {
    if (bodyState !== "qualified" && bodyState !== "no_references") {
      degradeSecurityCoverage(
        state,
        ["routine_security", "dependency_visibility"]
      );
      addPostgresFinding(state, {
        code: "PG_SECURITY_DEFINER_EMPTY_PATH_UNRESOLVED_REFERENCES",
        category: "routine_security",
        severity: "warning",
        status: "unresolved",
        reasonCode: "EMPTY_PATH_WITH_UNRESOLVED_REFERENCES",
        affected: routine,
        control: "security_definer_search_path",
        requiredCapabilities: ["routine_security", "dependency_visibility"],
        uncertainty:
          "An empty search_path is not treated as hardened because required object references are not proven qualified."
      });
    }
    return;
  }
  for (const schemaName of path) {
    if (schemaName === "pg_catalog") {
      continue;
    }
    if (schemaName === "pg_temp") {
      addPostgresFinding(state, {
        code: "PG_SECURITY_DEFINER_WRITABLE_SEARCH_PATH",
        category: "routine_security",
        severity: "error",
        status: "confirmed",
        reasonCode: "TEMP_SCHEMA_IN_SEARCH_PATH",
        affected: routine,
        control: "security_definer_search_path",
        requiredCapabilities: ["routine_security"],
        uncertainty:
          "The temporary schema participates in name resolution for a privileged routine."
      });
      continue;
    }
    const schema = state.facts.find((fact) =>
      fact.kind === "schema" && fact.identity.name === schemaName
    );
    if (schema === undefined) {
      degradeSecurityCoverage(
        state,
        ["routine_security", "dependency_visibility"]
      );
      addPostgresFinding(state, {
        code: "PG_SECURITY_DEFINER_UNRESOLVED_SEARCH_SCHEMA",
        category: "routine_security",
        severity: "warning",
        status: "unresolved",
        reasonCode: "SEARCH_PATH_SCHEMA_UNRESOLVED",
        affected: routine,
        control: "security_definer_search_path",
        requiredCapabilities: ["routine_security", "dependency_visibility"],
        uncertainty:
          "A search_path schema is not present in the final source-intent snapshot."
      });
      continue;
    }
    if (schema.attributes.ownerKnown !== true) {
      degradeSecurityCoverage(
        state,
        ["routine_security", "ownership", "schema_privileges"]
      );
      addPostgresFinding(state, {
        code: "PG_SECURITY_DEFINER_SCHEMA_WRITABILITY_UNRESOLVED",
        category: "routine_security",
        severity: "warning",
        status: "unresolved",
        reasonCode: "SEARCH_PATH_SCHEMA_OWNER_UNKNOWN",
        affected: routine,
        control: "security_definer_search_path",
        requiredCapabilities: [
          "routine_security",
          "ownership",
          "schema_privileges"
        ],
        evidenceFacts: [routine, schema],
        uncertainty:
          "The search_path schema owner is unknown, so schema writability is not presented as resolved."
      });
    }
    for (const principal of ["public", "anon", "authenticated"]) {
      const create = effectiveSchemaPrivilegeFor(
        state,
        principal,
        schema,
        "CREATE"
      );
      if (create.granted) {
        addPostgresFinding(state, {
          code: "PG_SECURITY_DEFINER_WRITABLE_SEARCH_PATH",
          category: "routine_security",
          severity: "error",
          status: create.complete ? "confirmed" : "conditional",
          reasonCode: "UNTRUSTED_ROLE_CAN_CREATE_IN_SEARCH_PATH",
          affected: routine,
          principal,
          control: "security_definer_search_path",
          requiredCapabilities: [
            "routine_security",
            "schema_privileges",
            "effective_role_membership"
          ],
          evidenceFacts: [routine, schema, ...create.evidence],
          uncertainty:
            "A broad source role can create objects in a schema searched by a privileged routine."
        });
      }
    }
  }
}

export function analyzeRoutineSecurity(state: PostgresSecurityState): void {
  const routines = state.facts.filter((fact) => fact.kind === "function");
  for (const routine of routines) {
    state.routineDependencies += 1;
    if (
      state.routineDependencies > state.limits.maxRoutineDependencies
    ) {
      state.truncated = true;
      degradeSecurityCoverage(
        state,
        ["routine_security", "dependency_visibility"],
        "failed"
      );
      return;
    }
    if (!consumeSecurityWork(state, 1, ["routine_security"])) {
      return;
    }
    const bodyState = String(
      routine.attributes.bodyReferenceState ?? "unresolved"
    );
    if (["dynamic", "unsupported", "unresolved"].includes(bodyState)) {
      degradeSecurityCoverage(
        state,
        ["routine_security", "dependency_visibility"]
      );
      addPostgresFinding(state, {
        code: "PG_ROUTINE_BODY_SEMANTICS_INCOMPLETE",
        category: "routine_security",
        severity: "warning",
        status: "unresolved",
        reasonCode: bodyState === "dynamic"
          ? "DYNAMIC_SQL_BODY"
          : bodyState === "unsupported"
            ? "UNSUPPORTED_ROUTINE_LANGUAGE"
            : "ROUTINE_REFERENCES_UNRESOLVED",
        affected: routine,
        control: "routine_body_semantics",
        requiredCapabilities: ["routine_security", "dependency_visibility"],
        uncertainty:
          "Only a bounded body classification is retained; opaque routine semantics are not presented as complete."
      });
    }
    if (routine.attributes.securityDefiner === true) {
      if (routine.attributes.ownerKnown !== true) {
        degradeSecurityCoverage(state, ["routine_security", "ownership"]);
        addPostgresFinding(state, {
          code: "PG_SECURITY_DEFINER_OWNER_UNKNOWN",
          category: "routine_security",
          severity: "warning",
          status: "unresolved",
          reasonCode: "PRIVILEGED_ROUTINE_OWNER_UNKNOWN",
          affected: routine,
          control: "routine_owner",
          requiredCapabilities: ["routine_security", "ownership"],
          uncertainty:
            "The privileged execution role is not established by source intent."
        });
      }
      searchPathFinding(state, routine);
    }

    for (const principal of ["public", "anon", "authenticated"]) {
      const execute = effectivePrivilegeFor(
        state,
        principal,
        routine,
        "EXECUTE"
      );
      if (!execute.granted) {
        continue;
      }
      addPostgresFinding(state, {
        code: routine.attributes.securityDefiner === true
          ? "PG_PRIVILEGED_ROUTINE_BROAD_EXECUTE"
          : "PG_ROUTINE_BROAD_EXECUTE",
        category: "routine_execute_privileges",
        severity: routine.attributes.securityDefiner === true
          ? "error"
          : "warning",
        status: execute.complete ? "confirmed" : "conditional",
        reasonCode: principal === "public"
          ? "PUBLIC_EXECUTE"
          : "DATA_API_ROLE_EXECUTE",
        affected: routine,
        principal,
        control: principal === "public"
          ? "data_api_role.public"
          : `data_api_role.${principal}`,
        requiredCapabilities: [
          "routine_execute_privileges",
          "object_privileges",
          "effective_role_membership",
          "routine_security"
        ],
        evidenceFacts: [routine, ...execute.evidence],
        uncertainty:
          "EXECUTE is a source privilege; schema exposure and deployed API behavior remain separate controls."
      });
    }
  }
}
