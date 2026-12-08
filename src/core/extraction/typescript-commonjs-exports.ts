import path from "node:path";
import ts from "typescript";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import type { GitWorkspaceSnapshot, WorkspaceInput } from "../workspace/git-workspace.js";
import { assigned, bindingAt, unwrapCallExpression, visitBounded } from "./typescript-callable-values.js";

export function isExplicitCommonJs(file: string): boolean {
  return /\.c[jt]s$/iu.test(file);
}

export function createCommonJsInputClassifier(workspace: GitWorkspaceSnapshot): (input: WorkspaceInput) => boolean {
  const manifests = new Map(workspace.inputs.filter(item => item.state === "present" &&
    (item.path.endsWith("/package.json") || item.path === "package.json"))
    .map(item => [path.posix.dirname(item.path), item]));
  const formats = new Map<string, boolean>();
  return input => {
    if (isExplicitCommonJs(input.path)) return true;
    if (!/\.js$/iu.test(input.path)) return false;
    let directory = path.posix.dirname(input.path);
    const visited: string[] = [];
    while (!formats.has(directory)) {
      const manifest = manifests.get(directory);
      if (manifest !== undefined || directory === ".") {
        let commonJs = manifest === undefined;
        if (manifest !== undefined) {
          const source = readBoundedWorkspaceUtf8(manifest, workspace.identity.root, 1024 * 1024);
          if ("text" in source) {
            try {
              const settings: unknown = JSON.parse(source.text.replace(/^\uFEFF/u, ""));
              if (settings !== null && typeof settings === "object" && !Array.isArray(settings)) {
                const type = (settings as {type?: unknown}).type;
                commonJs = type === undefined || type === "commonjs";
              }
            } catch {
              // The workspace can contain an incomplete package manifest.
            }
          }
        }
        formats.set(directory, commonJs);
        break;
      }
      visited.push(directory);
      directory = path.posix.dirname(directory);
    }
    const commonJs = formats.get(directory) ?? false;
    for (const child of visited) formats.set(child, commonJs);
    return commonJs;
  };
}

export interface CommonJsAssignment {
  readonly statement: ts.BinaryExpression;
  readonly name?: string;
  readonly esmNamed?: true;
  readonly nodeGuard?: true;
  readonly moduleValueAlias?: true;
}

interface CommonJsTarget {
  readonly host: ts.Identifier;
  readonly key: string;
  readonly onModuleValue: boolean;
}

function directExportTarget(left: ts.Expression): CommonJsTarget | undefined {
  if (!ts.isPropertyAccessExpression(left) && !ts.isElementAccessExpression(left)) return undefined;
  const receiver = left.expression;
  let host: ts.Identifier;
  let onModuleValue = false;
  if (ts.isIdentifier(receiver)) {
    host = receiver;
  } else if ((ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver)) &&
      ts.isIdentifier(receiver.expression) && receiver.expression.text === "module" &&
      (ts.isPropertyAccessExpression(receiver) ? receiver.name.text === "exports" :
        ts.isStringLiteralLike(receiver.argumentExpression) && receiver.argumentExpression.text === "exports")) {
    host = receiver.expression;
    onModuleValue = true;
  } else {
    return undefined;
  }
  if (ts.isPropertyAccessExpression(left)) {
    return {host, key: left.name.text, onModuleValue};
  }
  const member = left.argumentExpression;
  if (ts.isStringLiteralLike(member)) return {host, key: member.text, onModuleValue};
  if (ts.isNumericLiteral(member)) {
    const value = Number(member.text);
    if (Number.isFinite(value)) return {host, key: String(value), onModuleValue};
  }
}

const wrapperNames = new Set(["require", "module", "exports", "__filename", "__dirname"]);

function declaresWrapperName(name: ts.BindingName): boolean {
  return ts.isIdentifier(name) ? wrapperNames.has(name.text) : name.elements.some(element =>
    ts.isBindingElement(element) && declaresWrapperName(element.name));
}

function atModuleLevel(node: ts.Node): boolean {
  for (let parent = node.parent; !ts.isSourceFile(parent); parent = parent.parent) {
    if (ts.isFunctionLike(parent) || ts.isClassLike(parent)) return false;
  }
  return true;
}

