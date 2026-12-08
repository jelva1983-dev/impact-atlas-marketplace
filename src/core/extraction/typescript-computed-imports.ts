import path from "node:path";
import ts from "typescript";
import { assigned, bindingAt, constInitializer, visitBounded } from "./typescript-callable-values.js";
import { extractProfileConstraint } from "./profile-condition.js";

export interface ComputedImportTarget {
  readonly specifier: string;
  readonly name: string;
  readonly noDefault?: true;
  readonly nodeUrl?: true;
  readonly rowDependentArguments?: true;
}

const maxRows = 16;
function init(checker: ts.TypeChecker, node: ts.Expression) {
  return ts.isIdentifier(node) ? constInitializer(bindingAt(checker, node)) : undefined;
}

function sameBinding(checker: ts.TypeChecker, a: ts.Node, b: ts.Node) {
  if (!ts.isIdentifier(a) || !ts.isIdentifier(b)) return false;
  const symbol = bindingAt(checker, a);
  return symbol !== undefined && symbol === bindingAt(checker, b);
}

// Only literal rows provide a correlation between the filename and export columns.
function tupleImport(checker: ts.TypeChecker, load: ts.CallExpression) {
  const arg = load.arguments[0];
  if (load.expression.kind !== ts.SyntaxKind.ImportKeyword || load.arguments.length !== 1 || !arg ||
      !ts.isBinaryExpression(arg) || arg.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      !ts.isStringLiteralLike(arg.right) || !ts.isBinaryExpression(arg.left) ||
      arg.left.operatorToken.kind !== ts.SyntaxKind.PlusToken || !ts.isStringLiteralLike(arg.left.left) ||
      !/^\.{1,2}\//u.test(arg.left.left.text)) return;
  let loop: ts.Node = load;
  while (!ts.isForOfStatement(loop)) {
    if (ts.isFunctionLike(loop) || ts.isSourceFile(loop)) return;
    loop = loop.parent;
  }
  const list = loop.initializer;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) || loop.awaitModifier ||
      !ts.isArrayLiteralExpression(loop.expression) || !loop.expression.elements.length ||
      loop.expression.elements.length > maxRows) return;
  if (!ts.isBlock(loop.statement)) return;
  // A break, return, or conditional exit can prevent later literal rows from ever loading.
  if (loop.statement.statements.slice(1).some(s => !ts.isExpressionStatement(s))) return;
  const first = loop.statement.statements[0];
  if (!first || !ts.isVariableStatement(first) || !(first.declarationList.flags & ts.NodeFlags.Const) ||
      first.declarationList.declarations.length !== 1 || awaitedCall(first.declarationList.declarations[0]?.initializer) !== load) return;
  const pattern = list.declarations[0]?.name;
  if (!pattern || !ts.isArrayBindingPattern(pattern)) return;
  const names: ts.Identifier[] = [];
  for (const element of pattern.elements) {
    if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name) || element.initializer || element.dotDotDotToken) return;
    names.push(element.name);
  }
  const filename = arg.left.right;
  const column = names.findIndex(name => sameBinding(checker, name, filename));
  if (column < 0) return;
  const rows: {specifier: string; values: string[]}[] = [];
  for (const row of loop.expression.elements) {
    if (!ts.isArrayLiteralExpression(row) || row.elements.length !== names.length) return;
    const cells = Array.from(row.elements);
    if (!cells.every(ts.isStringLiteralLike)) return;
    const values = cells.map(e => e.text);
    if (!/^[\w-]+$/u.test(values[column]!)) return;
    rows.push({specifier: arg.left.left.text + values[column] + arg.right.text, values});
  }
  return {rows, names, loop};
}

