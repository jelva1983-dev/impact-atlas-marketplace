import type { PostgresSourceIntentFact } from
  "./postgres-source-intent-reducer.js";
import {
  addPostgresFinding,
  consumeSecurityWork,
  degradeSecurityCoverage,
  type PostgresSecurityState
} from "./postgres-security-analysis-types.js";

export interface EffectiveRoles {
  readonly roles: ReadonlySet<string>;
  readonly complete: boolean;
  readonly evidence: readonly PostgresSourceIntentFact[];
}

function stringAttribute(
  fact: PostgresSourceIntentFact,
  key: string
): string | undefined {
  const value = fact.attributes[key];
  return typeof value === "string" ? value : undefined;
}

function booleanAttribute(
  fact: PostgresSourceIntentFact | undefined,
  key: string
): boolean | undefined {
  const value = fact?.attributes[key];
  return typeof value === "boolean" ? value : undefined;
}

export function effectiveRolesFor(
  state: PostgresSecurityState,
  principal: string
): EffectiveRoles {
  const roles = new Set([principal, "public"]);
  const evidence: PostgresSourceIntentFact[] = [];
  if (principal === "public") {
    return { roles, complete: true, evidence };
  }
  let complete = true;
  const queue: { readonly role: string; readonly depth: number }[] =
    [{ role: principal, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      continue;
    }
    if (current.depth >= state.limits.maxRoleClosureDepth) {
      complete = false;
      degradeSecurityCoverage(state, ["effective_role_membership"]);
      continue;
    }
    for (const membership of state.memberships) {
      if (!consumeSecurityWork(state, 1, ["effective_role_membership"])) {
        return { roles, complete: false, evidence };
      }
      if (stringAttribute(membership, "member") !== current.role) {
        continue;
      }
      evidence.push(membership);
      const inheritedRole = stringAttribute(membership, "role");
      const memberFact = state.roles.get(current.role);
      const roleInherit = booleanAttribute(memberFact, "inherit");
      const membershipInherit =
        booleanAttribute(membership, "inheritOption");
      const major = state.project.config?.databaseMajorVersion;
      if (
        inheritedRole === undefined ||
        roleInherit === undefined ||
        major === undefined ||
        (major < 16 && membershipInherit !== undefined) ||
        (membershipInherit === false)
      ) {
        if (
          inheritedRole === undefined ||
          roleInherit === undefined ||
          major === undefined ||
          (major < 16 && membershipInherit !== undefined)
        ) {
          complete = false;
          degradeSecurityCoverage(state, ["effective_role_membership"]);
        }
        continue;
      }
      if (!roleInherit) {
        continue;
      }
      if (!roles.has(inheritedRole)) {
        roles.add(inheritedRole);
        queue.push({ role: inheritedRole, depth: current.depth + 1 });
      }
    }
  }
  return { roles, complete, evidence };
}

function sameTarget(
  grant: PostgresSourceIntentFact,
  object: PostgresSourceIntentFact
): boolean {
  const target = grant.references.find((reference) =>
    reference.relation === "grants_on"
  )?.target;
  return target !== undefined &&
    target.kind === object.kind &&
    target.name === object.identity.name &&
    target.signature === object.identity.signature &&
    target.namespace.length === object.identity.namespace.length &&
    target.namespace.every((value, index) =>
      value === object.identity.namespace[index]
    );
}

