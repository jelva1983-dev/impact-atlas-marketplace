import ts from "typescript";
import { sha256 } from "../infrastructure/hash.js";
import { declarationName, parseMapFile, walkMap } from "./map-source.js";

/**
 * A text receipt covers the exact snippet, complete enclosing declaration
 * and its statically referenced local declarations. It is not a behavior
 * receipt. The map pin is generation-bound, even when text can be reused.
 */
export function rangeResolver(file: string, lines: readonly string[]) {
  if (!/\.[cm]?[jt]sx?$/iu.test(file)) return undefined;
  const text = lines.join("\n");
  if (text.length > 512 * 1024 || /\b(?:eval|require|Function|with|import)\s*\(/u.test(text)) return undefined;
  const parsed = parseMapFile(file, text);
  if (!parsed) return undefined;
  const { tree, line, checker } = parsed;
  const dependencies = new Map<ts.Statement, Set<ts.Statement>>();
  function localReferences(s: ts.Statement) {
    const known = dependencies.get(s);
    if (known) return known;
    const refs = new Set<ts.Statement>();
    walkMap(s, n => {
      if (!ts.isIdentifier(n)) return;
      const symbol = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n
        ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
      for (const d of symbol?.declarations ?? []) {
        let parent: ts.Node = d;
        while (parent.parent && parent.parent !== tree) parent = parent.parent;
        if (parent !== s && ts.isStatement(parent)) refs.add(parent);
      }
    });
    dependencies.set(s, refs);
    return refs;
  }
  const declarations = tree.statements.flatMap(statement => {
    const name = declarationName(statement);
    if (!name) return [];
    const start = line(statement);
    const end = tree.getLineAndCharacterOfPosition(statement.end).line + 1;
    return [{ name: name.text, start, end, statement }];
  });
  if (declarations.length > 512) return undefined;
  return (name: string, at: number, column: number, first: number, last: number, source: string) => {
    const owners = declarations.filter(d => d.name === name);
    if (owners.length !== 1 || !source.trim()) return undefined;
    const owner = owners[0]!;
    if (at < owner.start || at > owner.end) return undefined;
    const start = tree.getLineStarts()[first - 1];
    if (start === undefined || text.indexOf(source) !== start || text.lastIndexOf(source) !== start) return undefined;
    const required = new Set<ts.Statement>([owner.statement]);
    for (const statement of required) {
      if (required.size > 128) return undefined;
      for (const dependency of localReferences(statement)) required.add(dependency);
    }
    const parts = tree.statements.filter(s => required.has(s) ||
      (ts.isImportDeclaration(s) && !s.importClause) ||
      ts.isExpressionStatement(s) || ts.isModuleDeclaration(s)).map(s => s.getText(tree));
    return sha256(JSON.stringify([name, parts, at - owner.start, column, first - at, last - at, source]));
  };
}