const builtinStability = new WeakMap<ts.SourceFile, Map<string, boolean>>();
function stableBuiltin(checker: ts.TypeChecker, source: ts.SourceFile, module: string, member: string) {
  let cache = builtinStability.get(source);
  if (!cache) { cache = new Map(); builtinStability.set(source, cache); }
  const key = module + "/" + member;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const bindings = new Map<ts.Symbol, "object" | "member">();
  const add = (id: ts.Identifier, kind: "object" | "member") => {
    const symbol = bindingAt(checker, id);
    if (symbol) bindings.set(symbol, kind);
  };
  for (const s of source.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) ||
        ![module, "node:" + module].includes(s.moduleSpecifier.text) || !s.importClause || s.importClause.isTypeOnly) continue;
    if (s.importClause.name) add(s.importClause.name, "object");
    const names = s.importClause.namedBindings;
    if (names && ts.isNamespaceImport(names)) add(names.name, "object");
    if (names && ts.isNamedImports(names)) for (const spec of names.elements) {
      const name = (spec.propertyName ?? spec.name).text;
      if (!spec.isTypeOnly && (name === member || name === "default")) add(spec.name, name === member ? "member" : "object");
    }
  }
  const stable = visitBounded(source, n => {
    if (ts.isImportDeclaration(n)) return "skip";
    if (!ts.isIdentifier(n)) return;
    const symbol = bindingAt(checker, n);
    const kind = symbol && bindings.get(symbol);
    if (!kind) return;
    if (kind === "member") return assigned(n) ? "stop" : undefined;
    const p = n.parent;
    if ((!ts.isPropertyAccessExpression(p) && !ts.isElementAccessExpression(p)) || p.expression !== n) return "stop";
    const name = ts.isPropertyAccessExpression(p) ? p.name.text :
      ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined;
    // The namespace's default/posix/win32 objects can also alias the path implementation.
    if (name === "default" || name === "posix" || name === "win32") return "stop";
    if ((name === member || name === undefined) && (assigned(p) || ts.isDeleteExpression(p.parent))) return "stop";
  }, 80_000);
  cache.set(key, stable);
  return stable;
}

export function stableExportedFunction(checker: ts.TypeChecker, fn: ts.FunctionDeclaration) {
  const name = fn.name;
  return !name || visitBounded(fn.getSourceFile(), n => {
    if (ts.isIdentifier(n) && n !== name && n.text === name.text && sameBinding(checker, n, name) && assigned(n)) return "stop";
  }, 80_000);
}

function builtin(checker: ts.TypeChecker, callee: ts.Expression, module: string, member: string) {
  const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
  if (!ts.isIdentifier(root)) return false;
  const declarations = bindingAt(checker, root)?.declarations;
  const d = declarations?.length === 1 ? declarations[0] : undefined;
  if (!d) return false;
  let clause: ts.ImportClause;
  if (ts.isImportSpecifier(d) && callee === root && !d.isTypeOnly && (d.propertyName ?? d.name).text === member)
    clause = d.parent.parent;
  else if ((ts.isNamespaceImport(d) || ts.isImportClause(d)) && ts.isPropertyAccessExpression(callee) && callee.name.text === member)
    clause = ts.isNamespaceImport(d) ? d.parent : d;
  else return false;
  return !clause.isTypeOnly && ts.isStringLiteral(clause.parent.moduleSpecifier) &&
    [module, "node:" + module].includes(clause.parent.moduleSpecifier.text) &&
    stableBuiltin(checker, callee.getSourceFile(), module, member);
}

