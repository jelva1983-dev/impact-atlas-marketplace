import { builtinJestMatchers, builtinVitestMatchers, nodeProcessMethods } from "./typescript-package-contracts.js";
import { computedModuleSpecifiers, computedImportTargets, loaderImport, type ComputedImportTarget } from "./typescript-computed-imports.js";
import { finiteImportSpecifiers } from "./typescript-registry-dispatch.js";
import { workspaceFileReader } from "./typescript-workspace-file-reads.js";
import { isExplicitCommonJs, isFreshCommonJsCallable, staticCommonJsAssignments } from "./typescript-commonjs-exports.js";
import path from "node:path";
import { lexicalSymbolDeclaration } from "./typescript-unique-symbols.js";

import ts from "typescript";
import { typeScriptSourceProgram } from "./typescript-source-program.js";

import type {
  ParseFailure,
  RelationDiagnosticAggregate,
  RelationDiagnosticFacets,
  RelationDiagnosticPrimaryReason,
  SourceLocation
} from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import type { WorkspaceInput } from "../workspace/git-workspace.js";
import {
  MAX_WORKSPACE_INPUT_BYTES, WorkspaceSnapshotReadError, decodeTypeScriptSource,
  normalizeWorkspaceRelativePath, readBoundedWorkspaceBuffer
} from "../workspace/bounded-workspace-file.js";
import {
  extractProfileConstraint,
  type ProfileConstraint
} from "./profile-condition.js";
import { binaryRuntimeFamily, createRuntimeMemberResolver, runtimeArrayMethods } from "./typescript-runtime-members.js";
import { assigned, bindingAt, constInitializer, localConstInitializedBeforeUse, objectMember, visitBounded } from "./typescript-callable-values.js";

export const TYPESCRIPT_EXTRACTOR_ID = "typescript-ast";
export const TYPESCRIPT_EXTRACTOR_VERSION = "0.39.0";
export const TYPESCRIPT_EXTRACTOR_DIAGNOSTIC_PRODUCER_VERSION = "2";
export const TYPESCRIPT_PARSER_VERSION = ts.version;

const supportedExtensions = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs"
]);

export interface ImportBindingFact {
  readonly localName: string;
  readonly importedName: string;
  readonly typeOnly: boolean;
  readonly bindingKey?: string;
  readonly literalStar?: true;
}

export interface ImportFact {
  readonly moduleSpecifier: string;
  readonly bindings: readonly ImportBindingFact[];
  readonly location: SourceLocation;
  readonly dynamic: boolean;
  readonly finiteTemplate?: true;
  readonly constantSpecifier?: "local" | "module-initialization";
  readonly commonJs?: true;
  readonly importEquals?: true;
  /** Statically derived createRequire filename, relative to the importing file. */
  readonly requireBase?: string;
  readonly typeOnly: boolean;
  /** Owning callable/variable for a literal dynamic import, when statically known. */
  readonly ownerName?: string;
  readonly profileConstraint?: ProfileConstraint;
}

export interface ExportFact {
  readonly localName: string;
  readonly exportedName: string;
  readonly moduleSpecifier?: string;
  readonly location: SourceLocation;
  readonly typeOnly: boolean;
  readonly commonJs?: "module-value" | "property";
  readonly commonJsEsmName?: true;
  readonly commonJsNodeGuard?: true;
  readonly commonJsInitialObject?: true;
}

export interface DeclarationFact {
  readonly name: string;
  readonly symbolIdentity: string;
  readonly declarationKind:
    | "function"
    | "class"
    | "variable"
    | "method"
    | "property"
    | "enum"
    | "enum_member"
    | "type_alias"
    | "interface";
  readonly exportedNames: readonly string[];
  readonly location: SourceLocation;
  readonly nonCallable?: true;
  readonly classMember?: {
    readonly owner: string;
    readonly name: string;
    readonly isStatic: boolean;
    readonly inferredField?: true;
    readonly computedSymbol?: true;
  };
  readonly objectMember?: {
    readonly owner: string;
    readonly name: string;
    readonly nested?: true;
    readonly referenceOnly?: true;
    readonly typeOnly?: true;
    readonly classLiteral?: true;
    readonly constructorAssignment?: true;
  };
  readonly enumOwner?: string;
  readonly functionValue?: true;
  readonly returnedObjectMethod?: true;
}

interface PendingDeclarationFact {
  readonly fact: Omit<DeclarationFact, "symbolIdentity">;
  readonly nameNode?: ts.PropertyName;
}

export interface CallFact {
  readonly callerName?: string;
  readonly calleeName: string;
  readonly relation?: "calls" | "references";
  readonly bindingKey?: string;
  readonly memberPath?: readonly string[];
  /** Position of the first member accessed on a constructed class instance. */
  readonly instanceMember?: number;
  readonly typedReceiver?: true;
  readonly inferredCallable?: true;
  readonly unresolved?: true;
  readonly externalCallPackage?: string;
  readonly runtimeBoundary?: "ecmascript" | "console";
  readonly runtimeDeclared?: true;
  readonly factoryRuntimeCandidate?: true;
  readonly promiseSettlement?: "resolve" | "reject" | "either";
  readonly runtimeIterationModified?: true;
  readonly receiverMemberModified?: true;
  readonly bindingReassigned?: true;
  readonly binaryRuntimeUntrusted?: true;
  readonly typeReference?: true;
  readonly boundInvocationCandidate?: true;
  readonly nodeProcessSite?: "ambient" | "modified";
  readonly nodeVersionModified?: true;
  readonly nodeBufferUntrusted?: true;
  readonly jestGlobalCandidate?: true;
  /** Built-in API in a source file explicitly declaring its Jest environment. */
  readonly explicitJestApi?: "namespace" | "global";
  readonly profileConstraint?: ProfileConstraint;
  readonly location: SourceLocation;
}

export interface StaticFileReadFact {
  readonly targetPath: string;
  readonly location: SourceLocation;
  readonly viaArrayMap?: true;
  readonly moduleRelative?: true;
  readonly parsedJson?: true;
  readonly wasm?: "buffer" | "path";
  readonly profileConstraint?: ProfileConstraint;
}

export interface TypeScriptExternalCallTarget {
  readonly calleeName: string;
  readonly location: SourceLocation;
  readonly profileId: string;
  readonly packageName: string;
}

export interface TypeScriptFileFacts {
  readonly path: string;
  readonly contentHash: string;
  readonly declarations: readonly DeclarationFact[];
  readonly imports: readonly ImportFact[];
  readonly exports: readonly ExportFact[];
  readonly calls: readonly CallFact[];
  readonly computedImportCalls?: readonly { readonly location: SourceLocation; readonly targets: readonly ComputedImportTarget[] }[];
  readonly unmodeledMemberCalls?: readonly CallFact[];
  readonly arrayIteratorModified?: true;
  readonly replacedArrayMethods?: readonly string[];
  readonly replacedStringMethods?: readonly string[];
  readonly factoryPrototypesMayChange?: true;
  readonly commonJsUninitializedExport?: true;
  readonly commonJsUnsafeProvider?: true;
  readonly commonJsNodeGuarded?: true;
  readonly commonJsParentWrite?: true;
  readonly commonJsWrites?: readonly {readonly moduleSpecifier: string; readonly member: string; readonly requireBase?: string}[];
  readonly mockFactoryModified?: true;
  readonly vitestMatchersMayChange?: true;
  readonly modifiedJestGlobals?: readonly string[];
  readonly workspaceFilesMayChange?: true;
  readonly workspaceWasmApiChanges?: { readonly runtime: boolean; readonly url: boolean };
  readonly resourceReadApisMayChange?: true;
  readonly jsonParserMayChange?: true;
  readonly symbolFactoryMayChange?: true;
  readonly importedPrototypeMayChange?: true;
  readonly prototypeApisMayChange?: true;
  readonly objectFreezeMayChange?: true;
  readonly staticFileReads: readonly StaticFileReadFact[];
  readonly parseFailures: readonly ParseFailure[];
  readonly unknownRelations: number;
  readonly unresolvedSyntax?: readonly {reason: RelationDiagnosticPrimaryReason; location: SourceLocation}[];
  readonly unknownRelationDiagnostics:
    readonly RelationDiagnosticAggregate[];
}

function extractorDiagnosticFacets(
  primaryReason: RelationDiagnosticPrimaryReason
): RelationDiagnosticFacets {
  const referenceFamily = primaryReason ===
      "TS_EXTRACT_IMPORT_SPECIFIER_NONLITERAL" ||
      primaryReason === "TS_EXTRACT_DYNAMIC_IMPORT_ARGUMENT_NONLITERAL" ||
      primaryReason === "TS_EXTRACT_REQUIRE_ARGUMENT_NONLITERAL"
    ? "import" as const
    : primaryReason === "TS_EXTRACT_EXPORT_TARGET_NONLITERAL" ||
        primaryReason === "TS_EXTRACT_COMMONJS_EXPORT_ASSIGNMENT"
      ? "export" as const
      : "call" as const;
  const safeLocationClass = referenceFamily === "call"
    ? "call_site" as const
    : referenceFamily === "import"
      ? "import_site" as const
      : "export_site" as const;
  return Object.freeze({
    referenceFamily,
    originClass: "workspace_input",
    languageFileFamily: "typescript_javascript",
    supportedBoundaryClass: "declared_unsupported",
    resolutionOutcome: "unresolved",
    completenessImpact: "blocks_complete",
    safeLocationClass,
    boundsState: "within_bounds"
  });
}

type SourceFileWithDiagnostics = ts.SourceFile & {
  readonly parseDiagnostics: readonly ts.DiagnosticWithLocation[];
};

export function isTypeScriptJavaScriptPath(value: string): boolean {
  return supportedExtensions.has(path.posix.extname(value).toLowerCase());
}

function scriptKindFor(value: string): ts.ScriptKind {
  switch (path.posix.extname(value).toLowerCase()) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function hasModifier(
  node: ts.Node,
  kind: ts.SyntaxKind.ExportKeyword | ts.SyntaxKind.DefaultKeyword | ts.SyntaxKind.StaticKeyword
): boolean {
  return ts.canHaveModifiers(node)
    ? ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false
    : false;
}

function sourceLocation(
  sourceFile: ts.SourceFile,
  node: ts.Node
): SourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    path: sourceFile.fileName.replaceAll("\\", "/"),
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function exportedNamesFor(node: ts.Node, name: string): readonly string[] {
  if (name === "default") {
    if (ts.isExportAssignment(node) && !node.isExportEquals) return ["default"];
    let parent = node.parent;
    while (parent && (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) ||
      ts.isTypeAssertionExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent))) {
      parent = parent.parent;
    }
    if (parent && ts.isExportAssignment(parent) && !parent.isExportEquals) return ["default"];
  }
  if (!hasModifier(node, ts.SyntaxKind.ExportKeyword)) {
    return [];
  }

  return hasModifier(node, ts.SyntaxKind.DefaultKeyword)
    ? ["default"]
    : [name];
}

function isNonCallableLiteral(expression: ts.Expression): boolean {
  const value = unwrapExpression(expression);
  return ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value) ||
    ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || ts.isBigIntLiteral(value) ||
    ts.isTemplateExpression(value) || ts.isRegularExpressionLiteral(value) ||
    value.kind === ts.SyntaxKind.NullKeyword || value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword;
}

function hasNonCallableInitializer(node: ts.Node, checker: ts.TypeChecker): boolean {
  if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) &&
      (node.parent.flags & ts.NodeFlags.Const) && node.initializer !== undefined)
    return isNonCallableLiteral(node.initializer);
  if (!ts.isExportAssignment(node)) return false;
  if (isNonCallableLiteral(node.expression)) return true;
  const expression = unwrapExpression(node.expression);
  if (!ts.isCallExpression(expression)) return false;
  const callee = unwrapExpression(expression.expression);
  if (!ts.isIdentifier(callee)) return false;
  const symbol = bindingAt(checker, callee);
  const declaration = symbol?.valueDeclaration;
  if (symbol?.declarations?.length !== 1 || declaration?.getSourceFile() !== node.getSourceFile()) return false;
  const initializer = constInitializer(symbol);
  const initialized = initializer && unwrapExpression(initializer);
  const factory = ts.isFunctionDeclaration(declaration) ? declaration
    : initialized && (ts.isArrowFunction(initialized) || ts.isFunctionExpression(initialized)) ? initialized : undefined;
  const body = factory?.body;
  if (body === undefined || (factory && "asteriskToken" in factory && factory.asteriskToken)) return false;
  const statement = ts.isBlock(body) && body.statements.length === 1 ? body.statements[0] : undefined;
  const returned = !ts.isBlock(body) ? body : statement && ts.isReturnStatement(statement) ? statement.expression : undefined;
  if (returned === undefined || !isNonCallableLiteral(returned)) return false;
  return visitBounded(node.getSourceFile(), (part) => {
    if (ts.isWithStatement(part) ||
        (ts.isIdentifier(part) && part.text === "eval" && checker.getSymbolAtLocation(part) === undefined) ||
        (ts.isIdentifier(part) && part.text === callee.text && bindingAt(checker, part) === symbol && assigned(part)))
      return "stop";
  }, 80_000);
}

function dynamicImportBindings(
  node: ts.CallExpression,
  bindingKey: (name: ts.Identifier) => string,
  bindNamespace = false
): readonly ImportBindingFact[] {
  let container: ts.Node = node;
  while (
    ts.isAwaitExpression(container.parent) ||
    ts.isParenthesizedExpression(container.parent) ||
    ts.isAsExpression(container.parent) ||
    ts.isTypeAssertionExpression(container.parent) ||
    ts.isNonNullExpression(container.parent)
  ) container = container.parent;
  const parent = container.parent;
  if (!ts.isVariableDeclaration(parent) || parent.initializer !== container) return [];
  if (bindNamespace && (!ts.isVariableDeclarationList(parent.parent) ||
      !(parent.parent.flags & ts.NodeFlags.Const))) return [];
  if (bindNamespace && ts.isIdentifier(parent.name)) {
    return [{
      localName: parent.name.text,
      importedName: "*",
      typeOnly: false,
      bindingKey: bindingKey(parent.name)
    }];
  }
  if (!ts.isObjectBindingPattern(parent.name)) return [];
  return parent.name.elements.flatMap((element) => {
    if (element.dotDotDotToken !== undefined || !ts.isIdentifier(element.name) ||
        (bindNamespace && element.initializer !== undefined)) {
      return [];
    }
    const importedName = element.propertyName === undefined
      ? element.name.text
      : ts.isIdentifier(element.propertyName) ||
          ts.isStringLiteralLike(element.propertyName)
        ? element.propertyName.text
        : undefined;
    return importedName === undefined
      ? []
      : [{
          localName: element.name.text,
          importedName,
          typeOnly: false,
          ...(importedName === "*" ? {literalStar: true as const} : {}),
          bindingKey: bindingKey(element.name)
        }];
  });
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression) ||
    ts.isSatisfiesExpression(expression)) expression = expression.expression;
  return expression;
}

function invokedExpression(expression: ts.Expression): ts.Expression {
  let node = unwrapExpression(expression);
  while (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    node = unwrapExpression(node.right);
  }
  return node;
}

function branchAlternatives(node: ts.Expression): readonly ts.Expression[] | undefined {
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
  if (!ts.isBinaryExpression(node)) return undefined;
  const operator = node.operatorToken.kind;
  if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
    return [node.left, node.right];
  }
  return operator === ts.SyntaxKind.AmpersandAmpersandToken ? [node.right] : undefined;
}

function staticMember(expression: ts.Expression): { readonly receiver: ts.Expression; readonly name: string } | undefined {
  if (ts.isPropertyAccessExpression(expression) && !ts.isPrivateIdentifier(expression.name)) {
    return { receiver: expression.expression, name: expression.name.text };
  }
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
    return { receiver: expression.expression, name: expression.argumentExpression.text };
  }
  return undefined;
}

function staticPropertyName(node: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  return ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)
    ? node.expression.text : undefined;
}

type ReferenceTarget = Pick<CallFact, "calleeName" | "bindingKey" | "memberPath" |
  "instanceMember" | "typedReceiver" | "runtimeBoundary" | "runtimeDeclared" | "promiseSettlement" | "externalCallPackage">;

function isUnboundRequire(node: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const callee = node.expression;
  if (!ts.isIdentifier(callee) || callee.text !== "require") return false;
  const sourceFile = node.getSourceFile();
  if (/\.m[jt]s$/iu.test(sourceFile.fileName)) return false;
  const binding = checker.getSymbolAtLocation(callee);
  if (binding === undefined) return true;
  // The TypeScript checker supplies a synthetic, declaration-free require
  // symbol in JavaScript. Scope declarations still take precedence.
  return binding.declarations === undefined && binding.valueDeclaration === undefined &&
    (/\.cjs$/iu.test(sourceFile.fileName) ||
      (/\.jsx?$/iu.test(sourceFile.fileName) && !ts.isExternalModule(sourceFile)));
}

type PackageBinding = { readonly moduleSpecifier: string; readonly importedName: string };
const translationMethods = new Set(["rich", "markup", "raw", "has"]);
const zodFactories = new Set([
  "any", "array", "bigint", "boolean", "custom", "date", "discriminatedUnion",
  "enum", "intersection", "lazy", "literal", "nan", "nativeEnum", "never", "null",
  "number", "object", "preprocess", "record", "set", "strictObject", "string", "tuple",
  "undefined", "union", "unknown", "void"
]);
const zodSchemaMethods = new Set([
  "and", "array", "brand", "catch", "check", "default", "describe", "email",
  "endsWith", "extend", "finite", "gt", "gte", "includes", "int", "length", "lt", "lte",
  "max", "merge", "meta", "min", "multipleOf", "nonempty", "negative", "nonnegative",
  "nullable", "nullish", "omit", "optional", "or", "parse", "parseAsync", "partial",
  "passthrough", "pick", "pipe", "positive", "readonly", "refine", "regex", "required",
  "safeExtend", "safeParse", "safeParseAsync", "startsWith", "strict", "strip", "superRefine",
  "toLowerCase", "toUpperCase", "transform", "trim", "unwrap", "url", "uuid"
]);
const zodNonSchemaResults = new Set(["parse", "parseAsync", "safeParse", "safeParseAsync", "meta"]);

function zodCallTarget(
  expression: ts.Expression,
  memberOf: typeof staticMember,
  bindingAt: (node: ts.Identifier) => (PackageBinding & { readonly key: string }) | undefined,
  constantInitializer: (node: ts.Identifier) => ts.Expression | undefined
): ReferenceTarget | undefined {
  const selected = memberOf(expression);
  if (selected === undefined || !zodSchemaMethods.has(selected.name)) return undefined;
  let receiver = unwrapExpression(selected.receiver);
  for (let depth = 0; depth < 24; depth++) {
    if (ts.isIdentifier(receiver)) {
      const initializer = constantInitializer(receiver);
      if (initializer === undefined) return undefined;
      receiver = unwrapExpression(initializer);
      continue;
    }
    if (!ts.isCallExpression(receiver)) return undefined;
    const invoked = unwrapExpression(receiver.expression);
    const member = memberOf(invoked);
    const object = member === undefined ? invoked : unwrapExpression(member.receiver);
    if (ts.isIdentifier(object)) {
      const binding = bindingAt(object);
      if (binding !== undefined) {
        if (binding.moduleSpecifier !== "zod") return undefined;
        const factory = member === undefined ? binding.importedName :
          ["z", "*", "default"].includes(binding.importedName) ? member.name : "";
        return zodFactories.has(factory)
          ? { calleeName: selected.name, bindingKey: binding.key, externalCallPackage: "zod" }
          : undefined;
      }
    }
    if (member === undefined || !zodSchemaMethods.has(member.name) || zodNonSchemaResults.has(member.name)) {
      return undefined;
    }
    receiver = object;
  }
  return undefined;
}
const jestCallableGlobals = new Set([
  "afterAll", "afterEach", "beforeAll", "beforeEach", "describe", "expect",
  "fit", "it", "test", "xdescribe", "xit", "xtest"
]);
const jestParameterizedTests = new Set(["it", "test", "fit", "xit", "xtest", "describe", "xdescribe"]);
const vitestParameterizedTests = new Set(["it", "test", "describe", "suite"]);

// A suite may be selected with a CLI testMatch override. Read only Jest's
// opening docblock, and require an unambiguous built-in environment.
function hasBuiltinJestEnvironment(text: string): boolean {
  const docblock = /^\s*\/\*\*([\s\S]*?)\*\//u.exec(text.slice(0, 4096))?.[1];
  if (!docblock) return false;
  const tags = docblock.split(/\r?\n/u).map(line => line.replace(/^\s*\*?\s*/u, "").trimEnd())
    .filter(line => /^@(?:jest-environment|vitest-environment)(?:\s|$)/u.test(line));
  return tags.length === 1 && /^@jest-environment\s+(?:node|jsdom|jest-environment-node|jest-environment-jsdom)$/u.test(tags[0]!);
}

const jestNamespaceMethods = new Set([
  "fn", "mock", "mocked", "spyOn", "requireActual", "requireMock", "unmock",
  "clearAllMocks", "resetAllMocks", "restoreAllMocks", "resetModules",
  "useFakeTimers", "useRealTimers", "setSystemTime"
]);
const jestAsymmetricMatchers = new Set([
  "any", "anything", "arrayContaining", "objectContaining", "stringContaining", "stringMatching"
]);

// Called only for an already verified, unshadowed Jest root. A method on
// requireActual's result or a third-party expect extension has its own provider.
function builtinJestCall(node: ts.Expression): CallFact["explicitJestApi"] {
  const callee = unwrapExpression(node);
  if (ts.isIdentifier(callee)) return jestCallableGlobals.has(callee.text) ? "global" : undefined;
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const method = callee.name.text;
  let owner = unwrapExpression(callee.expression);
  if (ts.isIdentifier(owner)) {
    if (owner.text === "jest" && jestNamespaceMethods.has(method)) return "namespace";
    if (owner.text === "expect" && jestAsymmetricMatchers.has(method)) return "global";
    if (["it", "test", "describe"].includes(owner.text) && ["each", "only", "skip"].includes(method)) return "global";
    return undefined;
  }
  if (!builtinJestMatchers.has(method)) return undefined;
  if (ts.isPropertyAccessExpression(owner) && owner.name.text === "not") owner = unwrapExpression(owner.expression);
  if (ts.isPropertyAccessExpression(owner) && ["rejects", "resolves"].includes(owner.name.text))
    owner = unwrapExpression(owner.expression);
  return ts.isCallExpression(owner) && ts.isIdentifier(owner.expression) && owner.expression.text === "expect"
    ? "global" : undefined;
}

function isJestGlobalCallee(node: ts.Expression, checker: ts.TypeChecker): boolean {
  let callee = node;
  let throughMember = false;
  for (let depth = 0; depth < 8; depth += 1) {
    callee = unwrapExpression(callee);
    if (ts.isIdentifier(callee)) {
      return checker.getSymbolAtLocation(callee) === undefined &&
        (jestCallableGlobals.has(callee.text) || (throughMember && callee.text === "jest"));
    }
    if (ts.isPropertyAccessExpression(callee)) {
      throughMember = true;
      callee = callee.expression;
    } else if (ts.isCallExpression(callee) && throughMember) {
      callee = callee.expression;
    } else {
      break;
    }
  }
  return false;
}

function parameterizedTestBase(callee: ts.Expression, readMember: typeof staticMember) {
  const expression = ts.isTaggedTemplateExpression(callee) ? callee.tag :
    ts.isCallExpression(callee) && callee.arguments.length === 1 && !ts.isSpreadElement(callee.arguments[0]!)
      ? callee.expression : undefined;
  if (!expression) return undefined;
  const factory = unwrapExpression(expression);
  const method = readMember(factory);
  if (!method || (method.name !== "each" && method.name !== "for")) return undefined;
  let test = unwrapExpression(method.receiver);
  const selection = readMember(test);
  if (selection && ["only", "skip"].includes(selection.name)) test = unwrapExpression(selection.receiver);
  const mode = readMember(test);
  const concurrent = mode?.name === "concurrent";
  if (concurrent) test = unwrapExpression(mode.receiver);
  return {factory, test, method: method.name, concurrent};
}

function resultBinding(
  declaration: ts.VariableDeclaration,
  checker: ts.TypeChecker,
  imports: ReadonlyMap<ts.Symbol, string>,
  packages: ReadonlyMap<string, PackageBinding>
): { readonly name: ts.Identifier; readonly key: string; readonly methods?: ReadonlySet<string> } | undefined {
  if (declaration.initializer === undefined || !ts.isVariableDeclarationList(declaration.parent) ||
      !(declaration.parent.flags & ts.NodeFlags.Const)) return undefined;
  let initializer = unwrapExpression(declaration.initializer);
  if (ts.isAwaitExpression(initializer)) initializer = unwrapExpression(initializer.expression);
  if (!ts.isCallExpression(initializer)) return undefined;
  const callee = unwrapExpression(initializer.expression);
  const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
  if (!ts.isIdentifier(receiver)) return undefined;
  const symbol = checker.getSymbolAtLocation(receiver);
  const key = symbol === undefined ? undefined : imports.get(symbol);
  const binding = key === undefined ? undefined : packages.get(key);
  if (key === undefined || binding === undefined) return undefined;
  const member = ts.isPropertyAccessExpression(callee)
    ? (binding.importedName === "*" || binding.importedName === "default" ? callee.name.text : undefined)
    : binding.importedName;
  if (ts.isIdentifier(declaration.name) &&
      ((binding.moduleSpecifier === "next-intl" && member === "useTranslations") ||
        (binding.moduleSpecifier === "next-intl/server" && member === "getTranslations"))) {
    return { name: declaration.name, key, methods: translationMethods };
  }
  if (binding.moduleSpecifier === "react" && (member === "useState" || member === "useReducer") &&
      ts.isArrayBindingPattern(declaration.name)) {
    const setter = declaration.name.elements[1];
    if (setter !== undefined && ts.isBindingElement(setter) && setter.dotDotDotToken === undefined &&
        setter.initializer === undefined && ts.isIdentifier(setter.name)) {
      return { name: setter.name, key };
    }
  }
  return undefined;
}

function diagnosticMessage(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
}

function declarationSymbolIdentity(filePath: string, name: string): string {
  return stableId("typescript-symbol", `${filePath}\u0000${name}`);
}

function distinctDeclarationIdentity(
  filePath: string,
  declaration: PendingDeclarationFact
): string {
  const location = declaration.fact.location;
  return stableId(
    "typescript-symbol",
    `${filePath}\u0000${declaration.fact.name}\u0000` +
      `${declaration.fact.declarationKind}\u0000${location.startLine}:` +
      `${location.startColumn}:${location.endLine ?? 0}:` +
      `${location.endColumn ?? 0}`
  );
}

function diagnosticOverlaps(
  diagnostic: ts.Diagnostic,
  node: ts.Node
): boolean {
  if (
    diagnostic.category !== ts.DiagnosticCategory.Error ||
    diagnostic.start === undefined
  ) {
    return false;
  }
  const end = diagnostic.start + (diagnostic.length ?? 0);
  return diagnostic.start <= node.end && end >= node.pos;
}

function declarationsWithSymbolIdentity(
  filePath: string,
  sourceFile: ts.SourceFile,
  program: ts.Program,
  pending: readonly PendingDeclarationFact[]
): readonly DeclarationFact[] {
  const byName = new Map<string, PendingDeclarationFact[]>();
  for (const declaration of pending) {
    const group = byName.get(declaration.fact.name) ?? [];
    group.push(declaration);
    byName.set(declaration.fact.name, group);
  }
  let requiresCompilerIdentity = false;
  for (const group of byName.values()) {
    const kinds = new Set<DeclarationFact["declarationKind"]>();
    for (const item of group) kinds.add(item.fact.declarationKind);
    if (kinds.size > 1) {
      requiresCompilerIdentity = true;
      break;
    }
  }
  const context = requiresCompilerIdentity
    ? {
        checker: program.getTypeChecker(),
        diagnostics: program.getSemanticDiagnostics(sourceFile)
      }
    : undefined;
  const result: DeclarationFact[] = [];

  for (const group of byName.values()) {
    const kinds = new Set<DeclarationFact["declarationKind"]>();
    for (const item of group) kinds.add(item.fact.declarationKind);
    if (group.length === 1 || kinds.size === 1 || context === undefined) {
      const symbolIdentity = declarationSymbolIdentity(
        filePath,
        group[0]?.fact.name ?? ""
      );
      for (const item of group) result.push({ ...item.fact, symbolIdentity });
      continue;
    }

    const symbols = group.map((item) =>
      item.nameNode === undefined
        ? undefined
        : context.checker.getSymbolAtLocation(item.nameNode)
    );
    const firstSymbol = symbols[0];
    const sameCompilerSymbol =
      firstSymbol !== undefined &&
      symbols.every((symbol) => symbol === firstSymbol);
    const hasTypeOnlyDeclaration = group.some((item) =>
      item.fact.declarationKind === "interface" ||
      item.fact.declarationKind === "type_alias"
    );
    const hasValueDeclaration = group.some((item) =>
      item.fact.declarationKind !== "interface" &&
      item.fact.declarationKind !== "type_alias"
    );
    const rejectedByCompiler = context.diagnostics.some((diagnostic) =>
      group.some((item) =>
        item.nameNode !== undefined && diagnosticOverlaps(diagnostic, item.nameNode)
      )
    );
    // TypeScript permits a type-only declaration and a value declaration to
    // share one public name even when the checker exposes separate namespace
    // symbols. Atlas has one path/name graph identity, so retain both facets
    // on that identity when the compiler does not reject the declarations.
    if (
      !rejectedByCompiler &&
      (sameCompilerSymbol || (hasTypeOnlyDeclaration && hasValueDeclaration))
    ) {
      const symbolIdentity = declarationSymbolIdentity(
        filePath,
        group[0]?.fact.name ?? ""
      );
      for (const item of group) result.push({ ...item.fact, symbolIdentity });
    } else {
      for (const item of group) {
        result.push({
          ...item.fact,
          symbolIdentity: distinctDeclarationIdentity(filePath, item)
        });
      }
    }
  }
  return result;
}

