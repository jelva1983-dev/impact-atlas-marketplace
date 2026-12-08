import type {
  AnalysisProfile,
  Evidence,
  SourceLocation
} from "../domain/index.js";

export interface ApplicationQueryEvidenceContext {
  readonly revision: string;
  readonly profile: string;
  readonly validFrom: string;
  readonly validTo?: string;
  readonly stale: boolean;
}

export interface ApplicationQueryDiscoveryContext {
  readonly path: string;
  readonly evidence: ApplicationQueryEvidenceContext;
  readonly profile?: AnalysisProfile;
}

export interface ApplicationQueryDiscoveryLimits {
  readonly maxSourceBytes?: number;
  readonly maxSqlBytes?: number;
  readonly maxFindings?: number;
  readonly maxAstNodes?: number;
  readonly maxParseFailures?: number;
}

/**
 * Internal handoff only. `rawSql` must not be persisted or exposed directly.
 * Downstream adapters must convert it to sanitized facts within the same task.
 *
 * @internal
 */
export interface InternalApplicationSqlHandoff {
  readonly handoffId: string;
  readonly apiName: string;
  readonly rawSql: string;
  readonly location: SourceLocation;
  readonly callLocation?: SourceLocation;
  readonly evidence: Evidence;
  readonly receiverName?: string;
  readonly ownerSymbol?: string;
}

export type DynamicSqlReason =
  | "template_substitution"
  | "concatenation"
  | "nonliteral"
  | "missing_argument"
  | "sql_too_large"
  | "malformed_sql";

export interface ApplicationQueryUncertainty {
  readonly uncertaintyId: string;
  readonly apiName: string;
  readonly reason: DynamicSqlReason;
  readonly location: SourceLocation;
  readonly callLocation?: SourceLocation;
  readonly evidence: Evidence;
  readonly receiverName?: string;
  readonly ownerSymbol?: string;
}

export interface ApplicationQueryParseFailure {
  readonly message: string;
  readonly location: SourceLocation;
}

export interface ApplicationQueryDiscoveryResult {
  readonly staticQueries: readonly InternalApplicationSqlHandoff[];
  readonly uncertainties: readonly ApplicationQueryUncertainty[];
  readonly parseFailures: readonly ApplicationQueryParseFailure[];
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly visitedAstNodes: number;
}