// Represent an import.meta.url-relative directory in workspace coordinates.
// The two normalization calls below preserve the directory on Windows and POSIX.
function directory(checker: ts.TypeChecker, expr: ts.Expression, importer: string, depth = 0): string | undefined {
  if (depth > 8) return;
  const origin = init(checker, expr);
  if (origin) return directory(checker, origin, importer, depth + 1);
  if (!ts.isCallExpression(expr)) return;
  const [a,b] = expr.arguments;
  if (!a) return;
  if (expr.arguments.length === 1 && builtin(checker, expr.expression, "path", "resolve"))
    return directory(checker, a, importer, depth + 1);
  if (ts.isPropertyAccessExpression(expr.expression) && expr.arguments.length === 2 && b && ts.isStringLiteral(b)) {
    const name = expr.expression.name.text;
    if ((name === "replaceAll" && ts.isStringLiteral(a) && a.text === "\\" && b.text === "/") ||
        (name === "replace" && ts.isRegularExpressionLiteral(a) && a.text === "/\\/$/" && b.text === ""))
      return directory(checker, expr.expression.expression, importer, depth + 1);
  }
  if (expr.arguments.length !== 1 || !builtin(checker, expr.expression, "url", "fileURLToPath") ||
      !ts.isNewExpression(a) || !ts.isIdentifier(a.expression) || a.expression.text !== "URL" ||
      checker.getSymbolAtLocation(a.expression) || a.arguments?.length !== 2) return;
  const [relative, base] = a.arguments;
  if (!relative || !ts.isStringLiteralLike(relative) || !/^(?:\.{1,2}\/)+$/u.test(relative.text) || !base ||
      !ts.isPropertyAccessExpression(base) || base.name.text !== "url" || !ts.isMetaProperty(base.expression) ||
      base.expression.keywordToken !== ts.SyntaxKind.ImportKeyword || base.expression.name.text !== "meta") return;
  const result = path.posix.join(path.posix.dirname(importer), relative.text);
  return result === ".." || result.startsWith("../") ? undefined : result;
}

interface LiteralArgument { readonly name: ts.Identifier; readonly value: string }

function fileUrl(checker: ts.TypeChecker, load: ts.CallExpression, importer: string, param?: LiteralArgument) {
  const url = load.arguments[0];
  if (load.expression.kind !== ts.SyntaxKind.ImportKeyword || load.arguments.length !== 1 || !url ||
      !ts.isCallExpression(url) || !builtin(checker, url.expression, "url", "pathToFileURL") || url.arguments.length !== 1) return;
  const input = url.arguments[0]!;
  const expr = init(checker, input) ?? input;
  let base: ts.Expression, part: ts.Expression;
  if (ts.isCallExpression(expr) && builtin(checker, expr.expression, "path", "join") && expr.arguments.length === 2) {
    [base, part] = [expr.arguments[0]!, expr.arguments[1]!];
  } else if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      ts.isBinaryExpression(expr.left) && expr.left.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      ts.isStringLiteral(expr.left.right) && expr.left.right.text === "/") {
    base = expr.left.left; part = expr.right;
  } else return;
  const root = directory(checker, base, importer);
  const value = ts.isStringLiteralLike(part) ? part.text : param && sameBinding(checker, part, param.name) ? param.value : undefined;
  if (root === undefined || !value || !/^[\w.-]+(?:\/[\w.-]+)*$/u.test(value) ||
      value.split("/").some(segment => segment === "." || segment === "..")) return;
  const relative = path.posix.relative(path.posix.dirname(importer), path.posix.join(root, value));
  return relative.startsWith("../") ? relative : "./" + relative;
}

function fallback(checker: ts.TypeChecker, node: ts.Expression) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
    ts.isPropertyAccessExpression(node.left) && node.left.name.text === "default" &&
    sameBinding(checker, node.left.expression, node.right) ? node.right : undefined;
}

function awaitedCall(expr: ts.Expression | undefined) {
  return expr && ts.isAwaitExpression(expr) && ts.isCallExpression(expr.expression) ? expr.expression : undefined;
}

