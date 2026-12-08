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

function dependencyFacts(
  state: PostgresSecurityState,
  view: PostgresSourceIntentFact
): readonly PostgresSourceIntentFact[] {
  const result: PostgresSourceIntentFact[] = [];
  for (const reference of view.references) {
    if (reference.relation !== "depends_on") {
      continue;
    }
    const target = state.facts.find((fact) =>
      fact.kind === reference.target.kind &&
      fact.identity.name === reference.target.name &&
      fact.identity.namespace.length === reference.target.namespace.length &&
      fact.identity.namespace.every((value, index) =>
        value === reference.target.namespace[index]
      )
    );
    if (target !== undefined) {
      result.push(target);
    }
  }
  return result;
}

export function analyzeViewSecurity(state: PostgresSecurityState): void {
  const views = state.facts.filter((fact) =>
    fact.kind === "view" || fact.kind === "materialized_view"
  );
  const major = state.project.config?.databaseMajorVersion;
  for (const view of views) {
    if (!consumeSecurityWork(state, 1, ["view_security"])) {
      return;
    }
    const dependencyState = view.attributes.dependencyState;
    const dependencies = dependencyFacts(state, view);
    state.viewDependencies += dependencies.length;
    if (state.viewDependencies > state.limits.maxViewDependencies) {
      state.truncated = true;
      degradeSecurityCoverage(
        state,
        ["dependency_visibility", "view_security"],
        "failed"
      );
      return;
    }
    if (dependencyState === "complete") {
      if (
        dependencies.length > state.limits.maxViewDependencies ||
        dependencies.length !== view.references.filter((reference) =>
          reference.relation === "depends_on"
        ).length
      ) {
        degradeSecurityCoverage(
          state,
          ["dependency_visibility", "view_security"]
        );
      }
    } else if (dependencyState !== "none") {
      degradeSecurityCoverage(
        state,
        ["dependency_visibility", "view_security"]
      );
      addPostgresFinding(state, {
        code: "PG_VIEW_DEPENDENCY_VISIBILITY_INCOMPLETE",
        category: "view_security",
        severity: "warning",
        status: "unresolved",
        reasonCode: "VIEW_DEPENDENCIES_INCOMPLETE",
        affected: view,
        control: "view_dependencies",
        requiredCapabilities: ["dependency_visibility", "view_security"],
        uncertainty:
          "Underlying relation dependencies are not fully proven by sanitized parser facts."
      });
    }

    if (view.attributes.securityInvoker === true) {
      if (major === undefined) {
        degradeSecurityCoverage(state, ["view_security"]);
        addPostgresFinding(state, {
          code: "PG_VIEW_SECURITY_VERSION_UNKNOWN",
          category: "view_security",
          severity: "warning",
          status: "unresolved",
          reasonCode: "POSTGRES_VERSION_UNKNOWN",
          affected: view,
          control: "security_invoker",
          requiredCapabilities: ["view_security"],
          uncertainty:
            "The PostgreSQL major version is absent, so security_invoker semantics are not asserted."
        });
      } else if (major < 15) {
        degradeSecurityCoverage(state, ["view_security"], "unsupported");
        addPostgresFinding(state, {
          code: "PG_VIEW_SECURITY_INVOKER_UNSUPPORTED_VERSION",
          category: "view_security",
          severity: "error",
          status: "unresolved",
          reasonCode: "SECURITY_INVOKER_REQUIRES_POSTGRES_15",
          affected: view,
          control: "security_invoker",
          requiredCapabilities: ["view_security"],
          uncertainty:
            "The declared PostgreSQL version does not support the modeled view option."
        });
      }
      continue;
    }

    const rlsDependencies = dependencies.filter((fact) =>
      fact.kind === "table" && fact.attributes.rowLevelSecurity === true
    );
    if (rlsDependencies.length > 0) {
      const ownerKnown = view.attributes.ownerKnown === true;
      if (!ownerKnown) {
        degradeSecurityCoverage(state, ["view_security", "ownership"]);
      }
      addPostgresFinding(state, {
        code: "PG_OWNER_CONTEXT_VIEW_OVER_RLS",
        category: "view_security",
        severity: "warning",
        status: ownerKnown ? "confirmed" : "conditional",
        reasonCode: "VIEW_USES_OWNER_CONTEXT",
        affected: view,
        control: "view_owner_context",
        requiredCapabilities: [
          "view_security",
          "dependency_visibility",
          "ownership",
          "row_level_security"
        ],
        evidenceFacts: [view, ...rlsDependencies],
        uncertainty: ownerKnown
          ? "The default view execution context may use the view owner's privileges over an RLS relation."
          : "The view is owner-context by default, but its owner is unresolved."
      });
    }

    const schema = state.facts.find((fact) =>
      fact.kind === "schema" &&
      fact.identity.name === view.identity.namespace[0]
    );
    if (
      schema !== undefined &&
      state.project.config?.configuredApiSchemas.includes(
        schema.identity.name
      )
    ) {
      for (const principal of ["public", "anon", "authenticated"]) {
        const usage = effectiveSchemaPrivilegeFor(
          state,
          principal,
          schema,
          "USAGE"
        );
        const select = effectivePrivilegeFor(
          state,
          principal,
          view,
          "SELECT"
        );
        if (usage.granted && select.granted) {
          addPostgresFinding(state, {
            code: "PG_EXPOSED_VIEW_BROAD_SELECT",
            category: "view_security",
            severity: "warning",
            status: usage.complete && select.complete
              ? "confirmed"
              : "conditional",
            reasonCode: "EXPOSED_VIEW_SELECT_PATH",
            affected: view,
            principal,
            control: principal === "public"
              ? "data_api_role.public"
              : `data_api_role.${principal}`,
            requiredCapabilities: [
              "exposed_schemas",
              "schema_privileges",
              "object_privileges",
              "view_security"
            ],
            evidenceFacts: [
              view,
              schema,
              ...usage.evidence,
              ...select.evidence
            ],
            uncertainty:
              "This is a source-intent view privilege path, not proof of deployed API reachability."
          });
        }
      }
    }
  }
}