function privileges(grant: PostgresSourceIntentFact): readonly string[] {
  const value = grant.attributes.privileges;
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export interface EffectivePrivilege {
  readonly granted: boolean;
  readonly complete: boolean;
  readonly evidence: readonly PostgresSourceIntentFact[];
}

export function effectivePrivilegeFor(
  state: PostgresSecurityState,
  principal: string,
  object: PostgresSourceIntentFact,
  privilege: string
): EffectivePrivilege {
  const closure = effectiveRolesFor(state, principal);
  const evidence = [...closure.evidence];
  let granted = false;
  for (const grant of state.grants) {
    state.privilegePaths += 1;
    if (state.privilegePaths > state.limits.maxPrivilegePaths) {
      state.truncated = true;
      degradeSecurityCoverage(
        state,
        [
          "object_privileges",
          "schema_privileges",
          "effective_role_membership"
        ],
        "failed"
      );
      return { granted, complete: false, evidence };
    }
    if (!consumeSecurityWork(state, 1, ["object_privileges"])) {
      return { granted, complete: false, evidence };
    }
    const grantee = stringAttribute(grant, "grantee");
    if (
      grantee !== undefined &&
      closure.roles.has(grantee) &&
      sameTarget(grant, object) &&
      privileges(grant).includes(privilege)
    ) {
      granted = true;
      evidence.push(grant);
    }
  }
  return {
    granted,
    complete: closure.complete &&
      state.coverage.get("object_privileges") === "supported",
    evidence
  };
}

export function effectiveSchemaPrivilegeFor(
  state: PostgresSecurityState,
  principal: string,
  schema: PostgresSourceIntentFact,
  privilege: "CREATE" | "USAGE"
): EffectivePrivilege {
  const result = effectivePrivilegeFor(
    state,
    principal,
    schema,
    privilege
  );
  const versionedPublicBaseline =
    schema.attributes.baselineVersion ===
      "supabase-postgresql-source-v1" &&
    schema.identity.name === "public" &&
    (
      privilege === "USAGE" ||
      (
        privilege === "CREATE" &&
        state.project.config?.databaseMajorVersion !== undefined &&
        state.project.config.databaseMajorVersion < 15
      )
    );
  const baselineCreateVersionUnknown =
    schema.attributes.baselineVersion ===
      "supabase-postgresql-source-v1" &&
    schema.identity.name === "public" &&
    privilege === "CREATE" &&
    state.project.config?.databaseMajorVersion === undefined;
  if (baselineCreateVersionUnknown) {
    degradeSecurityCoverage(state, ["schema_privileges"]);
  }
  return {
    granted: result.granted || versionedPublicBaseline,
    evidence: versionedPublicBaseline
      ? [schema, ...result.evidence]
      : result.evidence,
    complete: result.complete &&
      !baselineCreateVersionUnknown &&
      state.coverage.get("schema_privileges") === "supported"
  };
}

export function analyzeRoleAndSchemaPrivileges(
  state: PostgresSecurityState
): void {
  if (state.roles.size > state.limits.maxRoles) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      ["role_attributes", "effective_role_membership"],
      "failed"
    );
    return;
  }
  if (state.memberships.length > state.limits.maxMemberships) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      ["effective_role_membership"],
      "failed"
    );
    return;
  }
  const exposed = new Set(
    state.project.config?.configuredApiSchemas ?? []
  );
  const schemas = state.facts.filter((fact) => fact.kind === "schema");
  if (schemas.length > state.limits.maxSchemas) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      ["schema_privileges", "exposed_schemas"],
      "failed"
    );
    return;
  }
  for (const schema of schemas) {
    if (!exposed.has(schema.identity.name)) {
      continue;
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
          code: "PG_EXPOSED_SCHEMA_CREATE_PRIVILEGE",
          category: "schema_privileges",
          severity: "warning",
          status: create.complete ? "confirmed" : "conditional",
          reasonCode: "EXPOSED_SCHEMA_CREATE_GRANTED",
          affected: schema,
          principal,
          control: principal === "public"
            ? "data_api_role.public"
            : `data_api_role.${principal}`,
          requiredCapabilities: [
            "exposed_schemas",
            "schema_privileges",
            "effective_role_membership"
          ],
          evidenceFacts: [schema, ...create.evidence],
          uncertainty: create.complete
            ? "Source facts prove this schema-level privilege path."
            : "The privilege path depends on incomplete role or grant facts."
        });
      }
    }
  }
}
