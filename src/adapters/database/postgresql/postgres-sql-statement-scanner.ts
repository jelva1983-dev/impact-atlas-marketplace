import type { SourceLocation } from "../../../core/domain/evidence.js";

export type PostgresSqlLexicalState =
  | "normal"
  | "single_quote"
  | "double_quote"
  | "line_comment"
  | "block_comment"
  | "dollar_quote";

export interface PostgresSqlLexicalView {
  readonly normalized: string;
  readonly executableOffset?: number;
  readonly dollarBodies: readonly string[];
}

export interface PostgresScannedStatement {
  readonly source: string;
  readonly location: SourceLocation;
}

export interface PostgresSqlScanIssue {
  readonly kind: "statement_limit" | "unterminated_construct";
  readonly state?: PostgresSqlLexicalState;
  readonly location: SourceLocation;
}

export interface PostgresSqlStatementScan {
  readonly statements: readonly PostgresScannedStatement[];
  readonly issues: readonly PostgresSqlScanIssue[];
  readonly metaCommands: readonly SourceLocation[];
  readonly metaCommandsTruncated: boolean;
}

function dollarDelimiterAt(
  source: string,
  offset: number
): string | undefined {
  if (source[offset] !== "$") {
    return undefined;
  }
  return /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(
    source.slice(offset, offset + 130)
  )?.[0];
}

function isEscapeStringQuote(source: string, quoteOffset: number): boolean {
  const prefix = source[quoteOffset - 1];
  if (prefix !== "E" && prefix !== "e") {
    return false;
  }
  const beforePrefix = source[quoteOffset - 2];
  return beforePrefix === undefined || !/[A-Za-z0-9_$]/u.test(beforePrefix);
}

export function postgresSqlLexicalView(
  source: string,
  captureBodies = true
): PostgresSqlLexicalView {
  const output: string[] = [];
  const dollarBodies: string[] = [];
  let state: PostgresSqlLexicalState = "normal";
  let blockDepth = 0;
  let dollarDelimiter = "";
  let dollarBodyStart = 0;
  let singleQuoteBackslashEscapes = false;
  let executableOffset: number | undefined;
  let index = 0;

  const executable = (value: string): void => {
    executableOffset ??= index;
    output.push(value);
  };

  while (index < source.length) {
    const current = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (state === "normal") {
      if (current === "\uFEFF" || /\s/u.test(current)) {
        output.push(" ");
      } else if (current === "-" && next === "-") {
        output.push(" ");
        state = "line_comment";
        index += 1;
      } else if (current === "/" && next === "*") {
        output.push(" ");
        state = "block_comment";
        blockDepth = 1;
        index += 1;
      } else if (current === "'") {
        executable("<STRING>");
        singleQuoteBackslashEscapes = isEscapeStringQuote(source, index);
        state = "single_quote";
      } else if (current === "\"") {
        executable("<IDENT>");
        state = "double_quote";
      } else {
        const delimiter = dollarDelimiterAt(source, index);
        if (delimiter === undefined) {
          executable(current.toUpperCase());
        } else {
          executable("<DOLLAR_BODY>");
          state = "dollar_quote";
          dollarDelimiter = delimiter;
          dollarBodyStart = index + delimiter.length;
          index += delimiter.length - 1;
        }
      }
    } else if (state === "single_quote") {
      if (
        singleQuoteBackslashEscapes &&
        current === "\\" &&
        next !== ""
      ) {
        index += 1;
      } else if (current === "'" && next === "'") {
        index += 1;
      } else if (current === "'") {
        state = "normal";
      }
    } else if (state === "double_quote") {
      if (current === "\"" && next === "\"") {
        index += 1;
      } else if (current === "\"") {
        state = "normal";
      }
    } else if (state === "line_comment") {
      if (current === "\n") {
        output.push(" ");
        state = "normal";
      }
    } else if (state === "block_comment") {
      if (current === "/" && next === "*") {
        blockDepth += 1;
        index += 1;
      } else if (current === "*" && next === "/") {
        blockDepth -= 1;
        index += 1;
        if (blockDepth === 0) {
          output.push(" ");
          state = "normal";
        }
      }
    } else if (source.startsWith(dollarDelimiter, index)) {
      if (captureBodies) {
        dollarBodies.push(source.slice(dollarBodyStart, index));
      }
      state = "normal";
      index += dollarDelimiter.length - 1;
    }
    index += 1;
  }

  return {
    normalized: output.join("").replace(/\s+/gu, " ").trim(),
    ...(executableOffset === undefined ? {} : { executableOffset }),
    dollarBodies
  };
}

