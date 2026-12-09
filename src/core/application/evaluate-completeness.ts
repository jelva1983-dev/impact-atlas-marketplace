import type {
  AnalysisScope,
  ExtractorCoverage
} from "../domain/analysis-scope.js";
import type {
  CompletenessReason,
  CompletenessReport
} from "../domain/impact-result.js";

function extractorReason(
  extractor: ExtractorCoverage
): CompletenessReason | undefined {
  if (extractor.status === "partial") {
    return {
      code: "EXTRACTOR_PARTIAL",
      message: extractor.detail ?? "Extractor coverage is partial.",
      subject: extractor.subject
    };
  }

  if (extractor.status === "unsupported" || extractor.status === "failed") {
    return {
      code: "EXTRACTOR_UNAVAILABLE",
      message:
        extractor.detail ??
        `Extractor is ${extractor.status} for ${extractor.subject}.`,
      subject: extractor.subject
    };
  }

  return undefined;
}

export function evaluateCompleteness(
  scope: AnalysisScope
): CompletenessReport {
  const blockingReasons: CompletenessReason[] = [];
  const advisoryReasons: CompletenessReason[] = [];

  if (
    scope.projectId.trim() === "" ||
    scope.revision.trim() === "" ||
    scope.worktreeId.trim() === "" ||
    scope.analysisContextId?.trim() === "" ||
    scope.overlayId.trim() === "" ||
    scope.stagedOverlayId.trim() === "" ||
    scope.unstagedOverlayId.trim() === ""
  ) {
    blockingReasons.push({
      code: "MISSING_IDENTITY",
      message:
        "Project, revision, worktree, analysis context and overlay identities are required."
    });
  }

  if (scope.profiles.length === 0) {
    blockingReasons.push({
      code: "MISSING_PROFILE",
      message: "At least one build or runtime profile is required."
    });
  }

  if (scope.overlayFreshness !== "fresh") {
    blockingReasons.push({
      code: "OVERLAY_NOT_FRESH",
      message: `Worktree overlay is ${scope.overlayFreshness}.`
    });
  }

  for (const extractor of scope.extractors) {
    const reason = extractorReason(extractor);
    if (reason !== undefined) {
      blockingReasons.push(reason);
    }
  }

  for (const failure of scope.parseFailures) {
    blockingReasons.push({
      code: "PARSE_FAILURE",
      message: failure.message,
      subject: failure.path
    });
  }

  for (const skipped of scope.skippedInputs) {
    const reason: CompletenessReason = {
      code: "SKIPPED_UNKNOWN_IMPACT",
      message: skipped.reason,
      subject: skipped.path
    };

    if (skipped.impact === "unknown_impact") {
      blockingReasons.push(reason);
    } else {
      advisoryReasons.push(reason);
    }
  }

  if (scope.unknownRelations > 0) {
    blockingReasons.push({
      code: "UNKNOWN_RELATION",
      message: `${scope.unknownRelations} relation(s) remain unresolved.`
    });
  }

  if (scope.staleEvidence > 0) {
    blockingReasons.push({
      code: "STALE_EVIDENCE",
      message: `${scope.staleEvidence} evidence record(s) are stale.`
    });
  }

  if (scope.truncated) {
    blockingReasons.push({
      code: "TRUNCATED",
      message: "Input analysis or this query reached a configured limit. Check the query's traversal bounds to distinguish them."
    });
  }

  const complete = blockingReasons.length === 0;

  return {
    state: complete ? "complete" : "incomplete",
    verdict: complete ? "safe_to_scope" : "incomplete",
    blockingReasons,
    advisoryReasons
  };
}
