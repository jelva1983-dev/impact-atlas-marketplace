import {
  existsSync,
  linkSync,
  lstatSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type {
  RefreshDiagnosticPhase,
  RefreshFailureObserver,
  RefreshFailureOperationContext,
  RefreshFailureStateUpdate,
  RefreshGenerationState,
  RefreshPublishState,
  RefreshTransactionState
} from "../../core/application/refresh-failure-observer.js";

export const REFRESH_FAILURE_JOURNAL_SCHEMA_VERSION =
  "impact-atlas.refresh-failure-journal.v4" as const;

export const REFRESH_FAILURE_JOURNAL_BOUNDS = Object.freeze({
  maxRecordBytes: 64 * 1024,
  maxSafeMessageBytes: 2 * 1024,
  maxStackFrames: 32,
  maxStackFrameBytes: 1_024,
  maxCauseDepth: 4,
  maxAggregateErrors: 8,
  maxStructuralCounterEntries: 64,
  maxCounterNameBytes: 128,
  maxSubphaseBytes: 256,
  maxPathBytes: 4_096
});

export type PersistedStringFieldClassification =
  | "CLOSED_CODE_OWNED_ENUM"
  | "STATIC_CATEGORY_MESSAGE"
  | "NUMERIC_VALUE"
  | "DIGEST"
  | "BOUNDED_STRUCTURAL_VALUE_WITH_PROVEN_CLOSED_DOMAIN"
  | "UNSAFE_ARBITRARY_STRING";

export const REFRESH_FAILURE_JOURNAL_STRING_FIELD_INVENTORY = Object.freeze([
  { path: "schemaVersion", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "timestamp", classification: "BOUNDED_STRUCTURAL_VALUE_WITH_PROVEN_CLOSED_DOMAIN" },
  { path: "terminalAt", classification: "BOUNDED_STRUCTURAL_VALUE_WITH_PROVEN_CLOSED_DOMAIN" },
  { path: "startedAt", classification: "BOUNDED_STRUCTURAL_VALUE_WITH_PROVEN_CLOSED_DOMAIN" },
  { path: "operation", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "phase", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "subphase", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "lastSuccessfulPhase", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "failedPhase", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "exceptionName", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "messageCategory", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "safeExceptionMessage", classification: "STATIC_CATEGORY_MESSAGE" },
  { path: "safeStack", classification: "BOUNDED_STRUCTURAL_VALUE_WITH_PROVEN_CLOSED_DOMAIN" },
  { path: "causeChain[]|aggregateErrors[].exceptionName", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "causeChain[]|aggregateErrors[].messageCategory", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "causeChain[]|aggregateErrors[].safeExceptionMessage", classification: "STATIC_CATEGORY_MESSAGE" },
  { path: "causeChain[]|aggregateErrors[].*Code<string>", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "causeChain[]|aggregateErrors[].*Code<number>", classification: "NUMERIC_VALUE" },
  { path: "nodeErrorCode", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "sqliteCode", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "sqliteExtendedCode", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "*ErrorCode<number>", classification: "NUMERIC_VALUE" },
  { path: "generationId", classification: "DIGEST" },
  { path: "requestCorrelationId", classification: "DIGEST" },
  { path: "requestProcessId", classification: "DIGEST" },
  { path: "publishedSnapshotId", classification: "DIGEST" },
  { path: "publisherProcessId", classification: "DIGEST" },
  { path: "projectId", classification: "DIGEST" },
  { path: "worktreeId", classification: "DIGEST" },
  { path: "overlayId", classification: "DIGEST" },
  { path: "profileId", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "transactionState", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "generationState", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "publishState", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "currentPointerResult", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "failureStage", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "failureCode", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "terminalState", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "currentInputDigest", classification: "DIGEST" },
  { path: "lastSuccessfulInputDigest", classification: "DIGEST" },
  { path: "operationKind", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "objectKind", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "relationKind", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "payloadSizeCounters.<key>", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "configuredHardBounds.<key>", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "batchOrdinal|processed*Count|cacheRowsWritten", classification: "NUMERIC_VALUE" },
  { path: "payloadSizeCounters.<value>", classification: "NUMERIC_VALUE" },
  { path: "configuredHardBounds.<value>", classification: "NUMERIC_VALUE" },
  { path: "runtimeIdentity.nodeVersion", classification: "BOUNDED_STRUCTURAL_VALUE_WITH_PROVEN_CLOSED_DOMAIN" },
  { path: "runtimeIdentity.platform", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "runtimeIdentity.architecture", classification: "CLOSED_CODE_OWNED_ENUM" },
  { path: "runtimeIdentity.pid", classification: "NUMERIC_VALUE" },
  { path: "journalBounds.<value>", classification: "NUMERIC_VALUE" }
] as const satisfies readonly {
  readonly path: string;
  readonly classification: PersistedStringFieldClassification;
}[]);

const REFRESH_DIAGNOSTIC_PHASES = new Set<RefreshDiagnosticPhase>([
  "root_project_resolution", "state_resolution", "source_intent_preparation",
  "source_intent_reduction", "generation_lookup", "workspace_inventory",
  "extractor_cache_lookup", "typescript_extraction",
  "extractor_cache_publication", "graph_assembly", "application_linkage",
  "graph_finalization", "calibration_derivation", "projection_derivation",
  "pre_publish_identity_validation", "generation_serialization",
  "sqlite_transaction_begin", "generation_insert", "entity_insert",
  "edge_insert", "projection_insert", "calibration_insert", "receipt_insert",
  "eligibility_insert", "current_pointer_update", "sqlite_transaction_commit",
  "sqlite_rollback", "cleanup", "post_publish_identity_validation",
  "public_receipt_projection"
]);

const SAFE_SUBPHASES = new Set([
  "authorize_root", "workspace_snapshot", "database_discovery",
  "postgresql_migration_parsing_reduction", "framework_application_analysis",
  "daemon_callback", "project_lock_release", "application_query_analysis",
  "typescript_and_database_graph", "application_and_framework_linkage",
  "calibration_status_summary"
]);

const SAFE_OPERATION_KINDS = new Set([
  "unknown", "full", "incremental", "typescript_extraction"
]);
const SAFE_CURRENT_POINTER_RESULTS = new Set([
  "not_confirmed", "published_snapshot_current",
  "published_snapshot_superseded"
]);
const SAFE_FAILURE_STAGES = new Set([
  "NONE", "resolve_workspace", "prepare_source_intent",
  "pre_publish_revalidation", "index_and_publish",
  "post_publish_revalidation", "bound_receipt"
]);
const SAFE_FAILURE_CODES = new Set([
  "NONE", "INVALID_ARGUMENT", "WORKSPACE_UNAVAILABLE",
  "WORKSPACE_NOT_AUTHORIZED", "STATE_UNAVAILABLE", "NOT_INDEXED",
  "GENERATION_INCOMPATIBLE",
  "PROJECT_LOCKED", "STALE_WORKSPACE", "RESULT_TOO_LARGE",
  "GRAPH_CONFLICT", "INTERNAL_ERROR"
]);
const SAFE_TERMINAL_STATES = new Set([
  "in_progress", "published", "reused_current_generation", "failed"
]);

const SAFE_OBJECT_KINDS = new Set([
  "workspace_input", "calibration", "entity", "edge", "report_projection",
  "calibration_eligibility", "calibration_validation_receipt"
]);

const SAFE_RELATION_KINDS = new Set(["dependency_edge"]);

const SAFE_TRANSACTION_STATES = new Set<RefreshTransactionState>([
  "not_started", "active", "committed", "rolled_back", "rollback_failed"
]);

const SAFE_GENERATION_STATES = new Set<RefreshGenerationState>([
  "not_started", "building", "built", "serializing", "persisting",
  "persisted", "failed"
]);

const SAFE_PUBLISH_STATES = new Set<RefreshPublishState>([
  "not_started", "candidate", "transaction_active", "current_pointer_updated",
  "committed", "rolled_back", "failed"
]);

const SAFE_PROFILES = new Set([
  "node:development", "node:test", "node:production",
  "browser:development", "browser:test", "browser:production",
  "edge:development", "edge:test", "edge:production"
]);

const SAFE_EXCEPTION_NAMES = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError",
  "URIError", "EvalError", "AggregateError", "SqliteError",
  "NonErrorThrown<string>", "NonErrorThrown<number>",
  "NonErrorThrown<boolean>", "NonErrorThrown<bigint>",
  "NonErrorThrown<symbol>", "NonErrorThrown<undefined>",
  "NonErrorThrown<function>", "NonErrorThrown<object>", "CircularCause",
  "UnrecognizedError"
]);

