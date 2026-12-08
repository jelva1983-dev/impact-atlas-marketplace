import { createHash } from "node:crypto";

import { sha256 } from "../../../core/infrastructure/hash.js";
import {
  freezeDatabaseValue
} from "../../../core/database/canonical-database-json.js";
import {
  postgresSqlLexicalView,
  scanPostgresSqlStatements
} from "./postgres-sql-statement-scanner.js";
import {
  isSecretLikePostgresIdentifier,
  isAdmittedPostgresIdentifier,
  MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES,
  redactedPostgresIdentifier,
  type PostgresIdentifierDomain
} from "./postgres-redacted-identifiers.js";
import {
  POSTGRES_SOURCE_OPERATION_FORMAT_VERSION,
  type PostgresColumnSourceOperation,
  type PostgresConstraintSourceOperation,
  type PostgresDefaultPrivilegeSourceOperation,
  type PostgresSourceEnumLabelOperand,
  type PostgresFunctionSourceOperation,
  type RoutineCallSite,
  type PostgresGrantSourceOperation,
  type PostgresGrantTargetKind,
  type PostgresIndexSourceOperation,
  type PostgresOwnershipSourceOperation,
  type PostgresPolicySourceOperation,
  type PostgresRoleMembershipSourceOperation,
  type PostgresRoleSourceOperation,
  type PostgresSchemaSourceOperation,
  type PostgresSourceIdentifier,
  type PostgresSourceOperation,
  type PostgresSourceOperationCondition,
  type PostgresSourceOperationIssue,
  type PostgresSourceOperationIssueSubjectHint,
  type PostgresSourceOperationParseResult,
  type PostgresSourceOperationWork,
  type PostgresSourceQualifiedName,
  type PostgresTableSourceOperation,
  type PostgresTriggerSourceOperation,
  type PostgresTypeSourceOperation,
  type PostgresSourceTypeDependencySelector,
  type PostgresViewSourceOperation
} from "./postgres-source-operation-types.js";

export const DEFAULT_MAX_POSTGRES_SOURCE_STATEMENT_BYTES = 2 * 1024 * 1024;
export const HARD_MAX_POSTGRES_SOURCE_STATEMENT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_POSTGRES_SOURCE_TOKENS = 20_000;
export const HARD_MAX_POSTGRES_SOURCE_TOKENS = 100_000;

export const MAX_POSTGRES_ENUM_LABELS_PER_TYPE = 1_024;
export const MAX_POSTGRES_ENUM_LABEL_SEMANTIC_BYTES = 63;
export const MAX_POSTGRES_ENUM_LABEL_RESOURCE_BYTES = 4_096;
export const MAX_POSTGRES_ENUM_LABEL_WORK_BYTES = 1_048_576;
export const MAX_POSTGRES_ENUM_LABEL_OPERANDS = 100_000;
export { MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES } from "./postgres-redacted-identifiers.js";
export const MAX_POSTGRES_IDENTIFIER_RESOURCE_BYTES = 256;
export const MAX_POSTGRES_TYPE_OPERATIONS_PER_STATEMENT = 1_024;
export const MAX_POSTGRES_TYPE_OPERATIONS_PER_MIGRATION = 10_000;

const ENUM_LABEL_HASH_DOMAIN =
  "impact-atlas:postgresql:enum-label:v1";
const ENUM_DEFINITION_HASH_DOMAIN =
  "impact-atlas:postgresql:enum-definition:v1";
const ZERO_WORK: PostgresSourceOperationWork = Object.freeze({
  enumLabelOperands: 0,
  enumLabelDecodedBytes: 0,
  typeOperations: 0
});
const PRIVILEGES = new Set([
  "ALL",
  "CONNECT",
  "CREATE",
  "DELETE",
  "EXECUTE",
  "INSERT",
  "MAINTAIN",
  "REFERENCES",
  "SELECT",
  "TEMPORARY",
  "TRIGGER",
  "TRUNCATE",
  "UPDATE",
  "USAGE"
]);
const ROLE_ATTRIBUTES = new Set([
  "BYPASSRLS",
  "INHERIT",
  "LOGIN",
  "NOBYPASSRLS",
  "NOINHERIT",
  "NOLOGIN",
  "NOSUPERUSER",
  "SUPERUSER"
]);

interface Token {
  readonly offset?: number;
  readonly kind: "word" | "quoted_identifier" | "literal" | "body" | "symbol";
  readonly value: string;
  readonly hash?: string;
  readonly emptyLiteral?: boolean;
  readonly decodedByteLength?: number;
  readonly enumLabelHash?: string;
  readonly enumLabelResourceExceeded?: boolean;
  readonly identifierResourceExceeded?: boolean;
  readonly identifierSemanticExceeded?: boolean;
  readonly literalDecodingUnsupported?: boolean;
  readonly bodyReferenceState?:
    | "dynamic"
    | "no_references"
    | "qualified"
    | "unresolved";
  readonly bodyDependencyState?: "complete" | "none" | "partial";
  readonly bodyDependencies?: readonly {
    readonly referenceSites?: readonly Pick<RoutineCallSite, "lineOffset" | "column">[];
    readonly callSites?: readonly RoutineCallSite[];
    readonly relation: "executes" | "reads" | "refreshes" | "writes";
    readonly target: PostgresSourceQualifiedName;
  }[];
}


function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/gu, (character) =>
    String.fromCharCode(character.charCodeAt(0) + 32)
  );
}

function asciiUpperCase(value: string): string {
  return value.replace(/[a-z]/gu, (character) =>
    String.fromCharCode(character.charCodeAt(0) - 32)
  );
}

export interface PostgresSourceOperationParserOptions {
  readonly ordinal?: number;
  readonly maxBytes?: number;
  readonly maxTokens?: number;
  /** Migration-wide monotonic work already consumed before this statement. */
  readonly priorWork?: PostgresSourceOperationWork;
}

function issue(
  statementFingerprint: string,
  code: PostgresSourceOperationIssue["code"],
  message: string,
  work: PostgresSourceOperationWork = ZERO_WORK,
  scope: PostgresSourceOperationIssue["scope"] = "statement",
  subjectHints?: readonly PostgresSourceOperationIssueSubjectHint[]
): PostgresSourceOperationParseResult {
  return freezeDatabaseValue({
    status: "issue",
    formatVersion: POSTGRES_SOURCE_OPERATION_FORMAT_VERSION,
    statementFingerprint,
    work,
    issue: {
      code,
      message,
      scope,
      ...(subjectHints === undefined ? {} : { subjectHints })
    }
  });
}

function bounded(
  selected: number | undefined,
  fallback: number,
  hardMaximum: number
): number | undefined {
  const value = selected ?? fallback;
  return Number.isSafeInteger(value) && value > 0 && value <= hardMaximum
    ? value
    : undefined;
}

function dollarDelimiterAt(source: string, offset: number): string | undefined {
  return /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(
    source.slice(offset, offset + 130)
  )?.[0];
}

interface TokenizeIssue {
  readonly code: PostgresSourceOperationIssue["code"];
  readonly message: string;
  readonly work: PostgresSourceOperationWork;
  readonly subjectHints?: readonly PostgresSourceOperationIssueSubjectHint[];
}

type TokenizerSubjectPhase =
  | "start"
  | "alter"
  | "alter_type"
  | "alter_name"
  | "alter_name_dot"
  | "alter_type_owner"
  | "grant_privileges"
  | "grant_on"
  | "grant_on_type"
  | "other";

interface TokenizerSubjectState {
  phase: TokenizerSubjectPhase;
  nameComponents: number;
}

function newTokenizerSubjectState(): TokenizerSubjectState {
  return { phase: "start", nameComponents: 0 };
}

function advanceTokenizerSubjectState(
  state: TokenizerSubjectState,
  token: Token
): void {
  switch (state.phase) {
    case "start":
      state.phase = word(token, "ALTER")
        ? "alter"
        : word(token, "GRANT") || word(token, "REVOKE")
          ? "grant_privileges"
          : "other";
      return;
    case "alter":
      state.phase = word(token, "TYPE") ? "alter_type" : "other";
      return;
    case "alter_type":
      if (lexicalIdentifierToken(token)) {
        state.nameComponents = 1;
        state.phase = "alter_name";
      } else {
        state.phase = "other";
      }
      return;
    case "alter_name":
      if (token.value === "." && state.nameComponents < 3) {
        state.phase = "alter_name_dot";
      } else {
        state.phase = word(token, "OWNER") ? "alter_type_owner" : "other";
      }
      return;
    case "alter_name_dot":
      if (lexicalIdentifierToken(token)) {
        state.nameComponents += 1;
        state.phase = "alter_name";
      } else {
        state.phase = "other";
      }
      return;
    case "grant_privileges":
      if (word(token, "ON")) state.phase = "grant_on";
      return;
    case "grant_on":
      state.phase = word(token, "TYPE") ? "grant_on_type" : "other";
      return;
    case "alter_type_owner":
    case "grant_on_type":
      return;
    case "other":
      return;
  }
}

function tokenizerSubjectHints(
  state: TokenizerSubjectState
): readonly PostgresSourceOperationIssueSubjectHint[] | undefined {
  return state.phase === "alter_type_owner"
    ? ["types", "ownership"]
    : state.phase === "grant_on_type"
      ? ["object_privileges"]
      : undefined;
}

type EnumLabelScanResult =
  | {
      readonly status: "token";
      readonly next: number;
      readonly token: Token;
    }
  | {
      readonly status: "issue";
      readonly code: PostgresSourceOperationIssue["code"];
      readonly message: string;
      readonly decodedByteLength: number;
    };

type EnumLabelTokenizerPhase =
  | "start"
  | "create"
  | "create_type"
  | "create_name"
  | "create_name_dot"
  | "create_as"
  | "create_enum"
  | "create_enum_list"
  | "alter"
  | "alter_type"
  | "alter_name"
  | "alter_name_dot"
  | "alter_add"
  | "alter_add_value"
  | "alter_add_if"
  | "alter_add_if_not"
  | "alter_add_expect_label"
  | "alter_add_after_label"
  | "alter_add_relation"
  | "alter_rename"
  | "alter_rename_value"
  | "alter_rename_after_label"
  | "alter_rename_to"
  | "done"
  | "other";

interface EnumLabelTokenizerState {
  phase: EnumLabelTokenizerPhase;
  nameComponents: number;
  createEnumDepth: number;
  createEnumLabelExpected: boolean;
  transitions: number;
}

const ENUM_LABEL_TOKENIZER_TEST_HOOK = Symbol.for(
  "impact-atlas:postgresql:enum-label-tokenizer-test-hook"
);

function newEnumLabelTokenizerState(): EnumLabelTokenizerState {
  return {
    phase: "start",
    nameComponents: 0,
    createEnumDepth: 0,
    createEnumLabelExpected: false,
    transitions: 0
  };
}

function lexicalIdentifierToken(token: Token): boolean {
  return token.kind === "word" || token.kind === "quoted_identifier";
}

function enumLabelExpected(state: EnumLabelTokenizerState): boolean {
  return state.phase === "create_enum_list"
    ? state.createEnumDepth === 0 && state.createEnumLabelExpected
    : state.phase === "alter_add_value" ||
        state.phase === "alter_add_expect_label" ||
        state.phase === "alter_add_relation" ||
        state.phase === "alter_rename_value" ||
        state.phase === "alter_rename_to";
}

function advanceEnumLabelTokenizerState(
  state: EnumLabelTokenizerState,
  token: Token
): void {
  state.transitions += 1;
  if (state.phase === "create_enum_list") {
    if (token.value === "(") {
      if (state.createEnumDepth === 0) {
        state.createEnumLabelExpected = false;
      }
      state.createEnumDepth += 1;
    } else if (token.value === ")") {
      if (state.createEnumDepth === 0) {
        state.phase = "done";
        state.createEnumLabelExpected = false;
      } else {
        state.createEnumDepth -= 1;
        if (state.createEnumDepth === 0) {
          state.createEnumLabelExpected = false;
        }
      }
    } else if (state.createEnumDepth === 0) {
      state.createEnumLabelExpected = token.value === ",";
    }
    return;
  }

  switch (state.phase) {
    case "start":
      state.phase = word(token, "CREATE")
        ? "create"
        : word(token, "ALTER") ? "alter" : "other";
      return;
    case "create":
      state.phase = word(token, "TYPE") ? "create_type" : "other";
      return;
    case "create_type":
      if (lexicalIdentifierToken(token)) {
        state.nameComponents = 1;
        state.phase = "create_name";
      } else {
        state.phase = "other";
      }
      return;
    case "create_name":
      if (token.value === "." && state.nameComponents < 3) {
        state.phase = "create_name_dot";
      } else {
        state.phase = word(token, "AS") ? "create_as" : "other";
      }
      return;
    case "create_name_dot":
      if (lexicalIdentifierToken(token)) {
        state.nameComponents += 1;
        state.phase = "create_name";
      } else {
        state.phase = "other";
      }
      return;
    case "create_as":
      state.phase = word(token, "ENUM") ? "create_enum" : "other";
      return;
    case "create_enum":
      if (token.value === "(") {
        state.phase = "create_enum_list";
        state.createEnumLabelExpected = true;
      } else {
        state.phase = "other";
      }
      return;
    case "alter":
      state.phase = word(token, "TYPE") ? "alter_type" : "other";
      return;
    case "alter_type":
      if (lexicalIdentifierToken(token)) {
        state.nameComponents = 1;
        state.phase = "alter_name";
      } else {
        state.phase = "other";
      }
      return;
    case "alter_name":
      if (token.value === "." && state.nameComponents < 3) {
        state.phase = "alter_name_dot";
      } else if (word(token, "ADD")) {
        state.phase = "alter_add";
      } else {
        state.phase = word(token, "RENAME") ? "alter_rename" : "other";
      }
      return;
    case "alter_name_dot":
      if (lexicalIdentifierToken(token)) {
        state.nameComponents += 1;
        state.phase = "alter_name";
      } else {
        state.phase = "other";
      }
      return;
    case "alter_add":
      state.phase = word(token, "VALUE") ? "alter_add_value" : "other";
      return;
    case "alter_add_value":
      if (word(token, "IF")) {
        state.phase = "alter_add_if";
      } else {
        state.phase = token.kind === "literal"
          ? "alter_add_after_label"
          : "other";
      }
      return;
    case "alter_add_if":
      state.phase = word(token, "NOT") ? "alter_add_if_not" : "other";
      return;
    case "alter_add_if_not":
      state.phase = word(token, "EXISTS")
        ? "alter_add_expect_label"
        : "other";
      return;
    case "alter_add_expect_label":
      state.phase = token.kind === "literal"
        ? "alter_add_after_label"
        : "other";
      return;
    case "alter_add_after_label":
      state.phase = word(token, "BEFORE") || word(token, "AFTER")
        ? "alter_add_relation"
        : "other";
      return;
    case "alter_add_relation":
      state.phase = token.kind === "literal" ? "done" : "other";
      return;
    case "alter_rename":
      state.phase = word(token, "VALUE")
        ? "alter_rename_value"
        : "other";
      return;
    case "alter_rename_value":
      state.phase = token.kind === "literal"
        ? "alter_rename_after_label"
        : "other";
      return;
    case "alter_rename_after_label":
      state.phase = word(token, "TO") ? "alter_rename_to" : "other";
      return;
    case "alter_rename_to":
      state.phase = token.kind === "literal" ? "done" : "other";
      return;
    case "done":
    case "other":
      state.phase = "other";
      return;
  }
}

function reportEnumLabelTokenizerTestWork(
  state: EnumLabelTokenizerState,
  tokenCount: number
): void {
  if (process.env.NODE_ENV !== "test") return;
  const hook: unknown = Reflect.get(globalThis, ENUM_LABEL_TOKENIZER_TEST_HOOK);
  if (typeof hook !== "function") return;
  try {
    Reflect.apply(hook, undefined, [{
      stateTransitions: state.transitions,
      tokenCount
    }]);
  } catch {
    // Test instrumentation must never influence parser behavior.
  }
}

function scanEnumLabelLiteral(
  source: string,
  start: number,
  escape: boolean,
  remainingWorkBytes: number
): EnumLabelScanResult | undefined {
  const digest = createHash("sha256");
  digest.update(ENUM_LABEL_HASH_DOMAIN);
  digest.update("\u0000");
  let cursor = start + (escape ? 2 : 1);
  let decodedByteLength = 0;
  const failure = (
    code: PostgresSourceOperationIssue["code"],
    message: string
  ): EnumLabelScanResult => ({
    status: "issue",
    code,
    message,
    decodedByteLength
  });
  const append = (value: string): EnumLabelScanResult | undefined => {
    const bytes = Buffer.byteLength(value, "utf8");
    decodedByteLength += bytes;
    if (decodedByteLength > MAX_POSTGRES_ENUM_LABEL_RESOURCE_BYTES) {
      decodedByteLength = MAX_POSTGRES_ENUM_LABEL_RESOURCE_BYTES + 1;
      return failure(
        "enum_label_resource_bound_exceeded",
        "PostgreSQL enum label exceeds the decoder resource byte limit."
      );
    }
    if (decodedByteLength > remainingWorkBytes) {
      return failure(
        "enum_label_work_exceeded",
        "PostgreSQL enum label work exceeds the migration reduction limit."
      );
    }
    if (value.includes("\u0000")) {
      return failure(
        "unsupported_transition",
        "PostgreSQL enum label syntax is outside the bounded reducer subset."
      );
    }
    digest.update(value, "utf8");
    return undefined;
  };
  while (cursor < source.length) {
    const current = source[cursor] ?? "";
    if (current === "'" && source[cursor + 1] === "'") {
      const issueResult = append("'");
      if (issueResult !== undefined) return issueResult;
      cursor += 2;
      continue;
    }
    if (current === "'") {
      return {
        status: "token",
        next: cursor + 1,
        token: {
          kind: "literal",
          value: "<LITERAL>",
          hash: digest.copy().digest("hex"),
          enumLabelHash: digest.digest("hex"),
          emptyLiteral: decodedByteLength === 0,
          decodedByteLength
        }
      };
    }
    if (escape && current === "\\") {
      const next = source[cursor + 1];
      if (next === undefined) return undefined;
      const simple: Readonly<Record<string, string>> = {
        b: "\b", f: "\f", n: "\n", r: "\r", t: "\t"
      };
      const simpleEscape = simple[next];
      if (simpleEscape !== undefined) {
        const issueResult = append(simpleEscape);
        if (issueResult !== undefined) return issueResult;
        cursor += 2;
        continue;
      }
      if (/[0-7]/u.test(next) || next === "x" || next === "X") {
        return failure(
          "unsupported_transition",
          "PostgreSQL enum label byte escape syntax is outside the bounded reducer subset."
        );
      }
      if (next === "u" || next === "U") {
        const width = next === "u" ? 4 : 8;
        const encoded = source.slice(cursor + 2, cursor + 2 + width);
        const point = /^[0-9A-Fa-f]+$/u.test(encoded)
          ? Number.parseInt(encoded, 16)
          : -1;
        if (
          encoded.length !== width ||
          point <= 0 ||
          point > 0x10_FFFF ||
          (point >= 0xD800 && point <= 0xDFFF)
        ) {
          return failure(
            "unsupported_transition",
            "PostgreSQL enum label syntax is outside the bounded reducer subset."
          );
        }
        const issueResult = append(String.fromCodePoint(point));
        if (issueResult !== undefined) return issueResult;
        cursor += 2 + width;
        continue;
      }
      const issueResult = append(next);
      if (issueResult !== undefined) return issueResult;
      cursor += 2;
      continue;
    }
    const point = source.codePointAt(cursor);
    if (point === undefined || (point >= 0xD800 && point <= 0xDFFF)) {
      return failure(
        "unsupported_transition",
        "PostgreSQL enum label syntax is outside the bounded reducer subset."
      );
    }
    const value = String.fromCodePoint(point);
    const issueResult = append(value);
    if (issueResult !== undefined) return issueResult;
    cursor += value.length;
  }
  return undefined;
}

