import type {
  DatabaseSchemaDiff
} from "./database-schema-diff-types.js";

function byteLength(value: DatabaseSchemaDiff): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function withMeasuredBytes(result: DatabaseSchemaDiff): DatabaseSchemaDiff {
  const first = byteLength(result);
  const measured = {
    ...result,
    limits: { ...result.limits, outputBytes: first }
  };
  const exact = byteLength(measured);
  return {
    ...measured,
    limits: { ...measured.limits, outputBytes: exact }
  };
}

export function finalizeDatabaseSchemaDiff(
  result: DatabaseSchemaDiff,
  maximumBytes: number
): DatabaseSchemaDiff {
  const measured = withMeasuredBytes(result);
  if (measured.limits.outputBytes <= maximumBytes) {
    return measured;
  }
  const bounded: DatabaseSchemaDiff = {
    from: result.from,
    to: result.to,
    comparison: "incomplete",
    changes: [],
    reasons: [{
      code: "DATABASE_OUTPUT_LIMIT_EXCEEDED",
      message: "Database diff details exceeded the configured byte limit."
    }],
    limits: {
      ...result.limits,
      changesReturned: 0,
      truncated: true,
      outputBytes: 0
    }
  };
  return withMeasuredBytes(bounded);
}
