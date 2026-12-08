import type {
  DatabaseCatalog,
  DatabaseWorkspaceContext
} from "../../../core/database/database-ir.js";
import type { StaticSourceSecurityResult } from
  "../../../core/database/static-source-security.js";
import type {
  AnalysisProfile,
  SourceLocation
} from "../../../core/domain/index.js";
import type { TypeScriptExternalCallTarget } from "../../../core/extraction/typescript-extractor.js";

export const SUPABASE_JS_APPLICATION_LINKAGE_ID =
  "supabase-js-application-linkage";
export const SUPABASE_JS_APPLICATION_LINKAGE_VERSION = "0.14.4";

export const SUPABASE_JS_APPLICATION_CAPABILITIES = [
  "package_detection",
  "package_version",
  "factory_provenance",
  "wrapper_propagation",
  "runtime_surface",
  "credential_classification",
  "authentication_evidence",
  "relation_target_resolution",
  "schema_resolution",
  "operation_classification",
  "nested_select_dependencies",
  "rpc_resolution",
  "auth_sensitive_calls",
  "catalog_linkage",
  "security_control_linkage",
  "final_application_linkage_summary"
] as const;

export type SupabaseApplicationCapability =
  typeof SUPABASE_JS_APPLICATION_CAPABILITIES[number];
export type SupabaseRuntimeSurface =
  | "browser"
  | "server"
  | "edge"
  | "shared_or_isomorphic"
  | "unknown";
export type SupabaseCredentialClass =
  | "publishable_or_legacy_anon"
  | "secret_or_legacy_service_role"
  | "explicit_access_token_source"
  | "custom_or_unknown"
  | "unresolved";
export type SupabaseAuthEvidence =
  | "none"
  | "session_capable"
  | "user_verification_requested"
  | "session_storage_read"
  | "explicit_access_token_configured"
  | "auth_admin_operation"
  | "unknown";
export type SupabaseDerivedContext =
  | "browser"
  | "browser_user_verification_requested"
  | "server_session_capable"
  | "server_access_token_source"
  | "server_public"
  | "server_admin_source"
  | "edge_session_capable"
  | "edge_access_token_source"
  | "edge_admin_source"
  | "unknown";
export type SupabasePackageFamily =
  | "@supabase/supabase-js"
  | "@supabase/ssr"
  | "@supabase/auth-helpers-nextjs";
export type SupabaseClientPackageFamily =
  | SupabasePackageFamily
  | "multiple_recognized_supabase_families";
export type SupabaseApplicationOperation =
  | "read"
  | "insert"
  | "update"
  | "delete"
  | "execute"
  | "auth_sensitive";
export type SupabaseApplicationDatabaseReferenceTerminalState =
  | "LINKED"
  | "STATIC_UNRESOLVED"
  | "EXPLICIT_DYNAMIC_UNSUPPORTED"
  | "EXCLUDED_WITH_REASON";

export interface SupabaseApplicationSource {
  readonly path: string;
  /** Ephemeral source handoff. It must never enter the result. */
  readonly content: string;
  readonly contentHash: string;
}

export interface SupabaseApplicationModuleResolution {
  readonly containingPath: string;
  readonly moduleSpecifier: string;
  readonly workspacePath: string;
}

export interface SupabaseApplicationLinkageLimits {
  readonly maxPackages?: number;
  readonly maxFactories?: number;
  readonly maxWrappers?: number;
  readonly maxWrapperDepth?: number;
  readonly maxClients?: number;
  readonly maxAliases?: number;
  readonly maxCalls?: number;
  readonly maxDatabaseReferences?: number;
  readonly maxChainLength?: number;
  readonly maxTargets?: number;
  readonly maxSelectBytes?: number;
  readonly maxSelectTokens?: number;
  readonly maxSelectDepth?: number;
  readonly maxSelectRelations?: number;
  readonly maxRpcCandidates?: number;
  readonly maxEvidence?: number;
  readonly maxDiagnostics?: number;
  readonly maxLinks?: number;
  readonly maxSerializedBytes?: number;
  readonly maxAggregateWork?: number;
}

export interface SupabaseApplicationLinkageInput {
  readonly workspace: DatabaseWorkspaceContext;
  readonly profiles: readonly AnalysisProfile[];
  readonly sources: readonly SupabaseApplicationSource[];
  readonly moduleResolutions?: readonly SupabaseApplicationModuleResolution[];
  readonly generatedColumnContracts?: readonly {
    readonly schema: string;
    readonly table: string;
    readonly columns: readonly string[];
  }[];
  readonly catalog: DatabaseCatalog;
  readonly securityAnalysis: StaticSourceSecurityResult;
  readonly onExternalCallTarget?: (target: TypeScriptExternalCallTarget) => void;
  readonly limits?: SupabaseApplicationLinkageLimits;
}

