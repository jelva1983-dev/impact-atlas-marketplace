import type { Evidence, SourceLocation } from "../domain/evidence.js";
import {
  scanSqlQueryTargets,
  type SqlQueryToken
} from "./sql-query-target-lexer.js";
import {
  validateSqlQueryTargetInput,
  type SqlQueryTargetLimits
} from "./sql-query-target-validation.js";
import {
  SqlQueryTargetError,
  type SqlIdentifierPart,
  type SqlQueryDiagnostic,
  type SqlQueryExtractionStatus,
  type SqlQueryOperation,
  type SqlQueryTarget,
  type SqlQueryTargetAnalysis,
  type SqlQueryTargetInput,
  type SqlQueryUncertainty
} from "./sql-query-target-types.js";

const HARD_MAX_IDENTIFIER_PARTS = 16;
const HARD_MAX_IDENTIFIER_BYTES = 512;
const MAX_QUERY_NESTING = 24;
const MAX_CTES = 128;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;
const FORBIDDEN_TARGET_WORDS = new Set([
  "from", "join", "on", "where", "group", "order", "having", "limit",
  "offset", "union", "intersect", "except", "returning", "set", "values",
  "select", "insert", "update", "delete", "call", "into", "as", "using",
  "only", "lateral"
]);
const FROM_LIST_END_WORDS = new Set([
  "where", "group", "order", "having", "limit", "offset", "union",
  "intersect", "except", "returning", "set", "values"
]);

interface MutableResult {
  readonly targets: SqlQueryTarget[];
  readonly diagnostics: SqlQueryDiagnostic[];
  readonly evidence: readonly Evidence[];
  readonly path: string;
  readonly lineStarts: readonly number[];
  readonly limits: SqlQueryTargetLimits;
  supportedStatements: number;
}

function lineStarts(source: string): readonly number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineAndColumn(starts: readonly number[], offset: number): [number, number] {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if ((starts[middle] ?? 0) <= offset) low = middle + 1;
    else high = middle - 1;
  }
  const lineIndex = Math.max(0, high);
  return [lineIndex + 1, offset - (starts[lineIndex] ?? 0) + 1];
}

function location(result: MutableResult, start: number, end: number): SourceLocation {
  const [startLine, startColumn] = lineAndColumn(result.lineStarts, start);
  const [endLine, endColumn] = lineAndColumn(result.lineStarts, end);
  return { path: result.path, startLine, startColumn, endLine, endColumn };
}

function diagnostic(
  result: MutableResult,
  code: SqlQueryDiagnostic["code"],
  uncertainty: SqlQueryUncertainty,
  message: string,
  token?: SqlQueryToken
): void {
  result.diagnostics.push({
    code,
    uncertainty,
    message,
    ...(token === undefined ? {} : { location: location(result, token.start, token.end) })
  });
  if (result.diagnostics.length > result.limits.maxDiagnostics) {
    throw new SqlQueryTargetError(
      "DIAGNOSTIC_LIMIT",
      "SQL query diagnostic limit was exceeded."
    );
  }
}

function identifierPart(token: SqlQueryToken): SqlIdentifierPart | undefined {
  if (token.kind === "quoted_identifier") {
    const value = token.value ?? "";
    return value.length === 0 || CONTROL_CHARACTER.test(value)
      ? undefined
      : { value, quoted: true };
  }
  if (
    token.kind === "word" &&
    token.value !== undefined &&
    !FORBIDDEN_TARGET_WORDS.has(token.normalized ?? "")
  ) {
    return { value: token.value, quoted: false };
  }
  return undefined;
}

function punctuation(token: SqlQueryToken | undefined, value: string): boolean {
  return token?.kind === "punct" && token.value === value;
}

function visibleName(part: SqlIdentifierPart): string {
  return part.quoted ? part.value : part.value.replace(/[A-Z]/gu, letter => letter.toLowerCase());
}

