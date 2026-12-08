import type { ExtractorStatus } from "../domain/analysis-scope.js";
import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import type {
  DatabaseAdapterIdentity,
  DatabaseDiagnosticSeverity,
  DatabaseWorkspaceContext
} from "./database-ir.js";
import { sha256, stableId } from "../infrastructure/hash.js";

export type StaticSecurityCapabilityId = string;

export interface StaticSecurityCapabilityCoverage {
  readonly capabilityId: StaticSecurityCapabilityId;
  readonly status: ExtractorStatus;
  readonly reasonCode: string;
}

export type StaticSecurityFindingStatus =
  | "confirmed"
  | "conditional"
  | "unresolved"
  | "default_deny";

export interface StaticSecurityEvidenceReference {
  readonly factId: string;
  readonly sourceRef: string;
}

export interface StaticSecurityFindingInput {
  readonly code: string;
  readonly category: string;
  readonly severity: DatabaseDiagnosticSeverity;
  readonly status: StaticSecurityFindingStatus;
  readonly reasonCode: string;
  readonly affectedObjectId: string;
  readonly principalId?: string;
  readonly control: string;
  readonly requiredCapabilities: readonly StaticSecurityCapabilityId[];
  readonly evidence: readonly StaticSecurityEvidenceReference[];
  readonly uncertainty: string;
}

export interface StaticSecurityFinding extends StaticSecurityFindingInput {
  readonly findingId: string;
  readonly sourceIntentOnly: true;
}

export interface StaticSourceSecurityIdentity {
  readonly workspace: DatabaseWorkspaceContext;
  readonly databaseTargetId: string;
  readonly configProjectionHash: string;
  readonly migrationSetHash: string;
  readonly sourceSnapshotId: string;
  readonly adapter: DatabaseAdapterIdentity;
  readonly engineVersion: string | null;
  readonly analyzerId: string;
  readonly analyzerVersion: string;
}

export interface StaticSourceSecurityDiagnostic {
  readonly code: string;
  readonly severity: DatabaseDiagnosticSeverity;
  readonly reasonCode: string;
}

export interface StaticSourceSecuritySummary {
  readonly confirmedConcernCount: number;
  readonly conditionalConcernCount: number;
  readonly unresolvedControlCount: number;
  readonly defaultDenyCount: number;
  readonly notAnalyzedCapabilities: readonly string[];
  readonly conclusion: "no_concerns" | "withheld";
  readonly conclusionReason: string;
}

export interface StaticSourceSecurityResult {
  readonly formatVersion: 1;
  readonly analysisId: string;
  readonly analysisHash: string;
  readonly generatedAt: string;
  readonly sourceKind: "source_intent";
  readonly limitation:
    "Static source intent only; not deployed state, reachability, data visibility, exploitability, replay, live grants, or production safety.";
  readonly identity: StaticSourceSecurityIdentity;
  readonly capabilitySupport: readonly StaticSecurityCapabilityCoverage[];
  readonly upstreamCoverage: readonly StaticSecurityCapabilityCoverage[];
  readonly analysisCoverage: readonly StaticSecurityCapabilityCoverage[];
  readonly findings: readonly StaticSecurityFinding[];
  readonly diagnostics: readonly StaticSourceSecurityDiagnostic[];
  readonly summary: StaticSourceSecuritySummary;
  readonly truncated: boolean;
  readonly analyzedWork: number;
}

export interface StaticSourceSecurityResultInput {
  readonly generatedAt: string;
  readonly identity: StaticSourceSecurityIdentity;
  readonly capabilitySupport: readonly StaticSecurityCapabilityCoverage[];
  readonly upstreamCoverage: readonly StaticSecurityCapabilityCoverage[];
  readonly analysisCoverage: readonly StaticSecurityCapabilityCoverage[];
  readonly findings: readonly StaticSecurityFindingInput[];
  readonly diagnostics: readonly StaticSourceSecurityDiagnostic[];
  readonly truncated: boolean;
  readonly analyzedWork: number;
}

function findingKey(finding: StaticSecurityFindingInput): string {
  return canonicalDatabaseJson({
    affectedObjectId: finding.affectedObjectId,
    category: finding.category,
    code: finding.code,
    control: finding.control,
    principalId: finding.principalId ?? null,
    reasonCode: finding.reasonCode,
    status: finding.status
  });
}

