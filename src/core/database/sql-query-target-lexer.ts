import { SqlQueryTargetError } from "./sql-query-target-types.js";

const MAX_DOLLAR_TAG_LENGTH = 128;
const WORD_START = /[\p{L}_]/u;
const WORD_CONTINUE = /[\p{L}\p{N}_]/u;

export type SqlQueryTokenKind =
  | "word"
  | "quoted_identifier"
  | "punct"
  | "dynamic"
  | "opaque";

export interface SqlQueryToken {
  readonly kind: SqlQueryTokenKind;
  readonly value?: string;
  readonly normalized?: string;
  readonly start: number;
  readonly end: number;
}

export interface SqlQueryScanResult {
  readonly tokens: readonly SqlQueryToken[];
  readonly malformedOffset?: number;
}

function dollarDelimiterAt(source: string, offset: number): string | undefined {
  if (source[offset] !== "$") return undefined;
  if (source[offset + 1] === "$") return "$$";
  if (!/[A-Za-z_]/u.test(source[offset + 1] ?? "")) return undefined;
  for (let cursor = offset + 2; cursor < source.length; cursor += 1) {
    const current = source[cursor] ?? "";
    if (current === "$") return source.slice(offset, cursor + 1);
    if (!/[A-Za-z0-9_]/u.test(current) || cursor - offset > MAX_DOLLAR_TAG_LENGTH) {
      return undefined;
    }
  }
  return undefined;
}

export function scanSqlQueryTargets(
  source: string,
  maxTokens: number
): SqlQueryScanResult {
  const tokens: SqlQueryToken[] = [];
  const append = (token: SqlQueryToken): void => {
    tokens.push(token);
    if (tokens.length > maxTokens) {
      throw new SqlQueryTargetError("TOKEN_LIMIT", "SQL token limit was exceeded.");
    }
  };
  let index = 0;
  while (index < source.length) {
    const current = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (current === "\uFEFF" || /\s/u.test(current)) {
      index += 1;
    } else if (current === "-" && next === "-") {
      const end = source.indexOf("\n", index + 2);
      index = end < 0 ? source.length : end + 1;
    } else if (current === "/" && next === "*") {
      const start = index;
      let depth = 1;
      index += 2;
      while (index < source.length && depth > 0) {
        if (source[index] === "/" && source[index + 1] === "*") {
          depth += 1;
          index += 2;
        } else if (source[index] === "*" && source[index + 1] === "/") {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      if (depth !== 0) return { tokens: [], malformedOffset: start };
    } else if (current === "'") {
      const start = index;
      index += 1;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "\\" && index + 1 < source.length) {
          index += 2;
        } else if (source[index] === "'" && source[index + 1] === "'") {
          index += 2;
        } else if (source[index] === "'") {
          index += 1;
          closed = true;
          break;
        } else {
          index += 1;
        }
      }
      if (!closed) return { tokens: [], malformedOffset: start };
      append({ kind: "opaque", start, end: index });
    } else if (current === "\"") {
      const start = index;
      let value = "";
      index += 1;
      let closed = false;
      while (index < source.length) {
        if (source[index] === "\"" && source[index + 1] === "\"") {
          value += "\"";
          index += 2;
        } else if (source[index] === "\"") {
          index += 1;
          closed = true;
          break;
        } else {
          value += source[index] ?? "";
          index += 1;
        }
      }
      if (!closed) return { tokens: [], malformedOffset: start };
      append({ kind: "quoted_identifier", value, start, end: index });
    } else {
      const delimiter = dollarDelimiterAt(source, index);
      if (delimiter !== undefined) {
        const start = index;
        const end = source.indexOf(delimiter, index + delimiter.length);
        if (end < 0) return { tokens: [], malformedOffset: start };
        index = end + delimiter.length;
        append({ kind: "opaque", start, end: index });
      } else if (current === "`" || current === "[") {
        const start = index;
        const close = current === "`" ? "`" : "]";
        index += 1;
        while (index < source.length && source[index] !== close) index += 1;
        if (index >= source.length) return { tokens: [], malformedOffset: start };
        index += 1;
        append({ kind: "dynamic", start, end: index });
      } else if (WORD_START.test(current)) {
        const start = index;
        index += 1;
        while (WORD_CONTINUE.test(source[index] ?? "")) index += 1;
        const value = source.slice(start, index);
        append({
          kind: "word",
          value,
          normalized: value.toLowerCase(),
          start,
          end: index
        });
      } else if (
        current === "$" ||
        current === "?" ||
        current === ":" ||
        current === "@"
      ) {
        const start = index;
        index += 1;
        if (current === "$" && source[index] === "{") {
          const close = source.indexOf("}", index + 1);
          index = close < 0 ? source.length : close + 1;
        } else {
          while (/[\p{L}\p{N}_]/u.test(source[index] ?? "")) index += 1;
        }
        append({ kind: "dynamic", start, end: index });
      } else {
        if (".(),;".includes(current)) {
          append({ kind: "punct", value: current, start: index, end: index + 1 });
        }
        index += 1;
      }
    }
  }
  return { tokens };
}