function nodeWrapperCondition(expression: ts.Expression, wrapperBinding: (identifier: ts.Identifier) => boolean): boolean | undefined {
  const value = unwrapCallExpression(expression);
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = nodeWrapperCondition(value.operand, wrapperBinding);
    return operand === undefined ? undefined : !operand;
  }
  if (!ts.isBinaryExpression(value)) return undefined;
  const operator = value.operatorToken.kind;
  if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.BarBarToken) {
    const left = nodeWrapperCondition(value.left, wrapperBinding);
    if (left === undefined || left === (operator === ts.SyntaxKind.BarBarToken)) return left;
    return nodeWrapperCondition(value.right, wrapperBinding);
  }
  const equals = operator === ts.SyntaxKind.EqualsEqualsToken || operator === ts.SyntaxKind.EqualsEqualsEqualsToken;
  if (!equals && operator !== ts.SyntaxKind.ExclamationEqualsToken && operator !== ts.SyntaxKind.ExclamationEqualsEqualsToken)
    return undefined;
  const left = unwrapCallExpression(value.left);
  const right = unwrapCallExpression(value.right);
  const typeofExpression = ts.isTypeOfExpression(left) ? left : ts.isTypeOfExpression(right) ? right : undefined;
  const literal = ts.isStringLiteralLike(left) ? left : ts.isStringLiteralLike(right) ? right : undefined;
  if (!typeofExpression || !literal) return undefined;
  const identifier = unwrapCallExpression(typeofExpression.expression);
  if (!ts.isIdentifier(identifier) || !wrapperBinding(identifier)) return undefined;
  const expected = identifier.text === "module" || identifier.text === "exports" ? "object" : undefined;
  return expected === undefined ? undefined : equals === (expected === literal.text);
}

export function isFreshCommonJsCallable(identifier: ts.Identifier, checker: ts.TypeChecker): boolean {
  const declaration = bindingAt(checker, identifier)?.valueDeclaration;
  if (!declaration) return false;
  if (ts.isFunctionDeclaration(declaration)) return declaration.body !== undefined;
  if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
  const value = unwrapCallExpression(declaration.initializer);
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return true;
  if (!ts.isCallExpression(value) || value.arguments.length || value.questionDotToken) return false;
  const factory = unwrapCallExpression(value.expression);
  if ((!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) || factory.parameters.length ||
      factory.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
      (ts.isFunctionExpression(factory) && factory.asteriskToken)) return false;
  const body = factory.body;
  if (!ts.isBlock(body)) {
    const result = unwrapCallExpression(body);
    return ts.isArrowFunction(result) || ts.isFunctionExpression(result);
  }
  const last = body.statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression) return false;
  const result = unwrapCallExpression(last.expression);
  if (!ts.isArrowFunction(result) && !ts.isFunctionExpression(result)) return false;
  return visitBounded(body, node => {
    if (node === last || ts.isFunctionLike(node) || ts.isClassLike(node)) return "skip";
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) return "stop";
  });
}

