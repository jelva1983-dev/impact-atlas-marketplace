import ts from "typescript";
import type { DependencyEdge, EntityId, Evidence, GraphEntity, SourceLocation } from "../domain/index.js";
import { importedValue } from "../extraction/typescript-imported-callers.js";
import { typeScriptSourceProgram } from "../extraction/typescript-source-program.js";
import { stableId } from "../infrastructure/hash.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { fileKey } from "./graph-keys.js";
import { getDirectionalGraphEdgeIndex } from "./graph-query-index.js";
import { SOURCE_FILE_READ_TEST_CONDITION } from "./typescript-test-contributor.js";

const sourceTextLimit = 1024 * 1024;
const condition = "source-text-assertion";

function offset(file: ts.SourceFile, line: number, column: number) {
  const start = file.getLineStarts()[line - 1];
  return start === undefined ? undefined : start + column - 1;
}

function span(file: ts.SourceFile, location: SourceLocation) {
  const start = offset(file, location.startLine, location.startColumn);
  const end = location.endLine === undefined || location.endColumn === undefined ? undefined :
    offset(file, location.endLine, location.endColumn);
  return start === undefined || end === undefined || start >= end ? undefined : { start, end };
}

function rawFileRead(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const callee = call.expression;
  const named = ts.isIdentifier(callee) ? importedValue(checker, callee) : undefined;
  const member = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
    callee.name.text === "readFileSync" ?
    importedValue(checker, callee.expression, callee.name.text) ?? importedValue(checker, callee.expression) : undefined;
  const binding = named ?? member;
  const encoding = call.arguments[1];
  return binding !== undefined && ts.isStringLiteralLike(binding.module) &&
    ["node:fs", "fs"].includes(binding.module.text) &&
    (binding.name === "readFileSync" || (member !== undefined && binding.name === "default")) &&
    encoding !== undefined && ts.isStringLiteralLike(encoding) && /^utf-?8$/iu.test(encoding.text);
}

