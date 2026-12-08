import path from "node:path";
import ts from "typescript";
import { assigned, unwrapCallExpression, visitBounded } from "./typescript-callable-values.js";

type PathPart = string | { parameter: number };
type FileRead = { targetPath: string; site: ts.Expression; viaArrayMap?: true };

export function workspaceFileReader(
  file: ts.SourceFile,
  checker: ts.TypeChecker,
  builtin: (expression: ts.Expression, module: string, member: string) => boolean,
  initializer: (id: ts.Identifier) => ts.Expression | undefined,
  hasStandardArrayMap: (array: ts.ArrayLiteralExpression) => boolean
) {
  const helpers = new Map<ts.Symbol, PathPart[]>();
  const key = (id: ts.Identifier) => checker.getSymbolAtLocation(id);
  function pathParts(node: ts.Expression, parameters: readonly ts.ParameterDeclaration[], depth = 0): PathPart[] | undefined {
    if (depth > 8) return;
    if (ts.isIdentifier(node)) {
      const value = initializer(node);
      return value && pathParts(value, parameters, depth + 1);
    }
    if (!ts.isCallExpression(node) || node.questionDotToken) return;
    const fn = node.expression;
    if (!node.arguments.length && (builtin(fn, "process", "cwd") ||
        (ts.isPropertyAccessExpression(fn) && fn.name.text === "cwd" && ts.isIdentifier(fn.expression) &&
          fn.expression.text === "process" && !key(fn.expression)?.declarations?.length))) return [];
    if (!builtin(fn, "path", "join") || !node.arguments.length) return;
    const parts = pathParts(node.arguments[0]!, parameters, depth + 1);
    if (!parts) return;
    for (const arg of node.arguments.slice(1)) {
      if (ts.isStringLiteralLike(arg)) { parts.push(arg.text); continue; }
      if (!ts.isIdentifier(arg)) return;
      const symbol = key(arg);
      const index = parameters.findIndex(p => ts.isIdentifier(p.name) && symbol && key(p.name) === symbol);
      if (index >= 0) { parts.push({ parameter: index }); continue; }
      const value = initializer(arg);
      if (!value || !ts.isStringLiteralLike(value)) return;
      parts.push(value.text);
    }
    return parts;
  }
  function read(call: ts.Expression, parameters: readonly ts.ParameterDeclaration[]) {
    if (!ts.isCallExpression(call) || !builtin(call.expression, "fs", "readFileSync")) return;
    const arg = call.arguments[0];
    return arg && pathParts(arg, parameters);
  }
  function remember(name: ts.Identifier, fn: ts.FunctionLikeDeclaration) {
    if (!fn.body) return;
    // Only the first unconditional expression is guaranteed to run before a return,
    // parameter reassignment or a branch. String transformations still evaluate their receiver.
    let expr: ts.Expression | undefined;
    if (!ts.isBlock(fn.body)) expr = fn.body;
    else {
      const first = fn.body.statements[0];
      if (first && (ts.isReturnStatement(first) || ts.isExpressionStatement(first))) expr = first.expression;
      if (first && ts.isVariableStatement(first)) expr = first.declarationList.declarations[0]?.initializer;
    }
    while (expr && ts.isCallExpression(expr)) {
      const parts = read(expr, fn.parameters);
      if (parts?.some(part => typeof part !== "string")) {
        const symbol = key(name);
        if (symbol) helpers.set(symbol, parts);
        return;
      }
      expr = ts.isPropertyAccessExpression(expr.expression) ? expr.expression.expression : undefined;
    }
  }
  for (const stmt of file.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) remember(stmt.name, stmt);
    if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const)) {
      for (const decl of stmt.declarationList.declarations) {
        const fn = decl.initializer;
        if (ts.isIdentifier(decl.name) && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) remember(decl.name, fn);
      }
    }
  }

  function mappedStringLiterals(argument: ts.Expression): readonly ts.StringLiteralLike[] | undefined {
    if (!ts.isIdentifier(argument)) return;
    const symbol = key(argument);
    const binding = symbol?.valueDeclaration;
    if (!binding || !ts.isBindingElement(binding) || binding.initializer || binding.dotDotDotToken ||
        !ts.isObjectBindingPattern(binding.parent)) return;
    const parameter = binding.parent.parent;
    if (!ts.isParameter(parameter) || parameter.initializer || parameter.dotDotDotToken) return;
    const callback = parameter.parent;
    if (!ts.isArrowFunction(callback) || callback.parameters[0] !== parameter ||
        !ts.isCallExpression(callback.parent)) return;
    const map = callback.parent;
    if (map.arguments[0] !== callback || map.questionDotToken || !ts.isPropertyAccessExpression(map.expression) ||
        map.expression.questionDotToken || map.expression.name.text !== "map") return;
    const array = unwrapCallExpression(map.expression.expression);
    if (!ts.isArrayLiteralExpression(array) || array.elements.length === 0 || array.elements.length > 64 ||
        !hasStandardArrayMap(array)) return;
    const property = binding.propertyName ?? binding.name;
    if (!ts.isIdentifier(property) && !ts.isStringLiteralLike(property)) return;
    if (!visitBounded(callback.body, (node) => {
      if (ts.isIdentifier(node) && key(node) === symbol && assigned(node)) return "stop";
    }, 2048)) return;

    const values: ts.StringLiteralLike[] = [];
    for (const element of array.elements) {
      if (!ts.isObjectLiteralExpression(element)) return;
      const properties = element.properties;
      if (properties.some((item) => !ts.isPropertyAssignment(item) ||
          (!ts.isIdentifier(item.name) && !ts.isStringLiteralLike(item.name)))) return;
      const matches = properties.filter((item): item is ts.PropertyAssignment =>
        ts.isPropertyAssignment(item) &&
        (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name)) && item.name.text === property.text
      );
      const value = matches[0]?.initializer;
      if (matches.length !== 1 || !value || !ts.isStringLiteralLike(value)) return;
      values.push(value);
    }
    return values;
  }

  function resolvePath(parts: readonly PathPart[], call: ts.CallExpression, mappedIndex?: number,
    mappedValue?: ts.StringLiteralLike): FileRead | undefined {
    const segments: string[] = [];
    let site = call.arguments[0];
    for (const part of parts) {
      let value: string;
      if (typeof part === "string") value = part;
      else {
        const argument = part.parameter === mappedIndex ? mappedValue : call.arguments[part.parameter];
        if (!argument || !ts.isStringLiteralLike(argument)) return;
        value = argument.text;
        site = argument;
      }
      if (value.includes("\0") || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return;
      segments.push(value.replaceAll("\\", "/"));
    }
    const targetPath = path.posix.join(...segments);
    if (!site || targetPath === "." || targetPath === ".." || targetPath.startsWith("../")) return;
    return mappedValue ? { targetPath, site, viaArrayMap: true } : { targetPath, site };
  }

  return (call: ts.CallExpression): readonly FileRead[] | undefined => {
    const symbol = ts.isIdentifier(call.expression) ? key(call.expression) : undefined;
    const parts = (symbol && helpers.get(symbol)) ?? read(call, []);
    if (!parts?.length) return;
    const direct = resolvePath(parts, call);
    if (direct) return [direct];
    const helper = symbol?.valueDeclaration;
    if (!helper || !ts.isVariableDeclaration(helper) || !ts.isVariableDeclarationList(helper.parent) ||
        !(helper.parent.flags & ts.NodeFlags.Const)) return;
    const dynamic = new Set(parts.flatMap((part) => {
      if (typeof part === "string") return [];
      const arg = call.arguments[part.parameter];
      return arg && !ts.isStringLiteralLike(arg) ? [part.parameter] : [];
    }));
    if (dynamic.size !== 1 || call.questionDotToken) return;
    const index = [...dynamic][0]!;
    const argument = call.arguments[index];
    if (!argument) return;
    const mapped = mappedStringLiterals(argument);
    return mapped?.flatMap((value) => {
      const resolved = resolvePath(parts, call, index, value);
      return resolved ? [resolved] : [];
    });
  };
}
