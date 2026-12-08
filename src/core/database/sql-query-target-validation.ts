import {
  DEFAULT_SQL_QUERY_MAX_BYTES,
  DEFAULT_SQL_QUERY_MAX_DIAGNOSTICS,
  DEFAULT_SQL_QUERY_MAX_TARGETS,
  DEFAULT_SQL_QUERY_MAX_TOKENS,
  HARD_SQL_QUERY_MAX_BYTES,
  HARD_SQL_QUERY_MAX_DIAGNOSTICS,
  HARD_SQL_QUERY_MAX_TARGETS,
  HARD_SQL_QUERY_MAX_TOKENS,
  SqlQueryTargetError,
  type SqlQueryTargetInput
} from "./sql-query-target-types.js";

const HARD_MAX_EVIDENCE = 256;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

export interface SqlQueryTargetLimits {
  readonly maxBytes: number;
  readonly maxTokens: number;
  readonly maxTargets: number;
  readonly maxDiagnostics: number;
}

function boundedLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
  label: string
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0 || selected > hardMaximum) {
    throw new SqlQueryTargetError(
      "INVALID_LIMIT",
      `${label} must be a positive safe integer within its hard maximum.`
    );
  }
  return selected;
}

export function validateSqlQueryTargetInput(
  input: SqlQueryTargetInput
): SqlQueryTargetLimits {
  if (
    typeof input?.content !== "string" ||
    typeof input.contentHash !== "string" ||
    input.contentHash.length === 0 ||
    input.contentHash.length > 512 ||
    CONTROL_CHARACTER.test(input.contentHash) ||
    !Array.isArray(input.evidence) ||
    input.evidence.length === 0 ||
    input.evidence.length > HARD_MAX_EVIDENCE ||
    input.evidence.some((item) => item === null || typeof item !== "object") ||
    (input.path !== undefined && (
      input.path.length === 0 ||
      input.path.length > 4_096 ||
      CONTROL_CHARACTER.test(input.path)
    ))
  ) {
    throw new SqlQueryTargetError(
      "INVALID_INPUT",
      "SQL query analysis input is invalid."
    );
  }
  const limits = {
    maxBytes: boundedLimit(
      input.maxBytes, DEFAULT_SQL_QUERY_MAX_BYTES, HARD_SQL_QUERY_MAX_BYTES, "maxBytes"
    ),
    maxTokens: boundedLimit(
      input.maxTokens, DEFAULT_SQL_QUERY_MAX_TOKENS, HARD_SQL_QUERY_MAX_TOKENS, "maxTokens"
    ),
    maxTargets: boundedLimit(
      input.maxTargets, DEFAULT_SQL_QUERY_MAX_TARGETS, HARD_SQL_QUERY_MAX_TARGETS, "maxTargets"
    ),
    maxDiagnostics: boundedLimit(
      input.maxDiagnostics,
      DEFAULT_SQL_QUERY_MAX_DIAGNOSTICS,
      HARD_SQL_QUERY_MAX_DIAGNOSTICS,
      "maxDiagnostics"
    )
  };
  if (Buffer.byteLength(input.content, "utf8") > limits.maxBytes) {
    throw new SqlQueryTargetError(
      "INPUT_TOO_LARGE",
      "SQL content exceeds the configured byte limit."
    );
  }
  return limits;
}
