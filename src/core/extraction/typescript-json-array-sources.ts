import ts from "typescript";
import type { StaticFileReadFact } from "./typescript-extractor.js";
import {
  assigned, constInitializer, unwrapCallExpression as unwrap, visitBounded
} from "./typescript-callable-values.js";

const pureArrayCallbacks = new Set(["map", "filter", "every", "some", "find", "findIndex"]);

function pureCallbackCall(call: ts.CallExpression): boolean {
  const callback = call.arguments[0];
  if (call.arguments.length !== 1 || !callback || !ts.isArrowFunction(callback) ||
      ts.isBlock(callback.body) ||
      callback.parameters.some((parameter) => !ts.isIdentifier(parameter.name) ||
        parameter.dotDotDotToken !== undefined || parameter.initializer !== undefined) ||
      callback.parameters.length > 2) return false;
  const locals = new Set(callback.parameters.map((parameter) => (parameter.name as ts.Identifier).text));
  return visitBounded(callback.body, (node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node) ||
        ts.isFunctionLike(node) || ts.isDeleteExpression(node) || ts.isPostfixUnaryExpression(node) ||
        (ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        (ts.isComputedPropertyName(node) || ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) ||
        node.kind === ts.SyntaxKind.ThisKeyword) return "stop";
    if (ts.isIdentifier(node) && !locals.has(node.text) &&
        !((ts.isPropertyAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent)) &&
          node.parent.name === node)) return "stop";
  }, 512);
}

function property(node: ts.Expression): { receiver: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) {
    return { receiver: node.expression, key: node.name.text };
  }
  if (ts.isElementAccessExpression(node) &&
      (ts.isStringLiteralLike(node.argumentExpression) || ts.isNumericLiteral(node.argumentExpression))) {
    return { receiver: node.expression, key: node.argumentExpression.text };
  }
  return undefined;
}

function localArrayUses(checker: ts.TypeChecker, source: ts.SourceFile, symbol: ts.Symbol): boolean {
  const declaration = symbol.valueDeclaration;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isVariableDeclarationList(declaration.parent) ||
      !ts.isVariableStatement(declaration.parent.parent) ||
      declaration.parent.parent.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)) return false;
  return visitBounded(source, (node) => {
    if (ts.isExportSpecifier(node) &&
        checker.getExportSpecifierLocalTargetSymbol(node) === symbol) return "stop";
    if (!ts.isIdentifier(node) || node === declaration.name || checker.getSymbolAtLocation(node) !== symbol) return;
    let receiver: ts.Expression = node;
    let method: string | undefined;
    while (ts.isPropertyAccessExpression(receiver.parent) || ts.isElementAccessExpression(receiver.parent)) {
      const member = property(receiver.parent);
      if (member?.receiver !== receiver) break;
      receiver = receiver.parent;
      method = member.key;
    }
    const invocation = receiver.parent;
    if (assigned(receiver) || ts.isDeleteExpression(invocation) ||
        !method || !pureArrayCallbacks.has(method) || !ts.isCallExpression(invocation) ||
        invocation.expression !== receiver || !pureCallbackCall(invocation)) return "stop";
  });
}

export function createStaticJsonArrayResolver(
  readJson: (path: string) => unknown,
  safeMethod: (path: string, method: string) => boolean
) {
  const safeBindings = new WeakMap<ts.Symbol, boolean>();
  const pathsByFile = new WeakMap<readonly StaticFileReadFact[], ReadonlyMap<number, StaticFileReadFact>>();
  return (
    checker: ts.TypeChecker, source: ts.SourceFile, path: string,
    reads: readonly StaticFileReadFact[], receiver: ts.Expression, method: string
  ): boolean => {
    if (reads.length === 0 || !pureArrayCallbacks.has(method)) return false;
    let readByPosition = pathsByFile.get(reads);
    if (!readByPosition) {
      const positions = new Map<number, StaticFileReadFact>();
      for (const read of reads) {
        if (read.parsedJson && read.location.startLine !== undefined && read.location.startColumn !== undefined) {
          positions.set(source.getPositionOfLineAndCharacter(read.location.startLine - 1, read.location.startColumn - 1), read);
        }
      }
      readByPosition = positions;
      pathsByFile.set(reads, positions);
    }
    if (!readByPosition.size || !safeMethod(path, method)) return false;

    function isArray(expression: ts.Expression): boolean {
      let root = unwrap(expression);
      const keys: string[] = [];
      for (let member = property(root); member !== undefined; member = property(root)) {
        if (keys.length >= 12) return false;
        keys.unshift(member.key);
        root = unwrap(member.receiver);
      }
      if (ts.isIdentifier(root)) {
        const symbol = checker.getSymbolAtLocation(root);
        const initializer = constInitializer(symbol);
        if (initializer === undefined || symbol === undefined) return false;
        const safe = safeBindings.get(symbol) ?? localArrayUses(checker, source, symbol);
        safeBindings.set(symbol, safe);
        if (!safe) return false;
        root = unwrap(initializer);
      }
      if (!ts.isCallExpression(root) || root.arguments.length !== 1) return false;
      const read = root.arguments[0];
      if (!read || !ts.isCallExpression(read) || !read.arguments[0]) return false;
      const model = readByPosition?.get(read.arguments[0].getStart(source));
      if (!model) return false;
      let value = readJson(model.targetPath);
      for (const key of keys) {
        if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return false;
        value = (value as Record<string, unknown>)[key];
      }
      return Array.isArray(value);
    }
    return isArray(receiver);
  };
}
