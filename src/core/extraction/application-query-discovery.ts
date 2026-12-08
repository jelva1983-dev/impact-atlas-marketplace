import ts from "typescript";
import { isTargetlessTransaction } from "../database/sql-query-targets.js";

import type {
  Evidence,
  SourceLocation
} from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import {
  SqlLexicalError,
  scanSqlLexically
} from "../database/sql-lexical-tokens.js";
import type {
  ApplicationQueryDiscoveryContext,
  ApplicationQueryDiscoveryLimits,
  ApplicationQueryDiscoveryResult,
  ApplicationQueryUncertainty,
  DynamicSqlReason,
  InternalApplicationSqlHandoff
} from "./application-query-discovery-types.js";
import {
  resolveApplicationQueryDiscoveryLimits
} from "./application-query-discovery-limits.js";
import { recognizedQueryApi } from "./application-query-api.js";
import { createStaticStringReader } from "./static-string-expression.js";
import {
  applicationQueryAppliesToProfile
} from "./application-query-profile.js";

export type * from "./application-query-discovery-types.js";

export const APPLICATION_QUERY_DISCOVERY_ID =
  "typescript-application-query-discovery";
export const APPLICATION_QUERY_DISCOVERY_VERSION = "0.4.2";

const MAX_PATH_LENGTH = 4_096;
const MAX_CONTEXT_TEXT_LENGTH = 2_048;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

const statementWords = [
  "alter",
  "analyze",
  "begin",
  "call",
  "comment",
  "commit",
  "create",
  "delete",
  "do",
  "drop",
  "explain",
  "grant",
  "insert",
  "merge",
  "pragma",
  "revoke",
  "rollback",
  "select",
  "truncate",
  "update",
  "vacuum",
  "with"
] as const;
const statementWordSet = new Set<string>(statementWords);

type SourceFileWithDiagnostics = ts.SourceFile & {
  readonly parseDiagnostics: readonly ts.DiagnosticWithLocation[];
};

function safeText(value: string, label: string, maximum: number): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximum ||
    CONTROL_CHARACTER.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function validateContext(context: ApplicationQueryDiscoveryContext): void {
  safeText(context.path, "Application query path", MAX_PATH_LENGTH);
  if (
    context.path.startsWith("/") ||
    /^[A-Za-z]:[\\/]/u.test(context.path) ||
    context.path.split(/[\\/]/u).includes("..")
  ) {
    throw new TypeError("Application query path must be workspace-relative.");
  }
  const evidence = context.evidence;
  safeText(evidence.revision, "Evidence revision", MAX_CONTEXT_TEXT_LENGTH);
  safeText(evidence.profile, "Evidence profile", MAX_CONTEXT_TEXT_LENGTH);
  safeText(evidence.validFrom, "Evidence validity", MAX_CONTEXT_TEXT_LENGTH);
  if (evidence.validTo !== undefined) {
    safeText(evidence.validTo, "Evidence validity", MAX_CONTEXT_TEXT_LENGTH);
  }
  if (
    context.profile !== undefined &&
    context.profile.id !== evidence.profile
  ) {
    throw new TypeError("Application query profile and evidence profile differ.");
  }
}

