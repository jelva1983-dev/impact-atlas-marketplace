import type {
  PublicReportProjectionContribution
} from "../../core/application/public-report-source.js";
import { stableId } from "../../core/infrastructure/hash.js";
import { canonicalReportJson } from
  "../../core/report/canonical-report-json.js";
import type {
  CapabilityResult,
  ReportDiagnostic,
  ReportEvidenceReference,
  ReportFact
} from "../../core/report/report-domain.js";
import type {
  NextjsCoverageStatus,
  NextjsRouteActionTestResult
} from "./nextjs-route-action-test-linkage-types.js";

export interface NextjsReportProjectionBinding {
  readonly generationId: string;
  readonly profiles: readonly string[];
}

function capabilityResult(
  capabilityId: "framework.nextjs_route" |
    "framework.nextjs_server_action" |
    "framework.entry_call_path" |
    "test.direct_relevance",
  status: NextjsCoverageStatus,
  truncated: boolean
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
    reasonCode: truncated
      ? "CAPABILITY_INCOMPLETE"
      : status === "supported"
        ? "ANALYSIS_COMPLETE"
        : status === "partial"
          ? "ANALYSIS_INCOMPLETE"
          : status === "failed"
            ? "ANALYSIS_FAILED"
            : "ANALYSIS_UNAVAILABLE",
    evidenceIds: [],
    fresh: true,
    unresolvedCount: status === "supported" ? 0 : 1,
    skippedUnknown: status === "unsupported",
    truncated
  };
}

function weakest(
  statuses: readonly NextjsCoverageStatus[]
): NextjsCoverageStatus {
  const rank: Readonly<Record<NextjsCoverageStatus, number>> = {
    supported: 0,
    partial: 1,
    unsupported: 2,
    failed: 3
  };
  return statuses.reduce<NextjsCoverageStatus>((left, right) =>
    rank[left] >= rank[right] ? left : right, "supported");
}

function statusFor(
  result: NextjsRouteActionTestResult,
  ids: readonly string[]
): NextjsCoverageStatus {
  const statuses = result.coverage
    .filter((value) => ids.includes(value.capabilityId))
    .map((value) => value.status);
  return statuses.length === 0 ? "failed" : weakest(statuses);
}