const SAFE_STRING_ERROR_CODES = new Set([
  "UNRECOGNIZED_CODE",
  "INVALID_ARGUMENT", "WORKSPACE_NOT_AUTHORIZED", "GENERATION_NOT_FOUND",
  "STALE_OVERLAY", "STATE_UNAVAILABLE", "INTERNAL_ERROR",
  "ERR_ASSERTION", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE",
  "ERR_OUT_OF_RANGE", "ERR_REFRESH_SERIALIZATION", "ERR_SQLITE_ERROR",
  "EACCES", "EADDRINUSE", "ECONNREFUSED", "ECONNRESET", "EEXIST",
  "EHOSTUNREACH", "EIO", "EISDIR", "EMFILE", "ENETUNREACH", "ENFILE",
  "ENOENT", "ENOMEM", "ENOSPC", "ENOTDIR", "ENOTEMPTY", "ENOTFOUND",
  "EPERM", "EPIPE", "ETIMEDOUT", "EXDEV",
  "SQLITE_ABORT", "SQLITE_BUSY", "SQLITE_CANTOPEN", "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT", "SQLITE_ERROR", "SQLITE_FULL", "SQLITE_IOERR",
  "SQLITE_LOCKED", "SQLITE_MISUSE", "SQLITE_NOMEM", "SQLITE_NOTADB",
  "SQLITE_READONLY"
]);