function tokenize(
  source: string,
  maximum: number,
  priorWork: PostgresSourceOperationWork = ZERO_WORK
): readonly Token[] | TokenizeIssue | undefined {
  const tokens: Token[] = [];
  const enumLabelState = newEnumLabelTokenizerState();
  const subjectState = newTokenizerSubjectState();
  let index = 0;
  let enumLabelOperands = 0;
  let enumLabelDecodedBytes = 0;
  const tokenizerIssue = (
    code: PostgresSourceOperationIssue["code"],
    message: string,
    bytes = enumLabelDecodedBytes
  ): TokenizeIssue => {
    const attempted = typeOperationAttempts(tokens);
    const subjectHints = tokenizerSubjectHints(subjectState);
    const typePrefix = word(tokens[1], "TYPE") &&
      (
        word(tokens[0], "CREATE") ||
        word(tokens[0], "ALTER") ||
        word(tokens[0], "DROP")
      );
    return {
      code,
      message,
      ...(subjectHints === undefined ? {} : { subjectHints }),
      work: {
        enumLabelOperands,
        enumLabelDecodedBytes: bytes,
        typeOperations: typePrefix ? Math.max(1, attempted) : attempted
      }
    };
  };
  let tokenStart = 0;
  const push = (token: Token): boolean => {
    if (tokens.length >= maximum) {
      return false;
    }
    tokens.push({ ...token, offset: tokenStart });
    advanceEnumLabelTokenizerState(enumLabelState, token);
    advanceTokenizerSubjectState(subjectState, token);
    return true;
  };
  while (index < source.length) {
    tokenStart = index;
    const current = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (/\s/u.test(current) || current === "\uFEFF") {
      index += 1;
      continue;
    }
    if (current === "-" && next === "-") {
      const end = source.indexOf("\n", index + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (current === "/" && next === "*") {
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
      if (depth !== 0) {
        return undefined;
      }
      continue;
    }
    if (current === "\"") {
      let value = "";
      let decodedByteLength = 0;
      let semanticExceeded = false;
      index += 1;
      let terminated = false;
      while (index < source.length) {
        const character = source[index] ?? "";
        if (character === "\"" && source[index + 1] === "\"") {
          decodedByteLength += 1;
          if (decodedByteLength > MAX_POSTGRES_IDENTIFIER_RESOURCE_BYTES) {
            return tokenizerIssue(
              "identifier_resource_bound_exceeded",
              "PostgreSQL identifier exceeds the decoder resource byte limit."
            );
          }
          if (decodedByteLength > MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES) {
            semanticExceeded = true;
            value = "";
          } else if (!semanticExceeded) {
            value += "\"";
          }
          index += 2;
        } else if (character === "\"") {
          terminated = true;
          index += 1;
          break;
        } else {
          const point = source.codePointAt(index);
          if (point === undefined || (point >= 0xD800 && point <= 0xDFFF)) {
            return undefined;
          }
          const decoded = String.fromCodePoint(point);
          const bytes = Buffer.byteLength(decoded, "utf8");
          decodedByteLength += bytes;
          if (decodedByteLength > MAX_POSTGRES_IDENTIFIER_RESOURCE_BYTES) {
            return tokenizerIssue(
              "identifier_resource_bound_exceeded",
              "PostgreSQL identifier exceeds the decoder resource byte limit."
            );
          }
          if (decodedByteLength > MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES) {
            semanticExceeded = true;
            value = "";
          } else if (!semanticExceeded) {
            value += decoded;
          }
          index += decoded.length;
        }
      }
      if (!terminated || !push({
        kind: "quoted_identifier",
        value,
        decodedByteLength,
        ...(semanticExceeded ? { identifierSemanticExceeded: true } : {})
      })) {
        return undefined;
      }
      continue;
    }
    if (current === "'" || (
      (current === "E" || current === "e") && next === "'"
    )) {
      const start = index;
      const escape = current !== "'";
      if (enumLabelExpected(enumLabelState)) {
        enumLabelOperands += 1;
        if (
          priorWork.enumLabelOperands + enumLabelOperands >
          MAX_POSTGRES_ENUM_LABEL_OPERANDS
        ) {
          return tokenizerIssue(
            "enum_label_work_exceeded",
            "PostgreSQL enum label work exceeds the migration reduction limit."
          );
        }
        const scanned = scanEnumLabelLiteral(
          source,
          start,
          escape,
          MAX_POSTGRES_ENUM_LABEL_WORK_BYTES -
            priorWork.enumLabelDecodedBytes - enumLabelDecodedBytes
        );
        if (scanned === undefined) return undefined;
        if (scanned.status === "issue") {
          return tokenizerIssue(
            scanned.code,
            scanned.message,
            enumLabelDecodedBytes + scanned.decodedByteLength
          );
        }
        enumLabelDecodedBytes += scanned.token.decodedByteLength ?? 0;
        index = scanned.next;
        if (!push(scanned.token)) return undefined;
        continue;
      }
      index += escape ? 2 : 1;
      let terminated = false;
      while (index < source.length) {
        const character = source[index] ?? "";
        if (escape && character === "\\" && source[index + 1] !== undefined) {
          index += 2;
        } else if (character === "'" && source[index + 1] === "'") {
          index += 2;
        } else if (character === "'") {
          index += 1;
          terminated = true;
          break;
        } else {
          index += 1;
        }
      }
      if (!terminated || !push({
        kind: "literal",
        value: "<LITERAL>",
        hash: sha256(source.slice(start, index)),
        emptyLiteral: index === start + (escape ? 3 : 2)
      })) {
        return undefined;
      }
      continue;
    }
    const delimiter = dollarDelimiterAt(source, index);
    if (delimiter !== undefined) {
      const start = index;
      const end = source.indexOf(delimiter, index + delimiter.length);
      if (end === -1) {
        return undefined;
      }
      index = end + delimiter.length;
      const bodySource = source.slice(start + delimiter.length, end);
      const dependencies = routineBodyDependencies(bodySource, maximum, source.slice(tokens[0]?.offset ?? start, start + delimiter.length));
      if (!push({
        kind: "body",
        value: "<BODY>",
        hash: sha256(source.slice(start, index)),
        bodyReferenceState: dependencies.referenceState,
        bodyDependencyState: dependencies.state,
        bodyDependencies: dependencies.dependencies
      })) {
        return undefined;
      }
      continue;
    }
    if (/[A-Za-z_]/u.test(current)) {
      const start = index;
      index += 1;
      while (
        index < source.length &&
        /[A-Za-z0-9_$]/u.test(source[index] ?? "")
      ) {
        index += 1;
        if (index - start > MAX_POSTGRES_IDENTIFIER_RESOURCE_BYTES) {
          return tokenizerIssue(
            "identifier_resource_bound_exceeded",
            "PostgreSQL identifier exceeds the decoder resource byte limit."
          );
        }
      }
      const decodedByteLength = index - start;
      const semanticExceeded = decodedByteLength >
        MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES;
      if (!push({
        kind: "word",
        value: semanticExceeded
          ? ""
          : asciiUpperCase(source.slice(start, index)),
        decodedByteLength,
        ...(semanticExceeded ? { identifierSemanticExceeded: true } : {})
      })) {
        return undefined;
      }
      continue;
    }
    if (/[0-9]/u.test(current)) {
      const start = index;
      index += 1;
      while (/[A-Za-z0-9_.+-]/u.test(source[index] ?? "")) {
        index += 1;
      }
      if (!push({ kind: "word", value: source.slice(start, index) })) {
        return undefined;
      }
      continue;
    }
    const two = `${current}${next}`;
    if (["::", "=>", ">=", "<=", "<>", "!="].includes(two)) {
      if (!push({ kind: "symbol", value: two })) {
        return undefined;
      }
      index += 2;
      continue;
    }
    if (!push({ kind: "symbol", value: current })) {
      return undefined;
    }
    index += 1;
  }
  reportEnumLabelTokenizerTestWork(enumLabelState, tokens.length);
  return tokens;
}

function validPriorWork(
  work: PostgresSourceOperationWork | undefined
): work is PostgresSourceOperationWork | undefined {
  return work === undefined || [
    work.enumLabelOperands,
    work.enumLabelDecodedBytes,
    work.typeOperations
  ].every((value) => Number.isSafeInteger(value) && value >= 0);
}

function lexicalQualifiedNameEnd(
  tokens: readonly Token[],
  start: number
): number | undefined {
  const identifierLike = (token: Token | undefined): boolean =>
    token?.kind === "word" || token?.kind === "quoted_identifier";
  if (!identifierLike(tokens[start])) {
    return undefined;
  }
  let cursor = start + 1;
  let components = 1;
  while (tokens[cursor]?.value === "." && components < 3) {
    if (!identifierLike(tokens[cursor + 1])) {
      return undefined;
    }
    cursor += 2;
    components += 1;
  }
  return cursor;
}

function enumOperandTokens(tokens: readonly Token[]): readonly Token[] {
  if (word(tokens[0], "CREATE") && word(tokens[1], "TYPE")) {
    const objectEnd = lexicalQualifiedNameEnd(tokens, 2);
    if (
      objectEnd === undefined ||
      !word(tokens[objectEnd], "AS") ||
      !word(tokens[objectEnd + 1], "ENUM") ||
      tokens[objectEnd + 2]?.value !== "("
    ) {
      return [];
    }
    const end = matchingParen(tokens, objectEnd + 2) ?? tokens.length;
    return splitTopLevel(tokens.slice(objectEnd + 3, end))
      .map((part) => part[0])
      .filter((token): token is Token => token?.kind === "literal");
  }
  if (!word(tokens[0], "ALTER") || !word(tokens[1], "TYPE")) {
    return [];
  }
  const objectEnd = lexicalQualifiedNameEnd(tokens, 2);
  if (objectEnd === undefined) {
    return [];
  }
  if (word(tokens[objectEnd], "ADD") && word(tokens[objectEnd + 1], "VALUE")) {
    let cursor = objectEnd + 2;
    if (
      word(tokens[cursor], "IF") &&
      word(tokens[cursor + 1], "NOT") &&
      word(tokens[cursor + 2], "EXISTS")
    ) {
      cursor += 3;
    }
    const result: Token[] = [];
    if (tokens[cursor]?.kind === "literal") {
      result.push(tokens[cursor] as Token);
      cursor += 1;
    }
    if (
      (word(tokens[cursor], "BEFORE") || word(tokens[cursor], "AFTER")) &&
      tokens[cursor + 1]?.kind === "literal"
    ) {
      result.push(tokens[cursor + 1] as Token);
    }
    return result;
  }
  if (
    word(tokens[objectEnd], "RENAME") &&
    word(tokens[objectEnd + 1], "VALUE")
  ) {
    return [tokens[objectEnd + 2], tokens[objectEnd + 4]]
      .filter((token): token is Token => token?.kind === "literal");
  }
  return [];
}

function enumOperandAttemptCount(tokens: readonly Token[]): number {
  if (word(tokens[0], "CREATE") && word(tokens[1], "TYPE")) {
    const objectEnd = lexicalQualifiedNameEnd(tokens, 2);
    if (
      objectEnd === undefined ||
      !word(tokens[objectEnd], "AS") ||
      !word(tokens[objectEnd + 1], "ENUM") ||
      tokens[objectEnd + 2]?.value !== "("
    ) {
      return 0;
    }
    const end = matchingParen(tokens, objectEnd + 2) ?? tokens.length;
    if (end === objectEnd + 3) {
      return 0;
    }
    return splitTopLevel(tokens.slice(objectEnd + 3, end))
      .filter((part) => part.length > 0).length;
  }
  if (!word(tokens[0], "ALTER") || !word(tokens[1], "TYPE")) {
    return 0;
  }
  const objectEnd = lexicalQualifiedNameEnd(tokens, 2);
  if (objectEnd === undefined) {
    return 0;
  }
  if (word(tokens[objectEnd], "ADD") && word(tokens[objectEnd + 1], "VALUE")) {
    let cursor = objectEnd + 2;
    if (
      word(tokens[cursor], "IF") &&
      word(tokens[cursor + 1], "NOT") &&
      word(tokens[cursor + 2], "EXISTS")
    ) {
      cursor += 3;
    }
    let attempts = tokens[cursor] === undefined ? 0 : 1;
    cursor += attempts;
    if (
      (word(tokens[cursor], "BEFORE") || word(tokens[cursor], "AFTER")) &&
      tokens[cursor + 1] !== undefined
    ) {
      attempts += 1;
    }
    return attempts;
  }
  if (
    word(tokens[objectEnd], "RENAME") &&
    word(tokens[objectEnd + 1], "VALUE")
  ) {
    return Number(tokens[objectEnd + 2] !== undefined) +
      Number(tokens[objectEnd + 4] !== undefined);
  }
  return 0;
}

function typeOperationAttempts(tokens: readonly Token[]): number {
  if (
    (word(tokens[0], "CREATE") || word(tokens[0], "ALTER")) &&
    word(tokens[1], "TYPE")
  ) {
    return 1;
  }
  if (word(tokens[0], "DROP") && word(tokens[1], "TYPE")) {
    const conditional = conditionAt(tokens, 2, "exists");
    let end = tokens.length;
    if (word(tokens.at(-1), "CASCADE") || word(tokens.at(-1), "RESTRICT")) {
      end -= 1;
    }
    return splitTopLevel(tokens.slice(conditional.next, end))
      .filter((part) => part.length > 0).length;
  }
  if (word(tokens[0], "GRANT") || word(tokens[0], "REVOKE")) {
    const on = findWord(tokens, "ON", 1);
    if (on === -1 || !word(tokens[on + 1], "TYPE")) {
      return 0;
    }
    const direction = findWord(
      tokens,
      word(tokens[0], "GRANT") ? "TO" : "FROM",
      on + 2
    );
    const targets = splitTopLevel(tokens.slice(
      on + 2,
      direction === -1 ? tokens.length : direction
    )).filter((part) => part.length > 0).length;
    return Math.max(1, targets);
  }
  return 0;
}

function statementWork(tokens: readonly Token[]): PostgresSourceOperationWork {
  const operands = enumOperandTokens(tokens);
  return {
    enumLabelOperands: enumOperandAttemptCount(tokens),
    enumLabelDecodedBytes: operands.reduce(
      (total, token) => total + (token.decodedByteLength ?? 0),
      0
    ),
    typeOperations: typeOperationAttempts(tokens)
  };
}

function identifierBoundIssue(
  tokens: readonly Token[]
): "identifier_truncation_semantics_unsupported" |
  "identifier_resource_bound_exceeded" | undefined {
  for (const token of tokens) {
    if (token.identifierSemanticExceeded === true) {
      return "identifier_truncation_semantics_unsupported";
    }
    if (
      token.kind !== "quoted_identifier" &&
      !(
        token.kind === "word" &&
        /^[A-Z_][A-Z0-9_$]*$/u.test(token.value)
      )
    ) {
      continue;
    }
    const bytes = token.decodedByteLength ?? Buffer.byteLength(token.value, "utf8");
    if (
      token.identifierResourceExceeded === true ||
      bytes > MAX_POSTGRES_IDENTIFIER_RESOURCE_BYTES
    ) {
      return "identifier_resource_bound_exceeded";
    }
    if (bytes > MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES) {
      return "identifier_truncation_semantics_unsupported";
    }
  }
  return undefined;
}

function routineBodyDependencies(
  source: string,
  maximum: number,
  prefix: string
): {
  readonly state: "complete" | "none" | "partial";
  readonly referenceState: NonNullable<Token["bodyReferenceState"]>;
  readonly dependencies: readonly {
    readonly referenceSites?: readonly Pick<RoutineCallSite, "lineOffset" | "column">[];
    readonly callSites?: readonly RoutineCallSite[];
    readonly relation: "executes" | "reads" | "refreshes" | "writes";
    readonly target: PostgresSourceQualifiedName;
  }[];
} {
  const tokens = tokenize(source, maximum);
  if (tokens === undefined || !Array.isArray(tokens)) {
    return { state: "partial", referenceState: "unresolved", dependencies: [] };
  }
  const ctes = withQueryBindings(tokens);
  const firstLine = prefix.split("\n").length - 1;
  const firstColumn = prefix.length - prefix.lastIndexOf("\n");
  let currentLine = firstLine, lineStart = 1 - firstColumn, scanned = 0;
  const dependencies: {
    referenceSites?: Pick<RoutineCallSite, "lineOffset" | "column">[];
    callSites?: RoutineCallSite[];
    relation: "executes" | "reads" | "refreshes" | "writes";
    target: PostgresSourceQualifiedName;
  }[] = [];
  const dynamic = tokens.some(token => word(token, "EXECUTE") || word(token, "FORMAT"));
  // Literal/parameter casts to reg* can depend on a catalog object even when
  // there is no FROM or call. Preserve the boundary until that identity binds.
  const catalogCast = tokens.some((token, i) => {
    if (token.value !== "::" && !word(token, "AS")) return false;
    const type = qualifiedNameAt(tokens, i+1)?.value.parts;
    if (!type || (type.length !== 1 && !(type.length === 2 && type[0]?.value === "pg_catalog"))) return false;
    return /^(?:regclass|regcollation|regconfig|regdictionary|regnamespace|regoper|regoperator|regproc|regprocedure|regrole|regtype)$/u.test(type.at(-1)!.value);
  });
  let partial = dynamic || catalogCast;
  let uncertainQualification = false;
  const emptySearchPath = /\bSET\s+search_path\s*(?:TO|=)\s*''\s*(?:AS\b|$)/iu.test(prefix);
  const languageConstructs = new Set(["ALL", "ANY", "ARRAY", "AS", "CASE", "COALESCE", "DISTINCT", "EXISTS", "FILTER",
    "EXTRACT", "FROM", "GREATEST", "GROUP", "IN", "LEAST", "MATERIALIZED", "NOT", "NULLIF", "ON", "OVER", "OVERLAY", "SUBSTRING", "TRIM", "ROW", "SELECT", "USING", "VALUES", "WHERE", "WITH"]);
  const implicitBuiltins = new Set(["ARRAY_AGG", "BOOL_AND", "BOOL_OR", "COUNT", "JSONB_AGG", "JSONB_BUILD_OBJECT",
    "JSONB_OBJECT_AGG", "MAX", "MIN", "SUM"]);
  const expressionStart = (i: number) => ["SELECT", "PERFORM", "RETURN", "THEN", "ELSE", "WHEN", "WHERE", "AND", "OR", "BY", "DISTINCT"].some(
    name => word(tokens[i-1], name)) || ["(", ",", "+", "-", "*", "/", "=", "||"].includes(tokens[i-1]?.value ?? "");
  const add = (
    relation: "executes" | "reads" | "refreshes" | "writes",
    at: number
  ): void => {
    if (relation === "reads" && word(tokens[at], "LATERAL")) at++;
    if (tokens[at]?.value === "(") {
      if (!["SELECT", "WITH", "VALUES"].some(name => word(tokens[at + 1], name))) partial = true;
      return;
    }
    const targetEnd = lexicalQualifiedNameEnd(tokens, at);
    const selectsRoutine = relation === "reads" && targetEnd !== undefined && tokens[targetEnd]?.value === "(";
    const target = qualifiedNameAt(tokens, at, relation === "executes" || selectsRoutine ? "routine" : undefined);
    if (target === undefined) {
      partial = true;
      return;
    }
    if (relation === "reads" && tokens[target.next]?.value === "(") {
      if (target.value.parts.length === 1) { partial = true; return; }
      relation = "executes";
    }
    if (
      relation === "reads" && target.value.parts.length === 1 &&
      ctes.get(target.value.parts[0]?.value ?? "")?.some(scope => at >= scope.start && at < scope.end)
    ) {
      return;
    }
    if (target.value.parts.length !== 2) uncertainQualification = true;
    const offset = tokens[at]!.offset!;
    while (scanned < offset) {
      if (source[scanned] === "\n") { currentLine++; lineStart = scanned + 1; }
      scanned++;
    }
    const position = { lineOffset: currentLine, column: offset - lineStart + 1 };
    let site: RoutineCallSite | undefined;
    if (relation === "executes" && target.value.parts.length === 2) {
      const end = matchingParen(tokens, target.next);
      if (end !== undefined) {
        const args = tokens.slice(target.next + 1, end);
        const groups = args.length ? splitTopLevel(args) : [];
        // Named/variadic arguments need a different binding rule.
        if (groups.every(group => group.length && !group.some(t =>
          t.value === "=>" || t.value === ":" || word(t, "VARIADIC")))) {
          site = { ...position, argumentCount: groups.length };
        }
      }
    }
    dependencies.push({ relation, target: target.value, referenceSites: [position], ...(site ? { callSites: [site] } : {}) });
  };
  const nonRelationFrom = (at: number): boolean => {
    let depth = 0;
    for (let cursor = at - 1; cursor >= 0; cursor -= 1) {
      if (tokens[cursor]?.value === ")") {
        depth += 1;
      } else if (tokens[cursor]?.value === "(") {
        if (depth > 0) {
          depth -= 1;
          continue;
        }
        return ["EXTRACT", "OVERLAY", "SUBSTRING", "TRIM"].some((name) =>
          word(tokens[cursor - 1], name)
        );
      }
    }
    return false;
  };
  const fromScopes: boolean[] = [false];
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index]!.value;
    if (value === "(" || value === "[") fromScopes.push(false);
    if (value === ")" || value === "]") { if (fromScopes.length > 1) fromScopes.pop(); }
    if ([";", "WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "UNION", "INTERSECT", "EXCEPT", "RETURNING", "WINDOW"].includes(value))
      fromScopes[fromScopes.length-1] = false;
    if (value === "," && fromScopes.at(-1)) { add("reads", index+1); continue; }
    if (word(tokens[index], "REFRESH") &&
      word(tokens[index + 1], "MATERIALIZED") &&
      word(tokens[index + 2], "VIEW")) {
      add("refreshes", index + 3);
    } else if (word(tokens[index], "INSERT") && word(tokens[index + 1], "INTO")) {
      add("writes", index + 2);
    } else if (word(tokens[index], "DELETE") && word(tokens[index + 1], "FROM")) {
      add("writes", index + 2);
    } else if (word(tokens[index], "UPDATE") && !word(tokens[index - 1], "FOR")) {
      add("writes", index + 1);
    } else if ((word(tokens[index], "FROM") &&
      !word(tokens[index - 1], "DELETE") &&
      !word(tokens[index - 1], "DISTINCT") &&
      !nonRelationFrom(index)) ||
      word(tokens[index], "JOIN")) {
      fromScopes[fromScopes.length-1] = true;
      add("reads", index + 1);
    } else if (word(tokens[index], "CALL")) {
      add("executes", index + 1);
    } else if (tokens[index + 1]?.value === "." && tokens[index + 3]?.value === "(" &&
      expressionStart(index) && !(tokens[index-1]?.value === "," && fromScopes.at(-1))) {
      // Expression position rules out INSERT targets and qualified DDL type modifiers.
      add("executes", index);
    } else if (tokens[index+1]?.value === "(" && expressionStart(index) && identifier(tokens[index]) &&
        !(tokens[index]?.kind === "word" && (languageConstructs.has(tokens[index]!.value) ||
          (emptySearchPath && implicitBuiltins.has(tokens[index]!.value))))) {
      uncertainQualification = true;
      partial = true;
    }
  }
  const unique = new Map<string, typeof dependencies[number]>();
  for (const dependency of dependencies) {
    const key = `${dependency.relation}\u0000${dependency.target.parts.map((part) =>
      `${part.quoted ? "q" : "u"}:${part.value}`
    ).join(".")}`;
    const prior = unique.get(key);
    if (!prior) { unique.set(key, dependency); continue; }
    if (prior.referenceSites && dependency.referenceSites && prior.referenceSites.length < 16) prior.referenceSites.push(...dependency.referenceSites);
    if (prior.callSites && dependency.callSites && prior.callSites.length < 16)
      prior.callSites.push(...dependency.callSites);
    else if (!dependency.callSites) delete prior.callSites;
  }
  const normalized = [...unique.values()].sort((left, right) =>
    tokenDependencyKey(left).localeCompare(tokenDependencyKey(right))
  );
  return {
    referenceState: dynamic ? "dynamic" : partial || uncertainQualification ? "unresolved" :
      normalized.length ? "qualified" : "no_references",
    state: partial ? "partial" : normalized.length === 0 ? "none" : "complete",
    dependencies: normalized
  };
}

/** Static SELECT calls in a literal application query. Never evaluates its SQL. */
export function literalSelectRoutineCalls(source: string) {
  if (source.length > 64 * 1024 || !/^\s*(?:select|with)\b/iu.test(source)) return [];
  return routineBodyDependencies(source, DEFAULT_MAX_POSTGRES_SOURCE_TOKENS, "").dependencies
    .filter(dep => dep.relation === "executes" && dep.target.parts.length === 2)
    .flatMap(dep => (dep.callSites ?? []).map(site => ({name: dep.target.parts.map(part => part.value), site})));
}

interface DefinitionLookup {
  signature: string;
  offset: number;
  replacementCalls: {name: string[]; arity: number; offset: number}[];
}

/** Exact regprocedure lookups in ordinary SQL and executable DO bodies, excluding comments and SQL strings. */
export function routineDefinitionLookups(statement: string): DefinitionLookup[] {
  if (!/pg_get_functiondef/iu.test(statement) || statement.length > DEFAULT_MAX_POSTGRES_SOURCE_STATEMENT_BYTES) return [];
  const result: DefinitionLookup[] = [];
  const inspect = (source: string, base: number, insideDo: boolean) => {
    const tokens = tokenize(source, DEFAULT_MAX_POSTGRES_SOURCE_TOKENS);
    if (!Array.isArray(tokens)) return;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] as Token;
      const offset = token.offset!;
      if (!insideDo && word(tokens[0], "DO") && token.kind === "body") {
        const delimiter = dollarDelimiterAt(source, offset)!;
        const start = offset + delimiter.length;
        inspect(source.slice(start, source.indexOf(delimiter, start)), base + start, true);
      }
      if (!word(token, "PG_GET_FUNCTIONDEF") || (tokens[i-1]?.value === "." && !word(tokens[i-2], "PG_CATALOG")) ||
          tokens[i+1]?.value !== "(" || tokens[i+2]?.kind !== "literal" || tokens[i+3]?.value !== "::") continue;
      const cast = qualifiedNameAt(tokens, i+4);
      if (!cast || !["regprocedure", "pg_catalog.regprocedure"].includes(cast.value.parts.map(x=>x.value).join(".")) ||
          tokens[cast.next]?.value !== ")") continue;
      const start = tokens[i+2]!.offset!;
      const match = /^'([a-z_][\w$]*\.[a-z_][\w$]*\([a-z0-9_.,\s[\]]{0,1024}\))'/iu.exec(source.slice(start, start+1200));
      if (!match) continue;
      const lookup: DefinitionLookup = {signature: match[1]!.toLowerCase().replace(/\s*,\s*/gu, ",").replace(/\(\s+|\s+\)/gu, x => x.trim()),
        offset: base+start+1, replacementCalls: []};
      result.push(lookup);
      if (!insideDo) continue;
      // SELECT ... pg_get_functiondef(...) INTO variable; EXECUTE replace(variable, old, literal).
      // A replacement proves a proposed source dependency, never a deployed routine body.
      let j = cast.next+1;
      while (j < tokens.length && tokens[j]?.value !== ";" && !word(tokens[j], "INTO")) j++;
      const variable = identifier(tokens[j+1]);
      if (!word(tokens[j], "INTO") || !variable || tokens[j+2]?.value !== ";") continue;
      for (let k=j+3; k<tokens.length; k++) {
        if ((identifier(tokens[k])?.value === variable.value && [":", "="].includes(tokens[k+1]?.value)) ||
            word(tokens[k], "INTO") || word(tokens[k], "SELECT") || word(tokens[k], "END") && !word(tokens[k+1], "IF")) break;
        if (!word(tokens[k], "EXECUTE") || !word(tokens[k+1], "REPLACE") || tokens[k+2]?.value !== "(" ||
            identifier(tokens[k+3])?.value !== variable.value || tokens[k+4]?.value !== "," ||
            tokens[k+5]?.kind !== "body" || tokens[k+6]?.value !== "," ||
            tokens[k+7]?.kind !== "body" || tokens[k+8]?.value !== ")" || tokens[k+9]?.value !== ";") continue;
        const literal = tokens[k+7]!.offset!, delimiter = dollarDelimiterAt(source, literal)!;
        const content = literal + delimiter.length;
        const fragment = source.slice(content, source.indexOf(delimiter, content));
        const lines = [0];
        for (let n=0; n<fragment.length; n++) if (fragment[n] === "\n") lines.push(n+1);
        for (const dep of routineBodyDependencies(fragment, DEFAULT_MAX_POSTGRES_SOURCE_TOKENS, "").dependencies)
          for (const site of dep.callSites ?? []) lookup.replacementCalls.push({name: dep.target.parts.map(p=>p.value),
            arity:site.argumentCount, offset:base+content+lines[site.lineOffset]!+site.column-1});
        break;
      }
    }
  };
  inspect(statement, 0, false);
  return result;
}

function tokenDependencyKey(dependency: {
  readonly relation: string;
  readonly target: PostgresSourceQualifiedName;
}): string {
  return `${dependency.relation}\u0000${dependency.target.parts.map((part) =>
    `${part.quoted ? "q" : "u"}:${part.value}`
  ).join(".")}`;
}

function classifyPredicateTokens(
  tokens: readonly Token[]
): "constant_false" | "constant_true" | "present_unknown" {
  let selected = tokens;
  while (
    selected[0]?.value === "(" &&
    matchingParen(selected, 0) === selected.length - 1
  ) {
    selected = selected.slice(1, -1);
  }
  return selected.length === 1 && word(selected[0], "TRUE")
    ? "constant_true"
    : selected.length === 1 && word(selected[0], "FALSE")
      ? "constant_false"
      : "present_unknown";
}

function withQueryBindings(tokens: readonly Token[], domain?: "relation") {
  const bindings = new Map<string, { start: number; end: number }[]>();
  if (!tokens.some(token => word(token, "WITH"))) return bindings;
  const boundaries = new Array<number>(tokens.length);
  const closing = new Map<number, number>();
  const enclosing: { boundary: number; close: number }[] = [];
  let boundary = tokens.length;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index];
    if (token?.kind === "symbol" && token.value === ")") {
      enclosing.push({ boundary, close: index });
      boundary = index;
    }
    if (token?.kind === "symbol" && token.value === ";") boundary = index;
    boundaries[index] = boundary;
    if (token?.kind === "symbol" && token.value === "(") {
      const pair = enclosing.pop();
      if (pair !== undefined) closing.set(index, pair.close);
      boundary = pair?.boundary ?? tokens.length;
    }
  }
  for (let index = 0; index < tokens.length; index += 1) {
    if (!word(tokens[index], "WITH")) continue;
    const recursive = word(tokens[index + 1], "RECURSIVE");
    let cursor = index + (recursive ? 2 : 1);
    while (cursor < tokens.length) {
      const name = identifierAt(tokens, cursor, domain);
      if (name === undefined) break;
      cursor = name.next;
      if (tokens[cursor]?.value === "(") {
        const close = closing.get(cursor);
        if (close === undefined) break;
        cursor = close + 1;
      }
      if (!word(tokens[cursor], "AS")) break;
      cursor += 1;
      if (word(tokens[cursor], "NOT")) cursor += 1;
      if (word(tokens[cursor], "MATERIALIZED")) cursor += 1;
      const close = closing.get(cursor);
      if (close === undefined) break;
      const scopes = bindings.get(name.value.value) ?? [];
      scopes.push({ start: recursive ? index : close + 1, end: boundaries[index]! });
      bindings.set(name.value.value, scopes);
      cursor = close + 1;
      if (tokens[cursor]?.value !== ",") break;
      cursor += 1;
    }
  }
  return bindings;
}

function viewDependencies(
  tokens: readonly Token[]
): Pick<PostgresViewSourceOperation, "dependencies" | "dependencyState"> {
  let partial = (!word(tokens[0], "SELECT") && !word(tokens[0], "TABLE")) || tokens.some((token, index) =>
    ["UNION", "INTERSECT", "EXCEPT", "WITH"].some(value => word(token, value)) &&
    !word(tokens[index + 1], "ORDINALITY")
  );
  const localQueries = withQueryBindings(tokens, "relation");
  const dependencies: PostgresSourceQualifiedName[] = [];
  const levels = [{ query: false, tableList: false, expectTable: false, close: "" }];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const level = levels.at(-1)!;
    if (token.kind === "symbol" && token.value === level.close && levels.length > 1) {
      levels.pop();
      continue;
    }
    if (level.expectTable && (word(token, "ONLY") || word(token, "LATERAL"))) continue;
    if (token.kind === "symbol" && (token.value === "(" || token.value === "[")) {
      const grouped = token.value === "(" && level.expectTable &&
        !["SELECT", "WITH", "VALUES", "TABLE"].some(value => word(tokens[index + 1], value));
      levels.push({ query: false, tableList: grouped, expectTable: grouped, close: token.value === "(" ? ")" : "]" });
      level.expectTable = false;
      continue;
    }
    if (level.expectTable) {
      level.expectTable = false;
      if (word(token, "ROWS") && word(tokens[index + 1], "FROM")) {
        partial = true;
        index += 1;
        continue;
      }
      const parsed = qualifiedNameAt(tokens, index, "relation");
      if (parsed === undefined || parsed.value.parts.length > 2 || tokens[parsed.next]?.value === "(") {
        partial = true;
        continue;
      }
      const [first, second] = parsed.value.parts;
      const local = second === undefined && localQueries.get(first!.value)?.some(scope =>
        index >= scope.start && index < scope.end);
      if (!local) {
        if (second === undefined) partial = true;
        dependencies.push(parsed.value);
      }
      index = parsed.next - 1;
      continue;
    }
    if (token.kind === "word" && ["UNION", "INTERSECT", "EXCEPT"].includes(token.value)) {
      level.query = false;
      level.tableList = false;
    } else if (word(token, "TABLE") && !level.query && !level.tableList) {
      level.query = true;
      level.expectTable = true;
    } else if (word(token, "SELECT")) {
      level.query = true;
      level.tableList = false;
    } else if (level.query && word(token, "FROM") && !word(tokens[index - 1], "DISTINCT")) {
      level.tableList = true;
      level.expectTable = true;
    } else if (level.tableList) {
      if (word(token, "JOIN") || (token.kind === "symbol" && token.value === ",")) {
        level.expectTable = true;
      } else if (word(token, "WITH") && word(tokens[index + 1], "ORDINALITY")) {
        index += 1;
      } else if (token.kind === "word" &&
          ["WHERE", "GROUP", "HAVING", "WINDOW", "ORDER", "LIMIT", "OFFSET", "FETCH", "FOR",
            "UNION", "INTERSECT", "EXCEPT", "WITH"].includes(token.value)) {
        level.tableList = false;
      }
    }
  }
  if (partial) return { dependencyState: "partial", dependencies };
  return dependencies.length === 0
    ? { dependencyState: "none" }
    : { dependencyState: "complete", dependencies };
}

