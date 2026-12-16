import type { sitePage, SiteRequest } from "../../core/application/relation-sites.js";
import type { functionPage, FunctionRequest } from "../../core/application/function-page.js";
import type { inputCoverage } from "../../core/application/input-coverage.js";
import type { projectCoverage } from "../../core/application/project-coverage.js";
import type { ChangeTestResults } from "../../core/application/change-test-results.js";
import type { atlasRuntimeIdentity } from "./runtime-identity.js";
import type {
  AnalysisScope,
  ApplicationDatabaseReferenceDiagnosticVisibility,
  CompletenessReport,
  EntityId,
  ExplainResult,
  ImpactResult,
  PublicIndexStatistics,
  PathConstraints,
  PathResult,
  SnapshotId,
  WorkspaceIdentity
} from "../../core/index.js";
import type { CalibrationStatusSummary } from "../../core/calibration/index.js";
import type { compactFileInventory, diagnoseLocators, diagnoseFiles, summarizeImpact, verifiedContextPlan } from "../../core/application/change-workflow.js";
import type { ContextCheck, compactContextFiles } from "../../core/application/verified-context.js";
import type { releaseReadiness } from "../../core/application/release-readiness.js";
import type { reviewCommits } from "../review/commit-review.js";
import type { SymbolSearch } from "../needle3/impact-symbol.js";

export const atlasToolNames = [
  "atlas_status",
  "atlas_impact",
  "atlas_explain",
  "atlas_path",
  "atlas_refresh"
] as const;

export type AtlasToolName = (typeof atlasToolNames)[number];

