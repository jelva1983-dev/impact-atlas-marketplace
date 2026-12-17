import { createReceiverFlow } from "./typescript-receiver-flow.js";
import path from "node:path";
import ts from "typescript";
import type { SourceLocation } from "../domain/index.js";
import { sha256 } from "../infrastructure/hash.js";
import {
  MAX_LARGE_JAVASCRIPT_FILE_BYTES, readBoundedTypeScriptSource, readBoundedWorkspaceBuffer, readBoundedWorkspaceUtf8
} from "../workspace/bounded-workspace-file.js";
import type { WorkspaceInput } from "../workspace/git-workspace.js";
import type { CallFact, DeclarationFact, TypeScriptFileFacts } from "./typescript-extractor.js";
import { isJsonModulePath, type TypeScriptProjectResolver } from "./typescript-project-resolver.js";
import {
  fluentMockMemberNames, mockMemberNames, nodeProcessMethods, packageTypeContracts, versionedZodContracts
} from "./typescript-package-contracts.js";
import { nodeGlobals, nodeTypeContracts } from "./typescript-node-contracts.js";
import { declarationAsset, declarationPackages, readDeclarationPackage } from "./typescript-declaration-catalog.js";
import { extractProfileConstraint } from "./profile-condition.js";
import { createUniqueSymbolMethodResolver } from "./typescript-unique-symbols.js";
import { stableExportedFunction } from "./typescript-computed-imports.js";
import { indexRegistryDispatch } from "./typescript-registry-dispatch.js";
import { indexImportedCallers } from "./typescript-imported-callers.js";
import { createJestFixtureReader, type JestTestApi } from "./typescript-jest-fixtures.js";
import { runtimeArrayMethods } from "./typescript-runtime-members.js";
import { createStaticJsonArrayResolver } from "./typescript-json-array-sources.js";
import { readWasmBinaryMetadata, type WasmBinaryMetadata } from "./wasm-binary-metadata.js";
import {
  bindingAt, constInitializer, createCallableOriginResolver, createLocalArrayCallResolver, createWasmCallableResolver,
  localWasmTableEntry, objectMember, unexposedReactObject, unwrapCallExpression as unwrap
} from "./typescript-callable-values.js";

const maxFiles = 4_096;
const maxFileBytes = 2 * 1024 * 1024;
const maxSourceBytes = 48 * 1024 * 1024;
const maxUtf16SourceBytes = 8 * 1024 * 1024;
// Large generated JavaScript can carry multi-megabyte string literals. Keep
// its allowance separate from the budget for ordinary workspace inputs.
const maxLargeJavaScriptSourceBytes = 32 * 1024 * 1024;
const maxLookups = 200_000;
const maxSignatures = 16;

type RuntimePackage = "runtime:ecmascript" | "runtime:console" | "runtime:web" | "runtime:node" | "runtime:webassembly";

export type ProjectCallTarget =
  | { readonly kind: "symbol"; readonly path: string; readonly name: string }
  | { readonly kind: "runtime"; readonly packageName: RuntimePackage }
  | { readonly kind: "wasm"; readonly path: string; readonly digest: string;
      readonly metadata: WasmBinaryMetadata; readonly exportName: string;
      readonly wasmKind: "table" | "export"; readonly slots?: readonly number[] }
  | { readonly kind: "package"; readonly packageName: string; readonly declaration?: string };

type SourceTarget = Extract<ProjectCallTarget, {kind: "symbol"}>;
type SignatureReference = (target: SourceTarget, unique: boolean) => void;

interface ProjectCallResolution {
  readonly targets: readonly ProjectCallTarget[];
  readonly complete: boolean;
  readonly nonSqlDispatch?: true;
  readonly origin?: "computed-import" | "array" | "local" | "argument" | "local-method-argument" |
    "react-context" | "jest-fixture" | "bound" | "wasm-table" | "wasm-export" | "factory-runtime" | "external-receiver" | "receiver-flow";
}

function completeResolution(...targets: ProjectCallTarget[]): ProjectCallResolution {
  return { targets, complete: true };
}

function nonSqlExecuteArgument(
  checker: ts.TypeChecker, site: ts.CallExpression, candidates: readonly ts.Type[]
): boolean {
  const argument = site.arguments[0] && unwrap(site.arguments[0]);
  if (!argument) return false;
  const argumentType = checker.getTypeAtLocation(argument);
  if (argumentType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
  const argv = ts.isArrayLiteralExpression(argument) && argument.elements[0];
  const commandName = argv && ts.isStringLiteralLike(argv) && /^[a-z0-9._/-]+$/iu.test(argv.text) &&
    !/^(?:select|insert|update|delete|call|begin|commit|rollback|with|alter|drop|create|truncate|grant|revoke)$/iu.test(argv.text);
  const signatures = candidates.flatMap(candidate => checker.getSignaturesOfType(candidate, ts.SignatureKind.Call));
  if (signatures.length === 0 || signatures.length > maxSignatures) return false;
  return signatures.every(signature => {
    const first = signature.getDeclaration()?.parameters[0];
    if (!first?.type || first.dotDotDotToken) return false;
    const type = checker.getTypeAtLocation(first.type);
    const constituents = type.isUnion() ? type.types : [type];
    return constituents.every(member => {
      if (member.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return false;
      if (commandName && (checker.isArrayType(member) || checker.isTupleType(member))) return true;
      if (!(member.flags & ts.TypeFlags.Object) || checker.getIndexTypeOfType(member, ts.IndexKind.String)) return false;
      const role = checker.getPropertyOfType(member, "role");
      return role !== undefined && (role.flags & ts.SymbolFlags.Optional) === 0 &&
        !["text", "sql", "query", "statement", "queryText", "sqlText", "submit"].some(name => checker.getPropertyOfType(member, name));
    });
  });
}

function compilerPath(fileName: string): string {
  const normalized = path.resolve(fileName);
  return ts.sys.useCaseSensitiveFileNames ? normalized : normalized.toLowerCase();
}

function extensionOf(fileName: string): ts.Extension {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".d.ts")) return ts.Extension.Dts;
  if (lower.endsWith(".d.mts")) return ts.Extension.Dmts;
  if (lower.endsWith(".d.cts")) return ts.Extension.Dcts;
  switch (path.extname(lower)) {
    case ".tsx": return ts.Extension.Tsx;
    case ".mts": return ts.Extension.Mts;
    case ".cts": return ts.Extension.Cts;
    case ".jsx": return ts.Extension.Jsx;
    case ".mjs": return ts.Extension.Mjs;
    case ".cjs": return ts.Extension.Cjs;
    case ".js": return ts.Extension.Js;
    case ".json": return ts.Extension.Json;
    default: return ts.Extension.Ts;
  }
}

function locationKey(location: SourceLocation): string {
  return [location.startLine, location.startColumn, location.endLine, location.endColumn].join(":");
}

function nodeLocationKey(source: ts.SourceFile, node: ts.Node): string {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source));
  const end = source.getLineAndCharacterOfPosition(node.end);
  return [start.line + 1, start.character + 1, end.line + 1, end.character + 1].join(":");
}

type SiteNode = ts.CallExpression | ts.NewExpression | ts.Identifier | ts.PropertyAccessExpression | ts.ElementAccessExpression;

function findSites(source: ts.SourceFile, facts: TypeScriptFileFacts): ReadonlyMap<string, SiteNode> {
  const wanted = new Set([...facts.calls, ...(facts.unmodeledMemberCalls ?? [])].map((call) =>
    `${call.relation ?? "calls"}:${locationKey(call.location)}`
  ));
  const found = new Map<string, SiteNode>();
  const pending: ts.Node[] = [source];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const key = `calls:${nodeLocationKey(source, node)}`;
      if (wanted.has(key)) found.set(key, node);
    } else if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = `references:${nodeLocationKey(source, node)}`;
      if (wanted.has(key)) found.set(key, node);
    }
    ts.forEachChild(node, (child) => { pending.push(child); });
  }
  return found;
}

function indexedDeclaration(
  declaration: ts.Declaration,
  entries: ReadonlyMap<string, readonly DeclarationFact[]>
): DeclarationFact | undefined {
  const source = declaration.getSourceFile();
  const at = (node: ts.Node) => entries.get(nodeLocationKey(source, node)) ?? [];
  const exact = at(declaration);
  if (exact.length === 1) return exact[0];
  if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
      ts.isVariableDeclarationList(declaration.parent) && ts.isVariableStatement(declaration.parent.parent)) {
    return at(declaration.parent.parent).find((fact) => fact.name === declaration.name.getText(source));
  }
  if (ts.isConstructorDeclaration(declaration) && ts.isClassLike(declaration.parent)) {
    return at(declaration.parent).find((fact) => fact.declarationKind === "class");
  }
  if (!ts.isArrowFunction(declaration) && !ts.isFunctionExpression(declaration)) return undefined;
  let containing: ts.Node = declaration.parent;
  while (ts.isParenthesizedExpression(containing) || ts.isAsExpression(containing) ||
      ts.isSatisfiesExpression(containing) || ts.isTypeAssertionExpression(containing)) {
    containing = containing.parent;
  }
  if (ts.isVariableDeclaration(containing) || ts.isPropertyDeclaration(containing) ||
      ts.isPropertyAssignment(containing)) return indexedDeclaration(containing, entries);
  if (ts.isBinaryExpression(containing) && containing.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      containing.right.getStart(source) <= declaration.getStart(source)) {
    return at(containing.left).find((fact) => fact.declarationKind === "property");
  }
  return undefined;
}

function containingObjectVariable(declaration: ts.Declaration): ts.VariableDeclaration | undefined {
  if (!ts.isPropertyAssignment(declaration) && !ts.isShorthandPropertyAssignment(declaration)) return undefined;
  let node: ts.Node = declaration.parent;
  for (let depth = 0; depth < 12; depth++) {
    const parent: ts.Node = node.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === node) return parent;
    if (!ts.isObjectLiteralExpression(parent) && !ts.isPropertyAssignment(parent) &&
        !ts.isParenthesizedExpression(parent) && !ts.isAsExpression(parent) &&
        !ts.isSatisfiesExpression(parent) && !ts.isTypeAssertionExpression(parent)) return undefined;
    node = parent;
  }
  return undefined;
}

function trustedLibraryName(fileName: string, libraryDirectory: string): string | undefined {
  if (compilerPath(path.dirname(fileName)) !== libraryDirectory) return undefined;
  const name = path.basename(fileName).toLowerCase();
  return /^lib\.[a-z0-9.]+\.d\.ts$/u.test(name) ? name : undefined;
}

