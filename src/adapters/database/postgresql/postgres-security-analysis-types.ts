import {
  canonicalDatabaseJson,
  compareCodePoints,
  type DatabaseJsonValue
} from "../../../core/database/canonical-database-json.js";
import type {
  DatabaseCoverage,
  DatabaseDiagnosticSeverity
} from "../../../core/database/database-ir.js";
import type {
  StaticSecurityCapabilityCoverage,
  StaticSecurityEvidenceReference,
  StaticSecurityFindingInput,
  StaticSecurityFindingStatus,
  StaticSourceSecurityDiagnostic
} from "../../../core/database/static-source-security.js";
import type { ExtractorStatus } from "../../../core/domain/analysis-scope.js";
import { stableId } from "../../../core/infrastructure/hash.js";
import type {
  PostgresSourceIntentFact,
  PostgresSourceIntentSnapshot
} from "./postgres-source-intent-reducer.js";
import type { SupabaseProjectDiscovery } from "./supabase-project-types.js";

export const POSTGRES_SECURITY_ANALYZER_ID =
  "postgres-source-security-analyzer";
export const POSTGRES_SECURITY_ANALYZER_VERSION = "0.2.0";

export const POSTGRES_SECURITY_CAPABILITIES = [
  "data_api_configuration",
  "default_privileges",
  "dependency_visibility",
  "effective_role_membership",
  "exposed_schemas",
  "final_security_summary",
  "object_privileges",
  "ownership",
  "policy_applicability",
  "role_attributes",
  "routine_execute_privileges",
  "routine_security",
  "row_level_security",
  "schema_privileges",
  "view_security"
] as const;

export type PostgresSecurityCapability =
  typeof POSTGRES_SECURITY_CAPABILITIES[number];

export interface PostgresSecurityAnalysisLimits {
  readonly maxSchemas?: number;
  readonly maxObjects?: number;
  readonly maxRoles?: number;
  readonly maxMemberships?: number;
  readonly maxPrivilegePaths?: number;
  readonly maxPolicies?: number;
  readonly maxViewDependencies?: number;
  readonly maxRoutineDependencies?: number;
  readonly maxDefaultPrivilegeEvaluations?: number;
  readonly maxFindings?: number;
  readonly maxDiagnostics?: number;
  readonly maxEvidenceReferences?: number;
  readonly maxAggregateWork?: number;
  readonly maxRoleClosureDepth?: number;
  readonly maxDependencyDepth?: number;
  readonly maxSerializedBytes?: number;
}

export interface ValidatedPostgresSecurityLimits {
  readonly maxSchemas: number;
  readonly maxObjects: number;
  readonly maxRoles: number;
  readonly maxMemberships: number;
  readonly maxPrivilegePaths: number;
  readonly maxPolicies: number;
  readonly maxViewDependencies: number;
  readonly maxRoutineDependencies: number;
  readonly maxDefaultPrivilegeEvaluations: number;
  readonly maxFindings: number;
  readonly maxDiagnostics: number;
  readonly maxEvidenceReferences: number;
  readonly maxAggregateWork: number;
  readonly maxRoleClosureDepth: number;
  readonly maxDependencyDepth: number;
  readonly maxSerializedBytes: number;
}

const DEFAULTS: ValidatedPostgresSecurityLimits = {
  maxSchemas: 2_000,
  maxObjects: 25_000,
  maxRoles: 10_000,
  maxMemberships: 20_000,
  maxPrivilegePaths: 50_000,
  maxPolicies: 20_000,
  maxViewDependencies: 50_000,
  maxRoutineDependencies: 50_000,
  maxDefaultPrivilegeEvaluations: 50_000,
  maxFindings: 10_000,
  maxDiagnostics: 2_000,
  maxEvidenceReferences: 16,
  maxAggregateWork: 250_000,
  maxRoleClosureDepth: 32,
  maxDependencyDepth: 32,
  maxSerializedBytes: 16 * 1024 * 1024
};

const HARD_MULTIPLIER = 4;

export function validatePostgresSecurityLimits(
  input: PostgresSecurityAnalysisLimits | undefined
): ValidatedPostgresSecurityLimits | undefined {
  const result = {} as Record<keyof ValidatedPostgresSecurityLimits, number>;
  for (const key of Object.keys(DEFAULTS) as
    (keyof ValidatedPostgresSecurityLimits)[]) {
    const fallback = DEFAULTS[key];
    const selected = input?.[key] ?? fallback;
    if (
      !Number.isSafeInteger(selected) ||
      selected <= 0 ||
      selected > fallback * HARD_MULTIPLIER
    ) {
      return undefined;
    }
    result[key] = selected;
  }
  return result as unknown as ValidatedPostgresSecurityLimits;
}

function weakest(
  left: ExtractorStatus,
  right: ExtractorStatus
): ExtractorStatus {
  const rank: Readonly<Record<ExtractorStatus, number>> = {
    supported: 0,
    partial: 1,
    unsupported: 2,
    failed: 3
  };
  return rank[left] >= rank[right] ? left : right;
}

