import type {
  PublicReportProjectionContribution
} from "../../core/application/public-report-source.js";
import type {
  DatabaseCatalog,
  DatabaseCapabilityStatus
} from "../../core/database/database-ir.js";
import type {
  StaticSourceSecurityResult
} from "../../core/database/static-source-security.js";
import type {
  Evidence,
  ExtractorStatus
} from "../../core/domain/index.js";
import { stableId } from "../../core/infrastructure/hash.js";
import { canonicalReportJson } from
  "../../core/report/canonical-report-json.js";
import {
  projectLegacyAxes,
  sourceKindForDatabaseLayer
} from "../../core/report/legacy-report-mapping.js";
import type {
  CapabilityResult,
  ReportCapability,
  ReportDiagnostic,
  ReportEvidenceReference,
  ReportFact,
  ReportFixedReasonCode
} from "../../core/report/report-domain.js";
import type { ReportSourceKind } from
  "../../core/report/report-domain.js";
import type {
  SupabaseApplicationLinkageResult
} from "./postgresql/supabase-js-application-linkage-types.js";

export interface ReportProjectionBinding {
  readonly generationId: string;
  readonly profiles: readonly string[];
}

function reasonForStatus(
  status: DatabaseCapabilityStatus | ExtractorStatus
): ReportFixedReasonCode {
  switch (status) {
    case "supported":
      return "ANALYSIS_COMPLETE";
    case "partial":
      return "ANALYSIS_INCOMPLETE";
    case "unsupported":
    case "not_applicable":
      return "ANALYSIS_UNAVAILABLE";
    case "failed":
      return "ANALYSIS_FAILED";
  }
}

function capabilityResult(
  capabilityId: ReportCapability,
  status: DatabaseCapabilityStatus | ExtractorStatus,
  truncated = false
): CapabilityResult {
  return {
    capabilityId,
    support: status,
    coverage: truncated
      ? "truncated"
      : status === "supported"
        ? "complete"
        : status === "partial"
          ? "partial"
          : status === "failed"
            ? "failed"
            : "unknown",
    reasonCode: truncated ? "CAPABILITY_INCOMPLETE" : reasonForStatus(status),
    evidenceIds: [],
    fresh: true,
    unresolvedCount: status === "supported" ? 0 : 1,
    skippedUnknown: status === "unsupported",
    truncated
  };
}

function evidenceId(evidence: Evidence): string {
  return stableId("reportevidence", canonicalReportJson({
    extractorId: evidence.extractorId,
    extractorVersion: evidence.extractorVersion,
    location: evidence.location === undefined ? null : {
      endColumn: evidence.location.endColumn ?? null,
      endLine: evidence.location.endLine ?? null,
      path: evidence.location.path,
      startColumn: evidence.location.startColumn,
      startLine: evidence.location.startLine
    },
    profile: evidence.profile,
    revision: evidence.revision,
    validFrom: evidence.validFrom,
    validTo: evidence.validTo ?? null
  }));
}

function evidenceProjection(
  evidence: Evidence,
  binding: ReportProjectionBinding,
  underlyingSourceKind?: ReportSourceKind
): ReportEvidenceReference | undefined {
  const axes = projectLegacyAxes({
    provenance: evidence.provenance,
    confidence: evidence.confidence,
    ...(underlyingSourceKind === undefined ? {} : { underlyingSourceKind })
  });
  if (!axes.resolved) {
    return undefined;
  }
  return {
    evidenceId: evidenceId(evidence),
    sourceKind: axes.sourceKind,
    certainty: axes.certainty,
    profileIds: [evidence.profile],
    generationId: binding.generationId,
    producerId: evidence.extractorId
  };
}

const CATALOG_CAPABILITY_MAP: Readonly<Record<string, ReportCapability>> = {
  "catalog.objects": "database.object",
  "migration.parse": "database.migration_history",
  "application_query.static_targets": "database.dependencies",
  "migration.replay": "replay.schema",
  "catalog.live_introspection": "live.introspection",
  "security.grants": "security.object_privileges",
  "security.row_level": "security.row_level_security"
};