export function loaderImport(checker: ts.TypeChecker, call: ts.CallExpression, importer: string) {
  const literal = call.arguments[0];
  if (call.arguments.length !== 1 || !literal || !ts.isStringLiteralLike(literal)) return;
  const fn = init(checker, call.expression);
  if (!fn || !ts.isArrowFunction(fn) || !fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ||
      fn.parameters.length !== 1 || !ts.isBlock(fn.body) || fn.body.statements.length !== 2) return;
  const param = fn.parameters[0]!, [first, last] = fn.body.statements;
  if (!ts.isIdentifier(param.name) || param.dotDotDotToken || !first || !ts.isVariableStatement(first) ||
      first.declarationList.declarations.length !== 1 || !(first.declarationList.flags & ts.NodeFlags.Const) ||
      !last || !ts.isReturnStatement(last) || !last.expression) return;
  const ns = first.declarationList.declarations[0]!;
  const returned = fallback(checker, last.expression);
  const load = awaitedCall(ns.initializer);
  if (!load || !returned || !sameBinding(checker, returned, ns.name)) return;
  return fileUrl(checker, load, importer, {name: param.name, value: literal.text});
}

export function computedModuleSpecifiers(checker: ts.TypeChecker, call: ts.CallExpression, importer: string) {
  const rows = tupleImport(checker, call);
  if (rows) return {specifiers: [...new Set(rows.rows.map(row => row.specifier))], nodeUrl: false};
  const spec = fileUrl(checker, call, importer);
  return spec ? {specifiers: [spec], nodeUrl: true} : undefined;
}

export function computedImportTargets(checker: ts.TypeChecker, call: ts.CallExpression, importer: string): ComputedImportTarget[] | undefined {
  const callee = call.expression;
  if (ts.isElementAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const load = awaitedCall(init(checker, callee.expression));
    const pairs = load && !extractProfileConstraint(load) ? tupleImport(checker, load) : undefined;
    if (!pairs || !load || !ts.isBlock(pairs.loop.statement)) return;
    const second = pairs.loop.statement.statements[1];
    if (!second || !ts.isExpressionStatement(second) ||
        (ts.isAwaitExpression(second.expression) ? second.expression.expression : second.expression) !== call) return;
    const column = pairs.names.findIndex(n => sameBinding(checker, n, callee.argumentExpression));
    if (column < 0) return;
    const varying = [...pairs.names, callee.expression];
    const independent = call.arguments.every(arg => visitBounded(arg, node => {
      if (ts.isIdentifier(node) && varying.some(n => sameBinding(checker, node, n))) return "stop";
    }));
    return pairs.rows.map(row => ({specifier: row.specifier, name: row.values[column]!,
      ...(independent ? {} : {rowDependentArguments: true as const})}));
  }
  if (!ts.isIdentifier(callee)) return;
  const binding = bindingAt(checker, callee)?.valueDeclaration;
  if (!binding || !ts.isBindingElement(binding) || binding.dotDotDotToken || binding.initializer ||
      !ts.isObjectBindingPattern(binding.parent)) return;
  const key = binding.propertyName ?? binding.name;
  const d = binding.parent.parent;
  if ((!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) || !ts.isVariableDeclaration(d) ||
      !ts.isVariableDeclarationList(d.parent) || !(d.parent.flags & ts.NodeFlags.Const) || !d.initializer) return;
  const ns = fallback(checker, d.initializer);
  const load = awaitedCall(ns ? init(checker, ns) : d.initializer);
  if (!load || extractProfileConstraint(load)) return;
  const literal = load.arguments[0];
  if (ns && load.expression.kind === ts.SyntaxKind.ImportKeyword && load.arguments.length === 1 && literal &&
      ts.isStringLiteralLike(literal) && /^\.{1,2}\//u.test(literal.text))
    return [{specifier: literal.text, name: key.text, noDefault: true}];
  const direct = fileUrl(checker, load, importer);
  if (direct) return [{specifier: direct, name: key.text, nodeUrl: true, ...(ns ? {noDefault: true} : {})}];
  const wrapped = loaderImport(checker, load, importer);
  return wrapped ? [{specifier: wrapped, name: key.text, nodeUrl: true, noDefault: true}] : undefined;
}
