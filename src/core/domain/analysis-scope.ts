export type ExtractorStatus =
  | "supported"
  | "partial"
  | "unsupported"
  | "failed";

export type OverlayFreshness = "fresh" | "stale" | "unknown";

export interface ExtractorCoverage {
  readonly extractorId: string;
  readonly extractorVersion: string;
  readonly semanticIdentity?: string;
  readonly compilerLibraryVersion?: string;
  readonly subject: string;
  readonly status: ExtractorStatus;
  readonly detail?: string;
}

export interface ParseFailure {
  readonly path: string;
  readonly extractorId: string;
  readonly message: string;
  readonly line?: number;
  readonly endLine?: number;
  readonly code?: string;
  readonly hint?: string;
  readonly candidatePath?: string;
  readonly candidateLine?: number;
}

export interface SkippedInput {
  readonly path: string;
  readonly reason: string;
  readonly impact: "safe_exclusion" | "unknown_impact";
}

export interface AnalysisScope {
  readonly projectId: string;
  readonly revision: string;
  readonly worktreeId: string;
  readonly analysisContextId?: string;
  readonly postgresBaselineId?: string;
  readonly overlayId: string;
  readonly stagedOverlayId: string;
  readonly unstagedOverlayId: string;
  readonly overlayFreshness: OverlayFreshness;
  readonly profiles: readonly string[];
  readonly extractors: readonly ExtractorCoverage[];
  readonly parseFailures: readonly ParseFailure[];
  readonly skippedInputs: readonly SkippedInput[];
  readonly unknownRelations: number;
  readonly staleEvidence: number;
  readonly truncated: boolean;
  readonly generatedAt: string;
}
