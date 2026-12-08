import type { Evidence } from "../domain/index.js";
import type {
  DatabaseAdapterIdentity,
  DatabaseCapability
} from "./database-ir.js";
import type {
  SqlIdentifierPart,
  SqlQueryTargetAnalysis,
  SqlQueryTargetInput
} from "./sql-query-target-types.js";

export const APPLICATION_QUERY_TARGET_CAPABILITY_ID =
  "application_query.static_targets";

export interface DatabaseQueryIdentifierResolution {
  readonly canonicalValue: string;
  readonly comparison: "exact" | "ascii_case_insensitive";
  readonly quoted: boolean;
}

/**
 * Versioned, adapter-owned static query operation.
 *
 * `input.content` is an ephemeral handoff. Implementations must return only
 * sanitized target facts and must never retain, log, cache, or expose SQL
 * text or literal values.
 */
export interface DatabaseApplicationQueryTargetOperation {
  readonly operationId: string;
  readonly operationVersion: string;
  extractTargets(input: SqlQueryTargetInput): SqlQueryTargetAnalysis;
  resolveIdentifier(
    identifier: SqlIdentifierPart
  ): DatabaseQueryIdentifierResolution;
}

export type DatabaseDetectionStreamKind = string;

export interface DatabaseDetectionStream {
  readonly streamId: string;
  readonly kind: DatabaseDetectionStreamKind;
  readonly contentHash: string;
  readonly signals: readonly string[];
  readonly evidence: readonly Evidence[];
  readonly path?: string;
  readonly mediaType?: string;
}

export interface DatabaseDetectionClaim {
  readonly confidence: number;
  readonly evidence: readonly Evidence[];
  readonly reason: string;
}

export interface DatabaseAdapter {
  readonly identity: DatabaseAdapterIdentity;
  readonly capabilities: readonly DatabaseCapability[];
  readonly applicationQueryTargets?: DatabaseApplicationQueryTargetOperation;
  /**
   * Adapter IDs whose generic family/dialect claim this adapter can refine.
   * Refinement is explicit so the registry never infers vendor hierarchy from
   * confidence values or flavor names.
   */
  readonly refines?: readonly string[];
  detect(
    stream: DatabaseDetectionStream
  ): DatabaseDetectionClaim | undefined | Promise<DatabaseDetectionClaim | undefined>;
}

export interface BuiltInDatabaseAdapter {
  readonly trust: "built_in";
  readonly adapter: DatabaseAdapter;
}

export interface ExplicitDatabaseAdapterSelection {
  readonly streamId: string;
  readonly adapterId: string;
  readonly reason: string;
}

export interface DatabaseAdapterCandidate {
  readonly adapter: DatabaseAdapterIdentity;
  readonly confidence: number;
  readonly evidence: readonly Evidence[];
  readonly reason: string;
}

export interface DatabaseDetectionFailure {
  readonly streamId: string;
  readonly adapterId: string;
  readonly message: string;
}

interface StreamResolutionBase {
  readonly streamId: string;
  readonly candidates: readonly DatabaseAdapterCandidate[];
}

export interface SelectedDatabaseStream extends StreamResolutionBase {
  readonly status: "selected";
  readonly source: "explicit" | "detected";
  readonly adapter: DatabaseAdapterIdentity;
  readonly reason: string;
}

export interface AmbiguousDatabaseStream extends StreamResolutionBase {
  readonly status: "ambiguous";
  readonly reason: string;
}

export interface UnknownDatabaseStream extends StreamResolutionBase {
  readonly status: "unknown";
  readonly reason: string;
}

export type DatabaseStreamResolution =
  | SelectedDatabaseStream
  | AmbiguousDatabaseStream
  | UnknownDatabaseStream;

export interface DatabaseDetectionResult {
  readonly streams: readonly DatabaseStreamResolution[];
  readonly failures: readonly DatabaseDetectionFailure[];
}

export interface DatabaseDetectionOptions {
  readonly explicitSelections?: readonly ExplicitDatabaseAdapterSelection[];
  readonly minimumConfidence?: number;
  readonly ambiguityMargin?: number;
  readonly maxStreams?: number;
}