export function databaseCatalogReportContribution(
  catalog: DatabaseCatalog,
  binding: ReportProjectionBinding
): PublicReportProjectionContribution {
  const capabilityMatrix: CapabilityResult[] = [
    capabilityResult(
      "database.source_intent",
      catalog.layer === "source_intent" ? "supported" : "not_applicable"
    )
  ];
  for (const capability of catalog.capabilities) {
    const mapped = CATALOG_CAPABILITY_MAP[capability.capabilityId];
    if (mapped !== undefined) {
      capabilityMatrix.push(
        capabilityResult(mapped, capability.status)
      );
    }
  }
  const facts: ReportFact[] = [];
  const evidenceReferences: ReportEvidenceReference[] = [];
  for (const object of catalog.objects) {
    for (const evidence of object.evidence) {
      const axes = projectLegacyAxes({
        provenance: evidence.provenance,
        confidence: evidence.confidence,
        ...(evidence.provenance === "inference"
          ? { underlyingSourceKind: sourceKindForDatabaseLayer(catalog.layer) }
          : {})
      });
      const reference = evidenceProjection(
        evidence,
        binding,
        sourceKindForDatabaseLayer(catalog.layer)
      );
      if (reference !== undefined) {
        evidenceReferences.push(reference);
      }
      const id = reference?.evidenceId ??
        stableId("reportevidence", `${object.id}:unresolved`);
      facts.push({
        stableId: stableId("reportfact", canonicalReportJson({
          evidenceId: id,
          objectId: object.id
        })),
        factKind: "database_object",
        subjectId: object.id,
        sourceKind: axes.resolved
          ? axes.sourceKind
          : sourceKindForDatabaseLayer(catalog.layer),
        certainty: axes.certainty,
        profileIds: binding.profiles,
        generationId: binding.generationId,
        capabilityIds: [
          "database.object",
          ...(object.references.length === 0
            ? []
            : ["database.dependencies" as const])
        ],
        controlIds: [],
        relatedIds: object.references.map((value) =>
          stableId("reportrelated", value.targetKey)
        ),
        evidenceIds: [id],
        reasonCodes: axes.resolved
          ? ["ANALYSIS_COMPLETE"]
          : ["SOURCE_KIND_UNRESOLVED"],
        ...(axes.resolved && axes.legacyConfidence === "observed"
          ? { legacyConfidence: "observed" as const }
          : {})
      });
    }
  }
  const diagnostics: ReportDiagnostic[] = catalog.diagnostics.map(
    (diagnostic) => ({
      diagnosticId: stableId("reportdiag", canonicalReportJson({
        adapterId: diagnostic.adapterId,
        code: diagnostic.code,
        severity: diagnostic.severity
      })),
      code: "ANALYZER_DIAGNOSTIC",
      severity: diagnostic.severity,
      capabilityId: "database.source_intent",
      evidenceIds: []
    })
  );
  return {
    capabilityMatrix,
    facts,
    evidenceReferences,
    diagnostics,
    producerVersions: [{
      producerId: catalog.adapter.adapterId,
      version: catalog.adapter.adapterVersion
    }],
    analysisIds: [],
    catalogIds: [catalog.id, catalog.contentId],
    analyzedWork: catalog.objects.length + catalog.diagnostics.length
  };
}

const SECURITY_CAPABILITY_MAP: Readonly<Record<string, ReportCapability>> = {
  data_api_configuration: "database.configuration",
  exposed_schemas: "security.exposed_schemas",
  schema_privileges: "security.schema_privileges",
  object_privileges: "security.object_privileges",
  effective_role_membership: "security.role_membership",
  role_attributes: "security.role_attributes",
  ownership: "security.ownership",
  row_level_security: "security.row_level_security",
  policy_applicability: "security.policies",
  view_security: "security.view",
  routine_security: "security.routine",
  routine_execute_privileges: "security.routine_execute",
  default_privileges: "security.default_privileges",
  dependency_visibility: "database.dependencies"
};