export interface SupabaseApplicationCoverage {
  readonly capabilityId: SupabaseApplicationCapability;
  readonly status: "supported" | "partial" | "unsupported" | "failed";
  readonly reasonCode: string;
}

export interface SupabaseClientFact {
  readonly clientId: string;
  readonly moduleId: string;
  readonly symbolId: string;
  readonly profileId: string;
  readonly packageFamily: SupabaseClientPackageFamily;
  readonly packageMajor: number | null;
  readonly packageVersionStatus: "known" | "unknown" | "conflicting";
  readonly factory: string;
  readonly legacy: boolean;
  readonly wrapperDepth: number;
  readonly wrapperChain: readonly string[];
  readonly runtimeSurface: SupabaseRuntimeSurface;
  readonly credentialClass: SupabaseCredentialClass;
  readonly authenticationEvidence: SupabaseAuthEvidence;
  readonly derivedContext: SupabaseDerivedContext;
  readonly defaultSchema: string | null;
  readonly complete: boolean;
}

export interface SupabaseApplicationTarget {
  readonly objectId?: string;
  readonly candidateObjectIds: readonly string[];
  readonly objectKind?: string;
  readonly schemaId?: string;
  readonly relationId?: string;
  readonly routineId?: string;
  readonly confidence: "confirmed" | "may" | "unknown";
}

export interface SupabaseSecurityControlReference {
  readonly securityAnalysisId: string;
  readonly capabilityIds: readonly string[];
  readonly findingIds: readonly string[];
  readonly complete: boolean;
}

export interface SupabaseApplicationCallFact {
  readonly callId: string;
  readonly clientId: string;
  readonly moduleId: string;
  readonly path: string;
  readonly ownerSymbolId?: string;
  readonly profileId: string;
  readonly apiName: string;
  readonly operation: SupabaseApplicationOperation;
  readonly readBack: boolean;
  readonly authEvidence: SupabaseAuthEvidence;
  readonly derivedContext: SupabaseDerivedContext;
  readonly location: SourceLocation;
  readonly target: SupabaseApplicationTarget;
  readonly dependencyObjectIds: readonly string[];
  readonly controls: SupabaseSecurityControlReference;
  readonly sourceIntentOnly: true;
  readonly databaseReferenceId?: string;
}

export interface SupabaseApplicationDatabaseReferenceFact {
  readonly referenceId: string;
  readonly callerWitness?: SourceLocation;
  readonly clientId: string;
  readonly moduleId: string;
  readonly path: string;
  readonly ownerSymbolId?: string;
  readonly profileId: string;
  readonly apiName: "from" | "rpc";
  readonly operation: SupabaseApplicationOperation | "references";
  readonly targetKind: "relation" | "routine";
  readonly schema?: string;
  readonly explicitSchema?: string;
  readonly name?: string;
  readonly observedArgumentCount?: number;
  readonly argumentShape?: "absent" | "static_object" | "dynamic";
  readonly argumentNames?: readonly string[];
  readonly argumentValueKinds?: readonly string[];
  readonly fieldNames?: readonly string[];
  readonly location: SourceLocation;
  readonly target: SupabaseApplicationTarget;
  readonly terminalState: SupabaseApplicationDatabaseReferenceTerminalState;
  readonly exclusionReason?: string;
  readonly sourceIntentOnly: true;
}

export interface SupabaseApplicationDiagnostic {
  readonly code: string;
  readonly reasonCode: string;
  readonly severity: "info" | "warning" | "error";
  readonly callId?: string;
}

export interface SupabaseApplicationLinkageResult {
  readonly formatVersion: 1;
  readonly analysisId: string;
  readonly analysisHash: string;
  readonly generatedAt: string;
  readonly sourceKind: "source_intent";
  readonly limitation:
    "Static application source intent only; not runtime authentication, deployed credentials, request execution, RLS authorization, reachability, or production access.";
  readonly identity: {
    readonly workspace: DatabaseWorkspaceContext;
    readonly catalogId: string;
    readonly catalogContentId: string;
    readonly securityAnalysisId: string;
    readonly extractorId: string;
    readonly extractorVersion: string;
  };
  readonly coverage: readonly SupabaseApplicationCoverage[];
  readonly clients: readonly SupabaseClientFact[];
  readonly databaseReferences:
    readonly SupabaseApplicationDatabaseReferenceFact[];
  readonly calls: readonly SupabaseApplicationCallFact[];
  readonly diagnostics: readonly SupabaseApplicationDiagnostic[];
  readonly truncated: boolean;
  readonly analyzedWork: number;
  readonly conclusion: "no_supported_calls" | "linked" | "withheld";
}