function tokenCanonical(token: Token): string {
  return token.kind === "literal" || token.kind === "body"
    ? `${token.kind}:${token.hash ?? ""}`
    : `${token.kind}:${token.value}`;
}

function tokensHash(tokens: readonly Token[]): string {
  return sha256(tokens.map(tokenCanonical).join("\u0000"));
}

function word(token: Token | undefined, expected: string): boolean {
  return token?.kind === "word" && token.value === expected;
}

function redactedIdentifier(token: Token | undefined): boolean {
  return token !== undefined &&
    (token.kind === "word" || token.kind === "quoted_identifier") &&
    token.identifierResourceExceeded !== true && token.identifierSemanticExceeded !== true &&
    Buffer.byteLength(token.value, "utf8") <= MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES &&
    isSecretLikePostgresIdentifier(token.value);
}

function identifier(token: Token | undefined): PostgresSourceIdentifier | undefined {
  const decodedBytes = token?.decodedByteLength ??
    (token === undefined ? 0 : Buffer.byteLength(token.value, "utf8"));
  if (
    token?.identifierResourceExceeded === true ||
    token?.identifierSemanticExceeded === true ||
    decodedBytes > MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES
  ) {
    return undefined;
  }
  if (token?.kind === "quoted_identifier") {
    return token.value.length === 0 || isSecretLikePostgresIdentifier(token.value)
      ? undefined
      : { value: token.value, quoted: true };
  }
  if (
    token?.kind === "word" &&
    /^[A-Z_][A-Z0-9_$]*$/u.test(token.value) &&
    !isSecretLikePostgresIdentifier(token.value)
  ) {
    return { value: asciiLowerCase(token.value), quoted: false };
  }
  return undefined;
}

function identifierAt(
  tokens: readonly Token[],
  start: number,
  redactedDomain?: PostgresIdentifierDomain
): { readonly value: PostgresSourceIdentifier; readonly next: number } | undefined {
  const token = tokens[start];
  const value = identifier(token);
  if (value !== undefined) return { value, next: start + 1 };
  if (redactedDomain === undefined || tokens[start + 1]?.value === "." || !token || !redactedIdentifier(token) ||
      (token.kind === "word" && !/^[A-Z_][A-Z0-9_$]*$/u.test(token.value))) return undefined;
  const name = token.kind === "word" ? asciiLowerCase(token.value) : token.value;
  const opaque = redactedPostgresIdentifier(name, redactedDomain);
  return opaque === undefined ? undefined : { value: { value: opaque, quoted: true }, next: start + 1 };
}

function qualifiedNameAt(
  tokens: readonly Token[],
  start: number,
  redactedDomain?: "relation" | "routine"
): { readonly value: PostgresSourceQualifiedName; readonly next: number } | undefined {
  const first = identifierAt(tokens, start, redactedDomain);
  if (first === undefined) {
    return undefined;
  }
  const parts: PostgresSourceIdentifier[] = [first.value];
  let next = first.next;
  while (
    tokens[next]?.kind === "symbol" &&
    tokens[next]?.value === "." &&
    parts.length < 3
  ) {
    const part = identifierAt(tokens, next + 1, redactedDomain);
    if (part === undefined) {
      return undefined;
    }
    parts.push(part.value);
    next = part.next;
  }
  return {
    value: {
      parts: parts as [
        PostgresSourceIdentifier,
        ...PostgresSourceIdentifier[]
      ]
    },
    next
  };
}

type TemporaryTypeKind = "table" | "view" | "type" | "sequence";

export type PostgresTemporaryTypeChange = {
  readonly kind: TemporaryTypeKind;
  readonly name: string;
  readonly explicitTemporarySchema: boolean;
} & (
  | { readonly action: "create"; readonly dropOnCommit: boolean }
  | { readonly action: "rename"; readonly nextName: string }
  | { readonly action: "drop"; readonly cascade: boolean }
);

export function parsePostgresTemporaryTypeChange(
  statement: string, trackExistingObjects: boolean
): PostgresTemporaryTypeChange | "unknown" | undefined {
  if (!trackExistingObjects && !/\b(?:temp(?:orary)?|pg_temp(?:_\d+)?)\b/iu.test(statement)) return undefined;
  const executable = postgresSqlLexicalView(statement, false).normalized.trim();
  const createTemporary = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+(?:TABLE|VIEW|SEQUENCE)\b/u.test(executable) ||
    (/^CREATE\s+(?:TABLE|VIEW|TYPE|SEQUENCE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:PG_TEMP(?:_\d+)?|<IDENT>)\s*\./u.test(executable) &&
      /\bpg_temp(?:_\d+)?\b/iu.test(statement));
  const lifecycle = trackExistingObjects && /^(?:ALTER|DROP)\s+(?:TABLE|VIEW|TYPE|SEQUENCE)\b/u.test(executable);
  if (!createTemporary && !lifecycle) return undefined;
  const tokenized = tokenize(statement, DEFAULT_MAX_POSTGRES_SOURCE_TOKENS);
  if (tokenized === undefined || "code" in tokenized) return createTemporary ? "unknown" : undefined;
  const tokens = tokenized;
  const create = word(tokens[0], "CREATE");
  let index = create && word(tokens[1], "OR") && word(tokens[2], "REPLACE") ? 3 : 1;
  if (create && (word(tokens[index], "GLOBAL") || word(tokens[index], "LOCAL"))) index++;
  const temporary = create && (word(tokens[index], "TEMP") || word(tokens[index], "TEMPORARY"));
  if (temporary) index++;
  const kind = word(tokens[index], "TABLE") ? "table" :
    word(tokens[index], "VIEW") ? "view" : word(tokens[index], "TYPE") ? "type" :
    word(tokens[index], "SEQUENCE") ? "sequence" : undefined;
  if (!kind || (temporary && kind === "type")) return undefined;
  index = conditionAt(tokens, index + 1, create ? "not_exists" : "exists").next;
  if (word(tokens[index], "ONLY")) index++;
  const target = qualifiedNameAt(tokens, index, "relation");
  if (!target || target.value.parts.length > 2) return undefined;
  const explicitlyQualified = target.value.parts.length === 2;
  const explicitTemporarySchema = explicitlyQualified && /^pg_temp(?:_\d+)?$/u.test(target.value.parts[0]!.value);
  if (explicitlyQualified && !explicitTemporarySchema) return undefined;
  // The temporary registry needs equality across statements, not display names.
  const name = sha256(target.value.parts.at(-1)!.value);
  const object = {kind, name, explicitTemporarySchema} as const;
  const tail = tokens.slice(target.next);
  if (create && (temporary || explicitTemporarySchema)) {
    const dropOnCommit = tail.some((item, i) => word(item, "ON") &&
      word(tail[i + 1], "COMMIT") && word(tail[i + 2], "DROP"));
    return {...object, action: "create", dropOnCommit};
  }
  if (word(tokens[0], "ALTER") && word(tail[0], "RENAME") && word(tail[1], "TO")) {
    const nextName = identifierAt(tail, 2, "relation");
    if (nextName?.next === tail.length) return {...object, action: "rename", nextName: sha256(nextName.value.value)};
  }
  if (word(tokens[0], "DROP") && (tail.length === 0 ||
    (tail.length === 1 && (word(tail[0], "CASCADE") || word(tail[0], "RESTRICT"))))) {
    return {...object, action: "drop", cascade: word(tail[0], "CASCADE")};
  }
}

function matchingParen(tokens: readonly Token[], start: number): number | undefined {
  if (tokens[start]?.value !== "(") {
    return undefined;
  }
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index]?.value === "(") {
      depth += 1;
    } else if (tokens[index]?.value === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return undefined;
}

function splitTopLevel(
  tokens: readonly Token[],
  separator = ","
): readonly (readonly Token[])[] {
  const result: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === "symbol" && (token.value === "(" || token.value === "[")) {
      depth += 1;
    } else if (token.kind === "symbol" && (token.value === ")" || token.value === "]")) {
      depth -= 1;
    }
    if (token.kind === "symbol" && token.value === separator && depth === 0) {
      result.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  result.push(current);
  return result;
}

function conditionAt(
  tokens: readonly Token[],
  start: number,
  expected: "exists" | "not_exists"
): { readonly condition: PostgresSourceOperationCondition; readonly next: number } {
  if (
    expected === "exists" &&
    word(tokens[start], "IF") &&
    word(tokens[start + 1], "EXISTS")
  ) {
    return { condition: "if_exists", next: start + 2 };
  }
  if (
    expected === "not_exists" &&
    word(tokens[start], "IF") &&
    word(tokens[start + 1], "NOT") &&
    word(tokens[start + 2], "EXISTS")
  ) {
    return { condition: "if_not_exists", next: start + 3 };
  }
  return { condition: "always", next: start };
}

function parseIdentifierList(
  tokens: readonly Token[],
  redactedDomain?: "column"
): readonly PostgresSourceIdentifier[] | undefined {
  const result: PostgresSourceIdentifier[] = [];
  for (const part of splitTopLevel(tokens)) {
    const parsed = identifierAt(part, 0, redactedDomain);
    if (parsed === undefined || parsed.next !== part.length) {
      return undefined;
    }
    result.push(parsed.value);
  }
  return result;
}

const checkValueKeywords = new Set([
  "CURRENT_CATALOG", "CURRENT_DATE", "CURRENT_ROLE", "CURRENT_SCHEMA", "CURRENT_TIME",
  "CURRENT_TIMESTAMP", "CURRENT_USER", "FALSE", "LOCALTIME", "LOCALTIMESTAMP",
  "NULL", "SESSION_USER", "SYSTEM_USER", "TRUE", "USER"
]);

function simpleCheckColumns(tokens: readonly Token[], start: number): readonly PostgresSourceIdentifier[] | undefined {
  if (tokens[start]?.value !== "(") return undefined;
  const close = matchingParen(tokens, start);
  if (close === undefined) return undefined;
  const expression = tokens.slice(start + 1, close);
  const column = identifierAt(expression, 0, "column");
  if (column === undefined || !word(expression[column.next], "IS")) return undefined;
  const nullAt = column.next + (word(expression[column.next + 1], "NOT") ? 2 : 1);
  if (nullAt + 1 !== expression.length || !word(expression[nullAt], "NULL")) return undefined;
  return !column.value.quoted && checkValueKeywords.has(column.value.value.toUpperCase()) ? [] : [column.value];
}

function checkNameColumn(tokens: readonly Token[], start: number): PostgresSourceIdentifier | undefined {
  const close = matchingParen(tokens, start);
  if (close === undefined) return undefined;
  const expression = tokens.slice(start + 1, close);
  const column = identifierAt(expression, 0, "column");
  if (column === undefined || (!column.value.quoted && checkValueKeywords.has(column.value.value.toUpperCase()))) return undefined;
  const inAt = column.next + Number(word(expression[column.next], "NOT"));
  const listStart = inAt + 1;
  if (!word(expression[inAt], "IN") ||
      matchingParen(expression, listStart) !== expression.length - 1) return undefined;
  const values = splitTopLevel(expression.slice(listStart + 1, -1));
  if (values.length === 0 || !values.every((part) => part.length === 1 && part[0]?.kind === "literal")) return undefined;
  return column.value;
}

function findWord(tokens: readonly Token[], expected: string, start = 0): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index]?.value === "(") {
      depth += 1;
    } else if (tokens[index]?.value === ")") {
      depth -= 1;
    } else if (depth === 0 && word(tokens[index], expected)) {
      return index;
    }
  }
  return -1;
}

function foreignKeyActionAt(
  tokens: readonly Token[],
  event: "DELETE" | "UPDATE"
): PostgresConstraintSourceOperation["onDelete"] | undefined {
  for (let index = 0; index < tokens.length - 2; index += 1) {
    if (!word(tokens[index], "ON") || !word(tokens[index + 1], event)) {
      continue;
    }
    if (word(tokens[index + 2], "CASCADE")) return "cascade";
    if (word(tokens[index + 2], "RESTRICT")) return "restrict";
    if (
      word(tokens[index + 2], "NO") &&
      word(tokens[index + 3], "ACTION")
    ) {
      return "no_action";
    }
    if (
      word(tokens[index + 2], "SET") &&
      word(tokens[index + 3], "NULL")
    ) {
      return "set_null";
    }
    if (
      word(tokens[index + 2], "SET") &&
      word(tokens[index + 3], "DEFAULT")
    ) {
      return "set_default";
    }
  }
  return undefined;
}

function base(
  fingerprint: string,
  ordinal: number,
  condition: PostgresSourceOperationCondition,
  cascade = false
) {
  return {
    formatVersion: POSTGRES_SOURCE_OPERATION_FORMAT_VERSION,
    statementFingerprint: fingerprint,
    ordinal,
    condition,
    ...(cascade ? { cascade: true } : {})
  } as const;
}

function enumLabelOperand(
  token: Token | undefined
): PostgresSourceEnumLabelOperand | undefined {
  return token?.kind !== "literal" ||
    token.enumLabelHash === undefined ||
    token.decodedByteLength === undefined ||
    token.enumLabelResourceExceeded === true ||
    token.literalDecodingUnsupported === true
    ? undefined
    : {
        hash: token.enumLabelHash,
        decodedByteLength: token.decodedByteLength
      };
}

function enumDefinitionHash(value: unknown): string {
  return sha256(`${ENUM_DEFINITION_HASH_DOMAIN}\u0000${JSON.stringify(value)}`);
}

const BUILT_IN_TYPE_NAMES = new Set([
  "any",
  "anyarray",
  "anycompatible",
  "anycompatiblearray",
  "anycompatiblenonarray",
  "anycompatiblerange",
  "anyelement",
  "anyenum",
  "anynonarray",
  "anyrange",
  "bigint",
  "bigserial",
  "bit",
  "bit varying",
  "bool",
  "boolean",
  "box",
  "bpchar",
  "bytea",
  "char",
  "character",
  "character varying",
  "cid",
  "cidr",
  "circle",
  "date",
  "decimal",
  "double precision",
  "event_trigger",
  "float4",
  "float8",
  "inet",
  "int",
  "int2",
  "int4",
  "int8",
  "integer",
  "internal",
  "interval",
  "json",
  "jsonb",
  "language_handler",
  "line",
  "lseg",
  "macaddr",
  "macaddr8",
  "money",
  "name",
  "numeric",
  "oid",
  "opaque",
  "path",
  "pg_lsn",
  "point",
  "polygon",
  "real",
  "record",
  "refcursor",
  "regclass",
  "regcollation",
  "regconfig",
  "regdictionary",
  "regnamespace",
  "regoper",
  "regoperator",
  "regproc",
  "regprocedure",
  "regrole",
  "regtype",
  "serial",
  "serial2",
  "serial4",
  "serial8",
  "smallint",
  "smallserial",
  "text",
  "time",
  "time with time zone",
  "time without time zone",
  "timestamp",
  "timestamp with time zone",
  "timestamp without time zone",
  "timetz",
  "timestamptz",
  "trigger",
  "tsquery",
  "tsvector",
  "txid_snapshot",
  "unknown",
  "uuid",
  "varbit",
  "varchar",
  "void",
  "xid",
  "xid8",
  "xml"
]);

function withoutArraySuffix(tokens: readonly Token[]): {
  readonly core: readonly Token[];
  readonly arrayDimensions: number;
  readonly valid: boolean;
} {
  let end = tokens.length;
  let arrayDimensions = 0;
  while (end > 0 && tokens[end - 1]?.value === "]") {
    const emptyOpen = end >= 2 && tokens[end - 2]?.value === "["
      ? end - 2
      : undefined;
    const boundedOpen = end >= 3 &&
      tokens[end - 3]?.value === "[" &&
      tokens[end - 2]?.kind === "word" &&
      /^[0-9]+$/u.test(tokens[end - 2]?.value ?? "")
      ? end - 3
      : undefined;
    const open = emptyOpen ?? boundedOpen;
    if (open === undefined) {
      return { core: tokens, arrayDimensions: 0, valid: false };
    }
    arrayDimensions += 1;
    end = open;
  }
  if (tokens.slice(0, end).some((token) =>
    token.value === "[" || token.value === "]"
  )) {
    return { core: tokens, arrayDimensions: 0, valid: false };
  }
  return { core: tokens.slice(0, end), arrayDimensions, valid: true };
}

function timestampWithTimeZoneIdentity(tokens: readonly Token[]): string | undefined {
  const array = withoutArraySuffix(tokens);
  if (!array.valid) return undefined;
  const sqlArray = word(array.core.at(-1), "ARRAY");
  let core = sqlArray ? array.core.slice(0, -1) : array.core;
  const precision = core.findIndex((token) => token.value === "(");
  if (precision !== -1) {
    const value = core[precision + 1];
    if ((precision !== 1 && precision !== 3) || value?.kind !== "word" ||
        !/^[0-9]+$/u.test(value.value) || core[precision + 2]?.value !== ")") return undefined;
    core = [...core.slice(0, precision), ...core.slice(precision + 3)];
  }
  const qualified = core.length === 3 && core[1]?.value === "." &&
    identifier(core[0])?.value === "pg_catalog" && identifier(core[2])?.value === "timestamptz";
  const shorthand = core.length === 1 && word(core[0], "TIMESTAMPTZ");
  const longhand = core.length === 4 &&
    ["TIMESTAMP", "WITH", "TIME", "ZONE"].every((keyword, index) => word(core[index], keyword));
  if (!((qualified && (precision === -1 || precision === 3)) ||
        ((shorthand || longhand) && (precision === -1 || precision === 1)))) return undefined;
  return sqlArray || array.arrayDimensions > 0 ? "timestamptz[]" : "timestamptz";
}

type SourceTypeDependencyAnalysis =
  | { readonly status: "builtin" }
  | {
      readonly status: "selector";
      readonly selector: PostgresSourceTypeDependencySelector;
    }
  | { readonly status: "unsupported" };

function analyzeSourceTypeDependency(
  sourceTokens: readonly Token[]
): SourceTypeDependencyAnalysis {
  if (timestampWithTimeZoneIdentity(sourceTokens) !== undefined) return { status: "builtin" };
  const array = withoutArraySuffix(sourceTokens);
  if (!array.valid || array.core.length === 0) {
    return { status: "unsupported" };
  }
  const { core: arrayless, arrayDimensions } = array;
  let core = arrayless;
  const modifierOpen = core.findIndex((token) => token.value === "(");
  if (modifierOpen !== -1) {
    const close = matchingParen(core, modifierOpen);
    if (close !== core.length - 1) {
      return { status: "unsupported" };
    }
    core = core.slice(0, modifierOpen);
  }
  const canonical = core.map((token) => asciiLowerCase(token.value))
    .join(" ")
    .replace(/\s+([.])/gu, "$1")
    .replace(/([.])\s+/gu, "$1");
  if (
    core.every((token) => token.kind === "word") &&
    BUILT_IN_TYPE_NAMES.has(canonical)
  ) {
    return { status: "builtin" };
  }
  const name = qualifiedNameAt(core, 0);
  if (name === undefined || name.next !== core.length) {
    return { status: "unsupported" };
  }
  const parts = name.value.parts;
  if (
    parts.length === 2 &&
    parts[0]?.quoted === false &&
    parts[0].value === "pg_catalog" &&
    parts[1]?.quoted === false &&
    BUILT_IN_TYPE_NAMES.has(parts[1]?.value ?? "")
  ) {
    return { status: "builtin" };
  }
  if (modifierOpen !== -1) {
    return { status: "unsupported" };
  }
  return {
    status: "selector",
    selector: {
      resolution: parts.length === 2 ? "resolved" : "unresolved",
      name: name.value,
      arrayDimensions
    }
  };
}

function renderCanonicalTypeToken(token: Token): string {
  return token.kind === "quoted_identifier"
    ? `"${token.value.replace(/"/gu, '""')}"`
    : asciiLowerCase(token.value);
}