export function staticSecurityReportContribution(
  result: StaticSourceSecurityResult,
  binding: ReportProjectionBinding
): PublicReportProjectionContribution {
  const capabilityMatrix = result.analysisCoverage.flatMap((coverage) => {
    const capabilityId = SECURITY_CAPABILITY_MAP[coverage.capabilityId];
    return capabilityId === undefined
      ? []
      : [capabilityResult(capabilityId, coverage.status, result.truncated)];
  });
  const evidenceReferences: ReportEvidenceReference[] = [];
  const facts: ReportFact[] = result.findings.map((finding) => {
    for (const evidence of finding.evidence) {
      evidenceReferences.push({
        evidenceId: evidence.sourceRef,
        sourceKind: "static",
        certainty: "confirmed",
        profileIds: binding.profiles,
        generationId: binding.generationId,
        producerId: result.identity.analyzerId
      });
    }
    const capabilities = finding.requiredCapabilities.flatMap((value) => {
      const mapped = SECURITY_CAPABILITY_MAP[value];
      return mapped === undefined ? [] : [mapped];
    });
    return {
      stableId: finding.findingId,
      factKind: "security_finding",
      subjectId: finding.affectedObjectId,
      sourceKind: "static",
      certainty: finding.status === "confirmed" ||
          finding.status === "default_deny"
        ? "confirmed"
        : finding.status === "conditional"
          ? "may"
          : "unknown",
      profileIds: binding.profiles,
      generationId: binding.generationId,
      capabilityIds: capabilities.length === 0
        ? ["database.source_intent"]
        : capabilities,
      controlIds: [stableId("reportcontrol", finding.control)],
      relatedIds: finding.principalId === undefined
        ? []
        : [finding.principalId],
      evidenceIds: finding.evidence.map((value) => value.sourceRef),
      reasonCodes: finding.status === "unresolved"
        ? ["ANALYSIS_INCOMPLETE"]
        : ["ANALYSIS_COMPLETE"]
    };
  });
  const diagnostics: ReportDiagnostic[] = result.diagnostics.map(
    (diagnostic) => ({
      diagnosticId: stableId("reportdiag", canonicalReportJson({
        analysisId: result.analysisId,
        code: diagnostic.code,
        reasonCode: diagnostic.reasonCode
      })),
      code: "ANALYZER_DIAGNOSTIC",
      severity: diagnostic.severity,
      capabilityId: "database.source_intent",
      evidenceIds: []
    })
  );
  return {
    capabilityMatrix,
    facts,
    evidenceReferences,
    diagnostics,
    producerVersions: [{
      producerId: result.identity.analyzerId,
      version: result.identity.analyzerVersion
    }],
    analysisIds: [result.analysisId],
    catalogIds: [
      result.identity.sourceSnapshotId,
      result.identity.migrationSetHash
    ],
    analyzedWork: result.analyzedWork
  };
}

function weakestStatus(
  values: readonly ExtractorStatus[]
): ExtractorStatus {
  const rank: Readonly<Record<ExtractorStatus, number>> = {
    supported: 0,
    partial: 1,
    unsupported: 2,
    failed: 3
  };
  return values.reduce<ExtractorStatus>((left, right) =>
    rank[left] >= rank[right] ? left : right, "supported");
}

export function supabaseApplicationReportContribution(
  result: SupabaseApplicationLinkageResult,
  binding: ReportProjectionBinding
): PublicReportProjectionContribution {
  const status = weakestStatus(result.coverage.map((value) => value.status));
  const capabilityMatrix = [
    capabilityResult("application.supabase_call", status, result.truncated)
  ];
  const evidenceReferences: ReportEvidenceReference[] = result.calls.map(
    (call) => ({
      evidenceId: stableId("reportevidence", canonicalReportJson({
        callId: call.callId,
        location: call.location,
        moduleId: call.moduleId
      })),
      sourceKind: "static",
      certainty: call.target.confidence,
      profileIds: [call.profileId],
      generationId: binding.generationId,
      producerId: result.identity.extractorId
    })
  );
  const facts: ReportFact[] = result.calls.map((call, index) => ({
    stableId: call.callId,
    factKind: "supabase_call",
    subjectId: call.callId,
    sourceKind: "static",
    certainty: call.target.confidence,
    profileIds: [call.profileId],
    generationId: binding.generationId,
    capabilityIds: ["application.supabase_call"],
    controlIds: [
      ...call.controls.capabilityIds.map((value) =>
        stableId("reportcontrol", value)
      ),
      ...call.controls.findingIds
    ],
    relatedIds: [
      ...call.target.candidateObjectIds,
      ...call.dependencyObjectIds
    ],
    evidenceIds: [evidenceReferences[index]?.evidenceId ??
      stableId("reportevidence", call.callId)],
    reasonCodes: call.target.confidence === "unknown"
      ? ["ANALYSIS_INCOMPLETE"]
      : ["ANALYSIS_COMPLETE"]
  }));
  const diagnostics: ReportDiagnostic[] = result.diagnostics.map(
    (diagnostic) => ({
      diagnosticId: stableId("reportdiag", canonicalReportJson({
        analysisId: result.analysisId,
        callId: diagnostic.callId ?? null,
        code: diagnostic.code,
        reasonCode: diagnostic.reasonCode
      })),
      code: "ANALYZER_DIAGNOSTIC",
      severity: diagnostic.severity,
      capabilityId: "application.supabase_call",
      ...(diagnostic.callId === undefined
        ? {}
        : { subjectId: diagnostic.callId }),
      evidenceIds: []
    })
  );
  return {
    capabilityMatrix,
    facts,
    evidenceReferences,
    diagnostics,
    producerVersions: [{
      producerId: result.identity.extractorId,
      version: result.identity.extractorVersion
    }],
    analysisIds: [result.analysisId],
    catalogIds: [
      result.identity.catalogId,
      result.identity.catalogContentId,
      result.identity.securityAnalysisId
    ],
    analyzedWork: result.analyzedWork
  };
}