function addTarget(
  statement: readonly SqlQueryToken[],
  startIndex: number,
  operation: SqlQueryOperation,
  result: MutableResult,
  rejectFunction: boolean,
  visibleCtes?: ReadonlySet<string>,
  targetKind?: SqlQueryTarget["targetKind"]
): number {
  const first = statement[startIndex];
  if (first === undefined) {
    diagnostic(
      result,
      "ambiguous_target",
      "ambiguous",
      "A required query target is missing."
    );
    return startIndex;
  }
  if (rejectFunction && first.normalized === "lateral" && punctuation(statement[startIndex + 1], "("))
    return startIndex + 1;
  if (first.kind === "dynamic") {
    diagnostic(result, "dynamic_target", "dynamic", "A query target is dynamic.", first);
    return startIndex;
  }
  if (first.kind === "opaque") {
    diagnostic(result, "ambiguous_target", "ambiguous", "A query target is not static.", first);
    return startIndex;
  }
  if (first.kind === "punct" && first.value === "(") return startIndex;

  const parts: SqlIdentifierPart[] = [];
  let cursor = startIndex;
  let last: SqlQueryToken | undefined;
  while (cursor < statement.length) {
    const current = statement[cursor];
    const part = current === undefined ? undefined : identifierPart(current);
    if (part === undefined) break;
    if (Buffer.byteLength(part.value, "utf8") > HARD_MAX_IDENTIFIER_BYTES) {
      throw new SqlQueryTargetError(
        "IDENTIFIER_LIMIT",
        "A SQL identifier exceeds its hard byte limit."
      );
    }
    parts.push(part);
    last = current;
    if (parts.length > HARD_MAX_IDENTIFIER_PARTS) {
      throw new SqlQueryTargetError(
        "IDENTIFIER_LIMIT",
        "A qualified SQL identifier has too many parts."
      );
    }
    if (!punctuation(statement[cursor + 1], ".")) break;
    const nextPart = statement[cursor + 2];
    if (nextPart === undefined || identifierPart(nextPart) === undefined) {
      diagnostic(
        result, "ambiguous_target", "ambiguous", "A qualified query target is incomplete.",
        statement[cursor + 1]
      );
      return cursor + 1;
    }
    cursor += 2;
  }
  if (parts.length === 0 || last === undefined || first === undefined) {
    diagnostic(result, "ambiguous_target", "ambiguous", "A query target is ambiguous.", first);
    return startIndex;
  }
  const following = statement[cursor + 1];
  if (
    (following?.kind === "dynamic" && following.start === last.end) ||
    (rejectFunction && punctuation(following, "("))
  ) {
    diagnostic(
      result,
      following?.kind === "dynamic" ? "dynamic_target" : "ambiguous_target",
      following?.kind === "dynamic" ? "dynamic" : "ambiguous",
      following?.kind === "dynamic"
        ? "A query target is dynamic."
        : "A callable expression is not a static query target.",
      first
    );
    return cursor;
  }
  if (operation === "reads" && parts.length === 1 && visibleCtes?.has(visibleName(parts[0]!))) return cursor;
  result.targets.push({
    ordinal: result.targets.length,
    operation,
    ...(targetKind === undefined ? {} : { targetKind }),
    identifier: { parts },
    confidence: "confirmed_syntax",
    location: location(result, first.start, last.end),
    evidence: result.evidence
  });
  if (result.targets.length > result.limits.maxTargets) {
    throw new SqlQueryTargetError("TARGET_LIMIT", "SQL query target limit was exceeded.");
  }
  return cursor;
}

function tokenDepths(
  statement: readonly SqlQueryToken[]
): readonly number[] | undefined {
  const depths: number[] = [];
  let depth = 0;
  for (const token of statement) {
    if (punctuation(token, ")")) {
      depth -= 1;
      if (depth < 0) return undefined;
    }
    depths.push(depth);
    if (punctuation(token, "(")) depth += 1;
  }
  return depth === 0 ? depths : undefined;
}

