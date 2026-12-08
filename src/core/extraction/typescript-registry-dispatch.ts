import ts from "typescript";
import { assigned, bindingAt, constInitializer, objectMember, visitBounded } from "./typescript-callable-values.js";
import { extractProfileConstraint } from "./profile-condition.js";

type TemplateSpecifiers = (site: ts.CallExpression) => readonly string[];
type ResolveModule = (from: ts.SourceFile, specifier: string) => ts.SourceFile | undefined;

export interface RegistryDispatch {
  readonly targets: Map<ts.CallExpression, Set<ts.FunctionDeclaration>>;
  // Each projection belongs to one registry construction and its actual runner call.
  readonly contexts: Map<ts.Node, Map<string, Set<ts.Expression>>>;
}

function same(checker: ts.TypeChecker, value: ts.Node, name: ts.Identifier): boolean {
  return ts.isIdentifier(value) && value.text === name.text && bindingAt(checker, value) === bindingAt(checker, name);
}

function uses(checker: ts.TypeChecker, scope: ts.Node, name: ts.Identifier, accept: (use: ts.Identifier) => boolean) {
  return visitBounded(scope, node => {
    if (ts.isIdentifier(node) && node !== name && same(checker, node, name) && !accept(node)) return "stop";
  }, 80_000);
}

function variable(statement: ts.Statement) {
  if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const) ||
      statement.declarationList.declarations.length !== 1) return undefined;
  return statement.declarationList.declarations[0];
}

function iterator(loop: ts.ForOfStatement) {
  const list = loop.initializer;
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) ||
      list.declarations.length !== 1 || loop.awaitModifier) return undefined;
  const name = list.declarations[0]!.name;
  return ts.isIdentifier(name) ? name : undefined;
}

function statementCall(statement: ts.Statement) {
  if (!ts.isExpressionStatement(statement)) return undefined;
  const value = ts.isAwaitExpression(statement.expression) ? statement.expression.expression : statement.expression;
  return ts.isCallExpression(value) && !value.questionDotToken ? value : undefined;
}

function fields(object: ts.ObjectLiteralExpression) {
  const result = new Map<string, ts.Expression>();
  for (const p of object.properties) {
    if ((!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) || !ts.isIdentifier(p.name) ||
        result.has(p.name.text)) return undefined;
    result.set(p.name.text, ts.isPropertyAssignment(p) ? p.initializer : p.name);
  }
  return result;
}

function namesIn(expression: ts.Expression, limit: number): string[] | undefined {
  if (!ts.isArrayLiteralExpression(expression) || !expression.elements.length || expression.elements.length > limit) return;
  const names: string[] = [];
  for (const e of expression.elements) {
    if (!ts.isStringLiteralLike(e) || !/^[\w-]+$/u.test(e.text)) return;
    names.push(e.text);
  }
  return [...new Set(names)];
}

function nodeAssertion(checker: ts.TypeChecker, callee: ts.Expression) {
  const root = ts.isPropertyAccessExpression(callee) && callee.name.text === "ok" ? callee.expression : callee;
  if (!ts.isIdentifier(root)) return false;
  const d = bindingAt(checker, root)?.valueDeclaration ?? bindingAt(checker, root)?.declarations?.[0];
  if (!d || !ts.isImportClause(d) || !d.name || d.isTypeOnly || !ts.isStringLiteral(d.parent.moduleSpecifier) ||
      !["node:assert", "node:assert/strict"].includes(d.parent.moduleSpecifier.text)) return false;
  return uses(checker, d.getSourceFile(), d.name, use => {
    const p = ts.isPropertyAccessExpression(use.parent) ? use.parent : use;
    return ts.isCallExpression(p.parent) && p.parent.expression === p;
  });
}

function globalBinding(checker: ts.TypeChecker, expr: ts.Expression, name: string) {
  if (!ts.isIdentifier(expr) || expr.text !== name) return false;
  const symbol = bindingAt(checker, expr);
  return !symbol || (symbol.declarations?.every(d => d.getSourceFile().isDeclarationFile ||
    // The JS binder adds identifier declarations for writes such as process.env.X.
    (name === "process" && ts.isIdentifier(d) && ts.isPropertyAccessExpression(d.parent) &&
     d.parent.expression === d && d.parent.name.text !== "argv")) ?? false);
}