const SAFE_PAYLOAD_COUNTER_NAMES = new Set([
  "applicationSourceCount", "applicationSourceFailures", "sourceIntentProjects",
  "sourceIntentReductionCount", "preparedApplicationProjects",
  "linkedApplicationSourceCount", "workspaceInputCount",
  "workspaceExcludedInputCount", "extractorCacheRequested",
  "extractorCacheHits", "typescriptSupportedInputCount",
  "changedTypeScriptInputCount", "reusedTypeScriptInputCount",
  "applicationQueryCount", "databaseCatalogCount", "databaseObjectCount",
  "applicationLinkedTargetCount", "applicationUnresolvedQueryCount",
  "graphExtensionCount", "relationDiagnosticAttemptCount", "entityCount",
  "edgeCount", "calibrationCount", "eligibilityDecisionCount",
  "calibrationModuleCount", "calibrationMembershipCount",
  "calibrationSeedCount", "calibrationCompletenessCount",
  "calibrationTestMappingCount", "calibrationStatusProjectionBytes",
  "priorCalibrationCount", "generationMetadataBytes",
  "relationDiagnosticSummaryBytes", "publicProjectionBytes"
]);

const SAFE_HARD_BOUND_NAMES = new Set([
  "applicationSourceFileBytes", "applicationSourceSetBytes",
  "sourceIntentSerializedBytes", "calibrationRecordBytes",
  "calibrationReceiptBytes", "publicProjectionBytes",
  "relationDiagnosticSummaryBytes"
]);

const SAFE_PLATFORM_NAMES = new Set([
  "aix", "android", "darwin", "freebsd", "haiku", "linux", "netbsd",
  "openbsd", "sunos", "win32", "cygwin", "unrecognized"
]);

const SAFE_ARCHITECTURE_NAMES = new Set([
  "arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64",
  "riscv64", "s390", "s390x", "x64", "unrecognized"
]);

type SafeMessageCategory =
  | "coded_failure"
  | "database_or_query_failure"
  | "source_processing_failure"
  | "resource_bound_failure"
  | "timeout_failure"
  | "authorization_failure"
  | "io_or_connectivity_failure"
  | "validation_or_serialization_failure"
  | "uncategorized_failure"
  | "non_error_thrown"
  | "circular_cause";

interface SafeCause {
  readonly exceptionName: string;
  readonly messageCategory: SafeMessageCategory;
  readonly safeExceptionMessage: string;
  readonly nodeErrorCode: string | number | null;
  readonly sqliteCode: string | number | null;
  readonly sqliteExtendedCode: string | number | null;
  readonly circular: boolean;
  readonly aggregateErrors: readonly SafeCause[];
}

interface MutableJournalState {
  operation: "atlas_refresh";
  operationKind: string;
  phase: RefreshDiagnosticPhase | null;
  subphase: string | null;
  lastSuccessfulPhase: RefreshDiagnosticPhase | null;
  failedPhase: RefreshDiagnosticPhase | null;
  failureLastSuccessfulPhase: RefreshDiagnosticPhase | null;
  projectId: string | null;
  worktreeId: string | null;
  overlayId: string | null;
  profileId: string | null;
  generationId: string | null;
  requestCorrelationId: string | null;
  requestProcessId: string | null;
  publishedSnapshotId: string | null;
  publisherProcessId: string | null;
  transactionState: RefreshTransactionState;
  generationState: RefreshGenerationState;
  publishState: RefreshPublishState;
  currentPointerResult: string;
  failureStage: string;
  failureCode: string;
  terminalState: string;
  anotherPublisherWon: boolean;
  superseded: boolean;
  currentInputDigest: string | null;
  lastSuccessfulInputDigest: string | null;
  objectKind: string | null;
  relationKind: string | null;
  batchOrdinal: number | null;
  processedInputCount: number;
  processedEntityCount: number;
  processedEdgeCount: number;
  cacheRowsWritten: number;
  payloadSizeCounters: Record<string, number>;
  configuredHardBounds: Record<string, number>;
}