const UPSTREAM_SUBJECTS:
Readonly<Record<PostgresSecurityCapability, readonly string[]>> = {
  data_api_configuration: [],
  exposed_schemas: ["source_intent.schemas"],
  schema_privileges: [
    "source_intent.schemas",
    "source_intent.object_privileges"
  ],
  object_privileges: ["source_intent.object_privileges"],
  effective_role_membership: [
    "source_intent.roles",
    "source_intent.role_memberships"
  ],
  role_attributes: ["source_intent.roles"],
  ownership: ["source_intent.ownership"],
  row_level_security: ["source_intent.rls"],
  policy_applicability: [
    "source_intent.policies",
    "source_intent.role_memberships"
  ],
  view_security: [
    "source_intent.views",
    "source_intent.ownership"
  ],
  routine_security: [
    "source_intent.functions",
    "source_intent.ownership"
  ],
  routine_execute_privileges: [
    "source_intent.functions",
    "source_intent.object_privileges"
  ],
  default_privileges: ["source_intent.default_privileges"],
  dependency_visibility: [
    "source_intent.views",
    "source_intent.functions",
    "source_intent.type_dependencies"
  ],
  final_security_summary: [
    "source_intent.enum_labels",
    "source_intent.migration_history",
    "source_intent.type_dependencies",
    "source_intent.types"
  ]
};

export interface PostgresSecurityState {
  readonly project: SupabaseProjectDiscovery;
  readonly snapshot: PostgresSourceIntentSnapshot;
  readonly facts: readonly PostgresSourceIntentFact[];
  readonly limits: ValidatedPostgresSecurityLimits;
  readonly coverage: Map<PostgresSecurityCapability, ExtractorStatus>;
  readonly upstreamCoverage: readonly StaticSecurityCapabilityCoverage[];
  readonly findings: StaticSecurityFindingInput[];
  readonly diagnostics: StaticSourceSecurityDiagnostic[];
  work: number;
  truncated: boolean;
  readonly roles: Map<string, PostgresSourceIntentFact>;
  readonly memberships: readonly PostgresSourceIntentFact[];
  readonly grants: readonly PostgresSourceIntentFact[];
  privilegePaths: number;
  viewDependencies: number;
  routineDependencies: number;
  defaultPrivilegeEvaluations: number;
}

export function createPostgresSecurityState(
  project: SupabaseProjectDiscovery,
  snapshot: PostgresSourceIntentSnapshot,
  limits: ValidatedPostgresSecurityLimits
): PostgresSecurityState {
  const upstream = new Map<string, ExtractorStatus>(
    snapshot.coverage.map((entry) => [entry.subject, entry.status])
  );
  const coverage = new Map<PostgresSecurityCapability, ExtractorStatus>();
  POSTGRES_SECURITY_CAPABILITIES.forEach((capabilityId) => {
    const status = UPSTREAM_SUBJECTS[capabilityId].reduce<ExtractorStatus>(
      (current, subject) =>
        weakest(current, upstream.get(subject) ?? "failed"),
      "supported" as ExtractorStatus
    );
    coverage.set(capabilityId, status);
  });
  if (project.config?.apiEnabled === undefined) {
    coverage.set("data_api_configuration", "partial");
  }
  if (project.config?.apiSchemasConfigured !== true) {
    coverage.set("exposed_schemas", "partial");
  }
  const upstreamCoverage = POSTGRES_SECURITY_CAPABILITIES.map(
    (capabilityId) => {
      const status = coverage.get(capabilityId) ?? "failed";
      return {
        capabilityId,
        status,
        reasonCode: status === "supported"
          ? "UPSTREAM_COMPLETE"
          : "UPSTREAM_INCOMPLETE"
      };
    }
  );
  const roles = new Map<string, PostgresSourceIntentFact>();
  for (const fact of snapshot.facts) {
    if (fact.kind === "role") {
      roles.set(fact.identity.name, fact);
    }
  }
  return {
    project,
    snapshot,
    facts: snapshot.facts,
    limits,
    coverage,
    upstreamCoverage,
    findings: [],
    diagnostics: [],
    work: 0,
    truncated: false,
    roles,
    memberships: snapshot.facts.filter((fact) =>
      fact.kind === "role_membership"
    ),
    grants: snapshot.facts.filter((fact) => fact.kind === "grant"),
    privilegePaths: 0,
    viewDependencies: 0,
    routineDependencies: 0,
    defaultPrivilegeEvaluations: 0
  };
}

export function degradeSecurityCoverage(
  state: PostgresSecurityState,
  capabilities: readonly PostgresSecurityCapability[],
  status: ExtractorStatus = "partial"
): void {
  for (const capability of capabilities) {
    state.coverage.set(
      capability,
      weakest(state.coverage.get(capability) ?? "failed", status)
    );
  }
}

export function securityFactId(fact: PostgresSourceIntentFact): string {
  return stableId("dbsecurityfact", canonicalDatabaseJson({
    identity: fact.identity as unknown as DatabaseJsonValue,
    kind: fact.kind
  }));
}

export function securityPrincipalId(name: string): string {
  return stableId("dbprincipal", name);
}