// The single-file extractor has no standard library. Check the actual array
// producer as well, so an object implementing a lookalike "every" is excluded.
function arrayValue(checker: ts.TypeChecker, expr: ts.Expression, depth = 0): boolean {
  if (depth >= 12) return false;
  if (ts.isArrayLiteralExpression(expr)) return true;
  if (ts.isIdentifier(expr)) {
    const init = constInitializer(bindingAt(checker, expr));
    if (!init || !ts.isVariableDeclaration(init.parent) || !ts.isIdentifier(init.parent.name)) return false;
    return uses(checker, init.parent.parent.parent.parent, init.parent.name, use => {
      const p = use.parent;
      return ts.isPropertyAccessExpression(p) && p.expression === use && (p.name.text === "length" ? !assigned(p) :
        ["filter", "map", "slice", "includes", "every"].includes(p.name.text) && ts.isCallExpression(p.parent) && p.parent.expression === p);
    }) && arrayValue(checker, init, depth + 1);
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "argv") return globalBinding(checker, expr.expression, "process");
  return ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
    ["filter", "map", "slice"].includes(expr.expression.name.text) && arrayValue(checker, expr.expression.expression, depth + 1);
}

function allowedNames(checker: ts.TypeChecker, loop: ts.ForOfStatement, limit: number) {
  if (!ts.isIdentifier(loop.expression)) return namesIn(loop.expression, limit);
  const name = loop.expression;
  const init = constInitializer(bindingAt(checker, name));
  if (!init) return;
  const declaration = init.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name)) return;
  const scope = declaration.parent.parent.parent;
  if (!ts.isSourceFile(scope) && !ts.isBlock(scope)) return;
  let child: ts.Node = loop;
  while (child.parent !== scope) {
    if (ts.isFunctionLike(child) || ts.isClassLike(child) || ts.isSourceFile(child)) return;
    child = child.parent;
  }
  const literal = namesIn(init, limit);
  let every: ts.CallExpression | undefined;
  let names = literal;
  for (const s of scope.statements) {
    if (s.pos >= child.pos || s.end <= declaration.end) continue;
    const assertion = statementCall(s);
    if (!assertion) continue;
    const test = assertion.arguments[0];
    if (!test || !ts.isCallExpression(test) || !ts.isPropertyAccessExpression(test.expression) ||
        test.expression.name.text !== "every" || !same(checker, test.expression.expression, name) ||
        test.arguments.length !== 1) continue;
    // A custom object with an "every" method does not establish an array bound.
    if (!nodeAssertion(checker, assertion.expression) || !arrayValue(checker, init)) continue;
    const predicate = test.arguments[0]!;
    if (!ts.isArrowFunction(predicate) || predicate.parameters.length !== 1 || predicate.modifiers?.length) continue;
    const item = predicate.parameters[0]!.name, body = predicate.body;
    if (!ts.isIdentifier(item) || !ts.isCallExpression(body) || !ts.isPropertyAccessExpression(body.expression) ||
        body.expression.name.text !== "includes" || body.arguments.length !== 1 || !same(checker, body.arguments[0]!, item)) continue;
    const choices = namesIn(body.expression.expression, limit);
    if (choices) { names = literal ? literal.filter(n => choices.includes(n)) : choices; every = test; break; }
  }
  if (!names) return;
  const stable = uses(checker, scope, declaration.name, use => {
    const p = use.parent;
    if (use === name || (every && p === every.expression)) return true;
    if (ts.isPropertyAccessExpression(p) && p.expression === use && p.name.text === "length") return !assigned(p);
    if (ts.isNewExpression(p) && p.arguments?.[0] === use && ts.isIdentifier(p.expression) && p.expression.text === "Set") {
      return globalBinding(checker, p.expression, "Set");
    }
    return false;
  });
  return stable ? names : undefined;
}