export interface RefreshFailureJournalOptions {
  readonly journalPath: string;
  readonly prohibitedRoots: readonly string[];
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function boundedUtf8(value: string, maximum: number): string {
  if (Buffer.byteLength(value, "utf8") <= maximum) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), "utf8") <= maximum - 3) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return `${value.slice(0, low)}...`;
}

function safeExceptionName(value: unknown, fallback: string): string {
  if (typeof value === "string" && SAFE_EXCEPTION_NAMES.has(value)) {
    return value;
  }
  return SAFE_EXCEPTION_NAMES.has(fallback) ? fallback : "UnrecognizedError";
}

function intrinsicExceptionName(value: object): string {
  if (value instanceof AggregateError) return "AggregateError";
  if (value instanceof TypeError) return "TypeError";
  if (value instanceof RangeError) return "RangeError";
  if (value instanceof ReferenceError) return "ReferenceError";
  if (value instanceof SyntaxError) return "SyntaxError";
  if (value instanceof URIError) return "URIError";
  if (value instanceof EvalError) return "EvalError";
  return value instanceof Error ? "Error" : "NonErrorThrown<object>";
}

function property(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeCode(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string") {
    return SAFE_STRING_ERROR_CODES.has(value) ? value : "UNRECOGNIZED_CODE";
  }
  return null;
}

function safePhase(value: unknown): RefreshDiagnosticPhase | null {
  return typeof value === "string" &&
      REFRESH_DIAGNOSTIC_PHASES.has(value as RefreshDiagnosticPhase)
    ? value as RefreshDiagnosticPhase
    : null;
}

function safeClosedValue(value: unknown, domain: ReadonlySet<string>): string | null {
  return typeof value === "string" && domain.has(value) ? value : null;
}

function safeIdentity(
  value: unknown,
  prefix:
    | "project"
    | "worktree"
    | "overlay"
    | "snapshot"
    | "refresh-request"
    | "refresh-process"
): string | null {
  return typeof value === "string" &&
      new RegExp(`^${prefix}:[a-f0-9]{24}$`, "u").test(value)
    ? value
    : null;
}

function safeDigest(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value)
    ? value
    : null;
}

function safeProfileList(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const profiles = value.split(",");
  if (
    profiles.length === 0 ||
    profiles.length > SAFE_PROFILES.size ||
    new Set(profiles).size !== profiles.length ||
    profiles.some((profile) => !SAFE_PROFILES.has(profile))
  ) {
    return null;
  }
  return profiles.join(",");
}

function safeNonnegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function safeNodeVersion(value: unknown): string {
  if (typeof value !== "string") return "unrecognized";
  const match = /^v(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(value);
  return match === null ? "unrecognized" : `v${match[1]}.${match[2]}.${match[3]}`;
}

function safeRuntimeEnum(value: unknown, domain: ReadonlySet<string>): string {
  return typeof value === "string" && domain.has(value) ? value : "unrecognized";
}

function safeCounterName(
  value: string,
  domain: ReadonlySet<string>,
  allowCalibrationOrdinal: boolean
): boolean {
  if (domain.has(value)) return true;
  return allowCalibrationOrdinal &&
    /^calibration(?:Logical|Receipt|Stored)Bytes(?:0|[1-9]\d{0,5})$/u.test(value);
}

function sqliteCodes(value: object): {
  readonly nodeErrorCode: string | number | null;
  readonly sqliteCode: string | number | null;
  readonly sqliteExtendedCode: string | number | null;
} {
  return {
    nodeErrorCode: safeCode(property(value, "code") ?? property(value, "errno")),
    sqliteCode: safeCode(
      property(value, "sqliteCode") ?? property(value, "errcode")
    ),
    sqliteExtendedCode: safeCode(
      property(value, "sqliteExtendedCode") ?? property(value, "extendedCode")
    )
  };
}

function categorizedMessage(
  value: string,
  codes: ReturnType<typeof sqliteCodes>
): {
  readonly category: SafeMessageCategory;
  readonly message: string;
} {
  if (
    codes.nodeErrorCode !== null ||
    codes.sqliteCode !== null ||
    codes.sqliteExtendedCode !== null
  ) {
    return {
      category: "coded_failure",
      message: "Failure exposed a stable structural error code."
    };
  }
  if (
    /\b(?:sql|sqlite|postgres|database|query|constraint|select|insert|update|delete|alter|create|drop|from|where|join)\b/iu.test(value)
  ) {
    return {
      category: "database_or_query_failure",
      message: "Database or query processing failed."
    };
  }
  if (
    /\b(?:const|let|var|function|class|interface|import|export)\b/iu.test(value) ||
    /(?:=>|[{};])/u.test(value)
  ) {
    return {
      category: "source_processing_failure",
      message: "Source processing failed; source text was omitted."
    };
  }
  if (/\b(?:bound|limit|too large|oversize|exceed|max(?:imum)?)\b/iu.test(value)) {
    return {
      category: "resource_bound_failure",
      message: "A configured resource boundary was reached."
    };
  }
  if (/\b(?:timeout|timed out|deadline)\b/iu.test(value)) {
    return {
      category: "timeout_failure",
      message: "The operation timed out."
    };
  }
  if (/\b(?:unauthorized|forbidden|permission|access denied)\b/iu.test(value)) {
    return {
      category: "authorization_failure",
      message: "Authorization or permission validation failed."
    };
  }
  if (/\b(?:network|socket|connection|filesystem|file system|i\/o)\b/iu.test(value)) {
    return {
      category: "io_or_connectivity_failure",
      message: "I/O or connectivity processing failed."
    };
  }
  if (/\b(?:invalid|malformed|parse|syntax|serialize|deserialize)\b/iu.test(value)) {
    return {
      category: "validation_or_serialization_failure",
      message: "Validation or serialization failed."
    };
  }
  return {
    category: "uncategorized_failure",
    message: "Exception text was omitted because it was not structurally safe."
  };
}

function causeFor(
  value: unknown,
  depth: number,
  active: Set<object>
): SafeCause {
  if (typeof value !== "object" || value === null) {
    const label = typeof value === "string"
      ? "NonErrorThrown<string>"
      : `NonErrorThrown<${typeof value}>`;
    return {
      exceptionName: label,
      messageCategory: "non_error_thrown",
      safeExceptionMessage: label,
      nodeErrorCode: null,
      sqliteCode: null,
      sqliteExtendedCode: null,
      circular: false,
      aggregateErrors: []
    };
  }
  if (active.has(value)) {
    return {
      exceptionName: "CircularCause",
      messageCategory: "circular_cause",
      safeExceptionMessage: "Circular cause reference omitted.",
      nodeErrorCode: null,
      sqliteCode: null,
      sqliteExtendedCode: null,
      circular: true,
      aggregateErrors: []
    };
  }
  active.add(value);
  const fallback = intrinsicExceptionName(value);
  const message = value instanceof Error
    ? value.message
    : "Non-Error object payload omitted.";
  const codes = sqliteCodes(value);
  const projectedMessage = value instanceof Error
    ? categorizedMessage(message, codes)
    : {
        category: "non_error_thrown" as const,
        message: "Non-Error object payload omitted."
      };
  const aggregate = property(value, "errors");
  const aggregateErrors = depth < REFRESH_FAILURE_JOURNAL_BOUNDS.maxCauseDepth &&
      Array.isArray(aggregate)
    ? aggregate
      .slice(0, REFRESH_FAILURE_JOURNAL_BOUNDS.maxAggregateErrors)
      .map((item) => causeFor(item, depth + 1, active))
    : [];
  active.delete(value);
  return {
    exceptionName: safeExceptionName(property(value, "name"), fallback),
    messageCategory: projectedMessage.category,
    safeExceptionMessage: projectedMessage.message,
    ...codes,
    circular: false,
    aggregateErrors
  };
}

function structuralStackFrame(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed.startsWith("at ")) return null;
  const location = trimmed.match(/:(\d{1,10}):(\d{1,10})\)?$/u);
  if (location === null) return null;
  const runtimeLocation = /(?:node:|node:internal|internal[\\/])/u.test(trimmed);
  return `at <frame> (${runtimeLocation ? "<runtime>" : "<path>"}:` +
    `${location[1]}:${location[2]})`;
}

function safeStack(value: unknown, primary: SafeCause): string | null {
  if (!(value instanceof Error) || typeof value.stack !== "string") return null;
  const frames = value.stack
    .split(/\r?\n/u)
    .map(structuralStackFrame)
    .filter((frame): frame is string => frame !== null)
    .slice(0, REFRESH_FAILURE_JOURNAL_BOUNDS.maxStackFrames - 1)
    .map((frame) => boundedUtf8(
      frame,
      REFRESH_FAILURE_JOURNAL_BOUNDS.maxStackFrameBytes
    ));
  return [
    `${primary.exceptionName}: ${primary.safeExceptionMessage}`,
    ...frames
  ].join("\n");
}

function canonicalRoot(value: string): string {
  const resolved = path.resolve(value);
  return existsSync(resolved) ? realpathSync.native(resolved) : resolved;
}

