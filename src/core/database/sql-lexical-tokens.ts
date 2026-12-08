export const DEFAULT_SQL_LEXER_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SQL_LEXER_MAX_TOKENS = 100_000;
export const DEFAULT_SQL_LEXER_MAX_DIAGNOSTICS = 32;
export const HARD_SQL_LEXER_MAX_BYTES = 16 * 1024 * 1024;
export const HARD_SQL_LEXER_MAX_TOKENS = 500_000;
export const HARD_SQL_LEXER_MAX_DIAGNOSTICS = 256;

const HARD_SQL_LEXER_MAX_RETAINED_WORDS = 1_024;
const HARD_SQL_LEXER_MAX_WORD_LENGTH = 64;
const MAX_DOLLAR_TAG_LENGTH = 128;

export type SqlLexicalErrorCode =
  | "INVALID_INPUT"
  | "INVALID_LIMIT"
  | "INPUT_TOO_LARGE"
  | "TOKEN_LIMIT"
  | "DIAGNOSTIC_LIMIT"
  | "MALFORMED_SQL";

export class SqlLexicalError extends Error {
  readonly code: SqlLexicalErrorCode;

  constructor(code: SqlLexicalErrorCode, message: string) {
    super(message);
    this.name = "SqlLexicalError";
    this.code = code;
  }
}

export interface SqlLexicalScanInput {
  readonly content: string;
  readonly retainedWords: readonly string[];
  readonly maxBytes?: number;
  readonly maxTokens?: number;
  readonly maxDiagnostics?: number;
}

export interface SqlLexicalTokens {
  readonly tokens: readonly string[];
  readonly dollarQuote: boolean;
}

type ScannerState =
  | "normal"
  | "single_quote"
  | "double_quote"
  | "backtick_quote"
  | "bracket_quote"
  | "line_comment"
  | "block_comment"
  | "dollar_quote";

function boundedLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
  label: string
): number {
  const selected = value ?? fallback;
  if (
    !Number.isSafeInteger(selected) ||
    selected <= 0 ||
    selected > hardMaximum
  ) {
    throw new SqlLexicalError(
      "INVALID_LIMIT",
      `${label} must be a positive safe integer no greater than ${hardMaximum}.`
    );
  }
  return selected;
}

function retainedWordSet(words: readonly string[]): ReadonlySet<string> {
  if (words.length > HARD_SQL_LEXER_MAX_RETAINED_WORDS) {
    throw new SqlLexicalError(
      "INVALID_INPUT",
      "SQL lexer retained-word allowlist is too large."
    );
  }
  const result = new Set<string>();
  for (const word of words) {
    if (
      word.length === 0 ||
      word.length > HARD_SQL_LEXER_MAX_WORD_LENGTH ||
      !/^[a-z][a-z0-9_]*$/u.test(word)
    ) {
      throw new SqlLexicalError(
        "INVALID_INPUT",
        "SQL lexer retained-word allowlist is invalid."
      );
    }
    result.add(word);
  }
  return result;
}

function dollarDelimiterAt(source: string, offset: number): string | undefined {
  if (source[offset] !== "$") {
    return undefined;
  }
  if (source[offset + 1] === "$") {
    return "$$";
  }
  if (!/[A-Za-z_]/u.test(source[offset + 1] ?? "")) {
    return undefined;
  }
  for (let cursor = offset + 2; cursor < source.length; cursor += 1) {
    const current = source[cursor] ?? "";
    if (current === "$") {
      return source.slice(offset, cursor + 1);
    }
    if (
      !/[A-Za-z0-9_]/u.test(current) ||
      cursor - offset > MAX_DOLLAR_TAG_LENGTH
    ) {
      throw new SqlLexicalError(
        "MALFORMED_SQL",
        "SQL contains an invalid or overlong dollar-quote delimiter."
      );
    }
  }
  return undefined;
}

