import type {
  ApplicationQueryDiscoveryLimits
} from "./application-query-discovery-types.js";

const DEFAULT_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_SQL_BYTES = 64 * 1024;
const DEFAULT_MAX_FINDINGS = 1_000;
const DEFAULT_MAX_AST_NODES = 100_000;
const DEFAULT_MAX_PARSE_FAILURES = 32;
const HARD_MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const HARD_MAX_SQL_BYTES = 1024 * 1024;
const HARD_MAX_FINDINGS = 10_000;
const HARD_MAX_AST_NODES = 500_000;
const HARD_MAX_PARSE_FAILURES = 256;

export interface ResolvedApplicationQueryDiscoveryLimits {
  readonly maxSourceBytes: number;
  readonly maxSqlBytes: number;
  readonly maxFindings: number;
  readonly maxAstNodes: number;
  readonly maxParseFailures: number;
}

function boundedLimit(
  value: number | undefined,
  fallback: number,
  maximum: number,
  label: string
): number {
  const selected = value ?? fallback;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > maximum
  ) {
    throw new RangeError(
      `${label} must be a positive safe integer no greater than ${maximum}.`
    );
  }
  return selected;
}

export function resolveApplicationQueryDiscoveryLimits(
  limits: ApplicationQueryDiscoveryLimits
): ResolvedApplicationQueryDiscoveryLimits {
  return {
    maxSourceBytes: boundedLimit(
      limits.maxSourceBytes,
      DEFAULT_MAX_SOURCE_BYTES,
      HARD_MAX_SOURCE_BYTES,
      "maxSourceBytes"
    ),
    maxSqlBytes: boundedLimit(
      limits.maxSqlBytes,
      DEFAULT_MAX_SQL_BYTES,
      HARD_MAX_SQL_BYTES,
      "maxSqlBytes"
    ),
    maxFindings: boundedLimit(
      limits.maxFindings,
      DEFAULT_MAX_FINDINGS,
      HARD_MAX_FINDINGS,
      "maxFindings"
    ),
    maxAstNodes: boundedLimit(
      limits.maxAstNodes,
      DEFAULT_MAX_AST_NODES,
      HARD_MAX_AST_NODES,
      "maxAstNodes"
    ),
    maxParseFailures: boundedLimit(
      limits.maxParseFailures,
      DEFAULT_MAX_PARSE_FAILURES,
      HARD_MAX_PARSE_FAILURES,
      "maxParseFailures"
    )
  };
}