function renderCanonicalTypeTokens(tokens: readonly Token[]): string {
  return tokens.map(renderCanonicalTypeToken)
    .join(" ")
    .replace(/\s+([.,()[\]])/gu, "$1")
    .replace(/([.(\[])\s+/gu, "$1");
}

function parseColumnDefinition(
  table: PostgresSourceQualifiedName,
  part: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresSourceOperation[] | undefined {
  if (part.length === 0) {
    return [];
  }
  let constraintName: PostgresSourceIdentifier | undefined;
  let index = 0;
  if (word(part[index], "CONSTRAINT")) {
    const parsed = identifierAt(part, index + 1, "constraint");
    if (parsed === undefined) {
      return undefined;
    }
    constraintName = parsed.value;
    index = parsed.next;
  }
  const constraintKinds = ["PRIMARY", "UNIQUE", "CHECK", "FOREIGN"];
  if (constraintKinds.some((kind) => word(part[index], kind))) {
    const kind = word(part[index], "PRIMARY")
      ? "primary_key"
      : word(part[index], "UNIQUE")
        ? "unique"
        : word(part[index], "CHECK")
          ? "check"
          : "foreign_key";
    const afterKind = index + (kind === "primary_key" ? 2 : 1);
    if ((kind === "primary_key" || kind === "unique") &&
        word(part[afterKind], "USING") && word(part[afterKind + 1], "INDEX")) return undefined;
    const open = part.findIndex((token, tokenIndex) =>
      tokenIndex >= index && token.value === "("
    );
    const close = open === -1 ? undefined : matchingParen(part, open);
    const checkColumns = kind === "check" && open >= 0 ? simpleCheckColumns(part, open) : undefined;
    const generatedCheckColumn = kind === "check" && constraintName === undefined && open >= 0
      ? checkNameColumn(part, open) : undefined;
    const columns = kind === "check"
      ? checkColumns ?? []
      : open === -1 || close === undefined
        ? []
        : parseIdentifierList(part.slice(open + 1, close), "column");
    if (columns === undefined) {
      return undefined;
    }
    let includedColumns: readonly PostgresSourceIdentifier[] | undefined;
    if ((kind === "primary_key" || kind === "unique") && close !== undefined && word(part[close + 1], "INCLUDE")) {
      const includeEnd = matchingParen(part, close + 2);
      if (includeEnd === undefined) return undefined;
      includedColumns = parseIdentifierList(part.slice(close + 3, includeEnd), "column");
      if (includedColumns === undefined) return undefined;
    }
    let referencedTable: PostgresSourceQualifiedName | undefined;
    let referencedColumns: readonly PostgresSourceIdentifier[] | undefined;
    const references = findWord(part, "REFERENCES", index);
    if (references !== -1) {
      const target = qualifiedNameAt(part, references + 1, "relation");
      if (target === undefined) {
        return undefined;
      }
      referencedTable = target.value;
      if (part[target.next]?.value === "(") {
        const referencedClose = matchingParen(part, target.next);
        if (referencedClose === undefined) {
          return undefined;
        }
        referencedColumns = parseIdentifierList(
          part.slice(target.next + 1, referencedClose), "column"
        );
        if (referencedColumns === undefined) {
          return undefined;
        }
      }
    }
    const onDelete = kind === "foreign_key"
      ? foreignKeyActionAt(part, "DELETE")
      : undefined;
    const onUpdate = kind === "foreign_key"
      ? foreignKeyActionAt(part, "UPDATE")
      : undefined;
    const operation: PostgresConstraintSourceOperation = {
      ...base(fingerprint, ordinal, "always"),
      family: "constraint",
      action: "add",
      table,
      ...(constraintName === undefined ? {} : { constraint: constraintName }),
      constraintKind: kind,
      columns,
      ...(includedColumns === undefined ? {} : { includedColumns }),
      ...(kind === "primary_key" && primaryKeyCanDefer(part, afterKind)
        ? { deferrablePrimaryKey: true as const } : {}),
      ...(kind === "check" && checkColumns === undefined ? { partialColumnDependencies: true as const } : {}),
      ...(generatedCheckColumn === undefined ? {} : { generatedCheckColumn }),
      ...(referencedTable === undefined ? {} : { referencedTable }),
      ...(referencedColumns === undefined ? {} : { referencedColumns }),
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
      validated: !(
        word(part.at(-2), "NOT") && word(part.at(-1), "VALID")
      ),
      definitionHash: tokensHash(part)
    };
    return [operation];
  }

  const column = identifierAt(part, 0, "column");
  if (column === undefined || column.next >= part.length) {
    return undefined;
  }
  const boundaryWords = new Set([
    "CHECK",
    "COLLATE",
    "CONSTRAINT",
    "DEFAULT",
    "GENERATED",
    "NOT",
    "NULL",
    "PRIMARY",
    "REFERENCES",
    "UNIQUE"
  ]);
  let typeEnd = column.next;
  while (
    typeEnd < part.length &&
    !(part[typeEnd]?.kind === "word" && boundaryWords.has(
      part[typeEnd]?.value ?? ""
    ))
  ) {
    typeEnd += 1;
  }
  const dataTypeTokens = part.slice(column.next, typeEnd);
  const dataType = renderCanonicalTypeTokens(dataTypeTokens);
  if (dataType.length === 0 || dataType.length > 512) {
    return undefined;
  }
  const typeAnalysis = analyzeSourceTypeDependency(dataTypeTokens);
  if (typeAnalysis.status === "unsupported") {
    return undefined;
  }
  const typeDependency = typeAnalysis.status === "selector"
    ? typeAnalysis.selector
    : undefined;
  let nullable: boolean | undefined;
  let nullabilityIndex = -1;
  let caseDepth = 0;
  for (let cursor = typeEnd; cursor < part.length; cursor += 1) {
    const token = part[cursor];
    if (token?.kind === "symbol" && token.value === "(") {
      cursor = matchingParen(part, cursor) ?? part.length;
      continue;
    }
    if (word(token, "CASE")) caseDepth += 1;
    else if (word(token, "END") && caseDepth > 0) caseDepth -= 1;
    if (caseDepth > 0) continue;
    const previous = part[cursor - 1];
    if (word(token, "NOT") && word(part[cursor + 1], "NULL") && !word(previous, "IS")) {
      nullable = false;
      nullabilityIndex = cursor;
      cursor += 1;
    } else if (nullable === undefined && word(token, "NULL") &&
        !["DEFAULT", "SET", "IS", "NOT", "FROM"].some((keyword) => word(previous, keyword))) {
      nullable = true;
      nullabilityIndex = cursor;
    }
  }
  const defaultIndex = findWord(part, "DEFAULT", typeEnd);
  const generatedIndex = findWord(part, "GENERATED", typeEnd);
  const defaultEndCandidates = [
    generatedIndex,
    nullabilityIndex,
    findWord(part, "CONSTRAINT", defaultIndex + 1),
    findWord(part, "PRIMARY", defaultIndex + 1),
    findWord(part, "UNIQUE", defaultIndex + 1),
    findWord(part, "REFERENCES", defaultIndex + 1),
    findWord(part, "CHECK", defaultIndex + 1)
  ].filter((value) => value > defaultIndex);
  const defaultEnd = defaultEndCandidates.length === 0
    ? part.length
    : Math.min(...defaultEndCandidates);
  const columnOperation: PostgresColumnSourceOperation = {
    ...base(fingerprint, ordinal, "always"),
    family: "column",
    action: "add",
    table,
    column: column.value,
    dataType,
    ...(typeDependency === undefined ? {} : { typeDependency }),
    ...(nullable === undefined ? {} : { nullable }),
    ...(defaultIndex === -1
      ? {}
      : {
          defaultExpressionHash: tokensHash(
            part.slice(defaultIndex + 1, defaultEnd)
          )
        }),
    ...(generatedIndex === -1
      ? {}
      : {
          generatedExpressionHash: tokensHash(part.slice(generatedIndex + 1))
        }),
    ...(generatedIndex !== -1 && findWord(part, "IDENTITY", generatedIndex) !== -1
      ? {
          identity:
            findWord(part, "ALWAYS", generatedIndex) !== -1
              ? "always" as const
              : "by_default" as const
        }
      : {}),
    definitionHash: tokensHash(part)
  };
  const operations: PostgresSourceOperation[] = [columnOperation];
  const inlineKinds = [
    ["PRIMARY", "primary_key"],
    ["UNIQUE", "unique"],
    ["CHECK", "check"],
    ["REFERENCES", "foreign_key"]
  ] as const;
  for (const [keyword, constraintKind] of inlineKinds) {
    const at = findWord(part, keyword, typeEnd);
    if (at === -1) {
      continue;
    }
    const explicitlyNamed = at >= typeEnd + 2 && word(part[at - 2], "CONSTRAINT");
    const inlineName = explicitlyNamed ? identifierAt(part, at - 1, "constraint") : undefined;
    if (explicitlyNamed && inlineName?.next !== at) return undefined;
    let referencedTable: PostgresSourceQualifiedName | undefined;
    let referencedColumns: readonly PostgresSourceIdentifier[] | undefined;
    if (keyword === "REFERENCES") {
      const target = qualifiedNameAt(part, at + 1, "relation");
      if (target === undefined) {
        return undefined;
      }
      referencedTable = target.value;
      if (part[target.next]?.value === "(") {
        const close = matchingParen(part, target.next);
        if (close === undefined) {
          return undefined;
        }
        referencedColumns = parseIdentifierList(
          part.slice(target.next + 1, close), "column"
        );
      }
    }
    const onDelete = constraintKind === "foreign_key"
      ? foreignKeyActionAt(part, "DELETE")
      : undefined;
    const onUpdate = constraintKind === "foreign_key"
      ? foreignKeyActionAt(part, "UPDATE")
      : undefined;
    const checkColumns = constraintKind === "check" ? simpleCheckColumns(part, at + 1) : undefined;
    const generatedCheckColumn = constraintKind === "check" && inlineName === undefined
      ? checkNameColumn(part, at + 1) : undefined;
    operations.push({
      ...base(fingerprint, ordinal, "always"),
      family: "constraint",
      action: "add",
      table,
      ...(inlineName === undefined ? {} : { constraint: inlineName.value }),
      constraintKind,
      columns: checkColumns ?? [column.value],
      ...(constraintKind === "primary_key" && primaryKeyCanDefer(part, at + 2, true)
        ? { deferrablePrimaryKey: true as const } : {}),
      ...(constraintKind === "check" && checkColumns === undefined ? { partialColumnDependencies: true as const } : {}),
      ...(generatedCheckColumn === undefined ? {} : { generatedCheckColumn }),
      ...(referencedTable === undefined ? {} : { referencedTable }),
      ...(referencedColumns === undefined ? {} : { referencedColumns }),
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
      validated: true,
      definitionHash: tokensHash(part.slice(at))
    });
  }
  return operations;
}

function primaryKeyCanDefer(tokens: readonly Token[], start: number, inline = false): boolean {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.value === "(") depth++;
    if (token?.value === ")") depth--;
    if (depth !== 0) continue;
    if (inline && (word(token, "CONSTRAINT") || word(token, "REFERENCES") ||
        word(token, "CHECK") || word(token, "UNIQUE"))) return false;
    if (word(token, "DEFERRABLE") && !word(tokens[index - 1], "NOT")) return true;
  }
  return false;
}

function parseCreateType(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number,
  start: number
): readonly PostgresTypeSourceOperation[] | undefined {
  const object = qualifiedNameAt(tokens, start);
  if (
    object === undefined ||
    object.value.parts.length > 2 ||
    !word(tokens[object.next], "AS") ||
    !word(tokens[object.next + 1], "ENUM") ||
    tokens[object.next + 2]?.value !== "("
  ) {
    return undefined;
  }
  const open = object.next + 2;
  const close = matchingParen(tokens, open);
  if (close === undefined || close !== tokens.length - 1) {
    return undefined;
  }
  const parts = close === open + 1
    ? []
    : splitTopLevel(tokens.slice(open + 1, close));
  if (parts.length > MAX_POSTGRES_ENUM_LABELS_PER_TYPE) {
    return undefined;
  }
  const labels = parts.map((part, order) => {
    const label = part.length === 1 ? enumLabelOperand(part[0]) : undefined;
    return label === undefined ? undefined : { ...label, order };
  });
  if (labels.some((label) => label === undefined)) {
    return undefined;
  }
  const retainedLabels = labels.filter(
    (label): label is NonNullable<typeof label> => label !== undefined
  );
  return [{
    ...base(fingerprint, ordinal, "always"),
    family: "type",
    action: "create",
    object: object.value,
    typeKind: "enum",
    labels: retainedLabels,
    definitionHash: enumDefinitionHash({
      action: "create",
      object: object.value,
      labels: retainedLabels
    })
  }];
}

function parseAlterType(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresTypeSourceOperation[] | undefined {
  const object = qualifiedNameAt(tokens, 2);
  if (object === undefined || object.value.parts.length > 2) {
    return undefined;
  }
  const start = object.next;
  if (word(tokens[start], "ADD") && word(tokens[start + 1], "VALUE")) {
    const conditional = conditionAt(tokens, start + 2, "not_exists");
    const label = enumLabelOperand(tokens[conditional.next]);
    if (label === undefined) {
      return undefined;
    }
    let cursor = conditional.next + 1;
    let placement: PostgresTypeSourceOperation["placement"];
    if (word(tokens[cursor], "BEFORE") || word(tokens[cursor], "AFTER")) {
      const neighbor = enumLabelOperand(tokens[cursor + 1]);
      if (neighbor === undefined) {
        return undefined;
      }
      placement = {
        relation: word(tokens[cursor], "BEFORE") ? "before" : "after",
        neighbor
      };
      cursor += 2;
    }
    if (cursor !== tokens.length) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, conditional.condition),
      family: "type",
      action: "add_value",
      object: object.value,
      typeKind: "enum",
      label,
      ...(placement === undefined ? {} : { placement }),
      definitionHash: enumDefinitionHash({
        action: "add_value",
        object: object.value,
        label,
        placement: placement ?? null
      })
    }];
  }
  if (word(tokens[start], "RENAME") && word(tokens[start + 1], "VALUE")) {
    const oldLabel = enumLabelOperand(tokens[start + 2]);
    const newLabel = word(tokens[start + 3], "TO")
      ? enumLabelOperand(tokens[start + 4])
      : undefined;
    if (oldLabel === undefined || newLabel === undefined || start + 5 !== tokens.length) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "type",
      action: "rename_value",
      object: object.value,
      typeKind: "enum",
      oldLabel,
      newLabel,
      definitionHash: enumDefinitionHash({
        action: "rename_value",
        object: object.value,
        oldLabel,
        newLabel
      })
    }];
  }
  if (word(tokens[start], "RENAME") && word(tokens[start + 1], "TO")) {
    const renameTo = identifierAt(tokens, start + 2);
    if (renameTo === undefined || renameTo.next !== tokens.length) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "type",
      action: "rename",
      object: object.value,
      typeKind: "enum",
      renameTo: renameTo.value
    }];
  }
  if (word(tokens[start], "SET") && word(tokens[start + 1], "SCHEMA")) {
    const schema = identifierAt(tokens, start + 2);
    if (schema === undefined || schema.next !== tokens.length) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "type",
      action: "set_schema",
      object: object.value,
      typeKind: "enum",
      schema: schema.value
    }];
  }
  return undefined;
}