export interface AtlasToolError {
  readonly code:
    | "INVALID_ARGUMENT"
    | "WORKSPACE_UNAVAILABLE"
    | "WORKSPACE_NOT_AUTHORIZED"
    | "STATE_UNAVAILABLE"
    | "NOT_INDEXED"
    | "GENERATION_INCOMPATIBLE"
    | "PROJECT_LOCKED"
    | "STALE_WORKSPACE"
    | "RESULT_TOO_LARGE"
    | "GRAPH_CONFLICT"
    | "INTERNAL_ERROR";
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export type AtlasToolResult<T> =
  | { readonly ok: true; readonly data: T; readonly runtime?: ReturnType<ReturnType<typeof atlasRuntimeIdentity>> }
  | { readonly ok: false; readonly error: AtlasToolError };

export interface AtlasToolLimits {
  readonly maxPaths: number;
  readonly maxDepth: number;
  readonly maxResults: number;
  readonly maxOutputBytes: number;
}

export interface AtlasCapabilities {
  readonly apiVersion: "1";
  readonly extractorVersions: Readonly<Record<string, string>>;
  readonly transport: "stdio";
  readonly persistence: "sqlite-immutable-generations";
  readonly tools: readonly AtlasToolName[];
  readonly profiles: readonly string[];
  readonly limits: AtlasToolLimits;
  readonly hooksRequired: false;
}

export interface AtlasWorkspaceInput {
  readonly root: string;
  readonly profiles?: readonly string[] | undefined;
}

export interface AtlasStatusInput extends AtlasWorkspaceInput {
  readonly relationPage?: SiteRequest | undefined;
  readonly functionPage?: FunctionRequest | undefined;
  readonly compact?: boolean | undefined;
}

export interface AtlasStatusData {
  readonly relationSummary?: {located:number;unlocated:number};
  readonly relationPage?: ReturnType<typeof sitePage>;
  readonly functionPage?: ReturnType<typeof functionPage>;
  readonly totals?: { readonly indexedFiles: number; readonly entities: number; readonly edges: number;
    readonly parseFailures: number; readonly skippedInputs: number };
  readonly inputCoverage?: ReturnType<typeof inputCoverage>;
  readonly projectCoverage?: ReturnType<typeof projectCoverage>;
  readonly testObservations?: {readonly runs:number; readonly pairs:number};
  readonly indexed: boolean;
  readonly generationCompatibility: "not_indexed" | "compatible" | "incompatible";
  readonly snapshotId?: SnapshotId;
  readonly workspace: WorkspaceIdentity;
  readonly scope: AnalysisScope;
  readonly completeness: CompletenessReport;
  readonly statistics?: PublicIndexStatistics;
  readonly capabilities: AtlasCapabilities;
  readonly calibration?: CalibrationStatusSummary;
  readonly databaseReferenceDiagnostics?:
    ApplicationDatabaseReferenceDiagnosticVisibility;
}

export type AtlasStatusOutput = AtlasToolResult<AtlasStatusData>;

export interface AtlasImpactInput extends AtlasWorkspaceInput {
  readonly workflow?:
    | { readonly kind: "diagnose"; readonly traceSteps?: boolean | undefined; readonly cursor?: string | undefined }
    | { readonly kind: "files"; readonly cursor?: string | undefined; readonly changed?: boolean | undefined;
        readonly atGeneration?: string | undefined
        readonly compact?: boolean | undefined
        readonly inspect?: "sites" | "deep" | undefined
        readonly inspectFiles?: readonly string[] | undefined
        readonly inspectSiteOffset?: number | undefined }
    | { readonly kind: "summary"; readonly changed?: boolean | undefined; readonly intent?: "signature" | undefined;
        readonly miniMap?: boolean | "auto" | undefined; readonly mapCursor?: string | undefined;
        readonly includeTargetContext?: boolean | undefined;
        readonly includeExcerpt?: boolean | undefined; readonly plannedFiles?: readonly string[] | undefined;
        readonly baselineGeneration?: string | undefined; readonly verificationCursor?: string | undefined;
        readonly testResults?: ChangeTestResults | undefined; readonly incomingHttp?: boolean | undefined }
    | { readonly kind: "context"; readonly atGeneration?: string | undefined; readonly files?: readonly string[] | undefined;
        readonly includeSources?: boolean | undefined; readonly compact?: boolean | undefined;
        readonly forceRead?: boolean | undefined; readonly cursor?: string | undefined }
    | { readonly kind: "review" }
    | {
        readonly kind: "release";
        readonly environment: string;
        readonly deployment: string;
        readonly stages?: readonly string[] | undefined;
        readonly requirements?: readonly string[] | undefined;
        readonly evidence?: unknown;
      }
    | undefined;
  readonly needleScope?: string | undefined;
  readonly paths: readonly string[];
  readonly maxDepth?: number | undefined;
  readonly maxResults?: number | undefined;
  readonly direction?: "forward" | "reverse" | undefined;
  readonly maxNodes?: number | undefined;
  readonly maxPaths?: number | undefined;
}

export type AtlasWorkflowResult = { readonly snapshotId: SnapshotId } & (
  | { readonly workflow: "diagnose"; readonly report: ReturnType<typeof diagnoseLocators> }
  | { readonly workflow: "files"; readonly report: ReturnType<typeof diagnoseFiles> | ReturnType<typeof compactFileInventory> }
  | { readonly workflow: "summary"; readonly report: ReturnType<typeof summarizeImpact> }
  | { readonly workflow: "context"; readonly report:
      (ReturnType<typeof verifiedContextPlan>["report"] |
        (Pick<ReturnType<typeof verifiedContextPlan>["report"], "completeness" | "totalFiles" | "unselectedFiles" |
          "totalSites" | "nextCursor"> & {
          format: "compact"; files: ReturnType<typeof compactContextFiles>;
          outsideScope?: readonly string[] | undefined; filesWithoutSites?: readonly string[] | undefined;
          pageProof?: string | undefined
        })) & { storage: "available" | "unavailable" } }
  | { readonly workflow: "review"; readonly report: ReturnType<typeof reviewCommits> }
  | { readonly workflow: "release"; readonly report: ReturnType<typeof releaseReadiness> }
);

export type AtlasImpactOutput = AtlasToolResult<(ImpactResult & { readonly symbolSearch?: SymbolSearch }) | AtlasWorkflowResult>;

export interface AtlasExplainInput extends AtlasWorkspaceInput {
  readonly entityId: EntityId | string;
  readonly maxResults?: number | undefined;
}

export type AtlasExplainOutput = AtlasToolResult<ExplainResult>;

export interface AtlasPathInput extends AtlasWorkspaceInput {
  readonly from: EntityId | string;
  readonly to: EntityId | string;
  readonly maxDepth?: number | undefined;
  readonly maxResults?: number | undefined;
  readonly constraints?: PathConstraints | undefined;
}

export type AtlasPathOutput = AtlasToolResult<PathResult>;

export interface AtlasRefreshInput extends AtlasWorkspaceInput {
  readonly mode?: "incremental" | "full" | undefined;
  readonly contextCheck?: ContextCheck | undefined;
}

export interface AtlasRefreshRuntimeIdentity {
  readonly processInstanceId: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly architecture: string;
  readonly pid: number;
}

export interface AtlasRefreshProvenance {
  readonly schemaVersion: "impact-atlas.refresh-provenance.v1";
  readonly requestCorrelationId: string;
  readonly requestProcess: AtlasRefreshRuntimeIdentity;
  readonly requested: {
    readonly projectId: string | "NONE";
    readonly worktreeId: string | "NONE";
    readonly overlayId: string | "NONE";
    readonly profiles: readonly string[];
  };
  readonly mode: "incremental" | "full";
  readonly startedAt: string;
  readonly terminalAt: string;
  readonly terminalState:
    | "published"
    | "reused_current_generation"
    | "failed";
  readonly candidateGenerationId: string | "NONE";
  readonly publishedSnapshotId: string | "NONE";
  readonly publisherProcess: AtlasRefreshRuntimeIdentity | null;
  readonly currentPointerResult:
    | "published_snapshot_current"
    | "published_snapshot_superseded"
    | "not_confirmed";
  readonly failureStage:
    | "NONE"
    | "resolve_workspace"
    | "prepare_source_intent"
    | "pre_publish_revalidation"
    | "index_and_publish"
    | "post_publish_revalidation"
    | "bound_receipt";
  readonly failureCode: AtlasToolError["code"] | "NONE";
  readonly anotherPublisherWon: boolean;
  readonly superseded: boolean;
  readonly databaseSemanticIdentityVersion: string;
  readonly databaseCatalogGraphVersion: string;
}

export interface AtlasRefreshData {
  readonly inputCoverage?: ReturnType<typeof inputCoverage>;
  readonly published: true;
  readonly snapshotId: SnapshotId;
  readonly scope: AnalysisScope;
  readonly completeness: CompletenessReport;
  readonly statistics: PublicIndexStatistics;
  readonly calibration?: CalibrationStatusSummary;
  readonly databaseReferenceDiagnostics?:
    ApplicationDatabaseReferenceDiagnosticVisibility;
  readonly refreshProvenance: AtlasRefreshProvenance;
}

export type AtlasRefreshOutput = AtlasToolResult<AtlasRefreshData |
  { readonly snapshotId: SnapshotId; readonly contextCheck: { readonly acknowledged: number; readonly mapPinned?: boolean } }>;
