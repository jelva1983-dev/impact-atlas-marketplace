import type { PostgresSourceIntentFact } from
  "./postgres-source-intent-reducer.js";
import {
  effectivePrivilegeFor,
  effectiveSchemaPrivilegeFor
} from "./postgres-role-privilege-analysis.js";
import { evaluateRlsFor, type RlsCommand } from
  "./postgres-rls-policy-analysis.js";
import {
  addPostgresFinding,
  degradeSecurityCoverage,
  type PostgresSecurityState
} from "./postgres-security-analysis-types.js";

const RELATION_PRIVILEGES: readonly {
  readonly privilege: string;
  readonly command: RlsCommand;
}[] = [
  { privilege: "DELETE", command: "delete" },
  { privilege: "INSERT", command: "insert" },
  { privilege: "REFERENCES", command: "references" },
  { privilege: "SELECT", command: "select" },
  { privilege: "TRUNCATE", command: "truncate" },
  { privilege: "UPDATE", command: "update" }
];

function configAnchor(
  state: PostgresSecurityState
): PostgresSourceIntentFact | undefined {
  return state.facts.find((fact) => fact.kind === "schema");
}

function addConfigFinding(
  state: PostgresSecurityState,
  code: string,
  reasonCode: string,
  capability: "data_api_configuration" | "exposed_schemas"
): void {
  const anchor = configAnchor(state);
  if (anchor === undefined) {
    degradeSecurityCoverage(state, [capability, "final_security_summary"]);
    return;
  }
  addPostgresFinding(state, {
    code,
    category: capability,
    severity: "warning",
    status: "unresolved",
    reasonCode,
    affected: anchor,
    control: capability,
    requiredCapabilities: [capability],
    uncertainty:
      "The admitted configuration projection does not establish this Data API control."
  });
}