function cteStatements(statement: readonly SqlQueryToken[], depths: readonly number[]) {
  const recursive = statement[1]?.normalized === "recursive";
  let cursor = recursive ? 2 : 1;
  const ctes: { name: string; from: number; to: number }[] = [];
  const names = new Set<string>();
  const closeAt = (start: number) => statement.findIndex((token, index) =>
    index > start && depths[index] === 0 && punctuation(token, ")"));
  while (ctes.length < MAX_CTES) {
    const token = statement[cursor++];
    const part = token && identifierPart(token);
    if (!part) break;
    const name = visibleName(part);
    if (names.has(name)) break;
    names.add(name);
    if (punctuation(statement[cursor], "(")) {
      const end = closeAt(cursor);
      if (end < 0 || !statement.slice(cursor + 1, end).every((column, i) =>
        i % 2 === 0 ? identifierPart(column) !== undefined : punctuation(column, ",")) ||
        (end - cursor) % 2 !== 0) break;
      cursor = end + 1;
    }
    if (statement[cursor++]?.normalized !== "as") break;
    if (statement[cursor]?.normalized === "not" && statement[cursor + 1]?.normalized === "materialized") cursor++;
    if (statement[cursor]?.normalized === "materialized") cursor++;
    if (!punctuation(statement[cursor], "(")) break;
    const end = closeAt(cursor);
    if (end <= cursor + 1) break;
    ctes.push({ name, from: cursor + 1, to: end });
    cursor = end + 1;
    if (!punctuation(statement[cursor], ",")) {
      if (cursor >= statement.length) break;
      return { ctes, recursive, main: cursor };
    }
    cursor++;
  }
  return undefined;
}

const transactionStatement = /^(?:begin(?: (?:work|transaction))?(?: (?:isolation level (?:serializable|repeatable read|read committed|read uncommitted)|read (?:only|write)|(?:not )?deferrable)(?:,? (?:isolation level (?:serializable|repeatable read|read committed|read uncommitted)|read (?:only|write)|(?:not )?deferrable))*)?|(?:commit|rollback)(?: (?:work|transaction))?(?: and (?:no )?chain)?)$/iu;

/** Accepts only transaction statements which name no database object. */
export function isTargetlessTransaction(sql: string): boolean {
  return transactionStatement.test(sql.trim().replace(/;$/u, "").trim().replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ", "));
}

function parsePrivilege(statement: readonly SqlQueryToken[], result: MutableResult, kind: "grant" | "revoke"): boolean {
  const depths = tokenDepths(statement);
  if (!depths) return false;
  const on = statement.findIndex((token, index) => depths[index] === 0 && token.normalized === "on");
  if (on < 2) return false;
  let start = on + 1;
  const category = statement[start]?.normalized;
  let targetKind: SqlQueryTarget["targetKind"];
  if (category === "all" && ["tables", "sequences"].includes(statement[start + 1]?.normalized ?? "") &&
      statement[start + 2]?.normalized === "in" && statement[start + 3]?.normalized === "schema") {
    start += 4;
    targetKind = "schema";
  } else if (category === "schema" || category === "table" || category === "sequence") {
    targetKind = category === "table" ? "relation" : category;
    start++;
  } else {
    return false;
  }
  const end = statement.findIndex((token, index) => index > start && depths[index] === 0 &&
    token.normalized === (kind === "grant" ? "to" : "from"));
  if (end < 0 || end >= statement.length - 1) return false;
  const targets = statement.slice(start, end);
  const names: number[] = [];
  for (let cursor = 0; cursor < targets.length;) {
    const first = targets[cursor];
    if (!first || !identifierPart(first)) return false;
    names.push(cursor++);
    while (targetKind !== "schema" && punctuation(targets[cursor], ".")) {
      cursor++;
      const next = targets[cursor++];
      if (!next || !identifierPart(next)) return false;
    }
    if (cursor === targets.length) break;
    if (!punctuation(targets[cursor++], ",") || cursor === targets.length) return false;
  }
  if (names.length === 0) return false;
  for (const name of names) addTarget(targets, name, "references", result, false, undefined, targetKind);
  return true;
}