function wasmApiOwner(declaration: ts.Declaration): string | undefined {
  for (let node: ts.Node | undefined = declaration.parent; node !== undefined; node = node.parent) {
    if (!ts.isModuleBlock(node) || !ts.isModuleDeclaration(node.parent) ||
        node.parent.name.text !== "WebAssembly" || !ts.isSourceFile(node.parent.parent)) continue;
    const owner = declaration.parent;
    if (ts.isInterfaceDeclaration(owner)) return owner.name.text;
    if (ts.isTypeLiteralNode(owner) && ts.isVariableDeclaration(owner.parent) &&
        ts.isIdentifier(owner.parent.name)) return owner.parent.name.text;
    return "";
  }
  return undefined;
}

function libraryTarget(declaration: ts.Declaration, libraryName: string): ProjectCallTarget | undefined {
  const parent = declaration.parent;
  const owner = ts.isInterfaceDeclaration(parent) ? parent.name.text : undefined;
  if ((owner === "Function" || owner === "CallableFunction" || owner === "NewableFunction") &&
      (!ts.isMethodSignature(declaration) || !ts.isIdentifier(declaration.name) ||
       !["bind", "toString"].includes(declaration.name.text))) return undefined;
  const packageName = wasmApiOwner(declaration) !== undefined ? "runtime:webassembly" :
    owner === "Console" ? "runtime:console" :
    /^lib\.es(?:\d|next)/u.test(libraryName) ? "runtime:ecmascript" :
    /^lib\.(?:dom|webworker)\./u.test(libraryName) ? "runtime:web" : undefined;
  return packageName === undefined ? undefined : { kind: "runtime", packageName };
}

function isStandardFunctionAdapter(
  checker: ts.TypeChecker,
  expression: ts.Expression,
  member: string,
  libraryDirectory: string
): boolean {
  const signatures = checker.getSignaturesOfType(checker.getTypeAtLocation(expression), ts.SignatureKind.Call);
  return signatures.length > 0 && signatures.length <= maxSignatures && signatures.every((signature) => {
    const declaration = signature.getDeclaration();
    if (declaration === undefined || !ts.isMethodSignature(declaration) ||
        !ts.isIdentifier(declaration.name) || declaration.name.text !== member ||
        !ts.isInterfaceDeclaration(declaration.parent)) return false;
    const owner = declaration.parent.name.text;
    return (owner === "Function" || owner === "CallableFunction") &&
      trustedLibraryName(declaration.getSourceFile().fileName, libraryDirectory) !== undefined;
  });
}

function boundFunctionTarget(
  checker: ts.TypeChecker,
  expression: ts.Expression,
  libraryDirectory: string,
  bindingModified: (call: ts.CallExpression) => boolean
): ts.Expression | undefined {
  let value = unwrap(expression);
  if (ts.isIdentifier(value)) {
    const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) ||
        declaration.getSourceFile() !== value.getSourceFile() || !declaration.initializer ||
        !ts.isVariableDeclarationList(declaration.parent) ||
        !(declaration.parent.flags & ts.NodeFlags.Const)) return undefined;
    value = unwrap(declaration.initializer);
  }
  if (!ts.isCallExpression(value)) return undefined;
  const adapter = memberExpression(value.expression);
  if (adapter?.name !== "bind" || !isStandardFunctionAdapter(checker, value.expression, "bind", libraryDirectory) ||
      bindingModified(value)) return undefined;
  return adapter.object;
}

function commonTarget(targets: readonly (ProjectCallTarget | undefined)[]): ProjectCallTarget | undefined {
  const first = targets[0];
  if (first === undefined) return undefined;
  return targets.every((target) => first.kind === "symbol"
    ? target?.kind === "symbol" && target.path === first.path && target.name === first.name
    : first.kind === "package" ? target?.kind === "package" && target.packageName === first.packageName &&
      target.declaration === first.declaration
    : first.kind === "runtime" && target?.kind === "runtime" && target.packageName === first.packageName) ? first : undefined;
}

function memberExpression(node: ts.Expression): { readonly object: ts.Expression; readonly name: string } | undefined {
  const value = unwrap(node);
  if (ts.isPropertyAccessExpression(value)) return { object: value.expression, name: value.name.text };
  if (ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression)) {
    return { object: value.expression, name: value.argumentExpression.text };
  }
  return undefined;
}

function unshadowedNodeProcess(checker: ts.TypeChecker, identifier: ts.Identifier, globalsPath?: string): boolean {
  const symbol = checker.getSymbolAtLocation(identifier);
  if (symbol === undefined) return true;
  // JavaScript binding can synthesize a symbol for the base of process.env
  // or process.exitCode writes. These are references to the ambient object.
  return Boolean(symbol.declarations?.length) && symbol.declarations!.every((declaration) => {
    if (globalsPath !== undefined && compilerPath(declaration.getSourceFile().fileName) === globalsPath) return true;
    if (!ts.isIdentifier(declaration)) return false;
    const member = declaration.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== declaration ||
        (member.name.text !== "env" && member.name.text !== "exitCode")) return false;
    let lhs: ts.Expression = member;
    while ((ts.isPropertyAccessExpression(lhs.parent) || ts.isElementAccessExpression(lhs.parent)) &&
           lhs.parent.expression === lhs) lhs = lhs.parent;
    return ts.isBinaryExpression(lhs.parent) && lhs.parent.left === lhs &&
      lhs.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  });
}

type JestPackage = "jest" | "@jest/globals" | "vitest";
type JestBinding = (expression: ts.Expression) => JestPackage | undefined;
function ambientJestBinding(symbol: ts.Symbol | undefined): boolean {
  // An ambient declaration supplies types. The selected Jest configuration supplies the runtime global.
  return symbol?.declarations?.every(declaration => declaration.getSourceFile().isDeclarationFile) ?? true;
}

function typedJestMock(type: ts.TypeNode | undefined, jestBinding: JestBinding): JestPackage | undefined {
  if (type === undefined || !ts.isTypeReferenceNode(type) || !ts.isQualifiedName(type.typeName) ||
      !ts.isIdentifier(type.typeName.left) ||
      !["Mock", "MockedFunction"].includes(type.typeName.right.text)) return undefined;
  return jestBinding(type.typeName.left);
}

function declaredJestMock(
  checker: ts.TypeChecker, expression: ts.Expression, jestBinding: JestBinding
): JestPackage | undefined {
  const member = memberExpression(expression);
  const symbols = member === undefined
    ? ts.isIdentifier(expression) ? [checker.getSymbolAtLocation(expression)] : []
    : presentTypes(checker.getTypeAtLocation(member.object)).map((type) =>
      checker.getPropertyOfType(checker.getApparentType(type), member.name));
  if (symbols.length > maxSignatures) return undefined;
  let result: JestPackage | undefined;
  for (const symbol of symbols) {
    const declarations = symbol?.declarations;
    if (!declarations?.length || declarations.length > maxSignatures) return undefined;
    for (const decl of declarations) {
      if (!(ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl) ||
          ts.isVariableDeclaration(decl) || ts.isParameter(decl))) return undefined;
      const pkg = typedJestMock(decl.type, jestBinding);
      if (pkg === undefined || (result !== undefined && result !== pkg)) return undefined;
      result = pkg;
    }
  }
  return result;
}
const jestMockControls = new Set([
  "mock", "unmock", "deepUnmock", "doMock", "dontMock", "setMock", "unstable_mockModule", "unstable_unmockModule"
]);

function jestFactoryMember(expression: ts.Expression, name: string): ts.Expression | undefined {
  const factory = unwrap(expression);
  if (!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) return undefined;
  const body = factory.body;
  let returned: ts.Expression | undefined;
  if (ts.isBlock(body)) {
    const first = body.statements[0];
    if (body.statements.length !== 1 || first === undefined || !ts.isReturnStatement(first)) return undefined;
    returned = first.expression;
  } else {
    returned = body;
  }
  if (returned === undefined) return undefined;
  const object = unwrap(returned);
  if (!ts.isObjectLiteralExpression(object)) return undefined;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index]!;
    if (ts.isSpreadAssignment(property) || property.name === undefined || ts.isComputedPropertyName(property.name)) return undefined;
    if ((!ts.isIdentifier(property.name) && !ts.isStringLiteralLike(property.name)) || property.name.text !== name) continue;
    if (ts.isPropertyAssignment(property)) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer === undefined) return property.name;
    return undefined;
  }
  return undefined;
}

function jestMockedImport(
  checker: ts.TypeChecker, argument: ts.Expression, jestBinding: JestBinding, depth: number, allowDeclarations: boolean
): JestPackage | undefined {
  const value = unwrap(argument);
  if (!ts.isIdentifier(value)) return undefined;
  const declaration = checker.getSymbolAtLocation(value)?.declarations?.[0];
  const importNode = declaration && ts.isImportSpecifier(declaration)
    ? declaration.parent.parent.parent
    : declaration && ts.isImportClause(declaration) ? declaration.parent : undefined;
  if (importNode === undefined || !ts.isImportDeclaration(importNode) ||
      !ts.isStringLiteralLike(importNode.moduleSpecifier)) return undefined;
  const moduleSpecifier = importNode.moduleSpecifier.text;
  const exportName = declaration !== undefined && ts.isImportSpecifier(declaration)
    ? (declaration.propertyName ?? declaration.name).text : "default";
  let mock: JestPackage | undefined;
  for (const statement of value.getSourceFile().statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    const member = memberExpression(call.expression);
    const imported = call.arguments[0];
    if (member === undefined || imported === undefined || !ts.isStringLiteralLike(imported) ||
        imported.text !== moduleSpecifier || !jestMockControls.has(member.name)) continue;
    const packageName = jestBinding(member.object);
    if (packageName === undefined) continue;
    if (member.name !== "mock") return undefined;
    const factory = call.arguments[1];
    if (!factory && !allowDeclarations) return undefined;
    if (factory !== undefined) {
      const exported = jestFactoryMember(factory, exportName);
      if (exported === undefined || jestMockOrigin(checker, exported, jestBinding, depth + 1, allowDeclarations) !== packageName)
        return undefined;
    }
    mock = packageName;
  }
  return mock;
}