export function staticCommonJsAssignments(
  source: ts.SourceFile, checker: ts.TypeChecker
): readonly CommonJsAssignment[] | undefined {
  if (ts.isExternalModule(source)) return [];
  const firstReturn = source.statements.findIndex(ts.isReturnStatement);
  const evaluated = firstReturn < 0 ? source.statements : source.statements.slice(0, firstReturn + 1);
  if (evaluated.some(ts.isThrowStatement)) return [];
  const evaluationEnd = evaluated.at(-1)?.end ?? 0;
  const declarations: CommonJsAssignment[] = [];
  const hosts = new Set<ts.Identifier>();
  const names = new Set<string>();
  const outsideNodeBranch = new Set<ts.Node>();
  let whole: ts.BinaryExpression | undefined;
  function ambientHost(identifier: ts.Identifier): boolean {
    const lexical = checker.resolveName(identifier.text, identifier, ts.SymbolFlags.Value, false);
    return lexical?.declarations?.every(declaration => {
      if (declaration === source) return true;
      if (!ts.isIdentifier(declaration) || declaration.text !== "module") return false;
      const left = declaration.parent;
      if (!ts.isPropertyAccessExpression(left) && !ts.isElementAccessExpression(left)) return false;
      const target = directExportTarget(left);
      const outer = left.parent;
      const destination = (ts.isPropertyAccessExpression(outer) || ts.isElementAccessExpression(outer)) && outer.expression === left
        ? outer : left;
      const assignment = destination.parent;
      return target?.host === declaration && target.key === "exports" &&
        ts.isBinaryExpression(assignment) && assignment.left === destination &&
        assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    }) ?? true;
  }
  const candidates: {statement: ts.Statement; nodeGuard?: true}[] = [];
  for (const top of source.statements) {
    if (ts.isVariableStatement(top) && (top.declarationList.flags & ts.NodeFlags.BlockScoped) &&
        top.declarationList.declarations.some(declaration => declaresWrapperName(declaration.name))) return [];
    if (ts.isClassDeclaration(top) && top.name && wrapperNames.has(top.name.text)) return [];
    if (top.pos >= evaluationEnd) continue;
    if (ts.isIfStatement(top)) {
      const condition = nodeWrapperCondition(top.expression, ambientHost);
      if (condition === undefined) continue;
      const selected = condition ? top.thenStatement : top.elseStatement;
      const ignored = condition ? top.elseStatement : top.thenStatement;
      const body = selected && ts.isBlock(selected) ? selected.statements : selected ? [selected] : [];
      if (body.some(statement => ts.isThrowStatement(statement) || ts.isReturnStatement(statement))) return undefined;
      if (!body.length || body.length > 2 || body.some(statement => !ts.isExpressionStatement(statement) ||
          !ts.isBinaryExpression(statement.expression) || !directExportTarget(statement.expression.left))) continue;
      for (const statement of body) candidates.push({statement, nodeGuard: true});
      if (ignored) outsideNodeBranch.add(ignored);
    } else candidates.push({statement: top});
  }
  for (const {statement, nodeGuard} of candidates) {
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression) ||
        statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const assignment = statement.expression;
    const target = directExportTarget(assignment.left);
    if (!target || !ambientHost(target.host)) continue;
    if (target.host.text === "module" && target.key === "exports" && !target.onModuleValue) {
      if (whole || names.size) return [];
      whole = assignment;
      declarations.push({statement: assignment, ...(nodeGuard ? {nodeGuard: true as const} : {})});
    } else if ((target.host.text === "exports" || target.onModuleValue) && target.key !== "__proto__") {
      if (names.has(target.key)) return [];
      if (whole !== undefined) {
        const initial = unwrapCallExpression(whole.right);
        const current = unwrapCallExpression(assignment.right);
        if (!target.onModuleValue || target.key !== "default" || !ts.isIdentifier(initial) || !ts.isIdentifier(current) ||
            initial.text !== current.text || checker.getSymbolAtLocation(initial) !== checker.getSymbolAtLocation(current)) return [];
      }
      names.add(target.key);
      const left = assignment.left;
      const lexicalMember = ts.isPropertyAccessExpression(left) ? left.name.getText(source) === target.key :
        ts.isElementAccessExpression(left) && ts.isStringLiteral(left.argumentExpression);
      const holder = (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) ? left.expression : undefined;
      const lexicalHolder = holder !== undefined && ts.isPropertyAccessExpression(holder) &&
        holder.expression.getText(source) === "module" && holder.name.getText(source) === "exports";
      const lexicalName = lexicalMember && (!target.onModuleValue || lexicalHolder);
      declarations.push({statement: assignment, name: target.key, ...(whole ? {moduleValueAlias: true as const} : {}),
        ...(lexicalName ? {esmNamed: true as const} : {}),
        ...(nodeGuard ? {nodeGuard: true as const} : {})});
    } else continue;
    hosts.add(target.host);
  }
  if (!declarations.length ||
      (declarations.some(item => item.nodeGuard) && declarations.some(item => !item.nodeGuard))) return [];

  const pending: {node: ts.Node; inactive: boolean}[] = [{node: source, inactive: false}];
  let remaining = 80_000;
  while (pending.length) {
    if (--remaining < 0) return [];
    const {node, inactive: ancestorInactive} = pending.pop()!;
    const inactive = ancestorInactive || outsideNodeBranch.has(node);
    if (!inactive && ts.isWithStatement(node)) return [];
    if ((ts.isAwaitExpression(node) || (ts.isForOfStatement(node) && node.awaitModifier) ||
        (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing)) &&
        atModuleLevel(node)) return [];
    if (!inactive && ts.isCallExpression(node)) {
      const callee = unwrapCallExpression(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "eval") return [];
    }
    if (!inactive && ts.isIdentifier(node) && node.pos < evaluationEnd && !hosts.has(node)) {
      if (node.text === "require" && ambientHost(node) &&
          (ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent)) &&
          directExportTarget(node.parent)?.key === "cache") return [];
      if ((node.text === "module" || node.text === "exports") && ambientHost(node)) {
        const use = node.parent;
        if (ts.isTypeOfExpression(use) && use.expression === node) {
          // Inspecting the wrapper without passing it to another scope is harmless.
        } else if ((ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) && use.expression === node) {
          const key = directExportTarget(use)?.key;
          if (node.text === "exports" || !key || !["id", "filename", "path", "loaded"].includes(key) ||
              assigned(use) || ts.isDeleteExpression(use.parent)) return [];
        } else if (node.text === "module" && ts.isBinaryExpression(use) &&
            [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(use.operatorToken.kind)) {
          const other = use.left === node ? use.right : use.left;
          const main = directExportTarget(other);
          if (main?.key !== "main" || main.host.text !== "require" || !ambientHost(main.host)) return [];
        } else if (!(ts.isPropertyAccessExpression(use) || ts.isPropertyAssignment(use) || ts.isMethodDeclaration(use)) ||
            use.name !== node) {
          return [];
        }
      }
    }
    ts.forEachChild(node, child => { pending.push({node: child, inactive}); });
  }
  return declarations;
}