export function analyzeSupabaseDataApiSecurity(
  state: PostgresSecurityState
): void {
  const config = state.project.config;
  if (config?.apiEnabled === undefined) {
    degradeSecurityCoverage(state, ["data_api_configuration"]);
    addConfigFinding(
      state,
      "SB_DATA_API_STATE_UNRESOLVED",
      "API_ENABLED_INTENT_ABSENT",
      "data_api_configuration"
    );
  }
  if (config?.apiSchemasConfigured !== true) {
    degradeSecurityCoverage(state, ["exposed_schemas"]);
    addConfigFinding(
      state,
      "SB_EXPOSED_SCHEMAS_UNRESOLVED",
      "EXPOSED_SCHEMA_SET_ABSENT",
      "exposed_schemas"
    );
  }
  if (
    config?.apiEnabled === false ||
    config?.apiSchemasConfigured !== true
  ) {
    return;
  }
  const explicitlyExposed = new Set(config.configuredApiSchemas);
  const objects = state.facts.filter((fact) =>
    ["function", "materialized_view", "table", "view"].includes(fact.kind)
  );
  if (objects.length > state.limits.maxObjects) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      [
        "exposed_schemas",
        "object_privileges",
        "row_level_security",
        "final_security_summary"
      ],
      "failed"
    );
    return;
  }
  for (const object of objects) {
    const schemaName = object.identity.namespace[0];
    if (schemaName === undefined || !explicitlyExposed.has(schemaName)) {
      continue;
    }
    const schema = state.facts.find((fact) =>
      fact.kind === "schema" && fact.identity.name === schemaName
    );
    if (schema === undefined) {
      degradeSecurityCoverage(
        state,
        ["exposed_schemas", "schema_privileges"]
      );
      continue;
    }
    for (const principal of ["anon", "authenticated"]) {
      const usage = effectiveSchemaPrivilegeFor(
        state,
        principal,
        schema,
        "USAGE"
      );
      if (!usage.granted) {
        if (!usage.complete) {
          addPostgresFinding(state, {
            code: "SB_EXPOSED_OBJECT_SCHEMA_ACCESS_UNRESOLVED",
            category: "schema_privileges",
            severity: "warning",
            status: "unresolved",
            reasonCode: "SCHEMA_USAGE_UNRESOLVED",
            affected: object,
            principal,
            control: `data_api_role.${principal}`,
            requiredCapabilities: [
              "exposed_schemas",
              "schema_privileges",
              "effective_role_membership"
            ],
            evidenceFacts: [object, schema, ...usage.evidence],
            uncertainty:
              "The schema is explicitly exposed, but effective USAGE cannot be established."
          });
        }
        continue;
      }
      if (object.kind === "function") {
        const execute = effectivePrivilegeFor(
          state,
          principal,
          object,
          "EXECUTE"
        );
        if (execute.granted) {
          const complete = config.apiEnabled === true &&
            usage.complete && execute.complete;
          addPostgresFinding(state, {
            code: "SB_DATA_API_ROUTINE_EXECUTE_PATH",
            category: "data_api_routine_path",
            severity: object.attributes.securityDefiner === true
              ? "error"
              : "warning",
            status: complete ? "confirmed" : "conditional",
            reasonCode: object.attributes.securityDefiner === true
              ? "EXPOSED_PRIVILEGED_ROUTINE_EXECUTE"
              : "EXPOSED_ROUTINE_EXECUTE",
            affected: object,
            principal,
            control: `data_api_role.${principal}`,
            requiredCapabilities: [
              "data_api_configuration",
              "exposed_schemas",
              "schema_privileges",
              "routine_execute_privileges",
              "routine_security"
            ],
            evidenceFacts: [
              object,
              schema,
              ...usage.evidence,
              ...execute.evidence
            ],
            uncertainty:
              "This proves only a static configuration and privilege path; actual API reachability is not inspected."
          });
        }
        continue;
      }
      const candidates = object.kind === "table"
        ? RELATION_PRIVILEGES
        : RELATION_PRIVILEGES.filter((entry) =>
            entry.privilege === "SELECT"
          );
      for (const candidate of candidates) {
        const privilege = effectivePrivilegeFor(
          state,
          principal,
          object,
          candidate.privilege
        );
        if (!privilege.granted) {
          continue;
        }
        const rls = object.kind === "table"
          ? evaluateRlsFor(state, principal, object, candidate.command)
          : {
              result: "not_applicable" as const,
              complete: state.coverage.get("view_security") === "supported",
              evidence: [object]
            };
        if (
          rls.result !== "disabled" &&
          rls.result !== "bypass" &&
          rls.result !== "not_applicable"
        ) {
          continue;
        }
        const complete = config.apiEnabled === true &&
          usage.complete &&
          privilege.complete &&
          rls.complete &&
          state.coverage.get("data_api_configuration") === "supported" &&
          state.coverage.get("exposed_schemas") === "supported";
        addPostgresFinding(state, {
          code: candidate.command === "truncate" ||
              candidate.command === "references"
            ? "SB_DATA_API_NON_RLS_RELATION_PRIVILEGE"
            : rls.result === "bypass"
              ? "SB_DATA_API_RELATION_RLS_BYPASS_PATH"
              : object.kind === "table"
                ? "SB_DATA_API_RELATION_RLS_DISABLED"
                : "SB_DATA_API_VIEW_ACCESS_PATH",
          category: "data_api_relation_path",
          severity: rls.result === "bypass" ? "error" : "warning",
          status: complete ? "confirmed" : "conditional",
          reasonCode: candidate.command === "truncate" ||
              candidate.command === "references"
            ? "PRIVILEGE_NOT_CONTROLLED_BY_RLS"
            : rls.result === "bypass"
              ? "KNOWN_RLS_BYPASS_PATH"
              : object.kind === "table"
                ? "EXPOSED_RELATION_PRIVILEGE_WITH_RLS_DISABLED"
                : "EXPOSED_VIEW_PRIVILEGE_PATH",
          affected: object,
          principal,
          control: `data_api_role.${principal}`,
          requiredCapabilities: [
            "data_api_configuration",
            "exposed_schemas",
            "schema_privileges",
            "object_privileges",
            object.kind === "table"
              ? "row_level_security"
              : "view_security"
          ],
          evidenceFacts: [
            object,
            schema,
            ...usage.evidence,
            ...privilege.evidence,
            ...rls.evidence
          ],
          uncertainty:
            "A complete static path is still source intent only and does not prove deployed reachability, data visibility, or exploitability."
        });
      }
    }
  }
}