export function scanSqlLexically(
  input: SqlLexicalScanInput
): SqlLexicalTokens {
  const maxBytes = boundedLimit(
    input.maxBytes,
    DEFAULT_SQL_LEXER_MAX_BYTES,
    HARD_SQL_LEXER_MAX_BYTES,
    "SQL lexer maxBytes"
  );
  const maxTokens = boundedLimit(
    input.maxTokens,
    DEFAULT_SQL_LEXER_MAX_TOKENS,
    HARD_SQL_LEXER_MAX_TOKENS,
    "SQL lexer maxTokens"
  );
  const maxDiagnostics = boundedLimit(
    input.maxDiagnostics,
    DEFAULT_SQL_LEXER_MAX_DIAGNOSTICS,
    HARD_SQL_LEXER_MAX_DIAGNOSTICS,
    "SQL lexer maxDiagnostics"
  );
  if (Buffer.byteLength(input.content, "utf8") > maxBytes) {
    throw new SqlLexicalError(
      "INPUT_TOO_LARGE",
      "SQL content exceeds the configured byte limit."
    );
  }

  const retainedWords = retainedWordSet(input.retainedWords);
  const tokens: string[] = [];
  let state: ScannerState = "normal";
  let word = "";
  let dollarDelimiter = "";
  let blockDepth = 0;
  let diagnostics = 0;
  let dollarQuote = false;
  let index = 0;

  const diagnostic = (): void => {
    diagnostics += 1;
    if (diagnostics > maxDiagnostics) {
      throw new SqlLexicalError(
        "DIAGNOSTIC_LIMIT",
        "SQL lexical diagnostics exceed the configured limit."
      );
    }
  };
  const token = (value: string): void => {
    tokens.push(value);
    if (tokens.length > maxTokens) {
      throw new SqlLexicalError(
        "TOKEN_LIMIT",
        "SQL tokens exceed the configured limit."
      );
    }
  };
  const flushWord = (): void => {
    if (word !== "") {
      token(retainedWords.has(word) ? word : "_");
      word = "";
    }
  };

  while (index < input.content.length) {
    const current = input.content[index] ?? "";
    const next = input.content[index + 1] ?? "";
    if (state === "normal") {
      if (current === "\uFEFF" || /\s/u.test(current)) {
        flushWord();
      } else if (current === "-" && next === "-") {
        flushWord();
        state = "line_comment";
        index += 1;
      } else if (current === "/" && next === "*") {
        flushWord();
        state = "block_comment";
        blockDepth = 1;
        index += 1;
      } else if (current === "'") {
        flushWord();
        token("_");
        state = "single_quote";
      } else if (current === "\"" || current === "`" || current === "[") {
        flushWord();
        token("_");
        state = current === "\""
          ? "double_quote"
          : current === "`"
            ? "backtick_quote"
            : "bracket_quote";
      } else {
        const delimiter = dollarDelimiterAt(input.content, index);
        if (delimiter !== undefined) {
          flushWord();
          token("_");
          dollarQuote = true;
          dollarDelimiter = delimiter;
          state = "dollar_quote";
          index += delimiter.length - 1;
        } else if (/[A-Za-z0-9_]/u.test(current)) {
          word += current.toLowerCase();
        } else {
          flushWord();
          if (current === ":" && next === ":") {
            token("::");
            index += 1;
          } else if (".(),;".includes(current)) {
            token(current);
          }
        }
      }
    } else if (state === "single_quote") {
      if (current === "\\" && next !== "") {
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
    } else if (state === "backtick_quote") {
      if (current === "`" && next === "`") {
        index += 1;
      } else if (current === "`") {
        state = "normal";
      }
    } else if (state === "bracket_quote") {
      if (current === "]" && next === "]") {
        index += 1;
      } else if (current === "]") {
        state = "normal";
      }
    } else if (state === "line_comment") {
      if (current === "\n") {
        state = "normal";
      }
    } else if (state === "block_comment") {
      if (current === "/" && next === "*") {
        blockDepth += 1;
        if (blockDepth > maxDiagnostics) {
          diagnostic();
        }
        index += 1;
      } else if (current === "*" && next === "/") {
        blockDepth -= 1;
        index += 1;
        if (blockDepth === 0) {
          state = "normal";
        }
      }
    } else if (input.content.startsWith(dollarDelimiter, index)) {
      state = "normal";
      index += dollarDelimiter.length - 1;
    }
    index += 1;
  }
  flushWord();
  if (state !== "normal" && state !== "line_comment") {
    diagnostic();
    throw new SqlLexicalError(
      "MALFORMED_SQL",
      "SQL ends inside an unterminated lexical construct."
    );
  }
  return { tokens, dollarQuote };
}