function locationResolver(source: string, path: string) {
  const lineStarts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\n") {
      lineStarts.push(index + 1);
    }
  }
  const point = (offset: number): readonly [number, number] => {
    let low = 0;
    let high = lineStarts.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((lineStarts[middle] ?? 0) <= offset) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const lineIndex = Math.max(0, low - 1);
    return [lineIndex + 1, offset - (lineStarts[lineIndex] ?? 0) + 1];
  };
  return (start: number, end: number): SourceLocation => {
    const [startLine, startColumn] = point(start);
    const [endLine, endColumn] = point(end);
    return { path, startLine, startColumn, endLine, endColumn };
  };
}

export function scanPostgresSqlStatements(
  source: string,
  path: string,
  maximumStatements: number,
  maximumMetaCommands = 64
): PostgresSqlStatementScan {
  const statements: PostgresScannedStatement[] = [];
  const issues: PostgresSqlScanIssue[] = [];
  const metaCommands: SourceLocation[] = [];
  const locate = locationResolver(source, path);
  let state: PostgresSqlLexicalState = "normal";
  let blockDepth = 0;
  let dollarDelimiter = "";
  let statementStart = 0;
  let lineHasContent = false;
  let singleQuoteBackslashEscapes = false;
  let metaCommandsTruncated = false;
  let index = 0;

  const append = (end: number): boolean => {
    const candidate = source.slice(statementStart, end);
    const view = postgresSqlLexicalView(candidate);
    if (view.executableOffset === undefined) {
      return true;
    }
    const start = statementStart + view.executableOffset;
    if (statements.length >= maximumStatements) {
      issues.push({
        kind: "statement_limit",
        location: locate(start, end)
      });
      return false;
    }
    statements.push({ source: candidate, location: locate(start, end) });
    return true;
  };

  while (index < source.length) {
    const current = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (current === "\n") {
      lineHasContent = false;
    }
    if (state === "normal") {
      if (current === "'") {
        singleQuoteBackslashEscapes = isEscapeStringQuote(source, index);
        state = "single_quote";
        lineHasContent = true;
      } else if (current === "\"") {
        state = "double_quote";
        lineHasContent = true;
      } else if (current === "-" && next === "-") {
        state = "line_comment";
        index += 1;
      } else if (current === "/" && next === "*") {
        state = "block_comment";
        blockDepth = 1;
        index += 1;
      } else {
        const delimiter = dollarDelimiterAt(source, index);
        if (delimiter !== undefined) {
          state = "dollar_quote";
          dollarDelimiter = delimiter;
          lineHasContent = true;
          index += delimiter.length - 1;
        } else if (current === "\\" && !lineHasContent) {
          const lineEnd = source.indexOf("\n", index);
          if (metaCommands.length < maximumMetaCommands) {
            metaCommands.push(locate(
              index,
              lineEnd === -1 ? source.length : lineEnd
            ));
          } else {
            metaCommandsTruncated = true;
          }
          lineHasContent = true;
        } else if (current === ";") {
          if (!append(index)) {
            return {
              statements,
              issues,
              metaCommands,
              metaCommandsTruncated
            };
          }
          statementStart = index + 1;
          lineHasContent = true;
        } else if (
          current !== "\uFEFF" &&
          current !== "\r" &&
          current !== "\n" &&
          !/\s/u.test(current)
        ) {
          lineHasContent = true;
        }
      }
    } else if (state === "single_quote") {
      if (
        singleQuoteBackslashEscapes &&
        current === "\\" &&
        next !== ""
      ) {
        index += 1;
      } else if (current === "'" && next === "'") {
        index += 1;
      } else if (current === "'") {
        state = "normal";
      }
    } else if (state === "double_quote") {
      if (current === "\"" && next === "\"") {
        index += 1;
      } else if (current === "\"") {
        state = "normal";
      }
    } else if (state === "line_comment") {
      if (current === "\n") {
        state = "normal";
      }
    } else if (state === "block_comment") {
      if (current === "/" && next === "*") {
        blockDepth += 1;
        index += 1;
      } else if (current === "*" && next === "/") {
        blockDepth -= 1;
        index += 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      }
    } else if (source.startsWith(dollarDelimiter, index)) {
      state = "normal";
      index += dollarDelimiter.length - 1;
    }
    index += 1;
  }

  append(source.length);
  if (state !== "normal" && state !== "line_comment") {
    issues.push({
      kind: "unterminated_construct",
      state,
      location: locate(statementStart, source.length)
    });
  }
  return {
    statements,
    issues,
    metaCommands,
    metaCommandsTruncated
  };
}