function parseDropType(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresTypeSourceOperation[] | undefined {
  const conditional = conditionAt(tokens, 2, "exists");
  let end = tokens.length;
  let cascade = false;
  if (word(tokens.at(-1), "CASCADE") || word(tokens.at(-1), "RESTRICT")) {
    cascade = word(tokens.at(-1), "CASCADE");
    end -= 1;
  }
  const parts = splitTopLevel(tokens.slice(conditional.next, end));
  if (
    parts.length === 0 ||
    parts.length > MAX_POSTGRES_TYPE_OPERATIONS_PER_STATEMENT
  ) {
    return undefined;
  }
  const operations: PostgresTypeSourceOperation[] = [];
  for (const part of parts) {
    const object = qualifiedNameAt(part, 0);
    if (
      object === undefined ||
      object.value.parts.length > 2 ||
      object.next !== part.length
    ) {
      return undefined;
    }
    operations.push({
      ...base(fingerprint, ordinal, conditional.condition, cascade),
      family: "type",
      action: "drop",
      object: object.value,
      typeKind: "enum"
    });
  }
  return operations;
}

function parseCreate(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresSourceOperation[] | undefined {
  let index = 1;
  let replace = false;
  if (word(tokens[index], "OR") && word(tokens[index + 1], "REPLACE")) {
    replace = true;
    index += 2;
  }
  let materialized = false;
  let unique = false;
  if (word(tokens[index], "MATERIALIZED")) {
    materialized = true;
    index += 1;
  } else if (word(tokens[index], "UNIQUE")) {
    unique = true;
    index += 1;
  }

  if (word(tokens[index], "TYPE")) {
    return replace
      ? undefined
      : parseCreateType(tokens, fingerprint, ordinal, index + 1);
  }

  if (word(tokens[index], "SCHEMA")) {
    const conditional = conditionAt(tokens, index + 1, "not_exists");
    const object = qualifiedNameAt(tokens, conditional.next);
    if (object === undefined || object.value.parts.length !== 1) {
      return undefined;
    }
    const authorization = findWord(tokens, "AUTHORIZATION", object.next);
    const owner = authorization === -1
      ? undefined
      : identifierAt(tokens, authorization + 1)?.value;
    const operation: PostgresSchemaSourceOperation = {
      ...base(fingerprint, ordinal, conditional.condition),
      family: "schema",
      action: "create",
      object: object.value,
      ...(owner === undefined ? {} : { owner }),
      definitionHash: fingerprint
    };
    return [operation];
  }

  if (word(tokens[index], "TABLE")) {
    index += 1;
    if (word(tokens[index], "UNLOGGED") || word(tokens[index], "TEMPORARY") ||
      word(tokens[index], "TEMP")) {
      return undefined;
    }
    const conditional = conditionAt(tokens, index, "not_exists");
    const object = qualifiedNameAt(tokens, conditional.next, "relation");
    if (object === undefined || tokens[object.next]?.value !== "(") {
      return undefined;
    }
    const close = matchingParen(tokens, object.next);
    if (close === undefined || close !== tokens.length - 1) {
      return undefined;
    }
    const table: PostgresTableSourceOperation = {
      ...base(fingerprint, ordinal, conditional.condition),
      family: "table",
      action: "create",
      object: object.value,
      definitionHash: fingerprint
    };
    const operations: PostgresSourceOperation[] = [];
    let redactedColumnDefinitions = false;
    for (const part of splitTopLevel(tokens.slice(object.next + 1, close))) {
      const first = part[0];
      const parsed = parseColumnDefinition(object.value, part, fingerprint, ordinal);
      if (parsed === undefined) {
        // A separate constraint can refer to a withheld name. Its omission
        // must not discard the rest of the table declaration.
        if (["CONSTRAINT", "PRIMARY", "UNIQUE", "FOREIGN", "CHECK"].some((kind) => word(first, kind)) &&
            part.some(redactedIdentifier)) {
          redactedColumnDefinitions = true;
          continue;
        }
        return undefined;
      }
      operations.push(...parsed.map((operation) => ({
        ...operation,
        condition: conditional.condition
      })));
    }
    return [redactedColumnDefinitions ? { ...table, redactedColumnDefinitions } : table, ...operations];
  }

  if (word(tokens[index], "INDEX")) {
    index += 1;
    if (word(tokens[index], "CONCURRENTLY")) {
      index += 1;
    }
    const conditional = conditionAt(tokens, index, "not_exists");
    const object = qualifiedNameAt(tokens, conditional.next, "relation");
    if (object === undefined) {
      return undefined;
    }
    const on = findWord(tokens, "ON", object.next);
    if (on === -1) {
      return undefined;
    }
    let tableStart = on + 1;
    if (word(tokens[tableStart], "ONLY")) {
      tableStart += 1;
    }
    const table = qualifiedNameAt(tokens, tableStart, "relation");
    if (table === undefined) {
      return undefined;
    }
    const accessMethod = word(tokens[table.next], "USING") ? identifierAt(tokens, table.next + 1) : undefined;
    const open = accessMethod?.next ?? table.next;
    const close = matchingParen(tokens, open);
    if (close === undefined) return undefined;
    const keys = splitTopLevel(tokens.slice(open + 1, close)).map((part) => {
      const operand = identifierAt(part, 0, "column");
      // A leading function call or parenthesized expression is not a column name.
      return operand === undefined || part[operand.next]?.kind === "symbol" ? undefined : operand.value;
    });
    const include = findWord(tokens, "INCLUDE", close + 1);
    const includeClose = include === -1 ? undefined : matchingParen(tokens, include + 1);
    const included = includeClose === undefined ? undefined : parseIdentifierList(tokens.slice(include + 2, includeClose), "column");
    const where = findWord(tokens, "WHERE", close + 1);
    const operation: PostgresIndexSourceOperation = {
      ...base(fingerprint, ordinal, conditional.condition),
      family: "index",
      action: "create",
      object: object.value,
      table: table.value,
      unique,
      columns: [...keys.filter((key) => key !== undefined), ...(included ?? [])],
      ...(keys.some((key) => key === undefined) || (include !== -1 && included === undefined) || where !== -1
        ? { partialColumnDependencies: true } : {}),
      ...(accessMethod === undefined ? {} : { method: accessMethod.value.value }),
      definitionHash: fingerprint,
      ...(where === -1 ? {} : { predicateHash: tokensHash(tokens.slice(where + 1)) })
    };
    return [operation];
  }

  if (word(tokens[index], "VIEW")) {
    const object = qualifiedNameAt(tokens, index + 1, "relation");
    if (object === undefined) {
      return undefined;
    }
    const asIndex = findWord(tokens, "AS", object.next);
    if (asIndex === -1) {
      return undefined;
    }
    const options = tokens.slice(object.next, asIndex);
    const optionText = options.map((token) => token.value).join(" ");
    const dependencies = viewDependencies(tokens.slice(asIndex + 1));
    const operation: PostgresViewSourceOperation = {
      ...base(fingerprint, ordinal, "always"),
      family: "view",
      action: replace ? "create_or_replace" : "create",
      object: object.value,
      materialized,
      securityBarrier: /SECURITY_BARRIER\s*=\s*(?:TRUE|ON|1)/u.test(optionText),
      securityInvoker: /SECURITY_INVOKER\s*=\s*(?:TRUE|ON|1)/u.test(optionText),
      ...dependencies,
      ...(word(tokens.at(-2), "LOCAL") && word(tokens.at(-1), "CHECK")
        ? { checkOption: "local" as const }
        : word(tokens.at(-2), "CASCADED") && word(tokens.at(-1), "CHECK")
          ? { checkOption: "cascaded" as const }
          : {}),
      definitionHash: tokensHash(tokens.slice(asIndex + 1))
    };
    return [operation];
  }

  if (word(tokens[index], "FUNCTION") || word(tokens[index], "PROCEDURE")) {
    const routineKind = word(tokens[index], "FUNCTION")
      ? "function"
      : "procedure";
    const object = qualifiedNameAt(tokens, index + 1, "routine");
    if (object === undefined || tokens[object.next]?.value !== "(") {
      return undefined;
    }
    const close = matchingParen(tokens, object.next);
    if (close === undefined) {
      return undefined;
    }
    const signatureTokens = tokens.slice(object.next + 1, close);
    const identityArguments = canonicalIdentityArguments(signatureTokens);
    if (identityArguments === undefined) {
      return undefined;
    }
    const arity = positionalArity(signatureTokens);
    const argumentNames = routineArgumentNames(signatureTokens);
    const requiredArgumentNames = routineArgumentNames(signatureTokens, true);
    const callableArgumentsHash = routineCallableArgumentsHash(signatureTokens);
    const routineTail = tokens.slice(close + 1);
    if (!validCreateRoutineTail(routineKind, routineTail)) {
      return undefined;
    }
    const typeDependencies = routineTypeDependencies(
      routineKind,
      signatureTokens,
      routineTail
    );
    if (typeDependencies === undefined) {
      return undefined;
    }
    const bodyAt = findWord(routineTail, "AS");
    const body = routineTail.slice(bodyAt + 1).find((token) =>
      token.kind === "body" || token.kind === "literal"
    );
    const languageIndex = findWord(routineTail, "LANGUAGE");
    const language = languageIndex === -1
      ? undefined
      : identifierAt(routineTail, languageIndex + 1)?.value;
    const text = routineTail.map((token) => token.value).join(" ");
    const securityMode = /\bSECURITY\s+DEFINER\b/u.test(text)
      ? "definer"
      : /\bSECURITY\s+INVOKER\b/u.test(text)
        ? "invoker"
        : undefined;
    const searchPath = parseSearchPath(routineTail);
    const returnIdentity = routineReturnIdentity(routineKind, routineTail);
    const operation: PostgresFunctionSourceOperation = {
      ...base(fingerprint, ordinal, "always"),
      family: "function",
      action: replace ? "create_or_replace" : "create",
      object: object.value,
      routineKind,
      identityArguments,
      ...(callableArgumentsHash === undefined ? {} : { callableArgumentsHash }),
      ...(arity === undefined ? {} : { positionalArity: arity }),
      ...(argumentNames === undefined ? {} : { argumentNames }),
      ...(requiredArgumentNames === undefined ? {} : { requiredArgumentNames }),
      ...(returnIdentity === undefined ? {} : { returnIdentity }),
      ...(typeDependencies.length === 0 ? {} : { typeDependencies }),
      signatureHash: sha256(identityArguments),
      definitionHash: fingerprint,
      ...(body?.hash === undefined ? {} : { bodyHash: body.hash }),
      ...(language === undefined ? {} : { language }),
      bodyReferenceState: language?.value === "sql"
        ? body?.bodyReferenceState ?? "unresolved"
        : body?.bodyReferenceState === "dynamic"
          ? "dynamic"
          : "unsupported",
      dependencyState: body?.bodyDependencyState ?? "partial",
      ...(body?.bodyDependencies === undefined
        ? {}
        : { dependencies: body.bodyDependencies }),
      ...(securityMode === undefined ? {} : { securityMode }),
      ...searchPath
    };
    return [operation];
  }

  if (word(tokens[index], "TRIGGER")) {
    const object = identifierAt(tokens, index + 1);
    const on = findWord(tokens, "ON", index + 2);
    if (object === undefined || on === -1) {
      return undefined;
    }
    const table = qualifiedNameAt(tokens, on + 1, "relation");
    const execute = findWord(tokens, "EXECUTE", on + 1);
    if (table === undefined || execute === -1) {
      return undefined;
    }
    let routineIndex = execute + 1;
    if (word(tokens[routineIndex], "FUNCTION") ||
      word(tokens[routineIndex], "PROCEDURE")) {
      routineIndex += 1;
    }
    const routine = qualifiedNameAt(tokens, routineIndex, "routine");
    if (routine === undefined || tokens[routine.next]?.value !== "(" ||
        matchingParen(tokens, routine.next) !== tokens.length - 1) return undefined;
    const argumentsList = tokens.slice(routine.next + 1, -1);
    if (argumentsList.length > 0 && splitTopLevel(argumentsList).some((part) => {
      const argument = part[0];
      if (part.length !== 1 || argument === undefined) return true;
      if (argument.kind === "quoted_identifier" || argument.kind === "literal") return false;
      if (argument.kind !== "word") return true;
      return !/^[\p{ID_Start}_][\p{ID_Continue}$]*$/u.test(argument.value) &&
        !/^(?:(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:e[+-]?\d(?:_?\d)*)?|0x[\da-f](?:_?[\da-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/iu.test(argument.value);
    })) return undefined;
    const prefix = tokens.slice(object.next, on);
    const timing = word(prefix[0], "BEFORE")
      ? "before"
      : word(prefix[0], "INSTEAD") && word(prefix[1], "OF")
        ? "instead_of"
        : word(prefix[0], "AFTER") ? "after" : undefined;
    if (timing === undefined) return undefined;
    const events = ["DELETE", "INSERT", "TRUNCATE", "UPDATE"]
      .filter((event) => prefix.some((token) => word(token, event)))
      .map((event) => event.toLowerCase()) as (
        "delete" | "insert" | "truncate" | "update"
      )[];
    if (events.length === 0) return undefined;
    const forToken = findWord(tokens.slice(0, execute), "FOR", table.next);
    const level = forToken + (word(tokens[forToken + 1], "EACH") ? 2 : 1);
    const granularity = forToken === -1 || word(tokens[level], "STATEMENT")
      ? "statement" : word(tokens[level], "ROW") ? "row" : undefined;
    if (granularity === undefined) return undefined;
    const update = findWord(tokens.slice(0, on), "UPDATE", object.next);
    const hasUpdateColumns = update >= 0 && word(tokens[update + 1], "OF");
    const nextEvent = hasUpdateColumns ? findWord(tokens.slice(0, on), "OR", update + 2) : -1;
    const updateColumns = hasUpdateColumns
      ? parseIdentifierList(tokens.slice(update + 2, nextEvent < 0 ? on : nextEvent), "column")
      : undefined;
    const header = tokens.slice(0, execute);
    const when = findWord(header, "WHEN", table.next);
    const usesTransitionRelations = findWord(header, "REFERENCING", table.next) !== -1;
    const whenUsesRowVariables = when >= 0 && header.slice(when + 1).some((token, offset) => {
      if (!word(token, "NEW") && !word(token, "OLD") &&
          !(token.kind === "quoted_identifier" && ["new", "old"].includes(token.value))) return false;
      const before = header[when + offset];
      const after = header[when + 2 + offset];
      return after?.value === "." || (before?.value !== "." && before?.value !== "::" &&
        !word(before, "AS") && after?.value !== "(");
    });
    const partialColumnDependencies = (hasUpdateColumns && updateColumns === undefined) || when >= 0;
    const operation: PostgresTriggerSourceOperation = {
      ...base(fingerprint, ordinal, "always"),
      family: "trigger",
      action: "create",
      object: object.value,
      table: table.value,
      routine: routine.value,
      ...(replace ? { replace: true as const } : {}),
      granularity,
      timing,
      events,
      ...(updateColumns === undefined ? {} : { updateColumns }),
      ...(partialColumnDependencies ? { partialColumnDependencies: true as const } : {}),
      ...(usesTransitionRelations ? { usesTransitionRelations: true as const } : {}),
      ...(whenUsesRowVariables ? { whenUsesRowVariables: true as const } : {}),
      enabled: "origin",
      definitionHash: fingerprint
    };
    return [operation];
  }

  if (word(tokens[index], "EXTENSION")) {
    const conditional = conditionAt(tokens, index + 1, "not_exists");
    const object = identifierAt(tokens, conditional.next);
    if (object === undefined) {
      return undefined;
    }
    const schemaAt = findWord(tokens, "SCHEMA", object.next);
    const schema = schemaAt === -1
      ? undefined
      : qualifiedNameAt(tokens, schemaAt + 1)?.value;
    const versionAt = findWord(tokens, "VERSION", object.next);
    const versionToken = versionAt === -1 ? undefined : tokens[versionAt + 1];
    return [{
      ...base(fingerprint, ordinal, conditional.condition),
      family: "extension",
      action: "create",
      object: object.value,
      ...(schema === undefined ? {} : { schema }),
      ...(versionToken?.hash === undefined ? {} : { versionHash: versionToken.hash }),
      definitionHash: fingerprint
    }];
  }

  if (word(tokens[index], "ROLE") || word(tokens[index], "USER")) {
    const object = identifierAt(tokens, index + 1);
    if (object === undefined) {
      return undefined;
    }
    const attributes = roleAttributes(tokens.slice(object.next));
    if (attributes === undefined) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "role",
      action: "create",
      object: object.value,
      ...attributes,
      definitionHash: fingerprint
    }];
  }

  if (word(tokens[index], "POLICY")) {
    const object = identifierAt(tokens, index + 1);
    const on = findWord(tokens, "ON", index + 2);
    if (object === undefined || on === -1) {
      return undefined;
    }
    const table = qualifiedNameAt(tokens, on + 1, "relation");
    if (table === undefined) {
      return undefined;
    }
    const operation = policyOperation(
      "create",
      object.value,
      table.value,
      tokens,
      fingerprint,
      ordinal
    );
    return operation === undefined ? undefined : [operation];
  }

  return undefined;
}

function canonicalIdentityArguments(
  tokens: readonly Token[]
): string | undefined {
  if (tokens.length === 0) {
    return "";
  }
  const result: string[] = [];
  for (const rawPart of splitTopLevel(tokens)) {
    const argument = routineArgumentTypeTokens(rawPart);
    if (argument === undefined) return undefined;
    if (!argument.roles.includes("argument")) continue;
    const part = argument.tokens;
    if (part.some((token) =>
      token.kind === "literal" || token.kind === "body"
    )) {
      return undefined;
    }
    const canonical = timestampWithTimeZoneIdentity(part) ?? renderCanonicalTypeTokens(part);
    if (canonical.length === 0 || canonical.length > 1_024) {
      return undefined;
    }
    result.push(canonical);
  }
  return result.join(",");
}

const routineTypeAliases = new Map([
  ["bigint", "int8"],
  ["bit varying", "varbit"],
  ["boolean", "bool"],
  ["character", "bpchar"],
  ["character varying", "varchar"],
  ["decimal", "numeric"],
  ["double precision", "float8"],
  ["int", "int4"],
  ["integer", "int4"],
  ["real", "float4"],
  ["smallint", "int2"],
  ["time without time zone", "time"],
  ["time with time zone", "timetz"],
  ["timestamp without time zone", "timestamp"],
  ["timestamp with time zone", "timestamptz"]
]);

function builtinRoutineArgument(tokens: readonly Token[]): string | undefined {
  const array = withoutArraySuffix(tokens);
  if (!array.valid) return undefined;
  const sqlArray = word(array.core.at(-1), "ARRAY");
  let core = sqlArray ? array.core.slice(0, -1) : array.core;
  const modifiers = core.findIndex((token) => token.kind === "symbol" && token.value === "(");
  if (modifiers !== -1) {
    const close = matchingParen(core, modifiers);
    if (close === undefined || word(core[0], "FLOAT")) return undefined;
    core = [...core.slice(0, modifiers), ...core.slice(close + 1)];
  }
  const qualified = qualifiedNameAt(core, 0);
  const parts = qualified?.next === core.length ? qualified.value.parts : [];
  let name: string;
  if (core.every((token) => token.kind === "word")) {
    name = renderCanonicalTypeTokens(core);
    if (name === "char") name = "bpchar";
  } else if (parts.length === 2 && parts[0]?.value === "pg_catalog" && parts[1] !== undefined) {
    name = parts[1].value;
  } else {
    return undefined;
  }
  if (name === "float" || ["serial", "smallserial", "bigserial"].includes(name)) return undefined;
  const builtin = routineTypeAliases.get(name) ?? (BUILT_IN_TYPE_NAMES.has(name) ? name : undefined);
  return builtin === undefined ? undefined : builtin + (sqlArray || array.arrayDimensions > 0 ? "[]" : "");
}

/** A missing entry is a type whose lookup equivalence needs additional catalog evidence. */
export function builtinRoutineIdentity(
  signature: string
): readonly (string | undefined)[] | undefined {
  if (signature === "") return [];
  const tokens = tokenize(signature, DEFAULT_MAX_POSTGRES_SOURCE_TOKENS);
  if (tokens === undefined || !Array.isArray(tokens)) return undefined;
  return splitTopLevel(tokens).map(builtinRoutineArgument);
}

function routineReturnIdentity(
  routineKind: "function" | "procedure",
  routineTail: readonly Token[]
): string | undefined {
  if (routineKind !== "function" || !word(routineTail[0], "RETURNS")) {
    return undefined;
  }
  let end = 1;
  let depth = 0;
  while (end < routineTail.length) {
    if (routineTail[end]?.value === "(") depth += 1;
    else if (routineTail[end]?.value === ")") depth -= 1;
    if (depth === 0 && routineClauseAt(routineTail, end)) break;
    end += 1;
  }
  let resultTokens = routineTail.slice(1, end);
  let setOf = false;
  if (word(resultTokens[0], "SETOF")) {
    setOf = true;
    resultTokens = resultTokens.slice(1);
  }
  if (word(resultTokens[0], "TABLE") && resultTokens[1]?.value === "(") {
    const close = matchingParen(resultTokens, 1);
    if (close !== resultTokens.length - 1) return undefined;
    const columns: string[] = [];
    for (const part of splitTopLevel(resultTokens.slice(2, close))) {
      const column = identifierAt(part, 0);
      if (column === undefined || column.next >= part.length) return undefined;
      const dataType = renderCanonicalTypeTokens(part.slice(column.next));
      if (dataType.length === 0 || dataType.length > 1_024) return undefined;
      columns.push(`${column.value.value} ${dataType}`);
    }
    return `table(${columns.join(",")})`;
  }
  const rendered = renderCanonicalTypeTokens(resultTokens);
  if (rendered.length === 0 || rendered.length > 1_024) return undefined;
  return setOf ? `setof ${rendered}` : rendered;
}

function startsWithUnnamedMultiwordType(tokens: readonly Token[]): boolean {
  const [first, second] = tokens;
  return ((word(first, "TIMESTAMP") || word(first, "TIME")) &&
      (word(second, "WITH") || word(second, "WITHOUT"))) ||
    (word(first, "DOUBLE") && word(second, "PRECISION")) ||
    ((word(first, "CHARACTER") || word(first, "CHAR") || word(first, "BIT") || word(first, "NCHAR")) &&
      word(second, "VARYING")) ||
    (word(first, "NATIONAL") && (word(second, "CHAR") || word(second, "CHARACTER"))) ||
    (word(first, "INTERVAL") &&
      ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"].some((field) => word(second, field)));
}

function positionalArity(tokens: readonly Token[]): {min: number; max: number} | undefined {
  let min = 0, max = 0;
  for (const part of tokens.length ? splitTopLevel(tokens) : []) {
    const argument = routineArgumentTypeTokens(part);
    if (!argument || word(part[0], "VARIADIC")) return undefined;
    if (!argument.roles.includes("argument")) continue;
    max++;
    if (!part.some(token => token.value === "=" || word(token, "DEFAULT"))) min++;
  }
  return { min, max };
}

function routineArgumentNames(
  tokens: readonly Token[], requiredOnly = false
): readonly PostgresSourceIdentifier[] | undefined {
  const result: PostgresSourceIdentifier[] = [];
  if (!tokens.length) return requiredOnly ? [] : undefined;
  for (const rawPart of splitTopLevel(tokens)) {
    const argument = routineArgumentTypeTokens(rawPart);
    if (argument === undefined) return undefined;
    if (!argument.roles.includes("argument")) continue;
    if (argument.name === undefined) return undefined;
    if (!requiredOnly || !rawPart.some(token => token.value === "=" || word(token, "DEFAULT"))) result.push(argument.name);
  }
  return result.length === 0 && !requiredOnly ? undefined : result;
}

function routineCallableArgumentsHash(tokens: readonly Token[]): string | undefined {
  const parameters: (readonly [string, string | null, string, boolean])[] = [];
  for (const part of tokens.length === 0 ? [] : splitTopLevel(tokens)) {
    const argument = routineArgumentTypeTokens(part);
    if (argument === undefined || argument.nameRedacted) return undefined;
    const type = timestampWithTimeZoneIdentity(argument.tokens) ?? renderCanonicalTypeTokens(argument.tokens);
    const hasDefault = part.some((token) => token.value === "=" || word(token, "DEFAULT"));
    parameters.push([argument.mode, argument.name?.value ?? null, type, hasDefault]);
  }
  return sha256(JSON.stringify(parameters));
}

function routineArgumentTypeTokens(
  rawPart: readonly Token[]
): {
  readonly tokens: readonly Token[];
  readonly roles: readonly ("argument" | "result")[];
  readonly name?: PostgresSourceIdentifier;
  readonly nameRedacted?: true;
  readonly mode: "IN" | "OUT" | "INOUT" | "VARIADIC";
} | undefined {
  let part = [...rawPart];
  const defaultAt = part.findIndex((token) =>
    token.value === "=" || word(token, "DEFAULT")
  );
  if (defaultAt !== -1) {
    part = part.slice(0, defaultAt);
  }
  const explicitMode = (["IN", "OUT", "INOUT", "VARIADIC"] as const)
    .find((mode) => word(part[0], mode));
  if (explicitMode !== undefined) {
    part = part.slice(1);
  }
  const mode = explicitMode ?? "IN";
  const first = identifier(part[0]);
  const hasName = (
    (first !== undefined || redactedIdentifier(part[0])) &&
    part.length > 1 &&
    part[1]?.value !== "." &&
    part[1]?.value !== "[" &&
    part[1]?.value !== "%" &&
    part[1]?.value !== "(" &&
    !word(part[1], "ARRAY") &&
    !startsWithUnnamedMultiwordType(part)
  );
  if (hasName) {
    part = part.slice(1);
  }
  if (part.length === 0) {
    return undefined;
  }
  const roles: ("argument" | "result")[] = mode === "OUT"
    ? ["result"]
    : mode === "INOUT"
      ? ["argument", "result"]
      : ["argument"];
  return {
    tokens: part, roles, mode,
    ...(hasName && first !== undefined ? { name: first } : {}),
    ...(hasName && first === undefined ? { nameRedacted: true } : {})
  };
}

function routineTypeDependencies(
  routineKind: "function" | "procedure",
  signatureTokens: readonly Token[],
  routineTail: readonly Token[]
): NonNullable<PostgresFunctionSourceOperation["typeDependencies"]> | undefined {
  const dependencies: NonNullable<
    PostgresFunctionSourceOperation["typeDependencies"]
  >[number][] = [];
  let inputPosition = 0;
  for (const [position, rawPart] of splitTopLevel(signatureTokens).entries()) {
    if (rawPart.length === 0) {
      continue;
    }
    const parsed = routineArgumentTypeTokens(rawPart);
    if (parsed === undefined) {
      return undefined;
    }
    const argumentPosition = parsed.roles.includes("argument") ? inputPosition++ : inputPosition;
    const analysis = analyzeSourceTypeDependency(parsed.tokens);
    if (analysis.status === "unsupported") {
      return undefined;
    }
    if (analysis.status === "builtin") {
      continue;
    }
    for (const role of parsed.roles) {
      dependencies.push({ role, position: role === "argument" ? argumentPosition : position, selector: analysis.selector });
    }
  }
  if (routineKind !== "function" || !word(routineTail[0], "RETURNS")) {
    return dependencies;
  }
  let end = 1;
  let depth = 0;
  while (end < routineTail.length) {
    if (routineTail[end]?.value === "(") {
      depth += 1;
    } else if (routineTail[end]?.value === ")") {
      depth -= 1;
    }
    if (depth === 0 && routineClauseAt(routineTail, end)) {
      break;
    }
    end += 1;
  }
  let resultTokens = routineTail.slice(1, end);
  if (word(resultTokens[0], "SETOF")) {
    resultTokens = resultTokens.slice(1);
  }
  if (word(resultTokens[0], "TABLE") && resultTokens[1]?.value === "(") {
    const close = matchingParen(resultTokens, 1);
    if (close !== resultTokens.length - 1) {
      return undefined;
    }
    const columnNames = new Set<string>();
    for (const [position, part] of splitTopLevel(
      resultTokens.slice(2, close)
    ).entries()) {
      // The result type is independent of whether its column name can be retained.
      const first = part[0];
      let column = identifier(first)?.value;
      if (column === undefined && first !== undefined && redactedIdentifier(first)) {
        column = first.kind === "quoted_identifier" ? first.value : asciiLowerCase(first.value);
      }
      if (column === undefined || columnNames.has(column) || part.length < 2) {
        return undefined;
      }
      columnNames.add(column);
      const analysis = analyzeSourceTypeDependency(part.slice(1));
      if (analysis.status === "unsupported") {
        return undefined;
      }
      if (analysis.status === "selector") {
        dependencies.push({
          role: "result",
          position,
          selector: analysis.selector
        });
      }
    }
    return dependencies;
  }
  const resultAnalysis = analyzeSourceTypeDependency(resultTokens);
  if (resultAnalysis.status === "unsupported") {
    return undefined;
  }
  if (resultAnalysis.status === "selector") {
    dependencies.push({
      role: "result",
      position: 0,
      selector: resultAnalysis.selector
    });
  }
  return dependencies;
}

function parseSearchPath(tokens: readonly Token[]): Pick<
  PostgresFunctionSourceOperation,
  "searchPathState" | "searchPath" | "configurationHash"
> {
  const search = tokens.findIndex((token, index) =>
    word(token, "SEARCH_PATH") ||
    (
      word(token, "SEARCH") &&
      tokens[index + 1]?.value === "_" &&
      word(tokens[index + 2], "PATH")
    )
  );
  if (search === -1) {
    return {};
  }
  const reset = findWord(tokens, "RESET") !== -1;
  if (reset) {
    return {
      searchPathState: "reset",
      configurationHash: tokensHash(tokens.slice(Math.max(0, search - 2)))
    };
  }
  let start = search + 1;
  if (tokens[start]?.value === "=" || word(tokens[start], "TO")) {
    start += 1;
  }
  const endCandidates = [
    findWord(tokens, "SET", start),
    findWord(tokens, "RESET", start),
    findWord(tokens, "AS", start),
    findWord(tokens, "LANGUAGE", start),
    findWord(tokens, "SECURITY", start)
  ].filter((value) => value >= start);
  const end = endCandidates.length === 0 ? tokens.length : Math.min(...endCandidates);
  const selected = tokens.slice(start, end);
  const values = selected.length === 1 && selected[0]?.emptyLiteral === true
    ? []
    : parseIdentifierList(selected);
  return {
    searchPathState: values === undefined ? "explicit_unknown" : "explicit",
    ...(values === undefined ? {} : { searchPath: values }),
    configurationHash: tokensHash(tokens.slice(Math.max(0, search - 2), end))
  };
}

function routineClauseAt(tokens: readonly Token[], index: number): boolean {
  return [
    "AS",
    "CALLED",
    "COST",
    "IMMUTABLE",
    "LANGUAGE",
    "LEAKPROOF",
    "NOT",
    "PARALLEL",
    "RETURNS",
    "ROWS",
    "SECURITY",
    "SET",
    "STABLE",
    "STRICT",
    "VOLATILE",
    "WINDOW"
  ].some((expected) => word(tokens[index], expected));
}

function validCreateRoutineTail(
  routineKind: "function" | "procedure",
  tokens: readonly Token[]
): boolean {
  let cursor = 0;
  if (routineKind === "function") {
    if (!word(tokens[cursor], "RETURNS")) {
      return false;
    }
    cursor += 1;
    const typeStart = cursor;
    let depth = 0;
    while (cursor < tokens.length) {
      if (tokens[cursor]?.value === "(") {
        depth += 1;
      } else if (tokens[cursor]?.value === ")") {
        depth -= 1;
      }
      if (depth === 0 && routineClauseAt(tokens, cursor)) {
        break;
      }
      cursor += 1;
    }
    if (cursor === typeStart || depth !== 0) {
      return false;
    }
  }
  let sawLanguage = false;
  let sawBody = false;
  while (cursor < tokens.length) {
    if (word(tokens[cursor], "LANGUAGE")) {
      const language = identifierAt(tokens, cursor + 1);
      if (sawLanguage || language === undefined) {
        return false;
      }
      sawLanguage = true;
      cursor = language.next;
      continue;
    }
    if (word(tokens[cursor], "SECURITY")) {
      if (!word(tokens[cursor + 1], "DEFINER") &&
        !word(tokens[cursor + 1], "INVOKER")) {
        return false;
      }
      cursor += 2;
      continue;
    }
    if (word(tokens[cursor], "SET")) {
      const setting = identifierAt(tokens, cursor + 1);
      if (setting === undefined) {
        return false;
      }
      cursor = setting.next;
      if (word(tokens[cursor], "FROM") && word(tokens[cursor + 1], "CURRENT")) {
        cursor += 2;
        continue;
      }
      if (tokens[cursor]?.value !== "=" && !word(tokens[cursor], "TO")) {
        return false;
      }
      cursor += 1;
      const valueStart = cursor;
      while (cursor < tokens.length && !routineClauseAt(tokens, cursor)) {
        cursor += 1;
      }
      if (cursor === valueStart) {
        return false;
      }
      continue;
    }
    if (["IMMUTABLE", "STABLE", "STRICT", "VOLATILE", "WINDOW"]
      .some((expected) => word(tokens[cursor], expected))) {
      cursor += 1;
      continue;
    }
    if (word(tokens[cursor], "LEAKPROOF") ||
      (word(tokens[cursor], "NOT") && word(tokens[cursor + 1], "LEAKPROOF"))) {
      cursor += word(tokens[cursor], "NOT") ? 2 : 1;
      continue;
    }
    if (word(tokens[cursor], "CALLED") && word(tokens[cursor + 1], "ON") &&
      word(tokens[cursor + 2], "NULL") && word(tokens[cursor + 3], "INPUT")) {
      cursor += 4;
      continue;
    }
    if (word(tokens[cursor], "RETURNS") && word(tokens[cursor + 1], "NULL") &&
      word(tokens[cursor + 2], "ON") && word(tokens[cursor + 3], "NULL") &&
      word(tokens[cursor + 4], "INPUT")) {
      cursor += 5;
      continue;
    }
    if (word(tokens[cursor], "PARALLEL") && ["RESTRICTED", "SAFE", "UNSAFE"]
      .some((expected) => word(tokens[cursor + 1], expected))) {
      cursor += 2;
      continue;
    }
    if ((word(tokens[cursor], "COST") || word(tokens[cursor], "ROWS")) &&
      tokens[cursor + 1]?.kind === "word" &&
      /^[0-9]+(?:\.[0-9]+)?$/u.test(tokens[cursor + 1]?.value ?? "")) {
      cursor += 2;
      continue;
    }
    if (word(tokens[cursor], "AS")) {
      const first = tokens[cursor + 1];
      if (
        sawBody ||
        first === undefined ||
        (first.kind !== "body" && first.kind !== "literal")
      ) {
        return false;
      }
      sawBody = true;
      if (tokens[cursor + 2]?.value === ",") {
        const second = tokens[cursor + 3];
        if (
          second === undefined ||
          (second.kind !== "body" && second.kind !== "literal")
        ) {
          return false;
        }
        cursor += 4;
      } else {
        cursor += 2;
      }
      continue;
    }
    return false;
  }
  return sawLanguage && sawBody;
}
function validAlterRoutineTail(tokens: readonly Token[]): boolean {
  if (tokens.length === 2 && word(tokens[0], "SECURITY") &&
    (word(tokens[1], "DEFINER") || word(tokens[1], "INVOKER"))) {
    return true;
  }
  if (word(tokens[0], "RESET")) {
    const setting = identifierAt(tokens, 1);
    return setting?.next === tokens.length &&
      setting.value.value === "search_path";
  }
  if (!word(tokens[0], "SET")) {
    return false;
  }
  const setting = identifierAt(tokens, 1);
  if (setting === undefined || setting.value.value !== "search_path") {
    return false;
  }
  let cursor = setting.next;
  if (word(tokens[cursor], "FROM") && word(tokens[cursor + 1], "CURRENT")) {
    return cursor + 2 === tokens.length;
  }
  if (tokens[cursor]?.value !== "=" && !word(tokens[cursor], "TO")) {
    return false;
  }
  cursor += 1;
  const values = parseIdentifierList(tokens.slice(cursor));
  return values !== undefined && values.length > 0;
}
function roleAttributes(tokens: readonly Token[]): Pick<
  PostgresRoleSourceOperation,
  "login" | "superuser" | "bypassRls" | "inherit"
> | undefined {
  if (tokens.some((token) =>
    token.kind !== "word" || !ROLE_ATTRIBUTES.has(token.value)
  )) {
    return undefined;
  }
  const values = new Set(tokens.filter((token) => token.kind === "word")
    .map((token) => token.value));
  return {
    ...(values.has("LOGIN") ? { login: true } : {}),
    ...(values.has("NOLOGIN") ? { login: false } : {}),
    ...(values.has("SUPERUSER") ? { superuser: true } : {}),
    ...(values.has("NOSUPERUSER") ? { superuser: false } : {}),
    ...(values.has("BYPASSRLS") ? { bypassRls: true } : {}),
    ...(values.has("NOBYPASSRLS") ? { bypassRls: false } : {}),
    ...(values.has("INHERIT") ? { inherit: true } : {}),
    ...(values.has("NOINHERIT") ? { inherit: false } : {})
  };
}

function policyOperation(
  action: PostgresPolicySourceOperation["action"],
  object: PostgresSourceIdentifier,
  table: PostgresSourceQualifiedName,
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): PostgresPolicySourceOperation | undefined {
  const on = findWord(tokens, "ON");
  const parsedTable = on === -1 ? undefined : qualifiedNameAt(tokens, on + 1, "relation");
  if (parsedTable === undefined) {
    return undefined;
  }
  let cursor = parsedTable.next;
  let command: "all" | "delete" | "insert" | "select" | "update" | undefined;
  let permissive: boolean | undefined;
  let roles: readonly PostgresSourceIdentifier[] | undefined;
  let usingExpressionHash: string | undefined;
  let checkExpressionHash: string | undefined;
  let usingExpressionClass:
    | "constant_false"
    | "constant_true"
    | "present_unknown"
    | undefined;
  let checkExpressionClass:
    | "constant_false"
    | "constant_true"
    | "present_unknown"
    | undefined;
  if (word(tokens[cursor], "AS")) {
    if (word(tokens[cursor + 1], "PERMISSIVE")) {
      permissive = true;
    } else if (word(tokens[cursor + 1], "RESTRICTIVE")) {
      permissive = false;
    } else {
      return undefined;
    }
    cursor += 2;
  }
  if (word(tokens[cursor], "FOR")) {
    const selected = tokens[cursor + 1]?.value ?? "";
    if (!["ALL", "DELETE", "INSERT", "SELECT", "UPDATE"].includes(selected)) {
      return undefined;
    }
    command = asciiLowerCase(selected) as typeof command;
    cursor += 2;
  }
  if (word(tokens[cursor], "TO")) {
    const start = cursor + 1;
    let end = start;
    while (end < tokens.length &&
      !word(tokens[end], "USING") &&
      !(word(tokens[end], "WITH") && word(tokens[end + 1], "CHECK"))) {
      end += 1;
    }
    roles = parseIdentifierList(tokens.slice(start, end));
    if (roles === undefined || roles.length === 0) {
      return undefined;
    }
    cursor = end;
  }
  const expression = (
    start: number
  ): {
    readonly classification:
      | "constant_false"
      | "constant_true"
      | "present_unknown";
    readonly hash: string;
    readonly next: number;
  } | undefined => {
    if (tokens[start]?.value !== "(") {
      return undefined;
    }
    const close = matchingParen(tokens, start);
    if (close === undefined || close === start + 1) {
      return undefined;
    }
    return {
      classification: classifyPredicateTokens(tokens.slice(start + 1, close)),
      hash: tokensHash(tokens.slice(start + 1, close)),
      next: close + 1
    };
  };
  if (word(tokens[cursor], "USING")) {
    const parsed = expression(cursor + 1);
    if (parsed === undefined) {
      return undefined;
    }
    usingExpressionHash = parsed.hash;
    usingExpressionClass = parsed.classification;
    cursor = parsed.next;
  }
  if (word(tokens[cursor], "WITH") && word(tokens[cursor + 1], "CHECK")) {
    const parsed = expression(cursor + 2);
    if (parsed === undefined) {
      return undefined;
    }
    checkExpressionHash = parsed.hash;
    checkExpressionClass = parsed.classification;
    cursor = parsed.next;
  }
  if (cursor !== tokens.length) {
    return undefined;
  }
  return {
    ...base(fingerprint, ordinal, "always"),
    family: "policy",
    action,
    object,
    table,
    ...(command === undefined ? {} : { command }),
    ...(permissive === undefined ? {} : { permissive }),
    ...(roles === undefined ? {} : { roles }),
    ...(usingExpressionHash === undefined ? {} : { usingExpressionHash }),
    ...(checkExpressionHash === undefined ? {} : { checkExpressionHash }),
    ...(usingExpressionClass === undefined ? {} : { usingExpressionClass }),
    ...(checkExpressionClass === undefined ? {} : { checkExpressionClass }),
    ...(usingExpressionHash === undefined && checkExpressionHash === undefined
      ? {}
      : {
          predicateHash: sha256(
            `${usingExpressionHash ?? ""}\u0000${checkExpressionHash ?? ""}`
          )
        }),
    definitionHash: fingerprint
  };
}

function parseAlterTable(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number,
  start: number
): readonly PostgresSourceOperation[] | undefined {
  const conditional = conditionAt(tokens, start, "exists");
  const only = word(tokens[conditional.next], "ONLY");
  const table = qualifiedNameAt(tokens, conditional.next + Number(only), "relation");
  if (table === undefined) {
    return undefined;
  }
  const actionTokens = tokens.slice(table.next);
  if (word(actionTokens[0], "SET") && word(actionTokens[1], "SCHEMA")) {
    const schema = identifierAt(actionTokens, 2);
    if (schema === undefined || schema.next !== actionTokens.length) return undefined;
    return [{
      ...base(fingerprint, ordinal, conditional.condition),
      family: "table",
      action: "set_schema",
      object: table.value,
      schema: schema.value
    }];
  }
  const parts = splitTopLevel(actionTokens);
  const result: PostgresSourceOperation[] = [];
  for (const [partIndex, part] of parts.entries()) {
    if (part.length === 0) {
      continue;
    }
    if (word(part[0], "RENAME") && word(part[1], "TO")) {
      const renameTo = identifierAt(part, 2, "relation");
      if (renameTo === undefined || renameTo.next !== part.length) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "table",
        action: "rename",
        object: table.value,
        renameTo: renameTo.value
      });
      continue;
    }
    if (word(part[0], "RENAME") && word(part[1], "COLUMN")) {
      const column = identifierAt(part, 2, "column");
      const to = column === undefined ? -1 : findWord(part, "TO", column.next);
      const renameTo = to === -1 ? undefined : identifierAt(part, to + 1, "column");
      if (column === undefined || renameTo === undefined) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "column",
        action: "rename",
        table: table.value,
        column: column.value,
        renameTo: renameTo.value
      });
      continue;
    }
    if (word(part[0], "RENAME") && word(part[1], "CONSTRAINT")) {
      const constraint = identifierAt(part, 2, "constraint");
      const to = constraint === undefined ? -1 : findWord(part, "TO", constraint.next);
      const renameTo = to === -1 ? undefined : identifierAt(part, to + 1, "constraint");
      if (constraint === undefined || renameTo === undefined) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "constraint",
        action: "rename",
        table: table.value,
        constraint: constraint.value,
        renameTo: renameTo.value
      });
      continue;
    }
    if (word(part[0], "ADD")) {
      let cursor = 1;
      if (word(part[cursor], "COLUMN")) {
        cursor += 1;
      }
      const columnCondition = conditionAt(part, cursor, "not_exists");
      cursor = columnCondition.next;
      const parsed = parseColumnDefinition(
        table.value,
        part.slice(cursor),
        fingerprint,
        ordinal
      );
      if (parsed === undefined) {
        return undefined;
      }
      result.push(...parsed.map((operation) => ({
        ...operation,
        ...(parsed.length > 1 ? { inlineColumnAddIndex: partIndex } : {}),
        condition: columnCondition.condition === "always"
          ? conditional.condition
          : columnCondition.condition
      })));
      continue;
    }
    if (word(part[0], "DROP") && word(part[1], "COLUMN")) {
      const conditionalColumn = conditionAt(part, 2, "exists");
      const column = identifierAt(part, conditionalColumn.next, "column");
      if (column === undefined) {
        return undefined;
      }
      result.push({
        ...base(
          fingerprint,
          ordinal,
          conditionalColumn.condition === "always"
            ? conditional.condition
            : conditionalColumn.condition,
          part.some((token) => word(token, "CASCADE"))
        ),
        family: "column",
        action: "drop",
        table: table.value,
        column: column.value
      });
      continue;
    }
    if (word(part[0], "DROP") && word(part[1], "CONSTRAINT")) {
      const conditionalConstraint = conditionAt(part, 2, "exists");
      const constraint = identifierAt(part, conditionalConstraint.next, "constraint");
      if (constraint === undefined) {
        return undefined;
      }
      result.push({
        ...base(
          fingerprint,
          ordinal,
          conditionalConstraint.condition === "always"
            ? conditional.condition
            : conditionalConstraint.condition,
          part.some((token) => word(token, "CASCADE"))
        ),
        family: "constraint",
        action: "drop",
        table: table.value,
        constraint: constraint.value
      });
      continue;
    }
    if (word(part[0], "VALIDATE") && word(part[1], "CONSTRAINT")) {
      const constraint = identifierAt(part, 2, "constraint");
      if (constraint === undefined) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "constraint",
        action: "validate",
        table: table.value,
        constraint: constraint.value,
        validated: true
      });
      continue;
    }
    if (word(part[0], "ALTER") && word(part[1], "COLUMN")) {
      const column = identifierAt(part, 2, "column");
      if (column === undefined) {
        return undefined;
      }
      const remainder = part.slice(column.next);
      const dataTypeAt = remainder.findIndex((token, tokenIndex) =>
        word(token, "TYPE") ||
        (word(token, "SET") && word(remainder[tokenIndex + 1], "DATA") &&
          word(remainder[tokenIndex + 2], "TYPE"))
      );
      let dataType: string | undefined;
      let typeDependency: PostgresSourceTypeDependencySelector | undefined;
      if (dataTypeAt !== -1) {
        const offset = word(remainder[dataTypeAt], "TYPE") ? 1 : 3;
        const usingAt = findWord(remainder, "USING", dataTypeAt + offset);
        const dataTypeTokens = remainder.slice(
          dataTypeAt + offset,
          usingAt === -1 ? undefined : usingAt
        );
        dataType = renderCanonicalTypeTokens(dataTypeTokens);
        const typeAnalysis = analyzeSourceTypeDependency(dataTypeTokens);
        if (typeAnalysis.status === "unsupported") {
          return undefined;
        }
        typeDependency = typeAnalysis.status === "selector"
          ? typeAnalysis.selector
          : undefined;
      }
      const setDefault = remainder.findIndex((token, tokenIndex) =>
        word(token, "SET") && word(remainder[tokenIndex + 1], "DEFAULT")
      );
      const dropDefault = remainder.findIndex((token, tokenIndex) =>
        word(token, "DROP") && word(remainder[tokenIndex + 1], "DEFAULT")
      );
      const setNotNull = remainder.findIndex((token, tokenIndex) =>
        word(token, "SET") && word(remainder[tokenIndex + 1], "NOT") &&
        word(remainder[tokenIndex + 2], "NULL")
      );
      const dropNotNull = remainder.findIndex((token, tokenIndex) =>
        word(token, "DROP") && word(remainder[tokenIndex + 1], "NOT") &&
        word(remainder[tokenIndex + 2], "NULL")
      );
      if (
        dataType === undefined &&
        setDefault === -1 &&
        dropDefault === -1 &&
        setNotNull === -1 &&
        dropNotNull === -1
      ) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "column",
        action: "alter",
        table: table.value,
        column: column.value,
        ...(dataType === undefined ? {} : { dataType }),
        ...(typeDependency === undefined ? {} : { typeDependency }),
        ...(setDefault === -1
          ? dropDefault === -1
            ? {}
            : { defaultExpressionHash: "" }
          : {
              defaultExpressionHash: tokensHash(
                remainder.slice(setDefault + 2)
              )
            }),
        ...(setNotNull === -1
          ? dropNotNull === -1
            ? {}
            : { nullable: true }
          : { nullable: false }),
        definitionHash: tokensHash(remainder)
      });
      continue;
    }
    const rlsActions = [
      [["ENABLE", "ROW", "LEVEL", "SECURITY"], "enable"],
      [["DISABLE", "ROW", "LEVEL", "SECURITY"], "disable"],
      [["FORCE", "ROW", "LEVEL", "SECURITY"], "force"],
      [["NO", "FORCE", "ROW", "LEVEL", "SECURITY"], "no_force"]
    ] as const;
    const rls = rlsActions.find(([words]) =>
      words.every((value, index) => word(part[index], value))
    );
    if (rls !== undefined) {
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "rls",
        action: rls[1],
        table: table.value
      });
      continue;
    }
    if (word(part[0], "OWNER") && word(part[1], "TO")) {
      const owner = identifierAt(part, 2);
      if (owner === undefined) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "ownership",
        action: "set",
        targetKind: "table",
        target: table.value,
        owner: owner.value
      });
      continue;
    }
    if (
      (word(part[0], "ENABLE") || word(part[0], "DISABLE")) &&
      word(part[1], "TRIGGER")
    ) {
      if (part.length !== 3 || word(part[2], "ALL")) return undefined;
      const enabled = word(part[0], "ENABLE") ? "origin" : "disabled";
      if (word(part[2], "USER")) {
        result.push({
          ...base(fingerprint, ordinal, conditional.condition),
          family: "trigger",
          action: "set_user_enabled",
          table: table.value,
          enabled,
          only
        });
        continue;
      }
      const trigger = identifierAt(part, 2);
      if (trigger === undefined) {
        return undefined;
      }
      result.push({
        ...base(fingerprint, ordinal, conditional.condition),
        family: "trigger",
        action: enabled === "origin" ? "enable" : "disable",
        object: trigger.value,
        table: table.value,
        enabled
      });
      continue;
    }
    return undefined;
  }
  return result;
}