function bindingIdentifiers(name: ts.BindingName): readonly ts.Identifier[] {
  return ts.isIdentifier(name) ? [name] : name.elements.flatMap((element) =>
    ts.isBindingElement(element) ? bindingIdentifiers(element.name) : []
  );
}

function isValueIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return parent.name === node;
  if ((parent as ts.NamedDeclaration).name === node ||
      (ts.isBindingElement(parent) && parent.propertyName === node) ||
      (ts.isLabeledStatement(parent) && parent.label === node) ||
      ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) ||
      ts.isJsxOpeningLikeElement(parent) || ts.isJsxClosingElement(parent)) {
    return false;
  }
  return !ts.isPartOfTypeNode(node);
}

const intrinsicTypes = new Set([
  "Array", "ReadonlyArray", "Promise", "PromiseLike", "Record", "Partial",
  "Required", "Readonly", "Pick", "Omit", "Exclude", "Extract", "NonNullable",
  "Parameters", "ConstructorParameters", "ReturnType", "InstanceType", "Awaited",
  "Map", "ReadonlyMap", "Set", "ReadonlySet", "WeakMap", "WeakSet", "Date",
  "RegExp", "Error", "Generator", "Iterable", "Iterator"
]);

const intrinsicCallables = new Set([
  "Array", "ArrayBuffer", "BigInt", "Boolean", "Date", "Error", "EvalError",
  "Float32Array", "Float64Array", "Int8Array", "Int16Array", "Int32Array",
  "Map", "Number", "Object", "Promise", "RangeError", "ReferenceError",
  "RegExp", "Set", "String", "Symbol", "SyntaxError", "TypeError", "URIError",
  "Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array", "WeakMap",
  "WeakSet", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
  "isFinite", "isNaN", "parseFloat", "parseInt"
]);

const intrinsicStaticMethods: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    Array: ["from", "isArray", "of"],
    Date: ["now", "parse", "UTC"],
    JSON: ["parse", "stringify"],
    Math: ["abs", "ceil", "floor", "max", "min", "pow", "random", "round", "sign", "sqrt", "trunc"],
    Number: ["isFinite", "isInteger", "isNaN", "isSafeInteger", "parseFloat", "parseInt"],
    Object: ["assign", "create", "defineProperties", "defineProperty", "entries", "freeze",
      "fromEntries", "getOwnPropertyDescriptor", "getOwnPropertyNames", "getPrototypeOf",
      "hasOwn", "is", "keys", "preventExtensions", "seal", "values"],
    Promise: ["all", "allSettled", "any", "race", "reject", "resolve"],
    String: ["fromCharCode", "fromCodePoint", "raw"],
    console: ["assert", "debug", "error", "info", "log", "table", "time", "timeEnd", "trace", "warn"]
  }).map(([name, methods]) => [name, new Set(methods)])
);

export function extractTypeScriptFile(input: WorkspaceInput): TypeScriptFileFacts {
  const relative = normalizeWorkspaceRelativePath(input.path);
  if (!relative) throw new Error("Cannot extract an unsafe TypeScript workspace path.");
  const root = path.resolve(input.absolutePath, ...relative.split("/").map(() => ".."));
  return extractTypeScriptWorkspaceFile(input, root);
}

export function extractTypeScriptWorkspaceFile(
  input: WorkspaceInput, root: string, commonJs = isExplicitCommonJs(input.path), includeNodeCommonJsGuards = false
): TypeScriptFileFacts {
  try {
    return extractSnapshot(input, root, commonJs, includeNodeCommonJsGuards);
  } catch (error) {
    // TypeScript can exhaust the JS stack during control-flow analysis even
    // after a successful parse. Discard all partial facts for that input.
    if (!(error instanceof RangeError && error.message === "Maximum call stack size exceeded")) throw error;
    return unavailableSource(input, "TypeScript analysis exceeded the call stack. Inspect this file separately.");
  }
}

function unavailableSource(input: WorkspaceInput, message: string): TypeScriptFileFacts {
  return {
    path: input.path, contentHash: input.contentHash, declarations: [], imports: [], exports: [],
    calls: [], staticFileReads: [], unknownRelations: 0, unknownRelationDiagnostics: [],
    parseFailures: [{path: input.path, extractorId: TYPESCRIPT_EXTRACTOR_ID, message}]
  };
}