function scriptKind(path: string): ts.ScriptKind {
  const extension = path.toLowerCase().split(".").pop();
  if (extension === "tsx") {
    return ts.ScriptKind.TSX;
  }
  if (extension === "jsx") {
    return ts.ScriptKind.JSX;
  }
  if (extension === "js" || extension === "mjs" || extension === "cjs") {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function location(
  sourceFile: ts.SourceFile,
  node: ts.Node
): SourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile)
  );
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    path: sourceFile.fileName.replaceAll("\\", "/"),
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function diagnosticLocation(
  sourceFile: ts.SourceFile,
  diagnostic: ts.DiagnosticWithLocation
): SourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
  const end = sourceFile.getLineAndCharacterOfPosition(
    diagnostic.start + diagnostic.length
  );
  return {
    path: sourceFile.fileName.replaceAll("\\", "/"),
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function sqlClassification(
  sql: string,
  maximumBytes: number
): "sql" | "not_sql" | "malformed" {
  try {
    const scan = scanSqlLexically({
      content: sql,
      retainedWords: statementWords,
      maxBytes: maximumBytes,
      maxTokens: 10_000,
      maxDiagnostics: 16
    });
    return statementWordSet.has(scan.tokens[0] ?? "") ? "sql" : "not_sql";
  } catch (error) {
    if (error instanceof SqlLexicalError) {
      return "malformed";
    }
    throw error;
  }
}

function dynamicReason(expression: ts.Expression): DynamicSqlReason {
  const value = unwrap(expression);
  if (ts.isTemplateExpression(value)) {
    return "template_substitution";
  }
  if (
    ts.isBinaryExpression(value) &&
    value.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    return "concatenation";
  }
  return "nonliteral";
}

function evidenceFor(
  context: ApplicationQueryDiscoveryContext,
  sourceLocation: SourceLocation,
  confidence: Evidence["confidence"],
  detail: string
): Evidence {
  return {
    kind: confidence === "confirmed" ? "extracted" : "ambiguous",
    confidence,
    extractorId: APPLICATION_QUERY_DISCOVERY_ID,
    extractorVersion: APPLICATION_QUERY_DISCOVERY_VERSION,
    revision: context.evidence.revision,
    profile: context.evidence.profile,
    provenance: "static_source",
    validFrom: context.evidence.validFrom,
    stale: context.evidence.stale,
    location: sourceLocation,
    detail,
    ...(context.evidence.validTo === undefined
      ? {}
      : { validTo: context.evidence.validTo })
  };
}

function ownerFor(node: ts.Node, inherited: string | undefined): string | undefined {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
    return node.name.text;
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    (ts.isArrowFunction(node.initializer) ||
      ts.isFunctionExpression(node.initializer))
  ) {
    return node.name.text;
  }
  if (
    ts.isMethodDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    ts.isClassDeclaration(node.parent) &&
    node.parent.name !== undefined
  ) {
    return `${node.parent.name.text}.${node.name.text}`;
  }
  return inherited;
}

function diagnosticMessage(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
}

