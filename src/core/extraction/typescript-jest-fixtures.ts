import ts from "typescript";
import { assigned, bindingAt, constInitializer, objectMember, unwrapCallExpression, visitBounded } from "./typescript-callable-values.js";

export type JestTestApi = "describe" | "beforeEach" | "it" | "test";
const maxDepth = 10;

interface FixtureValue {
  readonly expression: ts.Expression;
  readonly complete: boolean;
}

function property(node: ts.Expression): { object: ts.Expression; key: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { object: node.expression, key: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return { object: node.expression, key: node.argumentExpression.text };
  }
  return undefined;
}

function registration(node: ts.Node, resolveApi: (expression: ts.Expression) => JestTestApi | undefined) {
  if ((!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) || !ts.isCallExpression(node.parent)) return undefined;
  const call = node.parent;
  if (call.arguments.indexOf(node) !== call.arguments.length - 1) return undefined;
  return resolveApi(call.expression);
}

function withinTest(node: ts.Node, scope: ts.Node, resolveApi: (expression: ts.Expression) => JestTestApi | undefined) {
  for (let current: ts.Node | undefined = node; current && current !== scope; current = current.parent) {
    const api = registration(current, resolveApi);
    if (api === "it" || api === "test") return true;
    if (api === "beforeEach") return false;
  }
  return false;
}

export function createJestFixtureReader() {
  const sources = new WeakMap<ts.Symbol, (FixtureValue & { scope: ts.Node; fromHook: boolean }) | null>();

  return function readFixture(
    checker: ts.TypeChecker,
    receiver: ts.Expression,
    resolveApi: (expression: ts.Expression) => JestTestApi | undefined
  ): FixtureValue | undefined {
    const initializer = (id: ts.Identifier) => {
      const symbol = bindingAt(checker, id);
      const declaration = symbol?.valueDeclaration;
      if (!symbol || symbol.declarations?.length !== 1 || !declaration || !ts.isVariableDeclaration(declaration) ||
          !ts.isVariableDeclarationList(declaration.parent) || !ts.isVariableStatement(declaration.parent.parent)) return undefined;
      if (sources.has(symbol)) return sources.get(symbol) ?? undefined;
      const statement = declaration.parent.parent;
      if (statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return undefined;
      const scope = statement.parent;
      const immutable = constInitializer(symbol);
      let setup: ts.Expression | undefined;
      let complete = true;
      const stable = visitBounded(scope, node => {
        if (!ts.isIdentifier(node) || node === declaration.name || node.text !== id.text || bindingAt(checker, node) !== symbol) return;
        let access: ts.Expression = node;
        while ((ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent) ||
                ts.isParenthesizedExpression(access.parent) || ts.isAsExpression(access.parent) ||
                ts.isNonNullExpression(access.parent) || ts.isSatisfiesExpression(access.parent)) &&
               access.parent.expression === access) access = access.parent;
        if (assigned(access)) {
          const assignment = access.parent;
          if (setup || immutable || declaration.initializer || !(declaration.parent.flags & ts.NodeFlags.Let) ||
              access !== node || !ts.isBinaryExpression(assignment) ||
              assignment.left !== node || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
              !ts.isExpressionStatement(assignment.parent) || !ts.isBlock(assignment.parent.parent)) return "stop";
          const hook = assignment.parent.parent.parent;
          if ((!ts.isArrowFunction(hook) && !ts.isFunctionExpression(hook)) ||
              registration(hook, resolveApi) !== "beforeEach" || hook.parent.parent.parent !== scope) return "stop";
          if (hook.body !== assignment.parent.parent ||
              hook.body.statements.some(item => item.pos < assignment.parent.pos &&
                !ts.isExpressionStatement(item) && !ts.isVariableStatement(item))) return "stop";
          setup = assignment.right;
          return;
        }
        if (ts.isDeleteExpression(access.parent)) return "stop";
        const owner = access.parent;
        if (ts.isVariableDeclaration(owner) && owner.initializer === access) return "stop";
        if (ts.isCallExpression(owner) && owner.arguments.some(argument => argument === access)) {
          const method = property(owner.expression);
          const receiver = method === undefined ? undefined : unwrapCallExpression(method.object);
          if (owner.arguments[0] === access && receiver && ts.isIdentifier(receiver) &&
              checker.getSymbolAtLocation(receiver) === undefined &&
              ((receiver.text === "Object" && ["assign", "defineProperty", "defineProperties", "setPrototypeOf"].includes(method!.key)) ||
               (receiver.text === "Reflect" && ["set", "deleteProperty", "defineProperty", "setPrototypeOf"].includes(method!.key)))) return "stop";
          complete = false;
        } else if (ts.isReturnStatement(owner) || ts.isShorthandPropertyAssignment(owner) ||
                   ts.isPropertyAssignment(owner) || (ts.isBinaryExpression(owner) && owner.right === access &&
                     owner.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
          complete = false;
        }
      }, 80_000);
      const expression = immutable ?? setup;
      const entry = stable && expression ? { expression, scope, complete, fromHook: setup !== undefined } : null;
      sources.set(symbol, entry);
      return entry ?? undefined;
    };

    const select = (value: ts.Expression, keys: readonly string[], depth: number, complete: boolean): FixtureValue | undefined => {
      if (depth >= maxDepth) return undefined;
      const node = unwrapCallExpression(value);
      if (!keys.length) return { expression: value, complete };
      if (ts.isIdentifier(node)) {
        const entry = initializer(node);
        if (!entry || (entry.fromHook && !withinTest(receiver, entry.scope, resolveApi))) return undefined;
        return select(entry.expression, keys, depth + 1, complete && entry.complete);
      }
      if (ts.isObjectLiteralExpression(node)) {
        const member = objectMember(node, keys[0]!);
        return member && select(member, keys.slice(1), depth + 1, complete);
      }
      const access = property(node);
      return access && select(access.object, [access.key, ...keys], depth + 1, complete);
    };

    const value = unwrapCallExpression(receiver);
    if (ts.isIdentifier(value)) {
      const entry = initializer(value);
      if (!entry || (entry.fromHook && !withinTest(receiver, entry.scope, resolveApi))) return undefined;
      return {expression: entry.expression, complete: entry.complete};
    }
    const first = property(value);
    return first && select(first.object, [first.key], 0, true);
  };
}