function extractSnapshot(input: WorkspaceInput, root: string, commonJs: boolean,
  includeNodeCommonJsGuards: boolean): TypeScriptFileFacts {
  const sourceBytes = readBoundedWorkspaceBuffer(input, root, MAX_WORKSPACE_INPUT_BYTES);
  if (!Buffer.isBuffer(sourceBytes) && sourceBytes.code === "input_too_large")
    return unavailableSource(input, sourceBytes.message);
  if (!Buffer.isBuffer(sourceBytes)) throw new WorkspaceSnapshotReadError(sourceBytes);
  let sourceText: string;
  try {
    sourceText = decodeTypeScriptSource(sourceBytes);
  } catch {
    return {
      path: input.path,
      contentHash: input.contentHash,
      declarations: [],
      imports: [],
      exports: [],
      calls: [],
      staticFileReads: [],
      parseFailures: [{ path: input.path, extractorId: TYPESCRIPT_EXTRACTOR_ID, message: "Input is not valid UTF-16." }],
      unknownRelations: 0,
      unknownRelationDiagnostics: []
    };
  }
  const sourceFile = ts.createSourceFile(
    input.path,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(input.path)
  );
  const explicitJestEnvironment = hasBuiltinJestEnvironment(sourceText);
  const program = typeScriptSourceProgram(sourceFile, sourceText);
  const checker = program.getTypeChecker();
  const constantInitializer = (node: ts.Identifier): ts.Expression | undefined => {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    return declaration !== undefined && ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)
      ? declaration.initializer : undefined;
  };
  const constantMemberKey = (input: ts.Expression, depth = 0): string | undefined => {
    if (depth >= 6) return undefined;
    const node = unwrapExpression(input);
    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
    if (!ts.isIdentifier(node)) return undefined;
    const initializer = constantInitializer(node);
    return initializer === undefined ? undefined : constantMemberKey(initializer, depth + 1);
  };
  const memberOf = (node: ts.Expression) => {
    if (!ts.isElementAccessExpression(node)) return staticMember(node);
    const key = constantMemberKey(node.argumentExpression);
    return key === undefined ? undefined : { receiver: node.expression, name: key };
  };
  const propertyKey = (name: ts.PropertyName): string | undefined =>
    ts.isComputedPropertyName(name) ? constantMemberKey(name.expression) :
      ts.isPrivateIdentifier(name) || ts.isNumericLiteral(name) ? name.text : staticPropertyName(name);

  const owners = new Map<ts.Node, string[]>();
  const importedSymbols = new Map<ts.Symbol, string>();
  const bindingKey = (name: ts.Identifier): string => {
    const key = String(name.getStart(sourceFile));
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol !== undefined) importedSymbols.set(symbol, key);
    return key;
  };
  const pendingDeclarations: PendingDeclarationFact[] = [];
  const imports: ImportFact[] = [];
  const computedImportCalls: {location: SourceLocation; targets: ComputedImportTarget[]}[] = [];
  const exports: ExportFact[] = [];
  const calls: CallFact[] = [];
  const unmodeledMemberCalls: CallFact[] = [];
  const staticFileReads: StaticFileReadFact[] = [];
  const unresolvedSyntax: {reason: RelationDiagnosticPrimaryReason; location: SourceLocation}[] = [];
  let unknownRelations = 0;
  const diagnosticCounts = new Map<RelationDiagnosticPrimaryReason, number>();
  const recordUnknown = (
    primaryReason: RelationDiagnosticPrimaryReason, node?: ts.Node
  ): void => {
    if (node && unresolvedSyntax.length < 4096) unresolvedSyntax.push({reason: primaryReason, location: sourceLocation(sourceFile, node)});
    unknownRelations += 1;
    diagnosticCounts.set(
      primaryReason,
      (diagnosticCounts.get(primaryReason) ?? 0) + 1
    );
  };

  const addDeclaration = (
    name: string,
    declarationKind: DeclarationFact["declarationKind"],
    node: ts.Node,
    nameNode: ts.PropertyName | undefined,
    declarationOwner: ts.Node | null = node,
    classMember?: DeclarationFact["classMember"],
    objectMember?: DeclarationFact["objectMember"],
    enumOwner?: string,
    returnedObjectMethod = false
  ): void => {
    const init = declarationOwner && ts.isVariableDeclaration(declarationOwner) &&
      ts.isIdentifier(declarationOwner.name) && declarationOwner.initializer
      ? unwrapExpression(declarationOwner.initializer) : undefined;
    pendingDeclarations.push({
      fact: {
        name,
        declarationKind,
        ...(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? {functionValue: true as const} : {}),
        exportedNames: exportedNamesFor(node, name),
        location: sourceLocation(sourceFile, node),
        ...(hasNonCallableInitializer(node, checker) ? { nonCallable: true } : {}),
        ...(classMember === undefined ? {} : { classMember }),
        ...(objectMember === undefined ? {} : { objectMember }),
        ...(enumOwner === undefined ? {} : { enumOwner }),
        ...(returnedObjectMethod ? { returnedObjectMethod: true } : {})
      },
      ...(nameNode === undefined ? {} : { nameNode })
    });
    if (declarationOwner === null) return;
    const names = owners.get(declarationOwner) ?? [];
    names.push(name);
    owners.set(declarationOwner, names);
  };

  const addTypeMembers = (owner: string, members: readonly ts.TypeElement[]) => {
    for (const member of members) {
      if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue;
      const property = propertyKey(member.name);
      if (property === undefined) continue;
      const name = ts.isIdentifier(member.name) ? `${owner}.${property}` : `${owner}[${JSON.stringify(property)}]`;
      addDeclaration(name, "property", member, member.name, null, undefined, {
        owner, name: property, nested: true, referenceOnly: true, typeOnly: true
      });
    }
  };

  const innerClassSymbols = new Map<ts.Symbol, string>();
  const registerClass = (declaration: ts.ClassLikeDeclaration, className: string, alias?: ts.Identifier): void => {
    addDeclaration(className, "class", declaration, alias ?? declaration.name);
    if (alias !== undefined && declaration.name !== undefined) {
      const inner = checker.getSymbolAtLocation(declaration.name);
      if (inner !== undefined) innerClassSymbols.set(inner, className);
    }
    const instanceNames = new Set(declaration.members.flatMap((member) => {
      const name = member.name === undefined ? undefined : propertyKey(member.name);
      return name !== undefined && !hasModifier(member, ts.SyntaxKind.StaticKeyword) ? [name] : [];
    }));
    const staticNames = new Set(declaration.members.flatMap(member => {
      const name = member.name === undefined ? undefined : propertyKey(member.name);
      return name !== undefined && hasModifier(member, ts.SyntaxKind.StaticKeyword) ? [name] : [];
    }));
    const assignedFields: Array<{ readonly node: ts.BinaryExpression; readonly name: string }> = [];
    const parameterFields: ts.ParameterDeclaration[] = [];
    for (const member of declaration.members) {
      if (!ts.isConstructorDeclaration(member) || member.body === undefined) continue;
      for (const parameter of member.parameters) {
        if (ts.isIdentifier(parameter.name) && ts.isParameterPropertyDeclaration(parameter, member)) {
          instanceNames.add(parameter.name.text);
          parameterFields.push(parameter);
        }
      }
    }
    const addMember = (
      node: ts.Node, nameNode: ts.PropertyName | undefined, name: string, isStatic: boolean,
      kind: "property" | "method", declarationOwner: ts.Node | null = node, inferredField = false, computedSymbol = false
    ): void => {
      const isPrivate = nameNode !== undefined && ts.isPrivateIdentifier(nameNode);
      const simpleName = isPrivate || /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name);
      const qualifier = isStatic && (computedSymbol || instanceNames.has(name)) ? ".static" : "";
      const qualifiedName = computedSymbol ? `${className}${qualifier}[${name}]` : simpleName ? `${className}${qualifier}.${name}` :
        `${className}${qualifier}[${JSON.stringify(name)}]`;
      addDeclaration(
        qualifiedName, kind, node, nameNode, declarationOwner,
        isPrivate ? undefined : { owner: className, name, isStatic,
          ...(inferredField ? { inferredField: true } : {}), ...(computedSymbol ? { computedSymbol: true } : {}) }
      );
    };
    const recordAssignment = (expression: ts.Expression): void => {
      const assignment = unwrapExpression(expression);
      if (ts.isConditionalExpression(assignment)) {
        recordAssignment(assignment.whenTrue);
        recordAssignment(assignment.whenFalse);
        return;
      }
      if (!ts.isBinaryExpression(assignment)) return;
      const operator = assignment.operatorToken.kind;
      if (operator === ts.SyntaxKind.CommaToken || operator === ts.SyntaxKind.AmpersandAmpersandToken ||
          operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
        recordAssignment(assignment.left);
        recordAssignment(assignment.right);
        return;
      }
      if (operator !== ts.SyntaxKind.EqualsToken) return;
      recordAssignment(assignment.right);
      const left = assignment.left;
      const property = memberOf(left);
      if (property === undefined || property.receiver.kind !== ts.SyntaxKind.ThisKeyword ||
          instanceNames.has(property.name)) return;
      instanceNames.add(property.name);
      assignedFields.push({ node: assignment, name: property.name });
    };
    const recordConstructorFields = (statement: ts.Statement): void => {
      if (ts.isExpressionStatement(statement)) recordAssignment(statement.expression);
      else if (ts.isBlock(statement)) statement.statements.forEach(recordConstructorFields);
      else if (ts.isIfStatement(statement)) {
        recordConstructorFields(statement.thenStatement);
        if (statement.elseStatement !== undefined) recordConstructorFields(statement.elseStatement);
      }
    };
    for (const member of declaration.members) {
      if (ts.isConstructorDeclaration(member) && member.body !== undefined) recordConstructorFields(member.body);
    }
    for (const member of declaration.members) {
      const symbolKey = ts.isMethodDeclaration(member) && ts.isComputedPropertyName(member.name)
        ? lexicalSymbolDeclaration(checker, member.name.expression, name => checker.getSymbolAtLocation(name) === undefined)
        : undefined;
      const name = symbolKey?.name.text ?? (member.name === undefined ? undefined : propertyKey(member.name));
      if (name === undefined) continue;
      const initializer = ts.isPropertyDeclaration(member) && member.initializer !== undefined
        ? unwrapExpression(member.initializer) : undefined;
      const method = ts.isMethodDeclaration(member) || (initializer !== undefined &&
        (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)));
      if (method || ts.isPropertyDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)) {
        addMember(member, member.name, name, hasModifier(member, ts.SyntaxKind.StaticKeyword),
          method ? "method" : "property", member, false, symbolKey !== undefined);
      }
    }
    for (const parameter of parameterFields) {
      if (ts.isIdentifier(parameter.name)) addMember(parameter, parameter.name, parameter.name.text, false, "property");
    }
    for (const { node, name } of assignedFields) {
      addMember(node.left, ts.isPropertyAccessExpression(node.left) ? node.left.name : undefined,
        name, false, "property", node);
    }

    const hasBase = (node: ts.ClassLikeDeclaration) => node.heritageClauses?.some(clause =>
      clause.token === ts.SyntaxKind.ExtendsKeyword);
    const inheritedNames = new Set<string>();
    if (hasBase(declaration)) {
      const symbol = checker.getTypeAtLocation(declaration).getSymbol();
      const instance = symbol && checker.getDeclaredTypeOfSymbol(symbol);
      if (!instance?.isClassOrInterface()) return;
      const candidates = [...checker.getBaseTypes(instance)];
      if (candidates.length === 0) return;
      const seen = new Set<ts.Type>();
      while (candidates.length > 0) {
        const base = candidates.pop()!;
        if (seen.has(base)) continue;
        if (seen.size >= 16 || !base.isClassOrInterface()) return;
        seen.add(base);
        const source = base.getSymbol()?.valueDeclaration;
        if (source === undefined || !ts.isClassLike(source) || source.getSourceFile() !== sourceFile) return;
        for (const property of checker.getPropertiesOfType(base)) inheritedNames.add(property.name);
        const parents = checker.getBaseTypes(base);
        if (hasBase(source) && parents.length === 0) return;
        candidates.push(...parents);
      }
    }

    // JavaScript may initialize instance data in a helper method or inside a
    // constructor expression. Record the explicit write without moving the
    // rest of that method's dependencies to the field.
    for (const member of declaration.members) {
      if ((!ts.isMethodDeclaration(member) && !ts.isConstructorDeclaration(member)) || !member.body ||
          hasModifier(member, ts.SyntaxKind.StaticKeyword)) continue;
      visitBounded(member.body, (node) => {
        if ((ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node)) return "skip";
        if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
            !ts.isPropertyAccessExpression(node.left) || ts.isPrivateIdentifier(node.left.name)) return;
        const left = node.left;
        const name = left.name.text;
        if (unwrapExpression(left.expression).kind !== ts.SyntaxKind.ThisKeyword ||
            name === "__proto__" || name === "constructor" ||
            instanceNames.has(name) || inheritedNames.has(name) || staticNames.has(name)) return;
        instanceNames.add(name);
        addMember(left, undefined, name, false, "property", null, true);
      }, 80_000);
    }
  };
  const registerEnum = (declaration: ts.EnumDeclaration, enumName: string): void => {
    addDeclaration(enumName, "enum", declaration, declaration.name);
    for (const member of declaration.members) {
      const name = propertyKey(member.name);
      if (name === undefined) continue;
      const memberName = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name)
        ? `${enumName}.${name}` : `${enumName}[${JSON.stringify(name)}]`;
      addDeclaration(memberName, "enum_member", member, member.name, member, undefined, undefined, enumName);
    }
  };

  for (const statement of sourceFile.statements) {
    if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference) &&
        statement.moduleReference.expression !== undefined && ts.isStringLiteralLike(statement.moduleReference.expression)) {
      imports.push({
        moduleSpecifier: statement.moduleReference.expression.text,
        bindings: [{
          localName: statement.name.text, importedName: "*", typeOnly: statement.isTypeOnly,
          bindingKey: bindingKey(statement.name)
        }],
        location: sourceLocation(sourceFile, statement), dynamic: false, importEquals: true, typeOnly: statement.isTypeOnly
      });
      continue;
    }
    if (ts.isImportDeclaration(statement)) {
      const moduleSpecifier = ts.isStringLiteralLike(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
      if (moduleSpecifier === undefined) {
        recordUnknown("TS_EXTRACT_IMPORT_SPECIFIER_NONLITERAL", statement);
        continue;
      }

      const bindings: ImportBindingFact[] = [];
      const clause = statement.importClause;
      if (clause?.name !== undefined) {
        bindings.push({
          localName: clause.name.text,
          importedName: "default",
          typeOnly: clause.isTypeOnly,
          bindingKey: bindingKey(clause.name)
        });
      }
      if (clause?.namedBindings !== undefined) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push({
            localName: clause.namedBindings.name.text,
            importedName: "*",
            typeOnly: clause.isTypeOnly,
            bindingKey: bindingKey(clause.namedBindings.name)
          });
        } else {
          for (const element of clause.namedBindings.elements) {
            bindings.push({
              localName: element.name.text,
              importedName: element.propertyName?.text ?? element.name.text,
              typeOnly: clause.isTypeOnly || element.isTypeOnly,
              bindingKey: bindingKey(element.name)
            });
          }
        }
      }
      imports.push({
        moduleSpecifier,
        bindings,
        location: sourceLocation(sourceFile, statement),
        dynamic: false,
        typeOnly:
          clause?.isTypeOnly === true ||
          (bindings.length > 0 && bindings.every((binding) => binding.typeOnly))
      });
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      const moduleSpecifier =
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : undefined;
      if (statement.exportClause === undefined) {
        if (moduleSpecifier !== undefined) {
          exports.push({
            localName: "*",
            exportedName: "*",
            moduleSpecifier,
            location: sourceLocation(sourceFile, statement),
            typeOnly: statement.isTypeOnly
          });
        } else {
          recordUnknown("TS_EXTRACT_EXPORT_TARGET_NONLITERAL", statement);
        }
        continue;
      }

      if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          const fact = {
            localName: element.propertyName?.text ?? element.name.text,
            exportedName: element.name.text,
            location: sourceLocation(sourceFile, element),
            typeOnly: statement.isTypeOnly || element.isTypeOnly
          };
          exports.push(
            moduleSpecifier === undefined
              ? fact
              : { ...fact, moduleSpecifier }
          );
        }
      } else if (ts.isNamespaceExport(statement.exportClause) && moduleSpecifier !== undefined) {
        exports.push({
          localName: "*",
          exportedName: statement.exportClause.name.text,
          moduleSpecifier,
          location: sourceLocation(sourceFile, statement.exportClause),
          typeOnly: statement.isTypeOnly
        });
      }
      continue;
    }

    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const expression = unwrapExpression(statement.expression);
      const identifier = ts.isIdentifier(expression) ? expression : undefined;
      const binding = identifier && checker.getSymbolAtLocation(identifier);
      const localName = identifier && binding?.declarations?.some(declaration => declaration.getSourceFile() === sourceFile)
        ? identifier.text : "default";
      if (localName === "default") {
        if (ts.isClassExpression(expression)) {
          registerClass(expression, "default");
        } else if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) {
          addDeclaration("default", "function", expression, ts.isFunctionExpression(expression) ? expression.name : undefined);
        } else {
          addDeclaration("default", "variable", statement, undefined);
        }
      } else {
        exports.push({ localName, exportedName: "default", location: sourceLocation(sourceFile, statement), typeOnly: false });
      }
      continue;
    }

    if (ts.isFunctionDeclaration(statement) &&
        (statement.name !== undefined || hasModifier(statement, ts.SyntaxKind.DefaultKeyword))) {
      addDeclaration(statement.name?.text ?? "default", "function", statement, statement.name);
      continue;
    }

    if (ts.isClassDeclaration(statement) &&
        (statement.name !== undefined || hasModifier(statement, ts.SyntaxKind.DefaultKeyword))) {
      registerClass(statement, statement.name?.text ?? "default");
      continue;
    }

    if (ts.isEnumDeclaration(statement)) {
      registerEnum(statement, statement.name.text);
      continue;
    }

    if (ts.isTypeAliasDeclaration(statement)) {
      addDeclaration(
        statement.name.text,
        "type_alias",
        statement,
        statement.name
      );
      if (ts.isTypeLiteralNode(statement.type)) addTypeMembers(statement.name.text, statement.type.members);
      continue;
    }

    if (ts.isInterfaceDeclaration(statement)) {
      addDeclaration(
        statement.name.text,
        "interface",
        statement,
        statement.name
      );
      addTypeMembers(statement.name.text, statement.members);
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const names = bindingIdentifiers(declaration.name);
        for (const name of names) {
          addDeclaration(name.text, "variable", statement, name, declaration);
        }
      }
    }
  }

  const dynamicBindings = new Map<ts.CallExpression, readonly ImportBindingFact[]>();
  const requireBindings = new Map<ts.CallExpression, readonly ImportBindingFact[]>();
  const packageBindings = new Map<string, PackageBinding>();
  for (const imported of imports) {
    for (const binding of imported.bindings) {
      if (binding.bindingKey !== undefined && !binding.typeOnly) {
        packageBindings.set(binding.bindingKey, {
          moduleSpecifier: imported.moduleSpecifier, importedName: binding.importedName
        });
      }
    }
  }
  const getPackageBinding = (node: ts.Identifier) => {
    const symbol = checker.getSymbolAtLocation(node);
    const key = symbol === undefined ? undefined : importedSymbols.get(symbol);
    const binding = key === undefined ? undefined : packageBindings.get(key);
    return key === undefined || binding === undefined ? undefined : { ...binding, key };
  };
  const isBuiltinMember = (expression: ts.Expression, module: string, member: string) => {
    const receiver = ts.isPropertyAccessExpression(expression) ? expression.expression : expression;
    if (!ts.isIdentifier(receiver)) return false;
    const binding = getPackageBinding(receiver);
    if (!binding || (binding.moduleSpecifier !== module && binding.moduleSpecifier !== "node:" + module)) return false;
    return ts.isPropertyAccessExpression(expression)
      ? expression.name.text === member && ["*", "default"].includes(binding.importedName)
      : binding.importedName === member;
  };
  const workspaceRead = workspaceFileReader(sourceFile, checker, isBuiltinMember, constantInitializer,
    (array) => runtimeMember(array, "map") === "syntactic");
  const readsNodeFiles = [...packageBindings.values()].some((binding) =>
    ["fs", "node:fs"].includes(binding.moduleSpecifier) &&
    ["*", "default", "readFileSync"].includes(binding.importedName)
  );
  const hasFileSystemBindings = [...packageBindings.values()].some((binding) => isNodeFileSystem(binding.moduleSpecifier));
  let workspaceFilesMayChange = false;
  const importsNodeModule = imports.some((entry) => entry.moduleSpecifier === "node:module" || entry.moduleSpecifier === "module");
  const requireBases = new WeakMap<ts.CallExpression, string>();
  const moduleFile = Symbol("import.meta.url");
  let moduleLocationStable: boolean | undefined;
  function stableModuleLocation(): boolean {
    moduleLocationStable ??= visitBounded(sourceFile, (node) => {
      if (!ts.isMetaProperty(node) || node.keywordToken !== ts.SyntaxKind.ImportKeyword) return;
      const access = node.parent;
      if (!ts.isPropertyAccessExpression(access) || access.expression !== node ||
          assigned(access) || ts.isDeleteExpression(access.parent)) return "stop";
      if (["url", "filename", "dirname"].includes(access.name.text)) return;
      if (access.name.text === "resolve" && ts.isCallExpression(access.parent) &&
          access.parent.expression === access) return;
      return "stop";
    });
    return moduleLocationStable;
  }
  function importMetaUrl(node: ts.Expression): boolean {
    return ts.isPropertyAccessExpression(node) && node.name.text === "url" && ts.isMetaProperty(node.expression) &&
      node.expression.keywordToken === ts.SyntaxKind.ImportKeyword && stableModuleLocation();
  }
  function relativeToModule(
    node: ts.Expression,
    depth = 0,
    stableBuiltin?: typeof isBuiltinMember,
    initializedPath = false
  ): string | typeof moduleFile | undefined {
    if (depth > 10) return;
    const builtin = stableBuiltin ?? isBuiltinMember;
    const expr = invokedExpression(node);
    if (ts.isIdentifier(expr)) {
      const value = constantInitializer(expr);
      if (!value || (initializedPath && (!ts.isVariableDeclaration(value.parent) ||
          !localConstInitializedBeforeUse(value.parent, expr)))) return;
      return relativeToModule(value, depth + 1, stableBuiltin, initializedPath);
    }
    if (!ts.isCallExpression(expr) || !expr.arguments.length) return;
    const first = expr.arguments[0]!;
    if (builtin(expr.expression, "url", "fileURLToPath") && expr.arguments.length === 1 &&
        importMetaUrl(first)) return moduleFile;
    const base = relativeToModule(first, depth + 1, stableBuiltin, initializedPath);
    if (base === undefined) return;
    if (builtin(expr.expression, "path", "dirname") && expr.arguments.length === 1) {
      if (base === moduleFile) return ".";
      const relative = base.replace(/\/+$/u, "");
      // The parent of the module directory or one of its ancestors is another ancestor.
      return relative === "." || /^(?:\.\.\/)*\.\.$/u.test(relative)
        ? path.posix.join(relative, "..")
        : path.posix.dirname(relative);
    }
    if (base === moduleFile) return;
    if (!builtin(expr.expression, "path", "resolve") && !builtin(expr.expression, "path", "join")) return;
    const parts: string[] = [base];
    for (const part of expr.arguments.slice(1)) {
      if (!ts.isStringLiteralLike(part) || path.win32.isAbsolute(part.text) || /^[a-z]:/iu.test(part.text) ||
          part.text.includes("\0") || (stableBuiltin !== undefined && part.text.includes("\\"))) return;
      parts.push(part.text.replaceAll("\\", "/"));
    }
    return path.posix.join(...parts);
  }
  const isKnownRequire = (node: ts.CallExpression): boolean => {
    if (isUnboundRequire(node, checker)) return true;
    if (!importsNodeModule) return false;
    const callee = invokedExpression(node.expression);
    const initializer = ts.isIdentifier(callee) ? constantInitializer(callee) : callee;
    if (!initializer) return false;
    const factory = invokedExpression(initializer);
    if (!ts.isCallExpression(factory) || factory.arguments.length !== 1 ||
        !isBuiltinMember(factory.expression, "module", "createRequire")) return false;
    const base = invokedExpression(factory.arguments[0]!);
    if (ts.isPropertyAccessExpression(base) && base.name.text === "url" && ts.isMetaProperty(base.expression) &&
        base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) return true;
    const relative = relativeToModule(base);
    if (relative === undefined) return false;
    if (relative !== moduleFile) requireBases.set(node, relative);
    return true;
  };
  const derivedBindings = new Map<ts.Symbol, { readonly key: string; readonly methods?: ReadonlySet<string> }>();
  const objectNames = new Set<string>();
  const objectMemberSymbols = new Map<ts.Symbol, string>();
  const mutableCallables: Array<{
    readonly node: ts.VariableDeclaration;
    readonly name: ts.Identifier;
    readonly initializer: ts.ObjectLiteralExpression | ts.ArrowFunction | ts.FunctionExpression | ts.CallExpression;
  }> = [];
  const writtenBindings = new Set<ts.Symbol>();
  const writtenMembers = new Map<ts.Symbol, Set<string>>();
  const sourcedCommonJs = /\.jsx?$/iu.test(input.path) && sourceText.includes("require") &&
    sourceFile.statements.some(statement => {
      if (!ts.isVariableStatement(statement)) return false;
      return statement.declarationList.declarations.some(declaration => {
        const init = declaration.initializer && invokedExpression(declaration.initializer);
        return init !== undefined && ts.isCallExpression(init) && init.arguments.length === 1 &&
          ts.isStringLiteralLike(init.arguments[0]!) && isUnboundRequire(init,checker);
      });
    });
  const isModule = ts.isExternalModule(sourceFile) || /\.(?:mjs|cjs|mts|cts)$/iu.test(input.path) || sourcedCommonJs;
  const sourceHasProcess = sourceText.includes("process");
  const sourceHasJsonNamespace = sourceText.includes("JSON");
  const sourceHasPrototypeApis = sourceText.includes("Object") || sourceText.includes("Reflect");
  const sourceHasReflectiveWrites = /\b(?:assign|defineProperty|defineProperties|setPrototypeOf|freeze|seal|preventExtensions|Reflect)\b/u.test(sourceText);
  const sourceHasJest = sourceText.includes("jest");
  const sourceHasRunnerModules = sourceText.includes("vitest") || sourceText.includes("@jest/globals");
  const processWrites = new Set<string>();
  const processMemberOwner = (owner: string | undefined, name: string): string | undefined => {
    if (owner === "" && ["stdout", "stderr", "version", "versions"].includes(name)) return name + ".";
    return owner === "versions." && name === "node" ? "versions.node." : undefined;
  };
  function processOwner(expression: ts.Expression, depth = 0): string | undefined {
    if (!isModule || depth >= 8) return undefined;
    const base = unwrapExpression(expression);
    if (ts.isIdentifier(base)) {
      const symbol = checker.getSymbolAtLocation(base);
      if (base.text === "process") {
        const lexical = symbol?.declarations?.some(declaration =>
          ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) || ts.isBindingElement(declaration) ||
          ts.isImportClause(declaration) || ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration) ||
          ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration));
        return lexical ? undefined : "";
      }
      const binding = symbol?.valueDeclaration;
      if (binding && ts.isVariableDeclaration(binding) && binding.initializer &&
          ts.isVariableDeclarationList(binding.parent) && (binding.parent.flags & ts.NodeFlags.Const))
        return processOwner(binding.initializer, depth + 1);
      if (binding && ts.isBindingElement(binding) && !binding.initializer && !binding.dotDotDotToken &&
          ts.isObjectBindingPattern(binding.parent) && ts.isVariableDeclaration(binding.parent.parent)) {
        const variable = binding.parent.parent;
        const key = binding.propertyName ?? binding.name;
        if (variable.initializer && ts.isVariableDeclarationList(variable.parent) &&
            (variable.parent.flags & ts.NodeFlags.Const) && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)))
          return processMemberOwner(processOwner(variable.initializer, depth + 1), key.text);
      }
      return undefined;
    }
    const child = memberOf(base);
    if (!child) return undefined;
    if (child.name === "process" && ambientGlobalObject(child.receiver, 0, true)) return "";
    if (["stdout", "stderr", "version", "versions", "node"].includes(child.name)) {
      const owner = processMemberOwner(processOwner(child.receiver, depth + 1), child.name);
      if (owner !== undefined) return owner;
    }
    const receiver = unwrapExpression(child.receiver);
    const init = ts.isIdentifier(receiver) ? constantInitializer(receiver) : receiver;
    if (!init || !ts.isObjectLiteralExpression(init) ||
        init.properties.some(p=>ts.isSpreadAssignment(p) || (p.name && propertyKey(p.name)===undefined))) return undefined;
    const prop = [...init.properties].reverse().find(p => p.name && propertyKey(p.name)===child.name);
    if (prop && ts.isPropertyAssignment(prop)) return processOwner(prop.initializer,depth + 1);
    if (prop && ts.isShorthandPropertyAssignment(prop) && prop.name.text==="process" &&
        checker.getShorthandAssignmentValueSymbol(prop)===undefined) return "";
    return undefined;
  }
  function nodeProcessSite(expression: ts.Expression): CallFact["nodeProcessSite"] {
    if (!isModule) return undefined;
    const method = memberOf(expression);
    if (!method) return undefined;
    const object = unwrapExpression(method.receiver);
    const stream = memberOf(object);
    const root = stream ? unwrapExpression(stream.receiver) : object;
    if (!ts.isIdentifier(root) || root.text !== "process") return undefined;
    if (stream ? !["stdout","stderr"].includes(stream.name) || method.name !== "write" :
      !nodeProcessMethods.has(method.name)) return undefined;
    for (let parent: ts.Node|undefined=expression.parent; parent; parent=parent.parent) {
      if (ts.isWithStatement(parent)) return "modified";
    }
    const name = stream ? stream.name + "." + method.name : method.name;
    if (processWrites.has("*") || processWrites.has(name) ||
        (stream && (processWrites.has(stream.name) || processWrites.has(stream.name + ".*")))) return "modified";
    return checker.getSymbolAtLocation(root) === undefined ? "ambient" : undefined;
  }
  function nodeVersionModified(callee: ts.Expression): boolean {
    const method = memberOf(callee);
    if (!method) return false;
    const owner = processOwner(method.receiver);
    if (owner !== "version." && owner !== "versions.node.") return false;
    if (replacedPrototypeMembers.has("string.*") || replacedPrototypeMembers.has("string." + method.name)) return true;
    if (processWrites.has("*") || processWrites.has(owner.slice(0, -1)) || processWrites.has(owner + "*")) return true;
    return owner === "versions.node." && (processWrites.has("versions") || processWrites.has("versions.*"));
  }
  const replacedStatics = new Set<string>();
  const runtimeWrites = new Map<ts.Symbol, Map<string, ts.Expression[]>>();
  const nonExtensibleValues = new Set<ts.Symbol>();
  let cryptoRandomBytesModified = false;
  let mockFactoryModified = false;
  let vitestMatchersMayChange = false;
  let symbolFactoryMayChange = false;
  let importedPrototypeMayChange = false;
  let prototypeApisMayChange = false;
  const aliasRoots = new Map<ts.Symbol, ts.Symbol>();
  function aliasRoot(symbol: ts.Symbol): ts.Symbol {
    const cached = aliasRoots.get(symbol);
    if (cached) return cached;
    const path = new Set<ts.Symbol>();
    let root = symbol;
    while (!path.has(root)) {
      path.add(root);
      const decl = root.valueDeclaration;
      if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer ||
          !ts.isVariableDeclarationList(decl.parent) || !(decl.parent.flags & ts.NodeFlags.Const)) break;
      const init = unwrapExpression(decl.initializer);
      const next = ts.isIdentifier(init) ? checker.getSymbolAtLocation(init) : undefined;
      if (!next) break;
      root = aliasRoots.get(next) ?? next;
      if (aliasRoots.has(next)) break;
    }
    for (const item of path) aliasRoots.set(item, root);
    return root;
  }
  function importedPrototypeAccess(expression: ts.Expression): boolean {
    if (ts.isPropertyAccessExpression(expression) && expression.name.text !== "prototype") return false;
    const member = memberOf(expression);
    if (member?.name !== "prototype") return false;
    let receiver = unwrapExpression(member.receiver);
    for (let depth = 0; depth < 8; depth += 1) {
      if (ts.isIdentifier(receiver)) {
        const symbol = checker.getSymbolAtLocation(receiver);
        return symbol !== undefined && importedSymbols.has(aliasRoot(symbol));
      }
      const segment = memberOf(receiver);
      if (!segment) return false;
      receiver = unwrapExpression(segment.receiver);
    }
    return false;
  }
  const recordRuntimeWrite = (symbol: ts.Symbol, member: string, site: ts.Expression) => {
    const root = aliasRoot(symbol);
    const key = importedSymbols.get(root);
    const binding = key && packageBindings.get(key);
    if (binding && binding.moduleSpecifier === "vitest" && (binding.importedName === "expect" ||
        binding.importedName === "*" && ["expect", "*"].includes(member))) vitestMatchersMayChange = true;
    if (binding && ["node:crypto", "crypto"].includes(binding.moduleSpecifier) &&
        ["*", "default"].includes(binding.importedName) && (member === "*" || member === "randomBytes"))
      cryptoRandomBytesModified = true;
    if (binding && ["@jest/globals", "vitest"].includes(binding.moduleSpecifier) &&
        ["*", "jest", "vi"].includes(binding.importedName)) mockFactoryModified = true;
    let members = runtimeWrites.get(root);
    if (!members) runtimeWrites.set(root, members = new Map());
    let locations = members.get(member);
    if (!locations) members.set(member, locations = []);
    locations.push(site);
  };
  const staticReplaced = (owner: string, member: string) =>
    replacedStatics.has(owner + "." + member) || replacedStatics.has(owner + ".*");

  function stableResourceBuiltin(expression: ts.Expression, module: string, member: string): boolean {
    if (!isBuiltinMember(expression, module, member)) return false;
    for (const [root, members] of runtimeWrites) {
      const key = importedSymbols.get(root);
      const binding = key === undefined ? undefined : packageBindings.get(key);
      if (binding && [module, "node:" + module].includes(binding.moduleSpecifier) &&
          (members.has("*") || members.has(member) || members.has("__proto__"))) return false;
    }
    const receiver = ts.isPropertyAccessExpression(expression) ? expression.expression : expression;
    const symbol = checker.getSymbolAtLocation(receiver);
    return symbol !== undefined && !writtenBindings.has(symbol);
  }

  const resourceBuiltins = new Set(["fs", "path", "url", "assert", "assert/strict"]);
  const readOnlyFileSystemMethods = new Set(["readFile", "readFileSync", "exists", "existsSync", "stat", "statSync", "readdir", "readdirSync"]);
  function isNodeFileSystem(moduleSpecifier: string): boolean {
    return ["fs", "node:fs", "fs/promises", "node:fs/promises"].includes(moduleSpecifier);
  }
  function constantInitialization(initializer: ts.Expression, use: ts.Identifier): ImportFact["constantSpecifier"] {
    if (initializer.end > use.getStart(sourceFile)) return undefined;
    const statement = initializer.parent.parent.parent;
    if (!ts.isVariableStatement(statement)) return undefined;
    const scope = statement.parent;
    if (!ts.isSourceFile(scope) && !ts.isBlock(scope) && !ts.isCaseClause(scope) && !ts.isDefaultClause(scope)) return undefined;
    let delayed: ts.Node | undefined;
    for (let parent = use.parent; parent !== scope; parent = parent.parent) {
      if (ts.isSourceFile(parent)) return undefined;
      if (ts.isFunctionLike(parent) || ts.isPropertyDeclaration(parent) || ts.isClassStaticBlockDeclaration(parent)) delayed = parent;
    }
    if (!delayed || (!ts.isFunctionDeclaration(delayed) && initializer.end <= delayed.getStart(sourceFile))) return "local";
    // A hoisted function can run before the declaration. Only non-executing
    // declarations and inert initializers may precede the constant in its scope.
    const inert = (declaration: ts.VariableDeclaration): boolean => {
      const value = declaration.initializer && unwrapExpression(declaration.initializer);
      return value === undefined || ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) ||
        value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword ||
        value.kind === ts.SyntaxKind.NullKeyword;
    };
    const ordered = statement.declarationList.declarations.every(item => item.end > initializer.pos || inert(item)) &&
      scope.statements.filter(item => item.end <= statement.pos).every(item =>
        ts.isFunctionDeclaration(item) || ts.isImportDeclaration(item) || ts.isExportDeclaration(item) ||
        (ts.isVariableStatement(item) && item.declarationList.declarations.every(inert)));
    if (!ordered) return undefined;
    return ts.isSourceFile(scope) ? "module-initialization" : "local";
  }
  function constantSpecifier(input: ts.Expression, depth = 0): {
    value: string; binding?: NonNullable<ImportFact["constantSpecifier"]>;
  } | undefined {
    if (depth >= 6) return undefined;
    const expression = unwrapExpression(input);
    if (ts.isStringLiteralLike(expression)) return { value: expression.text };
    if (!ts.isIdentifier(expression)) return undefined;
    const initializer = constantInitializer(expression);
    const binding = initializer && constantInitialization(initializer, expression);
    const specifier = initializer && binding ? constantSpecifier(initializer, depth + 1) : undefined;
    return specifier && binding ? { value: specifier.value,
      binding: specifier.binding === "module-initialization" ? specifier.binding : binding } : undefined;
  }
  function loadsFileSystemWithProcess(call: ts.CallExpression): boolean {
    const callee = invokedExpression(call.expression);
    const member = memberOf(callee);
    if (!isBuiltinMember(callee, "process", "getBuiltinModule") &&
        !(member?.name === "getBuiltinModule" && processOwner(member.receiver) === "")) return false;
    const specifier = call.arguments[0] && constantSpecifier(call.arguments[0]);
    return specifier === undefined || isNodeFileSystem(specifier.value);
  }
  const resourceNamespaceMethods = new Map([
    ["fs", new Set(["readFileSync", "existsSync", "writeFileSync"])],
    ["path", new Set(["dirname", "join", "resolve"])],
    ["url", new Set(["fileURLToPath"])]
  ]);
  const moduleResourceReaders = new Map([
    ["fs", new Set(["readFileSync"])],
    ["path", new Set(["dirname", "join", "resolve"])],
    ["url", new Set(["fileURLToPath"])]
  ]);
  function resourceVariable(symbol: ts.Symbol): ts.VariableDeclaration | undefined {
    // The JavaScript binder can infer members for a require namespace without
    // populating valueDeclaration on its otherwise unambiguous variable.
    const declaration = symbol.valueDeclaration ?? (symbol.declarations?.length === 1 ? symbol.declarations[0] : undefined);
    return declaration && ts.isVariableDeclaration(declaration) ? declaration : undefined;
  }
  function resourceNamespace(value: ts.Expression, depth = 0): string | undefined {
    if (depth >= 8) return undefined;
    const expression = unwrapExpression(value);
    if (ts.isIdentifier(expression)) {
      const binding = getPackageBinding(expression);
      if (binding && (binding.importedName === "*" || binding.importedName === "default")) {
        return binding.moduleSpecifier.replace(/^node:/u, "");
      }
      const symbol = checker.getSymbolAtLocation(expression);
      const declaration = symbol && resourceVariable(symbol);
      const initializer = declaration && ts.isVariableDeclarationList(declaration.parent) &&
        (declaration.parent.flags & ts.NodeFlags.Const) ? declaration.initializer : undefined;
      return initializer && resourceNamespace(initializer, depth + 1);
    }
    if (!ts.isCallExpression(expression)) return undefined;
    const callee = memberOf(invokedExpression(expression.expression));
    if (isKnownRequire(expression) || (callee?.name === "getBuiltinModule" && processOwner(callee.receiver) === "")) {
      const argument = expression.arguments[0];
      return argument && constantSpecifier(argument)?.value.replace(/^node:/u, "");
    }
  }
  let readerNamespaceMutated = false;
  let commonJsParentWrite = false;
  const directCommonJsWrites: Array<NonNullable<TypeScriptFileFacts["commonJsWrites"]>[number]> = [];
  function markCommonJsParentWrite(target: ts.Expression) {
    const parentExports = memberOf(unwrapExpression(target));
    const parent = parentExports?.name === "exports" ? memberOf(unwrapExpression(parentExports.receiver)) : undefined;
    if (parent?.name === "parent" && ts.isIdentifier(parent.receiver) && parent.receiver.text === "module" &&
        checker.resolveName("module", parent.receiver, ts.SymbolFlags.Value, false)?.declarations?.every(d => ts.isIdentifier(d)) !== false)
      commonJsParentWrite = true;
  }
  function commonJsLoadWrite(
    receiver: ts.Expression, member: string
  ): NonNullable<TypeScriptFileFacts["commonJsWrites"]>[number] | undefined {
    const load = unwrapExpression(receiver);
    if (!ts.isCallExpression(load) || !isKnownRequire(load) || !load.arguments[0]) return undefined;
    const moduleSpecifier = constantSpecifier(load.arguments[0])?.value;
    const requireBase = requireBases.get(load);
    return moduleSpecifier ? {moduleSpecifier, member, ...(requireBase === undefined ? {} : {requireBase})} : undefined;
  }
  function recordDirectCommonJsWrite(receiver: ts.Expression, member: string) {
    const write = commonJsLoadWrite(receiver, member);
    if (write !== undefined) directCommonJsWrites.push(write);
  }
  function commonJsWrites(): NonNullable<TypeScriptFileFacts["commonJsWrites"]> {
    const writes = [...directCommonJsWrites];
    for (const [symbol, members] of runtimeWrites) {
      const initializer = resourceVariable(symbol)?.initializer;
      if (!initializer) continue;
      for (const member of members.keys()) {
        const write = commonJsLoadWrite(initializer, member);
        if (write !== undefined) writes.push(write);
      }
    }
    return writes;
  }
  function recordResourceNamespaceWrite(target: ts.Expression, member: string) {
    if (readerNamespaceMutated) return;
    const namespace = resourceNamespace(target);
    const readers = namespace && moduleResourceReaders.get(namespace);
    readerNamespaceMutated = !!readers && (member === "*" || member === "__proto__" || readers.has(member));
  }
  function resourceReadApisMayChange(): boolean {
    if (readerNamespaceMutated) return true;
    for (const [symbol, written] of runtimeWrites) {
      const key = importedSymbols.get(symbol);
      const binding = key === undefined ? undefined : packageBindings.get(key);
      const initializer = resourceVariable(symbol)?.initializer;
      const module = binding?.moduleSpecifier.replace(/^node:/u, "") ?? (initializer && resourceNamespace(initializer));
      const readers = module && moduleResourceReaders.get(module);
      if (readers && (written.has("*") || written.has("__proto__") || [...readers].some(method => written.has(method))))
        return true;
    }
    return false;
  }
  const resourceWrites = new Set<ts.CallExpression>();
  let resourceWriteCanEscape = false;
  let resourceEnvironmentStable: boolean | undefined;
  function canChangeWorkspaceFiles(node: ts.Identifier): boolean {
    const parent = node.parent;
    if (ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent) ||
        (ts.isVariableDeclaration(parent) && parent.name === node)) return false;
    const symbol = checker.getSymbolAtLocation(node);
    const key = symbol && importedSymbols.get(aliasRoot(symbol));
    const binding = key === undefined ? undefined : packageBindings.get(key);
    if (!binding || !isNodeFileSystem(binding.moduleSpecifier)) return false;
    if (!["*", "default"].includes(binding.importedName)) return !readOnlyFileSystemMethods.has(binding.importedName);
    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isIdentifier(parent.name) &&
        ts.isVariableDeclarationList(parent.parent) && (parent.parent.flags & ts.NodeFlags.Const)) return false;
    const member = ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) ? memberOf(parent) : undefined;
    return member?.receiver !== node || !readOnlyFileSystemMethods.has(member.name) ||
      !ts.isCallExpression(parent.parent) || parent.parent.expression !== parent;
  }
  function stableResourceEnvironment(): boolean {
    resourceEnvironmentStable ??= imports.every((fact) =>
      fact.typeOnly || (!fact.dynamic && !fact.commonJs &&
        resourceBuiltins.has(fact.moduleSpecifier.replace(/^node:/u, "")))
    ) && visitBounded(sourceFile, (node) => {
      if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly &&
          (!node.exportClause || ts.isNamespaceExport(node.exportClause) ||
            node.exportClause.elements.some((item) => !item.isTypeOnly))) return "stop";
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = invokedExpression(node.expression);
        if (callee.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(callee) && ["eval", "Function", "require"].includes(callee.text) &&
              checker.getSymbolAtLocation(callee) === undefined)) return "stop";
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const member = memberOf(node);
        if ((member?.name === "getBuiltinModule" && processOwner(member.receiver) === "") ||
            (member === undefined && processOwner(node.expression) === "") ||
            (member && ["eval", "Function"].includes(member.name) &&
              ambientGlobalObject(member.receiver))) return "stop";
      }
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name) &&
          processOwner(node.initializer) === "" && node.name.elements.some((element) => {
            const name = element.propertyName ?? element.name;
            return element.dotDotDotToken !== undefined ||
              ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "getBuiltinModule");
          })) return "stop";
      if (!ts.isIdentifier(node)) return;
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol === undefined && ["eval", "Function", "require"].includes(node.text) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) return "stop";
      if (!symbol || (ts.isVariableDeclaration(node.parent) && node.parent.name === node)) return;
      const root = aliasRoot(symbol);
      const key = importedSymbols.get(root);
      const binding = key === undefined ? undefined : packageBindings.get(key);
      if (!binding) return;
      const module = binding.moduleSpecifier.replace(/^node:/u, "");
      const methods = resourceNamespaceMethods.get(module);
      if (!methods || ts.isImportClause(node.parent) || ts.isImportSpecifier(node.parent) ||
          ts.isNamespaceImport(node.parent)) return;
      if (binding.importedName !== "*" && binding.importedName !== "default") {
        if (module === "fs" && !methods.has(binding.importedName)) return "stop";
        if (module === "fs" && binding.importedName === "writeFileSync") {
          const use = node.parent;
          if (ts.isCallExpression(use) && use.expression === node) resourceWrites.add(use);
          else resourceWriteCanEscape = true;
        }
        return;
      }
      const access = node.parent;
      const member = ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)
        ? memberOf(access)
        : undefined;
      if (member?.receiver === node && methods.has(member.name) &&
          ts.isCallExpression(access.parent) && access.parent.expression === access) {
        if (module === "fs" && member.name === "writeFileSync") resourceWrites.add(access.parent);
        return;
      }
      if (ts.isVariableDeclaration(access) && access.initializer === node &&
          ts.isVariableDeclarationList(access.parent) && (access.parent.flags & ts.NodeFlags.Const)) return;
      return "stop";
    });
    return resourceEnvironmentStable;
  }

  let stableJsonNamespace: boolean | undefined;
  const objectPrototypeApis = new Set(["*", "__proto__", "create", "getPrototypeOf", "setPrototypeOf", "getOwnPropertyDescriptor"]);
  const reflectPrototypeApis = new Set(["*", "__proto__", "construct", "getPrototypeOf", "setPrototypeOf"]);
  function recordJsonNamespaceWrite(target: ts.Expression, member: string): void {
    if (sourceHasJsonNamespace && ambientObject(target, "JSON")) {
      replacedStatics.add("JSON." + (member === "__proto__" ? "*" : member));
    }
  }
  function recordPrototypeApiWrite(target: ts.Expression, member: string): void {
    if (!sourceHasPrototypeApis || prototypeApisMayChange) return;
    if ((objectPrototypeApis.has(member) && ambientObject(target, "Object")) ||
        (reflectPrototypeApis.has(member) && ambientObject(target, "Reflect"))) {
      prototypeApisMayChange = true;
    }
  }
  function ambientObject(value: ts.Expression, name: string, depth = 0): boolean {
    if (depth >= 8) return false;
    const expression = unwrapExpression(value);
    if (ts.isIdentifier(expression)) {
      const symbol = checker.getSymbolAtLocation(expression);
      if (expression.text === name) {
        // JavaScript property assignments and reflective writes can give the
        // checker a synthetic symbol even without a local namespace binding.
        return symbol === undefined || symbol.declarations?.every(declaration =>
          ts.isIdentifier(declaration) && (ts.isCallExpression(declaration.parent)
            ? declaration.parent.arguments[0] === declaration
            : (ts.isPropertyAccessExpression(declaration.parent) || ts.isElementAccessExpression(declaration.parent)) &&
              declaration.parent.expression === declaration)
        ) === true;
      }
      const initializer = constantInitializer(expression);
      return initializer !== undefined && ambientObject(initializer, name, depth + 1);
    }
    const member = memberOf(expression);
    return member?.name === name && ambientGlobalObject(member.receiver);
  }
  function readsWithJsonParse(call: ts.CallExpression): boolean {
    const parent = call.parent;
    const encoding = call.arguments[1];
    if (call.arguments.length > 2 ||
        (encoding !== undefined && (!ts.isStringLiteralLike(encoding) || !/^utf-?8$/iu.test(encoding.text))) ||
        !ts.isCallExpression(parent) || parent.arguments.length !== 1 || parent.arguments[0] !== call ||
        !ts.isPropertyAccessExpression(parent.expression) || parent.expression.name.text !== "parse" ||
        !ts.isIdentifier(parent.expression.expression) || parent.expression.expression.text !== "JSON" ||
        checker.getSymbolAtLocation(parent.expression.expression) !== undefined) return false;
    if (resourceWriteCanEscape) return false;
    if (resourceWrites.size > 0) {
      // A module-level parsed value exists before subsequent module-level file writes.
      const declaration = parent.parent;
      if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== parent ||
          !ts.isVariableDeclarationList(declaration.parent) || !ts.isVariableStatement(declaration.parent.parent) ||
          declaration.parent.parent.parent !== sourceFile ||
          [...resourceWrites].some((write) =>
            !ts.isExpressionStatement(write.parent) || write.parent.parent !== sourceFile ||
            write.getStart(sourceFile) < declaration.parent.parent.end)
        ) return false;
    }
    stableJsonNamespace ??= visitBounded(sourceFile, (node) => {
      if (!ts.isIdentifier(node)) return;
      if (["globalThis", "global", "self", "window"].includes(node.text) &&
          checker.getSymbolAtLocation(node) === undefined) {
        const parent = node.parent;
        if (ts.isTypeOfExpression(parent)) return;
        if (!ts.isPropertyAccessExpression(parent) && !ts.isElementAccessExpression(parent)) return "stop";
        const access = memberOf(parent);
        if (access?.receiver !== node || access.name === "JSON") return "stop";
      }
      if (node.text !== "JSON" || checker.getSymbolAtLocation(node) !== undefined) return;
      const access = node.parent;
      if (ts.isPropertyAccessExpression(access) && access.expression === node &&
          ts.isCallExpression(access.parent) && access.parent.expression === access &&
          ["parse", "stringify"].includes(access.name.text)) return;
      // Assignment, aliasing, reflective access and explicit global lookup can replace the parser.
      return "stop";
    });
    return stableJsonNamespace && !staticReplaced("JSON", "parse");
  }

  function workspaceWasmApiChanges(): TypeScriptFileFacts["workspaceWasmApiChanges"] {
    if (!/\b(?:WebAssembly|URL|globalThis|global|self|window)\b/u.test(sourceFile.text)) return;
    const changes = { runtime: false, url: false };
    const complete = visitBounded(sourceFile, node => {
      if (changes.runtime && changes.url) return "stop";
      if (ts.isTypeNode(node) || ts.isImportDeclaration(node)) return "skip";
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const member = memberOf(node);
        if (member?.name === "URL" && resourceNamespace(member.receiver) === "url" &&
            !(ts.isNewExpression(node.parent) && node.parent.expression === node)) changes.url = true;
      }
      if (!ts.isIdentifier(node)) return;
      if (["globalThis", "global", "window", "self"].includes(node.text) && ambientGlobalObject(node)) return "stop";
      const access = node.parent;
      if (node.text === "WebAssembly") {
        if (!ts.isPropertyAccessExpression(access) || access.expression !== node ||
            !(ts.isNewExpression(access.parent) || ts.isCallExpression(access.parent)) ||
              access.parent.expression !== access) changes.runtime = true;
        return;
      }
      const binding = getPackageBinding(node);
      if ((binding?.importedName === "URL" && ["url", "node:url"].includes(binding.moduleSpecifier)) ||
          (node.text === "URL" && ambientObject(node, "URL"))) {
        if (!(ts.isNewExpression(access) && access.expression === node)) changes.url = true;
      }
    });
    return !complete ? { runtime: true, url: true } : changes.runtime || changes.url ? changes : undefined;
  }
  function wasmUrlPath(expression: ts.Expression): string | undefined {
    const node = invokedExpression(expression);
    if (!ts.isNewExpression(node) || node.arguments?.length !== 2 || !ts.isIdentifier(node.expression)) return;
    const constructor = node.expression;
    if (!stableResourceBuiltin(constructor, "url", "URL") &&
        !(constructor.text === "URL" && checker.getSymbolAtLocation(constructor) === undefined)) return;
    const [literal, base] = node.arguments;
    if (!literal || !base || !ts.isStringLiteralLike(literal) || !importMetaUrl(base)) return;
    // Admit portable relative URL paths with no percent decoding, query or fragment.
    const value = literal.text;
    return /^(?:\.\.?\/)*(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.wasm$/iu.test(value) ? value : undefined;
  }

  function moduleRelativeResourceRead(call: ts.CallExpression): StaticFileReadFact | undefined {
    const site = call.arguments[0];
    if (!site || call.questionDotToken || !stableResourceBuiltin(call.expression, "fs", "readFileSync")) return;
    const url = wasmUrlPath(site);
    const local = url ?? relativeToModule(site, 0, stableResourceBuiltin);
    if (typeof local !== "string" || !/\.(?:json|wasm)$/iu.test(local) || !stableResourceEnvironment()) return;
    const isWasm = /\.wasm$/iu.test(local);
    if (isWasm && url === undefined && relativeToModule(site, 0, stableResourceBuiltin, true) !== local) return;
    const targetPath = path.posix.join(path.posix.dirname(input.path), local);
    if (targetPath === ".." || targetPath.startsWith("../")) return;
    const profileConstraint = extractProfileConstraint(call, checker);
    return {
      targetPath, location: sourceLocation(sourceFile, site), moduleRelative: true,
      ...(isWasm ? { wasm: call.arguments.length === 1 ? "buffer" : "path" } as const : {}),
      ...(!isWasm && readsWithJsonParse(call) ? { parsedJson: true } : {}),
      ...(profileConstraint === undefined ? {} : { profileConstraint })
    };
  }
  const replacedPrototypeMembers = new Set<string>();
  const replacedBinaryConstructors = new Set<string>();
  const binaryInstanceWrites = new Map<ts.NewExpression, Map<string, Set<ts.Expression>>>();
  const binaryAssignments = new Map<ts.Symbol, Map<string, ts.Expression[]>>();
  const pendingBinaryWrites: { target: ts.Expression; key: string }[] = [];
  const hasBinaryConstructors = /\b(?:DataView|globalThis|global|window|self)\b|(?:8|16|32|64)(?:Clamped)?Array\b/u.test(sourceText);
  let hasUnexaminedBinaryWrite = false;
  const arrayPrototypeAliasWrites = new Set<string>();
  let factoryPrototypesMayChange = false;
  const sourceHasFactoryPrototypeSyntax = /\b(?:prototype|__proto__|getPrototypeOf)\b/u.test(sourceText);
  const factoryGlobals = ["Array", "String", "Number", "RegExp", "Object", "Date", "Promise", "parseFloat", "parseInt"];
  const prototypeInspectionMethods = ["getPrototypeOf", "getOwnPropertyDescriptor", "isExtensible"];
  const objectInspectionMethods = ["getOwnPropertyDescriptors", "getOwnPropertyNames",
    "getOwnPropertySymbols", "hasOwn", "isSealed", "isFrozen"];
  const recordFactoryGlobalWrite = (name: string) => {
    if (name === "*" || name === "__proto__" || factoryGlobals.includes(name)) factoryPrototypesMayChange = true;
  };
  const prototypeMemberChanged = (owner: string, name: string) =>
    replacedPrototypeMembers.has(owner + "." + name) || replacedPrototypeMembers.has(owner + ".*");
  const binaryConstructorChanged = (name: string) =>
    hasUnexaminedWrite || hasUnexaminedBinaryWrite || hasDirectEval ||
    replacedBinaryConstructors.has(name) || replacedBinaryConstructors.has("*");
  const runtimeMember = createRuntimeMemberResolver(checker, unwrapExpression, memberOf, (receiver, family, name, binaryConstructor) => {
    if (prototypeMemberChanged(family, name) || (binaryConstructor !== undefined &&
      (prototypeMemberChanged(binaryConstructor, name) || binaryInstanceMemberChanged(receiver, binaryInstance(receiver), name)))) return true;
    if (!ts.isIdentifier(receiver)) return false;
    const symbol = checker.getSymbolAtLocation(receiver);
    const members = symbol && runtimeWrites.get(aliasRoot(symbol));
    return members?.has(name) === true || members?.has("*") === true ||
      ((family === "dataview" || family === "typedarray") && members?.has("__proto__") === true);
  }, staticReplaced, (constructor) => {
    const name = binaryConstructorName(constructor);
    return name === undefined || binaryConstructorChanged(name) ? undefined : name;
  }, (callee) => {
    if (!ts.isIdentifier(callee) || hasDirectEval || hasUnexaminedWrite) return false;
    const symbol = checker.getSymbolAtLocation(callee);
    const declaration = symbol?.valueDeclaration;
    return symbol?.declarations?.length === 1 && declaration !== undefined && !writtenBindings.has(symbol) &&
      (ts.isVariableDeclaration(declaration) && localConstInitializedBeforeUse(declaration, callee) ||
        (ts.isFunctionDeclaration(declaration) &&
        (isModule || !ts.isSourceFile(declaration.parent))));
  }, () => !promiseConstructorModified && !hasDirectEval && !hasUnexaminedWrite);
  const arrayIteratorModified = () =>
    replacedPrototypeMembers.has("array.*") || replacedPrototypeMembers.has("array.[Symbol.iterator]");
  function runtimeIterationModified(callee:ts.Expression): boolean {
    if (!arrayIteratorModified()) return false;
    const target=memberOf(callee);
    const receiver=target && unwrapExpression(target.receiver);
    if (!receiver || !ts.isIdentifier(receiver)) return false;
    const symbol=checker.getSymbolAtLocation(receiver);
    const source=symbol && aliasRoot(symbol).valueDeclaration;
    return source!==undefined && ((ts.isBindingElement(source) && ts.isArrayBindingPattern(source.parent)) ||
      (ts.isVariableDeclaration(source) && ts.isVariableDeclarationList(source.parent) && ts.isForOfStatement(source.parent.parent)));
  }
  function receiverMemberModified(callee:ts.Expression): boolean {
    let member = memberOf(callee);
    const capturesFunction = member?.name === "bind";
    if (capturesFunction &&
        (replacedPrototypeMembers.has("function.bind") || replacedPrototypeMembers.has("function.*"))) return true;
    while (member) {
      const receiver = unwrapExpression(member.receiver);
      if (ts.isIdentifier(receiver)) {
        const symbol = checker.getSymbolAtLocation(receiver);
        const members = symbol && runtimeWrites.get(aliasRoot(symbol));
        if (!members?.has(member.name) && !members?.has("*")) return false;
        if (!capturesFunction || !ts.isCallExpression(callee.parent)) return true;
        let binding: ts.Node = callee.parent;
        while (ts.isParenthesizedExpression(binding.parent) || ts.isAsExpression(binding.parent) ||
            ts.isTypeAssertionExpression(binding.parent) || ts.isNonNullExpression(binding.parent)) binding = binding.parent;
        if (!ts.isVariableDeclaration(binding.parent) || binding.parent.initializer !== binding ||
            !ts.isVariableStatement(binding.parent.parent.parent)) return true;
        const statement = binding.parent.parent.parent;
        // A later unconditional write in the same activation cannot change an already captured callable.
        return [...(members.get(member.name) ?? []), ...(members.get("*") ?? [])].some(write => {
          const later = statementOfWrite(write);
          return later === undefined || later.parent !== statement.parent || later.pos < statement.end;
        });
      }
      member = memberOf(receiver);
    }
    return false;
  }
  function nodeBufferUntrusted(callee: ts.Expression): boolean {
    const member = memberOf(callee);
    if (!member) return false;
    if (replacedPrototypeMembers.has("buffer.*") || replacedPrototypeMembers.has("buffer." + member.name)) return true;
    let receiver = unwrapExpression(member.receiver);
    for (let depth = 0; depth < 8; depth += 1) {
      if (ts.isIdentifier(receiver)) {
        const initial = constantInitializer(receiver);
        if (!initial) return false;
        receiver = unwrapExpression(initial);
        continue;
      }
      if (!ts.isCallExpression(receiver)) return false;
      const factory = invokedExpression(receiver.expression);
      const property = memberOf(factory);
      const binding = ts.isIdentifier(factory) ? getPackageBinding(factory) : undefined;
      if (property?.name === "randomBytes" || binding?.importedName === "randomBytes") {
        const callback = receiver.arguments[1];
        const undefinedCallback = callback && ts.isIdentifier(callback) && callback.text === "undefined" &&
          checker.getSymbolAtLocation(callback) === undefined;
        return (receiver.arguments.length !== 1 && !(receiver.arguments.length === 2 && undefinedCallback)) ||
          ts.isSpreadElement(receiver.arguments[0]!) ||
          cryptoRandomBytesModified || receiverMemberModified(factory);
      }
      if (!property || !["slice", "subarray"].includes(property.name)) return false;
      if (receiverMemberModified(factory)) return true;
      receiver = unwrapExpression(property.receiver);
    }
    return false;
  }
  const callbackInitializers = new Set<ts.VariableDeclaration>();
  const prototypeMethods = new Map<ts.Node, ts.Expression>();
  const prototypeWrites = new Map<ts.Symbol, Array<{
    readonly target: ts.Expression;
    readonly name: string | undefined;
    readonly implementation: ts.ArrowFunction | ts.FunctionExpression | undefined;
  }>>();
  const recordPrototypeWrite = (target: ts.PropertyAccessExpression | ts.ElementAccessExpression): void => {
    if ((ts.isPropertyAccessExpression(target.parent) || ts.isElementAccessExpression(target.parent)) &&
        target.parent.expression === target) return;
    const member = memberOf(target);
    const base = memberOf(target.expression);
    const prototype = base?.name === "prototype" ? base : member?.name === "prototype" ? member : undefined;
    const constructor = prototype === undefined ? undefined : unwrapExpression(prototype.receiver);
    if (constructor === undefined || !ts.isIdentifier(constructor)) return;
    const binding = checker.getSymbolAtLocation(constructor);
    const declaration = binding?.valueDeclaration;
    if (binding === undefined || declaration === undefined || declaration.getSourceFile() !== sourceFile ||
        !ts.isFunctionDeclaration(declaration)) return;
    const name = prototype === member || member?.name === "__proto__" ? undefined : member?.name;
    const assignment = target.parent;
    const initializer = ts.isBinaryExpression(assignment) && assignment.left === target &&
        assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken ? unwrapExpression(assignment.right) : undefined;
    const implementation = initializer !== undefined && (ts.isArrowFunction(initializer) ||
      ts.isFunctionExpression(initializer)) ? initializer : undefined;
    const writes = prototypeWrites.get(binding) ?? [];
    writes.push({ target, name, implementation });
    prototypeWrites.set(binding, writes);
  };
  let hasUnexaminedWrite = false;
  let promiseConstructorModified = false;
  let hasDirectEval = false;
  const modifiedJestGlobals = new Set<string>();
  const markJestGlobalWrite = (name: string) => {
    if (name === "*" || name === "jest" || jestCallableGlobals.has(name)) modifiedJestGlobals.add(name);
  };
  const hasPromise = sourceText.includes("Promise");
  const hasEval = sourceText.includes("eval");
  const statementOfWrite = (target: ts.Expression): ts.ExpressionStatement | undefined => {
    const assignment = target.parent;
    return ts.isBinaryExpression(assignment) && assignment.left === target &&
      assignment.parent && ts.isExpressionStatement(assignment.parent) ? assignment.parent : undefined;
  };
  function ambientGlobalObject(value: ts.Expression, depth = 0, nodeOnly = false): boolean {
    const identifier = unwrapExpression(value);
    if (depth >= 8 || !ts.isIdentifier(identifier)) return false;
    if (identifier.text === "globalThis" || identifier.text === "global" ||
        (!nodeOnly && (identifier.text === "window" || identifier.text === "self"))) {
      const symbol = checker.getSymbolAtLocation(identifier);
      if (!symbol?.declarations?.length) return true;
      if (identifier.text === "globalThis" && (symbol.flags & ts.SymbolFlags.Transient) &&
          symbol.declarations.every(declaration => ts.isIdentifier(declaration) && declaration.text === "globalThis"))
        return true;
    }
    const initializer = constantInitializer(identifier);
    return initializer !== undefined && ambientGlobalObject(initializer, depth + 1, nodeOnly);
  }
  function binaryConstructorName(value: ts.Expression, depth = 0): string | undefined {
    if (depth >= 8) return undefined;
    const candidate = unwrapExpression(value);
    if (ts.isIdentifier(candidate)) {
      const binding = checker.getSymbolAtLocation(candidate);
      if (binaryRuntimeFamily(candidate.text)) {
        if (binding === undefined) return candidate.text;
        // JavaScript global writes can themselves be TypeScript declarations.
        // Identify a known overwritten global without absorbing a lexical shadow.
        if (replacedBinaryConstructors.has(candidate.text) && binding.declarations?.every(declaration =>
          ts.isCallExpression(declaration) || ts.isPropertyAccessExpression(declaration) ||
          ts.isElementAccessExpression(declaration))) return candidate.text;
      }
      const initializer = constantInitializer(candidate);
      return initializer && binaryConstructorName(initializer, depth + 1);
    }
    const member = memberOf(candidate);
    return member !== undefined && binaryRuntimeFamily(member.name) && ambientGlobalObject(member.receiver)
      ? member.name : undefined;
  }
  function markBinaryConstructorWrite(name: string) {
    if (name === "*" || binaryRuntimeFamily(name)) replacedBinaryConstructors.add(name);
  }
  function binaryVariableInitializer(expression: ts.Identifier): ts.Expression | undefined {
    const symbol = bindingAt(checker, expression);
    const decl = symbol?.valueDeclaration;
    // TypeScript can append the identifier it used for an expando assignment.
    // A second real declaration would give the binding another value origin.
    return decl && ts.isVariableDeclaration(decl) &&
      symbol?.declarations?.every(item => item === decl || (ts.isIdentifier(item) && item.text === expression.text))
      ? decl.initializer : undefined;
  }
  function binaryValueOrigin(value: ts.Expression, depth = 0): ts.Expression {
    const expression = unwrapExpression(value);
    if (depth >= 8) return expression;
    if (ts.isIdentifier(expression)) {
      const initializer = binaryVariableInitializer(expression);
      if (initializer !== undefined) return binaryValueOrigin(initializer, depth + 1);
    }
    const member = memberOf(expression);
    if (member !== undefined) {
      const receiver = binaryValueOrigin(member.receiver, depth + 1);
      const initializer = ts.isObjectLiteralExpression(receiver) ? objectMember(receiver, member.name) : undefined;
      if (initializer !== undefined) return binaryValueOrigin(initializer, depth + 1);
    }
    return expression;
  }
  function binaryInstance(value: ts.Expression): ts.NewExpression | undefined {
    const origin = binaryValueOrigin(value);
    return ts.isNewExpression(origin) && binaryConstructorName(origin.expression) !== undefined ? origin : undefined;
  }
  function binaryInstanceMemberChanged(receiver: ts.Expression, instance: ts.NewExpression | undefined, key: string): boolean {
    const writes = instance && binaryInstanceWrites.get(instance);
    if (writes === undefined || instance === undefined) return false;
    const owner = (node: ts.Node) => {
      let scope = node.parent;
      while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
      return scope;
    };
    const activation = owner(receiver);
    const orderedApart = (first: ts.Expression, second: ts.Expression) => {
      for (let statement: ts.Node = first; statement.parent; statement = statement.parent) {
        const container = statement.parent;
        if ((ts.isBlock(container) || ts.isSourceFile(container) || ts.isCaseBlock(container) ||
            ts.isCaseClause(container) || ts.isDefaultClause(container)) && second.end <= container.end &&
            statement.end <= second.pos) return true;
        if (container === activation) break;
      }
      return false;
    };
    const earlierWrite = (write: ts.Expression) => {
      if (owner(write) !== activation || owner(instance) !== activation) return true;
      // A later write within the same loop may reach a use on a subsequent
      // iteration when the allocation is outside that loop.
      for (let scope = receiver.parent; scope !== activation && scope; scope = scope.parent) {
        if (write.pos < scope.pos || write.end > scope.end) continue;
        // Case tests can execute before a body that precedes them in the file.
        if (ts.isSwitchStatement(scope) && scope.caseBlock.clauses.some(clause =>
          ts.isCaseClause(clause) && [write, receiver].some(site =>
            site.pos >= clause.expression.pos && site.end <= clause.expression.end))) return true;
        if (ts.isIterationStatement(scope, true) &&
            (instance.pos < scope.statement.pos || instance.end > scope.statement.end)) return true;
      }
      // Separate statements are necessary. Computed class keys and default
      // destructuring values can be evaluated out of their written order.
      return !(orderedApart(receiver, write) ||
        (orderedApart(write, instance) && orderedApart(instance, receiver)));
    };
    return [...(writes.get(key) ?? []), ...(writes.get("*") ?? [])].some(earlierWrite);
  }
  function binaryRuntimeUntrusted(callee: ts.Expression, constructing = false): boolean {
    if (constructing) {
      const name = binaryConstructorName(callee);
      return name !== undefined && binaryConstructorChanged(name);
    }
    const member = memberOf(callee);
    if (member === undefined) return false;
    const instance = binaryInstance(member.receiver);
    const name = instance && binaryConstructorName(instance.expression);
    const family = name === undefined ? undefined : binaryRuntimeFamily(name);
    return name !== undefined && family !== undefined && (binaryConstructorChanged(name) ||
      prototypeMemberChanged(family, member.name) || prototypeMemberChanged(name, member.name) ||
      binaryInstanceMemberChanged(member.receiver, instance, member.name));
  }
  function recordBinaryInstanceWrite(target: ts.Expression, key: string) {
    if (hasBinaryConstructors) pendingBinaryWrites.push({ target, key: key === "__proto__" ? "*" : key });
  }
  function binaryAssignmentTarget(value: ts.Expression) {
    let receiver = unwrapExpression(value);
    const keys: string[] = [];
    while (keys.length < 8) {
      if (ts.isIdentifier(receiver)) {
        const symbol = bindingAt(checker, receiver);
        return symbol && { symbol, key: JSON.stringify(keys) };
      }
      const member = memberOf(receiver);
      if (member === undefined) break;
      keys.unshift(member.name);
      receiver = unwrapExpression(member.receiver);
    }
    return undefined;
  }
  function recordBinaryAssignment(node: ts.BinaryExpression) {
    const target = binaryAssignmentTarget(node.left);
    if (target === undefined) return;
    const assignments = binaryAssignments.get(target.symbol) ?? new Map<string, ts.Expression[]>();
    const values = assignments.get(target.key) ?? [];
    values.push(node.right);
    assignments.set(target.key, values);
    binaryAssignments.set(target.symbol, assignments);
  }
  function resolvePendingBinaryWrites() {
    for (const { target, key } of pendingBinaryWrites) {
      const pending = [target];
      const visited = new Set<ts.Expression>();
      while (pending.length > 0 && visited.size < 128) {
        const use = unwrapExpression(pending.pop()!);
        if (visited.has(use)) continue;
        visited.add(use);
        const origin = binaryInstance(use);
        if (origin !== undefined) {
          const writes = binaryInstanceWrites.get(origin) ?? new Map<string, Set<ts.Expression>>();
          const sites = writes.get(key) ?? new Set<ts.Expression>();
          sites.add(target);
          writes.set(key, sites);
          binaryInstanceWrites.set(origin, writes);
        }
        const assignment = binaryAssignmentTarget(use);
        const later = assignment && binaryAssignments.get(assignment.symbol)?.get(assignment.key);
        if (later !== undefined) for (const value of later) pending.push(value);
        const initializer = ts.isIdentifier(use) ? binaryVariableInitializer(use) : undefined;
        if (initializer !== undefined) pending.push(initializer);
        if (ts.isConditionalExpression(use)) pending.push(use.whenTrue, use.whenFalse);
      }
      if (pending.length > 0) hasUnexaminedBinaryWrite = true;
    }
  }
  function prototypeInput(value: ts.Expression): ts.Expression | undefined {
    if (!ts.isCallExpression(value) || value.arguments.length !== 1) return undefined;
    const method = memberOf(value.expression);
    const receiver = method && unwrapExpression(method.receiver);
    return method?.name === "getPrototypeOf" && receiver !== undefined && ts.isIdentifier(receiver) &&
      (receiver.text === "Object" || receiver.text === "Reflect") && checker.getSymbolAtLocation(receiver) === undefined
      ? value.arguments[0] : undefined;
  }
  function binaryPrototypeOwner(value: ts.Expression, depth = 0): string | undefined {
    if (depth >= 8) return undefined;
    const candidate = unwrapExpression(value);
    const member = memberOf(candidate);
    if (member?.name === "prototype") {
      const constructor = unwrapExpression(member.receiver);
      const name = binaryConstructorName(constructor);
      if (name !== undefined) return name;
      // Object.getPrototypeOf(Uint8Array).prototype is the shared TypedArray prototype.
      const parentOf = prototypeInput(constructor);
      const child = parentOf && binaryConstructorName(parentOf);
      return child !== undefined && binaryRuntimeFamily(child) === "typedarray" ? "typedarray" : undefined;
    }
    if (ts.isIdentifier(candidate)) {
      const initializer = constantInitializer(candidate);
      return initializer && binaryPrototypeOwner(initializer, depth + 1);
    }
    const parentOf = prototypeInput(candidate);
    if (parentOf === undefined) return undefined;
    const instance = binaryInstance(parentOf);
    if (instance !== undefined) return binaryConstructorName(instance.expression);
    const owner = binaryPrototypeOwner(parentOf, depth + 1);
    return owner !== undefined && binaryRuntimeFamily(owner) === "typedarray" ? "typedarray" : undefined;
  }
  function numericPropertyIndex(expression: ts.Expression): boolean {
    const value = unwrapExpression(expression);
    if (ts.isNumericLiteral(value) || ts.isBigIntLiteral(value)) return true;
    if (ts.isPostfixUnaryExpression(value)) return true;
    if (ts.isPrefixUnaryExpression(value))
      return [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.TildeToken,
        ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(value.operator);
    return ts.isBinaryExpression(value) && [
      ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken, ts.SyntaxKind.AsteriskAsteriskToken,
      ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AmpersandToken,
      ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken, ts.SyntaxKind.LessThanLessThanToken,
      ts.SyntaxKind.GreaterThanGreaterThanToken, ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken
    ].includes(value.operatorToken.kind);
  }
  function arrayPrototypeAlias(value: ts.Expression, depth = 0): boolean {
    if (depth >= 8) return false;
    const expression = unwrapExpression(value);
    const property = memberOf(expression);
    if (property?.name === "prototype") {
      const owner = unwrapExpression(property.receiver);
      const global = memberOf(owner);
      if ((ts.isIdentifier(owner) && owner.text === "Array" && checker.getSymbolAtLocation(owner) === undefined) ||
          (global?.name === "Array" && ambientGlobalObject(global.receiver))) return true;
    }
    if (ts.isIdentifier(expression)) {
      const initializer = constantInitializer(expression);
      return initializer !== undefined && arrayPrototypeAlias(initializer, depth + 1);
    }
    if (!ts.isCallExpression(expression) || !expression.arguments[0] ||
        !ts.isArrayLiteralExpression(expression.arguments[0])) return false;
    const call = memberOf(expression.expression);
    return call?.name === "getPrototypeOf" && ts.isIdentifier(call.receiver) &&
      ["Object", "Reflect"].includes(call.receiver.text) && checker.getSymbolAtLocation(call.receiver) === undefined;
  }
  function ambientJestObject(value: ts.Expression, depth = 0): boolean {
    if (depth >= 8) return false;
    const identifier = unwrapExpression(value);
    if (!ts.isIdentifier(identifier)) return false;
    if (identifier.text === "jest" && checker.getSymbolAtLocation(identifier) === undefined) return true;
    const initializer = constantInitializer(identifier);
    return initializer !== undefined && ambientJestObject(initializer, depth + 1);
  }
  const recordArrayPrototypeAliasWrite = (target: ts.Expression, member: string | undefined) => {
    if (arrayPrototypeAlias(target)) arrayPrototypeAliasWrites.add(member ?? "*");
  };
  function isNodeBufferConstructor(expression: ts.Expression, depth = 0): boolean {
    if (depth >= 8) return false;
    const node = unwrapExpression(expression);
    if (ts.isIdentifier(node)) {
      const binding = getPackageBinding(node);
      if (binding && ["node:buffer", "buffer"].includes(binding.moduleSpecifier) && binding.importedName === "Buffer")
        return true;
      if (node.text === "Buffer" && checker.getSymbolAtLocation(node) === undefined) return true;
      const initializer = constantInitializer(node);
      return initializer !== undefined && isNodeBufferConstructor(initializer, depth + 1);
    }
    const member = memberOf(node);
    if (member?.name !== "Buffer") return false;
    if (ambientGlobalObject(member.receiver)) return true;
    const owner = unwrapExpression(member.receiver);
    const binding = ts.isIdentifier(owner) ? getPackageBinding(owner) : undefined;
    return !!binding && ["node:buffer", "buffer"].includes(binding.moduleSpecifier) && ["*", "default"].includes(binding.importedName);
  }
  function stringConstructor(value: ts.Expression, depth = 0): boolean {
    if (depth >= 8) return false;
    const expression = unwrapExpression(value);
    if (ts.isIdentifier(expression)) {
      if (expression.text === "String" && checker.getSymbolAtLocation(expression) === undefined) return true;
      const initializer = constantInitializer(expression);
      return initializer !== undefined && stringConstructor(initializer, depth + 1);
    }
    const property = memberOf(expression);
    return property?.name === "String" && ambientGlobalObject(property.receiver);
  }
  function stringPrototype(value: ts.Expression, depth = 0): boolean {
    if (depth >= 8) return false;
    const expression = unwrapExpression(value);
    const property = memberOf(expression);
    if (property?.name === "prototype" && stringConstructor(property.receiver)) return true;
    if (ts.isIdentifier(expression)) {
      const initializer = constantInitializer(expression);
      return initializer !== undefined && stringPrototype(initializer, depth + 1);
    }
    const prototypeOf = prototypeInput(expression);
    if (!prototypeOf) return false;
    const input = unwrapExpression(prototypeOf);
    return ts.isStringLiteralLike(input) ||
      (ts.isNewExpression(input) && stringConstructor(input.expression));
  }
  function factoryPrototypeTarget(value: ts.Expression, depth = 0, instance = false): boolean {
    if (depth >= 8) return false;
    const source = unwrapExpression(value);
    if (instance && (ts.isArrayLiteralExpression(source) || ts.isObjectLiteralExpression(source) ||
        ts.isRegularExpressionLiteral(source) || ts.isStringLiteralLike(source) || ts.isNumericLiteral(source) ||
        ts.isNewExpression(source) && factoryGlobals.some(name => ambientObject(source.expression, name)))) return true;
    const member = memberOf(source);
    if (member?.name === "prototype") return factoryGlobals.some(name => ambientObject(member.receiver, name));
    if (member?.name === "__proto__") return factoryPrototypeTarget(member.receiver, depth + 1, true);
    if (ts.isIdentifier(source)) {
      const declaration = checker.getSymbolAtLocation(source)?.valueDeclaration;
      return declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined &&
        factoryPrototypeTarget(declaration.initializer, depth + 1, instance);
    }
    if (!ts.isCallExpression(source)) return false;
    const callee = invokedExpression(source.expression);
    const resolved = ts.isIdentifier(callee) ? constantInitializer(callee) ?? callee : callee;
    const reader = memberOf(unwrapExpression(resolved));
    const argument = source.arguments[0];
    return argument !== undefined && reader?.name === "getPrototypeOf" &&
      (ambientObject(reader.receiver, "Object") || ambientObject(reader.receiver, "Reflect")) &&
      factoryPrototypeTarget(argument, depth + 1, true);
  }
  function passesFactoryPrototype(call: ts.CallExpression | ts.NewExpression): boolean {
    const reader = memberOf(invokedExpression(call.expression));
    const inspection = ts.isCallExpression(call) && reader !== undefined &&
      ((prototypeInspectionMethods.includes(reader.name) && ambientObject(reader.receiver, "Reflect")) ||
        ((prototypeInspectionMethods.includes(reader.name) || objectInspectionMethods.includes(reader.name)) &&
          ambientObject(reader.receiver, "Object")));
    return (call.arguments ?? []).some((argument, index) =>
      !(inspection && index === 0) && factoryPrototypeTarget(argument));
  }
  function recordPrototypeMemberWrite(target: ts.Expression, name: string): void {
    recordResourceNamespaceWrite(target, name);
    if (!factoryPrototypesMayChange && factoryPrototypeTarget(target)) factoryPrototypesMayChange = true;
    if (!factoryPrototypesMayChange &&
        (((name === "*" || prototypeInspectionMethods.includes(name)) && ambientObject(target, "Reflect")) ||
          ((name === "*" || prototypeInspectionMethods.includes(name) || objectInspectionMethods.includes(name)) &&
            ambientObject(target, "Object")))) factoryPrototypesMayChange = true;
    if (stringPrototype(target)) {
      replacedPrototypeMembers.add("string." + (name === "__proto__" ? "*" : name));
      return;
    }
    const binary = binaryPrototypeOwner(target);
    if (binary !== undefined) {
      replacedPrototypeMembers.add(binary + "." + (name === "__proto__" ? "*" : name));
      return;
    }
    const prototype = memberOf(unwrapExpression(target));
    if (prototype?.name !== "prototype") return;
    if (ts.isIdentifier(prototype.receiver) && checker.getSymbolAtLocation(prototype.receiver) === undefined)
      replacedPrototypeMembers.add(prototype.receiver.text.toLowerCase() + "." + (name === "__proto__" ? "*" : name));
    else if (isNodeBufferConstructor(prototype.receiver)) replacedPrototypeMembers.add("buffer." + name);
  }
  function testRunnerObject(value: ts.Expression, depth = 0): "jest" | "vitest" | undefined {
    if (depth >= 8) return undefined;
    const expression = unwrapExpression(value);
    const member = memberOf(expression);
    const root = member ? unwrapExpression(member.receiver) : expression;
    if (!ts.isIdentifier(root)) return undefined;
    const binding = getPackageBinding(root);
    const api = member ? binding?.importedName === "*" ? member.name : undefined : binding?.importedName;
    if (binding?.moduleSpecifier === "vitest" && api === "vi") return "vitest";
    if (binding?.moduleSpecifier === "@jest/globals" && api === "jest") return "jest";
    if (member) return undefined;
    if (root.text === "jest" && checker.getSymbolAtLocation(root) === undefined) return "jest";
    const initializer = constantInitializer(root);
    return initializer === undefined ? undefined : testRunnerObject(initializer, depth + 1);
  }
  function vitestExpectBinding(value: ts.Expression, depth = 0): ReturnType<typeof getPackageBinding> {
    if (depth >= 8) return undefined;
    const expression = unwrapExpression(value);
    const member = memberOf(expression);
    const root = member ? unwrapExpression(member.receiver) : expression;
    if (!ts.isIdentifier(root)) return undefined;
    const binding = getPackageBinding(root);
    if (binding?.moduleSpecifier === "vitest" && (member ? member.name === "expect" &&
        binding.importedName === "*" : binding.importedName === "expect")) return binding;
    const initializer = !member && constantInitializer(root);
    return initializer ? vitestExpectBinding(initializer, depth + 1) : undefined;
  }

  function vitestMatcherTarget(member: ReturnType<typeof staticMember>): ReferenceTarget | undefined {
    if (!member || !builtinVitestMatchers.has(member.name)) return undefined;
    let receiver = unwrapExpression(member.receiver);
    const negation = memberOf(receiver);
    if (negation?.name === "not") receiver = unwrapExpression(negation.receiver);
    const promise = memberOf(receiver);
    if (promise && (promise.name === "resolves" || promise.name === "rejects")) receiver = unwrapExpression(promise.receiver);
    if (!ts.isCallExpression(receiver)) return undefined;
    const binding = vitestExpectBinding(receiver.expression);
    return binding && { calleeName: member.name, bindingKey: binding.key, externalCallPackage: "vitest" };
  }
  function recordMockSpy(call: ts.CallExpression): void {
    const method = memberOf(invokedExpression(call.expression));
    const target = call.arguments[0];
    if (method?.name !== "spyOn" || !target || !testRunnerObject(method.receiver)) return;
    const selector = call.arguments[1];
    const key = selector ? constantMemberKey(selector) ?? "*" : "*";
    if (testRunnerObject(target)) mockFactoryModified = true;
    recordArrayPrototypeAliasWrite(target, key);
    recordPrototypeMemberWrite(target, key);
    recordBinaryInstanceWrite(target, key);
    recordJsonNamespaceWrite(target, key);
    recordPrototypeApiWrite(target, key);
    const root = unwrapExpression(target);
    const symbol = ts.isIdentifier(root) ? checker.getSymbolAtLocation(root) : undefined;
    if (symbol) recordRuntimeWrite(symbol, key, call);
    const process = processOwner(root);
    if (process !== undefined) processWrites.add(process + key);
  }
  const recordWrite = (target: ts.Expression, depth = 0): void => {
    if (depth >= 32) {
      hasUnexaminedWrite = true;
      return;
    }
    const value = unwrapExpression(target);
    if (ts.isIdentifier(value)) {
      if (hasPromise && value.text === "Promise" && checker.getSymbolAtLocation(value) === undefined)
        promiseConstructorModified = true;
      if (value.text === "process" && ts.isBinaryExpression(value.parent) && value.parent.left === value &&
          processOwner(value) === "") processWrites.add("*");
      const binding = getPackageBinding(value);
      if (binding?.moduleSpecifier === "vitest" && ["expect", "*"].includes(binding.importedName)) vitestMatchersMayChange = true;
      if (binding && ["node:crypto", "crypto"].includes(binding.moduleSpecifier) &&
          ["*", "default", "randomBytes"].includes(binding.importedName)) cryptoRandomBytesModified = true;
      if (binding && ["@jest/globals", "vitest"].includes(binding.moduleSpecifier) &&
          ["*", "jest", "vi"].includes(binding.importedName)) mockFactoryModified = true;
      const symbol = checker.getSymbolAtLocation(value);
      if (value.text === "Symbol" && (symbol === undefined || symbol.declarations?.every(ts.isIdentifier)))
        symbolFactoryMayChange = true;
      if ((value.text === "Object" || value.text === "Reflect") && ambientObject(value, value.text)) prototypeApisMayChange = true;
      if (symbol !== undefined) writtenBindings.add(symbol);
      else {
        recordFactoryGlobalWrite(value.text);
        markJestGlobalWrite(value.text);
        markBinaryConstructorWrite(value.text);
      }
    } else if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      recordPrototypeWrite(value);
      const base = unwrapExpression(value.expression);
      markCommonJsParentWrite(value);
      markCommonJsParentWrite(base);
      const member = memberOf(value);
      recordDirectCommonJsWrite(base, member?.name ?? "*");
      const numericIndex = ts.isElementAccessExpression(value) && numericPropertyIndex(value.argumentExpression);
      if (!numericIndex) {
        recordJsonNamespaceWrite(base, member?.name ?? "*");
        recordPrototypeApiWrite(base, member?.name ?? "*");
      }
      recordArrayPrototypeAliasWrite(base, member?.name);
      if (!numericIndex) recordBinaryInstanceWrite(base, member?.name ?? "*");
      if (!mockFactoryModified && sourceHasJest && ambientJestObject(base)) mockFactoryModified = true;
      const globalWrite = ambientGlobalObject(base);
      if (globalWrite) {
        if (!numericIndex) recordFactoryGlobalWrite(member?.name ?? "*");
        markJestGlobalWrite(member?.name ?? "*");
        if (!numericIndex) markBinaryConstructorWrite(member?.name === "__proto__" ? "*" : member?.name ?? "*");
        if (!numericIndex && (member === undefined || member.name === "JSON")) replacedStatics.add("JSON.*");
        if (!numericIndex && (member === undefined || member.name === "Symbol")) symbolFactoryMayChange = true;
        if (!numericIndex && (member === undefined || member.name === "Object" || member.name === "Reflect"))
          prototypeApisMayChange = true;
      }
      if (sourceHasProcess && globalWrite && ambientGlobalObject(base, 0, true) &&
          ((!member && !numericIndex) || member?.name === "process")) processWrites.add("*");
      if (hasPromise && globalWrite && (member === undefined || member.name === "Promise"))
        promiseConstructorModified = true;
      if (isModule && sourceHasProcess) {
        const owner = processOwner(base);
        if (owner !== undefined) processWrites.add(owner + (member?.name ?? "*"));
      }
      recordPrototypeMemberWrite(base, member?.name ?? "*");
      const symbol = ts.isIdentifier(base) ? checker.getSymbolAtLocation(base) : undefined;
      if (ts.isIdentifier(base) && symbol === undefined && intrinsicStaticMethods.has(base.text)) {
        replacedStatics.add(base.text + "." + (member?.name ?? "*"));
      }
      if (symbol && !numericIndex) {
        recordRuntimeWrite(symbol, member?.name ?? "*", value);
      }
      if (symbol !== undefined && member !== undefined) {
        const members = writtenMembers.get(symbol) ?? new Set<string>();
        members.add(member.name);
        writtenMembers.set(symbol, members);
      } else {
        recordWrite(base, depth + 1);
      }
    } else if (ts.isSpreadElement(value)) {
      recordWrite(value.expression, depth + 1);
    } else if (ts.isArrayLiteralExpression(value)) {
      for (const element of value.elements) recordWrite(element, depth + 1);
    } else if (ts.isObjectLiteralExpression(value)) {
      for (const property of value.properties) {
        if (ts.isPropertyAssignment(property)) recordWrite(property.initializer, depth + 1);
        else if (ts.isSpreadAssignment(property)) recordWrite(property.expression, depth + 1);
        else if (ts.isShorthandPropertyAssignment(property)) {
          const symbol = checker.getShorthandAssignmentValueSymbol(property);
          if (symbol !== undefined) writtenBindings.add(symbol);
        }
      }
    } else if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      recordWrite(value.left, depth + 1);
    }
  };
  function recordReflectiveWrite(call: ts.CallExpression) {
    const mutation=memberOf(invokedExpression(call.expression));
    const target=call.arguments[0];
    if (!mutation || !target || !ts.isIdentifier(mutation.receiver) ||
        checker.getSymbolAtLocation(mutation.receiver) !== undefined) return;
    const builtin=mutation.receiver.text, method=mutation.name;
    if ((builtin === "Object" && ["freeze", "seal", "preventExtensions"].includes(method)) ||
        (builtin === "Reflect" && method === "preventExtensions")) {
      const receiver = unwrapExpression(target);
      const symbol = ts.isIdentifier(receiver) ? bindingAt(checker, receiver) : undefined;
      if (symbol) nonExtensibleValues.add(aliasRoot(symbol));
      return;
    }
    const keyed=builtin==="Object" && method==="defineProperty" ||
      builtin==="Reflect" && ["defineProperty","set","deleteProperty"].includes(method);
    const object=builtin==="Object" && ["assign","defineProperties","setPrototypeOf"].includes(method) ||
      builtin==="Reflect" && method==="setPrototypeOf";
    if (!keyed && !object) return;
    const selector=call.arguments[1];
    const key=keyed && selector && ts.isStringLiteralLike(selector) ? selector.text : "*";
    recordArrayPrototypeAliasWrite(target, key);
    recordBinaryInstanceWrite(target, key);
    recordJsonNamespaceWrite(target, key);
    recordPrototypeApiWrite(target, key);
    if (!mockFactoryModified && sourceHasJest && ambientJestObject(target)) mockFactoryModified = true;
    const globalWrite = ambientGlobalObject(target);
    if (globalWrite) {
      const nodeGlobal = sourceHasProcess && ambientGlobalObject(target, 0, true);
      const markGlobalObjectWrite = (name: string) => {
        recordFactoryGlobalWrite(name);
        markJestGlobalWrite(name);
        markBinaryConstructorWrite(name);
        if (name === "*" || name === "JSON") replacedStatics.add("JSON.*");
        if (name === "*" || name === "Symbol") symbolFactoryMayChange = true;
        if (name === "*" || name === "Object" || name === "Reflect") prototypeApisMayChange = true;
        if (nodeGlobal && (name === "*" || name === "process")) processWrites.add("*");
      };
      if (builtin === "Object" && (method === "assign" || method === "defineProperties")) {
        const operands = method === "assign" ? call.arguments.slice(1) : call.arguments.slice(1, 2);
        for (const operand of operands) {
          const source = unwrapExpression(operand);
          if (!ts.isObjectLiteralExpression(source)) {
            markGlobalObjectWrite("*");
            break;
          }
          for (const field of source.properties) {
            const name = field.name && propertyKey(field.name);
          markGlobalObjectWrite(name === "__proto__" ? "*" : name ?? "*");
          }
        }
      } else markGlobalObjectWrite(key);
    }
    if (hasPromise && (key === "*" || key === "Promise") && globalWrite) promiseConstructorModified = true;
    const owner=processOwner(target);
    if (owner!==undefined) processWrites.add(owner+key);
    const receiver=unwrapExpression(target);
    markCommonJsParentWrite(receiver);
    recordDirectCommonJsWrite(receiver, key);
    const property=memberOf(receiver);
    const identifier=property ? unwrapExpression(property.receiver) : receiver;
    // A mutation of a member's contents is not a reassignment of that
    // member. Record it only as a guard on type-derived receiver claims.
    if (property?.name!=="prototype" && ts.isIdentifier(identifier)) {
      const symbol=checker.getSymbolAtLocation(identifier);
      if (symbol) recordRuntimeWrite(symbol, property?.name ?? key, call);
    }
    recordPrototypeMemberWrite(receiver, key);
  }
  interface ObjectMemberDeclaration {
    readonly name: string;
    readonly property: ts.ObjectLiteralElementLike;
    readonly children?: readonly ObjectMemberDeclaration[];
    readonly referenceOnly?: true;
  }

  function frozenObjectLiteral(value: ts.Expression): ts.ObjectLiteralExpression | undefined {
    if (!ts.isCallExpression(value) || value.questionDotToken || value.arguments.length !== 1) return undefined;
    const member = memberOf(unwrapExpression(value.expression));
    const owner = member && unwrapExpression(member.receiver);
    if (member?.name !== "freeze" || !owner || !ts.isIdentifier(owner) ||
        owner.text !== "Object" || checker.getSymbolAtLocation(owner) !== undefined ||
        staticReplaced("Object", "freeze")) return undefined;
    const literal = unwrapExpression(value.arguments[0]!);
    return ts.isObjectLiteralExpression(literal) ? literal : undefined;
  }

  const literalMemberCache = new WeakMap<
    ts.ObjectLiteralExpression, ReadonlyMap<string, ts.ObjectLiteralElementLike> | undefined
  >();
  function literalMembers(object: ts.ObjectLiteralExpression): ReadonlyMap<string, ts.ObjectLiteralElementLike> | undefined {
    if (literalMemberCache.has(object)) return literalMemberCache.get(object);
    const members = new Map<string, ts.ObjectLiteralElementLike>();
    for (const property of object.properties) {
      const name = property.name === undefined ? undefined : propertyKey(property.name);
      if (name === undefined) {
        literalMemberCache.set(object, undefined);
        return undefined;
      }
      members.set(name, property);
    }
    literalMemberCache.set(object, members);
    return members;
  }

  function nestedLiteral(property: ts.ObjectLiteralElementLike | undefined): ts.ObjectLiteralExpression | undefined {
    if (property === undefined || !ts.isPropertyAssignment(property)) return undefined;
    const initializer = unwrapExpression(property.initializer);
    return ts.isObjectLiteralExpression(initializer) ? initializer : frozenObjectLiteral(initializer);
  }

  function collectObjectMembers(
    members: ReadonlyMap<string, ts.ObjectLiteralElementLike>,
    writes: ReadonlySet<string> | undefined,
    excludedBranches: ReadonlySet<string> | undefined,
    depth = 0,
    dataOnly = false
  ): ObjectMemberDeclaration[] {
    const result: ObjectMemberDeclaration[] = [];
    for (const [name, property] of members) {
      if (writes?.has(name)) continue;
      const initializer = ts.isPropertyAssignment(property) ? unwrapExpression(property.initializer) : undefined;
      if (dataOnly) {
        if (name === "__proto__" || initializer === undefined ||
            ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) continue;
        const literal = ts.isObjectLiteralExpression(initializer) ? initializer : frozenObjectLiteral(initializer);
        const nested = literal && depth < 5 ? literalMembers(literal) : undefined;
        const children = nested && !excludedBranches?.has("*") && !excludedBranches?.has(name)
          ? collectObjectMembers(nested, undefined, undefined, depth + 1, true) : [];
        result.push({ name, property, referenceOnly: true, ...(children.length ? { children } : {}) });
      } else if (ts.isMethodDeclaration(property) ||
          (initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)))) {
        result.push({ name, property });
      } else if (name !== "__proto__" && initializer !== undefined && ts.isObjectLiteralExpression(initializer)) {
        const nested = depth < 5 ? literalMembers(initializer) : undefined;
        if (nested === undefined) continue;
        const children = collectObjectMembers(nested, undefined, undefined, depth + 1);
        const exposed = excludedBranches?.has("*") || excludedBranches?.has(name);
        if (children.length > 0) result.push({ name, property, children, ...(exposed ? { referenceOnly: true } : {}) });
      }
    }
    return result;
  }

  function recordLiteralBranchExposures() {
    const watched = new Map<ts.Symbol, ReadonlyMap<string, ts.ObjectLiteralElementLike>>();
    const names = new Set<string>();
    for (const { name, initializer } of mutableCallables) {
      const literal = ts.isObjectLiteralExpression(initializer) ? initializer : frozenObjectLiteral(initializer);
      if (!literal?.properties.some(property => nestedLiteral(property))) continue;
      const symbol = checker.getSymbolAtLocation(name);
      const members = literalMembers(literal);
      if (symbol !== undefined && members !== undefined) {
        watched.set(symbol, members);
        names.add(name.text);
      }
    }
    const exposed = new Map<ts.Symbol, Set<string>>();
    if (watched.size === 0) return exposed;
    function visitUsage(node: ts.Node): void {
      if (ts.isIdentifier(node) && names.has(node.text) && isValueIdentifier(node)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent)
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        const root = symbol === undefined ? undefined : watched.get(symbol);
        if (symbol !== undefined && root !== undefined) {
          let members = root;
          let expression: ts.Expression = node;
          let branch: string | undefined;
          // Reading a method from a branch is safe. Exposing the object that owns
          // it can let an alias replace it, so leave that branch unbound.
          while (true) {
            const parent = expression.parent;
            if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) ||
                ts.isSatisfiesExpression(parent) || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) {
              expression = parent;
              continue;
            }
            if (!(ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) ||
                parent.expression !== expression) break;
            const key = memberOf(parent)?.name;
            if (key === undefined) break;
            const child = nestedLiteral(members.get(key));
            if (child === undefined) return;
            branch ??= key;
            const next = literalMembers(child);
            if (next === undefined) break;
            members = next;
            expression = parent;
          }
          const branches = exposed.get(symbol) ?? new Set<string>();
          branches.add(branch ?? "*");
          exposed.set(symbol, branches);
        }
      }
      ts.forEachChild(node, visitUsage);
    }
    visitUsage(sourceFile);
    return exposed;
  }

  const registerObjectMembers = (node: ts.VariableDeclaration, name: ts.Identifier,
    value: ts.ObjectLiteralExpression, writes: ReadonlySet<string> | undefined,
    excludedBranches: ReadonlySet<string> | undefined, dataOnly = false) => {
    const members = literalMembers(value);
    if (members === undefined) return;
    const declarations = collectObjectMembers(members, writes, excludedBranches, 0, dataOnly);
    if (declarations.length === 0) return;
    const location = sourceLocation(sourceFile, name);
    const owner = owners.get(node)?.[0] ?? `${name.text}@${location.startLine}:${location.startColumn}`;
    if (!owners.has(node)) addDeclaration(owner, "variable", node, name);
    objectNames.add(owner);
    function addMembers(
      parent: string, properties: readonly ObjectMemberDeclaration[], depth: number, parentExposed = false
    ): void {
      for (const { name: key, property, children, referenceOnly } of properties) {
        const simple = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(key);
        // Keep the new branch namespace distinct from existing direct
        // method names, which can contain literal dots.
        const dotted = depth === 0 ? children === undefined : simple;
        const member = dotted ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
        const exposed = parentExposed || referenceOnly === true;
        const identity: NonNullable<DeclarationFact["objectMember"]> = {
          owner: parent,
          name: key,
          ...(children !== undefined || depth > 0 ? { nested: true } : {}),
          ...(exposed ? { referenceOnly: true } : {})
        };
        if (children !== undefined) {
          addDeclaration(member, "property", property, undefined, null, undefined, identity);
          addMembers(member, children, depth + 1, exposed);
          continue;
        }
        if (dataOnly) {
          addDeclaration(member, "property", property, undefined, null, undefined, identity);
          continue;
        }
        addDeclaration(member, "method", property, undefined, property, undefined, identity);
        const symbol = property.name === undefined ? undefined : checker.getSymbolAtLocation(property.name);
        if (symbol !== undefined) objectMemberSymbols.set(symbol, member);
      }
    }
    addMembers(owner, declarations, 0);
  };
  const addNestedCallable = (
    node: ts.FunctionDeclaration | ts.VariableDeclaration,
    name: ts.Identifier
  ): void => {
    if (owners.has(node)) return;
    const location = sourceLocation(sourceFile, name);
    addDeclaration(`${name.text}@${location.startLine}:${location.startColumn}`, "function", node, name);
  };
  // Index a static member assigned to a callable after its declaration.
  // Admit a unique direct assignment only. A lookup still needs the actual
  // compiler signature from this initializer, never a property-name match.
  function assignedApi() {
    const byBinding = new Map<ts.Symbol, Map<string, ts.ArrowFunction | ts.FunctionExpression>>();
    const unsafe = new Set<ts.Symbol>();
    for (const statement of sourceFile.statements) {
      if (!ts.isExpressionStatement(statement)) continue;
      const expr = statement.expression;
      if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
          !ts.isPropertyAccessExpression(expr.left) || !ts.isIdentifier(expr.left.expression) ||
          !ts.isIdentifier(expr.left.name) || (!ts.isArrowFunction(expr.right) && !ts.isFunctionExpression(expr.right))) continue;
      const id = expr.left.expression;
      const symbol = bindingAt(checker,id);
      const owner = symbol?.valueDeclaration;
      // The compiler merges expandos into the const symbol as identifier declarations.
      if (!symbol || !owner || !ts.isVariableDeclaration(owner) || !ts.isVariableDeclarationList(owner.parent) ||
          !(owner.parent.flags & ts.NodeFlags.Const) || !symbol.declarations?.every(d =>
            d === owner || (ts.isIdentifier(d) && ts.isPropertyAccessExpression(d.parent) &&
              d.parent.expression === d && d.getSourceFile() === sourceFile))) continue;
      const init = owner.initializer;
      if (!init || (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init)) ||
          init.getSourceFile()!==sourceFile || init.end > statement.getStart(sourceFile) ||
          !ts.isVariableDeclaration(init.parent) || !ts.isIdentifier(init.parent.name) ||
          !ts.isVariableStatement(init.parent.parent.parent) ||
          init.parent.parent.parent.parent !== sourceFile || ["__proto__","prototype","constructor"].includes(expr.left.name.text)) continue;
      const entries = byBinding.get(symbol) ?? new Map<string, ts.ArrowFunction | ts.FunctionExpression>();
      if (entries.has(expr.left.name.text)) unsafe.add(symbol);
      entries.set(expr.left.name.text, expr.right);
      byBinding.set(symbol,entries);
    }
    if (!byBinding.size || !visitBounded(sourceFile,node=>{
      if (!ts.isIdentifier(node)) return;
      const b = bindingAt(checker,node);
      const props = b && byBinding.get(b);
      if (!b || !props || b.valueDeclaration === node.parent) return;
      const use=node.parent;
      if (ts.isCallExpression(use) && use.expression===node || ts.isTaggedTemplateExpression(use) && use.tag===node) return;
      if (!ts.isPropertyAccessExpression(use) || use.expression!==node) { unsafe.add(b); return; }
      if (!assigned(use) && !ts.isDeleteExpression(use.parent)) return;
      if (!ts.isBinaryExpression(use.parent) || props.get(use.name.text)!==use.parent.right) unsafe.add(b);
    },100_000)) return;
    for (const [binding,members] of byBinding) {
      if (unsafe.has(binding)) continue;
      for (const [key,fn] of members) addDeclaration(binding.name+"."+key,"function",fn,undefined);
    }
  }
  assignedApi();
  const frozenCallables = new Set<ts.Node>();
  const addInlineCallable = (input: ts.Expression, depth = 0, frozen = false): void => {
    if (depth >= 6) return;
    const target = invokedExpression(input);
    if (ts.isArrowFunction(target) || ts.isFunctionExpression(target)) {
      if (!owners.has(target)) {
        const location = sourceLocation(sourceFile, target);
        const name = `${target.name?.text ?? "anonymous"}@${location.startLine}:${location.startColumn}`;
        addDeclaration(name, "function", target, target.name, target, undefined, undefined, undefined, frozen);
        if (frozen) frozenCallables.add(target);
      }
      return;
    }
    if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isPropertyAssignment(property)) addInlineCallable(property.initializer, depth + 1, frozen);
        else if (ts.isMethodDeclaration(property) && !owners.has(property)) {
          const name = propertyKey(property.name);
          if (name === undefined) continue;
          const location = sourceLocation(sourceFile, property.name);
          addDeclaration(`${name}@${location.startLine}:${location.startColumn}`,
            "method", property, undefined, property, undefined, undefined, undefined, true);
          if (frozen) frozenCallables.add(property);
        }
      }
      return;
    }
    for (const branch of branchAlternatives(target) ?? []) addInlineCallable(branch, depth + 1, frozen);
  };
  const isReactCallbackInitializer = (value: ts.Expression): boolean => {
    if (!ts.isCallExpression(value) || value.arguments[0] === undefined) return false;
    const argument = unwrapExpression(value.arguments[0]);
    if (!ts.isArrowFunction(argument) && !ts.isFunctionExpression(argument)) return false;
    const callee = unwrapExpression(value.expression);
    const member = memberOf(callee);
    const receiver = member === undefined ? callee : unwrapExpression(member.receiver);
    if (!ts.isIdentifier(receiver)) return false;
    const binding = getPackageBinding(receiver);
    return binding?.moduleSpecifier === "react" &&
      (member === undefined ? binding.importedName === "useCallback" :
        member.name === "useCallback" && (binding.importedName === "default" || binding.importedName === "*"));
  };
  const registerDynamicBindings = (node: ts.Node): void => {
    if (sourceHasFactoryPrototypeSyntax && !factoryPrototypesMayChange &&
        (ts.isCallExpression(node) || ts.isNewExpression(node))) {
      factoryPrototypesMayChange = passesFactoryPrototype(node);
    }
    if (ts.isCallExpression(node)) {
      if (sourceHasReflectiveWrites) recordReflectiveWrite(node);
      if (sourceHasRunnerModules && !vitestMatchersMayChange) {
        const method = memberOf(unwrapExpression(node.expression));
        if (method?.name === "extend" && vitestExpectBinding(method.receiver)) {
          const extension = node.arguments[0] && unwrapExpression(node.arguments[0]);
          vitestMatchersMayChange = !extension || !ts.isObjectLiteralExpression(extension) ||
            extension.properties.some(property => {
              const name = property.name && staticPropertyName(property.name);
              return name === undefined || name === "__proto__" || builtinVitestMatchers.has(name);
            });
        }
      }
      if (sourceHasRunnerModules || sourceHasJest) recordMockSpy(node);
      if (sourceHasRunnerModules && !mockFactoryModified &&
          (runnerModuleReplaced(node, "vitest") || runnerModuleReplaced(node, "@jest/globals"))) mockFactoryModified = true;
      if (hasEval && !node.questionDotToken) {
        const callee = unwrapExpression(node.expression);
        if (ts.isIdentifier(callee) && callee.text === "eval" && checker.getSymbolAtLocation(callee) === undefined)
          hasDirectEval = true;
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      if (hasBinaryConstructors &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
           node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
           node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
           node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)) recordBinaryAssignment(node);
      recordWrite(node.left);
      if (sourceHasFactoryPrototypeSyntax && !factoryPrototypesMayChange &&
          (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))) {
        factoryPrototypesMayChange = factoryPrototypeTarget(node.right);
      }
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      recordWrite(node.operand);
    } else if (ts.isDeleteExpression(node)) {
      recordWrite(node.expression);
    } else if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
        !ts.isVariableDeclarationList(node.initializer)) {
      recordWrite(node.initializer);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      addInlineCallable(node.expression);
      const frozen = frozenObjectLiteral(node);
      if (frozen) addInlineCallable(frozen, 0, true);
    } else if (ts.isReturnStatement(node) && node.expression !== undefined) {
      addInlineCallable(node.expression);
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      addInlineCallable(node.body);
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) addInlineCallable(element);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      dynamicBindings.set(node, dynamicImportBindings(node, bindingKey));
    } else if (ts.isCallExpression(node) && isKnownRequire(node) &&
        node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) {
      requireBindings.set(node, dynamicImportBindings(node, bindingKey, true));
    } else if (ts.isVariableDeclaration(node)) {
      if (ts.isObjectBindingPattern(node.name) && node.initializer !== undefined &&
          ts.isObjectLiteralExpression(unwrapExpression(node.initializer))) {
        addInlineCallable(node.initializer);
      }
      const derived = resultBinding(node, checker, importedSymbols, packageBindings);
      if (derived !== undefined) {
        const symbol = checker.getSymbolAtLocation(derived.name);
        if (symbol !== undefined) derivedBindings.set(symbol, derived);
      }
      if (node.initializer !== undefined && ts.isIdentifier(node.name) && ts.isVariableDeclarationList(node.parent)) {
        const initializer = unwrapExpression(node.initializer);
        if (ts.isObjectLiteralExpression(initializer) ||
            ((node.parent.flags & ts.NodeFlags.Const) !== 0 && ts.isCallExpression(initializer) &&
              frozenObjectLiteral(initializer) !== undefined)) {
          mutableCallables.push({ node, name: node.name, initializer });
        }
        if (!(node.parent.flags & ts.NodeFlags.Const)) {
          if (ts.isArrowFunction(initializer) ||
              ts.isFunctionExpression(initializer)) mutableCallables.push({ node, name: node.name, initializer });
        } else if (isReactCallbackInitializer(initializer)) {
          addNestedCallable(node, node.name);
          callbackInitializers.add(node);
        } else if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
          addNestedCallable(node, node.name);
        } else if (ts.isClassExpression(initializer)) {
          const location = sourceLocation(sourceFile, node.name);
          const owner = owners.get(node)?.[0] ?? `${node.name.text}@${location.startLine}:${location.startColumn}`;
          registerClass(initializer, owner, node.name);
        }
      }
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      addNestedCallable(node, node.name);
    } else if (ts.isClassDeclaration(node) && node.name !== undefined && !owners.has(node)) {
      const location = sourceLocation(sourceFile, node.name);
      registerClass(node, `${node.name.text}@${location.startLine}:${location.startColumn}`);
    } else if (ts.isClassExpression(node) && !owners.has(node)) {
      const location = sourceLocation(sourceFile, node);
      registerClass(node, `${node.name?.text ?? "anonymous"}@${location.startLine}:${location.startColumn}`);
    } else if (ts.isEnumDeclaration(node) && !owners.has(node)) {
      const location = sourceLocation(sourceFile, node.name);
      registerEnum(node, `${node.name.text}@${location.startLine}:${location.startColumn}`);
    } else if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
        ts.isBlock(node.parent) && !owners.has(node)) {
      // Merged interfaces share a lexical identity inside the same block.
      const first = checker.getSymbolAtLocation(node.name)?.declarations?.[0];
      const anchor = first && ts.isInterfaceDeclaration(first) && first.parent === node.parent ? first : node;
      const location = sourceLocation(sourceFile, anchor.name);
      const owner = `${node.name.text}@${location.startLine}:${location.startColumn}`;
      addDeclaration(owner, ts.isInterfaceDeclaration(node) ? "interface" : "type_alias", node, node.name);
      if (ts.isInterfaceDeclaration(node)) addTypeMembers(owner, node.members);
      else if (ts.isTypeLiteralNode(node.type)) addTypeMembers(owner, node.type.members);
    }
    ts.forEachChild(node, registerDynamicBindings);
  };
  registerDynamicBindings(sourceFile);
  resolvePendingBinaryWrites();
  // Register mutable initializers after all lexical writes have been seen,
  // including writes in later statements and nested functions.
  if (!hasUnexaminedWrite) {
    for (const [binding, writes] of prototypeWrites) {
      if (writtenBindings.has(binding)) continue;
      for (const { target, name, implementation } of writes) {
        const install = statementOfWrite(target);
        if (name === undefined || name === "constructor" || implementation === undefined ||
            writes.some((other) => {
              if (other.target === target) return false;
              if (other.name !== undefined) return other.name === name;
              const previous = statementOfWrite(other.target);
              return previous === undefined || install === undefined ||
                previous.parent !== install.parent || previous.end > install.pos;
            })) continue;
        const location = sourceLocation(sourceFile, target);
        addDeclaration(`${binding.name}.prototype.${name}@${location.startLine}:${location.startColumn}`,
          "method", implementation, undefined);
        prototypeMethods.set(implementation, target);
      }
    }
    const branchExposures = recordLiteralBranchExposures();
    for (const { node, name, initializer } of mutableCallables) {
      const symbol = checker.getSymbolAtLocation(name);
      // JavaScript's checker adds synthetic declarations for expando property
      // assignments. Their mutations have already been checked by recordWrite.
      if (symbol?.valueDeclaration !== node || !symbol.declarations?.every((declaration) =>
            declaration === node || (ts.isIdentifier(declaration) &&
            (ts.isPropertyAccessExpression(declaration.parent) || ts.isElementAccessExpression(declaration.parent)) &&
            declaration.parent.expression === declaration)) ||
          writtenBindings.has(symbol)) continue;
      if (ts.isObjectLiteralExpression(initializer)) {
        const excludedBranches = new Set([
          ...(branchExposures.get(symbol) ?? []), ...(runtimeWrites.get(aliasRoot(symbol))?.keys() ?? [])
        ]);
        registerObjectMembers(node, name, initializer, writtenMembers.get(symbol), excludedBranches);
      } else if (ts.isCallExpression(initializer)) {
        const literal = frozenObjectLiteral(initializer);
        // These are may-reference edges to source declarations. Exposing a nested
        // object blocks a callable implementation claim, which data-only edges never make.
        if (literal !== undefined) {
          registerObjectMembers(node, name, literal, writtenMembers.get(symbol),
            new Set(runtimeWrites.get(aliasRoot(symbol))?.keys()), true);
        }
      } else {
        addNestedCallable(node, name);
      }
    }
  }
  const classNames = new Set(pendingDeclarations.filter((item) =>
    item.fact.declarationKind === "class").map((item) => item.fact.name));
  const classFields = new Set(pendingDeclarations.filter(({ fact }) =>
    fact.declarationKind === "property"
  ).map(({ fact }) => fact.name));
  const instanceClassMembers = new Set(pendingDeclarations.flatMap(({ fact }) => fact.classMember !== undefined &&
    !fact.classMember.isStatic && !fact.classMember.computedSymbol
    ? [JSON.stringify([fact.classMember.owner, fact.classMember.name])] : []));
  const classFieldMembers = new Set(pendingDeclarations.flatMap(({ fact }) => {
    const member = fact.classMember;
    return fact.declarationKind === "property" && member !== undefined && !member.computedSymbol
      ? [JSON.stringify([member.owner, member.name, member.isStatic])] : [];
  }));
  const localSymbols = new Map([...objectMemberSymbols, ...innerClassSymbols]);
  const classFieldDeclarations = new Map<ts.Node, string>();
  for (const declaration of pendingDeclarations) {
    if (declaration.nameNode === undefined) continue;
    if (declaration.fact.classMember !== undefined && declaration.fact.declarationKind === "property") {
      classFieldDeclarations.set(declaration.nameNode.parent, declaration.fact.name);
    }
    const symbol = checker.getSymbolAtLocation(declaration.nameNode);
    if (symbol !== undefined) localSymbols.set(symbol, declaration.fact.name);
  }

  const selectMember = (base: ReferenceTarget | undefined, member: string): ReferenceTarget | undefined =>
    base !== undefined && (base.bindingKey !== undefined || classNames.has(base.calleeName) ||
      objectNames.has(base.calleeName))
      ? { ...base, memberPath: [...(base.memberPath ?? []), member] } : undefined;

  const resolveTypeName = (name: ts.EntityName, depth: number): ReferenceTarget | undefined => {
    if (depth > 8) return undefined;
    if (ts.isQualifiedName(name)) return selectMember(resolveTypeName(name.left, depth + 1), name.right.text);
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol === undefined) return undefined;
    const bindingKey = importedSymbols.get(symbol);
    if (bindingKey !== undefined) return { calleeName: name.text, bindingKey };
    const alias = symbol.declarations?.find(ts.isTypeAliasDeclaration);
    if (alias !== undefined && ts.isTypeReferenceNode(alias.type)) {
      return resolveTypeName(alias.type.typeName, depth + 1);
    }
    const local = localSymbols.get(symbol);
    return local !== undefined && classNames.has(local) ? { calleeName: local } : undefined;
  };

  function localBaseClass(owner: ts.ClassLikeDeclaration): ts.ClassLikeDeclaration | undefined {
    const parent = owner.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
    if (parent === undefined || !ts.isIdentifier(parent)) return undefined;
    const binding = checker.getSymbolAtLocation(parent);
    const declaration = binding?.valueDeclaration;
    if (binding?.declarations?.length !== 1 || writtenBindings.has(binding) || declaration === undefined) return undefined;
    const base = ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) ? declaration.initializer : declaration;
    return base && ts.isClassLike(base) && base.getSourceFile() === sourceFile ? base : undefined;
  }

  function inheritedFieldOwner(owner: ts.ClassLikeDeclaration, name: string): string | undefined {
    for (let depth = 0; depth < 8; depth++) {
      const base = localBaseClass(owner);
      if (base === undefined) return undefined;
      const label = owners.get(base)?.[0];
      if (label !== undefined && instanceClassMembers.has(JSON.stringify([label, name]))) {
        return classFieldMembers.has(JSON.stringify([label, name, false])) ? label : undefined;
      }
      owner = base;
    }
    return undefined;
  }

  const resolveReference = (
    expression: ts.Expression, followInitializer = false, depth = 0, allowTypedReceiver = false
  ): ReferenceTarget | undefined => {
    if (depth > 8) return undefined;
    const node = unwrapExpression(expression);
    if (ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      if (symbol === undefined) return undefined;
      const key = importedSymbols.get(symbol);
      if (key !== undefined) return { calleeName: node.text, bindingKey: key };
      const local = localSymbols.get(symbol);
      const declaration = symbol.valueDeclaration;
      if (declaration !== undefined && ts.isBindingElement(declaration) &&
          declaration.dotDotDotToken === undefined && declaration.initializer === undefined &&
          ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent)) {
        const container = declaration.parent.parent;
        const property = declaration.propertyName ?? declaration.name;
        if (container.initializer !== undefined && ts.isVariableDeclarationList(container.parent) &&
            (container.parent.flags & ts.NodeFlags.Const) &&
            !ts.isObjectBindingPattern(property) && !ts.isArrayBindingPattern(property)) {
          const member = staticPropertyName(property);
          if (member !== undefined) {
            const target = selectMember(resolveReference(container.initializer, true, depth + 1, allowTypedReceiver), member);
            if (target !== undefined) return target;
          }
        }
      }
      if (local !== undefined && !followInitializer) return { calleeName: local };
      if (declaration !== undefined && ts.isVariableDeclaration(declaration) &&
          declaration.initializer !== undefined &&
          ts.isVariableDeclarationList(declaration.parent) &&
          (declaration.parent.flags & ts.NodeFlags.Const)) {
        const initializer = resolveReference(declaration.initializer, true, depth + 1, allowTypedReceiver);
        if (initializer !== undefined) return initializer;
      }
      if (allowTypedReceiver && followInitializer && declaration !== undefined && ts.isParameter(declaration) &&
          declaration.type !== undefined && ts.isTypeReferenceNode(declaration.type)) {
        const annotatedClass = resolveTypeName(declaration.type.typeName, depth + 1);
        if (annotatedClass !== undefined) {
          return { ...annotatedClass, instanceMember: annotatedClass.memberPath?.length ?? 0, typedReceiver: true };
        }
      }
      return local === undefined ? undefined : { calleeName: local };
    }
    if (ts.isNewExpression(node) && followInitializer) {
      const constructor = resolveReference(node.expression, true, depth + 1, allowTypedReceiver);
      if (constructor === undefined || constructor.instanceMember !== undefined) return undefined;
      return { ...constructor, instanceMember: constructor.memberPath?.length ?? 0 };
    }
    if (ts.isPropertyAccessExpression(node) && ts.isPrivateIdentifier(node.name)) {
      const symbol = checker.getSymbolAtLocation(node.name);
      const name = symbol === undefined ? undefined : localSymbols.get(symbol);
      return name === undefined ? undefined : { calleeName: name };
    }
    const property = memberOf(node);
    if (property === undefined) return undefined;
    const receiver = unwrapExpression(property.receiver);
    if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
      for (let owner: ts.Node | undefined = receiver.parent; owner !== undefined; owner = owner.parent) {
        if (!(ts.isPropertyDeclaration(owner) ||
            (ts.isFunctionLike(owner) && !ts.isArrowFunction(owner)))) continue;
        if (!ts.isClassLike(owner.parent) || !owners.has(owner.parent)) break;
        const memberSymbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
        const localMember = memberSymbol === undefined ? undefined : localSymbols.get(memberSymbol);
        // Parameter properties also act as typed receivers. Retain their
        // class path so the project resolver can trace a following member.
        const parameterProperty = memberSymbol?.declarations?.some(ts.isParameter);
        if (localMember !== undefined && !parameterProperty) return { calleeName: localMember };
        const label = owners.get(owner.parent)![0]!;
        const isStatic = hasModifier(owner, ts.SyntaxKind.StaticKeyword);
        const ownMember = instanceClassMembers.has(JSON.stringify([label, property.name]));
        const base = isStatic || ownMember || localMember !== undefined
          ? undefined : inheritedFieldOwner(owner.parent, property.name);
        return {
          calleeName: base ?? label,
          memberPath: [property.name],
          ...(isStatic ? {} : { instanceMember: 0 })
        };
      }
    } else {
      const member = selectMember(resolveReference(receiver, true, depth + 1, allowTypedReceiver), property.name);
      if (member !== undefined) return member;
    }
    const memberSymbol = checker.getSymbolAtLocation(
      ts.isPropertyAccessExpression(node) ? node.name : node
    );
    const localMember = memberSymbol === undefined ? undefined : localSymbols.get(memberSymbol);
    return localMember === undefined ? undefined : { calleeName: localMember };
  };

  const baseConstructor = (call: ts.CallExpression): ReferenceTarget | undefined => {
    for (let owner: ts.Node | undefined = call.parent; owner !== undefined; owner = owner.parent) {
      if (!ts.isFunctionLike(owner) || ts.isArrowFunction(owner)) continue;
      if (!ts.isConstructorDeclaration(owner) || !ts.isClassLike(owner.parent)) return undefined;
      const base = owner.parent.heritageClauses
        ?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
      return base === undefined ? undefined : resolveReference(base.expression, true);
    }
    return undefined;
  };

  const hasTypeAnnotations = /\.(?:[cm]?ts|tsx)$/iu.test(input.path);
  const classDataFields = new WeakMap<ts.Node, ReferenceTarget>();
  const stableClassData = new WeakMap<ts.ClassLikeDeclaration, Map<string, boolean>>();
  function lexicalThisMember(node: ts.Node) {
    for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
      if (!ts.isPropertyDeclaration(current) && (!ts.isFunctionLike(current) || ts.isArrowFunction(current))) continue;
      return ts.isClassLike(current.parent) && !hasModifier(current, ts.SyntaxKind.StaticKeyword)
        ? {owner: current.parent, member: current} : undefined;
    }
    return undefined;
  }
  function classDataPath(expression: ts.Expression, aliases: boolean, depth = 0,
    classScope?: ts.ClassLikeDeclaration): string[] | undefined {
    if (depth >= 8) return undefined;
    const node = unwrapExpression(expression);
    if (node.kind === ts.SyntaxKind.ThisKeyword)
      return classScope === undefined || lexicalThisMember(node)?.owner === classScope ? [] : undefined;
    if (aliases && ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const declaration = symbol?.valueDeclaration;
      if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer)
        return classDataPath(declaration.initializer, true, depth + 1, classScope);
      if (declaration && ts.isBindingElement(declaration) && !declaration.initializer && !declaration.dotDotDotToken &&
          ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent)) {
        const key = declaration.propertyName ?? declaration.name;
        const source = declaration.parent.parent.initializer;
        const path = source && classDataPath(source, true, depth + 1, classScope);
        if (path && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return [...path, key.text];
      }
    }
    const member = memberOf(node);
    if (!member) return undefined;
    const owner = classDataPath(member.receiver, aliases, depth + 1, classScope);
    return owner && [...owner, member.name];
  }

  function stableClassDataPath(owner: ts.ClassLikeDeclaration, initializer: ts.Node, parents: readonly string[],
    memberInitializer?: ts.Node, readKey?: string, knownWritesOnly = false): boolean {
    let cache = stableClassData.get(owner);
    if (!cache) stableClassData.set(owner, cache = new Map());
    const key = JSON.stringify([initializer.pos, parents, memberInitializer?.pos, readKey, knownWritesOnly]);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const prefix = (path: readonly string[]) => path.every((name, index) => parents[index] === name);
    const trackedPath = (expression: ts.Expression) => classDataPath(expression, true, 0,
      memberInitializer === undefined && readKey === undefined ? undefined : owner);
    const matchContainer = (path: readonly string[] | undefined) => path?.length === parents.length && prefix(path);
    const writesContainerSlot = (node: ts.CallExpression, receiver: ts.Expression | undefined): boolean => {
      const method = memberOf(invokedExpression(node.expression));
      if (!method || readKey === undefined) return false;
      const selectedSlot = (value: ts.Expression | undefined) => {
        const path = value && trackedPath(value);
        if (!path || path.length > parents.length || !prefix(path)) return undefined;
        return parents[path.length] ?? readKey;
      };
      const canWriteKey = (key: ts.Expression | undefined, selected: string | undefined) => {
        if (selected === undefined) return false;
        const value = key && unwrapExpression(key);
        return !value || (!ts.isStringLiteralLike(value) && !ts.isNumericLiteral(value)) || value.text === selected;
      };
      if (["__defineGetter__", "__defineSetter__"].includes(method.name))
        return canWriteKey(node.arguments[0], selectedSlot(receiver));
      const selected = selectedSlot(node.arguments[0]);
      if (ambientObject(method.receiver, "Reflect") && method.name === "set") {
        return canWriteKey(node.arguments[1], selected) ||
          canWriteKey(node.arguments[1], selectedSlot(node.arguments[3]));
      }
      if (selected === undefined) return false;
      if (ambientObject(method.receiver, "Object") && method.name === "assign") {
        return node.arguments.slice(1).some(argument => {
          const source = unwrapExpression(argument);
          return !ts.isObjectLiteralExpression(source) ||
            source.properties.some(property => {
              const name = property.name && propertyKey(property.name);
              return name === undefined || name === selected || name === "__proto__";
            });
        });
      }
      if (method.name === "defineProperties") return true;
      return (method.name === "defineProperty" || method.name === "deleteProperty") &&
        canWriteKey(node.arguments[1], selected);
    };
    const exposesParent = (expression: ts.Expression, depth = 0): boolean => {
      if (depth >= 8) return false;
      const value = unwrapExpression(expression);
      if (ts.isObjectLiteralExpression(value))
        return value.properties.some(property => ts.isPropertyAssignment(property) ? exposesParent(property.initializer, depth + 1)
          : ts.isSpreadAssignment(property) ? exposesParent(property.expression, depth + 1)
          : (memberInitializer !== undefined || readKey !== undefined) && ts.isShorthandPropertyAssignment(property) &&
            exposesParent(property.name, depth + 1));
      if (ts.isArrayLiteralExpression(value))
        return value.elements.some(element => exposesParent(ts.isSpreadElement(element) ? element.expression : element, depth + 1));
      if (memberInitializer !== undefined || readKey !== undefined) {
        if (ts.isConditionalExpression(value))
          return exposesParent(value.whenTrue, depth + 1) || exposesParent(value.whenFalse, depth + 1);
        if (ts.isBinaryExpression(value)) {
          const operator = value.operatorToken.kind;
          if (operator === ts.SyntaxKind.CommaToken || operator === ts.SyntaxKind.EqualsToken)
            return exposesParent(value.right, depth + 1);
          if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.BarBarToken ||
              operator === ts.SyntaxKind.QuestionQuestionToken)
            return exposesParent(value.left, depth + 1) || exposesParent(value.right, depth + 1);
        }
        if (ts.isAwaitExpression(value)) return exposesParent(value.expression, depth + 1);
      }
      const path = trackedPath(expression);
      return !!path && prefix(path) && (path.length < parents.length || (readKey !== undefined && matchContainer(path)));
    };
    const stable = visitBounded(owner, node => {
      if (memberInitializer === undefined && readKey === undefined &&
          ((node !== owner && ts.isClassLike(node)) ||
           (ts.isFunctionLike(node) && !ts.isArrowFunction(node) && node.parent !== owner))) return "skip";
      if (!knownWritesOnly && (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
          node.arguments?.some(argument => exposesParent(ts.isSpreadElement(argument) ? argument.expression : argument)))
        return "stop";
      if (!knownWritesOnly && (memberInitializer !== undefined || readKey !== undefined) &&
          ((ts.isTaggedTemplateExpression(node) && ts.isTemplateExpression(node.template) &&
            node.template.templateSpans.some(span => exposesParent(span.expression))) ||
           (ts.isReturnStatement(node) && node.expression !== undefined && exposesParent(node.expression)))) return "stop";
      if (!knownWritesOnly && readKey !== undefined && (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) &&
          exposesParent(node)) return "stop";
      if (!knownWritesOnly && readKey !== undefined && ts.isArrowFunction(node) && !ts.isBlock(node.body) &&
          exposesParent(node.body)) return "stop";
      if (ts.isCallExpression(node)) {
        const receiver = memberOf(invokedExpression(node.expression))?.receiver;
        const path = receiver && trackedPath(receiver);
        if (!knownWritesOnly && path?.length && path.length < parents.length && prefix(path)) return "stop";
        if ((!knownWritesOnly && readKey !== undefined && matchContainer(path)) ||
            (knownWritesOnly && writesContainerSlot(node, receiver))) return "stop";
      }
      if (!knownWritesOnly && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          exposesParent(node.right)) return "stop";
      if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
      let modified: ts.Expression = node;
      while (ts.isParenthesizedExpression(modified.parent) || ts.isNonNullExpression(modified.parent))
        modified = modified.parent;
      const deleted = ts.isDeleteExpression(readKey === undefined ? node.parent : modified.parent);
      if (node.parent === initializer || node.parent === memberInitializer || (!assigned(node) && !deleted)) return;
      const path = trackedPath(node);
      if (path && prefix(path)) return "stop";
      if (readKey !== undefined && deleted && path?.length === parents.length + 1 &&
          path.at(-1) === readKey && prefix(path.slice(0, -1))) return "stop";
      if (ts.isElementAccessExpression(node) && !memberOf(node) && exposesParent(node.expression)) return "stop";
    }, 30_000);
    cache.set(key, stable);
    return stable;
  }
  function stableClassDataAncestry(
    from: ts.ClassLikeDeclaration, owner: ts.ClassLikeDeclaration, initializer: ts.Node, parents: readonly string[],
    readKey?: string
  ): boolean {
    let current = from;
    for (let depth = 0; depth < 16; depth += 1) {
      if (!stableClassDataPath(current, initializer, parents, undefined, readKey)) return false;
      if (current === owner) return true;
      const type = checker.getTypeAtLocation(current);
      if (!type.isClassOrInterface()) return false;
      const bases = checker.getBaseTypes(type);
      const declaration = bases.length === 1 ? bases[0]?.getSymbol()?.valueDeclaration : undefined;
      if (!declaration || !ts.isClassLike(declaration) || declaration.getSourceFile() !== sourceFile) return false;
      current = declaration;
    }
    return false;
  }
  function calledAfterClassDataInitialization(
    access: ts.Expression, constructor: ts.ConstructorDeclaration, assignment: ts.Node
  ): boolean {
    if (!constructor.body || !ts.isExpressionStatement(assignment.parent) || assignment.parent.parent !== constructor.body)
      return false;
    for (let cursor: ts.Node = access.parent; cursor !== constructor; cursor = cursor.parent) {
      if (!ts.isFunctionLike(cursor)) continue;
      const binding = cursor.parent;
      if (!ts.isArrowFunction(cursor) || !ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name) ||
          !ts.isVariableDeclarationList(binding.parent) || !(binding.parent.flags & ts.NodeFlags.Const) ||
          binding.parent.parent.parent !== constructor.body) return false;
      const symbol = checker.getSymbolAtLocation(binding.name);
      return symbol !== undefined && constructor.body.statements.some(statement => {
        if (statement.pos < assignment.parent.end || !ts.isExpressionStatement(statement) ||
            !ts.isCallExpression(statement.expression)) return false;
        const callee = unwrapExpression(statement.expression.expression);
        return ts.isIdentifier(callee) && checker.getSymbolAtLocation(callee) === symbol;
      });
    }
    return false;
  }

  type ConstructorExpressions = {
    expressions: ts.Expression[];
    firstReturn: number;
    firstReceiverDispatch: number;
    replacesReceiver: boolean;
  };
  const constructorExpressions = new WeakMap<ts.ConstructorDeclaration, ConstructorExpressions | undefined>();
  function invokesConstructorReceiver(node: ts.Node, owner: ts.ClassLikeDeclaration): boolean {
    const usesReceiver = (expression: ts.Expression) => expression.kind === ts.SyntaxKind.SuperKeyword
      ? lexicalThisMember(expression)?.owner === owner : classDataPath(expression, true, 0, owner)?.length === 0;
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        usesReceiver(node.expression)) {
      const member = memberOf(node);
      if (!member) return true;
      const property = checker.getPropertyOfType(checker.getTypeAtLocation(node.expression), member.name);
      if (property?.declarations?.some(declaration => ts.isGetAccessorDeclaration(declaration) ||
          ts.isSetAccessorDeclaration(declaration))) return true;
    }
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return false;
    const receiver = memberOf(invokedExpression(node.expression))?.receiver;
    if (receiver && usesReceiver(receiver)) return true;
    return !!node.arguments?.some(argument => !visitBounded(argument, child => {
      if (ts.isExpression(child) && (child.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(child)) &&
          usesReceiver(child)) return "stop";
    }, 256));
  }

  function constructorExpressionsFor(constructor: ts.ConstructorDeclaration): ConstructorExpressions | undefined {
    if (constructorExpressions.has(constructor)) return constructorExpressions.get(constructor);
    const body = constructor.body;
    if (!body) return undefined;
    const expressions: ts.Expression[] = [];
    const append = (expression: ts.Expression, depth = 0) => {
      const value = unwrapExpression(expression);
      if (depth < 32 && ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.CommaToken) {
        append(value.left, depth + 1);
        append(value.right, depth + 1);
      } else {
        expressions.push(value);
      }
    };
    for (const statement of body.statements) {
      if (ts.isExpressionStatement(statement)) append(statement.expression);
    }
    let firstReturn = Infinity;
    let firstReceiverDispatch = Infinity;
    let replacesReceiver = false;
    const complete = visitBounded(constructor, node => {
      if (node !== constructor && (ts.isFunctionLike(node) || ts.isClassLike(node))) return "skip";
      if (ts.isReturnStatement(node)) {
        firstReturn = Math.min(firstReturn, node.getStart(sourceFile));
        if (node.expression !== undefined && unwrapExpression(node.expression).kind !== ts.SyntaxKind.ThisKeyword) {
          replacesReceiver = true;
        }
      }
    }, 10_000);
    const dispatches = visitBounded(constructor, node => {
      if (!invokesConstructorReceiver(node, constructor.parent)) return;
      // A captured receiver in a hoisted function can be used before its declaration.
      let position = node.getStart(sourceFile);
      for (let parent = node.parent; parent && parent !== constructor; parent = parent.parent) {
        if (ts.isFunctionDeclaration(parent)) {
          position = body.getStart(sourceFile);
          break;
        }
      }
      firstReceiverDispatch = Math.min(firstReceiverDispatch, position);
    }, 10_000);
    const result = complete && dispatches ? { expressions, firstReturn, firstReceiverDispatch, replacesReceiver } : undefined;
    constructorExpressions.set(constructor, result);
    return result;
  }

  function classDataMemberName(owner: string, key: string): string {
    return /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(key)
      ? `${owner}.${key}` : `${owner}[${JSON.stringify(key)}]`;
  }

  function constructorDataMemberTarget(
    access: ts.Expression,
    receiverClass: ts.ClassLikeDeclaration,
    literalOwner: ts.ClassLikeDeclaration,
    literalDeclaration: ts.Declaration,
    root: string,
    name: string
  ): ReferenceTarget | undefined {
    const reader = lexicalThisMember(access)?.member;
    if (!reader || ts.isPropertyDeclaration(reader)) return undefined;
    const initializer = ts.isBinaryExpression(literalDeclaration) ? literalDeclaration : undefined;
    if (initializer !== undefined) {
      const member = lexicalThisMember(initializer)?.member;
      const setup = member && ts.isConstructorDeclaration(member) ? constructorExpressionsFor(member) : undefined;
      if (!setup?.expressions.includes(initializer) || setup.firstReturn < initializer.pos) return undefined;
    }
    type ConstructorStep = {
      owner: ts.ClassLikeDeclaration;
      hasBase: boolean;
      constructor?: ts.ConstructorDeclaration;
      setup?: ConstructorExpressions;
    };
    const chain: ConstructorStep[] = [];
    let current: ts.ClassLikeDeclaration | undefined = receiverClass;
    while (current && chain.length < 16) {
      const [constructor, extra] = current.members.filter(ts.isConstructorDeclaration).filter(member => member.body);
      const setup = constructor && constructorExpressionsFor(constructor);
      if (extra !== undefined || (constructor && (!setup || setup.replacesReceiver))) return undefined;
      const hasBase: boolean = current.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword) === true;
      chain.push({ owner: current, hasBase, ...(constructor && setup ? { constructor, setup } : {}) });
      current = hasBase ? localBaseClass(current) : undefined;
      if (hasBase && !current) return undefined;
    }
    const literalIndex = chain.findIndex(step => step.owner === literalOwner);
    if (current !== undefined || literalIndex < 0) return undefined;
    if (initializer !== undefined && chain.some(({ owner }) => owner.members.some(member => {
      if ((!ts.isGetAccessorDeclaration(member) && !ts.isSetAccessorDeclaration(member)) ||
          hasModifier(member, ts.SyntaxKind.StaticKeyword)) return false;
      const key = staticPropertyName(member.name);
      return key === root || (key === undefined && ts.isComputedPropertyName(member.name));
    }))) return undefined;
    let candidate: {
      access: ts.PropertyAccessExpression | ts.ElementAccessExpression;
      assignment: ts.BinaryExpression;
      owner: ts.ClassLikeDeclaration;
      constructor: ts.ConstructorDeclaration;
      index: number;
    } | undefined;
    for (const [index, { owner, hasBase, constructor, setup }] of chain.slice(0, literalIndex + 1).entries()) {
      if (!constructor || !setup) continue;
      let initialized = owner !== literalOwner || initializer === undefined;
      let afterSuper = !hasBase;
      for (const expression of setup.expressions) {
        if (ts.isCallExpression(expression) && expression.expression.kind === ts.SyntaxKind.SuperKeyword) afterSuper = true;
        if (expression === initializer) initialized = true;
        if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
        const destination = unwrapExpression(expression.left);
        if (!ts.isPropertyAccessExpression(destination) && !ts.isElementAccessExpression(destination)) continue;
        const path = classDataPath(destination, false);
        if (path?.length !== 2 || path[0] !== root || path[1] !== name) continue;
        if (candidate || !afterSuper || !initialized || setup.firstReturn < expression.getStart(sourceFile) ||
            (reader === constructor && access !== destination && access.pos < expression.end)) return undefined;
        const value = unwrapExpression(expression.right);
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value)) return undefined;
        candidate = { access: destination, assignment: expression, owner, constructor, index };
      }
      if (reader === constructor && owner !== candidate?.owner &&
          !setup.expressions.some(expression => expression.end <= access.pos && ts.isCallExpression(expression) &&
            expression.expression.kind === ts.SyntaxKind.SuperKeyword)) return undefined;
    }
    if (!candidate) return undefined;
    const { assignment, constructor, index } = candidate;
    if (chain.slice(0, literalIndex + 1).some(({owner}) =>
      !stableClassDataPath(owner, literalDeclaration, [root, name], assignment))) return undefined;
    if (reader !== constructor && chain.slice(index).some(({owner, setup}, level) =>
      (setup && setup.firstReceiverDispatch < (level === 0 ? assignment.end : Infinity)) ||
      owner.members.some(member => ts.isPropertyDeclaration(member) && !hasModifier(member, ts.SyntaxKind.StaticKeyword) &&
        member.initializer && !visitBounded(member.initializer, node => invokesConstructorReceiver(node, owner) ? "stop" : undefined, 5000)))) {
      return undefined;
    }
    const label = owners.get(candidate.owner)?.[0];
    if (!label) return undefined;
    const cached = classDataFields.get(candidate.access);
    if (cached) return cached;
    const field = ts.isPropertyAccessExpression(candidate.access) ? candidate.access.name : candidate.access.argumentExpression;
    if (!field || (!ts.isIdentifier(field) && !ts.isStringLiteralLike(field) && !ts.isNumericLiteral(field))) return undefined;
    const parent = classDataMemberName(label, root);
    const qualified = classDataMemberName(parent, name);
    addDeclaration(qualified, "property", candidate.access, field, null, undefined,
      {owner: parent, name, nested: true, referenceOnly: true, classLiteral: true, constructorAssignment: true});
    const target = {calleeName: qualified};
    classDataFields.set(candidate.access, target);
    return target;
  }

  function classLiteralFieldTarget(access: ts.Expression, bindingPath: readonly string[] = []): ReferenceTarget | undefined {
    // Only this.field.property paths with a concrete field initializer are
    // eligible. The checker alone also accepts structural casts and aliases.
    const keys = [...bindingPath];
    let root = access;
    let rootMember: ReturnType<typeof memberOf>;
    while (keys.length < 8) {
      const member = memberOf(root);
      if (!member || member.name === "__proto__") return undefined;
      keys.unshift(member.name);
      const receiver = unwrapExpression(member.receiver);
      if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
        rootMember = member;
        break;
      }
      root = receiver;
    }
    if (!rootMember || keys.length < 2) return undefined;
    const ownThis = lexicalThisMember(root);
    if (!ownThis) return undefined;
    const symbol = checker.getPropertyOfType(checker.getTypeAtLocation(rootMember.receiver), rootMember.name);
    const declaration = symbol?.valueDeclaration;
    if (!declaration || declaration.getSourceFile() !== sourceFile || symbol?.declarations?.length !== 1) return undefined;

    let owner: ts.ClassLikeDeclaration | undefined;
    let initializer: ts.Expression | undefined;
    if (ts.isPropertyDeclaration(declaration) && ts.isClassLike(declaration.parent) &&
        !hasModifier(declaration, ts.SyntaxKind.StaticKeyword)) {
      owner = declaration.parent;
      initializer = declaration.initializer;
    } else if (ts.isBinaryExpression(declaration) && declaration.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        memberOf(declaration.left)?.receiver.kind === ts.SyntaxKind.ThisKeyword) {
      for (let parent: ts.Node | undefined = declaration.parent; parent; parent = parent.parent) {
        if (!ts.isFunctionLike(parent)) continue;
        if (ts.isConstructorDeclaration(parent) && ts.isClassLike(parent.parent)) owner = parent.parent;
        break;
      }
      initializer = declaration.right;
    }
    if (!owner || !initializer) return undefined;
    const label = owners.get(owner)?.[0];
    let literal = unwrapExpression(initializer);
    if (!label || !ts.isObjectLiteralExpression(literal)) return undefined;
    const parents = keys.slice(0, -1);
    if (ownThis.owner === owner && access.getStart(sourceFile) < initializer.getEnd() &&
        (ts.isPropertyDeclaration(ownThis.member) || (ts.isConstructorDeclaration(ownThis.member) &&
          !calledAfterClassDataInitialization(access, ownThis.member, declaration)))) return undefined;
    if (bindingPath.length > 0 && descendantCanReplaceBindingPath(ownThis.owner, keys, declaration)) return undefined;
    if (!stableClassDataAncestry(ownThis.owner, owner, declaration, parents,
      bindingPath.length > 0 ? keys.at(-1) : undefined)) return undefined;
    let qualifier = label;
    for (const [index, key] of keys.entries()) {
      const qualified = classDataMemberName(qualifier, key);
      if (index > 0) {
        const members = ts.isObjectLiteralExpression(literal) ? literalMembers(literal) : undefined;
        const field = members?.get(key);
        if (!field && members && index === 1 && keys.length === 2) {
          return constructorDataMemberTarget(access, ownThis.owner, owner, declaration, keys[0]!, key);
        }
        if (!field || (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field))) return undefined;
        if (index === keys.length - 1) {
          const value = ts.isPropertyAssignment(field) ? unwrapExpression(field.initializer) : undefined;
          if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value))) return undefined;
          let target = classDataFields.get(field);
          if (!target) {
            addDeclaration(qualified, "property", field, field.name, null, undefined,
              {owner: qualifier, name: key, nested: true, referenceOnly: true, classLiteral: true});
            target = {calleeName: qualified};
            classDataFields.set(field, target);
          }
          return target;
        }
        if (!ts.isPropertyAssignment(field)) return undefined;
        literal = unwrapExpression(field.initializer);
      }
      qualifier = qualified;
    }
    return undefined;
  }
  function bindingPropertyKey(binding: ts.BindingElement): ts.Identifier | ts.StringLiteralLike | ts.NumericLiteral | undefined {
    if (binding.dotDotDotToken || !ts.isObjectBindingPattern(binding.parent)) return undefined;
    const name = binding.propertyName ?? binding.name;
    const key = ts.isComputedPropertyName(name) ? unwrapExpression(name.expression) : name;
    if (ts.isComputedPropertyName(name) && ts.isIdentifier(key)) return undefined;
    return (ts.isIdentifier(key) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) && key.text !== "__proto__"
      ? key : undefined;
  }

  let reboundClassMethods: ReadonlySet<ts.MethodDeclaration> | null | undefined;
  const childClasses = new Map<ts.ClassLikeDeclaration, ts.ClassLikeDeclaration[]>();

  function hasClassBindingDecorators(owner: ts.ClassLikeDeclaration): boolean {
    const decorated = (node: ts.Node) => ts.canHaveDecorators(node) && Boolean(ts.getDecorators(node)?.length);
    return decorated(owner) || owner.members.some(member => decorated(member) ||
      (ts.isFunctionLike(member) && member.parameters.some(decorated)));
  }

  function descendantCanReplaceBindingPath(
    owner: ts.ClassLikeDeclaration, keys: readonly string[], original: ts.Declaration
  ): boolean {
    const pending = [...(childClasses.get(owner) ?? [])];
    const visited = new Set<ts.ClassLikeDeclaration>();
    const parents = keys.slice(0, -1);
    while (pending.length > 0) {
      const child = pending.pop()!;
      if (visited.has(child)) continue;
      if (visited.size >= 256) return true;
      visited.add(child);
      if (hasClassBindingDecorators(child)) return true;
      if (checker.getPropertyOfType(checker.getTypeAtLocation(child), keys[0]!)?.valueDeclaration !== original) return true;
      if (!stableClassDataPath(child, original, parents, undefined, keys.at(-1), true)) return true;
      if (child.members.some(member => ts.isConstructorDeclaration(member) && member.body &&
        constructorExpressionsFor(member)?.replacesReceiver)) return true;
      pending.push(...(childClasses.get(child) ?? []));
    }
    return false;
  }

  function classMethodMayHaveForeignReceiver(member: ts.Node): boolean {
    if (!ts.isMethodDeclaration(member)) return true;
    if (reboundClassMethods !== undefined) return reboundClassMethods?.has(member) ?? true;
    const methods = new Set<ts.MethodDeclaration>();
    const noteMethod = (declaration: ts.Declaration | undefined) => {
      if (declaration && ts.isMethodDeclaration(declaration)) methods.add(declaration);
    };
    const notePropertyAtPath = (from: ts.Expression, path: readonly string[], depth = 0): void => {
      if (depth >= 8) return;
      const value = invokedExpression(from);
      const alternative = branchAlternatives(value);
      if (alternative) {
        for (const branch of alternative) notePropertyAtPath(branch, path, depth + 1);
        return;
      }
      const originatingValue = ts.isIdentifier(value) ? constantInitializer(value) : undefined;
      if (originatingValue) {
        notePropertyAtPath(originatingValue, path, depth + 1);
        return;
      }
      if (path.length > 1 && ts.isObjectLiteralExpression(value)) {
        const entry = literalMembers(value)?.get(path[0]!);
        if (entry && ts.isPropertyAssignment(entry)) {
          notePropertyAtPath(entry.initializer, path.slice(1), depth + 1);
          return;
        }
      }
      let current = checker.getTypeAtLocation(value);
      let property: ts.Symbol | undefined;
      for (const key of path) {
        property = checker.getPropertyOfType(current, key);
        if (!property) return;
        current = checker.getTypeOfSymbolAtLocation(property, value);
      }
      noteMethod(property?.valueDeclaration);
    };
    const visitAssignment = (object: ts.ObjectLiteralExpression, from: ts.Expression, path: readonly string[]) => {
      if (path.length >= 8) return;
      for (const entry of object.properties) {
        const key = entry.name && staticPropertyName(entry.name);
        if (key === undefined || key === "__proto__") continue;
        const route = [...path, key];
        const assigned = ts.isPropertyAssignment(entry) ? unwrapExpression(entry.initializer) : undefined;
        if (assigned && ts.isObjectLiteralExpression(assigned)) {
          visitAssignment(assigned, from, route);
        } else {
          notePropertyAtPath(from, route);
        }
      }
    };
    const complete = visitBounded(sourceFile, node => {
      if (ts.isClassLike(node)) {
        const base = localBaseClass(node);
        if (base) {
          const descendants = childClasses.get(base);
          if (descendants) descendants.push(node);
          else childClasses.set(base, [node]);
        }
      }
      if (ts.isBindingElement(node)) {
        const path: string[] = [];
        let current: ts.Node = node;
        while (ts.isBindingElement(current) && path.length < 8) {
          const key = bindingPropertyKey(current);
          if (!key) break;
          path.unshift(key.text);
          current = current.parent.parent;
        }
        if (ts.isVariableDeclaration(current) && current.initializer) {
          notePropertyAtPath(current.initializer, path);
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const left = unwrapExpression(node.left);
        if (ts.isObjectLiteralExpression(left)) visitAssignment(left, node.right, []);
      }
      if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
      const parent = node.parent;
      if (ts.isCallExpression(parent) && parent.expression === node && memberOf(node.expression)?.name !== "prototype") return;
      const property = memberOf(node);
      if (!property) return;
      const declaration = checker.getPropertyOfType(checker.getTypeAtLocation(property.receiver), property.name)?.valueDeclaration;
      if (!declaration || !ts.isMethodDeclaration(declaration)) return;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node &&
          ["call", "apply", "bind"].includes(parent.name.text) &&
          ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
        const receiver = parent.parent.arguments[0];
        const instance = receiver && unwrapExpression(receiver);
        if (instance?.kind === ts.SyntaxKind.ThisKeyword && lexicalThisMember(instance)?.owner === declaration.parent) return;
      }
      methods.add(declaration);
    }, 600_000);
    reboundClassMethods = complete ? methods : null;
    return reboundClassMethods?.has(member) ?? true;
  }

  function stableBindingReceiver(initializer: ts.Expression): boolean {
    const scope = lexicalThisMember(initializer);
    if (!scope || ts.isConstructorDeclaration(scope.member) || classMethodMayHaveForeignReceiver(scope.member)) return false;
    let owner: ts.ClassLikeDeclaration | undefined = scope.owner;
    for (let depth = 0; owner && depth < 16; depth++) {
      const constructors = owner.members.filter(ts.isConstructorDeclaration).filter(member => member.body);
      const setup = constructors.length === 1 ? constructorExpressionsFor(constructors[0]!) : undefined;
      if (hasClassBindingDecorators(owner) || (constructors.length !== 0 && (!setup || setup.replacesReceiver))) return false;
      if (!owner.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)) return true;
      owner = localBaseClass(owner);
    }
    return false;
  }

  function classLiteralBindingTarget(binding: ts.BindingElement): {
    key: ts.Expression;
    target: ReferenceTarget;
  } | undefined {
    if (hasDirectEval) return undefined;
    const key = bindingPropertyKey(binding);
    if (!key) return undefined;
    const route = [{binding, key: key.text}];
    let owner = binding.parent.parent;
    while (ts.isBindingElement(owner)) {
      if (owner.initializer || route.length >= 8) return undefined;
      const parentKey = bindingPropertyKey(owner);
      if (!parentKey) return undefined;
      route.unshift({binding: owner, key: parentKey.text});
      owner = owner.parent.parent;
    }
    if (!ts.isVariableDeclaration(owner) || !owner.initializer) return undefined;
    const initializer = unwrapExpression(owner.initializer);
    if (!classDataPath(initializer, false)?.length || !stableBindingReceiver(initializer)) return undefined;
    const names: string[] = [];
    for (const element of route) {
      if (!ts.isObjectBindingPattern(element.binding.parent)) return undefined;
      for (const earlier of element.binding.parent.elements) {
        if (earlier === element.binding) break;
        const earlierKey = bindingPropertyKey(earlier);
        if (!earlierKey || earlier.initializer || !ts.isIdentifier(earlier.name) ||
            !classLiteralFieldTarget(initializer, [...names, earlierKey.text])) return undefined;
      }
      names.push(element.key);
    }
    const target = classLiteralFieldTarget(initializer, names);
    return target === undefined ? undefined : {key, target};
  }

  const indexedFieldTarget = (node: ts.PropertyAccessExpression): ReferenceTarget | undefined => {
    if (classFields.size === 0) return undefined;
    if (hasTypeAnnotations) {
      const member = checker.getSymbolAtLocation(node.name);
      const declaration = member?.valueDeclaration;
      // A transient checker symbol can still point to the source field's declaration.
      const name = declaration === undefined ? undefined : classFieldDeclarations.get(declaration);
      if (name !== undefined) return { calleeName: name };
    }
    const target = resolveReference(node, false, 0, hasTypeAnnotations);
    if (target === undefined || target.bindingKey !== undefined) return undefined;
    if (target.memberPath === undefined) return classFields.has(target.calleeName) ? target : undefined;
    return target.memberPath.length === 1 && classFieldMembers.has(JSON.stringify([
      target.calleeName, target.memberPath[0], target.instanceMember !== 0
    ])) ? target : undefined;
  };
  const callableResult = (call: ts.CallExpression): ts.Expression | undefined => {
    const callee = invokedExpression(call.expression);
    if (!ts.isIdentifier(callee)) return undefined;
    const symbol = checker.getSymbolAtLocation(callee);
    const declaration = symbol?.valueDeclaration;
    if (symbol?.declarations?.length !== 1 || declaration === undefined) return undefined;
    let callable: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;
    if (ts.isFunctionDeclaration(declaration)) callable = declaration;
    else if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined &&
        ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) {
      const initializer = unwrapExpression(declaration.initializer);
      if (!ts.isArrowFunction(initializer) && !ts.isFunctionExpression(initializer)) return undefined;
      callable = initializer;
    } else return undefined;
    if (callable.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
        (!ts.isArrowFunction(callable) && callable.asteriskToken !== undefined)) return undefined;
    const body = callable.body;
    if (body === undefined || !ts.isBlock(body)) return body;
    return body.statements.length === 1 && ts.isReturnStatement(body.statements[0]!)
      ? body.statements[0].expression : undefined;
  };
  const callableNames = new Set(pendingDeclarations.filter(({ fact }) =>
    fact.declarationKind === "function" || fact.declarationKind === "method"
  ).map(({ fact }) => fact.name));
  const collectCallableTargets = (
    input: ts.Expression, targets: Map<string, ReferenceTarget>, depth = 0
  ): boolean => {
    if (depth >= 6) return false;
    const callee = invokedExpression(input);
    const branches = branchAlternatives(callee);
    if (branches !== undefined) {
      const covered = branches.map((branch) => collectCallableTargets(branch, targets, depth + 1));
      return covered.every(Boolean);
    }
    if (ts.isCallExpression(callee)) {
      const result = callableResult(callee);
      return result !== undefined && collectCallableTargets(result, targets, depth + 1);
    }
    const named = ts.isArrowFunction(callee) || ts.isFunctionExpression(callee) ? owners.get(callee)?.[0] : undefined;
    const target = named === undefined ? resolveReference(callee, true, 0, true) : { calleeName: named };
    if (target === undefined ||
        (target.instanceMember !== undefined && target.instanceMember === (target.memberPath?.length ?? 0))) return false;
    if (target.bindingKey === undefined && target.memberPath === undefined && !callableNames.has(target.calleeName)) {
      const initializer = ts.isIdentifier(callee) ? constantInitializer(callee) : undefined;
      const value = initializer === undefined ? undefined : unwrapExpression(initializer);
      if (value === undefined || (!ts.isArrowFunction(value) && !ts.isFunctionExpression(value))) return false;
    }
    targets.set(JSON.stringify(target), target);
    return true;
  };

  const executorBindings = new WeakMap<ts.ArrowFunction | ts.FunctionExpression, ReadonlySet<string> | null>();
  function executorRedeclarations(executor: ts.ArrowFunction | ts.FunctionExpression): ReadonlySet<string> | null {
    const cached = executorBindings.get(executor);
    if (cached !== undefined) return cached;
    const names = new Set<string>();
    const checkArguments = ts.isFunctionExpression(executor);
    const pending: { node: ts.Node; executorScope: boolean }[] = [{ node: executor.body, executorScope: true }];
    let budget = 20_000;
    while (pending.length) {
      if (--budget < 0) {
        executorBindings.set(executor,null);
        return null;
      }
      const {node,executorScope} = pending.pop()!;
      if (executorScope && ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);
      if (ts.isClassLike(node) || (ts.isFunctionLike(node) && !(checkArguments && ts.isArrowFunction(node)))) continue;
      if (executorScope && ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) &&
          !(node.parent.flags & ts.NodeFlags.BlockScoped)) {
        for (const name of bindingIdentifiers(node.name)) names.add(name.text);
      }
      if (checkArguments && ts.isIdentifier(node) && node.text === "arguments") {
        executorBindings.set(executor,null);
        return null;
      }
      ts.forEachChild(node, child => { pending.push({node:child,executorScope:executorScope && !ts.isArrowFunction(node)}); });
    }
    executorBindings.set(executor,names);
    return names;
  }
  function promiseSettlementTarget(input: ts.Expression, depth = 0):
    (ReferenceTarget & Required<Pick<CallFact, "promiseSettlement">>) | undefined {
    if (depth >= 6 || !hasPromise || promiseConstructorModified || hasDirectEval || hasUnexaminedWrite) return undefined;
    const callee = invokedExpression(input);
    if (ts.isConditionalExpression(callee)) {
      const yes = promiseSettlementTarget(callee.whenTrue, depth + 1);
      const no = promiseSettlementTarget(callee.whenFalse, depth + 1);
      if (!yes || !no) return undefined;
      return {...yes, calleeName:"<promise-settlement>",
        promiseSettlement:yes.promiseSettlement === no.promiseSettlement ? yes.promiseSettlement : "either"};
    }
    if (!ts.isIdentifier(callee)) return undefined;
    const symbol = checker.getSymbolAtLocation(callee);
    if (symbol?.declarations?.length !== 1 || writtenBindings.has(symbol)) return undefined;
    const origin = aliasRoot(symbol);
    const parameter = origin.valueDeclaration;
    if (origin.declarations?.length !== 1 || writtenBindings.has(origin) || !parameter || !ts.isParameter(parameter) ||
        !ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.initializer) return undefined;
    const executor = parameter.parent;
    if (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor)) return undefined;
    const slot = executor.parameters.indexOf(parameter);
    if (slot < 0 || slot > 1) return undefined;
    let argument: ts.Expression = executor;
    while (ts.isParenthesizedExpression(argument.parent)) argument = argument.parent;
    const construction = argument.parent;
    if (!ts.isNewExpression(construction) || construction.arguments?.[0] !== argument) return undefined;
    const constructor = unwrapExpression(construction.expression);
    if (!ts.isIdentifier(constructor) || constructor.text !== "Promise" ||
        checker.getSymbolAtLocation(constructor) !== undefined) return undefined;
    // Function and var redeclarations can replace the same binding. In
    // non-strict functions, accessing arguments also opens a write path.
    const redeclarations = executorRedeclarations(executor);
    if (redeclarations === null || redeclarations.has(parameter.name.text)) return undefined;
    for (let scope: ts.Node | undefined = callee.parent; scope; scope = scope.parent) {
      if (ts.isWithStatement(scope)) return undefined;
    }
    return {calleeName:callee.text,runtimeBoundary:"ecmascript",runtimeDeclared:true,
      promiseSettlement:slot===0 ? "resolve" : "reject"};
  }

  function isMockHistoryArrayCall(member: ReturnType<typeof memberOf>): boolean {
    const history = member && runtimeArrayMethods.has(member.name) ? memberOf(unwrapExpression(member.receiver)) : undefined;
    return history?.name === "calls" && memberOf(unwrapExpression(history.receiver))?.name === "mock";
  }
  const recordReference = (
    node: ts.Expression,
    callerName: string | undefined,
    relation: NonNullable<CallFact["relation"]>,
    includeUnresolved: boolean,
    callSite?: ts.CallExpression | ts.NewExpression,
    provenTarget?: ReferenceTarget,
    inferredCallable = false
  ): void => {
    const property = memberOf(node);
    const receiver = property === undefined ? node : unwrapExpression(property.receiver);
    const symbol = ts.isIdentifier(receiver) ? checker.getSymbolAtLocation(receiver) : undefined;
    const bindingReassigned = symbol !== undefined && writtenBindings.has(symbol);
    const derived = symbol === undefined ? undefined : derivedBindings.get(symbol);
    const iterationModified = relation === "calls" && runtimeIterationModified(node);
    const runtime = relation === "calls" && property !== undefined && !iterationModified && !isMockHistoryArrayCall(property)
      ? runtimeMember(property.receiver, property.name) : undefined;
    let target: ReferenceTarget | undefined = provenTarget ?? (runtime !== undefined && runtime !== "factory" && property !== undefined
      ? { calleeName: property.name, runtimeBoundary: "ecmascript",
          ...(runtime === "declared" ? { runtimeDeclared: true } : {}) }
      : relation === "calls" && derived !== undefined &&
      (ts.isIdentifier(node) || (property !== undefined && derived.methods?.has(property.name)))
        ? { calleeName: node.getText(sourceFile), bindingKey: derived.key }
        : resolveReference(node, relation === "calls", 0, relation === "calls"));
    if (relation === "calls" && target?.instanceMember !== undefined &&
        target.instanceMember === (target.memberPath?.length ?? 0)) target = undefined;
    if (target === undefined && relation === "calls") {
      if (ts.isIdentifier(node) && intrinsicCallables.has(node.text) &&
          checker.getSymbolAtLocation(node) === undefined) {
        target = { calleeName: node.text, runtimeBoundary: "ecmascript" };
      } else if (property !== undefined && ts.isIdentifier(receiver) &&
          checker.getSymbolAtLocation(receiver) === undefined &&
          !staticReplaced(receiver.text, property.name) && intrinsicStaticMethods.get(receiver.text)?.has(property.name)) {
        target = {
          calleeName: `${receiver.text}.${property.name}`,
          runtimeBoundary: receiver.text === "console" ? "console" : "ecmascript"
        };
      }
    }
    if (target === undefined && !includeUnresolved) return;
    if (target !== undefined && target.calleeName === callerName && target.bindingKey === undefined &&
        target.memberPath === undefined &&
        relation === "references") return;
    const profileConstraint = relation === "calls"
      ? extractProfileConstraint(callSite ?? node.parent, readsNodeFiles ? checker : undefined)
      : undefined;
    const processSite = relation === "calls" ? nodeProcessSite(node) : undefined;
    const initializer = relation === "calls" && ts.isIdentifier(node) ? constantInitializer(node) : undefined;
    const value = initializer && unwrapExpression(initializer);
    const boundInvocationCandidate = value && ts.isCallExpression(value) && memberOf(value.expression)?.name === "bind";
    calls.push({
      ...(boundInvocationCandidate ? { boundInvocationCandidate: true as const } : {}),
      ...(iterationModified ? {runtimeIterationModified:true as const} : {}),
      ...(relation === "calls" && receiverMemberModified(node) ? {receiverMemberModified:true as const} : {}),
      ...(bindingReassigned ? {bindingReassigned: true as const} : {}),
      ...(callerName === undefined ? {} : { callerName }),
      ...(processSite ? {nodeProcessSite: processSite} : {}),
      ...(relation === "calls" && nodeVersionModified(node) ? {nodeVersionModified: true as const} : {}),
      ...(relation === "calls" && nodeBufferUntrusted(node) ? {nodeBufferUntrusted: true as const} : {}),
      ...(relation === "calls" && binaryRuntimeUntrusted(node, callSite !== undefined && ts.isNewExpression(callSite))
        ? {binaryRuntimeUntrusted: true as const} : {}),
      ...(target ?? { calleeName: node.getText(sourceFile), unresolved: true }),
      ...(relation === "calls" ? {} : { relation }),
      ...(relation === "references" && ts.isPartOfTypeNode(node) ? { typeReference: true as const } : {}),
      ...(inferredCallable ? { inferredCallable: true } : {}),
      ...(profileConstraint === undefined ? {} : { profileConstraint }),
      location: sourceLocation(sourceFile, relation === "calls" ? callSite ?? node.parent : node)
    });
  };

  function runnerModuleReplaced(node: ts.CallExpression, packageName: string): boolean {
    const callee = unwrapExpression(node.expression);
    const method = memberOf(callee);
    const argument = node.arguments[0];
    if (argument && ts.isStringLiteralLike(argument) && argument.text === packageName &&
        (callee.kind === ts.SyntaxKind.ImportKeyword || isKnownRequire(node))) return true;
    const specifier = argument && ts.isCallExpression(argument) &&
      argument.expression.kind === ts.SyntaxKind.ImportKeyword ? argument.arguments[0] : argument;
    if (!method || !["mock", "doMock", "setMock", "unstable_mockModule"].includes(method.name) ||
        !specifier || !ts.isStringLiteralLike(specifier) || specifier.text !== packageName) return false;
    return testRunnerObject(method.receiver) !== undefined;
  }
  const stableTestBindings = new Map<ts.Symbol | string, boolean>();
  function stableTestFactory(root: ts.Identifier, packageName?: string): boolean {
    const symbol = checker.getSymbolAtLocation(root);
    const key = packageName ? "package:" + packageName : symbol ?? root.text;
    const cached = stableTestBindings.get(key);
    if (cached !== undefined) return cached;
    const aliases = new Set([root.text]);
    if (packageName) {
      for (const fact of imports) {
        if (fact.moduleSpecifier !== packageName || fact.typeOnly) continue;
        for (const binding of fact.bindings) {
          if (!binding.typeOnly && (binding.importedName === "*" || jestParameterizedTests.has(binding.importedName) ||
              vitestParameterizedTests.has(binding.importedName))) aliases.add(binding.localName);
        }
      }
    }
    const stable = !hasDirectEval && visitBounded(sourceFile, node => {
      if (packageName && ts.isCallExpression(node) && runnerModuleReplaced(node, packageName)) return "stop";
      if (!ts.isIdentifier(node) || !aliases.has(node.text)) return;
      if (packageName ? getPackageBinding(node)?.moduleSpecifier !== packageName :
          checker.getSymbolAtLocation(node) !== symbol) return;
      const parent = node.parent;
      if (ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent) || ts.isTypeQueryNode(parent) ||
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node)) return;
      let use: ts.Expression = node;
      while (true) {
        if (assigned(use) || ts.isDeleteExpression(use.parent)) return "stop";
        const next = use.parent;
        if ((ts.isCallExpression(next) && next.expression === use) ||
            (ts.isTaggedTemplateExpression(next) && next.tag === use)) {
          const member = memberOf(unwrapExpression(use));
          return member && ["valueOf", "__defineGetter__", "__defineSetter__"].includes(member.name) ? "stop" : undefined;
        }
        if ((ts.isPropertyAccessExpression(next) || ts.isElementAccessExpression(next) ||
            ts.isParenthesizedExpression(next) || ts.isNonNullExpression(next) ||
            ts.isAsExpression(next) || ts.isTypeAssertionExpression(next)) && next.expression === use) {
          use = next;
          continue;
        }
        // Registration functions are mutable objects. An alias or an argument
        // can expose a method replacement even when the import itself is fixed.
        return "stop";
      }
    }, 80_000);
    stableTestBindings.set(key, stable);
    return stable;
  }

  const admittedCommonJs = new Set<ts.BinaryExpression>();
  let commonJsUninitializedExport = false;
  let commonJsUnsafeProvider = false;
  let commonJsNodeGuarded = false;
  if (commonJs && !hasDirectEval && /\b(?:exports|module)\b/u.test(sourceText)) {
    let implicitObject: {statement: ts.BinaryExpression; nodeGuard: true | undefined} | undefined;
    let explicitModuleValue = false;
    function beforeInitialization(value: ts.Identifier): boolean {
      const declaration = bindingAt(checker, value)?.valueDeclaration;
      return declaration !== undefined && declaration.getSourceFile() === sourceFile &&
        (ts.isVariableDeclaration(declaration) || ts.isClassDeclaration(declaration)) &&
        declaration.end > value.getStart(sourceFile);
    }
    function readsUninitializedValue(expression: ts.Expression): boolean {
      let found = false;
      visitBounded(expression, node => {
        if (ts.isFunctionLike(node)) return "skip";
        if (ts.isIdentifier(node) && isValueIdentifier(node) && beforeInitialization(node)) {
          found = true;
          return "stop";
        }
      }, 4_096);
      return found;
    }
    function bindingName(expression: ts.Expression): string | undefined {
      if (!ts.isIdentifier(expression) || beforeInitialization(expression)) return undefined;
      const symbol = bindingAt(checker, expression);
      if (!symbol || writtenBindings.has(symbol)) return undefined;
      const local = pendingDeclarations.find(item => item.nameNode && ts.isIdentifier(item.nameNode) &&
        item.fact.name === expression.text && bindingAt(checker, item.nameNode) === symbol &&
        !["interface", "type_alias"].includes(item.fact.declarationKind));
      return local?.fact.name;
    }
    function publishCommonJsValue(
      expression: ts.Expression | ts.MethodDeclaration, exportedName: string, role: NonNullable<ExportFact["commonJs"]>,
      site: ts.Node, directNamedExport = false, nodeGuard = false
    ): void {
      const callable = ts.isArrowFunction(expression) || ts.isFunctionExpression(expression) || ts.isMethodDeclaration(expression);
      const existing = ts.isMethodDeclaration(expression) ? undefined : bindingName(expression);
      const synthetic = role === "module-value" ? "module.exports" :
        /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(exportedName) ? `module.exports.${exportedName}` :
          `module.exports[${JSON.stringify(exportedName)}]`;
      if (existing === undefined) {
        addDeclaration(synthetic, callable ? "method" : "property", expression, undefined, expression,
          undefined, role === "property" ? {owner: "module.exports", name: exportedName} : undefined);
      }
      exports.push({localName: existing ?? synthetic, exportedName, location: sourceLocation(sourceFile, site),
        typeOnly: false, commonJs: role,
        ...(nodeGuard ? {commonJsNodeGuard: true as const} : {}),
        ...(directNamedExport && !["default", "module.exports"].includes(exportedName) ? {commonJsEsmName: true as const} : {})});
    }
    const selected = staticCommonJsAssignments(sourceFile, checker);
    if (selected === undefined) commonJsUnsafeProvider = true;
    const assignments = selected ?? [];
    commonJsNodeGuarded = assignments.some(assignment => assignment.nodeGuard);
    for (const {statement, name, esmNamed, nodeGuard, moduleValueAlias} of assignments) {
      if (nodeGuard && !includeNodeCommonJsGuards) continue;
      const expression = unwrapExpression(statement.right);
      if (readsUninitializedValue(expression)) {
        commonJsUninitializedExport = true;
        continue;
      }
      if (ts.isIdentifier(expression)) {
        const local = bindingAt(checker, expression);
        if (local && (runtimeWrites.has(aliasRoot(local)) || (moduleValueAlias && nonExtensibleValues.has(aliasRoot(local))))) {
          commonJsUnsafeProvider = true;
        }
      }
      if (name !== undefined && prototypeMemberChanged("object", name)) {
        commonJsUnsafeProvider = true;
        continue;
      }
      if (moduleValueAlias && (!explicitModuleValue || !ts.isIdentifier(expression) ||
          !isFreshCommonJsCallable(expression, checker) || commonJsUnsafeProvider ||
          prototypeMemberChanged("function", "default"))) {
        commonJsUnsafeProvider = true;
        continue;
      }
      if (ts.isObjectLiteralExpression(expression)) {
        const members = literalMembers(expression);
        if (members === undefined || members.has("__proto__") || [...members.values()].some(field =>
          !ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field) && !ts.isMethodDeclaration(field))) continue;
        publishCommonJsValue(expression, name ?? "default", name === undefined ? "module-value" : "property", statement, esmNamed, nodeGuard);
        if (name === undefined) {
          for (const [key, field] of members) {
            if (ts.isPropertyAssignment(field)) publishCommonJsValue(unwrapExpression(field.initializer), key, "property", field, false, nodeGuard);
            else if (ts.isShorthandPropertyAssignment(field)) publishCommonJsValue(field.name, key, "property", field, false, nodeGuard);
            else if (ts.isMethodDeclaration(field)) publishCommonJsValue(field, key, "property", field, false, nodeGuard);
          }
        }
      } else if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression) ||
          ts.isArrayLiteralExpression(expression) || ts.isLiteralExpression(expression) ||
          [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(expression.kind) ||
          bindingName(expression) !== undefined) {
        publishCommonJsValue(expression, name ?? "default", name === undefined ? "module-value" : "property", statement, esmNamed, nodeGuard);
      } else continue;
      admittedCommonJs.add(statement);
      if (name !== undefined) implicitObject ??= {statement, nodeGuard};
      else explicitModuleValue = true;
    }
    if (implicitObject && !explicitModuleValue) {
      const {statement, nodeGuard} = implicitObject;
      addDeclaration("module.exports", "property", statement.left, undefined, null);
      exports.push({localName: "module.exports", exportedName: "default", location: sourceLocation(sourceFile, statement),
        typeOnly: false, commonJs: "module-value", commonJsInitialObject: true,
        ...(nodeGuard ? {commonJsNodeGuard: true as const} : {})});
    }
  }

  const bindingReads: {node: ts.BindingElement; caller: string | undefined}[] = [];
  const visit = (node: ts.Node, callerName?: string): void => {
    const namedOwners = owners.get(node);
    if (namedOwners !== undefined && namedOwners.length > 1) {
      // All destructured bindings depend on the initializer.
      for (const name of namedOwners) ts.forEachChild(node, (child) => visit(child, name));
      return;
    }
    const nextCaller = namedOwners?.[0] ?? callerName;
    const introducedCallable = prototypeMethods.get(node) ?? (frozenCallables.has(node) ? node : undefined) ??
      (ts.isVariableDeclaration(node) && callbackInitializers.has(node) ? node.name : undefined);
    if (introducedCallable !== undefined && nextCaller !== undefined && callerName !== nextCaller) {
      calls.push({
        ...(callerName === undefined ? {} : { callerName }),
        calleeName: nextCaller,
        relation: "references",
        location: sourceLocation(sourceFile, introducedCallable)
      });
    }

    if (hasFileSystemBindings && !workspaceFilesMayChange && ts.isIdentifier(node)) {
      workspaceFilesMayChange = canChangeWorkspaceFiles(node);
    }
    if (!importedPrototypeMayChange && importedSymbols.size > 0 &&
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      importedPrototypeMayChange = importedPrototypeAccess(node);
    }

    if (ts.isCallExpression(node)) {
      if (!workspaceFilesMayChange) workspaceFilesMayChange = loadsFileSystemWithProcess(node);
      const resources = workspaceRead(node);
      if (resources?.length) {
        for (const { targetPath, site, viaArrayMap } of resources) {
          staticFileReads.push({ targetPath, location: sourceLocation(sourceFile, site),
            ...(viaArrayMap === undefined ? {} : { viaArrayMap }) });
        }
      } else if (readsNodeFiles) {
        const moduleRead = moduleRelativeResourceRead(node);
        if (moduleRead !== undefined) staticFileReads.push(moduleRead);
      }
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        const pinnedSpecifier = argument === undefined ? undefined : constantSpecifier(argument);
        const derived = pinnedSpecifier === undefined ? computedModuleSpecifiers(checker, node, input.path) : undefined;
        const specifiers = pinnedSpecifier === undefined ? derived?.specifiers ?? finiteImportSpecifiers(checker, node) : [pinnedSpecifier.value];
        if (specifiers?.length) {
          const branch = extractProfileConstraint(node);
          const profileConstraint: ProfileConstraint | undefined = derived?.nodeUrl ? {
            ...branch, expression: [branch?.expression, "Node file URL import"].filter(Boolean).join(" && "),
            targets: branch?.targets?.filter(t => t === "node") ?? ["node"]
          } : branch;
          for (const moduleSpecifier of specifiers) imports.push({
            moduleSpecifier,
            // A template does not bind its namespace to a unique module.
            bindings: pinnedSpecifier === undefined ? [] : dynamicBindings.get(node) ?? [],
            location: sourceLocation(sourceFile, node),
            dynamic: true,
            ...(pinnedSpecifier === undefined ? { finiteTemplate: true } : {}),
            ...(pinnedSpecifier?.binding === undefined ? {} : { constantSpecifier: pinnedSpecifier.binding }),
            typeOnly: false,
            ...(nextCaller === undefined ? {} : { ownerName: nextCaller }),
            ...(profileConstraint === undefined ? {} : { profileConstraint })
          });
        } else {
          recordUnknown("TS_EXTRACT_DYNAMIC_IMPORT_ARGUMENT_NONLITERAL", node);
        }
      } else if (isKnownRequire(node)) {
        const argument = node.arguments[0];
        if (argument !== undefined && ts.isStringLiteralLike(argument)) {
          const profileConstraint = extractProfileConstraint(node);
          imports.push({
            moduleSpecifier: argument.text,
            bindings: requireBindings.get(node) ?? [],
            location: sourceLocation(sourceFile, node),
            dynamic: false,
            commonJs: true,
            ...(requireBases.has(node) ? { requireBase: requireBases.get(node)! } : {}),
            typeOnly: false,
            ...(profileConstraint === undefined
              ? {}
              : { profileConstraint })
          });
        } else {
          recordUnknown("TS_EXTRACT_REQUIRE_ARGUMENT_NONLITERAL", node);
        }
      } else {
        const computed = computedImportTargets(checker, node, input.path);
        if (computed?.length) computedImportCalls.push({location: sourceLocation(sourceFile, node), targets: computed});
        const moduleSpecifier = loaderImport(checker, node, input.path);
        if (moduleSpecifier && !extractProfileConstraint(node)) imports.push({moduleSpecifier, bindings: [],
          dynamic: true, finiteTemplate: true, typeOnly: false, location: sourceLocation(sourceFile, node),
          profileConstraint: {expression: "Node file URL loader", targets: ["node"]},
          ...(nextCaller === undefined ? {} : {ownerName: nextCaller})});
        const callee = invokedExpression(node.expression);
        const member = memberOf(callee);
        const mockHistoryCall = isMockHistoryArrayCall(member);
        const factoryRuntimeCandidate = member !== undefined && !mockHistoryCall && !runtimeIterationModified(callee) &&
          runtimeMember(member.receiver, member.name) === "factory";
        const registration = parameterizedTestBase(callee, memberOf) ??
          (member && ["each", "for"].includes(member.name) ? parameterizedTestBase(node, memberOf) : undefined);
        const directTest = registration?.test && ts.isIdentifier(registration.test) ? registration.test : undefined;
        const jestRegistration = directTest && registration?.method === "each" &&
          jestParameterizedTests.has(directTest.text) &&
          (!registration.concurrent || directTest.text === "it" || directTest.text === "test") &&
          checker.getSymbolAtLocation(directTest) === undefined && stableTestFactory(directTest);
        let testRegistration: ReferenceTarget | undefined;
        if (registration && !jestRegistration && !receiverMemberModified(registration.factory) && !hasDirectEval) {
          const namespace = memberOf(registration.test);
          const receiver = namespace ? unwrapExpression(namespace.receiver) : registration.test;
          const binding = ts.isIdentifier(receiver) ? getPackageBinding(receiver) : undefined;
          const test = namespace ? binding?.importedName === "*" ? namespace.name : undefined : binding?.importedName;
          const supported = test && (binding?.moduleSpecifier === "vitest" ? vitestParameterizedTests.has(test) :
            binding?.moduleSpecifier === "@jest/globals" && registration.method === "each" &&
              jestParameterizedTests.has(test) && (!registration.concurrent || test === "it" || test === "test"));
          if (binding && ts.isIdentifier(receiver) && supported && stableTestFactory(receiver, binding.moduleSpecifier)) {
            testRegistration = {calleeName: `${test}.${registration.method}`, bindingKey: binding.key,
              externalCallPackage: binding.moduleSpecifier};
          }
        }
        const anonymous = ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)
          ? owners.get(callee)?.[0] : undefined;
        const proven = testRegistration ?? (sourceHasRunnerModules ? vitestMatcherTarget(member) : undefined) ??
          (anonymous !== undefined ? { calleeName: anonymous } :
          callee.kind === ts.SyntaxKind.SuperKeyword ? baseConstructor(node) :
            member !== undefined ? zodCallTarget(callee, memberOf, getPackageBinding, constantInitializer) : promiseSettlementTarget(callee));
        if (computed?.length) {
          const profileConstraint = extractProfileConstraint(node);
          calls.push({calleeName: ts.isIdentifier(callee) ? callee.text : "<computed-export>", unresolved: true,
            location: sourceLocation(sourceFile, node), ...(nextCaller === undefined ? {} : {callerName: nextCaller}),
            ...(profileConstraint ? {profileConstraint} : {})});
        } else if (jestRegistration || (!mockHistoryCall && isJestGlobalCallee(callee, checker))) {
          const explicitJestApi = explicitJestEnvironment ? jestRegistration ? "global" : builtinJestCall(callee) : undefined;
          const profileConstraint = extractProfileConstraint(node);
          calls.push({
            ...(nextCaller === undefined ? {} : { callerName: nextCaller }),
            calleeName: jestRegistration ? `${directTest.text}.each` : callee.getText(sourceFile),
            unresolved: true,
            jestGlobalCandidate: true,
            ...(explicitJestApi === undefined ? {} : { explicitJestApi }),
            ...(profileConstraint === undefined ? {} : { profileConstraint }),
            location: sourceLocation(sourceFile, node)
          });
        } else if (proven !== undefined || !factoryRuntimeCandidate && (ts.isIdentifier(callee) || (member !== undefined &&
            (ts.isIdentifier(unwrapExpression(member.receiver)) || runtimeMember(member.receiver, member.name) ||
              resolveReference(callee, false, 0, true) !== undefined)) ||
            (ts.isPropertyAccessExpression(callee) && ts.isPrivateIdentifier(callee.name) &&
              resolveReference(callee) !== undefined))) {
          recordReference(callee, nextCaller, "calls", true, node, proven);
        } else {
          if (branchAlternatives(callee) !== undefined || ts.isCallExpression(callee)) {
            const targets = new Map<string, ReferenceTarget>();
            const covered = collectCallableTargets(callee, targets);
            for (const target of targets.values()) recordReference(callee, nextCaller, "calls", false, node, target, true);
            if (covered && targets.size > 0) {
              ts.forEachChild(node, (child) => visit(child, nextCaller));
              return;
            }
          }
          recordUnknown("TS_EXTRACT_CALL_CALLEE_UNSUPPORTED");
          const profileConstraint = extractProfileConstraint(node, readsNodeFiles ? checker : undefined);
          const processSite = nodeProcessSite(callee);
          unmodeledMemberCalls.push({
            ...(factoryRuntimeCandidate ? {factoryRuntimeCandidate: true as const} : {}),
            ...(runtimeIterationModified(callee) ? {runtimeIterationModified:true as const} : {}),
            ...(receiverMemberModified(callee) ? {receiverMemberModified:true as const} : {}),
            ...(processSite ? {nodeProcessSite: processSite} : {}),
            ...(nodeVersionModified(callee) ? {nodeVersionModified: true as const} : {}),
            ...(nodeBufferUntrusted(callee) ? {nodeBufferUntrusted: true as const} : {}),
            ...(binaryRuntimeUntrusted(callee) ? {binaryRuntimeUntrusted: true as const} : {}),
            calleeName: member?.name ?? "<dynamic-call>",
            ...(nextCaller === undefined ? {} : { callerName: nextCaller }),
            ...(profileConstraint === undefined ? {} : { profileConstraint }),
            location: sourceLocation(sourceFile, node)
          });
        }
      }
    } else if (
      ts.isJsxOpeningElement(node) ||
      ts.isJsxSelfClosingElement(node)
    ) {
      const tag = node.tagName;
      if (
        ((ts.isIdentifier(tag) && /^[A-Z]/u.test(tag.text)) ||
          ts.isPropertyAccessExpression(tag)) &&
        nextCaller !== undefined
      ) {
        recordReference(tag, nextCaller, "references", true);
      }
    } else if (
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName)
    ) {
      const symbol = checker.getSymbolAtLocation(node.typeName);
      if (((symbol?.declarations?.length ?? 0) === 0 &&
          intrinsicTypes.has(node.typeName.text)) ||
          symbol?.declarations?.some(ts.isTypeParameterDeclaration) ||
          (node.typeName.text === "const" &&
            (ts.isAsExpression(node.parent) || ts.isTypeAssertionExpression(node.parent)))) {
        // A compiler-provided type or locally bound type parameter has no
        // workspace declaration to resolve. Its type arguments are still visited.
      } else {
        recordReference(node.typeName, nextCaller, "references", true);
      }
    } else if (ts.isNewExpression(node)) {
      const callee = invokedExpression(node.expression);
      const anonymous = ts.isFunctionExpression(callee) ? owners.get(callee)?.[0] : undefined;
      if (anonymous !== undefined || ts.isIdentifier(callee) ||
          ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        recordReference(callee, nextCaller, "calls", true, node,
          anonymous === undefined ? undefined : { calleeName: anonymous });
      } else {
        recordUnknown("TS_EXTRACT_NEW_CALLEE_UNSUPPORTED", node);
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ((ts.isPropertyAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression) &&
        (node.left.expression.text === "module" ||
          node.left.expression.text === "exports")) ||
        (ts.isElementAccessExpression(node.left) &&
          ts.isIdentifier(node.left.expression) &&
          (node.left.expression.text === "module" ||
            node.left.expression.text === "exports")))
    ) {
      if (!admittedCommonJs.has(node)) recordUnknown("TS_EXTRACT_COMMONJS_EXPORT_ASSIGNMENT", node);
    } else if (ts.isBindingElement(node)) {
      if (bindingPropertyKey(node)) bindingReads.push({node, caller: nextCaller});
    } else if (
      (ts.isIdentifier(node) && isValueIdentifier(node)) ||
      ts.isPropertyAccessExpression(node) ||
      (ts.isElementAccessExpression(node) && memberOf(node) !== undefined)
    ) {
      const parent = node.parent;
      const isNestedMember = (ts.isPropertyAccessExpression(parent) ||
        (ts.isElementAccessExpression(parent) && memberOf(parent) !== undefined)) &&
        parent.expression === node;
      const isCallee = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === node;
      const dataField = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
        ? classLiteralFieldTarget(node) : undefined;
      if (!isCallee && !isNestedMember) {
        recordReference(node, nextCaller, "references", false, undefined, dataField);
      } else if (dataField !== undefined) {
        recordReference(node, nextCaller, "references", false, undefined, dataField);
      } else if (ts.isPropertyAccessExpression(node)) {
        const field = indexedFieldTarget(node);
        if (field !== undefined) recordReference(node, nextCaller, "references", false, undefined, field);
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextCaller));
  };
  visit(sourceFile);
  for (const {node, caller} of bindingReads) {
    const field = classLiteralBindingTarget(node);
    if (field) recordReference(field.key, caller, "references", false, undefined, field.target);
  }

  const parseDiagnostics = (sourceFile as SourceFileWithDiagnostics)
    .parseDiagnostics;
  const parseFailures = parseDiagnostics.map((diagnostic) => ({
    path: input.path,
    extractorId: TYPESCRIPT_EXTRACTOR_ID,
    code: "TS"+diagnostic.code,
    ...(diagnostic.start===undefined ? {} : {line:sourceFile.getLineAndCharacterOfPosition(diagnostic.start).line+1}),
    message: diagnosticMessage(diagnostic)
  }));

  const replacedArrayMethods = [...new Set([...arrayPrototypeAliasWrites, ...[...replacedPrototypeMembers]
    .filter(name => name.startsWith("array.")).map(name => name.slice("array.".length))])].sort();
  const replacedStringMethods = hasDirectEval ? ["*"] : [...replacedPrototypeMembers]
    .filter(name => name.startsWith("string.")).map(name => name.slice("string.".length)).sort();
  const commonJsMutationSites = commonJsWrites();
  const wasmApiChanges = workspaceWasmApiChanges();
  return {
    path: input.path,
    contentHash: input.contentHash,
    declarations: declarationsWithSymbolIdentity(
      input.path,
      sourceFile,
      program,
      pendingDeclarations
    ),
    imports,
    exports: exports.map((fact) => {
      if (fact.moduleSpecifier !== undefined) return fact;
      for (const imported of imports) {
        if (imported.dynamic) continue;
        const binding = imported.bindings.find((item) =>
          item.localName === fact.localName && (item.importedName !== "*" || !imported.commonJs)
        );
        if (binding !== undefined) return {
          ...fact,
          localName: binding.importedName,
          moduleSpecifier: imported.moduleSpecifier,
          typeOnly: fact.typeOnly || binding.typeOnly
        };
      }
      return fact;
    }),
    calls,
    ...(computedImportCalls.length ? {computedImportCalls} : {}),
    ...(unmodeledMemberCalls.length === 0 ? {} : { unmodeledMemberCalls }),
    ...(arrayIteratorModified() || arrayPrototypeAliasWrites.has("*") ||
      arrayPrototypeAliasWrites.has("[Symbol.iterator]") || hasDirectEval ? {arrayIteratorModified: true as const} : {}),
    ...(replacedArrayMethods.length ? {replacedArrayMethods} : {}),
    ...(replacedStringMethods.length ? {replacedStringMethods} : {}),
    ...(factoryPrototypesMayChange || arrayPrototypeAliasWrites.size > 0 || hasDirectEval || hasUnexaminedWrite
      ? {factoryPrototypesMayChange: true as const} : {}),
    ...(commonJsUninitializedExport ? {commonJsUninitializedExport: true as const} : {}),
    ...(commonJsUnsafeProvider ? {commonJsUnsafeProvider: true as const} : {}),
    ...(commonJsNodeGuarded ? {commonJsNodeGuarded: true as const} : {}),
    ...(commonJsParentWrite ? {commonJsParentWrite: true as const} : {}),
    ...(commonJsMutationSites.length ? {commonJsWrites: commonJsMutationSites} : {}),
    ...(mockFactoryModified || hasDirectEval ? {mockFactoryModified: true as const} : {}),
    ...(vitestMatchersMayChange ? {vitestMatchersMayChange: true as const} : {}),
    ...(modifiedJestGlobals.size === 0 && !hasDirectEval ? {} : {
      modifiedJestGlobals: hasDirectEval ? ["*"] : [...modifiedJestGlobals].sort()
    }),
    ...(workspaceFilesMayChange || imports.some((fact) =>
      !fact.typeOnly && (fact.dynamic || fact.commonJs) && isNodeFileSystem(fact.moduleSpecifier)) ||
      exports.some((fact) => !fact.typeOnly && fact.moduleSpecifier && isNodeFileSystem(fact.moduleSpecifier) &&
        !readOnlyFileSystemMethods.has(fact.localName))
      ? { workspaceFilesMayChange: true as const } : {}),
    ...(resourceReadApisMayChange() ? { resourceReadApisMayChange: true as const } : {}),
    ...(wasmApiChanges === undefined ? {} : { workspaceWasmApiChanges: wasmApiChanges }),
    ...(staticReplaced("JSON", "parse") ? { jsonParserMayChange: true as const } : {}),
    ...(symbolFactoryMayChange ? { symbolFactoryMayChange: true as const } : {}),
    ...(importedPrototypeMayChange ? { importedPrototypeMayChange: true as const } : {}),
    ...(prototypeApisMayChange ? { prototypeApisMayChange: true as const } : {}),
    ...(staticReplaced("Object", "freeze") || hasDirectEval ? { objectFreezeMayChange: true as const } : {}),
    staticFileReads,
    parseFailures,
    unknownRelations,
    ...(unresolvedSyntax.length ? {unresolvedSyntax} : {}),
    unknownRelationDiagnostics: Object.freeze(
      [...diagnosticCounts]
        .map(([primaryReason, count]) => Object.freeze({
          primaryReason,
          count,
          facets: extractorDiagnosticFacets(primaryReason)
        }))
        .sort((left, right) =>
          left.primaryReason < right.primaryReason
            ? -1
            : left.primaryReason > right.primaryReason
              ? 1
              : 0
        )
    )
  };
}