function validateJournalPath(options: RefreshFailureJournalOptions): string {
  if (
    typeof options.journalPath !== "string" ||
    options.journalPath.includes("\0") ||
    Buffer.byteLength(options.journalPath, "utf8") >
      REFRESH_FAILURE_JOURNAL_BOUNDS.maxPathBytes ||
    !path.isAbsolute(options.journalPath) ||
    /^[\\/]{2}/u.test(options.journalPath)
  ) {
    throw new Error("Refresh failure journal path must be a bounded absolute path.");
  }
  const candidate = path.resolve(options.journalPath);
  const parent = path.dirname(candidate);
  if (!existsSync(parent)) {
    throw new Error("Refresh failure journal parent directory does not exist.");
  }
  const parentMetadata = lstatSync(parent);
  if (!parentMetadata.isDirectory() || parentMetadata.isSymbolicLink()) {
    throw new Error("Refresh failure journal parent directory is unsafe.");
  }
  const canonicalParent = realpathSync.native(parent);
  const canonicalCandidate = path.join(canonicalParent, path.basename(candidate));
  for (const root of options.prohibitedRoots) {
    const prohibited = canonicalRoot(root);
    if (isWithin(prohibited, canonicalCandidate)) {
      throw new Error("Refresh failure journal must be outside protected roots.");
    }
  }
  if (existsSync(canonicalCandidate)) {
    throw new Error("Refresh failure journal target already exists.");
  }
  return canonicalCandidate;
}

function initialState(): MutableJournalState {
  return {
    operation: "atlas_refresh",
    operationKind: "unknown",
    phase: null,
    subphase: null,
    lastSuccessfulPhase: null,
    failedPhase: null,
    failureLastSuccessfulPhase: null,
    projectId: null,
    worktreeId: null,
    overlayId: null,
    profileId: null,
    generationId: null,
    requestCorrelationId: null,
    requestProcessId: null,
    publishedSnapshotId: null,
    publisherProcessId: null,
    transactionState: "not_started",
    generationState: "not_started",
    publishState: "not_started",
    currentPointerResult: "not_confirmed",
    failureStage: "NONE",
    failureCode: "NONE",
    terminalState: "in_progress",
    anotherPublisherWon: false,
    superseded: false,
    currentInputDigest: null,
    lastSuccessfulInputDigest: null,
    objectKind: null,
    relationKind: null,
    batchOrdinal: null,
    processedInputCount: 0,
    processedEntityCount: 0,
    processedEdgeCount: 0,
    cacheRowsWritten: 0,
    payloadSizeCounters: {},
    configuredHardBounds: {}
  };
}

function updateCounters(
  target: Record<string, number>,
  incoming: Readonly<Record<string, number>> | undefined,
  allowedNames: ReadonlySet<string>,
  allowCalibrationOrdinal = false
): void {
  if (incoming === undefined) return;
  for (const [key, value] of Object.entries(incoming)) {
    if (
      Object.keys(target).length >=
        REFRESH_FAILURE_JOURNAL_BOUNDS.maxStructuralCounterEntries &&
      !(key in target)
    ) {
      continue;
    }
    if (
      safeCounterName(key, allowedNames, allowCalibrationOrdinal) &&
      Number.isSafeInteger(value) && value >= 0
    ) {
      target[key] = value;
    }
  }
}

function serializedWithinBound(record: Record<string, unknown>): string {
  let json = JSON.stringify(record, null, 2);
  if (Buffer.byteLength(json, "utf8") <= REFRESH_FAILURE_JOURNAL_BOUNDS.maxRecordBytes) {
    return `${json}\n`;
  }
  record.safeStack = typeof record.safeStack === "string"
    ? record.safeStack.split("\n").slice(0, 8).join("\n")
    : null;
  record.causeChain = [];
  json = JSON.stringify(record, null, 2);
  if (Buffer.byteLength(json, "utf8") <= REFRESH_FAILURE_JOURNAL_BOUNDS.maxRecordBytes) {
    return `${json}\n`;
  }
  throw new Error("Refresh failure journal record exceeded its hard byte bound.");
}

export class BoundedRefreshFailureJournal implements RefreshFailureObserver {
  readonly #journalPath: string;
  readonly #state = initialState();
  #startedAt = new Date().toISOString();
  #captured = false;

  constructor(options: RefreshFailureJournalOptions) {
    this.#journalPath = validateJournalPath(options);
  }

  begin(context: RefreshFailureOperationContext): void {
    this.#startedAt = new Date().toISOString();
    this.#state.operation = "atlas_refresh";
    this.update(context);
  }

  enter(
    phase: RefreshDiagnosticPhase,
    subphase?: string,
    update?: RefreshFailureStateUpdate
  ): void {
    this.#state.phase = safePhase(phase);
    this.#state.subphase = safeClosedValue(subphase, SAFE_SUBPHASES);
    if (update !== undefined) this.update(update);
  }

