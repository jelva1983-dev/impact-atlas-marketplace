import type { Evidence } from "../../core/domain/evidence.js";
import type {
  DatabaseDetectionStream
} from "../../core/database/database-adapter.js";
import { compareCodePoints } from "../../core/database/canonical-database-json.js";
import {
  SqlLexicalError,
  scanSqlLexically
} from "../../core/database/sql-lexical-tokens.js";

export { SqlLexicalError as SqlDialectSignalError };

export interface SqlDialectSignalInput {
  readonly content: string;
  readonly streamId: string;
  readonly kind: string;
  readonly contentHash: string;
  readonly evidence: readonly Evidence[];
  readonly path?: string;
  readonly mediaType?: string;
  readonly maxBytes?: number;
  readonly maxTokens?: number;
  readonly maxDiagnostics?: number;
}

const retainedWords = [
  "alter", "auth", "autoincrement", "begin", "bigserial", "commit",
  "create", "definer", "delete", "drop", "extension", "grant", "insert",
  "language", "merge", "on", "plpgsql", "pragma", "realtime", "revoke",
  "rollback", "rowid", "schema", "security", "select", "serial",
  "smallserial", "storage", "strict", "table", "truncate", "uid", "update",
  "vault", "virtual", "with", "without"
] as const;

const genericStatementWords = new Set([
  "alter", "begin", "commit", "create", "delete", "drop", "grant",
  "insert", "merge", "pragma", "revoke", "rollback", "select", "truncate",
  "update", "with"
]);

function safeText(value: string, label: string, maximum: number): void {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > maximum ||
    /[\u0000-\u001F\u007F]/u.test(value)
  ) {
    throw new SqlLexicalError("INVALID_INPUT", `${label} is invalid.`);
  }
}

function statements(tokens: readonly string[]): readonly (readonly string[])[] {
  const result: string[][] = [[]];
  for (const token of tokens) {
    if (token === ";") {
      result.push([]);
    } else {
      result[result.length - 1]?.push(token);
    }
  }
  return result.filter((statement) => statement.length > 0);
}

function hasSequence(
  values: readonly string[],
  expected: readonly string[]
): boolean {
  return values.some((_, index) =>
    expected.every((value, offset) => values[index + offset] === value)
  );
}

function qualifiedSchema(
  values: readonly string[],
  schema: string
): boolean {
  return values.some(
    (value, index) =>
      value === schema &&
      values[index + 1] === "." &&
      values[index + 2] !== undefined &&
      values[index + 2] !== "." &&
      values[index + 2] !== "("
  );
}

function tableOption(
  values: readonly string[],
  option: readonly string[]
): boolean {
  if (!hasSequence(values, ["create", "table"])) {
    return false;
  }
  let depth = 0;
  let closing = -1;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === "(") {
      depth += 1;
    } else if (values[index] === ")") {
      depth -= 1;
      if (depth === 0) {
        closing = index;
      }
    }
  }
  return closing >= 0 && hasSequence(values.slice(closing + 1), option);
}

function signalsFor(
  tokens: readonly string[],
  dollarQuote: boolean
): readonly string[] {
  const signals = new Set<string>();
  const groups = statements(tokens);
  if (groups.some((group) => genericStatementWords.has(group[0] ?? ""))) {
    signals.add("sql.generic");
  }
  if (dollarQuote) {
    signals.add("postgresql.dollar_quote");
  }
  for (const group of groups) {
    if (hasSequence(group, ["create", "extension"])) {
      signals.add("postgresql.create_extension");
    }
    if (hasSequence(group, ["language", "plpgsql"])) {
      signals.add("postgresql.plpgsql");
    }
    if (
      hasSequence(group, ["create", "table"]) &&
      group.some((token) =>
        token === "serial" ||
        token === "bigserial" ||
        token === "smallserial"
      )
    ) {
      signals.add("postgresql.serial");
    }
    if (hasSequence(group, ["security", "definer"])) {
      signals.add("postgresql.security_definer");
    }
    if (group.includes("::")) {
      signals.add("postgresql.cast");
    }
    if (group[0] === "pragma") {
      signals.add("sqlite.pragma");
    }
    if (hasSequence(group, ["create", "virtual", "table"])) {
      signals.add("sqlite.virtual_table");
    }
    if (
      hasSequence(group, ["create", "table"]) &&
      group.includes("autoincrement")
    ) {
      signals.add("sqlite.autoincrement");
    }
    if (tableOption(group, ["without", "rowid"])) {
      signals.add("sqlite.without_rowid");
    }
    if (tableOption(group, ["strict"])) {
      signals.add("sqlite.strict_table");
    }
    if (hasSequence(group, ["auth", ".", "uid", "("])) {
      signals.add("supabase.auth_uid");
      signals.add("supabase.auth_schema");
    }
    for (const schema of ["auth", "realtime", "storage", "vault"]) {
      if (
        qualifiedSchema(group, schema) ||
        hasSequence(group, ["create", "schema", schema]) ||
        hasSequence(group, ["on", "schema", schema])
      ) {
        signals.add(`supabase.${schema}_schema`);
      }
    }
  }
  return [...signals].sort(compareCodePoints);
}

export function extractSqlDialectSignals(
  input: SqlDialectSignalInput
): DatabaseDetectionStream {
  safeText(input.streamId, "SQL stream ID", 512);
  safeText(input.kind, "SQL stream kind", 128);
  safeText(input.contentHash, "SQL content hash", 512);
  if (input.path !== undefined) {
    safeText(input.path, "SQL stream path", 4_096);
  }
  if (input.mediaType !== undefined) {
    safeText(input.mediaType, "SQL media type", 256);
  }
  const scanned = scanSqlLexically({
    content: input.content,
    retainedWords,
    ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
    ...(input.maxDiagnostics === undefined
      ? {}
      : { maxDiagnostics: input.maxDiagnostics })
  });
  return {
    streamId: input.streamId,
    kind: input.kind,
    contentHash: input.contentHash,
    signals: signalsFor(scanned.tokens, scanned.dollarQuote),
    evidence: [...input.evidence],
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.mediaType === undefined ? {} : { mediaType: input.mediaType })
  };
}