export function discoverApplicationQueries(
  sourceText: string,
  context: ApplicationQueryDiscoveryContext,
  requestedLimits: ApplicationQueryDiscoveryLimits = {}
): ApplicationQueryDiscoveryResult {
  validateContext(context);
  const limits = resolveApplicationQueryDiscoveryLimits(requestedLimits);
  if (Buffer.byteLength(sourceText, "utf8") > limits.maxSourceBytes) {
    throw new RangeError("Application query source exceeds maxSourceBytes.");
  }
  const sourceFile = ts.createSourceFile(
    context.path.replaceAll("\\", "/"),
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(context.path)
  );
  const staticString = createStaticStringReader(sourceFile, unwrap);
  const diagnostics = (sourceFile as SourceFileWithDiagnostics).parseDiagnostics;
  const parseFailures = diagnostics
    .slice(0, limits.maxParseFailures)
    .map((diagnostic) => ({
      message: diagnosticMessage(diagnostic),
      location: diagnosticLocation(sourceFile, diagnostic)
    }));
  const staticQueries: InternalApplicationSqlHandoff[] = [];
  const uncertainties: ApplicationQueryUncertainty[] = [];
  let visitedAstNodes = 0;
  let truncated =
    diagnostics.length > limits.maxParseFailures;

  const findingCount = (): number =>
    staticQueries.length + uncertainties.length;
  const canAdd = (): boolean => {
    if (findingCount() >= limits.maxFindings) {
      truncated = true;
      return false;
    }
    return true;
  };
  const addStatic = (
    apiName: string,
    receiverName: string | undefined,
    rawSql: string,
    node: ts.Node,
    ownerSymbol: string | undefined,
    invocation: ts.Node
  ): void => {
    const classification = sqlClassification(rawSql, limits.maxSqlBytes);
    if (classification === "not_sql") {
      return;
    }
    if (classification === "malformed") {
      addUncertainty(
        apiName,
        receiverName,
        "malformed_sql",
        node,
        ownerSymbol
      );
      return;
    }
    if (!canAdd()) {
      return;
    }
    const sourceLocation = location(sourceFile, node);
    const factEvidence = evidenceFor(
      context,
      sourceLocation,
      "confirmed",
      `Static SQL passed directly to ${apiName}.`
    );
    staticQueries.push({
      handoffId: stableId(
        "application-sql",
        `${context.path}\u0000${sourceLocation.startLine}:` +
        `${sourceLocation.startColumn}\u0000${apiName}`
      ),
      apiName,
      rawSql,
      location: sourceLocation,
      callLocation: location(sourceFile, invocation),
      evidence: factEvidence,
      ...(receiverName === undefined ? {} : { receiverName }),
      ...(ownerSymbol === undefined ? {} : { ownerSymbol })
    });
  };
  const addUncertainty = (
    apiName: string,
    receiverName: string | undefined,
    reason: DynamicSqlReason,
    node: ts.Node,
    ownerSymbol: string | undefined,
    invocation?: ts.Node
  ): void => {
    if (!canAdd()) {
      return;
    }
    const sourceLocation = location(sourceFile, node);
    uncertainties.push({
      uncertaintyId: stableId(
        "dynamic-application-sql",
        `${context.path}\u0000${sourceLocation.startLine}:` +
        `${sourceLocation.startColumn}\u0000${apiName}\u0000${reason}`
      ),
      apiName,
      reason,
      location: sourceLocation,
      ...(invocation === undefined ? {} : { callLocation: location(sourceFile, invocation) }),
      evidence: evidenceFor(
        context,
        sourceLocation,
        "unknown",
        `Dynamic SQL uncertainty in ${apiName}: ${reason}.`
      ),
      ...(receiverName === undefined ? {} : { receiverName }),
      ...(ownerSymbol === undefined ? {} : { ownerSymbol })
    });
  };
  const inspectExpression = (
    apiName: string,
    receiverName: string | undefined,
    expression: ts.Expression | undefined,
    node: ts.Node,
    ownerSymbol: string | undefined,
    allowStringExpressions = true
  ): void => {
    if (expression === undefined) {
      addUncertainty(
        apiName,
        receiverName,
        "missing_argument",
        node,
        ownerSymbol
      );
      return;
    }
    let value = unwrap(expression);
    if (apiName === "query" && ts.isObjectLiteralExpression(value) &&
        value.properties.every(property => ts.isPropertyAssignment(property) &&
          (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
          property.name.text !== "__proto__")) {
      const property = [...value.properties].reverse().find(item => ts.isPropertyAssignment(item) &&
        (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name)) && item.name.text === "text");
      if (property && ts.isPropertyAssignment(property)) value = unwrap(property.initializer);
    }
    if (allowStringExpressions && ts.isConditionalExpression(value)) {
      const whenTrue = staticString(value.whenTrue, limits.maxSqlBytes);
      const whenFalse = staticString(value.whenFalse, limits.maxSqlBytes);
      if (whenTrue !== undefined && whenFalse !== undefined &&
          isTargetlessTransaction(whenTrue) && isTargetlessTransaction(whenFalse)) {
        addStatic(apiName, receiverName, whenTrue, value.whenTrue, ownerSymbol, node);
        if (whenFalse !== whenTrue) addStatic(apiName, receiverName, whenFalse, value.whenFalse, ownerSymbol, node);
        return;
      }
    }
    const sql = ts.isStringLiteralLike(value) ? value.text :
      allowStringExpressions ? staticString(value, limits.maxSourceBytes) : undefined;
    if (sql !== undefined) {
      if (Buffer.byteLength(sql, "utf8") > limits.maxSqlBytes) {
        addUncertainty(
          apiName,
          receiverName,
          "sql_too_large",
          value,
          ownerSymbol,
          node
        );
      } else {
        addStatic(
          apiName,
          receiverName,
          sql,
          value,
          ownerSymbol,
          node
        );
      }
      return;
    }
    addUncertainty(
      apiName,
      receiverName,
      dynamicReason(value),
      value,
      ownerSymbol,
      node
    );
  };

  const visit = (node: ts.Node, inheritedOwner?: string): void => {
    if (visitedAstNodes >= limits.maxAstNodes) {
      truncated = true;
      return;
    }
    visitedAstNodes += 1;
    const owner = ownerFor(node, inheritedOwner);
    if (
      ts.isCallExpression(node) &&
      applicationQueryAppliesToProfile(node, context.profile)
    ) {
      const api = recognizedQueryApi(node.expression);
      if (api !== undefined) {
        inspectExpression(
          api.apiName,
          api.receiverName,
          node.arguments[0],
          node,
          owner
        );
      }
    } else if (
      ts.isTaggedTemplateExpression(node) &&
      applicationQueryAppliesToProfile(node, context.profile)
    ) {
      const api = recognizedQueryApi(node.tag);
      if (api !== undefined) {
        inspectExpression(
          api.apiName,
          api.receiverName,
          node.template,
          node,
          owner,
          false
        );
      }
    }
    if (truncated && (
      visitedAstNodes > limits.maxAstNodes ||
      findingCount() >= limits.maxFindings
    )) {
      return;
    }
    ts.forEachChild(node, (child) => {
      if (
        visitedAstNodes >= limits.maxAstNodes ||
        (truncated && findingCount() >= limits.maxFindings)
      ) {
        truncated = true;
        return child;
      }
      visit(child, owner);
      return undefined;
    });
  };
  visit(sourceFile);

  return {
    staticQueries,
    uncertainties,
    parseFailures,
    complete: parseFailures.length === 0 && !truncated,
    truncated,
    visitedAstNodes
  };
}
