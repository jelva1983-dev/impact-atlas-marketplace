import {
  canonicalDatabaseJson,
  type DatabaseJsonValue
} from "../../../core/database/canonical-database-json.js";
import {
  createStaticSourceSecurityResult,
  type StaticSecurityCapabilityCoverage,
  type StaticSourceSecurityResult
} from "../../../core/database/static-source-security.js";
import { stableId } from "../../../core/infrastructure/hash.js";
import { analyzeDefaultPrivileges } from
  "./postgres-default-privilege-analysis.js";
import { analyzeRlsAndPolicies } from
  "./postgres-rls-policy-analysis.js";
import { analyzeRoleAndSchemaPrivileges } from
  "./postgres-role-privilege-analysis.js";
import { analyzeRoutineSecurity } from
  "./postgres-routine-security-analysis.js";
import {
  addPostgresFinding,
  addSecurityDiagnostic,
  createPostgresSecurityState,
  degradeSecurityCoverage,
  POSTGRES_SECURITY_ANALYZER_ID,
  POSTGRES_SECURITY_ANALYZER_VERSION,
  POSTGRES_SECURITY_CAPABILITIES,
  securityCoverageResult,
  validatePostgresSecurityLimits,
  type PostgresSecurityAnalysisLimits
} from "./postgres-security-analysis-types.js";
import {
  validatePostgresSourceIntentAnalysisHandoff,
  type PostgresSourceIntentReductionResult
} from "./postgres-source-intent-reducer.js";
import { analyzeViewSecurity } from
  "./postgres-view-security-analysis.js";
import { analyzeSupabaseDataApiSecurity } from
  "./supabase-data-api-security-analysis.js";
import type { SupabaseProjectDiscovery } from
  "./supabase-project-types.js";

export type SupabaseStaticSourceSecurityAnalysis =
  StaticSourceSecurityResult;

export interface SupabaseSourceSecurityAnalysisInput {
  readonly project: SupabaseProjectDiscovery;
  readonly reduction: PostgresSourceIntentReductionResult;
  readonly limits?: PostgresSecurityAnalysisLimits;
}

export class SupabaseSourceSecurityAnalysisError extends Error {
  public readonly code:
    | "HANDOFF_REJECTED"
    | "INVALID_LIMIT"
    | "RESULT_LIMIT";

  public constructor(
    code: SupabaseSourceSecurityAnalysisError["code"],
    message: string
  ) {
    super(message);
    this.name = "SupabaseSourceSecurityAnalysisError";
    this.code = code;
  }
}

function capabilitySupport():
readonly StaticSecurityCapabilityCoverage[] {
  return POSTGRES_SECURITY_CAPABILITIES.map((capabilityId) => ({
    capabilityId,
    status: "supported",
    reasonCode: "ADAPTER_ANALYZER_IMPLEMENTED"
  }));
}

function buildResult(
  input: SupabaseSourceSecurityAnalysisInput,
  state: ReturnType<typeof createPostgresSecurityState>,
  findings = state.findings
): SupabaseStaticSourceSecurityAnalysis {
  const snapshot = input.reduction.snapshot;
  const catalog = input.reduction.catalog;
  if (
    snapshot === undefined ||
    catalog === undefined ||
    catalog.context.kind !== "workspace"
  ) {
    throw new SupabaseSourceSecurityAnalysisError(
      "HANDOFF_REJECTED",
      "Static source-security analysis requires one accepted final snapshot."
    );
  }
  return createStaticSourceSecurityResult({
    generatedAt: catalog.generatedAt,
    identity: {
      workspace: catalog.context,
      databaseTargetId: stableId("dbsecuritytarget", canonicalDatabaseJson({
        adapterId: snapshot.adapterId,
        projectRootPath: snapshot.projectRootPath
      })),
      configProjectionHash: snapshot.configProjectionHash,
      migrationSetHash: snapshot.migrationSetHash,
      sourceSnapshotId: snapshot.snapshotId,
      adapter: catalog.adapter,
      engineVersion: catalog.engine?.version ?? null,
      analyzerId: POSTGRES_SECURITY_ANALYZER_ID,
      analyzerVersion: POSTGRES_SECURITY_ANALYZER_VERSION
    },
    capabilitySupport: capabilitySupport(),
    upstreamCoverage: state.upstreamCoverage,
    analysisCoverage: securityCoverageResult(state),
    findings,
    diagnostics: state.diagnostics,
    truncated: state.truncated,
    analyzedWork: state.work
  });
}