export function finiteImportSpecifiers(checker: ts.TypeChecker, call: ts.CallExpression, limit = 16) {
  const path = call.arguments[0];
  if (call.expression.kind !== ts.SyntaxKind.ImportKeyword || call.arguments.length !== 1 || !path ||
      !ts.isTemplateExpression(path) || !/^\.\.?\//u.test(path.head.text) || path.templateSpans.length !== 1) return;
  let loop: ts.Node = call.parent;
  while (!ts.isForOfStatement(loop)) {
    if (ts.isFunctionLike(loop) || ts.isClassLike(loop) || ts.isSourceFile(loop)) return;
    loop = loop.parent;
  }
  const item = iterator(loop);
  if (!item || !same(checker, path.templateSpans[0]!.expression, item)) return;
  return allowedNames(checker, loop, limit)?.map(n => path.head.text + n + path.templateSpans[0]!.literal.text);
}

function callbackExport(checker: ts.TypeChecker, source: ts.SourceFile | undefined, key: string) {
  if (!source || source.isDeclarationFile) return;
  const module = checker.getSymbolAtLocation(source);
  const exp = module && checker.getExportsOfModule(module).find(s => s.name === key);
  const d = exp?.declarations?.length === 1 ? exp.valueDeclaration : undefined;
  return d && ts.isFunctionDeclaration(d) && d.body && d.getSourceFile() === source ? d : undefined;
}

function registry(checker: ts.TypeChecker, actual: ts.Expression, call: ts.CallExpression,
  resolve: ResolveModule, templateSpecifiers: TemplateSpecifiers) {
  if (!ts.isIdentifier(actual)) return;
  const init = constInitializer(bindingAt(checker, actual));
  if (!init || !ts.isArrayLiteralExpression(init) || init.elements.length) return;
  const statement = init.parent.parent.parent;
  const block = statement.parent;
  if (!ts.isVariableStatement(statement) || (!ts.isBlock(block) && !ts.isSourceFile(block))) return;
  const start = block.statements.indexOf(statement);
  const loop = block.statements[start + 1], transfer = block.statements[start + 2];
  if (!loop || !ts.isForOfStatement(loop) || !transfer || statementCall(transfer) !== call ||
      !ts.isBlock(loop.statement) || loop.statement.statements.length !== 2) return;
  const item = iterator(loop);
  const load = variable(loop.statement.statements[0]!);
  const push = statementCall(loop.statement.statements[1]!);
  if (!item || !load?.initializer || !ts.isIdentifier(load.name) || !ts.isAwaitExpression(load.initializer) ||
      !push || !ts.isPropertyAccessExpression(push.expression) || push.expression.name.text !== "push" ||
      !same(checker, push.expression.expression, actual) || push.arguments.length !== 1 ||
      !ts.isObjectLiteralExpression(push.arguments[0]!)) return;
  const obj = fields(push.arguments[0]);
  const imported = load.initializer.expression;
  if (!obj || !ts.isCallExpression(imported) || imported.expression.kind !== ts.SyntaxKind.ImportKeyword ||
      imported.arguments.length !== 1) return;
  const pushed = push.expression.expression;
  const specs = templateSpecifiers(imported);
  if (!specs.length || !ts.isVariableDeclaration(init.parent) || !ts.isIdentifier(init.parent.name) ||
      !uses(checker, block, init.parent.name, use => use === actual || use === pushed)) return;
  const result = new Map<string, ts.FunctionDeclaration[]>();
  for (const [key, member] of obj) {
    if (!ts.isPropertyAccessExpression(member) || !same(checker, member.expression, load.name)) continue;
    const targets = specs.map(spec => callbackExport(checker, resolve(call.getSourceFile(), spec), member.name.text));
    if (targets.every((t): t is ts.FunctionDeclaration => t !== undefined)) result.set(key, targets);
  }
  return result;
}

function plainInput(checker: ts.TypeChecker, use: ts.Expression, parameter: ts.ParameterDeclaration) {
  if (!ts.isIdentifier(use)) return;
  const d = bindingAt(checker, use)?.valueDeclaration;
  if (!d || !ts.isBindingElement(d) || d.parent !== parameter.name || !ts.isIdentifier(d.name) ||
      d.dotDotDotToken || d.initializer || !ts.isFunctionDeclaration(parameter.parent) || !parameter.parent.body) return;
  const key = d.propertyName ?? d.name;
  if (!ts.isIdentifier(key) || !uses(checker, parameter.parent.body, d.name, id => {
    let access: ts.Node = id;
    while ((ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent)) &&
           access.parent.expression === access) access = access.parent;
    return !assigned(access) && !ts.isDeleteExpression(access.parent);
  })) return;
  return key.text;
}