function normalizeCoverage(
  values: readonly StaticSecurityCapabilityCoverage[]
): readonly StaticSecurityCapabilityCoverage[] {
  const sorted = values.map((value) => ({
    capabilityId: value.capabilityId,
    status: value.status,
    reasonCode: value.reasonCode
  })).sort((left, right) =>
    compareCodePoints(left.capabilityId, right.capabilityId)
  );
  for (let index = 0; index < sorted.length; index += 1) {
    const value = sorted[index];
    if (
      value === undefined ||
      value.capabilityId.length === 0 ||
      value.reasonCode.length === 0 ||
      (index > 0 &&
        sorted[index - 1]?.capabilityId === value.capabilityId)
    ) {
      throw new TypeError("Static security coverage is invalid.");
    }
  }
  return sorted;
}

function normalizeFindings(
  values: readonly StaticSecurityFindingInput[]
): readonly StaticSecurityFinding[] {
  return values.map((value) => {
    const payload = {
      ...value,
      requiredCapabilities: [...new Set(value.requiredCapabilities)]
        .sort(compareCodePoints),
      evidence: [...value.evidence].sort((left, right) =>
        compareCodePoints(
          `${left.factId}\u0000${left.sourceRef}`,
          `${right.factId}\u0000${right.sourceRef}`
        )
      ),
      sourceIntentOnly: true as const
    };
    return {
      ...payload,
      findingId: stableId("dbsecurityfinding", findingKey(payload))
    };
  }).sort((left, right) =>
    compareCodePoints(findingKey(left), findingKey(right))
  );
}

function summaryFor(
  coverage: readonly StaticSecurityCapabilityCoverage[],
  findings: readonly StaticSecurityFinding[],
  truncated: boolean
): StaticSourceSecuritySummary {
  const notAnalyzedCapabilities = coverage
    .filter((entry) => entry.status !== "supported")
    .map((entry) => entry.capabilityId)
    .sort(compareCodePoints);
  const confirmedConcernCount = findings.filter((entry) =>
    entry.status === "confirmed"
  ).length;
  const conditionalConcernCount = findings.filter((entry) =>
    entry.status === "conditional"
  ).length;
  const unresolvedControlCount = findings.filter((entry) =>
    entry.status === "unresolved"
  ).length;
  const defaultDenyCount = findings.filter((entry) =>
    entry.status === "default_deny"
  ).length;
  const noConcerns = !truncated &&
    notAnalyzedCapabilities.length === 0 &&
    findings.length === 0;
  return {
    confirmedConcernCount,
    conditionalConcernCount,
    unresolvedControlCount,
    defaultDenyCount,
    notAnalyzedCapabilities,
    conclusion: noConcerns ? "no_concerns" : "withheld",
    conclusionReason: noConcerns
      ? "All required source-security capabilities are complete and no source-intent concern was found."
      : "A concern, unresolved control, incomplete capability, or bound prevents a clean source-intent conclusion."
  };
}

export function createStaticSourceSecurityResult(
  input: StaticSourceSecurityResultInput
): StaticSourceSecurityResult {
  const capabilitySupport = normalizeCoverage(input.capabilitySupport);
  const upstreamCoverage = normalizeCoverage(input.upstreamCoverage);
  const analysisCoverage = normalizeCoverage(input.analysisCoverage);
  const findings = normalizeFindings(input.findings);
  const diagnostics = [...input.diagnostics].sort((left, right) =>
    compareCodePoints(
      `${left.code}\u0000${left.reasonCode}`,
      `${right.code}\u0000${right.reasonCode}`
    )
  );
  const summary = summaryFor(analysisCoverage, findings, input.truncated);
  const semantic: DatabaseJsonValue = {
    analysisCoverage: analysisCoverage as unknown as DatabaseJsonValue,
    analyzedWork: input.analyzedWork,
    capabilitySupport: capabilitySupport as unknown as DatabaseJsonValue,
    diagnostics: diagnostics as unknown as DatabaseJsonValue,
    findings: findings as unknown as DatabaseJsonValue,
    identity: input.identity as unknown as DatabaseJsonValue,
    sourceKind: "source_intent",
    summary: summary as unknown as DatabaseJsonValue,
    truncated: input.truncated,
    upstreamCoverage: upstreamCoverage as unknown as DatabaseJsonValue
  };
  const analysisHash = sha256(canonicalDatabaseJson({
    domain: "impact-atlas.static-source-security.v1",
    semantic
  }));
  return freezeDatabaseValue(structuredClone({
    formatVersion: 1,
    analysisId: stableId("dbsecurityanalysis", analysisHash),
    analysisHash,
    generatedAt: input.generatedAt,
    sourceKind: "source_intent",
    limitation:
      "Static source intent only; not deployed state, reachability, data visibility, exploitability, replay, live grants, or production safety.",
    identity: input.identity,
    capabilitySupport,
    upstreamCoverage,
    analysisCoverage,
    findings,
    diagnostics,
    summary,
    truncated: input.truncated,
    analyzedWork: input.analyzedWork
  } satisfies StaticSourceSecurityResult));
}
