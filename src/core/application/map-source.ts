import path from "node:path";
import ts from "typescript";
import { typeScriptSourceProgram } from "../extraction/typescript-source-program.js";

export function parseMapFile(file: string, text: string) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const program = typeScriptSourceProgram(tree, text);
  if (program.getSyntacticDiagnostics(tree).length) return undefined;
  const checker = program.getTypeChecker();
  return { tree, checker, line: (node: ts.Node) =>
    tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1 };
}
type Parsed = NonNullable<ReturnType<typeof parseMapFile>>;
export function walkMap(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, child => { walkMap(child, visit); });
}
export function declarationName(s: ts.Statement) {
  if (ts.isFunctionDeclaration(s) && s.body) return s.name;
  if (ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 &&
      s.declarationList.flags & ts.NodeFlags.Const) {
    const d = s.declarationList.declarations[0]!;
    if (ts.isIdentifier(d.name) && d.initializer &&
        (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) return d.name;
  }
  return undefined;
}
function safeLiteral(n?: ts.Node) {
  return n && ts.isStringLiteralLike(n) && /^[a-zA-Z_][\w.-]{0,95}$/u.test(n.text) ? n.text : undefined;
}
export function mapDeclarations(src: Parsed, name: string) {
  const declarations = src.tree.statements.filter(s => declarationName(s)?.text === name);
  if (declarations.length !== 1) return undefined;
  const main = declarations[0]!;
  const binding = src.checker.getSymbolAtLocation(declarationName(main)!);
  if (!binding) return undefined;
  const entries = new Map<string, number>();
  entries.set(name, src.line(main));
  for (const statement of src.tree.statements) {
    const entry = declarationName(statement);
    if (!entry || statement === main || !ts.canHaveModifiers(statement) ||
        !ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    walkMap(statement, n => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) &&
          src.checker.getSymbolAtLocation(n.expression) === binding) entries.set(entry.text, src.line(n));
    });
  }
  const operations: { line: number; rpc: string }[] = [];
  const decisions = new Set<number>();
  walkMap(main, n => {
    if (ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isSwitchStatement(n) ||
        ts.isCatchClause(n)) decisions.add(src.line(n));
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) ||
        n.expression.name.text !== "rpc") return;
    operations.push({ line: src.line(n), rpc: safeLiteral(n.arguments[0]) ?? "<dynamic>" });
  });
  return { entries, operations, decisions: [...decisions], end: src.tree.getLineAndCharacterOfPosition(main.end).line + 1 };
}

type Binding = { entry: string; load: number; via: "import" | "dynamic_import" | "loader" | "unresolved_loader" };
function moduleMatches(file: string, spec: string, target: string) {
  if (!spec || spec.includes("\\") || spec.includes("\0") || spec.startsWith("/") || spec.includes(":")) return false;
  const resolved = path.posix.normalize(spec.startsWith(".") ? path.posix.join(path.posix.dirname(file), spec)
    : spec.startsWith("@/") ? "src/" + spec.slice(2) : spec);
  if (resolved.startsWith("../")) return false;
  return resolved === target || resolved.replace(/\.[cm]?jsx?$/u, "") === target.replace(/\.[cm]?[jt]sx?$/u, "");
}
function loaderKind(src: Parsed, expr: ts.Expression): Binding["via"] {
  if (expr.kind === ts.SyntaxKind.ImportKeyword) return "dynamic_import";
  const d = ts.isIdentifier(expr) ? src.checker.getSymbolAtLocation(expr)?.valueDeclaration : undefined;
  const fn = d && ts.isFunctionDeclaration(d) ? d :
    d && ts.isVariableDeclaration(d) && d.initializer &&
    (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) ? d.initializer : undefined;
  if (!fn?.body || !fn.parameters[0]) return "unresolved_loader";
  const param = src.checker.getSymbolAtLocation(fn.parameters[0].name);
  let forwards = false;
  walkMap(fn.body, node => {
    if (!param || !ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword ||
        !node.arguments[0]) return;
    walkMap(node.arguments[0], arg => {
      if (ts.isIdentifier(arg) && src.checker.getSymbolAtLocation(arg) === param) forwards = true;
    });
  });
  return forwards ? "loader" : "unresolved_loader";
}
function bindings(src: Parsed, target: string, entries: ReadonlyMap<string, number>) {
  const result = new Map<ts.Symbol, Binding>();
  const bind = (id: ts.Identifier, entry: string, from: ts.Node, via: Binding["via"]) => {
    const sym = src.checker.getSymbolAtLocation(id);
    if (sym && entries.has(entry)) result.set(sym, { entry, load: src.line(from), via });
  };
  walkMap(src.tree, n => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier) && !n.importClause?.isTypeOnly &&
        moduleMatches(src.tree.fileName, n.moduleSpecifier.text, target)) {
      const imports = n.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports)) for (const item of imports.elements)
        if (!item.isTypeOnly) bind(item.name, (item.propertyName ?? item.name).text, n, "import");
    }
    if (!ts.isVariableDeclaration(n) || !ts.isObjectBindingPattern(n.name) || !n.initializer) return;
    const init = ts.isAwaitExpression(n.initializer) ? n.initializer.expression : n.initializer;
    if (!ts.isCallExpression(init)) return;
    const arg = init.arguments[0];
    if (!arg || !ts.isStringLiteralLike(arg) || !moduleMatches(src.tree.fileName, arg.text, target)) return;
    const via = loaderKind(src, init.expression);
    for (const member of n.name.elements) {
      if (!ts.isIdentifier(member.name) || member.dotDotDotToken || member.initializer) continue;
      const key = member.propertyName ?? member.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) bind(member.name, key.text, n, via);
    }
  });
  return result;
}