function parseAlter(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresSourceOperation[] | undefined {
  if (word(tokens[1], "TYPE")) {
    return parseAlterType(tokens, fingerprint, ordinal);
  }
  if (word(tokens[1], "TABLE")) {
    return parseAlterTable(tokens, fingerprint, ordinal, 2);
  }
  if (word(tokens[1], "TRIGGER")) {
    const object = identifierAt(tokens, 2);
    const on = findWord(tokens, "ON", object?.next ?? 3);
    const table = on === -1 ? undefined : qualifiedNameAt(tokens, on + 1, "relation");
    const rename = table === undefined
      ? -1
      : findWord(tokens, "RENAME", table.next);
    const renameTo = rename === -1 || !word(tokens[rename + 1], "TO")
      ? undefined
      : identifierAt(tokens, rename + 2);
    return object === undefined || table === undefined ||
      renameTo === undefined
      ? undefined
      : [{
          ...base(fingerprint, ordinal, "always"),
          family: "trigger",
          action: "rename",
          object: object.value,
          table: table.value,
          renameTo: renameTo.value
        }];
  }
  if (word(tokens[1], "SCHEMA")) {
    const object = qualifiedNameAt(tokens, 2);
    if (object === undefined) {
      return undefined;
    }
    if (word(tokens[object.next], "RENAME") && word(tokens[object.next + 1], "TO")) {
      const renameTo = identifierAt(tokens, object.next + 2);
      return renameTo === undefined ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "schema",
        action: "rename",
        object: object.value,
        renameTo: renameTo.value
      }];
    }
    if (word(tokens[object.next], "OWNER") && word(tokens[object.next + 1], "TO")) {
      const owner = identifierAt(tokens, object.next + 2);
      return owner === undefined ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "ownership",
        action: "set",
        targetKind: "schema",
        target: object.value,
        owner: owner.value
      }];
    }
    return undefined;
  }
  if (word(tokens[1], "VIEW") ||
    (word(tokens[1], "MATERIALIZED") && word(tokens[2], "VIEW"))) {
    const materialized = word(tokens[1], "MATERIALIZED");
    const object = qualifiedNameAt(tokens, materialized ? 3 : 2, "relation");
    if (object === undefined) {
      return undefined;
    }
    if (word(tokens[object.next], "RENAME") && word(tokens[object.next + 1], "TO")) {
      const renameTo = identifierAt(tokens, object.next + 2, "relation");
      return renameTo === undefined ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "view",
        action: "rename",
        object: object.value,
        materialized,
        renameTo: renameTo.value
      }];
    }
    if (word(tokens[object.next], "SET") && word(tokens[object.next + 1], "SCHEMA")) {
      const schema = identifierAt(tokens, object.next + 2);
      if (schema === undefined || schema.next !== tokens.length) return undefined;
      return [{
        ...base(fingerprint, ordinal, "always"),
        family: "view",
        action: "set_schema",
        object: object.value,
        materialized,
        schema: schema.value
      }];
    }
    if (word(tokens[object.next], "OWNER") && word(tokens[object.next + 1], "TO")) {
      const owner = identifierAt(tokens, object.next + 2);
      return owner === undefined ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "ownership",
        action: "set",
        targetKind: "view",
        target: object.value,
        owner: owner.value
      }];
    }
    const text = tokens.slice(object.next).map((token) => token.value).join(" ");
    const barrier = /SECURITY_BARRIER\s*=\s*(?:TRUE|ON|1)/u.test(text)
      ? true
      : /SECURITY_BARRIER\s*=\s*(?:FALSE|OFF|0)/u.test(text)
        ? false
        : undefined;
    const invoker = /SECURITY_INVOKER\s*=\s*(?:TRUE|ON|1)/u.test(text)
      ? true
      : /SECURITY_INVOKER\s*=\s*(?:FALSE|OFF|0)/u.test(text)
        ? false
        : undefined;
    if (barrier === undefined && invoker === undefined) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "view",
      action: "alter",
      object: object.value,
      materialized,
      ...(barrier === undefined ? {} : { securityBarrier: barrier }),
      ...(invoker === undefined ? {} : { securityInvoker: invoker }),
      definitionHash: fingerprint
    }];
  }
  if (word(tokens[1], "FUNCTION") || word(tokens[1], "PROCEDURE")) {
    const routineKind = word(tokens[1], "FUNCTION") ? "function" : "procedure";
    const object = qualifiedNameAt(tokens, 2, "routine");
    if (object === undefined || tokens[object.next]?.value !== "(") {
      return undefined;
    }
    const close = matchingParen(tokens, object.next);
    if (close === undefined) {
      return undefined;
    }
    const signatureTokens = tokens.slice(object.next + 1, close);
    const identityArguments = canonicalIdentityArguments(signatureTokens);
    if (identityArguments === undefined) {
      return undefined;
    }
    const tail = tokens.slice(close + 1);
    const typeDependencies = routineTypeDependencies(
      routineKind,
      signatureTokens,
      []
    );
    if (typeDependencies === undefined) {
      return undefined;
    }
    if (word(tail[0], "RENAME") && word(tail[1], "TO")) {
      const renameTo = identifierAt(tail, 2, "routine");
      return renameTo === undefined || renameTo.next !== tail.length ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "function",
        action: "rename",
        object: object.value,
        routineKind,
        identityArguments,
        ...(typeDependencies.length === 0 ? {} : { typeDependencies }),
        signatureHash: sha256(identityArguments),
        renameTo: renameTo.value
      }];
    }
    if (word(tail[0], "SET") && word(tail[1], "SCHEMA")) {
      const schema = identifierAt(tail, 2);
      return schema === undefined || schema.next !== tail.length ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "function",
        action: "set_schema",
        object: object.value,
        routineKind,
        identityArguments,
        signatureHash: sha256(identityArguments),
        schema: schema.value
      }];
    }
    if (word(tail[0], "OWNER") && word(tail[1], "TO")) {
      const owner = identifierAt(tail, 2);
      return owner === undefined || owner.next !== tail.length ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "ownership",
        action: "set",
        targetKind: routineKind,
        target: object.value,
        identityArguments,
        owner: owner.value
      }];
    }
    if (!validAlterRoutineTail(tail)) {
      return undefined;
    }
    const text = tail.map((token) => token.value).join(" ");
    const securityMode = /\bSECURITY\s+DEFINER\b/u.test(text)
      ? "definer"
      : /\bSECURITY\s+INVOKER\b/u.test(text)
        ? "invoker"
        : undefined;
    const searchPath = parseSearchPath(tail);
    if (securityMode === undefined && searchPath.searchPathState === undefined) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "function",
      action: "alter",
      object: object.value,
      routineKind,
      identityArguments,
      ...(typeDependencies.length === 0 ? {} : { typeDependencies }),
      signatureHash: sha256(identityArguments),
      ...(securityMode === undefined ? {} : { securityMode }),
      ...searchPath,
      definitionHash: fingerprint
    }];
  }
  if (word(tokens[1], "POLICY")) {
    const object = identifierAt(tokens, 2);
    const on = findWord(tokens, "ON", 3);
    if (object === undefined || on === -1) {
      return undefined;
    }
    const table = qualifiedNameAt(tokens, on + 1, "relation");
    if (table === undefined) {
      return undefined;
    }
    const rename = findWord(tokens, "RENAME", table.next);
    if (rename !== -1 && word(tokens[rename + 1], "TO")) {
      const renameTo = identifierAt(tokens, rename + 2);
      return renameTo === undefined ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "policy",
        action: "rename",
        object: object.value,
        table: table.value,
        renameTo: renameTo.value
      }];
    }
    const operation = policyOperation(
      "alter",
      object.value,
      table.value,
      tokens,
      fingerprint,
      ordinal
    );
    return operation === undefined ? undefined : [operation];
  }
  if (word(tokens[1], "ROLE") || word(tokens[1], "USER")) {
    const object = identifierAt(tokens, 2);
    if (object === undefined) {
      return undefined;
    }
    if (word(tokens[object.next], "RENAME") && word(tokens[object.next + 1], "TO")) {
      const renameTo = identifierAt(tokens, object.next + 2);
      return renameTo === undefined || renameTo.next !== tokens.length ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "role",
        action: "rename",
        object: object.value,
        renameTo: renameTo.value
      }];
    }
    const attributes = roleAttributes(tokens.slice(object.next));
    if (attributes === undefined || tokens.length === object.next) {
      return undefined;
    }
    return [{
      ...base(fingerprint, ordinal, "always"),
      family: "role",
      action: "alter",
      object: object.value,
      ...attributes,
      definitionHash: fingerprint
    }];
  }
  if (word(tokens[1], "EXTENSION")) {
    const object = identifierAt(tokens, 2);
    if (object === undefined) {
      return undefined;
    }
    if (word(tokens[object.next], "UPDATE")) {
      const versionAt = findWord(tokens, "TO", object.next + 1);
      const version = versionAt === -1 ? undefined : tokens[versionAt + 1]?.hash;
      return [{
        ...base(fingerprint, ordinal, "always"),
        family: "extension",
        action: "update",
        object: object.value,
        ...(version === undefined ? {} : { versionHash: version }),
        definitionHash: fingerprint
      }];
    }
    if (word(tokens[object.next], "SET") && word(tokens[object.next + 1], "SCHEMA")) {
      const schema = qualifiedNameAt(tokens, object.next + 2);
      return schema === undefined ? undefined : [{
        ...base(fingerprint, ordinal, "always"),
        family: "extension",
        action: "alter",
        object: object.value,
        schema: schema.value,
        definitionHash: fingerprint
      }];
    }
    return undefined;
  }
  if (word(tokens[1], "INDEX")) {
    const object = qualifiedNameAt(tokens, 2, "relation");
    if (object === undefined ||
      !word(tokens[object.next], "RENAME") ||
      !word(tokens[object.next + 1], "TO")) {
      return undefined;
    }
    const renameTo = identifierAt(tokens, object.next + 2, "relation");
    return renameTo === undefined ? undefined : [{
      ...base(fingerprint, ordinal, "always"),
      family: "index",
      action: "rename",
      object: object.value,
      renameTo: renameTo.value
    }];
  }
  if (word(tokens[1], "DEFAULT") && word(tokens[2], "PRIVILEGES")) {
    return parseDefaultPrivileges(tokens, fingerprint, ordinal);
  }
  return undefined;
}