function jestMockOrigin(
  checker: ts.TypeChecker, receiver: ts.Expression, jestBinding: JestBinding, depth = 0, allowDeclarations = true
): JestPackage | undefined {
  if (depth >= 10) return undefined;
  let value = receiver;
  while (ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value) || ts.isSatisfiesExpression(value)) {
    value = value.expression;
  }
  if (ts.isAsExpression(value) || ts.isTypeAssertionExpression(value)) {
    const binding = allowDeclarations ? typedJestMock(value.type, jestBinding) : undefined;
    if (binding !== undefined) return binding;
    return jestMockOrigin(checker, value.expression, jestBinding, depth + 1, allowDeclarations);
  }
  if (ts.isIdentifier(value)) {
    const symbol = ts.isShorthandPropertyAssignment(value.parent) && value.parent.name === value
      ? checker.getShorthandAssignmentValueSymbol(value.parent) : checker.getSymbolAtLocation(value);
    const declaration = symbol?.valueDeclaration;
    if (declaration !== undefined && ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined && ts.isVariableDeclarationList(declaration.parent) &&
        (declaration.parent.flags & ts.NodeFlags.Const)) {
      return jestMockOrigin(checker, declaration.initializer, jestBinding, depth + 1, allowDeclarations);
    }
    return jestMockedImport(checker, value, jestBinding, depth, allowDeclarations);
  }
  if (!ts.isCallExpression(value)) return undefined;
  const member = memberExpression(value.expression);
  if (member === undefined) return undefined;
  if (member.name === "fn" || member.name === "spyOn" || member.name === "mocked") {
    const packageName = jestBinding(member.object);
    if (packageName === undefined || member.name !== "mocked") return packageName;
    const argument = value.arguments[0];
    return argument === undefined ? undefined : jestMockOrigin(checker, argument, jestBinding, depth + 1, allowDeclarations);
  }
  return fluentMockMemberNames.has(member.name) && (allowDeclarations || ts.isCallExpression(unwrap(member.object)))
    ? jestMockOrigin(checker, member.object, jestBinding, depth + 1, allowDeclarations) : undefined;
}

function mockCallHistoryOrigin(expression: ts.Expression): ts.Expression | undefined {
  const history = memberExpression(unwrap(expression));
  const mock = history?.name === "calls" ? memberExpression(unwrap(history.object)) : undefined;
  return mock?.name === "mock" ? mock.object : undefined;
}

function ownMockHistoryMethod(checker: ts.TypeChecker, expression: ts.Expression, name: string): ts.Declaration | undefined {
  const value = unwrap(expression);
  const initializer = ts.isIdentifier(value) ? constInitializer(bindingAt(checker, value)) : value;
  if (!initializer) return undefined;
  const source = unwrap(initializer);
  const mock = ts.isObjectLiteralExpression(source) ? objectMember(source, "mock") : undefined;
  const state = mock && unwrap(mock);
  const calls = state && ts.isObjectLiteralExpression(state) ? objectMember(state, "calls") : undefined;
  const history = calls && unwrap(calls);
  if (!history || !ts.isObjectLiteralExpression(history)) return undefined;
  for (let index = history.properties.length - 1; index >= 0; index -= 1) {
    const property = history.properties[index]!;
    const key = property.name;
    if (!key || ts.isComputedPropertyName(key)) return undefined;
    if ((!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) || key.text !== name) continue;
    if (ts.isMethodDeclaration(property)) return property;
    if (!ts.isPropertyAssignment(property)) return undefined;
    const body = unwrap(property.initializer);
    return ts.isArrowFunction(body) || ts.isFunctionExpression(body) ? property : undefined;
  }
  return undefined;
}

function presentTypes(type: ts.Type): readonly ts.Type[] {
  return (type.isUnion() ? type.types : [type]).filter((item) =>
    !(item.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))
  );
}

function calleeTypes(checker: ts.TypeChecker, expression: ts.Expression): readonly ts.Type[] {
  let member = expression;
  while (ts.isParenthesizedExpression(member) || ts.isNonNullExpression(member)) member = member.expression;
  if (!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) {
    return presentTypes(checker.getTypeAtLocation(expression));
  }
  const base = unwrap(member.expression);
  const receiver = checker.getTypeAtLocation(base);
  const selected = ts.isElementAccessExpression(member) ? checker.getTypeAtLocation(member.argumentExpression) : undefined;
  const conditional = ts.isConditionalExpression(base);
  if (!conditional && !receiver.isUnion() && !selected?.isUnion()) {
    return presentTypes(checker.getTypeAtLocation(expression));
  }
  const receivers = conditional ? [base.whenTrue, base.whenFalse].flatMap((branch) =>
    presentTypes(checker.getTypeAtLocation(branch))
  ) : presentTypes(receiver);
  const keys = ts.isPropertyAccessExpression(member) ? [member.name.text] :
    presentTypes(selected!).map((type) =>
      type.isStringLiteral() || type.isNumberLiteral() ? String(type.value) : undefined
    );
  if (receivers.length * keys.length > maxSignatures || keys.some((key) => key === undefined)) return [];
  const targets: ts.Type[] = [];
  for (const candidate of receivers) {
    for (const key of keys) {
      const property = checker.getPropertyOfType(checker.getApparentType(candidate), key!);
      if (property === undefined) return [];
      targets.push(...presentTypes(checker.getTypeOfSymbolAtLocation(property, member)));
      if (targets.length > maxSignatures) return [];
    }
  }
  return targets;
}