function parseTriggerAdjustment(statement: readonly SqlQueryToken[], result: MutableResult): boolean {
  if (statement[1]?.normalized !== "table") return false;
  let start = 2;
  if (statement[start]?.normalized === "if" && statement[start + 1]?.normalized === "exists") start += 2;
  if (statement[start]?.normalized === "only") start++;
  const first = statement[start];
  if (!first || !identifierPart(first)) return false;
  let action = start + 1;
  while (punctuation(statement[action], ".")) {
    const next = statement[action + 1];
    if (!next || !identifierPart(next)) return false;
    action += 2;
  }
  if (statement.length !== action + 3 || !["enable", "disable"].includes(statement[action]?.normalized ?? "") ||
      statement[action + 1]?.normalized !== "trigger" || !identifierPart(statement[action + 2]!)) return false;
  addTarget(statement, start, "references", result, false, undefined, "table");
  return true;
}

function parseStatement(
  statement: readonly SqlQueryToken[],
  result: MutableResult,
  visibleCtes: ReadonlySet<string> = new Set(),
  nesting = 0
): void {
  const initialDiagnostics = result.diagnostics.length;
  const firstIndex = 0;
  const first = statement[firstIndex];
  if (first === undefined) return;
  if (nesting >= MAX_QUERY_NESTING) {
    diagnostic(result, "unsupported_statement", "unsupported", "The SQL query nesting limit was exceeded.", first);
    return;
  }
  const kind = first.kind === "word" ? first.normalized : undefined;
  if (kind === "with") {
    const depths = tokenDepths(statement);
    const parsed = depths && cteStatements(statement, depths);
    if (!parsed) {
      diagnostic(result, "unsupported_statement", "unsupported", "The WITH statement shape is unsupported.", first);
      return;
    }
    const aliases = new Set(visibleCtes);
    if (parsed.recursive) for (const cte of parsed.ctes) aliases.add(cte.name);
    for (const cte of parsed.ctes) {
      parseStatement(statement.slice(cte.from, cte.to), result, aliases, nesting + 1);
      aliases.add(cte.name);
    }
    parseStatement(statement.slice(parsed.main), result, aliases, nesting + 1);
    return;
  }
  if (kind === "begin" || kind === "commit" || kind === "rollback") {
    if (statement.every(token => token.kind === "word" || punctuation(token, ",")) &&
        isTargetlessTransaction(statement.map(token => token.value).join(" "))) {
      result.supportedStatements++;
      return;
    }
  }
  if (((kind === "grant" || kind === "revoke") && parsePrivilege(statement, result, kind)) ||
      (kind === "alter" && parseTriggerAdjustment(statement, result))) {
    result.supportedStatements++;
    return;
  }
  if (
    kind !== "select" &&
    kind !== "insert" &&
    kind !== "update" &&
    kind !== "delete" &&
    kind !== "call"
  ) {
    diagnostic(
      result, "unsupported_statement", "unsupported",
      "The SQL statement kind is unsupported.", first
    );
    return;
  }
  const depths = tokenDepths(statement);
  if (depths === undefined) {
    diagnostic(result, "malformed_sql", "ambiguous", "SQL parentheses are unbalanced.", first);
    return;
  }
  let mainDeleteFrom = -1;
  let mainDeleteUsing = -1;
  if (kind === "call") {
    const targetEnd = addTarget(
      statement, firstIndex + 1, "executes", result, false
    );
    const open = statement[targetEnd + 1]?.value === "("
      ? targetEnd + 1
      : -1;
    const close = statement.findIndex((token, index) =>
      index > open && punctuation(token, ")") && depths[index] === 0
    );
    if (open < 0 || close !== statement.length - 1) {
      diagnostic(
        result, "ambiguous_target", "ambiguous",
        "A CALL target requires one complete invocation argument list.", first
      );
    }
  } else if (kind === "select") {
    const into = statement.findIndex((token, index) =>
      index > firstIndex && depths[index] === 0 && token.normalized === "into"
    );
    if (into >= 0) {
      addTarget(statement, into + 1, "writes", result, false);
      diagnostic(
        result, "unsupported_statement", "unsupported",
        "SELECT INTO semantics require an explicitly bound SQL dialect.",
        statement[into]
      );
    }
  } else if (kind === "update") {
    addTarget(statement, firstIndex + 1, "writes", result, false);
    const set = statement.findIndex((token, index) =>
      index > firstIndex && depths[index] === 0 && token.normalized === "set"
    );
    const comma = statement.findIndex((token, index) =>
      index > firstIndex &&
      (set < 0 || index < set) &&
      depths[index] === 0 &&
      token.value === ","
    );
    if (set < 0 || comma >= 0) {
      diagnostic(
        result, "unsupported_statement", "unsupported",
        "The UPDATE target form is incomplete or unsupported.", first
      );
    }
  } else if (kind === "insert") {
    const into = statement.findIndex((token, index) =>
      index > firstIndex && depths[index] === 0 && token.normalized === "into"
    );
    if (into < 0) {
      diagnostic(result, "ambiguous_target", "ambiguous", "An INSERT target is missing.", first);
    } else {
      addTarget(statement, into + 1, "writes", result, false);
    }
  } else if (kind === "delete") {
    mainDeleteFrom = statement.findIndex((token, index) =>
      index > firstIndex && depths[index] === 0 && token.normalized === "from"
    );
    if (mainDeleteFrom < 0) {
      diagnostic(result, "ambiguous_target", "ambiguous", "A DELETE target is missing.", first);
    } else {
      addTarget(statement, mainDeleteFrom + 1, "writes", result, false);
      mainDeleteUsing = statement.findIndex((token, index) =>
        index > mainDeleteFrom &&
        depths[index] === 0 &&
        token.normalized === "using"
      );
      const deleteBoundary = statement.findIndex((token, index) =>
        index > mainDeleteFrom &&
        depths[index] === 0 &&
        (index === mainDeleteUsing ||
          FROM_LIST_END_WORDS.has(token.normalized ?? ""))
      );
      const multipleTargets = statement.findIndex((token, index) =>
        index > mainDeleteFrom &&
        (deleteBoundary < 0 || index < deleteBoundary) &&
        depths[index] === 0 &&
        token.value === ","
      );
      if (statement[firstIndex + 1]?.normalized !== "from") {
        diagnostic(
          result, "unsupported_statement", "unsupported",
          "The DELETE target form is unsupported.", first
        );
      }
      if (multipleTargets >= 0) {
        diagnostic(
          result, "unsupported_statement", "unsupported",
          "Multiple DELETE write targets are unsupported.",
          statement[multipleTargets]
        );
      }
    }
  }

  const selectAtDepth = new Set<number>();
  const fromListAtDepth = new Set<number>();
  for (let index = firstIndex; index < statement.length; index += 1) {
    const token = statement[index];
    const depth = depths[index] ?? 0;
    if (token?.normalized === "select") selectAtDepth.add(depth);
    if (punctuation(token, ")")) {
      selectAtDepth.delete(depth + 1);
      fromListAtDepth.delete(depth + 1);
    }
    if (token?.normalized === "with" && punctuation(statement[index - 1], "(")) {
      const end = statement.findIndex((next, position) =>
        position > index && depths[position] === depth - 1 && punctuation(next, ")"));
      if (end > index) {
        parseStatement(statement.slice(index, end), result, visibleCtes, nesting + 1);
        index = end;
        continue;
      }
    }
    if (
      token?.normalized !== undefined &&
      FROM_LIST_END_WORDS.has(token.normalized)
    ) {
      fromListAtDepth.delete(depth);
    }
    if (token?.value === "," && fromListAtDepth.has(depth)) {
      index = addTarget(statement, index + 1, "reads", result, true, visibleCtes);
      continue;
    }
    const relational =
      token?.normalized === "from" ||
      token?.normalized === "join" ||
      index === mainDeleteUsing;
    if (!relational || index === mainDeleteFrom) continue;
    const validContext =
      selectAtDepth.has(depth) ||
      (depth === 0 && (kind === "update" || kind === "delete"));
    if (validContext) {
      index = addTarget(statement, index + 1, "reads", result, true, visibleCtes);
      if (token?.normalized === "from" || index === mainDeleteUsing) {
        fromListAtDepth.add(depth);
      }
    }
  }
  if (result.diagnostics.length === initialDiagnostics) {
    result.supportedStatements += 1;
  }
}

