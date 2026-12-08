import ts from "typescript";
import type { SourceLocation } from "../domain/index.js";

/** Provides lexical binding without resolving or executing project modules. */
export function bindLocalSource(path: string, text: string) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, noResolve: true, allowJs: true, jsx: ts.JsxEmit.Preserve };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = candidate => candidate === path ? file : undefined;
  const program = ts.createProgram([path], options, host);
  return { file, checker: program.getTypeChecker() };
}

export function nodesOf(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [root];
  for (let cursor = 0; cursor < nodes.length; cursor++)
    ts.forEachChild(nodes[cursor]!, node => { nodes.push(node); });
  return nodes;
}

export function locationOf(node: ts.Node): SourceLocation {
  const file = node.getSourceFile();
  const start = file.getLineAndCharacterOfPosition(node.getStart(file));
  const end = file.getLineAndCharacterOfPosition(node.end);
  return { path: file.fileName, startLine: start.line + 1, startColumn: start.character + 1,
    endLine: end.line + 1, endColumn: end.character + 1 };
}

export function localInitializer(checker: ts.TypeChecker, expression: ts.Expression): ts.Expression {
  if (!ts.isIdentifier(expression)) return expression;
  const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
  return declaration && ts.isVariableDeclaration(declaration) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0
    ? declaration.initializer ?? expression : expression;
}

export function importsFunction(checker: ts.TypeChecker, expression: ts.Expression, modules: readonly string[], member: string): boolean {
  const binding = ts.isPropertyAccessExpression(expression) ? expression.expression : expression;
  if (!ts.isIdentifier(binding)) return false;
  const declaration = checker.getSymbolAtLocation(binding)?.declarations?.[0];
  if (!declaration) return false;
  const required = ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)
    ? declaration.parent.parent : declaration;
  if (ts.isVariableDeclaration(required) && (required.parent.flags & ts.NodeFlags.Const) !== 0 &&
      required.initializer && ts.isCallExpression(required.initializer)) {
    const call = required.initializer;
    const selected = ts.isPropertyAccessExpression(expression) && ts.isIdentifier(required.name)
      ? expression.name.text
      : ts.isBindingElement(declaration) && (declaration.propertyName ?? declaration.name).getText();
    return selected === member && ts.isIdentifier(call.expression) && call.expression.text === "require" &&
      checker.getSymbolAtLocation(call.expression) === undefined && call.arguments.length === 1 &&
      ts.isStringLiteralLike(call.arguments[0]!) && modules.includes(call.arguments[0]!.text);
  }
  const name = ts.isPropertyAccessExpression(expression)
    ? (ts.isNamespaceImport(declaration) || ts.isImportClause(declaration)) && expression.name.text
    : ts.isImportSpecifier(declaration) && (declaration.propertyName ?? declaration.name).text;
  if (name !== member) return false;
  let node: ts.Node | undefined = declaration.parent;
  while (node && !ts.isImportDeclaration(node)) node = node.parent;
  return !!node && ts.isStringLiteral(node.moduleSpecifier) && modules.includes(node.moduleSpecifier.text);
}