function dropFamily(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresSourceOperation[] | undefined {
  if (word(tokens[1], "TYPE")) {
    return parseDropType(tokens, fingerprint, ordinal);
  }
  let index = 1;
  let materialized = false;
  if (word(tokens[index], "MATERIALIZED") && word(tokens[index + 1], "VIEW")) {
    materialized = true;
    index += 1;
  }
  const family = tokens[index]?.value;
  index += 1;
  const conditional = conditionAt(tokens, index, "exists");
  index = conditional.next;
  const cascade = tokens.some((token) => word(token, "CASCADE"));
  if (family === "TRIGGER") {
    const object = identifierAt(tokens, index);
    const on = findWord(tokens, "ON", object?.next ?? index);
    const table = on === -1 ? undefined : qualifiedNameAt(tokens, on + 1, "relation");
    return object === undefined || table === undefined ? undefined : [{
      ...base(fingerprint, ordinal, conditional.condition, cascade),
      family: "trigger",
      action: "drop",
      object: object.value,
      table: table.value
    }];
  }
  if (family === "POLICY") {
    const object = identifierAt(tokens, index);
    const on = findWord(tokens, "ON", object?.next ?? index);
    const table = on === -1 ? undefined : qualifiedNameAt(tokens, on + 1, "relation");
    return object === undefined || table === undefined ? undefined : [{
      ...base(fingerprint, ordinal, conditional.condition, cascade),
      family: "policy",
      action: "drop",
      object: object.value,
      table: table.value
    }];
  }
  if (family === "FUNCTION" || family === "PROCEDURE") {
    const operations: PostgresSourceOperation[] = [];
    for (const part of splitTopLevel(tokens.slice(index).filter((token) =>
      !word(token, "CASCADE") && !word(token, "RESTRICT")
    ))) {
      const object = qualifiedNameAt(part, 0, "routine");
      if (object === undefined || part[object.next]?.value !== "(") {
        return undefined;
      }
      const close = matchingParen(part, object.next);
      if (close === undefined) {
        return undefined;
      }
      const identityArguments = canonicalIdentityArguments(
        part.slice(object.next + 1, close)
      );
      if (identityArguments === undefined) {
        return undefined;
      }
      operations.push({
        ...base(fingerprint, ordinal, conditional.condition, cascade),
        family: "function",
        action: "drop",
        object: object.value,
        routineKind: family === "FUNCTION" ? "function" : "procedure",
        identityArguments,
        signatureHash: sha256(identityArguments)
      });
    }
    return operations;
  }
  if (family === "ROLE" || family === "USER") {
    const object = identifierAt(tokens, index);
    return object === undefined ? undefined : [{
      ...base(fingerprint, ordinal, conditional.condition, cascade),
      family: "role",
      action: "drop",
      object: object.value
    }];
  }
  if (family === "EXTENSION") {
    const object = identifierAt(tokens, index);
    return object === undefined ? undefined : [{
      ...base(fingerprint, ordinal, conditional.condition, cascade),
      family: "extension",
      action: "drop",
      object: object.value
    }];
  }
  const supported = new Map<string, string>([
    ["SCHEMA", "schema"],
    ["TABLE", "table"],
    ["INDEX", "index"],
    ["VIEW", "view"]
  ]);
  const mapped = supported.get(family ?? "");
  if (mapped === undefined) {
    return undefined;
  }
  const operations: PostgresSourceOperation[] = [];
  const targetTokens = tokens.slice(index).filter((token) =>
    !word(token, "CASCADE") && !word(token, "RESTRICT")
  );
  for (const part of splitTopLevel(targetTokens)) {
    const object = qualifiedNameAt(part, 0, mapped === "schema" ? undefined : "relation");
    if (object === undefined || object.next !== part.length) {
      return undefined;
    }
    if (mapped === "schema") {
      operations.push({
        ...base(fingerprint, ordinal, conditional.condition, cascade),
        family: "schema",
        action: "drop",
        object: object.value
      });
    } else if (mapped === "table") {
      operations.push({
        ...base(fingerprint, ordinal, conditional.condition, cascade),
        family: "table",
        action: "drop",
        object: object.value
      });
    } else if (mapped === "index") {
      operations.push({
        ...base(fingerprint, ordinal, conditional.condition, cascade),
        family: "index",
        action: "drop",
        object: object.value
      });
    } else {
      operations.push({
        ...base(fingerprint, ordinal, conditional.condition, cascade),
        family: "view",
        action: "drop",
        object: object.value,
        materialized
      });
    }
  }
  return operations;
}

function grantTargetKind(token: Token | undefined): PostgresGrantTargetKind {
  const value = token?.value ?? "";
  const mapping: Readonly<Record<string, PostgresGrantTargetKind>> = {
    DATABASE: "database",
    DOMAIN: "domain",
    FUNCTION: "function",
    FUNCTIONS: "function",
    LANGUAGE: "language",
    PROCEDURE: "procedure",
    PROCEDURES: "procedure",
    ROUTINE: "routine",
    ROUTINES: "routine",
    SCHEMA: "schema",
    SEQUENCE: "sequence",
    SEQUENCES: "sequence",
    TABLE: "table",
    TABLES: "table",
    TABLESPACE: "tablespace",
    TYPE: "type"
  };
  return mapping[value] ?? "unknown";
}

function parseDirectTypeGrant(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number,
  on: number,
  direction: number
): readonly PostgresGrantSourceOperation[] | undefined {
  const action = word(tokens[0], "GRANT") ? "grant" : "revoke";
  const privilegeTokens = tokens.slice(1, on);
  const privilegeAccepted =
    privilegeTokens.length === 1 &&
      (word(privilegeTokens[0], "USAGE") || word(privilegeTokens[0], "ALL")) ||
    privilegeTokens.length === 2 &&
      word(privilegeTokens[0], "ALL") &&
      word(privilegeTokens[1], "PRIVILEGES");
  if (!privilegeAccepted || !word(tokens[on + 1], "TYPE")) {
    return undefined;
  }
  const targets: PostgresSourceQualifiedName[] = [];
  for (const part of splitTopLevel(tokens.slice(on + 2, direction))) {
    const target = qualifiedNameAt(part, 0);
    if (
      target === undefined ||
      target.value.parts.length > 2 ||
      target.next !== part.length
    ) {
      return undefined;
    }
    targets.push(target.value);
  }
  if (
    targets.length === 0 ||
    targets.length > MAX_POSTGRES_TYPE_OPERATIONS_PER_STATEMENT
  ) {
    return undefined;
  }
  let granteeEnd = tokens.length;
  let grantOption: boolean | undefined;
  if (action === "grant") {
    if (
      word(tokens.at(-3), "WITH") &&
      word(tokens.at(-2), "GRANT") &&
      word(tokens.at(-1), "OPTION")
    ) {
      granteeEnd -= 3;
      grantOption = true;
    }
  } else {
    if (word(tokens.at(-1), "CASCADE")) {
      return undefined;
    }
    if (word(tokens.at(-1), "RESTRICT")) {
      granteeEnd -= 1;
    }
  }
  const grantees = parseIdentifierList(tokens.slice(direction + 1, granteeEnd));
  if (grantees === undefined || grantees.length === 0) {
    return undefined;
  }
  const operation: PostgresGrantSourceOperation = {
    ...base(fingerprint, ordinal, "always"),
    family: "grant",
    action,
    targetKind: "type",
    targets,
    grantees,
    privileges: ["USAGE"],
    ...(grantOption === undefined ? {} : { grantOption }),
    definitionHash: sha256(
      `impact-atlas:postgresql:type-grant:v1\u0000${JSON.stringify({
        action,
        targets,
        grantees,
        privileges: ["USAGE"],
        grantOption: grantOption ?? false
      })}`
    )
  };
  return [operation];
}

function parseGrant(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresSourceOperation[] | undefined {
  const action = word(tokens[0], "GRANT") ? "grant" : "revoke";
  const on = findWord(tokens, "ON", 1);
  const direction = findWord(tokens, action === "grant" ? "TO" : "FROM", 1);
  if (direction === -1) {
    return undefined;
  }
  if (on !== -1 && word(tokens[on + 1], "TYPE")) {
    return parseDirectTypeGrant(
      tokens,
      fingerprint,
      ordinal,
      on,
      direction
    );
  }
  if (on === -1) {
    const roles = parseIdentifierList(tokens.slice(1, direction));
    let memberEnd = tokens.length;
    let adminOption: boolean | undefined;
    let inheritOption: boolean | undefined;
    let setOption: boolean | undefined;
    const withAt = tokens.findIndex((token, index) =>
      index > direction && word(token, "WITH")
    );
    if (withAt !== -1) {
      if (action !== "grant") {
        return undefined;
      }
      memberEnd = withAt;
      let cursor = withAt + 1;
      while (cursor < tokens.length) {
        const option = tokens[cursor]?.value;
        const value = tokens[cursor + 1]?.value;
        if (!["ADMIN", "INHERIT", "SET"].includes(option ?? "")) {
          return undefined;
        }
        const enabled = value === "OPTION" || value === "TRUE"
          ? true
          : value === "FALSE"
            ? false
            : undefined;
        if (enabled === undefined) {
          return undefined;
        }
        if (option === "ADMIN") {
          adminOption = enabled;
        } else if (option === "INHERIT") {
          inheritOption = enabled;
        } else {
          setOption = enabled;
        }
        cursor += 2;
        if (tokens[cursor]?.value === ",") {
          cursor += 1;
        }
      }
    }
    const members = parseIdentifierList(tokens.slice(direction + 1, memberEnd));
    if (roles === undefined || members === undefined) {
      return undefined;
    }
    const operation: PostgresRoleMembershipSourceOperation = {
      ...base(fingerprint, ordinal, "always"),
      family: "role_membership",
      action,
      roles,
      members,
      ...(adminOption === undefined ? {} : { adminOption }),
      ...(inheritOption === undefined ? {} : { inheritOption }),
      ...(setOption === undefined ? {} : { setOption }),
      definitionHash: fingerprint
    };
    return [operation];
  }
  const privilegeParts = splitTopLevel(tokens.slice(1, on));
  const privileges = privilegeParts.map((part) =>
    part.length === 1 && part[0]?.kind === "word"
      ? part[0].value
      : part.length === 2 && word(part[0], "ALL") &&
          word(part[1], "PRIVILEGES")
        ? "ALL"
        : ""
  );
  if (
    privileges.length === 0 ||
    (privileges.length > 1 && privileges.includes("ALL")) ||
    privileges.includes("") ||
    privileges.some((privilege) => !PRIVILEGES.has(privilege))
  ) {
    return undefined;
  }
  let targetStart = on + 1;
  let targetKind = grantTargetKind(tokens[targetStart]);
  if (targetKind !== "unknown") {
    targetStart += 1;
  } else {
    targetKind = "table";
  }
  let allInSchemas: readonly PostgresSourceQualifiedName[] | undefined;
  const all = word(tokens[targetStart], "ALL");
  if (
    all &&
    (
      word(tokens[targetStart + 1], "TABLES") ||
      word(tokens[targetStart + 1], "SEQUENCES") ||
      word(tokens[targetStart + 1], "FUNCTIONS") ||
      word(tokens[targetStart + 1], "ROUTINES") ||
      word(tokens[targetStart + 1], "PROCEDURES")
    ) &&
    word(tokens[targetStart + 2], "IN") &&
    word(tokens[targetStart + 3], "SCHEMA")
  ) {
    if (targetStart !== on + 1) return undefined;
    const schemas: PostgresSourceQualifiedName[] = [];
    for (const part of splitTopLevel(tokens.slice(targetStart + 4, direction))) {
      const schema = qualifiedNameAt(part, 0);
      if (schema === undefined || schema.next !== part.length || schema.value.parts.length !== 1) {
        return undefined;
      }
      schemas.push(schema.value);
    }
    allInSchemas = schemas;
    targetKind = word(tokens[targetStart + 1], "SEQUENCES")
      ? "sequence"
      : word(tokens[targetStart + 1], "FUNCTIONS") ||
        word(tokens[targetStart + 1], "ROUTINES") ||
        word(tokens[targetStart + 1], "PROCEDURES")
        ? "function"
        : "table";
  }
  const targets: PostgresSourceQualifiedName[] = [];
  const targetIdentityArguments: string[] = [];
  if (allInSchemas === undefined) {
    for (const part of splitTopLevel(tokens.slice(targetStart, direction))) {
      const target = qualifiedNameAt(part, 0, targetKind === "table" ? "relation" :
        targetKind === "function" || targetKind === "procedure" ? "routine" : undefined);
      if (target === undefined) {
        return undefined;
      }
      if (["function", "procedure", "routine"].includes(targetKind)) {
        if (part[target.next]?.value !== "(") {
          return undefined;
        }
        const close = matchingParen(part, target.next);
        if (close === undefined || close + 1 !== part.length) {
          return undefined;
        }
        const identityArguments = canonicalIdentityArguments(
          part.slice(target.next + 1, close)
        );
        if (identityArguments === undefined) {
          return undefined;
        }
        targetIdentityArguments.push(identityArguments);
      } else if (target.next !== part.length) {
        return undefined;
      }
      targets.push(target.value);
    }
  }
  let granteeEnd = tokens.length;
  const optionAt = tokens.findIndex((token, index) =>
    index > direction && (
      (word(token, "WITH") && word(tokens[index + 1], "GRANT")) ||
      (word(token, "GRANT") && word(tokens[index + 1], "OPTION"))
    )
  );
  if (optionAt !== -1) {
    if (action !== "grant" ||
      !word(tokens[optionAt], "WITH") ||
      !word(tokens[optionAt + 1], "GRANT") ||
      !word(tokens[optionAt + 2], "OPTION") ||
      optionAt + 3 !== tokens.length) {
      return undefined;
    }
    granteeEnd = optionAt;
  }
  const grantees = parseIdentifierList(tokens.slice(direction + 1, granteeEnd));
  if (grantees === undefined) {
    return undefined;
  }
  const operation: PostgresGrantSourceOperation = {
    ...base(fingerprint, ordinal, "always"),
    family: "grant",
    action,
    targetKind,
    targets,
    ...(targetIdentityArguments.length === 0
      ? {}
      : { targetIdentityArguments }),
    ...(allInSchemas === undefined ? {} : { allInSchemas }),
    grantees,
    privileges,
    ...(optionAt === -1 ? {} : { grantOption: action === "grant" }),
    definitionHash: fingerprint
  };
  return [operation];
}

function parseDefaultPrivileges(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresSourceOperation[] | undefined {
  const actionAt = tokens.findIndex((token) =>
    word(token, "GRANT") || word(token, "REVOKE")
  );
  if (actionAt === -1) {
    return undefined;
  }
  const action = word(tokens[actionAt], "GRANT") ? "grant" : "revoke";
  const forAt = findWord(tokens, "FOR", 3);
  const inAt = findWord(tokens, "IN", 3);
  let forRoles: readonly PostgresSourceIdentifier[] = [];
  if (forAt !== -1 && (
    word(tokens[forAt + 1], "ROLE") || word(tokens[forAt + 1], "USER")
  )) {
    const end = inAt !== -1 && inAt < actionAt ? inAt : actionAt;
    const parsed = parseIdentifierList(tokens.slice(forAt + 2, end));
    if (parsed === undefined) {
      return undefined;
    }
    forRoles = parsed;
  }
  let schemas: readonly PostgresSourceQualifiedName[] = [];
  if (inAt !== -1 && word(tokens[inAt + 1], "SCHEMA")) {
    const parsed: PostgresSourceQualifiedName[] = [];
    for (const part of splitTopLevel(tokens.slice(inAt + 2, actionAt))) {
      const schema = qualifiedNameAt(part, 0);
      if (schema === undefined || schema.next !== part.length) {
        return undefined;
      }
      parsed.push(schema.value);
    }
    schemas = parsed;
  }
  const on = findWord(tokens, "ON", actionAt + 1);
  const direction = findWord(tokens, action === "grant" ? "TO" : "FROM", on + 1);
  if (on === -1 || direction === -1) {
    return undefined;
  }
  const privilegeParts = splitTopLevel(tokens.slice(actionAt + 1, on));
  const privileges = privilegeParts.map((part) =>
    part.length === 1 && part[0]?.kind === "word"
      ? part[0].value
      : part.length === 2 && word(part[0], "ALL") &&
          word(part[1], "PRIVILEGES")
        ? "ALL"
        : ""
  );
  const targetKind = grantTargetKind(tokens[on + 1]);
  const grantees = parseIdentifierList(tokens.slice(direction + 1));
  if (
    targetKind === "unknown" ||
    grantees === undefined ||
    privileges.includes("") ||
    privileges.some((privilege) => !PRIVILEGES.has(privilege))
  ) {
    return undefined;
  }
  const operation: PostgresDefaultPrivilegeSourceOperation = {
    ...base(fingerprint, ordinal, "always"),
    family: "default_privilege",
    action,
    targetKind,
    forRoles,
    schemas,
    grantees,
    privileges,
    definitionHash: fingerprint
  };
  return [operation];
}

function parseOwnership(
  tokens: readonly Token[],
  fingerprint: string,
  ordinal: number
): readonly PostgresOwnershipSourceOperation[] | undefined {
  const mapping: Readonly<Record<string, PostgresOwnershipSourceOperation["targetKind"]>> = {
    DATABASE: "database",
    FUNCTION: "function",
    INDEX: "index",
    PROCEDURE: "procedure",
    SCHEMA: "schema",
    SEQUENCE: "sequence",
    TABLE: "table",
    VIEW: "view"
  };
  const targetKind = mapping[tokens[1]?.value ?? ""];
  if (targetKind === undefined) {
    return undefined;
  }
  const target = qualifiedNameAt(tokens, 2,
    targetKind === "table" || targetKind === "index" || targetKind === "view" ? "relation" : undefined);
  if (target === undefined) {
    return undefined;
  }
  const ownerAt = findWord(tokens, "OWNER", target.next);
  const to = ownerAt === -1 ? -1 : findWord(tokens, "TO", ownerAt + 1);
  const owner = to === -1 ? undefined : identifierAt(tokens, to + 1);
  if (owner === undefined) {
    return undefined;
  }
  return [{
    ...base(fingerprint, ordinal, "always"),
    family: "ownership",
    action: "set",
    targetKind,
    target: target.value,
    owner: owner.value
  }];
}

function parserIssueSubjectHints(
  tokens: readonly Token[]
): readonly PostgresSourceOperationIssueSubjectHint[] | undefined {
  if (word(tokens[0], "ALTER") && word(tokens[1], "TYPE")) {
    const objectEnd = lexicalQualifiedNameEnd(tokens, 2);
    if (objectEnd !== undefined && word(tokens[objectEnd], "OWNER")) {
      return ["types", "ownership"];
    }
  }
  if (!word(tokens[0], "GRANT") && !word(tokens[0], "REVOKE")) {
    return undefined;
  }
  const on = findWord(tokens, "ON", 1);
  if (on === -1 || !word(tokens[on + 1], "TYPE")) return undefined;
  const direction = findWord(
    tokens,
    word(tokens[0], "GRANT") ? "TO" : "FROM",
    on + 2
  );
  if (direction === -1 || direction <= on + 2) {
    return ["object_privileges", "types"];
  }
  const exactTargets = splitTopLevel(tokens.slice(on + 2, direction));
  const typeSubjectsUnknown = exactTargets.length === 0 ||
    exactTargets.some((part) => {
      const target = qualifiedNameAt(part, 0);
      return target === undefined ||
        target.value.parts.length > 2 ||
        target.next !== part.length;
    });
  return typeSubjectsUnknown
    ? ["object_privileges", "types"]
    : ["object_privileges"];
}

const MAX_STATIC_PROCEDURAL_FOREIGN_KEYS = 64;

function parseStaticGuardedTable(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): readonly PostgresSourceOperation[] | undefined {
  const bodies = postgresSqlLexicalView(statement).dollarBodies;
  if (bodies.length !== 1) return undefined;
  const result = tokenize(bodies[0] ?? "", maxTokens, priorWork);
  if (result === undefined || !Array.isArray(result)) return undefined;
  const tokens: readonly Token[] = result;
  if (!["BEGIN", "IF", "NOT", "EXISTS"].every((value, index) => word(tokens[index], value))) {
    return undefined;
  }
  const guardClose = matchingParen(tokens, 4);
  if (guardClose === undefined || !word(tokens[guardClose + 1], "THEN")) return undefined;
  const guard = tokens.slice(5, guardClose);
  if (guard.length !== 10 && guard.length !== 14) return undefined;
  const prefix = ["SELECT", "1", "FROM", "INFORMATION_SCHEMA", ".", "TABLES", "WHERE", "TABLE_NAME", "="];
  if (!prefix.every((value, i) => guard[i]?.value === value && guard[i]?.kind === (i === 4 || i === 8 ? "symbol" : "word"))) {
    return undefined;
  }
  const start = guardClose + 2;
  if (!word(tokens[start], "CREATE") || !word(tokens[start + 1], "TABLE")) return undefined;
  const end = tokens.findIndex((token, index) => index > start && token.kind === "symbol" && token.value === ";");
  if (end === -1) return undefined;
  let tail = tokens.slice(end + 1);
  const semicolon = (token: Token | undefined): boolean => token?.kind === "symbol" && token.value === ";";
  if (word(tail[0], "RAISE") && word(tail[1], "NOTICE") &&
      tail[2]?.kind === "literal" && semicolon(tail[3])) tail = tail.slice(4);
  if ((tail.length !== 4 && tail.length !== 5) ||
      !word(tail[0], "END") || !word(tail[1], "IF") ||
      !semicolon(tail[2]) || !word(tail[3], "END") ||
      (tail.length === 5 && !semicolon(tail[4]))) return undefined;

  const parsed = parseCreate(tokens.slice(start, end), fingerprint, ordinal);
  const table = parsed?.[0];
  if (parsed === undefined || table?.family !== "table" || table.action !== "create" ||
      table.object.parts.length > 2) return undefined;
  const matchesLiteral = (token: Token | undefined, identifier: string): boolean =>
    token?.kind === "literal" && token.hash === sha256("'" + identifier.replaceAll("'", "''") + "'");
  const name = table.object.parts.at(-1)?.value;
  if (name === undefined || !matchesLiteral(guard[9], name)) return undefined;
  if (guard.length === 14) {
    const schema = table.object.parts.length === 2 ? table.object.parts[0].value : undefined;
    if (schema === undefined || !word(guard[10], "AND") || !word(guard[11], "TABLE_SCHEMA") ||
        guard[12]?.value !== "=" || !matchesLiteral(guard[13], schema)) return undefined;
  }
  return [
    { ...table, condition: "if_not_exists", sourceCondition: "procedural_conditional" },
    ...parsed.slice(1).map((operation) => ({ ...operation, condition: "if_not_exists" as const }))
  ];
}

function matchesGuardedConstraint(
  guard: readonly Token[],
  operation: PostgresConstraintSourceOperation
): boolean {
  const [schema, table] = operation.table.parts;
  const name = operation.constraint?.value;
  if (operation.table.parts.length !== 2 || !table || name === undefined) return false;
  if ([schema.value, table.value, name].some((value) => value.includes("\\"))) return false;

  if (!word(guard[0], "SELECT") || !word(guard[1], "1") || !word(guard[2], "FROM")) return false;
  const catalog = qualifiedNameAt(guard, 3);
  if (!catalog || !word(guard[catalog.next], "WHERE")) return false;
  const isCatalogName = (parts: PostgresSourceQualifiedName["parts"], name: string) =>
    parts.at(-1)?.value === name &&
    (parts.length === 1 || (parts.length === 2 && parts[0].value === "pg_catalog"));
  if (!isCatalogName(catalog.value.parts, "pg_constraint")) return false;

  const predicates = guard.slice(catalog.next + 1);
  const and = predicates.findIndex((item) => word(item, "AND"));
  if (and === -1) return false;
  const halves = [predicates.slice(0, and), predicates.slice(and + 1)];
  const byName = halves.find((part) => word(part[0], "CONNAME"));
  const byRelation = halves.find((part) => word(part[0], "CONRELID"));
  if (!byName || byName.length !== 3 || !byRelation) return false;

  const matchesLiteral = (part: readonly Token[], value: string): boolean =>
    part[1]?.kind === "symbol" && part[1].value === "=" &&
    part[2]?.kind === "literal" && part[2].hash === sha256("'" + value.replaceAll("'", "''") + "'");
  const regclassName = [schema, table].map((part) =>
    part.quoted ? '"' + part.value.replaceAll('"', '""') + '"' : part.value
  ).join(".");
  if (!matchesLiteral(byName, name) || !matchesLiteral(byRelation, regclassName) ||
      byRelation[3]?.kind !== "symbol" || byRelation[3].value !== "::") return false;
  const cast = qualifiedNameAt(byRelation, 4);
  if (!cast || cast.next !== byRelation.length) return false;
  return isCatalogName(cast.value.parts, "regclass");
}

function parseStaticGuardedConstraints(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): readonly PostgresConstraintSourceOperation[] | undefined {
  if (!/\bpg_constraint\b/iu.test(statement)) return undefined;
  const bodies = postgresSqlLexicalView(statement).dollarBodies;
  if (bodies.length !== 1) return undefined;
  const result = tokenize(bodies[0] ?? "", maxTokens, priorWork);
  if (!Array.isArray(result)) return undefined;
  const tokens: readonly Token[] = result;
  if (!word(tokens[0], "BEGIN")) return undefined;

  const operations: PostgresConstraintSourceOperation[] = [];
  const isSemicolon = (item: Token | undefined) => item?.kind === "symbol" && item.value === ";";
  let cursor = 1;
  while (word(tokens[cursor], "IF")) {
    if (!word(tokens[cursor + 1], "NOT") || !word(tokens[cursor + 2], "EXISTS")) return undefined;
    const guardClose = matchingParen(tokens, cursor + 3);
    if (guardClose === undefined || !word(tokens[guardClose + 1], "THEN")) return undefined;
    const start = guardClose + 2;
    if (!word(tokens[start], "ALTER") || !word(tokens[start + 1], "TABLE")) return undefined;
    let end = start + 2;
    while (end < tokens.length && !isSemicolon(tokens[end])) end += 1;
    if (!word(tokens[end + 1], "END") || !word(tokens[end + 2], "IF") ||
        !isSemicolon(tokens[end + 3])) return undefined;

    const parsed = parseAlter(tokens.slice(start, end), fingerprint, ordinal);
    const operation = parsed?.[0];
    if (parsed?.length !== 1 || operation?.family !== "constraint" || operation.action !== "add" ||
        operation.condition !== "always" ||
        operation.constraintKind !== "check" ||
        !matchesGuardedConstraint(tokens.slice(cursor + 4, guardClose), operation)) return undefined;
    operations.push({ ...operation, condition: "if_not_exists", sourceCondition: "procedural_conditional" });
    cursor = end + 4;
  }
  if (operations.length === 0 || !word(tokens[cursor], "END")) return undefined;
  cursor += isSemicolon(tokens[cursor + 1]) ? 2 : 1;
  return cursor === tokens.length ? operations : undefined;
}

function consumeExceptionGuard(tokens: readonly Token[], start: number): { guard: readonly Token[]; next: number } | undefined {
  if (!word(tokens[start], "IF")) return undefined;
  for (let cursor = start + 1; cursor < tokens.length; cursor += 1) {
    const item = tokens[cursor];
    if (item?.kind === "symbol" && item.value === ";") return undefined;
    if (item?.kind === "symbol" && item.value === "(") {
      const end = matchingParen(tokens, cursor);
      if (end === undefined) return undefined;
      cursor = end;
      continue;
    }
    if (!word(item, "THEN")) continue;
    if (!word(tokens[cursor + 1], "RAISE") || !word(tokens[cursor + 2], "EXCEPTION") ||
        tokens[cursor + 3]?.kind !== "literal") return undefined;
    let tail = cursor + 4;
    while (tokens[tail]?.value === ",") {
      const argument = qualifiedNameAt(tokens, tail + 1);
      if (!argument || argument.value.parts.length > 2) return undefined;
      tail = argument.next;
    }
    if (tokens[tail]?.value !== ";" || !word(tokens[tail + 1], "END") ||
        !word(tokens[tail + 2], "IF") || tokens[tail + 3]?.value !== ";") return undefined;
    return { guard: tokens.slice(start + 1, cursor), next: tail + 4 };
  }
  return undefined;
}

function proceduralStringLiteral(body: string, operand: Token | undefined): string | undefined {
  if (operand?.kind !== "literal") return undefined;
  const match = /^'((?:[^']|'')*)'/u.exec(body.slice(operand.offset));
  return match && sha256(match[0]) === operand.hash ? match[1]?.replaceAll("''", "'") : undefined;
}

function policyCatalogAssertion(
  body: string,
  guard: readonly Token[],
  fingerprint: string,
  ordinal: number
): PostgresPolicySourceOperation | undefined {
  if (!word(guard[0], "NOT") || !word(guard[1], "EXISTS") ||
      matchingParen(guard, 2) !== guard.length - 1 ||
      !word(guard[3], "SELECT") || !word(guard[4], "1") || !word(guard[5], "FROM")) return undefined;
  const catalog = qualifiedNameAt(guard, 6);
  if (!catalog || catalog.value.parts.at(-1)?.value !== "pg_policies" ||
      (catalog.value.parts.length !== 1 &&
        (catalog.value.parts.length !== 2 || catalog.value.parts[0].value !== "pg_catalog")) ||
      !word(guard[catalog.next], "WHERE")) return undefined;
  const keys = new Map<string, string>();
  const end = guard.length - 1;
  for (let cursor = catalog.next + 1; cursor < end; cursor += 4) {
    const field = guard[cursor];
    const value = proceduralStringLiteral(body, guard[cursor + 2]);
    const equals = guard[cursor + 1];
    if (field?.kind !== "word" || !["SCHEMANAME", "TABLENAME", "POLICYNAME", "CMD"].includes(field.value) ||
        keys.has(field.value) || equals?.kind !== "symbol" || equals.value !== "=" || value === undefined ||
        (cursor + 3 !== end && (!word(guard[cursor + 3], "AND") || cursor + 4 >= end))) return undefined;
    keys.set(field.value, value);
  }
  const schema = keys.get("SCHEMANAME");
  const table = keys.get("TABLENAME");
  const name = keys.get("POLICYNAME");
  const cmd = keys.get("CMD")?.toLowerCase();
  const catalogName = (value: string | undefined): value is string =>
    value !== undefined && isAdmittedPostgresIdentifier(value) && !isSecretLikePostgresIdentifier(value);
  if (!catalogName(schema) || !catalogName(table) || !catalogName(name) ||
      (cmd !== undefined && !["all", "delete", "insert", "select", "update"].includes(cmd))) return undefined;
  return {
    ...base(fingerprint, ordinal, "if_exists"),
    family: "policy",
    action: "assert_exists",
    object: { value: name, quoted: true },
    table: { parts: [{ value: schema, quoted: true }, { value: table, quoted: true }] },
    ...(cmd === undefined ? {} : { command: cmd as NonNullable<PostgresPolicySourceOperation["command"]> }),
    sourceCondition: "procedural_catalog_assertion"
  };
}

function hasStaticIndexLoop(body: string, tokens: readonly Token[], start: number): number | undefined {
  if (!word(tokens[start], "FOR") || !identifier(tokens[start + 1]) || !word(tokens[start + 2], "IN") ||
      !word(tokens[start + 3], "SELECT") || tokens[start + 4]?.value !== "*" ||
      !word(tokens[start + 5], "FROM") || !word(tokens[start + 7], "VALUES")) return undefined;
  const valuesEnd = matchingParen(tokens, start + 6);
  if (valuesEnd === undefined || !word(tokens[valuesEnd + 1], "AS") || !identifier(tokens[valuesEnd + 2])) return undefined;
  const fieldsEnd = matchingParen(tokens, valuesEnd + 3);
  if (fieldsEnd === undefined || !word(tokens[fieldsEnd + 1], "LOOP")) return undefined;
  const fields = parseIdentifierList(tokens.slice(valuesEnd + 4, fieldsEnd));
  if (!fields || fields.length === 0) return undefined;
  if (!splitTopLevel(tokens.slice(start + 8, valuesEnd)).every((row) => {
    if (matchingParen(row, 0) !== row.length - 1) return false;
    const values = splitTopLevel(row.slice(1, -1));
    return values.length === fields.length && values.every((value) => value.length === 1 && value[0]?.kind === "literal");
  })) return undefined;
  let cursor = fieldsEnd + 2;
  const functionsAllowed = new Set(["TO_REGCLASS", "FORMAT", "EXISTS"]);
  for (let guard = consumeExceptionGuard(tokens, cursor); guard; guard = consumeExceptionGuard(tokens, cursor)) {
    if (guard.guard.some((item, index) =>
      (item.kind === "word" && ["ALTER", "CREATE", "DROP", "CALL", "EXECUTE", "INSERT", "UPDATE", "DELETE"].includes(item.value)) ||
      (identifier(item) !== undefined && guard.guard[index + 1]?.value === "(" && !functionsAllowed.has(item.value))
    )) return undefined;
    cursor = guard.next;
  }
  if (!word(tokens[cursor], "EXECUTE") || !word(tokens[cursor + 1], "FORMAT")) return undefined;
  const formatEnd = matchingParen(tokens, cursor + 2);
  const template = proceduralStringLiteral(body, tokens[cursor + 3]);
  if (formatEnd === undefined || template === undefined ||
      !/^CREATE INDEX IF NOT EXISTS %I ON (?:[A-Z_][A-Z0-9_]*\.)?%I \(%I\)$/iu.test(template) ||
      tokens[cursor + 4]?.value !== ",") return undefined;
  const variable = identifier(tokens[start + 1])?.value;
  const argumentsList = splitTopLevel(tokens.slice(cursor + 5, formatEnd));
  if (argumentsList.length !== 3 || argumentsList.some((argument) =>
    argument.length !== 3 || identifier(argument[0])?.value !== variable || argument[1]?.value !== "." ||
    !fields.some((field) => field.value === identifier(argument[2])?.value)
  )) return undefined;
  if (tokens[formatEnd + 1]?.value !== ";" || !word(tokens[formatEnd + 2], "END") ||
      !word(tokens[formatEnd + 3], "LOOP") || tokens[formatEnd + 4]?.value !== ";") return undefined;
  return formatEnd + 5;
}

function parseAssertedPolicyDeclarations(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): readonly PostgresPolicySourceOperation[] | undefined {
  if (!/\bpg_policies\b/iu.test(statement)) return undefined;
  const [body, extra] = postgresSqlLexicalView(statement).dollarBodies;
  if (body === undefined || extra !== undefined) return undefined;
  const tokenized = tokenize(body, maxTokens, priorWork);
  if (!Array.isArray(tokenized)) return undefined;
  const tokens: readonly Token[] = tokenized;
  let cursor = 0;
  if (word(tokens[cursor], "DECLARE")) {
    cursor += 1;
    while (identifier(tokens[cursor]) && identifier(tokens[cursor + 1]) && tokens[cursor + 2]?.value === ";") cursor += 3;
  }
  if (!word(tokens[cursor], "BEGIN")) return undefined;
  cursor += 1;
  const assertions: PostgresPolicySourceOperation[] = [];
  for (let guard = consumeExceptionGuard(tokens, cursor); guard; guard = consumeExceptionGuard(tokens, cursor)) {
    const policy = policyCatalogAssertion(body, guard.guard, fingerprint, ordinal);
    if (policy !== undefined) assertions.push(policy);
    cursor = guard.next;
  }
  if (assertions.length === 0) return undefined;
  if (!word(tokens[cursor], "END")) {
    const loopEnd = hasStaticIndexLoop(body, tokens, cursor);
    if (loopEnd === undefined) return undefined;
    cursor = loopEnd;
  }
  if (!word(tokens[cursor], "END")) return undefined;
  cursor += tokens[cursor + 1]?.value === ";" ? 2 : 1;
  return cursor === tokens.length ? assertions : undefined;
}

function parseGuardedPolicyDeclarations(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): readonly PostgresPolicySourceOperation[] | undefined {
  if (!/\bCREATE\s+POLICY\b/iu.test(statement)) return undefined;
  const [body, extra] = postgresSqlLexicalView(statement).dollarBodies;
  if (body === undefined || extra !== undefined) return undefined;
  const tokenized = tokenize(body, maxTokens, priorWork);
  if (!Array.isArray(tokenized)) return undefined;
  const tokens: readonly Token[] = tokenized;
  if (!word(tokens[0], "BEGIN") || !word(tokens[1], "IF")) return undefined;
  const guardEnd = matchingParen(tokens, 2);
  if (guardEnd === undefined || !word(tokens[guardEnd + 1], "THEN")) return undefined;
  const readTable = qualifiedNameAt(tokens, 6);
  if (!word(tokens[3], "SELECT") || identifier(tokens[4]) === undefined || !word(tokens[5], "FROM") ||
      readTable?.next !== guardEnd) return undefined;

  const isSemicolon = (item: Token | undefined) => item?.kind === "symbol" && item.value === ";";
  const operations: PostgresPolicySourceOperation[] = [];
  let cursor = guardEnd + 2;
  while (cursor < tokens.length && !word(tokens[cursor], "END")) {
    let end = cursor;
    while (end < tokens.length && !isSemicolon(tokens[end])) end += 1;
    if (end === tokens.length) return undefined;
    const part = tokens.slice(cursor, end);
    if (word(part[0], "EXECUTE") && part.length === 2 && part[1]?.kind === "body") {
      const [sql, another] = postgresSqlLexicalView(body.slice(part[1].offset, tokens[end]?.offset)).dollarBodies;
      if (sql === undefined || another !== undefined) return undefined;
      const routineTokens = tokenize(sql, maxTokens, priorWork);
      if (!Array.isArray(routineTokens)) return undefined;
      const routine: readonly Token[] = isSemicolon(routineTokens.at(-1)) ? routineTokens.slice(0, -1) : routineTokens;
      if (!word(routine[0], "CREATE") || routine.some(isSemicolon)) return undefined;
      const declarations = parseCreate(routine, fingerprint, ordinal);
      if (declarations?.length !== 1 || declarations[0]?.family !== "function") return undefined;
    } else {
      if (!word(part[0], "CREATE") || !word(part[1], "POLICY")) return undefined;
      const declarations = parseCreate(part, fingerprint, ordinal);
      const policy = declarations?.[0];
      if (declarations?.length !== 1 || policy?.family !== "policy" ||
          policy.action !== "create" || policy.table.parts.length !== 2) return undefined;
      operations.push({
        ...policy, definitionHash: tokensHash(part), condition: "if_not_exists",
        sourceCondition: "procedural_conditional"
      });
    }
    cursor = end + 1;
  }
  if (operations.length === 0 || !word(tokens[cursor], "END") || !word(tokens[cursor + 1], "IF") ||
      !isSemicolon(tokens[cursor + 2]) || !word(tokens[cursor + 3], "END")) return undefined;
  cursor += isSemicolon(tokens[cursor + 4]) ? 5 : 4;
  return cursor === tokens.length ? operations : undefined;
}