export function nextjsReportContribution(
  result: NextjsRouteActionTestResult,
  binding: NextjsReportProjectionBinding
): PublicReportProjectionContribution {
  const capabilityMatrix: CapabilityResult[] = [
    capabilityResult(
      "framework.nextjs_route",
      statusFor(result, ["route_files_templates_methods_runtime"]),
      result.truncated
    ),
    capabilityResult(
      "framework.nextjs_server_action",
      statusFor(result, [
        "server_action_directives_exports_consumers"
      ]),
      result.truncated
    ),
    capabilityResult(
      "framework.entry_call_path",
      statusFor(result, [
        "entry_point_call_paths",
        "entry_point_supabase_linkage"
      ]),
      result.truncated
    ),
    capabilityResult(
      "test.direct_relevance",
      statusFor(result, [
        "test_file_classification",
        "direct_test_subject_linkage",
        "literal_http_route_test_linkage"
      ]),
      result.truncated
    )
  ];
  const evidenceReferences: ReportEvidenceReference[] = [];
  const facts: ReportFact[] = [];
  for (const route of result.routeMethods) {
    const evidenceId = stableId("reportevidence", canonicalReportJson({
      entryId: route.entryId,
      location: route.location
    }));
    evidenceReferences.push({
      evidenceId,
      sourceKind: "static",
      certainty: "confirmed",
      profileIds: route.profileIds,
      generationId: binding.generationId,
      producerId: result.identity.extractorId
    });
    facts.push({
      stableId: route.entryId,
      factKind: "nextjs_route",
      subjectId: route.entryId,
      sourceKind: "static",
      certainty: "confirmed",
      profileIds: route.profileIds,
      generationId: binding.generationId,
      capabilityIds: ["framework.nextjs_route"],
      controlIds: [],
      relatedIds: [],
      evidenceIds: [evidenceId],
      reasonCodes: ["ANALYSIS_COMPLETE"]
    });
  }
  for (const action of result.serverActions) {
    const evidenceId = stableId("reportevidence", canonicalReportJson({
      entryId: action.entryId,
      location: action.location
    }));
    evidenceReferences.push({
      evidenceId,
      sourceKind: "static",
      certainty: "confirmed",
      profileIds: action.profileIds,
      generationId: binding.generationId,
      producerId: result.identity.extractorId
    });
    facts.push({
      stableId: action.entryId,
      factKind: "nextjs_server_action",
      subjectId: action.entryId,
      sourceKind: "static",
      certainty: "confirmed",
      profileIds: action.profileIds,
      generationId: binding.generationId,
      capabilityIds: ["framework.nextjs_server_action"],
      controlIds: [],
      relatedIds: [],
      evidenceIds: [evidenceId],
      reasonCodes: ["ANALYSIS_COMPLETE"]
    });
  }
  for (const link of result.entrySupabaseLinks) {
    const evidenceId = stableId("reportevidence", link.linkId);
    evidenceReferences.push({
      evidenceId,
      sourceKind: "static",
      certainty: link.confidence,
      profileIds: [link.profileId],
      generationId: binding.generationId,
      producerId: result.identity.extractorId
    });
    facts.push({
      stableId: link.linkId,
      factKind: "graph_entity",
      subjectId: link.entryId,
      sourceKind: "static",
      certainty: link.confidence,
      profileIds: [link.profileId],
      generationId: binding.generationId,
      capabilityIds: ["framework.entry_call_path"],
      controlIds: link.securityControlIds,
      relatedIds: [
        link.supabaseCallId,
        ...link.callPathEntityIds,
        ...link.dependencyObjectIds
      ],
      evidenceIds: [evidenceId],
      reasonCodes: link.confidence === "unknown"
        ? ["ANALYSIS_INCOMPLETE"]
        : ["ANALYSIS_COMPLETE"]
    });
  }
  for (const link of result.directTestLinks) {
    const testId = stableId("reporttest", link.testPath);
    const evidenceId = stableId("reportevidence", link.linkId);
    evidenceReferences.push({
      evidenceId,
      sourceKind: "static",
      certainty: link.confidence,
      profileIds: binding.profiles,
      generationId: binding.generationId,
      producerId: result.identity.extractorId
    });
    facts.push({
      stableId: link.linkId,
      factKind: "test_relevance",
      relevanceOnly: true,
      subjectId: testId,
      sourceKind: "static",
      certainty: link.confidence,
      profileIds: binding.profiles,
      generationId: binding.generationId,
      capabilityIds: ["test.direct_relevance"],
      controlIds: [],
      relatedIds: [link.entryId],
      evidenceIds: [evidenceId],
      reasonCodes: ["ANALYSIS_COMPLETE"]
    });
  }
  const diagnostics: ReportDiagnostic[] = result.diagnostics.map(
    (diagnostic) => ({
      diagnosticId: stableId("reportdiag", canonicalReportJson({
        analysisId: result.analysisId,
        capabilityId: diagnostic.capabilityId,
        code: diagnostic.code,
        reasonCode: diagnostic.reasonCode,
        subjectId: diagnostic.subjectId ?? null
      })),
      code: "ANALYZER_DIAGNOSTIC",
      severity: diagnostic.severity,
      capabilityId: diagnostic.capabilityId.startsWith("test_") ||
          diagnostic.capabilityId.includes("test")
        ? "test.direct_relevance"
        : diagnostic.capabilityId.startsWith("server_action")
          ? "framework.nextjs_server_action"
          : diagnostic.capabilityId.startsWith("route_")
            ? "framework.nextjs_route"
            : "framework.entry_call_path",
      ...(diagnostic.subjectId === undefined
        ? {}
        : { subjectId: diagnostic.subjectId }),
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
      result.identity.typescriptGraphSnapshotId,
      ...(result.identity.supabaseApplicationAnalysisId === undefined
        ? [] : [result.identity.supabaseApplicationAnalysisId])
    ],
    analyzedWork: result.analyzedWork
  };
}