  complete(
    phase: RefreshDiagnosticPhase,
    update?: RefreshFailureStateUpdate
  ): void {
    if (update !== undefined) this.update(update);
    const safe = safePhase(phase);
    this.#state.lastSuccessfulPhase = safe;
    this.#state.phase = safe;
  }

  update(update: RefreshFailureStateUpdate): void {
    if (update.projectId !== undefined) {
      this.#state.projectId = safeIdentity(update.projectId, "project");
    }
    if (update.worktreeId !== undefined) {
      this.#state.worktreeId = safeIdentity(update.worktreeId, "worktree");
    }
    if (update.overlayId !== undefined) {
      this.#state.overlayId = safeIdentity(update.overlayId, "overlay");
    }
    if (update.profileId !== undefined) {
      this.#state.profileId = safeProfileList(update.profileId);
    }
    if (update.generationId !== undefined) {
      this.#state.generationId = safeIdentity(update.generationId, "snapshot");
    }
    if (update.requestCorrelationId !== undefined) {
      this.#state.requestCorrelationId = safeIdentity(
        update.requestCorrelationId,
        "refresh-request"
      );
    }
    if (update.requestProcessId !== undefined) {
      this.#state.requestProcessId = safeIdentity(
        update.requestProcessId,
        "refresh-process"
      );
    }
    if (update.publishedSnapshotId !== undefined) {
      this.#state.publishedSnapshotId = safeIdentity(
        update.publishedSnapshotId,
        "snapshot"
      );
    }
    if (update.publisherProcessId !== undefined) {
      this.#state.publisherProcessId = safeIdentity(
        update.publisherProcessId,
        "refresh-process"
      );
    }
    if (update.currentInputDigest !== undefined) {
      this.#state.currentInputDigest = safeDigest(update.currentInputDigest);
    }
    if (update.lastSuccessfulInputDigest !== undefined) {
      this.#state.lastSuccessfulInputDigest =
        safeDigest(update.lastSuccessfulInputDigest);
    }
    if (update.operationKind !== undefined) {
      this.#state.operationKind =
        safeClosedValue(update.operationKind, SAFE_OPERATION_KINDS) ?? "unknown";
    }
    if (update.currentPointerResult !== undefined) {
      this.#state.currentPointerResult = safeClosedValue(
        update.currentPointerResult,
        SAFE_CURRENT_POINTER_RESULTS
      ) ?? "not_confirmed";
    }
    if (update.failureStage !== undefined) {
      this.#state.failureStage = safeClosedValue(
        update.failureStage,
        SAFE_FAILURE_STAGES
      ) ?? "NONE";
    }
    if (update.failureCode !== undefined) {
      this.#state.failureCode = safeClosedValue(
        update.failureCode,
        SAFE_FAILURE_CODES
      ) ?? "INTERNAL_ERROR";
    }
    if (update.terminalState !== undefined) {
      this.#state.terminalState = safeClosedValue(
        update.terminalState,
        SAFE_TERMINAL_STATES
      ) ?? "failed";
    }
    if (update.anotherPublisherWon !== undefined) {
      this.#state.anotherPublisherWon = update.anotherPublisherWon;
    }
    if (update.superseded !== undefined) {
      this.#state.superseded = update.superseded;
    }
    if (update.objectKind !== undefined) {
      this.#state.objectKind = safeClosedValue(update.objectKind, SAFE_OBJECT_KINDS);
    }
    if (update.relationKind !== undefined) {
      this.#state.relationKind =
        safeClosedValue(update.relationKind, SAFE_RELATION_KINDS);
    }
    if (
      update.transactionState !== undefined &&
      SAFE_TRANSACTION_STATES.has(update.transactionState)
    ) {
      this.#state.transactionState = update.transactionState;
    }
    if (
      update.generationState !== undefined &&
      SAFE_GENERATION_STATES.has(update.generationState)
    ) {
      this.#state.generationState = update.generationState;
    }
    if (
      update.publishState !== undefined &&
      SAFE_PUBLISH_STATES.has(update.publishState)
    ) {
      this.#state.publishState = update.publishState;
    }
    for (const key of [
      "batchOrdinal", "processedInputCount", "processedEntityCount",
      "processedEdgeCount", "cacheRowsWritten"
    ] as const) {
      if (update[key] !== undefined) {
        const safe = safeNonnegativeInteger(update[key]);
        if (safe !== null) this.#state[key] = safe;
      }
    }
    updateCounters(
      this.#state.payloadSizeCounters,
      update.payloadSizeCounters,
      SAFE_PAYLOAD_COUNTER_NAMES,
      true
    );
    updateCounters(
      this.#state.configuredHardBounds,
      update.configuredHardBounds,
      SAFE_HARD_BOUND_NAMES
    );
  }

  markFailedPhase(): void {
    if (this.#state.failedPhase !== null) return;
    this.#state.failedPhase = this.#state.phase;
    this.#state.failureLastSuccessfulPhase =
      this.#state.lastSuccessfulPhase;
  }

  captureFailure(error: unknown): boolean {
    if (this.#captured) return false;
    this.#captured = true;
    try {
      this.#state.generationState = "failed";
      this.#state.terminalState = "failed";
      this.#state.publishState = this.#state.transactionState === "rolled_back"
        ? "rolled_back"
        : "failed";
      this.markFailedPhase();
      const primary = causeFor(error, 0, new Set<object>());
      const directCause = typeof error === "object" && error !== null
        ? property(error, "cause")
        : undefined;
      const causeChain: SafeCause[] = [];
      const active = new Set<object>();
      let current = directCause;
      for (
        let depth = 0;
        current !== undefined &&
          depth < REFRESH_FAILURE_JOURNAL_BOUNDS.maxCauseDepth;
        depth += 1
      ) {
        const projected = causeFor(current, depth + 1, active);
        causeChain.push(projected);
        if (projected.circular || typeof current !== "object" || current === null) {
          break;
        }
        if (active.has(current)) break;
        active.add(current);
        current = property(current, "cause");
      }
      const record: Record<string, unknown> = {
        schemaVersion: REFRESH_FAILURE_JOURNAL_SCHEMA_VERSION,
        timestamp: new Date().toISOString(),
        terminalAt: new Date().toISOString(),
        startedAt: this.#startedAt,
        operation: this.#state.operation,
        phase: this.#state.phase,
        subphase: this.#state.subphase,
        lastSuccessfulPhase:
          this.#state.failureLastSuccessfulPhase,
        failedPhase: this.#state.failedPhase,
        exceptionName: primary.exceptionName,
        messageCategory: primary.messageCategory,
        safeExceptionMessage: primary.safeExceptionMessage,
        safeStack: safeStack(error, primary),
        causeChain,
        aggregateErrors: primary.aggregateErrors,
        nodeErrorCode: primary.nodeErrorCode,
        sqliteCode: primary.sqliteCode,
        sqliteExtendedCode: primary.sqliteExtendedCode,
        generationId: this.#state.generationId,
        requestCorrelationId: this.#state.requestCorrelationId,
        requestProcessId: this.#state.requestProcessId,
        publishedSnapshotId: this.#state.publishedSnapshotId,
        publisherProcessId: this.#state.publisherProcessId,
        projectId: this.#state.projectId,
        worktreeId: this.#state.worktreeId,
        overlayId: this.#state.overlayId,
        profileId: this.#state.profileId,
        transactionState: this.#state.transactionState,
        generationState: this.#state.generationState,
        publishState: this.#state.publishState,
        currentPointerResult: this.#state.currentPointerResult,
        failureStage: this.#state.failureStage,
        failureCode: this.#state.failureCode,
        terminalState: this.#state.terminalState,
        anotherPublisherWon: this.#state.anotherPublisherWon,
        superseded: this.#state.superseded,
        currentInputDigest: this.#state.currentInputDigest,
        lastSuccessfulInputDigest: this.#state.lastSuccessfulInputDigest,
        operationKind: this.#state.operationKind,
        objectKind: this.#state.objectKind,
        relationKind: this.#state.relationKind,
        batchOrdinal: this.#state.batchOrdinal,
        processedInputCount: this.#state.processedInputCount,
        processedEntityCount: this.#state.processedEntityCount,
        processedEdgeCount: this.#state.processedEdgeCount,
        cacheRowsWritten: this.#state.cacheRowsWritten,
        payloadSizeCounters: this.#state.payloadSizeCounters,
        configuredHardBounds: this.#state.configuredHardBounds,
        runtimeIdentity: {
          nodeVersion: safeNodeVersion(process.version),
          platform: safeRuntimeEnum(process.platform, SAFE_PLATFORM_NAMES),
          architecture: safeRuntimeEnum(process.arch, SAFE_ARCHITECTURE_NAMES),
          pid: process.pid
        },
        journalBounds: REFRESH_FAILURE_JOURNAL_BOUNDS
      };
      const serialized = serializedWithinBound(record);
      const temporary = `${this.#journalPath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
        linkSync(temporary, this.#journalPath);
        rmSync(temporary, { force: true });
      } catch {
        try {
          rmSync(temporary, { force: true });
        } catch {
          // Best-effort cleanup must not mask the refresh exception.
        }
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }
}

export function createRefreshFailureJournal(
  options: RefreshFailureJournalOptions
): RefreshFailureObserver {
  return new BoundedRefreshFailureJournal(options);
}
