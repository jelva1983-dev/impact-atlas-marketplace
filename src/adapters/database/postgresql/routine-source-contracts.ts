import ts from "typescript";
import { literalSelectRoutineCalls } from "./postgres-source-operation-parser.js";

export interface RoutineSourceUse {
  readonly name: readonly string[];
  readonly role: "static_query" | "positive_assertion" | "negative_assertion" | "definition_order";
  readonly line: number;
  readonly column: number;
  readonly arity?: number;
}

// An assertion about the spelling of a routine is a test contract, even if it
// asserts that the spelling must be absent. It does not execute that routine.
export function applicationRoutineUses(path: string, source: string): RoutineSourceUse[] {
  const test = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(path);
  if (!(/\.\s*query\s*\(/u.test(source) && /\b(?:select|with)\b/iu.test(source)) &&
      !(test && source.includes("toContain"))) return [];
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false);
  const uses: RoutineSourceUse[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const access = node.expression, arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) {
        const start = arg.getStart(ast) + 1;
        const pos = ast.getLineAndCharacterOfPosition(start);
        if (access.name.text === "query") {
          const raw = source.slice(start, arg.end-1);
          for (const {name, site} of literalSelectRoutineCalls(arg.text)) {
            const mapped = raw === arg.text;
            uses.push({role: "static_query", name, arity: site.argumentCount,
              line: pos.line + 1 + (mapped ? site.lineOffset : 0),
              column: mapped ? site.column + (site.lineOffset ? 0 : pos.character) : pos.character + 1});
          }
        } else if (test && access.name.text === "toContain" && node.arguments.length === 1) {
          const negated = ts.isPropertyAccessExpression(access.expression) && access.expression.name.text === "not";
          const expect = negated && ts.isPropertyAccessExpression(access.expression) ? access.expression.expression : access.expression;
          const match = /^([a-z_][\w$]*(?:\.[a-z_][\w$]*)?)\(?$/iu.exec(arg.text);
          if (match && (arg.text.includes(".") || arg.text.endsWith("(")) && ts.isCallExpression(expect) && ts.isIdentifier(expect.expression) && expect.expression.text === "expect") {
            uses.push({role: negated ? "negative_assertion" : "positive_assertion",
              name: match[1]!.split("."), line: pos.line+1, column: pos.character+1});
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return uses;
}

// A deliberately narrow Python idiom: an explicit identifier list immediately
// used to sort catalog records by name. An unused list or prose is not evidence.
export function pythonDefinitionOrder(source: string): RoutineSourceUse[] {
  const uses: RoutineSourceUse[] = [];
  // Mask strings/comments when recognizing the surrounding Python statements.
  // Look at the original literal only after its assignment and subsequent use match.
  const masked = source.replace(/(?:'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|#[^\r\n]*)/gu,
    text => text.replace(/[^\r\n]/gu, " "));
  const raw = source.split(/\r?\n/u), lines = masked.split(/\r?\n/u);
  for (let i=0; i+1<lines.length; i++) {
    const binding = /^(\s*)([A-Za-z_]\w*)\s*=\s*\[[\s,]*\]\s*$/u.exec(lines[i]!);
    if (!binding) continue;
    const use = /^(\s*)\w+\.sort\(\s*key\s*=\s*lambda\s+(\w+)\s*:\s*(\w+)\.index\(\s*(\w+)\[\s*['"]name['"]\s*\]\s*\)\s*\)\s*$/u.exec(raw[i+1]!);
    if (!use || use[1] !== binding[1] || use[2] !== use[4] || use[3] !== binding[2] || !lines[i+1]!.includes(".sort(")) continue;
    const list = raw[i]!.slice(raw[i]!.indexOf("[")+1,raw[i]!.lastIndexOf("]"));
    if (!/^\s*(?:['"][A-Za-z_][\w$]*['"]\s*,\s*)*['"][A-Za-z_][\w$]*['"]\s*,?\s*$/u.test(list)) continue;
    for (const match of list.matchAll(/['"]([A-Za-z_][\w$]*)['"]/gu)) {
      uses.push({role:"definition_order", name:[match[1]!], line:i+1, column:raw[i]!.indexOf("[")+match.index+3});
    }
  }
  return uses;
}