function returnsFileText(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  if (call.questionDotToken) return false;
  if (rawFileRead(call, checker)) return true;
  if (!ts.isIdentifier(call.expression)) return false;
  const declaration = checker.getSymbolAtLocation(call.expression)?.valueDeclaration;
  if (!declaration) return false;
  const wrapper = ts.isFunctionDeclaration(declaration) ? declaration :
    ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer &&
      ts.isArrowFunction(declaration.initializer) ? declaration.initializer : undefined;
  if (!wrapper?.body || (ts.isFunctionDeclaration(wrapper) && wrapper.asteriskToken) ||
      wrapper.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return false;
  const body = wrapper.body;
  const first = ts.isBlock(body) ? body.statements[0] : undefined;
  const result = ts.isBlock(body) ?
    body.statements.length === 1 && first && ts.isReturnStatement(first) ? first.expression : undefined : body;
  return result !== undefined && ts.isCallExpression(result) && rawFileRead(result, checker);
}

function expectCall(call: ts.CallExpression, checker: ts.TypeChecker) {
  if (!ts.isIdentifier(call.expression) || call.arguments.length !== 1) return false;
  if (!checker.getSymbolAtLocation(call.expression)) return call.expression.text === "expect";
  const binding = importedValue(checker, call.expression);
  return binding?.name === "expect" && ts.isStringLiteralLike(binding.module) &&
    ["@jest/globals", "vitest"].includes(binding.module.text);
}

function findAssertions(file: ts.SourceFile, text: string) {
  const program = typeScriptSourceProgram(file, text);
  if (program.getSyntacticDiagnostics(file).length) return [];
  const checker = program.getTypeChecker();
  const assertions: { literal: string; read: ts.CallExpression; location: SourceLocation }[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression) &&
        !node.expression.questionDotToken && node.expression.name.text === "toContain" && node.arguments.length === 1) {
      const literal = node.arguments[0]!;
      const expect = node.expression.expression;
      if (ts.isStringLiteralLike(literal) && literal.text.trim() && ts.isCallExpression(expect) && expectCall(expect, checker)) {
        const receiver = expect.arguments[0]!;
        const binding = ts.isIdentifier(receiver) ? checker.getSymbolAtLocation(receiver)?.valueDeclaration : undefined;
        const read = ts.isCallExpression(receiver) ? receiver :
          binding && ts.isVariableDeclaration(binding) && ts.isVariableDeclarationList(binding.parent) &&
          (binding.parent.flags & ts.NodeFlags.Const) && binding.end <= receiver.getStart(file) ? binding.initializer : undefined;
        if (read && ts.isCallExpression(read) && returnsFileText(read, checker)) {
          const start = file.getLineAndCharacterOfPosition(node.getStart(file));
          const end = file.getLineAndCharacterOfPosition(node.end);
          assertions.push({ literal: literal.text, read, location: { path: file.fileName, startLine: start.line + 1,
            startColumn: start.character + 1, endLine: end.line + 1, endColumn: end.character + 1 } });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return assertions;
}

/** Project source-text evidence onto selected declarations using the existing snapshot's exact file-read edges. */
export function sourceTextTestEdges(index: AtlasIndex, seeds: readonly GraphEntity[]): ReadonlyMap<EntityId, DependencyEdge[]> {
  const result = new Map<EntityId, DependencyEdge[]>();
  const reverse = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const sources = new Map<string, { file: ts.SourceFile; text: string } | undefined>();
  const assertionsByPath = new Map<string, ReturnType<typeof findAssertions>>();
  function read(path: string) {
    if (sources.has(path)) return sources.get(path);
    const input = index.workspace.inputs.find(item => item.path === path && item.state === "present");
    const source = input && readBoundedTypeScriptSource(input, index.workspace.identity.root, sourceTextLimit, true);
    const parsed = source && "text" in source ? {
      file: ts.createSourceFile(path, source.text, ts.ScriptTarget.Latest, true), text: source.text
    } : undefined;
    sources.set(path, parsed);
    return parsed;
  }
  for (const seed of seeds) {
    const path = seed.attributes.path;
    if (seed.kind !== "symbol" || typeof path !== "string" || !/\.[cm]?[jt]sx?$/iu.test(path)) continue;
    const fileId = stableId("entity", fileKey(index.scope.projectId, path)) as EntityId;
    const readers = reverse.get(fileId)?.filter(edge => edge.relation === "tests" && edge.condition === SOURCE_FILE_READ_TEST_CONDITION);
    if (!readers?.length) continue;
    const declarations = reverse.get(seed.id)?.filter(edge => edge.relation === "contains")
      .flatMap(edge => edge.evidence.flatMap(item => !item.stale && item.location?.path === path ? [item.location] : []));
    if (!declarations?.length) continue;
    const target = read(path);
    if (!target) continue;
    const texts = declarations.flatMap(location => {
      const range = span(target.file, location);
      return range ? [target.text.slice(range.start, range.end)] : [];
    });
    for (const edge of readers) {
      // Imports and test traces already give this reader a symbol-specific witness.
      if (reverse.get(seed.id)?.some(existing => existing.source === edge.source && existing.relation === "tests" &&
        existing.evidence.some(item => !item.stale && index.scope.profiles.includes(item.profile)))) continue;
      const evidence: Evidence[] = [];
      for (const witness of edge.evidence) {
        const location = witness.location;
        if (witness.stale || witness.confidence !== "confirmed" || !location || !index.scope.profiles.includes(witness.profile)) continue;
        const test = read(location.path);
        const range = test && span(test.file, location);
        if (!test || !range) continue;
        let assertions = assertionsByPath.get(location.path);
        if (!assertions) {
          assertions = findAssertions(test.file, test.text);
          assertionsByPath.set(location.path, assertions);
        }
        for (const assertion of assertions) {
          if (range.start < assertion.read.getStart(test.file) || range.end > assertion.read.end ||
              !texts.some(declaration => declaration.includes(assertion.literal))) continue;
          evidence.push({ ...witness, kind: "inferred", confidence: "may", location: assertion.location,
            detail: "The test asserts exact text present in this declaration. The assertion can also be satisfied by another occurrence." });
        }
      }
      if (!evidence.length) continue;
      const links = result.get(seed.id) ?? [];
      links.push({
        id: stableId("edge", JSON.stringify([edge.source, seed.id, condition])),
        source: edge.source, target: seed.id, relation: "tests", directed: true, condition, evidence
      });
      result.set(seed.id, links);
    }
  }
  return result;
}