function parseStaticProceduralForeignKeys(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): readonly PostgresConstraintSourceOperation[] | undefined {
  const bodies = postgresSqlLexicalView(statement).dollarBodies;
  if (bodies.length !== 1) return undefined;
  const tokenized = tokenize(bodies[0] ?? "", maxTokens, priorWork);
  if (
    tokenized === undefined ||
    !Array.isArray(tokenized) ||
    tokenized.some((token) =>
      word(token, "EXECUTE") || word(token, "PREPARE")
    )
  ) {
    return undefined;
  }

  const bodyTokens: readonly Token[] = tokenized;
  const operations: PostgresConstraintSourceOperation[] = [];
  let previousTerminator = -1;
  for (let index = 0; index < bodyTokens.length; index += 1) {
    if (bodyTokens[index]?.value === ";") {
      previousTerminator = index;
      continue;
    }
    if (
      !word(bodyTokens[index], "ALTER") ||
      !word(bodyTokens[index + 1], "TABLE")
    ) {
      continue;
    }
    let depth = 0;
    let end = index;
    while (end < bodyTokens.length) {
      const token = bodyTokens[end];
      if (token?.value === "(") depth += 1;
      else if (token?.value === ")") depth -= 1;
      if (token?.value === ";" && depth === 0) break;
      end += 1;
    }
    const conditionPrefix = bodyTokens.slice(previousTerminator + 1, index);
    const conditionIsExplicit = conditionPrefix.some((token) =>
      word(token, "THEN")
    );
    const parsed = conditionIsExplicit
      ? parseAlter(bodyTokens.slice(index, end), fingerprint, ordinal)
      : undefined;
    for (const operation of parsed ?? []) {
      if (
        operation.family !== "constraint" ||
        operation.action !== "add" ||
        operation.constraintKind !== "foreign_key" ||
        operation.constraint === undefined ||
        operation.table.parts.length !== 2 ||
        operation.referencedTable?.parts.length !== 2 ||
        (operation.columns?.length ?? 0) === 0 ||
        (operation.referencedColumns?.length ?? 0) === 0
      ) {
        continue;
      }
      operations.push({
        ...operation,
        sourceCondition: "procedural_conditional"
      });
      if (operations.length > MAX_STATIC_PROCEDURAL_FOREIGN_KEYS) {
        return undefined;
      }
    }
    if (end < bodyTokens.length) {
      previousTerminator = end;
      index = end;
    }
  }
  return operations.length === 0 ? undefined : operations;
}

// PostgreSQL 17 deparses non-unreserved keywords with identifier quotes.
// See src/include/parser/kwlist.h and quote_identifier in the PostgreSQL source.
const quotedPostgresKeywords = new Set([
  "all", "analyse", "analyze", "and", "any", "array", "as", "asc",
  "asymmetric", "authorization", "between", "bigint", "binary", "bit", "boolean", "both",
  "case", "cast", "char", "character", "check", "coalesce", "collate", "collation",
  "column", "concurrently", "constraint", "create", "cross", "current_catalog", "current_date", "current_role",
  "current_schema", "current_time", "current_timestamp", "current_user", "dec", "decimal", "default", "deferrable",
  "desc", "distinct", "do", "else", "end", "except", "exists", "extract",
  "false", "fetch", "float", "for", "foreign", "freeze", "from", "full",
  "grant", "greatest", "group", "grouping", "having", "ilike", "in", "initially",
  "inner", "inout", "int", "integer", "intersect", "interval", "into", "is",
  "isnull", "join", "json", "json_array", "json_arrayagg", "json_exists", "json_object", "json_objectagg",
  "json_query", "json_scalar", "json_serialize", "json_table", "json_value", "lateral", "leading", "least",
  "left", "like", "limit", "localtime", "localtimestamp", "merge_action", "national", "natural",
  "nchar", "none", "normalize", "not", "notnull", "null", "nullif", "numeric",
  "offset", "on", "only", "or", "order", "out", "outer", "overlaps",
  "overlay", "placing", "position", "precision", "primary", "real", "references", "returning",
  "right", "row", "select", "session_user", "setof", "similar", "smallint", "some",
  "substring", "symmetric", "system_user", "table", "tablesample", "then", "time", "timestamp",
  "to", "trailing", "treat", "trim", "true", "union", "unique", "user",
  "using", "values", "varchar", "variadic", "verbose", "when", "where", "window",
  "with", "xmlattributes", "xmlconcat", "xmlelement", "xmlexists", "xmlforest", "xmlnamespaces", "xmlparse",
  "xmlpi", "xmlroot", "xmlserialize", "xmltable",
]);

function parseRoutineDefinitionClone(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): PostgresFunctionSourceOperation | undefined {
  if (!/\bpg_get_functiondef\b/iu.test(statement)) return undefined;
  const [body, extra] = postgresSqlLexicalView(statement).dollarBodies;
  if (!body || extra !== undefined) return undefined;
  const tokens = tokenize(body, maxTokens, priorWork);
  if (!Array.isArray(tokens) || !word(tokens[0], "BEGIN") || !word(tokens[1], "EXECUTE")) return undefined;
  const builtin = (name: ReturnType<typeof qualifiedNameAt>, expected: string) =>
    name?.value.parts.every(part => !part.quoted) &&
    [expected, `pg_catalog.${expected}`].includes(name.value.parts.map(part => part.value).join("."));
  const literal = (token: Token | undefined): string | undefined => token?.kind === "literal" && token.offset !== undefined
    ? /^'([^'\\]{1,1200})'(?!')/u.exec(body.slice(token.offset, token.offset + 1203))?.[1]
    : undefined;
  const replacement = qualifiedNameAt(tokens, 2);
  if (!replacement || !builtin(replacement, "replace") || tokens[replacement.next]?.value !== "(") return undefined;
  const getter = qualifiedNameAt(tokens, replacement.next + 1);
  if (!getter || !builtin(getter, "pg_get_functiondef") || tokens[getter.next]?.value !== "(") return undefined;
  const original = literal(tokens[getter.next + 1]);
  if (!original || tokens[getter.next + 2]?.value !== "::") return undefined;
  const cast = qualifiedNameAt(tokens, getter.next + 3);
  if (!cast || !builtin(cast, "regprocedure")) return undefined;
  const suffix = tokens.slice(cast.next);
  if (suffix[0]?.value !== ")" || suffix[1]?.value !== "," || suffix[3]?.value !== "," || suffix[5]?.value !== ")" ||
      suffix[6]?.value !== ";" || !word(suffix[7], "END") ||
      (suffix.length !== 8 && !(suffix.length === 9 && suffix[8]?.value === ";"))) return undefined;
  const oldHeader = literal(suffix[2]);
  const newHeader = literal(suffix[4]);
  const oldName = /^(FUNCTION|PROCEDURE) ([a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62})\($/u.exec(oldHeader ?? "");
  const newName = /^(FUNCTION|PROCEDURE) ([a-z_][a-z0-9_]{0,62}\.[a-z_][a-z0-9_]{0,62})\($/u.exec(newHeader ?? "");
  if (!oldName || !newName || oldName[1] !== newName[1] || oldName[2] === newName[2] ||
      !original.startsWith(`${oldName[2]}(`) || !original.endsWith(")")) return undefined;
  if ([...oldName[2]!.split("."), ...newName[2]!.split(".")].some(name => quotedPostgresKeywords.has(name))) return undefined;
  const signature = original.slice(oldName[2]!.length + 1, -1);
  const argumentTokens = tokenize(signature, maxTokens);
  if (!Array.isArray(argumentTokens)) return undefined;
  // regprocedure parses type names. Argument declarations and type modifiers
  // need different parsing and can change whether PostgreSQL finds a routine.
  if (argumentTokens.length && splitTopLevel(argumentTokens).some(part => {
    const argument = routineArgumentTypeTokens(part);
    return argument === undefined || argument.tokens.length !== part.length ||
      argument.roles.length !== 1 || argument.roles[0] !== "argument" ||
      part.some(token => token.value === "(" || token.value === ")");
  })) return undefined;
  const identityArguments = canonicalIdentityArguments(argumentTokens);
  if (identityArguments === undefined) return undefined;
  const qualified = (value: string): PostgresSourceQualifiedName => {
    const separator = value.indexOf(".");
    return { parts: [
      { value: value.slice(0, separator), quoted: false },
      { value: value.slice(separator + 1), quoted: false }
    ] };
  };
  return {
    ...base(fingerprint, ordinal, "always"),
    family: "function",
    action: "create_or_replace",
    routineKind: oldName[1] === "FUNCTION" ? "function" : "procedure",
    object: qualified(newName[2]!),
    copiedDefinitionFrom: qualified(oldName[2]!),
    ...([replacement, getter, cast].some(call => call.value.parts.length === 1)
      ? { unqualifiedCopyHelpers: true as const }
      : {}),
    identityArguments,
    signatureHash: sha256(identityArguments),
    bodyReferenceState: "dynamic",
    dependencyState: "partial"
  };
}

function parseQuotedRoutineBodyClone(
  statement: string,
  fingerprint: string,
  ordinal: number,
  maxTokens: number,
  priorWork: PostgresSourceOperationWork
): PostgresFunctionSourceOperation | undefined {
  if (statement.length > 16_384 || !/\bquote_literal\b/iu.test(statement)) return undefined;
  const [body, extra] = postgresSqlLexicalView(statement).dollarBodies;
  if (!body || extra !== undefined) return undefined;
  const tokenized = tokenize(body, Math.min(maxTokens, 512), priorWork);
  if (!Array.isArray(tokenized)) return undefined;
  const tokens: readonly Token[] = tokenized;
  let cursor = 0;
  let unqualified = false;
  const takeWord = (value: string): boolean => word(tokens[cursor++], value);
  const takeSymbol = (value: string): boolean => {
    const token = tokens[cursor++];
    return token?.kind === "symbol" && token.value === value;
  };
  const takeBuiltin = (name: string): boolean => {
    const item = qualifiedNameAt(tokens, cursor);
    if (!item || item.value.parts.some(part => part.quoted)) return false;
    const parts = item.value.parts.map(part => part.value);
    if (parts.join(".") !== name && parts.join(".") !== "pg_catalog." + name) return false;
    unqualified ||= parts.length === 1;
    cursor = item.next;
    return true;
  };
  const takeLiteral = (): string | undefined => {
    const token = tokens[cursor++];
    if (token?.kind !== "literal" || token.offset === undefined) return undefined;
    const raw = /^'((?:[^'\\]|'')*)'(?!')/u.exec(body.slice(token.offset))?.[1];
    return raw?.replaceAll("''", "'");
  };
  if (!takeWord("DECLARE")) return undefined;
  const variable = tokens[cursor++];
  if (variable?.kind !== "word" || !/^[A-Z_][A-Z0-9_]{0,62}$/u.test(variable.value) ||
      ["PROSRC", "OID"].includes(variable.value) || quotedPostgresKeywords.has(variable.value.toLowerCase()) ||
      !takeBuiltin("text") || !takeSymbol(";") || !takeWord("BEGIN")) {
    return undefined;
  }
  const variableName = variable.value;
  const takeVariable = (): boolean => word(tokens[cursor++], variableName);
  if (!takeWord("SELECT") || !takeWord("PROSRC") || !takeWord("INTO") || !takeVariable() ||
      !takeWord("FROM") || !takeBuiltin("pg_proc") || !takeWord("WHERE") || !takeWord("OID") || !takeSymbol("=")) {
    return undefined;
  }
  const reference = takeLiteral();
  if (!reference || !takeSymbol("::") || !takeBuiltin("regprocedure") || !takeSymbol(";")) return undefined;
  const match = /^([a-z_][a-z0-9_]{0,62})\.([a-z_][a-z0-9_]{0,62})\(([^()]*)\)$/u.exec(reference);
  if (!match || quotedPostgresKeywords.has(match[1]!) || quotedPostgresKeywords.has(match[2]!)) return undefined;
  const sourceTypes = tokenize(match[3]!, maxTokens);
  if (!Array.isArray(sourceTypes) || (sourceTypes.length > 0 && splitTopLevel(sourceTypes).some(part => {
    const argument = routineArgumentTypeTokens(part);
    return !argument || argument.tokens.length !== part.length || argument.roles.length !== 1 || argument.roles[0] !== "argument";
  }))) return undefined;
  const sourceSignature = canonicalIdentityArguments(sourceTypes);
  if (sourceSignature === undefined) return undefined;

  if (word(tokens[cursor], "IF")) {
    cursor++;
    if (!takeBuiltin("md5") || !takeSymbol("(") || !takeVariable() || !takeSymbol(")") ||
        !takeSymbol("<>") || !/^[0-9a-f]{32}$/u.test(takeLiteral() ?? "") ||
        !takeWord("THEN") || !takeWord("RAISE") || !takeWord("EXCEPTION")) return undefined;
    const message = takeLiteral();
    if (message === undefined || message.includes("%") ||
        !takeSymbol(";") || !takeWord("END") || !takeWord("IF") || !takeSymbol(";")) return undefined;
  }
  function takeBodyExpression(depth = 0): boolean {
    if (depth >= 8) return false;
    if (word(tokens[cursor], variableName)) return takeVariable();
    return takeBuiltin("replace") && takeSymbol("(") && takeBodyExpression(depth + 1) &&
      takeSymbol(",") && takeLiteral() !== undefined && takeSymbol(",") && takeLiteral() !== undefined && takeSymbol(")");
  }
  while (word(tokens[cursor], variableName)) {
    cursor++;
    if (!takeSymbol(":") || !takeSymbol("=") || !takeBodyExpression() || !takeSymbol(";")) return undefined;
  }
  if (!takeWord("EXECUTE")) return undefined;
  const prefix = takeLiteral();
  if (!prefix || !/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s/iu.test(prefix) ||
      !/\sAS\s+$/iu.test(prefix) || !takeSymbol("|") || !takeSymbol("|") || !takeBuiltin("quote_literal") ||
      !takeSymbol("(") || !takeVariable() || !takeSymbol(")") || !takeSymbol(";") || !takeWord("END")) return undefined;
  if (tokens[cursor]?.value === ";") cursor++;
  if (cursor !== tokens.length) return undefined;

  // The placeholder checks the explicit DDL header. It carries no body facts.
  const placeholder = "$atlas_body$$atlas_body$";
  const parsed = parsePostgresSourceOperation(prefix + placeholder + ";", { ordinal, maxTokens, priorWork });
  if (parsed.status !== "parsed" || parsed.operations.length !== 1) return undefined;
  const operation = parsed.operations[0];
  if (!operation || operation.family !== "function" ||
      (operation.action !== "create" && operation.action !== "create_or_replace") ||
      operation.object.parts.length !== 2 || operation.language?.value !== "plpgsql" ||
      operation.bodyHash !== sha256(placeholder)) return undefined;
  const { bodyHash: _placeholderHash, definitionHash: _syntheticDefinition, dependencies: _emptyDependencies, ...declaration } = operation;
  return {
    ...declaration,
    ...base(fingerprint, ordinal, "always"),
    bodyReferenceState: "dynamic",
    dependencyState: "partial",
    bodyCopiedFrom: {
      name: { parts: [{ value: match[1]!, quoted: false }, { value: match[2]!, quoted: false }] },
      identityArguments: sourceSignature,
      unqualifiedHelpers: unqualified
    }
  };
}

export function parsePostgresSourceOperation(
  statement: string,
  options: PostgresSourceOperationParserOptions = {}
): PostgresSourceOperationParseResult {
  const fingerprint = sha256(statement);
  const maxBytes = bounded(
    options.maxBytes,
    DEFAULT_MAX_POSTGRES_SOURCE_STATEMENT_BYTES,
    HARD_MAX_POSTGRES_SOURCE_STATEMENT_BYTES
  );
  const maxTokens = bounded(
    options.maxTokens,
    DEFAULT_MAX_POSTGRES_SOURCE_TOKENS,
    HARD_MAX_POSTGRES_SOURCE_TOKENS
  );
  if (maxBytes === undefined || maxTokens === undefined ||
    !Number.isSafeInteger(options.ordinal ?? 0) ||
    (options.ordinal ?? 0) < 0 ||
    !validPriorWork(options.priorWork)) {
    return issue(
      fingerprint,
      "invalid_limit",
      "PostgreSQL source-operation parser options are invalid."
    );
  }
  if (Buffer.byteLength(statement, "utf8") > maxBytes) {
    return issue(
      fingerprint,
      "input_too_large",
      "PostgreSQL source statement exceeds the configured byte limit."
    );
  }
  const scan = scanPostgresSqlStatements(statement, ".", 2);
  if (scan.issues.some((entry) => entry.kind === "unterminated_construct")) {
    return issue(
      fingerprint,
      "unterminated_construct",
      "PostgreSQL source statement contains an unterminated construct."
    );
  }
  if (scan.metaCommands.length > 0 || scan.metaCommandsTruncated) {
    return issue(
      fingerprint,
      "unsupported_statement",
      "PostgreSQL client meta-commands are not reduced."
    );
  }
  if (scan.statements.length === 0) {
    return issue(
      fingerprint,
      "empty_statement",
      "PostgreSQL source statement is empty."
    );
  }
  if (scan.statements.length !== 1) {
    return issue(
      fingerprint,
      "multiple_statements",
      "Exactly one PostgreSQL source statement is required."
    );
  }
  const tokenized = tokenize(
    scan.statements[0]?.source ?? statement,
    maxTokens,
    options.priorWork
  );
  if (tokenized === undefined) {
    return issue(
      fingerprint,
      "too_many_tokens",
      "PostgreSQL source statement could not be tokenized within safe bounds."
    );
  }
  if ("code" in tokenized) {
    const priorWork = options.priorWork ?? ZERO_WORK;
    const aggregateEnumWorkExceeded =
      priorWork.enumLabelOperands + tokenized.work.enumLabelOperands >
        MAX_POSTGRES_ENUM_LABEL_OPERANDS ||
      priorWork.enumLabelDecodedBytes +
        tokenized.work.enumLabelDecodedBytes >
        MAX_POSTGRES_ENUM_LABEL_WORK_BYTES;
    return issue(
      fingerprint,
      aggregateEnumWorkExceeded
        ? "enum_label_work_exceeded"
        : tokenized.code,
      aggregateEnumWorkExceeded
        ? "PostgreSQL enum label work exceeds the migration reduction limit."
        : tokenized.message,
      tokenized.work,
      aggregateEnumWorkExceeded || tokenized.code === "enum_label_work_exceeded"
        ? "migration"
        : "statement",
      tokenized.subjectHints
    );
  }
  const tokens: readonly Token[] = tokenized;
  if (tokens.length === 0) {
    return issue(
      fingerprint,
      "empty_statement",
      "PostgreSQL source statement is empty."
    );
  }
  const subjectHints = parserIssueSubjectHints(tokens);
  const tokenIssue = (
    code: PostgresSourceOperationIssue["code"],
    message: string,
    work: PostgresSourceOperationWork = ZERO_WORK,
    scope: PostgresSourceOperationIssue["scope"] = "statement"
  ): PostgresSourceOperationParseResult => issue(
    fingerprint,
    code,
    message,
    work,
    scope,
    subjectHints
  );
  const work = statementWork(tokens);
  const priorWork = options.priorWork ?? ZERO_WORK;
  const operands = enumOperandTokens(tokens);
  if (operands.some((token) => token.enumLabelResourceExceeded === true)) {
    return tokenIssue(
      "enum_label_resource_bound_exceeded",
      "PostgreSQL enum label exceeds the decoder resource byte limit.",
      work
    );
  }
  if (
    priorWork.enumLabelOperands + work.enumLabelOperands >
      MAX_POSTGRES_ENUM_LABEL_OPERANDS ||
    priorWork.enumLabelDecodedBytes + work.enumLabelDecodedBytes >
      MAX_POSTGRES_ENUM_LABEL_WORK_BYTES
  ) {
    return tokenIssue(
      "enum_label_work_exceeded",
      "PostgreSQL enum label work exceeds the migration reduction limit.",
      work,
      "migration"
    );
  }
  if (
    priorWork.typeOperations + work.typeOperations >
      MAX_POSTGRES_TYPE_OPERATIONS_PER_MIGRATION
  ) {
    return tokenIssue(
      "type_operation_budget_exceeded",
      "PostgreSQL type operation work exceeds the configured limit.",
      work,
      "migration"
    );
  }
  if (work.typeOperations > MAX_POSTGRES_TYPE_OPERATIONS_PER_STATEMENT) {
    return tokenIssue(
      "type_operation_budget_exceeded",
      "PostgreSQL type operation work exceeds the configured limit.",
      work
    );
  }
  const identifierIssue = identifierBoundIssue(tokens);
  if (identifierIssue === "identifier_resource_bound_exceeded") {
    return tokenIssue(
      identifierIssue,
      "PostgreSQL identifier exceeds the decoder resource byte limit.",
      work
    );
  }
  if (identifierIssue === "identifier_truncation_semantics_unsupported") {
    return tokenIssue(
      identifierIssue,
      "PostgreSQL identifier requires unsupported truncation semantics.",
      work
    );
  }
  if (operands.some((token) => token.literalDecodingUnsupported === true)) {
    return tokenIssue(
      "unsupported_transition",
      "PostgreSQL enum label syntax is outside the bounded reducer subset.",
      work
    );
  }
  if (operands.some((token) =>
    (token.decodedByteLength ?? 0) > MAX_POSTGRES_ENUM_LABEL_SEMANTIC_BYTES
  )) {
    return tokenIssue(
      "enum_label_standard_profile_bound_unsupported",
      "PostgreSQL enum label exceeds the standard profile byte bound.",
      work
    );
  }
  if (
    word(tokens[0], "CREATE") &&
    word(tokens[1], "TYPE") &&
    work.enumLabelOperands > MAX_POSTGRES_ENUM_LABELS_PER_TYPE
  ) {
    return tokenIssue(
      "enum_label_count_exceeded",
      "PostgreSQL enum label count exceeds the modeled type limit.",
      work
    );
  }
  const ordinal = options.ordinal ?? 0;
  // COMMENT updates catalog descriptions. It does not create, remove or
  // rebind the structural identities modeled by the source reducer.
  const commentValue = tokens.at(-1);
  if (word(tokens[0], "COMMENT") && word(tokens[1], "ON") &&
      tokens.length >= 6 && word(tokens.at(-2), "IS") &&
      (commentValue?.kind === "literal" || commentValue?.kind === "body" ||
        word(commentValue, "NULL"))) {
    return freezeDatabaseValue({
      status: "parsed",
      formatVersion: POSTGRES_SOURCE_OPERATION_FORMAT_VERSION,
      statementFingerprint: fingerprint,
      work,
      operations: []
    });
  }
  if (word(tokens[0], "DO")) {
    const source = scan.statements[0]?.source ?? statement;
    const priorWork = options.priorWork ?? ZERO_WORK;
    const clone = tokens.length === 2
      ? parseRoutineDefinitionClone(source, fingerprint, ordinal, maxTokens, priorWork) ??
        parseQuotedRoutineBodyClone(source, fingerprint, ordinal, maxTokens, priorWork)
      : undefined;
    const policies = !clone && tokens.length === 2
      ? parseGuardedPolicyDeclarations(source, fingerprint, ordinal, maxTokens, priorWork) ??
        parseAssertedPolicyDeclarations(source, fingerprint, ordinal, maxTokens, priorWork)
      : undefined;
    const operations = clone ? [clone] : policies ?? parseStaticGuardedTable(source, fingerprint, ordinal, maxTokens, priorWork) ??
      (tokens.length === 2 ? parseStaticGuardedConstraints(source, fingerprint, ordinal, maxTokens, priorWork) : undefined) ??
      parseStaticProceduralForeignKeys(
      source,
      fingerprint,
      ordinal,
      maxTokens,
      priorWork
    );
    if (operations !== undefined) {
      return freezeDatabaseValue({
        status: "parsed",
        formatVersion: POSTGRES_SOURCE_OPERATION_FORMAT_VERSION,
        statementFingerprint: fingerprint,
        work,
        operations,
        ...(policies === undefined ? {} : { incompleteProceduralCoverage: true })
      });
    }
  }
  if (
    word(tokens[0], "DO") || word(tokens[0], "EXECUTE") ||
    (word(tokens[0], "PREPARE") && !word(tokens[1], "TRANSACTION"))
  ) {
    return tokenIssue(
      "unsupported_dynamic_sql",
      "Dynamic or procedural PostgreSQL source transitions are not reduced.",
      work
    );
  }

  let operations: readonly PostgresSourceOperation[] | undefined;
  if (word(tokens[0], "CREATE")) {
    operations = parseCreate(tokens, fingerprint, ordinal);
  } else if (word(tokens[0], "ALTER")) {
    operations = parseAlter(tokens, fingerprint, ordinal) ??
      parseOwnership(tokens, fingerprint, ordinal);
  } else if (word(tokens[0], "DROP")) {
    operations = dropFamily(tokens, fingerprint, ordinal);
  } else if (word(tokens[0], "GRANT") || word(tokens[0], "REVOKE")) {
    operations = parseGrant(tokens, fingerprint, ordinal);
  } else if (
    word(tokens[0], "BEGIN") ||
    (word(tokens[0], "START") && word(tokens[1], "TRANSACTION"))
  ) {
    operations = [{
      ...base(fingerprint, ordinal, "always"),
      family: "transaction",
      action: "begin"
    }];
  } else if (word(tokens[0], "COMMIT") && (
    tokens.length === 1 ||
    (tokens.length === 2 &&
      (word(tokens[1], "WORK") || word(tokens[1], "TRANSACTION")))
  )) {
    operations = [{
      ...base(fingerprint, ordinal, "always"),
      family: "transaction",
      action: "commit"
    }];
  } else if ((word(tokens[0], "ROLLBACK") || word(tokens[0], "ABORT")) && (
    tokens.length === 1 ||
    (tokens.length === 2 &&
      (word(tokens[1], "WORK") || word(tokens[1], "TRANSACTION")))
  )) {
    operations = [{
      ...base(fingerprint, ordinal, "always"),
      family: "transaction",
      action: "rollback"
    }];
  }

  if (operations === undefined || operations.length === 0) {
    let kind: "savepoint" | "rollback_to" | "release" | undefined;
    let nameAt = 1;
    if (word(tokens[0], "SAVEPOINT")) kind = "savepoint";
    else if (word(tokens[0], "RELEASE")) {
      kind = "release";
      if (word(tokens[nameAt], "SAVEPOINT")) nameAt += 1;
    } else if (word(tokens[0], "ROLLBACK")) {
      if (word(tokens[nameAt], "WORK") || word(tokens[nameAt], "TRANSACTION")) nameAt += 1;
      if (word(tokens[nameAt], "TO")) {
        kind = "rollback_to";
        nameAt += 1;
        if (word(tokens[nameAt], "SAVEPOINT")) nameAt += 1;
      }
    }
    const name = kind === undefined ? undefined : identifierAt(tokens, nameAt);
    if (kind !== undefined && name !== undefined && name.next === tokens.length) {
      operations = [{
        ...base(fingerprint, ordinal, "always"),
        family: "transaction",
        action: kind,
        savepoint: name.value
      }];
    }
  }
  if (operations === undefined || operations.length === 0) {
    return tokenIssue(
      "unsupported_transition",
      "PostgreSQL source transition is outside the bounded reducer subset.",
      work
    );
  }
  return freezeDatabaseValue({
    status: "parsed",
    formatVersion: POSTGRES_SOURCE_OPERATION_FORMAT_VERSION,
    statementFingerprint: fingerprint,
    work,
    operations
  });
}