function condition(src: Parsed, n: ts.Node) {
  for (let p = n.parent; p && !ts.isFunctionLike(p); p = p.parent) {
    if (!ts.isIfStatement(p) || p.thenStatement.pos > n.pos || p.thenStatement.end < n.end) continue;
    const expr = p.expression;
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isPropertyAccessExpression(expr.left) && /^(?:envelope_schema_version|schema_version|kind|type)$/u.test(expr.left.name.text)) {
      const value = safeLiteral(expr.right);
      if (value) return { line: src.line(p), field: expr.left.name.text, value };
    }
  }
  return undefined;
}

/** Reference candidates are separate from graph facts, observed execution and test outcomes. */
export function findMapReferences(src: Parsed, target: string, entries: ReadonlyMap<string, number>) {
  const names = bindings(src, target, entries);
  const calls: (Binding & { line: number; guard?: ReturnType<typeof condition> })[] = [];
  const versions = new Set<string>();
  const assertions: { line: number; matcher: string; expectedCalls?: number }[] = [];
  walkMap(src.tree, node => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
        /^(envelope_schema_version|schema_version)$/u.test(node.name.text)) {
      const value = safeLiteral(node.initializer);
      if (value) versions.add(value);
    }
    if (!ts.isCallExpression(node)) return;
    const expr = node.expression;
    if (ts.isIdentifier(expr)) {
      const sym = src.checker.getSymbolAtLocation(expr);
      const ref = sym && names.get(sym);
      if (ref) calls.push({ ...ref, line: src.line(node), guard: condition(src, node) });
    }
    if (!ts.isPropertyAccessExpression(expr)) return;
    const matcher = expr.name.text;
    const isExpect = ts.isCallExpression(expr.expression) && ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "expect";
    const isAssert = ts.isIdentifier(expr.expression) && expr.expression.text === "assert";
    if (!(isExpect && /^to[A-Z]\w{0,47}$/u.test(matcher)) &&
        !(isAssert && /^(?:equal|deepEqual|strictEqual|ok|rejects|throws)$/u.test(matcher))) return;
    const count = node.arguments[0];
    const expectedCalls = isExpect && matcher === "toHaveBeenCalledTimes" && count && ts.isNumericLiteral(count)
      ? Number(count.text) : undefined;
    assertions.push({ line: src.line(node), matcher, ...(Number.isSafeInteger(expectedCalls) ? { expectedCalls: expectedCalls! } : {}) });
  });
  return { calls, assertions, versions: [...versions] };
}
