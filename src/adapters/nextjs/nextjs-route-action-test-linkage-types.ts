import type {
  SupabaseApplicationLinkageResult
} from "../database/postgresql/supabase-js-application-linkage-types.js";
import type {
  DatabaseWorkspaceContext
} from "../../core/database/database-ir.js";
import type {
  AnalysisProfile,
  ProjectGraph,
  SourceLocation
} from "../../core/domain/index.js";

export const NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID =
  "nextjs-route-action-test-linkage";
export const NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION = "0.5.1";

export const NEXTJS_LINKAGE_CAPABILITIES = [
  "package_version",
  "project_app_roots",
  "route_files_templates_methods_runtime",
  "server_action_directives_exports_consumers",
  "entry_point_call_paths",
  "entry_point_supabase_linkage",
  "test_file_classification",
  "direct_test_subject_linkage",
  "literal_http_route_test_linkage",
  "final_nextjs_test_summary"
] as const;

export type NextjsLinkageCapability =
  typeof NEXTJS_LINKAGE_CAPABILITIES[number];
export type NextjsCoverageStatus =
  "supported" | "partial" | "unsupported" | "failed";
export type NextjsHttpMethod =
  "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
export type NextjsRuntime = "nodejs" | "edge" | "unknown";

export interface NextjsLinkageSource {
  readonly path: string;
  /** Ephemeral source text. It must never enter the result. */
  readonly content: string;
  readonly contentHash: string;
}

export interface NextjsRouteActionTestLimits {
  readonly maxSources?: number;
  readonly maxSourceBytes?: number;
  readonly maxProjects?: number;
  readonly maxAppRoots?: number;
  readonly maxRouteFiles?: number;
  readonly maxRouteMethods?: number;
  readonly maxRouteSegments?: number;
  readonly maxTemplateBytes?: number;
  readonly maxActions?: number;
  readonly maxAliasDepth?: number;
  readonly maxCallPathDepth?: number;
  readonly maxCallPathBranches?: number;
  readonly maxTests?: number;
  readonly maxLiteralRequests?: number;
  readonly maxLinks?: number;
  readonly maxDiagnostics?: number;
  readonly maxAggregateWork?: number;
  readonly maxSerializedBytes?: number;
}

export type NextjsRouteActionTestInput = {
  readonly workspace: DatabaseWorkspaceContext;
  readonly profiles: readonly AnalysisProfile[];
  readonly sources: readonly NextjsLinkageSource[];
  readonly typescriptGraph: ProjectGraph;
  readonly limits?: NextjsRouteActionTestLimits;
} & (
  | { readonly supabaseApplication: SupabaseApplicationLinkageResult; readonly generatedAt?: string }
  | { readonly supabaseApplication?: undefined; readonly generatedAt: string }
);

export interface NextjsLinkageCoverage {
  readonly capabilityId: NextjsLinkageCapability;
  readonly status: NextjsCoverageStatus;
  readonly reasonCode: string;
}

export interface NextjsProjectFact {
  readonly projectId: string;
  readonly root: string;
  readonly packageFamily: "next";
  readonly packageMajor: number | null;
  readonly packageVersionStatus:
    "known" | "unknown" | "conflicting" | "unsupported";
  readonly appRoots: readonly string[];
  readonly routeConfigStatus: "default_only" | "unknown_config_present";
}

export interface NextjsRouteMethodFact {
  readonly entryId: string;
  readonly projectId: string;
  readonly appRoot: string;
  readonly path: string;
  readonly internalTemplate: string;
  readonly method: NextjsHttpMethod;
  readonly runtime: NextjsRuntime;
  readonly symbolName: string;
  readonly symbolPath: string;
  readonly profileIds: readonly string[];
  readonly location: SourceLocation;
  readonly sourceIntentOnly: true;
}

export interface NextjsServerActionFact {
  readonly entryId: string;
  readonly projectId: string;
  readonly path: string;
  readonly symbolName: string;
  readonly exportNames: readonly string[];
  readonly directiveScope: "file" | "function";
  readonly inline: boolean;
  readonly profileIds: readonly string[];
  readonly location: SourceLocation;
  readonly sourceIntentOnly: true;
}

export interface NextjsEntrySupabaseLink {
  readonly linkId: string;
  readonly entryId: string;
  readonly supabaseCallId: string;
  readonly databaseReferenceId?: string;
  readonly profileId: string;
  readonly callPathEntityIds: readonly string[];
  readonly callPathDepth: number;
  /** Confidence of the source call path to the query site, independently of its database target. */
  readonly pathConfidence?: "confirmed" | "may";
  /** Confidence of the application reference including its target and control evidence. */
  readonly confidence: "confirmed" | "may" | "unknown";
  readonly targetObjectId?: string;
  readonly dependencyObjectIds: readonly string[];
  readonly securityControlIds: readonly string[];
}

export interface NextjsDirectTestLink {
  readonly linkId: string;
  readonly testPath: string;
  readonly entryId: string;
  readonly kind:
    | "direct_import"
    | "direct_invocation"
    | "path_symbol"
    | "literal_request";
  readonly confidence: "confirmed" | "may";
  readonly method?: NextjsHttpMethod;
}

export interface NextjsLinkageDiagnostic {
  readonly code: string;
  readonly reasonCode: string;
  readonly severity: "info" | "warning" | "error";
  readonly capabilityId: NextjsLinkageCapability;
  readonly subjectId?: string;
}

export interface NextjsRouteActionTestResult {
  readonly formatVersion: 1;
  readonly analysisId: string;
  readonly analysisHash: string;
  readonly generatedAt: string;
  readonly sourceKind: "source_intent";
  readonly limitation:
    "Static internal route, Server Action, Supabase-path, and test-relevance evidence only; not deployment, reachability, invocation, authentication, authorization, behavioral coverage, or test sufficiency.";
  readonly identity: {
    readonly workspace: DatabaseWorkspaceContext;
    readonly typescriptGraphSnapshotId: string;
    readonly supabaseApplicationAnalysisId?: string;
    readonly extractorId: string;
    readonly extractorVersion: string;
  };
  readonly coverage: readonly NextjsLinkageCoverage[];
  readonly projects: readonly NextjsProjectFact[];
  readonly routeMethods: readonly NextjsRouteMethodFact[];
  readonly serverActions: readonly NextjsServerActionFact[];
  readonly entrySupabaseLinks: readonly NextjsEntrySupabaseLink[];
  readonly directTestLinks: readonly NextjsDirectTestLink[];
  readonly diagnostics: readonly NextjsLinkageDiagnostic[];
  readonly truncated: boolean;
  readonly analyzedWork: number;
  readonly conclusion: "no_supported_entries" | "linked" | "withheld";
}