export function indexRegistryDispatch(
  checker: ts.TypeChecker, calls: ReadonlyMap<ts.Node, readonly ts.CallExpression[]>, resolve: ResolveModule,
  templateSpecifiers: TemplateSpecifiers, limit: number
): RegistryDispatch {
  const result: RegistryDispatch = { targets: new Map(), contexts: new Map() };
  for (const [runner, incoming] of calls) {
    if (!ts.isFunctionDeclaration(runner) || !runner.body || runner.parameters.length !== 1) continue;
    const parameter = runner.parameters[0]!;
    if (!ts.isObjectBindingPattern(parameter.name)) continue;
    for (const transfer of incoming) {
      const arg = transfer.arguments[0];
      if (!arg || !ts.isObjectLiteralExpression(arg)) continue;
      const actuals = fields(arg);
      if (!actuals) continue;
      for (const [key, value] of actuals) {
        const entries = registry(checker, value, transfer, resolve, templateSpecifiers);
        if (!entries?.size) continue;
        for (const loop of runner.body.statements) {
          if (!ts.isForOfStatement(loop) || !ts.isBlock(loop.statement) ||
              plainInput(checker, loop.expression, parameter) !== key) continue;
          const item = iterator(loop);
          if (!item || !ts.isIdentifier(loop.expression)) continue;
          const list = bindingAt(checker, loop.expression)?.valueDeclaration;
          if (!list || !ts.isBindingElement(list) || !ts.isIdentifier(list.name) || !uses(checker, runner.body, list.name, use => {
            const p = use.parent;
            if (use === loop.expression) return true;
            if (ts.isPropertyAccessExpression(p) && p.expression === use && p.name.text === "length") return !assigned(p);
            if (!ts.isCallExpression(p) || p.arguments[0] !== use || !ts.isPropertyAccessExpression(p.expression) ||
                p.expression.name.text !== "isArray") return false;
            return checker.getResolvedSignature(p)?.declaration?.getSourceFile().hasNoDefaultLib === true;
          })) continue;
          for (const statement of loop.statement.statements) {
            const site = statementCall(statement);
            if (!site || site.arguments.length !== 1 || !ts.isPropertyAccessExpression(site.expression) ||
                !same(checker, site.expression.expression, item) || extractProfileConstraint(site)) continue;
            const method = site.expression.name.text;
            const targets = entries.get(method);
            if (!targets || !uses(checker, loop.statement, item, use => {
              const p = use.parent;
              return ts.isPropertyAccessExpression(p) && p.expression === use && !assigned(p) && !ts.isDeleteExpression(p.parent) &&
                (!ts.isCallExpression(p.parent) || p.parent.expression !== p || p.parent === site) &&
                (p.name.text !== method || p === site.expression || ts.isTypeOfExpression(p.parent));
            })) continue;
            const edges = result.targets.get(site) ?? new Set<ts.FunctionDeclaration>();
            for (const target of targets) edges.add(target);
            result.targets.set(site, edges);
            const context = site.arguments[0]!;
            const init = ts.isIdentifier(context) ? constInitializer(bindingAt(checker, context)) : context;
            if (!init || !ts.isObjectLiteralExpression(init)) continue;
            if (init !== context) {
              const d = init.parent;
              if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || d.parent.parent.parent !== runner.body ||
                  d.end > loop.pos || !uses(checker, runner.body, d.name, use => use === context)) continue;
            }
            const values = fields(init);
            if (!values) continue;
            for (const [field, expr] of values) {
              const outer = plainInput(checker, expr, parameter);
              const original = outer === undefined ? undefined : objectMember(arg, outer);
              if (!original) continue;
              for (const target of targets) {
                // Object binding reads the argument fields on entry.
                if (!target.parameters[0] || !ts.isObjectBindingPattern(target.parameters[0].name)) continue;
                const projection = result.contexts.get(target) ?? new Map<string, Set<ts.Expression>>();
                const origins = projection.get(field) ?? new Set<ts.Expression>();
                if (origins.size < limit) origins.add(original);
                projection.set(field, origins);
                result.contexts.set(target, projection);
              }
            }
          }
        }
      }
    }
  }
  return result;
}