function statusFor(result: MutableResult): SqlQueryExtractionStatus {
  if (result.diagnostics.length === 0) return "supported";
  if (result.targets.length > 0 || result.supportedStatements > 0) {
    return "partial";
  }
  if (result.diagnostics.some((item) => item.uncertainty !== "unsupported")) {
    return "ambiguous";
  }
  return "unsupported";
}

export function extractSqlQueryTargets(
  input: SqlQueryTargetInput
): SqlQueryTargetAnalysis {
  const limits = validateSqlQueryTargetInput(input);
  const starts = lineStarts(input.content);
  const path = input.path ?? input.evidence[0]?.location?.path ?? "<sql>";
  const result: MutableResult = {
    targets: [],
    diagnostics: [],
    evidence: input.evidence,
    path,
    lineStarts: starts,
    limits,
    supportedStatements: 0
  };
  const scanned = scanSqlQueryTargets(input.content, limits.maxTokens);
  if (scanned.malformedOffset !== undefined) {
    diagnostic(
      result,
      "malformed_sql",
      "ambiguous",
      "SQL contains an unterminated lexical construct.",
      { kind: "opaque", start: scanned.malformedOffset, end: scanned.malformedOffset + 1 }
    );
  } else {
    let statement: SqlQueryToken[] = [];
    for (const token of scanned.tokens) {
      if (punctuation(token, ";")) {
        if (statement.length > 0) parseStatement(statement, result);
        statement = [];
      } else {
        statement.push(token);
      }
    }
    if (statement.length > 0) parseStatement(statement, result);
    if (result.supportedStatements === 0 && result.diagnostics.length === 0) {
      diagnostic(result, "no_statements", "unsupported", "No SQL statements were found.");
    }
  }
  const uncertainty = [...new Set(result.diagnostics.map((item) => item.uncertainty))]
    .sort() as SqlQueryUncertainty[];
  return {
    contentHash: input.contentHash,
    ...(input.path === undefined ? {} : { path: input.path }),
    status: statusFor(result),
    uncertainty,
    targets: result.targets,
    diagnostics: result.diagnostics,
    truncated: false
  };
}

export type {
  SqlIdentifierPart, SqlQueryDiagnostic, SqlQueryExtractionStatus,
  SqlQueryOperation, SqlQueryTarget, SqlQueryTargetAnalysis,
  SqlQueryTargetInput, SqlQueryUncertainty
} from "./sql-query-target-types.js";
export {
  DEFAULT_SQL_QUERY_MAX_BYTES, DEFAULT_SQL_QUERY_MAX_DIAGNOSTICS,
  DEFAULT_SQL_QUERY_MAX_TARGETS, DEFAULT_SQL_QUERY_MAX_TOKENS,
  HARD_SQL_QUERY_MAX_BYTES, HARD_SQL_QUERY_MAX_DIAGNOSTICS,
  HARD_SQL_QUERY_MAX_TARGETS, HARD_SQL_QUERY_MAX_TOKENS,
  SqlQueryTargetError
} from "./sql-query-target-types.js";
