import type { Evidence, SourceLocation } from "../domain/evidence.js";

export const DEFAULT_SQL_QUERY_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SQL_QUERY_MAX_TOKENS = 100_000;
export const DEFAULT_SQL_QUERY_MAX_TARGETS = 10_000;
export const DEFAULT_SQL_QUERY_MAX_DIAGNOSTICS = 1_000;

export const HARD_SQL_QUERY_MAX_BYTES = 16 * 1024 * 1024;
export const HARD_SQL_QUERY_MAX_TOKENS = 500_000;
export const HARD_SQL_QUERY_MAX_TARGETS = 50_000;
export const HARD_SQL_QUERY_MAX_DIAGNOSTICS = 10_000;

export type SqlQueryOperation = "reads" | "writes" | "executes" | "references";

export type SqlQueryExtractionStatus =
  | "supported"
  | "partial"
  | "ambiguous"
  | "unsupported";

export type SqlQueryUncertainty =
  | "dynamic"
  | "unsupported"
  | "ambiguous";

export type SqlQueryDiagnosticCode =
  | "dynamic_target"
  | "ambiguous_target"
  | "unsupported_statement"
  | "malformed_sql"
  | "no_statements";

export type SqlQueryTargetErrorCode =
  | "INVALID_INPUT"
  | "INVALID_LIMIT"
  | "INPUT_TOO_LARGE"
  | "TOKEN_LIMIT"
  | "TARGET_LIMIT"
  | "DIAGNOSTIC_LIMIT"
  | "IDENTIFIER_LIMIT";

export class SqlQueryTargetError extends Error {
  readonly code: SqlQueryTargetErrorCode;

  constructor(code: SqlQueryTargetErrorCode, message: string) {
    super(message);
    this.name = "SqlQueryTargetError";
    this.code = code;
  }
}

export interface SqlIdentifierPart {
  readonly value: string;
  readonly quoted: boolean;
}

export interface SqlQueryTarget {
  readonly targetKind?: "schema" | "sequence" | "table" | "relation";
  readonly ordinal: number;
  readonly operation: SqlQueryOperation;
  readonly identifier: {
    readonly parts: readonly SqlIdentifierPart[];
  };
  /** The identifier token is syntactically confirmed; dependency resolution is separate. */
  readonly confidence: "confirmed_syntax";
  readonly location: SourceLocation;
  readonly evidence: readonly Evidence[];
}

export interface SqlQueryDiagnostic {
  readonly code: SqlQueryDiagnosticCode;
  readonly message: string;
  readonly uncertainty: SqlQueryUncertainty;
  readonly location?: SourceLocation;
}

export interface SqlQueryTargetAnalysis {
  readonly contentHash: string;
  readonly path?: string;
  readonly status: SqlQueryExtractionStatus;
  readonly uncertainty: readonly SqlQueryUncertainty[];
  readonly targets: readonly SqlQueryTarget[];
  readonly diagnostics: readonly SqlQueryDiagnostic[];
  readonly truncated: false;
}

export interface SqlQueryTargetInput {
  readonly content: string;
  readonly contentHash: string;
  readonly evidence: readonly Evidence[];
  readonly path?: string;
  readonly maxBytes?: number;
  readonly maxTokens?: number;
  readonly maxTargets?: number;
  readonly maxDiagnostics?: number;
}