export function createTypeScriptProjectCallResolver(
  root: string,
  inputs: ReadonlyMap<string, WorkspaceInput>,
  facts: readonly TypeScriptFileFacts[],
  modules: TypeScriptProjectResolver,
  includeNodeContracts: boolean,
  affectedByModuleSideEffects: (changed: readonly string[]) => Set<string>,
  unsafeResourceReaders: ReadonlySet<string>,
  unsafeWasmReaders: ReadonlySet<string>
) {
  const factsByPath = new Map(facts.filter((file) => file.parseFailures.length === 0).map((file) => [file.path, file]));
  const candidates = [...inputs.values()].filter((input) => factsByPath.has(input.path));
  const inputsByFile = new Map([...candidates.filter(input => !input.utf16Bom), ...candidates.filter(input => input.utf16Bom)]
    .slice(0, maxFiles).map((input) => [compilerPath(input.absolutePath), input]));
  const jsonInputsByFile = new Map([...inputs.values()].filter((input) => isJsonModulePath(input.path))
    .map((input) => [compilerPath(input.absolutePath), input]));
  const options: ts.CompilerOptions = {
    allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, strict: true,
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, moduleDetection: ts.ModuleDetectionKind.Force,
    jsx: ts.JsxEmit.Preserve, resolveJsonModule: true, types: [],
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"]
  };
  const defaultHost = ts.createCompilerHost(options, true);
  const libraryDirectory = compilerPath(path.dirname(ts.getDefaultLibFilePath(options)));
  const contracts = [...packageTypeContracts, ...versionedZodContracts, ...(includeNodeContracts ? nodeTypeContracts : [])];
  const contractBySpecifier = new Map(contracts.map(([specifier, contract], index) => [
    specifier, { ...contract, fileName: path.join(libraryDirectory, ".atlas-contracts", `package-${index}.d.ts`) }
  ]));
  const contractByFile = new Map([...contractBySpecifier.values()].map((contract) => [
    compilerPath(contract.fileName), contract
  ]));
  function matchesDeclarations(name: string, issuer: WorkspaceInput, version?: string): boolean {
    const entry = declarationPackages.get(name);
    return entry !== undefined && version === entry.version && entry.dependencies.every(dependency =>
      matchesDeclarations(dependency, issuer, modules.resolve(dependency, issuer, undefined, undefined, dependency).packageVersion));
  }
  function loadDeclarations(name: string) {
    const fileName = compilerPath(path.join(libraryDirectory, ".atlas-contracts", declarationAsset(name)));
    const existing = contractByFile.get(fileName);
    if (existing) return existing;
    const text = name === "typescript" ? defaultHost.readFile(path.join(libraryDirectory, "typescript.d.ts"))
      : readDeclarationPackage(libraryDirectory, name);
    if (text === undefined) return undefined;
    const contract = {fileName, packageName: name, text};
    contractByFile.set(fileName, contract);
    return contract;
  }
  const globalsPath = includeNodeContracts
    ? compilerPath(path.join(libraryDirectory, ".atlas-contracts", "node-globals.d.ts"))
    : undefined;
  if (globalsPath !== undefined) contractByFile.set(globalsPath, {
    fileName: globalsPath,
    packageName: "runtime:node",
    text: nodeGlobals
  });
  const rootNames = [...inputsByFile.values()].map((file) => file.absolutePath);
  if (globalsPath !== undefined) rootNames.push(globalsPath);
  const siteCache = new WeakMap<ts.SourceFile, ReadonlyMap<string, SiteNode>>();
  const modifiedOccurrences = new WeakMap<TypeScriptFileFacts, ReadonlySet<string>>();
  const declarationCache = new WeakMap<ts.SourceFile, Map<string, DeclarationFact[]>>();
  const readTexts = new Map<string, string | undefined>();
  let sourceBytes = 0;
  let utf16SourceBytes = 0;
  let largeJavaScriptBytes = 0;
  let lookups = 0;
  const workspaceText = (fileName: string): string | undefined => {
    const key = compilerPath(fileName);
    if (readTexts.has(key)) return readTexts.get(key);
    const input = inputsByFile.get(key) ?? jsonInputsByFile.get(key);
    if (input === undefined) return undefined;
    const isJson = isJsonModulePath(input.path);
    const utf16 = input.utf16Bom && !isJson;
    const remaining = utf16 ? maxUtf16SourceBytes - utf16SourceBytes : maxSourceBytes - sourceBytes;
    const largeLimit = Math.min(MAX_LARGE_JAVASCRIPT_FILE_BYTES, maxLargeJavaScriptSourceBytes - largeJavaScriptBytes);
    const allowsLargeJavaScript = !utf16 && /\.(?:[cm]?js|jsx)$/iu.test(input.path) && largeLimit > maxFileBytes;
    if (remaining <= 0 && !allowsLargeJavaScript) {
      readTexts.set(key, undefined);
      return undefined;
    }
    const limit = Math.min(maxFileBytes, remaining);
    const read = isJson ? readBoundedWorkspaceUtf8(input, root, limit) : readBoundedTypeScriptSource(input, root, limit, true);
    let text: string | undefined;
    if ("buffer" in read) {
      if (utf16) utf16SourceBytes += read.buffer.byteLength;
      else sourceBytes += read.buffer.byteLength;
      text = isJson ? read.buffer.toString("utf8") : read.text;
    } else if (allowsLargeJavaScript && read.code === "input_too_large" && read.observedSizeBytes !== undefined &&
        read.observedSizeBytes > maxFileBytes && read.observedSizeBytes <= largeLimit) {
      const large = readBoundedTypeScriptSource(input, root, largeLimit, true);
      if ("buffer" in large && large.buffer.byteLength > maxFileBytes) {
        largeJavaScriptBytes += large.buffer.byteLength;
        text = large.text;
      }
    }
    readTexts.set(key, text);
    return text;
  };
  const isLibrary = (fileName: string): boolean => trustedLibraryName(fileName, libraryDirectory) !== undefined;
  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersion) {
      const contract = contractByFile.get(compilerPath(fileName));
      if (contract !== undefined) return ts.createSourceFile(fileName, contract.text, languageVersion, true);
      if (isLibrary(fileName)) return defaultHost.getSourceFile(fileName, languageVersion);
      const text = workspaceText(fileName);
      return text === undefined ? undefined : ts.createSourceFile(fileName, text, languageVersion, true,
        isJsonModulePath(fileName) ? ts.ScriptKind.JSON : undefined);
    },
    getDefaultLibFileName: defaultHost.getDefaultLibFileName,
    getCurrentDirectory: () => root,
    getCanonicalFileName: defaultHost.getCanonicalFileName,
    getNewLine: () => "\n",
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    fileExists: (fileName) => inputsByFile.has(compilerPath(fileName)) ||
      jsonInputsByFile.has(compilerPath(fileName)) ||
      contractByFile.has(compilerPath(fileName)) ||
      (isLibrary(fileName) && defaultHost.fileExists(fileName)),
    readFile: (fileName) => contractByFile.get(compilerPath(fileName))?.text ??
      (isLibrary(fileName) ? defaultHost.readFile(fileName) : workspaceText(fileName)),
    writeFile: () => undefined,
    resolveModuleNameLiterals(literals, containingFile) {
      const containingPath = compilerPath(containingFile);
      const containing = inputsByFile.get(containingPath);
      const bundledContract = contractByFile.has(containingPath);
      // TypeScript shares the module resolution for repeated require literals in
      // one file. Admit that module when a load is proven, then let the checker
      // distinguish the real CommonJS binding from locally shadowed calls.
      const requireAnchors = new Map<string, Set<string>>();
      for (const literal of literals) {
        const load = literal.parent;
        if (containing === undefined ||
            !ts.isCallExpression(load) || load.expression.kind === ts.SyntaxKind.ImportKeyword) continue;
        const site = nodeLocationKey(load.getSourceFile(), load);
        const fact = factsByPath.get(containing.path)?.imports.find(entry =>
          entry.commonJs && entry.moduleSpecifier === literal.text && locationKey(entry.location) === site);
        if (fact) {
          const anchors = requireAnchors.get(literal.text) ?? new Set<string>();
          anchors.add(fact.requireBase ?? "");
          requireAnchors.set(literal.text, anchors);
        }
      }
      return literals.map((literal) => {
        const load = literal.parent;
        const dynamicImport = ts.isCallExpression(load) && load.expression.kind === ts.SyntaxKind.ImportKeyword;
        const requireCall = ts.isCallExpression(load) && !dynamicImport;
        const anchors = requireCall ? requireAnchors.get(literal.text) : undefined;
        // TypeScript caches resolution by specifier. Different proven anchors can target different packages.
        if (anchors && anchors.size > 1) return {resolvedModule: undefined};
        const anchor = anchors?.values().next().value || undefined;
        const zodSubpath = versionedZodContracts.has(literal.text);
        const zodModule = literal.text === "zod" || zodSubpath;
        const compilerApi = literal.text === "typescript";
        const resolution = containing === undefined ? undefined : modules.resolve(literal.text, containing,
          anchors || ts.isExternalModuleReference(load) ? true : undefined, anchor,
          zodModule ? "zod" : compilerApi || declarationPackages.has(literal.text) ? literal.text : undefined, dynamicImport);
        const targetPath = resolution?.workspacePath ?? resolution?.emittedSourcePath;
        const target = targetPath === undefined ? undefined : inputs.get(targetPath);
        let contractSpecifier: string | undefined = literal.text;
        if (zodModule) {
          const [major = 0, minor = 0] = (resolution?.packageVersion?.split(".") ?? []).map(Number);
          if (literal.text === "zod" && major === 3) contractSpecifier = "zod/v3";
          if (literal.text === "zod" && major === 4) contractSpecifier = "zod/v4";
          if (zodSubpath && !(major === 4 || (major === 3 && minor >= 25))) contractSpecifier = undefined;
        }
        let contract = contractSpecifier !== undefined && (bundledContract || resolution?.external)
          ? contractBySpecifier.get(contractSpecifier) : undefined;
        const catalogParent = declarationPackages.get(contractByFile.get(containingPath)?.packageName ?? "");
        if (catalogParent) {
          // The entire supported dependency chain was checked at its workspace issuer.
          contract = catalogParent.dependencies.includes(literal.text) ? loadDeclarations(literal.text) : undefined;
          const relative = catalogParent.relatives?.get(literal.text);
          const sibling = relative && declarationPackages.get(relative);
          if (relative && sibling && catalogParent.owner && sibling.owner === catalogParent.owner &&
              sibling.version === catalogParent.version && !sibling.dependencies.length)
            contract = loadDeclarations(relative);
        } else if (containing && resolution?.external && !anchor &&
            (compilerApi ? resolution.packageVersion === ts.version
              : matchesDeclarations(literal.text, containing, resolution.packageVersion))) {
          contract = loadDeclarations(literal.text);
        }
        if (contract !== undefined && requireCall && (!includeNodeContracts || !anchors)) {
          contract = undefined;
        }
        const resolvedModule = target !== undefined && (inputsByFile.has(compilerPath(target.absolutePath)) ||
          jsonInputsByFile.has(compilerPath(target.absolutePath)))
          ? { resolvedFileName: target.absolutePath, extension: extensionOf(target.path), isExternalLibraryImport: false }
          : contract === undefined ? undefined : {
            resolvedFileName: contract.fileName, extension: ts.Extension.Dts, isExternalLibraryImport: true
          };
        return { resolvedModule };
      });
    }
  };
  let program: ts.Program | undefined;

  const targetOf = (
    declaration: ts.Declaration, allowObjectOwner = false, allowReturnedMethod = false, allowComputedSymbol = false
  ): ProjectCallTarget | undefined => {
    const source = declaration.getSourceFile();
    const canonicalFile = compilerPath(source.fileName);
    if (canonicalFile === globalsPath) return { kind: "runtime", packageName: "runtime:node" };
    const contract = contractByFile.get(canonicalFile);
    if (contract && (contract.packageName === "typescript" || declarationPackages.has(contract.packageName))) {
      const parts: string[] = [];
      for (let node: ts.Node = declaration; !ts.isSourceFile(node); node = node.parent) {
        const name = (node as ts.NamedDeclaration).name;
        if (name && ts.isIdentifier(name)) parts.unshift(name.text);
      }
      if (contract.packageName === "typescript" && parts[0] === "ts") parts.shift();
      return parts.length ? { kind: "package", packageName: contract.packageName, declaration: parts.join(".") } : undefined;
    }
    if (contract !== undefined) return { kind: "package", packageName: contract.packageName };
    const library = trustedLibraryName(source.fileName, libraryDirectory);
    if (library !== undefined) return libraryTarget(declaration, library);
    const input = inputsByFile.get(compilerPath(source.fileName));
    if (input === undefined) return undefined;
    let byLocation = declarationCache.get(source);
    if (byLocation === undefined) {
      byLocation = new Map();
      for (const fact of factsByPath.get(input.path)?.declarations ?? []) {
        const key = locationKey(fact.location);
        const list = byLocation.get(key) ?? [];
        list.push(fact);
        byLocation.set(key, list);
      }
      declarationCache.set(source, byLocation);
    }
    const container = allowObjectOwner ? containingObjectVariable(declaration) : undefined;
    const fact = indexedDeclaration(declaration, byLocation) ??
      (container === undefined ? undefined : indexedDeclaration(container, byLocation));
    if (fact === undefined || fact.objectMember?.classLiteral || (fact.classMember?.computedSymbol && !allowComputedSymbol) ||
        (fact.returnedObjectMethod && !allowReturnedMethod && !allowObjectOwner)) return undefined;
    return { kind: "symbol", path: input.path, name: fact.name };
  };
  const referenceTarget = (
    checker: ts.TypeChecker,
    node: ts.Node,
    depth = 0
  ): ProjectCallTarget | undefined => {
    if (depth >= 8) return undefined;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
        ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) {
      return referenceTarget(checker, node.expression, depth + 1);
    }
    const name = ts.isPropertyAccessExpression(node) ? node.name : node;
    let symbol = ts.isIdentifier(name) && ts.isShorthandPropertyAssignment(name.parent)
      ? checker.getShorthandAssignmentValueSymbol(name.parent)
      : checker.getSymbolAtLocation(name);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [];
    const indexed = commonTarget(declarations.map((item) => targetOf(item, true)));
    if (indexed !== undefined || declarations.length !== 1) return indexed;
    const declaration = declarations[0]!;
    return ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined &&
      ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)
      ? referenceTarget(checker, declaration.initializer, depth + 1)
      : undefined;
  };
  const sourceImplementation = (checker: ts.TypeChecker, declaration: ts.SignatureDeclaration) => {
    if (ts.isFunctionExpression(declaration) || ts.isArrowFunction(declaration)) return declaration;
    if (!(ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration) ||
          ts.isConstructorDeclaration(declaration))) return undefined;
    if (declaration.body !== undefined) return declaration;
    if (ts.isConstructorDeclaration(declaration)) {
      return declaration.parent.members.find((member) => ts.isConstructorDeclaration(member) && member.body !== undefined);
    }
    const candidates = declaration.name === undefined ? undefined :
      checker.getSymbolAtLocation(declaration.name)?.declarations?.filter((item) =>
        (ts.isFunctionDeclaration(item) || ts.isMethodDeclaration(item)) && item.body !== undefined
      );
    return candidates?.length === 1 ? candidates[0] : undefined;
  };

  const receiverFlow = createReceiverFlow();
  const resolveLocalArray = createLocalArrayCallResolver();
  const symbolKeyedMethods = new Set([...factsByPath.values()].filter(file =>
    file.declarations.some(declaration => declaration.classMember?.computedSymbol)).map(file => file.path));
  const resolveSymbolMethods = createUniqueSymbolMethodResolver((checker, identifier) => {
    const declarations = checker.getSymbolAtLocation(identifier)?.declarations;
    return declarations?.some(declaration =>
      trustedLibraryName(declaration.getSourceFile().fileName, libraryDirectory) !== undefined) === true;
  });
  let unsafeSymbolDispatchPaths: Set<string> | undefined;
  let unsafeFactoryRuntimePaths: Set<string> | undefined;
  function safeSymbolDispatch(path: string): boolean {
    unsafeSymbolDispatchPaths ??= affectedByModuleSideEffects([...factsByPath.values()]
      .filter(file => file.symbolFactoryMayChange || file.importedPrototypeMayChange || file.prototypeApisMayChange).map(file => file.path));
    return !unsafeSymbolDispatchPaths.has(path);
  }
  const readJestFixture = createJestFixtureReader();
  function* callerSources() {
    for (const file of factsByPath.values()) {
      const input = inputs.get(file.path);
      if (!input || !file.imports.length) continue;
      const imports = file.imports.filter(item => !item.typeOnly && !item.commonJs && !item.profileConstraint &&
        modules.resolveImport(item, input).workspacePath !== undefined);
      if (!imports.length) continue;
      const source = program?.getSourceFile(input.absolutePath);
      if (!source) continue;
      yield { source, bindings: new Set(imports.flatMap(item => item.bindings.map(binding => binding.localName))),
        hasDynamicImport: imports.some(item => item.dynamic) };
    }
  }
  let incoming: ReturnType<typeof indexImportedCallers> | undefined;
  let dispatch: ReturnType<typeof indexRegistryDispatch> | undefined;
  const directCallers = (checker: ts.TypeChecker) => incoming ??= indexImportedCallers(checker, callerSources(), maxSignatures);
  const resolveWorkspaceSource = (source: ts.SourceFile, specifier: string) => {
    const containing = inputsByFile.get(compilerPath(source.fileName));
    const path = containing && modules.resolve(specifier, containing, undefined, undefined, undefined, true).workspacePath;
    const target = path && inputs.get(path);
    return target ? program?.getSourceFile(target.absolutePath) : undefined;
  };
  let unsafeReactTupleSources: Set<string> | undefined;
  function safeReactTupleSource(source: ts.SourceFile): boolean {
    const input = inputsByFile.get(compilerPath(source.fileName));
    if (!input) return false;
    unsafeReactTupleSources ??= affectedByModuleSideEffects([...factsByPath.values()].filter(file => {
      if (file.arrayIteratorModified) return true;
      const react = file.imports.filter(fact => fact.moduleSpecifier === "react" && !fact.typeOnly);
      if (react.some(fact => fact.commonJs || fact.dynamic)) return true;
      if (!react.some(fact => fact.bindings.some(binding =>
        !binding.typeOnly && ["*", "default"].includes(binding.importedName)))) return false;
      const location = inputs.get(file.path);
      const module = location && program?.getSourceFile(location.absolutePath);
      return module !== undefined && program !== undefined && !unexposedReactObject(program.getTypeChecker(), module);
    }).map(file => file.path));
    return !unsafeReactTupleSources.has(input.path);
  }
  const unsafeMockHistoryByMethod = new Map<string, Set<string>>();
  function safeMockHistory(path: string, method: string): boolean {
    let unsafe = unsafeMockHistoryByMethod.get(method);
    if (!unsafe) {
      unsafe = affectedByModuleSideEffects([...factsByPath.values()].filter(file =>
        file.mockFactoryModified || file.replacedArrayMethods?.some(name => name === "*" || name === method))
        .map(file => file.path));
      unsafeMockHistoryByMethod.set(method, unsafe);
    }
    return !unsafe.has(path);
  }
  const workspaceFileWriters = [...factsByPath.values()].filter(file => file.workspaceFilesMayChange).map(file => file.path);
  const workspaceFileWriterPaths = new Set(workspaceFileWriters);
  const safeFilesWithLocalWrites = new Map<string, boolean>();
  let filesAffectedByWrites: Set<string> | undefined;
  let filesAffectedByJsonParser: Set<string> | undefined;
  function safeWorkspaceFileContents(path: string): boolean {
    if (!workspaceFileWriterPaths.has(path)) {
      filesAffectedByWrites ??= affectedByModuleSideEffects(workspaceFileWriters);
      return !filesAffectedByWrites.has(path);
    }
    // The extractor already checked the order of writes within the reader itself.
    let safe = safeFilesWithLocalWrites.get(path);
    if (safe === undefined) {
      safe = !affectedByModuleSideEffects(workspaceFileWriters.filter(writer => writer !== path)).has(path);
      safeFilesWithLocalWrites.set(path, safe);
    }
    return safe;
  }
  const jsonShapes = new Map<string, unknown>();
  let remainingJsonBytes = 8 * 1024 * 1024;
  const resolvesJsonArray = createStaticJsonArrayResolver((path) => {
    if (jsonShapes.has(path)) return jsonShapes.get(path);
    const input = inputs.get(path);
    let value: unknown;
    if (input && remainingJsonBytes > 0) {
      const read = readBoundedWorkspaceUtf8(input, root, Math.min(maxFileBytes, remainingJsonBytes));
      if ("buffer" in read) {
        remainingJsonBytes -= read.buffer.byteLength;
        try { value = JSON.parse(read.buffer.toString("utf8")); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
    }
    jsonShapes.set(path, value);
    return value;
  }, (path, method) => {
    filesAffectedByJsonParser ??= affectedByModuleSideEffects([...factsByPath.values()]
      .filter(file => file.jsonParserMayChange).map(file => file.path));
    return !unsafeResourceReaders.has(path) && !filesAffectedByJsonParser.has(path) &&
      safeWorkspaceFileContents(path) && safeMockHistory(path, method);
  });
  const sitesFor = (source: ts.SourceFile, file: TypeScriptFileFacts) => {
    let sites = siteCache.get(source);
    if (!sites) { sites = findSites(source, file); siteCache.set(source, sites); }
    return sites;
  };
  const computedFiles = [...factsByPath.values()].filter(f => f.computedImportCalls?.length);
  const computedPaths = new Set(computedFiles.map(f => f.path));
  function indexComputed(checker: ts.TypeChecker) {
    const stableFunctions = new Map<ts.FunctionDeclaration, boolean>();
    const bySite = new Map<ts.CallExpression, {targets: ts.FunctionDeclaration[]; complete: boolean}>();
    const byFunction = new Map<ts.Node, ts.CallExpression[]>();
    for (const f of computedFiles) {
      const input = inputs.get(f.path);
      const source = input && program?.getSourceFile(input.absolutePath);
      if (!source) continue;
      const sites = sitesFor(source, f);
      for (const fact of f.computedImportCalls!) {
        const site = sites.get("calls:" + locationKey(fact.location));
        if (!site || !ts.isCallExpression(site)) continue;
        const targets = new Set<ts.FunctionDeclaration>();
        let complete = true;
        for (const candidate of fact.targets) {
          const file = resolveWorkspaceSource(source, candidate.specifier);
          const module = file && checker.getSymbolAtLocation(file);
          const exports = module && checker.getExportsOfModule(module);
          const symbol = exports?.find(s => s.name === candidate.name);
          const d = symbol?.valueDeclaration;
          const expected = path.resolve(path.dirname(source.fileName), candidate.specifier);
          if (!file || compilerPath(file.fileName) !== compilerPath(expected) || file.isDeclarationFile ||
              exports?.some(s => s.name === "then") || (candidate.nodeUrl && !includeNodeContracts) ||
              (candidate.noDefault && (!/\.m(?:js|ts)$/iu.test(file.fileName) || exports?.some(s => s.name === "default"))) ||
              !d || !ts.isFunctionDeclaration(d) || d.getSourceFile() !== file || !d.body || symbol?.declarations?.length !== 1) {
            complete = false;
            continue;
          }
          let stable = stableFunctions.get(d);
          if (stable === undefined) { stable = stableExportedFunction(checker, d); stableFunctions.set(d, stable); }
          if (stable) targets.add(d);
          else complete = false;
        }
        if (!targets.size) continue;
        bySite.set(site, {targets: [...targets], complete});
        if (site.arguments.some(ts.isSpreadElement) || extractProfileConstraint(site) ||
            fact.targets.some(t => t.rowDependentArguments)) continue;
        for (const target of targets) {
          const incoming = byFunction.get(target) ?? [];
          if (incoming.length < maxSignatures) incoming.push(site);
          byFunction.set(target, incoming);
        }
      }
    }
    return {bySite, byFunction};
  }
  let computed: ReturnType<typeof indexComputed> | undefined;
  const computedIndex = (checker: ts.TypeChecker) => computed ??= indexComputed(checker);
  const registryDispatch = (checker: ts.TypeChecker) => dispatch ??= indexRegistryDispatch(checker, directCallers(checker).calls, resolveWorkspaceSource, site => {
    // Reuse the exact file-local guard proof. Project-wide JS expando symbols
    // may also contain assignments from unrelated entry points.
    const source = site.getSourceFile();
    const input = inputsByFile.get(compilerPath(source.fileName));
    const key = nodeLocationKey(source, site);
    return (input && factsByPath.get(input.path)?.imports.filter(fact =>
      fact.finiteTemplate && locationKey(fact.location) === key).map(fact => fact.moduleSpecifier)) ?? [];
  }, maxSignatures);
  const unsafeStringMethods = new Map<string, Set<string>>();
  let unsafeFileReads: Set<string> | undefined;
  const modifiedReadSites = new WeakMap<ts.SourceFile, ReadonlySet<string>>();
  function trustedPrimitiveStringCall(checker: ts.TypeChecker, call: ts.CallExpression): boolean {
    const encoding = call.arguments[1];
    if (!includeNodeContracts || !encoding || call.arguments.some(ts.isSpreadElement) ||
        !ts.isStringLiteralLike(encoding) || !/^utf-?8$/iu.test(encoding.text)) return false;
    const declaration = checker.getResolvedSignature(call)?.declaration;
    if (!declaration || !ts.isFunctionDeclaration(declaration) || declaration.name?.text !== "readFileSync" ||
        contractByFile.get(compilerPath(declaration.getSourceFile().fileName))?.packageName !== "node:fs") return false;
    const source = call.getSourceFile();
    const input = inputsByFile.get(compilerPath(source.fileName));
    const facts = input && factsByPath.get(input.path);
    if (!facts) return false;
    unsafeFileReads ??= affectedByModuleSideEffects([...factsByPath.values()]
      .filter(file => file.resourceReadApisMayChange).map(file => file.path));
    if (unsafeFileReads.has(facts.path)) return false;
    let modified = modifiedReadSites.get(source);
    if (modified === undefined) {
      modified = new Set(facts.calls.filter(item => item.receiverMemberModified).map(item => locationKey(item.location)));
      modifiedReadSites.set(source, modified);
    }
    return !modified.has(nodeLocationKey(source, call));
  }
  // If declarations are unavailable, an explicit receiver annotation is
  // still a source dependency. Keep the subpath and the original export
  // name, and leave the executable target open.
  function externalReceiver(checker: ts.TypeChecker, expression: ts.Expression): ProjectCallResolution | undefined {
    const member = memberExpression(expression);
    if (!member || !/^[\w$]+$/u.test(member.name)) return undefined;
    const receiver = unwrap(member.object);
    const field = memberExpression(receiver);
    let symbol = field ? checker.getPropertyOfType(checker.getNonNullableType(
      checker.getTypeAtLocation(field.object)), field.name) : checker.getSymbolAtLocation(receiver);
    const binding = symbol?.valueDeclaration;
    if (binding && ts.isBindingElement(binding) && !binding.initializer && !binding.dotDotDotToken &&
        ts.isObjectBindingPattern(binding.parent)) {
      const key = binding.propertyName ?? binding.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key))
        symbol = checker.getPropertyOfType(checker.getTypeAtLocation(binding.parent), key.text);
    }
    if (symbol?.declarations?.length !== 1) return undefined;
    const declaration = symbol.declarations[0]!;
    if (!ts.isPropertySignature(declaration) && !ts.isPropertyDeclaration(declaration) &&
        !ts.isParameter(declaration) && !ts.isVariableDeclaration(declaration)) return undefined;
    const annotation = declaration.type;
    if (!annotation || !ts.isTypeReferenceNode(annotation)) return undefined;
    const type = annotation.typeName;
    const base = ts.isQualifiedName(type) ? type.left : type;
    if (!ts.isIdentifier(base)) return undefined;
    const imports = checker.getSymbolAtLocation(base)?.declarations;
    if (imports?.length !== 1) return undefined;
    const imported = imports[0]!;
    let exportName: string;
    let source: ts.ImportDeclaration | ts.JSDocImportTag;
    if (ts.isImportSpecifier(imported) && ts.isIdentifier(type)) {
      source = imported.parent.parent.parent;
      exportName = (imported.propertyName ?? imported.name).text;
    } else if (ts.isNamespaceImport(imported) && ts.isQualifiedName(type)) {
      source = imported.parent.parent;
      exportName = type.right.text;
    } else if (ts.isImportClause(imported) && ts.isIdentifier(type)) {
      source = imported.parent;
      exportName = "default";
    } else return undefined;
    if (!ts.isImportDeclaration(source) || !ts.isStringLiteralLike(source.moduleSpecifier) ||
        !/^[\w$]+$/u.test(exportName)) return undefined;
    const specifier = source.moduleSpecifier.text;
    const issuer = inputsByFile.get(compilerPath(source.getSourceFile().fileName));
    if (!issuer || !/^(?:@[\w.-]+\/)?[\w-][\w./-]*$/u.test(specifier) ||
        !modules.resolve(specifier, issuer).external) return undefined;
    return { targets: [{kind: "package", packageName: specifier, declaration: exportName + "." + member.name}],
      origin: "external-receiver", complete: false };
  }
  let unsafeFreezePaths: Set<string> | undefined;
  const resolveLocalOrigin = createCallableOriginResolver(
    declaration => contractByFile.has(compilerPath(declaration.getSourceFile().fileName)),
    declaration => contractByFile.get(compilerPath(declaration.getSourceFile().fileName))?.packageName === "react",
    (checker, factory) => {
      const {calls, extraCalls} = directCallers(checker);
      return [...(calls.get(factory) ?? []), ...(computedIndex(checker).byFunction.get(factory) ?? []),
        ...(extraCalls.get(factory) ?? [])];
    },
    (checker, factory) => directCallers(checker).renders.get(factory) ?? [],
    safeReactTupleSource,
    call => {
      const literal = call.arguments[0];
      if (!includeNodeContracts || !literal || !ts.isStringLiteralLike(literal)) return undefined;
      const source = call.getSourceFile();
      const input = inputsByFile.get(compilerPath(source.fileName));
      const contract = contractBySpecifier.get(literal.text);
      if (!input || !contract) return undefined;
      const key = nodeLocationKey(source, call);
      const fact = factsByPath.get(input.path)?.imports.find(item => item.commonJs && !item.profileConstraint &&
        item.moduleSpecifier === literal.text && locationKey(item.location) === key);
      return fact && modules.resolve(literal.text, input, true, fact.requireBase)?.external
        ? program?.getSourceFile(contract.fileName) : undefined;
    },
    (checker, factory, key) => registryDispatch(checker).contexts.get(factory)?.get(key),
    {
      isRuntimeModule(source) {
        if (ts.isExternalModule(source) || /\.[mc](?:j|t)s$/iu.test(source.fileName)) return true;
        const input = inputsByFile.get(compilerPath(source.fileName));
        return includeNodeContracts && input !== undefined &&
          factsByPath.get(input.path)?.imports.some(fact => fact.commonJs && !fact.typeOnly) === true;
      },
      trustedPrimitiveStringCall,
      frozenLiteral(checker, call) {
        if (call.questionDotToken || call.arguments.length !== 1) return;
        const member = memberExpression(call.expression);
        if (member?.name !== "freeze" || !ts.isIdentifier(member.object) || member.object.text !== "Object") return;
        const literal = unwrap(call.arguments[0]!);
        if (!ts.isObjectLiteralExpression(literal)) return;
        const input = inputsByFile.get(compilerPath(call.getSourceFile().fileName));
        if (!input || !modules.allowsRuntimeLibrary(input, "ecmascript")) return;
        const object = checker.getSymbolAtLocation(member.object);
        if (!object?.declarations?.length || object.declarations.some(d =>
          !trustedLibraryName(d.getSourceFile().fileName, libraryDirectory))) return;
        unsafeFreezePaths ??= affectedByModuleSideEffects([...factsByPath.values()]
          .filter(file => file.objectFreezeMayChange || file.prototypeApisMayChange).map(file => file.path));
        return unsafeFreezePaths.has(input.path) ? undefined : literal;
      },
      fromTrustedStringLibrary(declaration) {
        return trustedLibraryName(declaration.getSourceFile().fileName, libraryDirectory) !== undefined &&
          ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === "String";
      },
      safeStringMethod(source, member) {
        const input = inputsByFile.get(compilerPath(source.fileName));
        if (!input) return false;
        let unsafe = unsafeStringMethods.get(member);
        if (unsafe === undefined) {
          unsafe = affectedByModuleSideEffects([...factsByPath.values()].filter(file =>
            file.replacedStringMethods?.some(name => name === member || name === "*")).map(file => file.path));
          unsafeStringMethods.set(member, unsafe);
        }
        return !unsafe.has(input.path);
      }
    }
  );
  const wasmReads = new Map<string, ReadonlyMap<string, string>>();
  for (const fact of factsByPath.values()) {
    if (!includeNodeContracts || fact.workspaceFilesMayChange || unsafeResourceReaders.has(fact.path) ||
        unsafeWasmReaders.has(fact.path)) continue;
    const reads = fact.staticFileReads.filter(read => read.wasm === "buffer" && inputs.has(read.targetPath));
    if (reads.length) wasmReads.set(fact.path, new Map(reads.map(read => [locationKey(read.location), read.targetPath])));
  }
  const workspaceWasm = new Map<string, { path: string; digest: string; metadata: WasmBinaryMetadata } | null>();
  let remainingWasmBytes = 32 * 1024 * 1024;
  const workspaceWasmReader = (source: ts.SourceFile) => {
    if (wasmReads.size === 0) return;
    const reader = inputsByFile.get(compilerPath(source.fileName));
    const reads = reader && wasmReads.get(reader.path);
    if (!reader || !reads || !safeWorkspaceFileContents(reader.path)) return;
    return (call: ts.CallExpression) => {
      const argument = call.arguments[0];
      const binaryPath = argument && reads.get(nodeLocationKey(source, argument));
      if (binaryPath === undefined) return;
      if (!workspaceWasm.has(binaryPath)) {
        const input = inputs.get(binaryPath)!;
        const limit = Math.min(8 * 1024 * 1024, remainingWasmBytes);
        const read = limit > 0 ? readBoundedWorkspaceBuffer(input, root, limit) : undefined;
        if (Buffer.isBuffer(read)) {
          remainingWasmBytes -= read.byteLength;
          const metadata = readWasmBinaryMetadata(read);
          if (metadata !== undefined) {
            workspaceWasm.set(binaryPath, { path: binaryPath, digest: sha256(read), metadata });
          }
        }
        if (!workspaceWasm.has(binaryPath)) workspaceWasm.set(binaryPath, null);
      }
      return workspaceWasm.get(binaryPath) ?? undefined;
    };
  };
  const resolveWasmCallable = createWasmCallableResolver(
    (declaration) => trustedLibraryName(declaration.getSourceFile().fileName, libraryDirectory) === undefined
      ? undefined : wasmApiOwner(declaration),
    (declaration, owner) => {
      const file = declaration.getSourceFile().fileName;
      if (owner === "base64" && contractByFile.get(compilerPath(file))?.packageName === "node:buffer") return true;
      if (trustedLibraryName(file, libraryDirectory) === undefined || !ts.isInterfaceDeclaration(declaration.parent) ||
          declaration.parent.name.text !== "Uint8ArrayConstructor") return false;
      return owner === "bytes" ? ts.isConstructSignatureDeclaration(declaration) : ts.isMethodSignature(declaration) &&
        ts.isIdentifier(declaration.name) && declaration.name.text === "fromBase64";
    },
    (checker, expression) => {
      if (!ts.isIdentifier(expression) || expression.text !== "WebAssembly") return false;
      const declarations = checker.getSymbolAtLocation(expression)?.declarations;
      return !!declarations?.length && declarations.every(declaration =>
        trustedLibraryName(declaration.getSourceFile().fileName, libraryDirectory) !== undefined);
    },
    workspaceWasmReader
  );
  // An explicit implements clause relates two declarations. It says nothing
  // about which callers actually receive an instance of that class.
  function implementations(link: (method: SourceTarget, signature: SourceTarget, location: SourceLocation) => void) {
    for (const input of inputsByFile.values()) {
      const members = factsByPath.get(input.path)!.declarations.filter(fact =>
        fact.classMember && !fact.classMember.isStatic && fact.declarationKind === "method");
      if (!members.length || !workspaceText(input.absolutePath)?.includes("implements")) continue;
      program ??= ts.createProgram(rootNames, options, host);
      const source = program.getSourceFile(input.absolutePath);
      if (!source) continue;
      const checker = program.getTypeChecker();
      const methods = new Map(members.map(fact => [locationKey(fact.location), fact]));
      const visit = (node: ts.Node): void => {
        if (ts.isClassLike(node)) {
          for (const clause of node.heritageClauses ?? []) {
            if (clause.token !== ts.SyntaxKind.ImplementsKeyword) continue;
            for (const type of clause.types) {
              const contract = checker.getTypeAtLocation(type);
              for (const method of node.members) {
                if (!ts.isMethodDeclaration(method) || !method.body) continue;
                const fact = methods.get(nodeLocationKey(source, method));
                if (!fact?.classMember || fact.classMember.computedSymbol) continue;
                const property = checker.getPropertyOfType(contract, fact.classMember.name);
                for (const declaration of property?.declarations ?? []) {
                  if (!ts.isMethodSignature(declaration) && !ts.isPropertySignature(declaration)) continue;
                  const signature = targetOf(declaration);
                  if (signature?.kind === "symbol")
                    link({kind: "symbol", path: input.path, name: fact.name}, signature, fact.location);
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  const resolve = (call: CallFact, jestGlobals = false, reference?: SignatureReference,
    signatureOnly = false, reportBlock?: (reason: "type_information_unavailable" | "lookup_budget" |
      "signature_budget" | "caller_value_open" | "compiler_input_unavailable" |
      "compiler_signature_without_executable_target") => void): ProjectCallResolution | undefined => {
    // A genuine module has its own lexical scope even when unrelated scripts
    // in the project program contribute ambient declarations. No type lookup is needed.
    if (!factsByPath.has(call.location.path)) return undefined;
    if (includeNodeContracts && call.nodeProcessSite === "ambient")
      return completeResolution({kind:"runtime", packageName:"runtime:node"});
    const input = inputs.get(call.location.path);
    if (input && call.factoryRuntimeCandidate && !call.receiverMemberModified &&
        !call.runtimeIterationModified && modules.allowsRuntimeLibrary(input, "ecmascript")) {
      unsafeFactoryRuntimePaths ??= affectedByModuleSideEffects([...factsByPath.values()]
        .filter(file => file.factoryPrototypesMayChange || file.prototypeApisMayChange).map(file => file.path));
      if (!unsafeFactoryRuntimePaths.has(input.path)) {
        return { targets: [{ kind: "runtime", packageName: "runtime:ecmascript" }],
          complete: true, origin: "factory-runtime" };
      }
    }
    if (input === undefined || !inputsByFile.has(compilerPath(input.absolutePath))) return undefined;
    if (lookups >= maxLookups) {
      reportBlock?.("lookup_budget");
      return undefined;
    }
    lookups += 1;
    program ??= ts.createProgram(rootNames, options, host);
    const source = program.getSourceFile(input.absolutePath);
    if (source === undefined) {
      reportBlock?.("compiler_input_unavailable");
      return undefined;
    }
    const sites = sitesFor(source, factsByPath.get(input.path)!);
    const site = sites.get(`${call.relation ?? "calls"}:${locationKey(call.location)}`);
    if (site === undefined) return undefined;
    const accepted = (target: ProjectCallTarget | undefined): ProjectCallTarget | undefined => {
      if (target?.kind === "package" && target.packageName === "node:buffer" && call.nodeBufferUntrusted) return undefined;
      if (target?.kind === "package" && target.declaration && call.receiverMemberModified) return undefined;
      if (target?.kind === "package" && call.receiverMemberModified &&
          ["@supabase/supabase-js", "@supabase/ssr", "playwright", "@playwright/test", "@jest/globals",
            "node:buffer", "node:sqlite", "node:fs", "node:fs/promises"].includes(target.packageName)) return undefined;
      if (target?.kind !== "runtime") return target;
      if (target.packageName === "runtime:node") return call.nodeProcessSite === "modified" ? undefined : target;
      const family = target.packageName === "runtime:ecmascript" ? "ecmascript" : "web";
      if (family === "ecmascript" && (call.runtimeIterationModified || call.nodeVersionModified || call.binaryRuntimeUntrusted)) return undefined;
      return modules.allowsRuntimeLibrary(input, family) ? target : undefined;
    };
    try {
      const checker = program.getTypeChecker();
      if (reference && ts.isCallExpression(site)) {
        // A call can depend on a type signature even if the receiver's
        // executable implementation is unknown or can vary by caller.
        let expression = unwrap(site.expression);
        // A const copy preserves the source signature, even for open dispatch.
        for (let depth = 0; depth < 8 && ts.isIdentifier(expression) && !call.bindingReassigned; depth++) {
          const init = constInitializer(bindingAt(checker, expression));
          if (!init) break;
          expression = unwrap(init);
        }
        const member = memberExpression(expression);
        const symbol = member && checker.getPropertyOfType(
          checker.getNonNullableType(checker.getTypeAtLocation(member.object)), member.name);
        const declarations = symbol?.declarations;
        if (declarations?.length && declarations.length <= maxSignatures &&
            declarations.some(d => ts.isMethodSignature(d) || ts.isPropertySignature(d))) {
          const targets = declarations.map(d => ts.isMethodSignature(d) || ts.isPropertySignature(d)
            ? targetOf(d) : undefined);
          const unique = commonTarget(targets) !== undefined;
          for (const target of targets) if (target?.kind === "symbol") reference(target, unique);
        }
      }
      if (signatureOnly) return undefined;
      if (ts.isCallExpression(site) && ts.isElementAccessExpression(site.expression) &&
          symbolKeyedMethods.has(input.path) && safeSymbolDispatch(input.path)) {
        const methods = resolveSymbolMethods(checker, site);
        if (methods?.length && methods.length <= maxSignatures) {
          const targets = methods.map(method => targetOf(method, false, false, true));
          if (targets.every(target => target !== undefined)) return completeResolution(...targets);
        }
      }
      if (ts.isCallExpression(site) && computedPaths.has(input.path)) {
        const dispatch = computedIndex(checker).bySite.get(site);
        if (dispatch) {
          const targets = dispatch.targets.map(d => targetOf(d)).filter(t => t !== undefined);
          if (targets.length) return {targets, complete: dispatch.complete && targets.length === dispatch.targets.length,
            origin: "computed-import"};
        }
      }
      const resolveOrigin = (expression: ts.Expression): ProjectCallResolution | undefined => {
        const local = resolveLocalOrigin(checker, expression);
        if (local === undefined) return undefined;
        const targets = local.declarations.map((declaration) => accepted(targetOf(declaration, false, !call.receiverMemberModified)));
        const indexed = targets.filter((target) => target !== undefined);
        if (indexed.length === 0 && !local.reactContext) return undefined;
        const unique = [...new Map(indexed.map((target) => [JSON.stringify(target), target])).values()];
        return {
          targets: unique,
          complete: local.complete && indexed.length === targets.length,
          origin: local.reactContext ? "react-context" : local.localMethodArgument ? "local-method-argument"
            : local.importedArgument ? "argument" : "local"
        };
      };
      if (ts.isCallExpression(site) || ts.isNewExpression(site)) {
        const expression = unwrap(site.expression);
        const member = ts.isCallExpression(site) ? memberExpression(expression) : undefined;
        if (member !== undefined) {
          const object = unwrap(member.object);
          if (includeNodeContracts && !call.receiverMemberModified && runtimeArrayMethods.has(member.name) &&
              resolvesJsonArray(checker, source, input.path, factsByPath.get(input.path)!.staticFileReads,
                member.object, member.name)) {
            const target = accepted({ kind: "runtime", packageName: "runtime:ecmascript" });
            if (target !== undefined) return completeResolution(target);
          }
          if (ts.isIdentifier(object) && ts.isCallExpression(site)) {
            const binding = checker.getSymbolAtLocation(object)?.valueDeclaration;
            if (binding && ts.isVariableDeclaration(binding) && ts.isForOfStatement(binding.parent.parent)) {
              const targets = [...(registryDispatch(checker).targets.get(site) ?? [])].map(d => targetOf(d)).filter(t => t !== undefined);
              if (targets.length) return { targets, complete: false, origin: "argument" };
            }
          }
          if (includeNodeContracts && call.nodeProcessSite !== "modified" && nodeProcessMethods.has(member.name) && ts.isIdentifier(object) && object.text === "process" &&
              unshadowedNodeProcess(checker, object, globalsPath)) {
            return completeResolution({ kind: "runtime", packageName: "runtime:node" });
          }
          const historyOrigin = runtimeArrayMethods.has(member.name) && !call.receiverMemberModified
            ? mockCallHistoryOrigin(member.object) : undefined;
          const mockHistory = historyOrigin && safeMockHistory(input.path, member.name) ? historyOrigin : undefined;
          if (mockMemberNames.has(member.name) || mockHistory !== undefined) {
            const modifiedJestGlobals = factsByPath.get(input.path)?.modifiedJestGlobals;
            const configuredGlobal = (name: string) => jestGlobals &&
              !modifiedJestGlobals?.some(modified => modified === "*" || modified === name);
            const jestBinding: JestBinding = (expression) => {
              const identifier = unwrap(expression);
              if (!ts.isIdentifier(identifier)) return undefined;
              const symbol = checker.getSymbolAtLocation(identifier);
              if (ambientJestBinding(symbol)) return identifier.text === "jest" && configuredGlobal("jest") ? "jest" : undefined;
              if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return undefined;
              const imported = checker.getAliasedSymbol(symbol);
              const declaration = imported.valueDeclaration;
              const target = declaration === undefined ? undefined : targetOf(declaration);
              if (target?.kind !== "package") return undefined;
              if (imported.name === "jest" && target.packageName === "@jest/globals") return "@jest/globals";
              return mockHistory !== undefined && imported.name === "vi" && target.packageName === "vitest"
                ? "vitest" : undefined;
            };
            if (mockHistory !== undefined && ts.isCallExpression(unwrap(mockHistory)) &&
                jestMockOrigin(checker, mockHistory, jestBinding, 0, false) !== undefined) {
              const target = accepted({ kind: "runtime", packageName: "runtime:ecmascript" });
              if (target) return completeResolution(target);
            }
            if (mockMemberNames.has(member.name)) {
              const packageName = jestMockOrigin(checker, member.object, jestBinding) ??
                declaredJestMock(checker, unwrap(member.object), jestBinding);
              if (packageName !== undefined) return completeResolution({ kind: "package", packageName });
            }
            const resolveTestApi = (expression: ts.Expression): JestTestApi | undefined => {
              let identifier = unwrap(expression);
              const parameterized = ts.isCallExpression(identifier);
              if (ts.isCallExpression(identifier)) {
                const each = memberExpression(identifier.expression);
                if (each?.name !== "each") return undefined;
                identifier = unwrap(each.object);
              }
              if (!ts.isIdentifier(identifier)) return undefined;
              const symbol = checker.getSymbolAtLocation(identifier);
              const ambient = ambientJestBinding(symbol);
              const imported = !ambient && symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : undefined;
              const declaration = imported?.valueDeclaration;
              const target = declaration === undefined ? undefined : targetOf(declaration);
              const name = ambient && configuredGlobal(identifier.text) ? identifier.text :
                target?.kind === "package" && (target.packageName === "@jest/globals" || target.packageName === "vitest")
                  ? imported?.name : undefined;
              if (parameterized && name === "beforeEach") return undefined;
              return name === "beforeEach" || name === "it" || name === "test" || name === "describe" ? name : undefined;
            };
            let fixtureReceiver = unwrap(mockHistory ?? member.object);
            for (let depth = 0; depth < maxSignatures && ts.isCallExpression(fixtureReceiver); depth++) {
              const fluent = memberExpression(fixtureReceiver.expression);
              if (fluent === undefined || !fluentMockMemberNames.has(fluent.name)) break;
              fixtureReceiver = unwrap(fluent.object);
            }
            const fixture = call.receiverMemberModified ? undefined : readJestFixture(checker, fixtureReceiver, resolveTestApi);
            const origin = fixture && jestMockOrigin(checker, fixture.expression, jestBinding, 0, mockHistory === undefined);
            const target = origin && (mockHistory === undefined || fixture.complete) && accepted(mockHistory === undefined
              ? { kind: "package", packageName: origin }
              : { kind: "runtime", packageName: "runtime:ecmascript" });
            if (fixture && target) return { targets: [target], complete: fixture.complete, origin: "jest-fixture" };
          }
        }
        const invoked = (member?.name === "call" || member?.name === "apply") &&
          isStandardFunctionAdapter(checker, site.expression, member.name, libraryDirectory)
          ? member.object : site.expression;
        const bound = ts.isCallExpression(site) && !call.receiverMemberModified
          ? boundFunctionTarget(checker, invoked, libraryDirectory, (binding) => {
            const facts = factsByPath.get(input.path)!;
            let modified = modifiedOccurrences.get(facts);
            if (modified === undefined) {
              modified = new Set([...facts.calls, ...(facts.unmodeledMemberCalls ?? [])]
                .filter(fact => fact.receiverMemberModified).map(fact => locationKey(fact.location)));
              modifiedOccurrences.set(facts, modified);
            }
            return modified.has(nodeLocationKey(binding.getSourceFile(), binding));
          })
          : undefined;
        const effectiveCallee = bound ?? invoked;
        const callee = unwrap(effectiveCallee);
        const permitsWasm = () => modules.allowsRuntimeLibrary(input, "web");
        const callOrigin = (): ProjectCallResolution | undefined => {
          if (!ts.isCallExpression(site)) return undefined;
          const inferred = resolveOrigin(callee);
          const local = inferred !== undefined && bound !== undefined ? {...inferred, origin: "bound" as const} : inferred;
          if (local?.complete) return local;
          const entry = ts.isCallExpression(callee) && permitsWasm()
            ? localWasmTableEntry(checker, callee, (declaration) =>
              trustedLibraryName(declaration.getSourceFile().fileName, libraryDirectory) !== undefined &&
              wasmApiOwner(declaration) === "Table") : undefined;
          if (entry !== undefined) {
            const known = resolveOrigin(entry);
            if (known !== undefined) return known;
          }
          const target = accepted({ kind: "runtime", packageName: "runtime:webassembly" });
          const wasm = target === undefined ? undefined : resolveWasmCallable(checker, callee);
          if (wasm === undefined || target === undefined) {
            if (bound || call.receiverMemberModified || call.bindingReassigned ||
                (local && local.origin !== "local")) return local;
            const remote = local ?? externalReceiver(checker, callee);
            if ((!local && remote) || !member || call.inferredCallable || call.runtimeIterationModified ||
                call.factoryRuntimeCandidate || call.boundInvocationCandidate) return remote;
            const via = receiverFlow(checker, member.object, member.name);
            if (!via) return local;
            const matches = via.map(decl => accepted(targetOf(decl, false, true)));
            const single = commonTarget([...matches, ...(local?.targets ?? [])]);
            return single ? {targets: [single], complete: true, origin: "receiver-flow"} : local;
          }
          const binary: ProjectCallTarget | undefined = wasm.module === undefined || wasm.exportName === undefined
            ? undefined : {
                kind: "wasm", path: wasm.module.path ?? input.path, digest: wasm.module.digest, metadata: wasm.module.metadata,
                exportName: wasm.exportName, wasmKind: wasm.kind, ...(wasm.slots === undefined ? {} : { slots: wasm.slots })
              };
          return {
            targets: [...(local?.targets ?? []), target, ...(binary === undefined ? [] : [binary])],
            complete: false,
            origin: wasm.kind === "table" ? "wasm-table" : "wasm-export"
          };
        };
        if (ts.isCallExpression(site) && ts.isElementAccessExpression(callee)) {
          const local = resolveLocalArray(checker, callee);
          if (local !== undefined) {
            const targets = local.declarations.map((declaration) => targetOf(declaration));
            const indexed = targets.filter((target) => target !== undefined);
            if (indexed.length > 0) {
              return { targets: indexed, complete: local.complete && indexed.length === targets.length, origin: "array" };
            }
          }
        }
        if (ts.isIdentifier(callee)) {
          const declaration = checker.getSymbolAtLocation(callee)?.valueDeclaration;
          // A caller-supplied function can satisfy the type of another function.
          if (declaration !== undefined && ts.isParameter(declaration)) {
            const origin = callOrigin();
            if (!origin) reportBlock?.("caller_value_open");
            return origin;
          }
        }
        const kind = ts.isCallExpression(site) ? ts.SignatureKind.Call : ts.SignatureKind.Construct;
        const candidates = calleeTypes(checker, effectiveCallee);
        if (candidates.length > maxSignatures) {
          reportBlock?.("signature_budget");
          return undefined;
        }
        const targets = candidates.flatMap((candidate) => {
          const signatures = checker.getSignaturesOfType(candidate, kind);
          if (signatures.length === 0 || signatures.length > maxSignatures) return [undefined];
          return signatures.map((signature) => {
            const declaration = signature.getDeclaration();
            if (declaration === undefined) {
              const owner = candidate.getSymbol()?.valueDeclaration;
              return ts.isNewExpression(site) && owner !== undefined && ts.isClassLike(owner)
                ? targetOf(owner) : undefined;
            }
            const declarationFile = declaration.getSourceFile().fileName;
            if (trustedLibraryName(declarationFile, libraryDirectory) !== undefined ||
                contractByFile.has(compilerPath(declarationFile))) return targetOf(declaration);
            const implementation = sourceImplementation(checker, declaration);
            return implementation === undefined ? undefined : targetOf(implementation);
          });
        });
        // lib.dom's Window & typeof globalThis also sees node timer overloads.
        // Narrow only an actual, unmodified DOM window binding to the Web API.
        if (member && !bound && !call.receiverMemberModified && !call.bindingReassigned &&
            (member.name === "setTimeout" || member.name === "setInterval") &&
            ts.isIdentifier(member.object) && member.object.text === "window" &&
            targets.some(t => t?.kind==="runtime" && t.packageName==="runtime:web") &&
            targets.every(t=> t?.kind==="runtime" && (t.packageName==="runtime:node" || t.packageName==="runtime:web"))) {
          const decls = bindingAt(checker,member.object)?.declarations;
          const web = accepted({kind:"runtime",packageName:"runtime:web"});
          if (web && decls?.length && decls.every(d=>trustedLibraryName(d.getSourceFile().fileName,libraryDirectory)==="lib.dom.d.ts"))
            return completeResolution(web);
        }
        const timerOverloads = includeNodeContracts && ts.isIdentifier(callee) &&
          (callee.text === "setTimeout" || callee.text === "setInterval") && !call.bindingReassigned &&
          targets.some(target => target?.kind === "runtime" && target.packageName === "runtime:node") &&
          targets.every(target => target?.kind === "runtime" &&
            (target.packageName === "runtime:node" || target.packageName === "runtime:web"));
        // Node and DOM declare the same global with different return types.
        // The selected Node profile supplies a handle even if DOM types are present.
        const common = accepted(timerOverloads ? { kind: "runtime", packageName: "runtime:node" } : commonTarget(targets));
        if (common !== undefined) {
          // Inferred return types can collapse structurally identical functions
          // to the first signature, losing the other executable branches.
          if (common.kind === "symbol" && ts.isCallExpression(site) && bound === undefined &&
              !call.bindingReassigned && !call.receiverMemberModified) {
            const initializer = ts.isIdentifier(callee) ? constInitializer(bindingAt(checker, callee)) : callee;
            if (initializer && ts.isCallExpression(unwrap(initializer))) {
              const traced = resolveOrigin(callee);
              if (traced?.targets.length) return traced;
            }
          }
          if (common.kind === "runtime" && common.packageName === "runtime:ecmascript" && member !== undefined &&
              runtimeArrayMethods.has(member.name)) {
            const history = mockCallHistoryOrigin(member.object);
            const own = history && ownMockHistoryMethod(checker, history, member.name);
            if (history && own) {
              const stable = !ts.isIdentifier(unwrap(history)) ||
                readJestFixture(checker, history, () => undefined)?.complete === true;
              const target = stable && !call.receiverMemberModified && targetOf(own);
              return target ? completeResolution(target) : callOrigin();
            }
          }
          if (common.kind === "symbol" && ts.isCallExpression(site) && member !== undefined &&
              factsByPath.get(input.path)?.imports.some(imported => imported.moduleSpecifier === "react")) {
            const origin = resolveOrigin(callee);
            if (origin?.origin === "react-context") return origin;
          }
          if (member?.name === "execute" && bound === undefined && common.kind === "symbol" &&
              ts.isCallExpression(site) && !call.receiverMemberModified && !call.bindingReassigned &&
              nonSqlExecuteArgument(checker, site, candidates))
            return { ...completeResolution(common), nonSqlDispatch: true };
          return bound === undefined ? completeResolution(common) : { targets: [common], complete: true, origin: "bound" };
        }
        // Only a finite source-level selection can produce separate may-call
        // edges. An open-ended structural type does not enumerate runtime values.
        const actualMember = memberExpression(callee);
        const keyType = ts.isElementAccessExpression(callee) ? checker.getTypeAtLocation(callee.argumentExpression) : undefined;
        const receiver = actualMember && unwrap(actualMember.object);
        const receiverInitializer = receiver && ts.isIdentifier(receiver) && !call.bindingReassigned &&
          !call.receiverMemberModified ? constInitializer(bindingAt(checker, receiver)) : undefined;
        const initialized = receiverInitializer && unwrap(receiverInitializer);
        const finiteReceiver = receiver && (ts.isConditionalExpression(receiver) ||
          initialized && ts.isConditionalExpression(initialized) &&
          ts.isNewExpression(unwrap(initialized.whenTrue)) && ts.isNewExpression(unwrap(initialized.whenFalse)));
        const finiteSelection = finiteReceiver ||
          (keyType?.isUnion() && keyType.types.every((type) => type.isStringLiteral() || type.isNumberLiteral()));
        if (!finiteSelection || targets.length === 0 || targets.length > maxSignatures) {
          const origin = callOrigin();
          if (reportBlock && !origin) {
            if (targets.length > maxSignatures) reportBlock("signature_budget");
            else if (checker.getTypeAtLocation(effectiveCallee).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
              reportBlock("type_information_unavailable");
            else if (candidates.some(candidate => checker.getSignaturesOfType(candidate, kind).length > 0) &&
                targets.some(target => target === undefined))
              reportBlock("compiler_signature_without_executable_target");
          }
          return origin;
        }
        const unique = new Map<string, ProjectCallTarget>();
        for (const target of targets) {
          const proved = accepted(target);
          if (proved === undefined) return callOrigin();
          unique.set(JSON.stringify(proved), proved);
        }
        return completeResolution(...unique.values());
      }
      const target = accepted(referenceTarget(checker, site));
      return target === undefined ? resolveOrigin(site) : completeResolution(target);
    } catch (error) {
      if (error instanceof RangeError) return undefined;
      throw error;
    }
  };
  return { resolve, implementations };
}