export function analyzeSupabaseSourceSecurity(
  input: SupabaseSourceSecurityAnalysisInput
): SupabaseStaticSourceSecurityAnalysis {
  const limits = validatePostgresSecurityLimits(input.limits);
  if (limits === undefined) {
    throw new SupabaseSourceSecurityAnalysisError(
      "INVALID_LIMIT",
      "Static source-security analyzer limits are invalid."
    );
  }
  const snapshot = input.reduction.snapshot;
  const catalog = input.reduction.catalog;
  if (
    snapshot === undefined ||
    catalog === undefined ||
    input.reduction.truncated ||
    !validatePostgresSourceIntentAnalysisHandoff(
      input.project,
      snapshot,
      catalog
    )
  ) {
    throw new SupabaseSourceSecurityAnalysisError(
      "HANDOFF_REJECTED",
      "Static source-security analysis rejected a stale or inconsistent handoff."
    );
  }
  const state = createPostgresSecurityState(
    input.project,
    snapshot,
    limits
  );
  if (snapshot.facts.length > limits.maxObjects) {
    state.truncated = true;
    degradeSecurityCoverage(
      state,
      POSTGRES_SECURITY_CAPABILITIES,
      "failed"
    );
    addSecurityDiagnostic(
      state,
      "POSTGRES_SECURITY_OBJECT_LIMIT",
      "error",
      "OBJECT_LIMIT"
    );
  } else {
    analyzeRoleAndSchemaPrivileges(state);
    analyzeRlsAndPolicies(state);
    analyzeViewSecurity(state);
    analyzeRoutineSecurity(state);
    analyzeDefaultPrivileges(state);
    analyzeSupabaseDataApiSecurity(state);
  }

  const unsupported = snapshot.diagnostics.some((entry) =>
    entry.severity !== "info"
  );
  const anchor = snapshot.facts[0];
  if (unsupported && anchor !== undefined) {
    addPostgresFinding(state, {
      code: "PG_UNSUPPORTED_SECURITY_AFFECTING_STATE",
      category: "unresolved_security_semantics",
      severity: "warning",
      status: "unresolved",
      reasonCode: "UPSTREAM_SECURITY_STATE_INCOMPLETE",
      affected: anchor,
      control: "upstream_source_intent",
      requiredCapabilities: ["final_security_summary"],
      uncertainty:
        "One or more sanitized upstream diagnostics prevent a complete security summary."
    });
  }

  let result = buildResult(input, state);
  let serializedBytes = Buffer.byteLength(
    canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
    "utf8"
  );
  if (serializedBytes <= limits.maxSerializedBytes) {
    return result;
  }

  state.truncated = true;
  degradeSecurityCoverage(
    state,
    POSTGRES_SECURITY_CAPABILITIES,
    "failed"
  );
  addSecurityDiagnostic(
    state,
    "POSTGRES_SECURITY_SERIALIZED_LIMIT",
    "error",
    "SERIALIZED_RESULT_LIMIT"
  );
  const bounded = [...state.findings];
  do {
    bounded.pop();
    result = buildResult(input, state, bounded);
    serializedBytes = Buffer.byteLength(
      canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
      "utf8"
    );
  } while (
    serializedBytes > limits.maxSerializedBytes &&
    bounded.length > 0
  );
  if (serializedBytes > limits.maxSerializedBytes) {
    throw new SupabaseSourceSecurityAnalysisError(
      "RESULT_LIMIT",
      "Static source-security result cannot fit the configured safe bound."
    );
  }
  return result;
}