export function resolveWorkspaceModule(
  moduleSpecifier: string,
  containingInput: WorkspaceInput,
  workspaceRoot: string,
  inputPaths: ReadonlySet<string>
): string | undefined {
  const resolved = ts.resolveModuleName(
    moduleSpecifier,
    containingInput.absolutePath,
    {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowJs: true,
      jsx: ts.JsxEmit.ReactJSX
    },
    ts.sys
  ).resolvedModule?.resolvedFileName;

  if (resolved !== undefined) {
    const relative = path
      .relative(workspaceRoot, resolved)
      .split(path.sep)
      .join("/");
    if (
      relative !== ".." &&
      !relative.startsWith("../") &&
      !path.isAbsolute(relative) &&
      inputPaths.has(relative)
    ) {
      return relative;
    }
  }

  if (!moduleSpecifier.startsWith(".")) {
    return undefined;
  }

  const containingDirectory = path.posix.dirname(containingInput.path);
  const raw = path.posix.normalize(
    path.posix.join(containingDirectory, moduleSpecifier)
  );
  const extension = path.posix.extname(raw);
  const withoutJsExtension =
    extension === ".js" || extension === ".mjs" || extension === ".cjs"
      ? raw.slice(0, -extension.length)
      : raw;
  const candidates = [
    raw,
    ...[...supportedExtensions].map(
      (candidateExtension) => `${withoutJsExtension}${candidateExtension}`
    ),
    ...[...supportedExtensions].map(
      (candidateExtension) =>
        `${withoutJsExtension}/index${candidateExtension}`
    )
  ];
  return candidates.find((candidate) => inputPaths.has(candidate));
}

export function externalPackageName(moduleSpecifier: string): string {
  if (moduleSpecifier.startsWith("@")) {
    return moduleSpecifier.split("/").slice(0, 2).join("/");
  }

  return moduleSpecifier.split("/")[0] ?? moduleSpecifier;
}