export function securityEvidence(
  state: PostgresSecurityState,
  facts: readonly PostgresSourceIntentFact[]
): readonly StaticSecurityEvidenceReference[] {
  const result: StaticSecurityEvidenceReference[] = [];
  for (const fact of facts) {
    for (const evidence of fact.evidence) {
      if (result.length >= state.limits.maxEvidenceReferences) {
        degradeSecurityCoverage(state, ["final_security_summary"]);
        break;
      }
      result.push({
        factId: securityFactId(fact),
        sourceRef: stableId("dbsecuritysource", canonicalDatabaseJson({
          location: evidence.location === undefined
            ? null
            : {
                endColumn: evidence.location.endColumn ?? null,
                endLine: evidence.location.endLine ?? null,
                path: evidence.location.path,
                startColumn: evidence.location.startColumn,
                startLine: evidence.location.startLine
              },
          revision: evidence.revision
        }))
      });
    }
  }
  return result.sort((left, right) =>
    compareCodePoints(
      `${left.factId}\u0000${left.sourceRef}`,
      `${right.factId}\u0000${right.sourceRef}`
    )
  );
}

export function consumeSecurityWork(
  state: PostgresSecurityState,
  amount = 1,
  capabilities: readonly PostgresSecurityCapability[] =
    POSTGRES_SECURITY_CAPABILITIES
): boolean {
  state.work += amount;
  if (state.work <= state.limits.maxAggregateWork) {
    return true;
  }
  state.truncated = true;
  degradeSecurityCoverage(state, capabilities, "failed");
  addSecurityDiagnostic(
    state,
    "POSTGRES_SECURITY_AGGREGATE_LIMIT",
    "error",
    "AGGREGATE_WORK_LIMIT"
  );
  return false;
}

export function addSecurityDiagnostic(
  state: PostgresSecurityState,
  code: string,
  severity: DatabaseDiagnosticSeverity,
  reasonCode: string
): void {
  if (state.diagnostics.length >= state.limits.maxDiagnostics) {
    state.truncated = true;
    degradeSecurityCoverage(state, ["final_security_summary"], "failed");
    return;
  }
  if (!state.diagnostics.some((entry) =>
    entry.code === code && entry.reasonCode === reasonCode
  )) {
    state.diagnostics.push({ code, severity, reasonCode });
  }
}

export interface PostgresFindingInput {
  readonly code: string;
  readonly category: string;
  readonly severity: DatabaseDiagnosticSeverity;
  readonly status: StaticSecurityFindingStatus;
  readonly reasonCode: string;
  readonly affected: PostgresSourceIntentFact;
  readonly principal?: string;
  readonly control: string;
  readonly requiredCapabilities: readonly PostgresSecurityCapability[];
  readonly evidenceFacts?: readonly PostgresSourceIntentFact[];
  readonly uncertainty: string;
}

export function addPostgresFinding(
  state: PostgresSecurityState,
  input: PostgresFindingInput
): void {
  if (!consumeSecurityWork(state, 1, input.requiredCapabilities)) {
    return;
  }
  if (state.findings.length >= state.limits.maxFindings) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      POSTGRES_SECURITY_CAPABILITIES,
      "failed"
    );
    addSecurityDiagnostic(
      state,
      "POSTGRES_SECURITY_FINDING_LIMIT",
      "error",
      "FINDING_LIMIT"
    );
    return;
  }
  const requiredCapabilitiesComplete = input.requiredCapabilities.every(
    (capability) => state.coverage.get(capability) === "supported"
  );
  state.findings.push({
    code: input.code,
    category: input.category,
    severity: input.severity,
    status: input.status === "confirmed" && !requiredCapabilitiesComplete
      ? "conditional"
      : input.status,
    reasonCode: input.reasonCode,
    affectedObjectId: securityFactId(input.affected),
    ...(input.principal === undefined
      ? {}
      : { principalId: securityPrincipalId(input.principal) }),
    control: input.control,
    requiredCapabilities: input.requiredCapabilities,
    evidence: securityEvidence(
      state,
      input.evidenceFacts ?? [input.affected]
    ),
    uncertainty: input.uncertainty
  });
}

export function securityCoverageResult(
  state: PostgresSecurityState
): readonly StaticSecurityCapabilityCoverage[] {
  if (
    state.truncated ||
    [...state.coverage.entries()].some(([capability, status]) =>
      capability !== "final_security_summary" && status !== "supported"
    )
  ) {
    degradeSecurityCoverage(state, ["final_security_summary"]);
  }
  return POSTGRES_SECURITY_CAPABILITIES.map((capabilityId) => {
    const status = state.coverage.get(capabilityId) ?? "failed";
    return {
      capabilityId,
      status,
      reasonCode: status === "supported"
        ? "ANALYSIS_COMPLETE"
        : state.truncated
          ? "ANALYSIS_TRUNCATED"
          : "ANALYSIS_INCOMPLETE"
    };
  });
}

export function sourceCoverageStatus(
  coverage: readonly DatabaseCoverage[],
  subject: string
): ExtractorStatus {
  return coverage.find((entry) => entry.subject === subject)?.status ??
    "failed";
}
