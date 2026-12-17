import ts from "typescript";
import { importedFactory, importedValue, type ComponentRender } from "./typescript-imported-callers.js";
import { extractProfileConstraint } from "./profile-condition.js";
import { sha256 } from "../infrastructure/hash.js";
import { readWasmBinaryMetadata, type WasmBinaryMetadata } from "./wasm-binary-metadata.js";

const maxNodes = 4_096;
const maxValues = 16;
const maxDepth = 10;

interface ArrayValues {
  readonly initial: readonly ts.Expression[];
  readonly appended: readonly ts.Expression[];
}

interface CallableValues {
  readonly declarations: readonly ts.Declaration[];
  readonly complete: boolean;
  readonly importedArgument?: true;
  readonly localMethodArgument?: true;
  readonly reactContext?: true;
}

export function unwrapCallExpression(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) ||
      ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
    node = node.expression;
  }
  return node;
}

export function visitBounded(root: ts.Node, visit: (node: ts.Node) => "skip" | "stop" | void, limit = maxNodes): boolean {
  const pending = [root];
  let visited = 0;
  while (pending.length > 0) {
    if (++visited > limit) return false;
    const node = pending.pop()!;
    const action = visit(node);
    if (action === "stop") return false;
    if (action !== "skip") ts.forEachChild(node, (child) => { pending.push(child); });
  }
  return true;
}

export function bindingAt(checker: ts.TypeChecker, node: ts.Identifier): ts.Symbol | undefined {
  const use = node.parent;
  if (ts.isShorthandPropertyAssignment(use) && use.name === node) return checker.getShorthandAssignmentValueSymbol(use);
  if (ts.isExportSpecifier(use) && (use.propertyName ?? use.name) === node) return checker.getExportSpecifierLocalTargetSymbol(use);
  return checker.getSymbolAtLocation(node);
}

export function constInitializer(symbol: ts.Symbol | undefined): ts.Expression | undefined {
  const declaration = symbol?.valueDeclaration;
  if (symbol?.declarations?.length !== 1 || declaration === undefined || !ts.isVariableDeclaration(declaration) ||
      !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)) {
    return undefined;
  }
  return declaration.initializer;
}

export function localConstInitializedBeforeUse(declaration: ts.VariableDeclaration, use: ts.Identifier): boolean {
  const statement = declaration.parent.parent;
  if (!declaration.initializer || !ts.isVariableStatement(statement) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const)) return false;
  let containingUse: ts.Node = use;
  while (containingUse.parent && containingUse.parent !== statement.parent) {
    if (ts.isFunctionLike(containingUse) || ts.isClassStaticBlockDeclaration(containingUse) ||
        ts.isPropertyDeclaration(containingUse)) return false;
    containingUse = containingUse.parent;
  }
  return containingUse.parent === statement.parent && !ts.isFunctionLike(containingUse) &&
    !ts.isClassStaticBlockDeclaration(containingUse) && !ts.isPropertyDeclaration(containingUse) &&
    statement.end <= containingUse.getStart(use.getSourceFile());
}

function literalValues(node: ts.Expression): readonly ts.Expression[] | undefined {
  if (!ts.isArrayLiteralExpression(node) || node.elements.length > maxValues ||
      node.elements.some((element) => ts.isOmittedExpression(element) || ts.isSpreadElement(element))) return undefined;
  return node.elements;
}

function isInvoked(node: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

function localArray(
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  initial: readonly ts.Expression[]
): ArrayValues | undefined {
  const declaration = symbol.valueDeclaration as ts.VariableDeclaration;
  const statement = declaration.parent.parent;
  if (!ts.isVariableStatement(statement) ||
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return undefined;
  const scope = statement.parent;
  if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) return undefined;
  if (ts.isSourceFile(scope) && !ts.isExternalModule(scope)) return undefined;

  const appended: ts.Expression[] = [];
  const safe = visitBounded(scope, (node) => {
    if (!ts.isIdentifier(node) || node === declaration.name || node.text !== symbol.name) return;
    const use = node.parent;
    if (bindingAt(checker, node) !== symbol) return;
    if (ts.isElementAccessExpression(use) && use.expression === node && isInvoked(use)) return;
    if (ts.isPropertyAccessExpression(use) && use.expression === node) {
      const parent = use.parent;
      if (use.name.text === "length" && ts.isVariableDeclaration(parent) && parent.initializer === use) return;
      if (use.name.text === "push" && ts.isCallExpression(parent) && parent.expression === use &&
          !parent.arguments.some(ts.isSpreadElement) &&
          initial.length + appended.length + parent.arguments.length <= maxValues) {
        appended.push(...parent.arguments);
        return;
      }
    }
    return "stop";
  });
  return safe ? { initial, appended } : undefined;
}

type Factory = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration;

function callFactory(checker: ts.TypeChecker, expression: ts.Expression): Factory | undefined {
  const callee = unwrapCallExpression(expression);
  if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) return callee;
  if (ts.isIdentifier(callee)) {
    const symbol = bindingAt(checker, callee);
    const declaration = symbol?.valueDeclaration;
    if (declaration !== undefined && ts.isFunctionDeclaration(declaration)) return declaration;
    const initializer = constInitializer(symbol);
    if (initializer !== undefined) {
      const value = unwrapCallExpression(initializer);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    }
  }
  if (!ts.isPropertyAccessExpression(callee) ||
      unwrapCallExpression(callee.expression).kind !== ts.SyntaxKind.ThisKeyword) return undefined;
  let owner: ts.Node = callee.parent;
  while ((!ts.isFunctionLike(owner) || ts.isArrowFunction(owner)) && !ts.isSourceFile(owner)) owner = owner.parent;
  if (!ts.isMethodDeclaration(owner) || !ts.isClassLike(owner.parent)) return undefined;
  const method = checker.getSymbolAtLocation(callee.name)?.valueDeclaration;
  return method !== undefined && ts.isMethodDeclaration(method) && method.parent === owner.parent ? method : undefined;
}

export function factoryReturns(factory: Factory): { readonly values: readonly ts.Expression[]; readonly complete: boolean } {
  const body = factory.body;
  if (body === undefined) return { values: [], complete: false };
  if (!ts.isBlock(body)) return { values: [body], complete: true };
  const values: ts.Expression[] = [];
  let returnsValue = true;
  const scanned = visitBounded(body, (node) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return "skip";
    if (ts.isReturnStatement(node)) {
      if (node.expression === undefined) returnsValue = false;
      else values.push(node.expression);
      return values.length > maxValues ? "stop" : "skip";
    }
  });
  if (!scanned) return { values: [], complete: false };
  const tail = body.statements.at(-1);
  const exits = (s: ts.Statement) => ts.isReturnStatement(s) || ts.isThrowStatement(s);
  // Only a default and unconditional exits close a switch. Empty labels
  // may fall through to a terminating clause, never past the last one.
  const clauses = tail && ts.isSwitchStatement(tail) ? tail.caseBlock.clauses : undefined;
  const closedSwitch = clauses !== undefined && clauses.some(ts.isDefaultClause) &&
    clauses.at(-1)?.statements.length === 1 && clauses.every(({ statements }) =>
      !statements.length || (statements.length === 1 && exits(statements[0]!)));
  const complete = returnsValue && tail !== undefined && (exits(tail) || closedSwitch);
  return { values, complete };
}

interface DirectCalls {
  readonly calls: readonly ts.CallExpression[];
  readonly complete: boolean;
  readonly closedCallback?: true;
  readonly renders?: readonly ComponentRender[];
  readonly renderComplete?: boolean;
}

export function assigned(node: ts.Node): boolean {
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) ||
      ts.isNonNullExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isArrayLiteralExpression(parent) ||
      ts.isObjectLiteralExpression(parent) || ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === node) || ts.isShorthandPropertyAssignment(parent)) {
    node = parent;
    parent = parent.parent;
  }
  if (ts.isBinaryExpression(parent)) {
    return parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  }
  if (ts.isForInStatement(parent) || ts.isForOfStatement(parent)) return parent.initializer === node;
  return (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken);
}

export function directCalls(checker: ts.TypeChecker, factory: Factory): DirectCalls | undefined {
  let name: ts.Identifier | undefined;
  let statement: ts.Statement;
  if (ts.isFunctionDeclaration(factory)) {
    name = factory.name;
    statement = factory;
  } else {
    if (ts.isMethodDeclaration(factory) || (ts.isFunctionExpression(factory) && factory.name !== undefined)) return undefined;
    const binding = factory.parent;
    if (!ts.isVariableDeclaration(binding) || !ts.isIdentifier(binding.name) ||
        !ts.isVariableDeclarationList(binding.parent) || !(binding.parent.flags & ts.NodeFlags.Const) ||
        !ts.isVariableStatement(binding.parent.parent)) return undefined;
    name = binding.name;
    statement = binding.parent.parent;
  }
  if (name === undefined) return undefined;
  const binding = checker.getSymbolAtLocation(name);
  if (binding?.declarations?.length !== 1) return undefined;
  const scope = statement.parent;
  if (!ts.isBlock(scope) && (!ts.isSourceFile(scope) || !ts.isExternalModule(scope))) return undefined;

  const calls: ts.CallExpression[] = [];
  const renders: ComponentRender[] = [];
  let complete = !ts.canHaveModifiers(statement) ||
    !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  let renderComplete = complete;
  const scanned = visitBounded(scope, (node) => {
    if (!ts.isIdentifier(node) || node === name || node.text !== name.text || bindingAt(checker, node) !== binding) return;
    if (assigned(node)) return "stop";
    let expression: ts.Expression = node;
    while (ts.isParenthesizedExpression(expression.parent) || ts.isNonNullExpression(expression.parent)) {
      expression = expression.parent;
    }
    const call = expression.parent;
    if (/^[A-Z]/u.test(name.text) && (ts.isJsxOpeningElement(call) || ts.isJsxSelfClosingElement(call) ||
        ts.isJsxClosingElement(call)) && call.tagName === expression) {
      complete = false;
      if (ts.isJsxClosingElement(call)) return;
      if (renders.length < maxValues) renders.push(call);
      else renderComplete = false;
      return;
    }
    if (!ts.isCallExpression(call) || call.expression !== expression ||
        call.arguments.some(ts.isSpreadElement)) {
      complete = renderComplete = false;
      return;
    }
    if (calls.length < maxValues) calls.push(call);
    else complete = renderComplete = false;
  }, 80_000);
  return scanned ? { calls, complete, ...(renders.length > 0 ? {renders, renderComplete} : {}) } : undefined;
}

function localClassMethodCalls(
  checker: ts.TypeChecker, owner: ts.ClassDeclaration, isRuntimeModule: (source: ts.SourceFile) => boolean
): ReadonlyMap<ts.MethodDeclaration, DirectCalls> | undefined {
  if (!owner.name || owner.heritageClauses?.length || !ts.isSourceFile(owner.parent) ||
      !isRuntimeModule(owner.parent) || owner.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) return undefined;
  const className = owner.name;
  const source = owner.parent;
  const ownerSymbol = bindingAt(checker, className);
  if (ownerSymbol?.declarations?.length !== 1) return undefined;

  const methods = new Map<string, ts.MethodDeclaration>();
  const memberNames = new Set<string>();
  const conflicted = new Set<string>();
  const fields = new Set<string>();
  const decorated = (node: ts.Node) => ts.canHaveDecorators(node) && !!ts.getDecorators(node)?.length;
  if (decorated(owner)) return undefined;
  for (const member of owner.members) {
    if (decorated(member) || ts.isClassStaticBlockDeclaration(member) ||
        (ts.canHaveModifiers(member) && ts.getModifiers(member)?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword)))
      return undefined;
    if (ts.isConstructorDeclaration(member)) {
      if (member.parameters.some(parameter => decorated(parameter) || ts.isParameterPropertyDeclaration(parameter, member)))
        return undefined;
      if (member.body && !visitBounded(member.body, node => {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return "skip";
        if (ts.isReturnStatement(node) && node.expression) return "stop";
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isExpressionStatement(node.parent) && node.parent.parent === member.body &&
            ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword) {
          fields.add(node.left.name.text);
        }
      })) return undefined;
      continue;
    }
    const name = member.name;
    if (!name) continue;
    const key = ts.isComputedPropertyName(name) ? unwrapCallExpression(name.expression) : name;
    if (!ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key) &&
        (ts.isComputedPropertyName(name) || (!ts.isIdentifier(key) && !ts.isPrivateIdentifier(key)))) return undefined;
    if (ts.isMethodDeclaration(member) && !member.body) continue;
    if (memberNames.has(key.text)) conflicted.add(key.text);
    memberNames.add(key.text);
    if (ts.isPropertyDeclaration(member)) fields.add(key.text);
    if (ts.isMethodDeclaration(member)) {
      if (member.parameters.some(decorated)) return undefined;
      methods.set(key.text, member);
    }
  }
  for (const key of conflicted) methods.delete(key);
  if (!methods.size) return undefined;
  const instances = new Set<ts.Symbol>();
  const immediateReceivers = new Set<ts.NewExpression>();
  const localClass = visitBounded(source, node => {
    if (ts.isTypeNode(node)) return "skip";
    if (ts.isWithStatement(node)) return "stop";
    if (ts.isCallExpression(node)) {
      const callee = unwrapCallExpression(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "eval") return "stop";
    }
    if (!ts.isIdentifier(node) || node === className || node.text !== className.text) return;
    const inherited = ts.isExportSpecifier(node.parent) ? checker.getExportSpecifierLocalTargetSymbol(node.parent) : bindingAt(checker, node);
    if (inherited !== ownerSymbol) return;
    const construction = node.parent;
    if (!ts.isNewExpression(construction) || construction.expression !== node) return "stop";
    const use = construction.parent;
    if (ts.isPropertyAccessExpression(use) && use.expression === construction) {
      immediateReceivers.add(construction);
      return;
    }
    if (!ts.isVariableDeclaration(use) || use.initializer !== construction || !ts.isIdentifier(use.name) ||
        !ts.isVariableDeclarationList(use.parent) || !(use.parent.flags & ts.NodeFlags.Const) ||
        !ts.isVariableStatement(use.parent.parent) || use.parent.parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
      return "stop";
    const receiver = bindingAt(checker, use.name);
    if (!receiver || receiver.declarations?.length !== 1) return "stop";
    instances.add(receiver);
  }, 80_000);
  if (!localClass || (!instances.size && !immediateReceivers.size)) return undefined;
  const calls = new Map<ts.MethodDeclaration, ts.CallExpression[]>();
  const saturated = new Set<ts.MethodDeclaration>();
  const instanceMembers = new Set<ts.Node>();
  for (const member of owner.members) {
    if (ts.isConstructorDeclaration(member) || ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member))
      instanceMembers.add(member);
  }
  function isInstanceThis(node: ts.Node): boolean {
    for (let outer = node.parent; !ts.isSourceFile(outer); outer = outer.parent) {
      if (ts.isClassLike(outer)) return outer === owner;
      if (ts.isFunctionLike(outer) && !ts.isArrowFunction(outer)) return instanceMembers.has(outer);
    }
    return false;
  }
  const namedInstances = new Set([...instances].map(symbol => symbol.name));
  const direct = visitBounded(source, node => {
    if (ts.isTypeNode(node)) return "skip";
    const parent = node.parent;
    let instance = ts.isNewExpression(node) && immediateReceivers.has(node);
    if (ts.isIdentifier(node) && namedInstances.has(node.text)) {
      const symbol = ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent) : bindingAt(checker, node);
      if (symbol && instances.has(symbol)) {
        if (ts.isVariableDeclaration(parent) && parent.name === node) return;
        instance = true;
      }
    }
    const ownerThis = node.kind === ts.SyntaxKind.ThisKeyword && isInstanceThis(node);
    if (!instance && !ownerThis) return;
    if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node ||
        ["constructor", "prototype", "__proto__"].includes(parent.name.text)) return "stop";
    const method = methods.get(parent.name.text);
    if (!method) return ownerThis && fields.has(parent.name.text) ? undefined : "stop";
    if (!ts.isCallExpression(parent.parent) || parent.parent.expression !== parent || parent.parent.arguments.some(ts.isSpreadElement))
      return "stop";
    let observed = calls.get(method);
    if (!observed) calls.set(method, observed = []);
    if (observed.length < maxValues) observed.push(parent.parent);
    else saturated.add(method);
  }, 80_000);
  if (!direct) return undefined;
  return new Map([...calls].map(([method, observed]) => [method, { calls: observed, complete: !saturated.has(method) }]));
}

function exitsBlock(statement: ts.Statement, depth = 0): boolean {
  if (depth >= maxDepth) return false;
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
  if (ts.isBlock(statement)) return statement.statements.some(s => exitsBlock(s, depth + 1));
  if (ts.isTryStatement(statement)) {
    return (!!statement.finallyBlock && exitsBlock(statement.finallyBlock, depth + 1)) ||
      (exitsBlock(statement.tryBlock, depth + 1) &&
        (!statement.catchClause || exitsBlock(statement.catchClause.block, depth + 1)));
  }
  if (ts.isIfStatement(statement)) {
    const condition = unwrapCallExpression(statement.expression).kind;
    if (condition === ts.SyntaxKind.TrueKeyword) return exitsBlock(statement.thenStatement, depth + 1);
    return !!statement.elseStatement && exitsBlock(statement.elseStatement, depth + 1) &&
      (condition === ts.SyntaxKind.FalseKeyword || exitsBlock(statement.thenStatement, depth + 1));
  }
  return false;
}

// Stay in one activation. A factory result used below an input-dependent
// branch cannot be combined with a factory selected by another input.
function reachableFactoryUse(node: ts.Node, owner?: ts.FunctionDeclaration): boolean {
  for (let i = 0; i < 80; i++) {
    const parent = node.parent;
    if (ts.isSourceFile(node) || ts.isFunctionLike(parent)) return !owner || owner === parent;
    if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
      if (parent.statements.some(s => s.end <= node.pos && exitsBlock(s))) return false;
    } else if (ts.isIfStatement(parent) || ts.isConditionalExpression(parent)) {
      const test = ts.isIfStatement(parent) ? parent.expression : parent.condition;
      if (node !== test) {
        const positive = ts.isIfStatement(parent) ? node === parent.thenStatement : node === parent.whenTrue;
        const kind = unwrapCallExpression(test).kind;
        if (kind === ts.SyntaxKind.TrueKeyword ? !positive : kind === ts.SyntaxKind.FalseKeyword ? positive : !!owner) return false;
      }
    } else if (owner && (ts.isIterationStatement(parent, true) || ts.isSwitchStatement(parent) ||
        (ts.isBinaryExpression(parent) && parent.right === node &&
          [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)))) return false;
    node = parent;
  }
  return false;
}

// An inline callback belongs to one call site. Only use direct invocations of
// its corresponding wrapper parameter. Capturing other wrapper inputs here
// would mix arguments belonging to different callers.
function inlineCallbackCalls(
  checker: ts.TypeChecker, factory: Factory, knownCalls: (checker: ts.TypeChecker, factory: Factory) => DirectCalls | null
): DirectCalls | undefined {
  if ((!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) || !ts.isCallExpression(factory.parent)) return;
  const site = factory.parent;
  if (site.arguments.some(ts.isSpreadElement)) return;
  const wrapper = callFactory(checker, site.expression);
  if (!wrapper?.body || !ts.isBlock(wrapper.body) || wrapper.getSourceFile() !== site.getSourceFile()) return;
  const localMethod = ts.isMethodDeclaration(wrapper);
  const callers = knownCalls(checker, wrapper);
  if (!callers || (localMethod ? !callers.complete || !callers.calls.includes(site) : !ts.isIdentifier(site.expression))) return;
  const callbackSlot = site.arguments.indexOf(factory);
  const parameter = wrapper.parameters[callbackSlot + (wrapper.parameters[0]?.name.getText() === "this" ? 1 : 0)];
  if (!parameter || parameter.dotDotDotToken || !ts.isIdentifier(parameter.name)) return;
  const symbol = bindingAt(checker, parameter.name);
  if (!symbol) return;
  if (localMethod && wrapper.parameters.some(item => item.initializer && !visitBounded(item.initializer, node => {
    if (ts.isIdentifier(node) && node.text === symbol.name && bindingAt(checker, node) === symbol) return "stop";
  }))) return;
  const calls: ts.CallExpression[] = [];
  const forwards: ts.CallExpression[] = [];
  let complete = true;
  const scanned = visitBounded(wrapper.body, node => {
    if (!ts.isIdentifier(node) || node.text !== symbol.name || bindingAt(checker, node) !== symbol) return;
    if (assigned(node)) return "stop";
    const call = node.parent;
    if (localMethod && ts.isCallExpression(call) && call.arguments[callbackSlot] === node && callers.calls.includes(call)) {
      forwards.push(call);
      return;
    }
    if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.some(ts.isSpreadElement)) {
      complete = false;
      return;
    }
    // A branch could select the callback and the argument together.
    for (let parent: ts.Node = call.parent; parent !== wrapper; parent = parent.parent) {
      if (ts.isBlock(parent)) {
        if (parent.statements.some(s => s.end <= call.pos && exitsBlock(s))) return;
      }
      if (localMethod && (!ts.isFunctionLike(parent) || ts.isArrowFunction(parent))) continue;
      if (!ts.isBlock(parent) && !ts.isExpressionStatement(parent) && !ts.isAwaitExpression(parent) &&
          !ts.isReturnStatement(parent) && !ts.isTryStatement(parent)) {
        complete = false;
        return;
      }
    }
    if (calls.length < maxValues) calls.push(call);
    else complete = false;
  }, 80_000);
  if (!scanned || !calls.length) return;
  if (!localMethod) return {calls, complete};

  const offset = wrapper.parameters[0]?.name.getText() === "this" ? 1 : 0;
  const fixed = new Map<ts.Symbol, boolean>();
  for (const [i, item] of wrapper.parameters.entries()) {
    if (!ts.isIdentifier(item.name)) continue;
    const binding = bindingAt(checker, item.name);
    const supplied = site.arguments[i - offset];
    if (!binding || i < offset || !supplied) continue;
    const kind = unwrapCallExpression(supplied).kind;
    if (kind !== ts.SyntaxKind.TrueKeyword && kind !== ts.SyntaxKind.FalseKeyword) continue;
    if (forwards.some(call => {
      const argument = call.arguments[i - offset];
      return !argument || !ts.isIdentifier(argument) || bindingAt(checker, argument) !== binding;
    })) continue;
    if (!visitBounded(wrapper, node => {
      if (ts.isIdentifier(node) && node.text === binding.name && bindingAt(checker, node) === binding && assigned(node))
        return "stop";
    })) continue;
    fixed.set(binding, kind === ts.SyntaxKind.TrueKeyword);
  }
  const truth = (expression: ts.Expression) => staticBoolean(expression, identifier => {
    const binding = bindingAt(checker, identifier);
    return binding === undefined ? undefined : fixed.get(binding);
  });
  const reachable = calls.filter(call => {
    for (let child: ts.Node = call, parent = child.parent; parent !== wrapper; child = parent, parent = child.parent) {
      if (ts.isIfStatement(parent) || ts.isConditionalExpression(parent)) {
        const condition = truth(ts.isIfStatement(parent) ? parent.expression : parent.condition);
        const whenTrue = ts.isIfStatement(parent) ? parent.thenStatement : parent.whenTrue;
        const whenFalse = ts.isIfStatement(parent) ? parent.elseStatement : parent.whenFalse;
        if ((condition === false && child === whenTrue) || (condition === true && child === whenFalse)) return false;
      } else if (ts.isBinaryExpression(parent) && parent.right === child) {
        const condition = truth(parent.left);
        if ((condition === false && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) ||
            (condition === true && parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return false;
      }
    }
    return true;
  });
  return reachable.length ? {calls: reachable, complete, closedCallback: true} : undefined;
}

function staticBoolean(expression: ts.Expression, binding?: (node: ts.Identifier) => boolean | undefined,
  depth = 0): boolean | undefined {
  if (depth >= 8) return undefined;
  const value = unwrapCallExpression(expression);
  if (value.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (value.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(value)) return binding?.(value);
  if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = staticBoolean(value.operand, binding, depth + 1);
    return operand === undefined ? undefined : !operand;
  }
  return undefined;
}

function literalProperty(object: ts.ObjectLiteralExpression, key: string): ts.ObjectLiteralElementLike | undefined {
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index]!;
    if (ts.isSpreadAssignment(property) || property.name === undefined || ts.isComputedPropertyName(property.name)) return undefined;
    if ((ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === key) return property;
  }
  return undefined;
}

export function objectMember(object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  const property = literalProperty(object, key);
  if (property === undefined) return undefined;
  if (ts.isPropertyAssignment(property)) return property.initializer;
  return ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer === undefined ? property.name : undefined;
}

function objectBindingPath(declaration: ts.BindingElement) {
  const keys: string[] = [];
  let element = declaration;
  while (keys.length < maxDepth) {
    const pattern = element.parent;
    if (!ts.isObjectBindingPattern(pattern) || element.dotDotDotToken || element.initializer) return undefined;
    const name = element.propertyName ?? element.name;
    if ((!ts.isIdentifier(name) && !ts.isStringLiteralLike(name) && !ts.isNumericLiteral(name)) ||
        name.text === "__proto__") return undefined;
    keys.unshift(name.text);
    const owner = pattern.parent;
    if (!ts.isBindingElement(owner)) return {owner, keys};
    element = owner;
  }
  return undefined;
}

export function localObjectReads(
  checker: ts.TypeChecker, symbol: ts.Symbol, declaration: ts.VariableDeclaration, protectedMember?: string,
  returnedValue?: ts.Identifier
): boolean {
  const statement = declaration.parent.parent;
  if (!ts.isVariableStatement(statement) ||
      statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return false;
  const scope = statement.parent;
  if (!ts.isBlock(scope) && (!ts.isSourceFile(scope) || !ts.isExternalModule(scope))) return false;
  return visitBounded(scope, (node) => {
    if (!ts.isIdentifier(node) || node === declaration.name || node === returnedValue ||
        node.text !== symbol.name || bindingAt(checker, node) !== symbol) return;
    let member: ts.Node = node.parent;
    if ((!ts.isPropertyAccessExpression(member) && !ts.isElementAccessExpression(member)) || member.expression !== node) return "stop";
    const firstKey = ts.isPropertyAccessExpression(member) ? member.name.text :
      ts.isStringLiteralLike(member.argumentExpression) ? member.argumentExpression.text : undefined;
    const protectsAccess = protectedMember === undefined || firstKey === undefined || firstKey === protectedMember || firstKey === "__proto__";
    if (protectsAccess && (assigned(member) || ts.isDeleteExpression(member.parent))) return "stop";
    let parent: ts.Node = member.parent;
    while ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === member) {
      member = parent;
      parent = member.parent;
    }
    if (protectsAccess && (assigned(member) || ts.isDeleteExpression(parent))) return "stop";
  }, 80_000);
}

function instanceMethodRemainsStable(concrete: ts.ClassDeclaration, name: string): boolean {
  return visitBounded(concrete, node => {
    if (node !== concrete && ts.isClassLike(node)) return "skip";
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      let owner = node.parent;
      while (!ts.isFunctionLike(owner) && owner !== concrete) owner = owner.parent;
      if (ts.isConstructorDeclaration(owner)) return "stop";
    }
    if (node.kind !== ts.SyntaxKind.ThisKeyword) return;
    const parent = node.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      if ((parent.name.text === name || parent.name.text === "__proto__") &&
          (assigned(parent) || ts.isDeleteExpression(parent.parent))) return "stop";
    } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
      if (assigned(parent) || ts.isDeleteExpression(parent.parent)) return "stop";
    } else {
      return "stop";
    }
  }, 80_000);
}

export function returnedInstanceMethod(
  checker: ts.TypeChecker, value: ts.NewExpression, name: string,
  constructorStable: (binding: ts.Symbol, scope: ts.Node) => boolean
): ts.MethodDeclaration | undefined {
  if (!ts.isIdentifier(value.expression) || name === "__proto__") return undefined;
  let ctor = value.expression;
  let nearest: ts.MethodDeclaration | undefined;
  // Check bases even after finding an override. A base constructor or
  // instance field can shadow every prototype method in the chain.
  for (let depth = 0; depth < 10; depth++) {
    const binding = bindingAt(checker, ctor);
    if (!binding) return undefined;
    const resolved = binding.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(binding) : binding;
    const concrete = resolved.valueDeclaration;
    if (!concrete || !ts.isClassDeclaration(concrete) || concrete.getSourceFile().isDeclarationFile ||
        ts.getDecorators(concrete)?.length || !constructorStable(resolved, concrete.parent) ||
        !instanceMethodRemainsStable(concrete, name)) return undefined;
    let own: ts.MethodDeclaration | undefined;
    for (const member of concrete.members) {
      if (ts.isConstructorDeclaration(member) && member.parameters.some(parameter =>
        ts.isParameterPropertyDeclaration(parameter, member) && ts.isIdentifier(parameter.name) &&
        parameter.name.text === name)) return undefined;
      if (!member.name || (ts.canHaveModifiers(member) &&
          ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.StaticKeyword))) continue;
      if (ts.isComputedPropertyName(member.name)) return undefined;
      if ((!ts.isIdentifier(member.name) && !ts.isStringLiteralLike(member.name)) ||
          member.name.text !== name) continue;
      if (!ts.isMethodDeclaration(member) || member.asteriskToken || ts.getDecorators(member)?.length) return undefined;
      if (!member.body) continue;
      if (own) return undefined;
      own = member;
    }
    nearest ??= own;
    const base = concrete.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword);
    if (!base) return nearest;
    const parent = base.types[0]?.expression;
    if (base.types.length !== 1 || !parent || !ts.isIdentifier(parent)) return undefined;
    ctor = parent;
  }
  return undefined;
}

function explicitJsxProp(render: ComponentRender, name: string): ts.Expression | undefined {
  if (name === "key" || name === "ref" || name === "children") return undefined;
  const { properties } = render.attributes;
  for (let i = properties.length - 1; i >= 0; i--) {
    const attribute = properties[i]!;
    if (ts.isJsxSpreadAttribute(attribute)) return undefined;
    if (!ts.isIdentifier(attribute.name) || attribute.name.text !== name) continue;
    const value = attribute.initializer;
    return value && ts.isJsxExpression(value) ? value.expression : undefined;
  }
  return undefined;
}

function enclosingComponent(node: ts.Node): Factory | undefined {
  for (let owner = node.parent; owner && !ts.isSourceFile(owner); owner = owner.parent) {
    if (ts.isFunctionDeclaration(owner) && owner.name && /^[A-Z]/u.test(owner.name.text)) return owner;
    if ((ts.isArrowFunction(owner) || ts.isFunctionExpression(owner)) && ts.isVariableDeclaration(owner.parent) &&
        ts.isIdentifier(owner.parent.name) && /^[A-Z]/u.test(owner.parent.name.text)) return owner;
  }
  return undefined;
}

function enclosingRender(
  render: ComponentRender,
  owner: Factory,
  checker: ts.TypeChecker,
  context: ts.Symbol,
  transparent: (tag: ts.Identifier) => boolean
) {
  let value: ts.Expression | undefined;
  let providerSeen = false;
  let returned = false;
  for (let node: ts.Node = render.parent, child: ts.Node = render; node !== owner; child = node, node = node.parent) {
    if (ts.isBinaryExpression(node) && node.right === child) {
      const left = unwrapCallExpression(node.left);
      const operator = node.operatorToken.kind;
      const truth = left.kind === ts.SyntaxKind.TrueKeyword ? true
        : left.kind === ts.SyntaxKind.FalseKeyword || left.kind === ts.SyntaxKind.NullKeyword ? false
        : ts.isStringLiteralLike(left) ? left.text.length > 0
        : ts.isNumericLiteral(left) ? Number(left.text.replaceAll("_", "")) !== 0
        : undefined;
      if ((operator === ts.SyntaxKind.AmpersandAmpersandToken && truth === false) ||
          (operator === ts.SyntaxKind.BarBarToken && truth === true) ||
          (operator === ts.SyntaxKind.QuestionQuestionToken && truth !== undefined &&
            left.kind !== ts.SyntaxKind.NullKeyword)) return undefined;
    }
    if (ts.isSourceFile(node) || ts.isFunctionLike(node) || ts.isJsxAttribute(node) ||
        ts.isJsxSpreadAttribute(node) || ts.isCallExpression(node)) return undefined;
    if (ts.isReturnStatement(node) || (node === owner.body && !ts.isBlock(node))) returned = true;
    if (!ts.isJsxElement(node) || node.openingElement === render) continue;
    const opening = node.openingElement;
    const tag = opening.tagName;
    if (ts.isPropertyAccessExpression(tag) && tag.name.text === "Provider" &&
        ts.isIdentifier(tag.expression) && bindingAt(checker, tag.expression) === context) {
      if (!providerSeen) {
        providerSeen = true;
        value = extractProfileConstraint(opening) === undefined ? explicitJsxProp(opening, "value") : undefined;
      }
    } else if (!ts.isIdentifier(tag) || (!/^[a-z]/u.test(tag.text) && !transparent(tag))) {
      // Passing a child to an arbitrary component does not prove that it renders there.
      return undefined;
    }
  }
  return returned && reachableFactoryUse(render) ? {providerSeen, value} : undefined;
}

export function unexposedReactObject(checker: ts.TypeChecker, source: ts.SourceFile): boolean {
  const names = new Set<string>();
  const objects = new Set<ts.Symbol>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "react" || !statement.importClause || statement.importClause.isTypeOnly)
      continue;
    const clause = statement.importClause;
    const namespace = clause.namedBindings;
    for (const name of [clause.name, namespace && ts.isNamespaceImport(namespace) ? namespace.name : undefined]) {
      const symbol = name && checker.getSymbolAtLocation(name);
      if (name && symbol) {
        names.add(name.text);
        objects.add(symbol);
      }
    }
  }
  const safe = names.size === 0 || visitBounded(source, node => {
    if (!ts.isIdentifier(node) || !names.has(node.text)) return;
    const symbol = checker.getSymbolAtLocation(node);
    if (!symbol || !objects.has(symbol)) return;
    const use = node.parent;
    if (ts.isImportClause(use) || ts.isNamespaceImport(use) || ts.isQualifiedName(use)) return;
    if ((ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) && use.expression === node &&
        !assigned(use) && !ts.isDeleteExpression(use.parent)) return;
    return "stop";
  }, 80_000);
  return safe;
}

export function createCallableOriginResolver(
  fromContract: (declaration: ts.Declaration) => boolean,
  fromReactContract: (declaration: ts.SignatureDeclaration) => boolean,
  importedCalls: (checker: ts.TypeChecker, factory: Factory) => readonly ts.CallExpression[],
  importedRenders: (checker: ts.TypeChecker, factory: Factory) => readonly ComponentRender[],
  safeReactTupleSource: (source: ts.SourceFile) => boolean,
  commonJsContract: (call: ts.CallExpression) => ts.SourceFile | undefined,
  registryArguments: (checker: ts.TypeChecker, factory: Factory, key: string) => ReadonlySet<ts.Expression> | undefined,
  localValues: {
    isRuntimeModule: (source: ts.SourceFile) => boolean;
    trustedPrimitiveStringCall: (checker: ts.TypeChecker, expression: ts.CallExpression) => boolean;
    fromTrustedStringLibrary: (declaration: ts.Declaration) => boolean;
    frozenLiteral: (checker: ts.TypeChecker, call: ts.CallExpression) => ts.ObjectLiteralExpression | undefined;
    safeStringMethod: (source: ts.SourceFile, member: string) => boolean;
  }
): (checker: ts.TypeChecker, expression: ts.Expression) => CallableValues | undefined {
  const callers = new WeakMap<Factory, DirectCalls | null>();
  const classCallers = new WeakMap<ts.ClassDeclaration, ReadonlyMap<ts.MethodDeclaration, DirectCalls> | null>();
  const returns = new WeakMap<Factory, ReturnType<typeof factoryReturns>>();
  const factoryExports = new Map<ts.Symbol, Map<string, ts.Symbol>>();
  const callbackCalls = new WeakMap<Factory, DirectCalls | null>();
  const stableBindings = new WeakMap<ts.Symbol, boolean>();
  const unmodified = (checker: ts.TypeChecker, symbol: ts.Symbol, scope: ts.Node): boolean => {
    const cached = stableBindings.get(symbol);
    if (cached !== undefined) return cached;
    const stable = visitBounded(scope, node => {
      if (!ts.isIdentifier(node) || node.text !== symbol.name || bindingAt(checker, node) !== symbol) return;
      let access: ts.Node = node;
      while ((ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent)) &&
          access.parent.expression === access) access = access.parent;
      if (assigned(access) || ts.isDeleteExpression(access.parent)) return "stop";
    }, 80_000);
    stableBindings.set(symbol, stable);
    return stable;
  };
  const receiverStability = new WeakMap<ts.Symbol, boolean>();
  function stableFactoryReceiver(checker: ts.TypeChecker, root: ts.Symbol, scope: ts.Node): boolean {
    const cached = receiverStability.get(root);
    if (cached !== undefined) return cached;
    const pending = [{symbol: root, scope}];
    const seen = new Set<ts.Symbol>();
    while (pending.length) {
      const {symbol, scope: bindingScope} = pending.pop()!;
      if (seen.has(symbol)) continue;
      seen.add(symbol);
      const stable = seen.size <= maxValues && unmodified(checker, symbol, bindingScope) && visitBounded(bindingScope, node => {
        if (!ts.isIdentifier(node) || node.text !== symbol.name || bindingAt(checker, node) !== symbol) return;
        let use: ts.Node = node;
        while (ts.isParenthesizedExpression(use.parent) || ts.isAsExpression(use.parent) ||
            ts.isTypeAssertionExpression(use.parent) || ts.isNonNullExpression(use.parent)) use = use.parent;
        const p = use.parent;
        if (ts.isVariableDeclaration(p) && p.initializer === use) {
          if (!ts.isIdentifier(p.name)) return "stop";
          const alias = checker.getSymbolAtLocation(p.name);
          if (!alias) return "stop";
          pending.push({symbol: alias, scope: bindingScope});
        }
        if (ts.isBinaryExpression(p) && p.right === use && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return "stop";
        if (!ts.isCallExpression(p)) return;
        const position = p.arguments.findIndex(arg => arg === use);
        if (position < 0) return;
        if (position === 0 && ts.isPropertyAccessExpression(p.expression) &&
            ["assign", "defineProperty", "defineProperties", "set", "setPrototypeOf", "deleteProperty"].includes(p.expression.name.text)) return "stop";
        const helper = callFactory(checker, p.expression);
        if (!helper?.body) return;
        if (p.arguments.some(ts.isSpreadElement) || helper.parameters.some(param => param.dotDotDotToken)) return "stop";
        const param = helper.parameters[position + (helper.parameters[0]?.name.getText() === "this" ? 1 : 0)];
        if (!param) return;
        const parameter = ts.isIdentifier(param.name) && checker.getSymbolAtLocation(param.name);
        if (!parameter) return "stop";
        pending.push({symbol: parameter, scope: helper.body});
      }, 80_000);
      if (!stable) { receiverStability.set(root, false); return false; }
    }
    receiverStability.set(root, true);
    return true;
  }
  const localObjects = new WeakMap<ts.VariableDeclaration, boolean>();
  const constructedMethods = new WeakMap<ts.CallExpression, ts.MethodDeclaration | null>();
  function constructedLocalMethod(checker: ts.TypeChecker, call: ts.CallExpression): ts.MethodDeclaration | undefined {
    const cached = constructedMethods.get(call);
    if (cached !== undefined) return cached ?? undefined;
    const prove = () => {
      const callee = unwrapCallExpression(call.expression);
      if (!ts.isPropertyAccessExpression(callee)) return undefined;
      const receiver = unwrapCallExpression(callee.expression);
      if (!ts.isIdentifier(receiver)) return undefined;
      const binding = bindingAt(checker, receiver);
      const variable = binding?.valueDeclaration;
      const initial = constInitializer(binding);
      if (initial === undefined || !binding || !variable || !ts.isVariableDeclaration(variable)) return undefined;
      let created = unwrapCallExpression(initial);
      if (ts.isCallExpression(created) && ts.isIdentifier(created.expression)) {
        const factory = callFactory(checker, created.expression);
        if (!factory || factory.getSourceFile() !== call.getSourceFile() || !factory.body || factory.asteriskToken ||
            (ts.canHaveModifiers(factory) && ts.getModifiers(factory)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) ||
            knownCalls(checker, factory) === null) return undefined;
        const result = returns.get(factory) ?? factoryReturns(factory);
        returns.set(factory, result);
        if (!result.complete || result.values.length !== 1) return undefined;
        created = unwrapCallExpression(result.values[0]!);
        if (ts.isIdentifier(created)) {
          const instance = bindingAt(checker, created);
          const declaration = instance?.valueDeclaration;
          const initializer = constInitializer(instance);
          if (!instance || !declaration || !ts.isVariableDeclaration(declaration) || initializer === undefined ||
              declaration.parent.parent.parent !== factory.body ||
              !localObjectReads(checker, instance, declaration, callee.name.text, created)) return undefined;
          created = unwrapCallExpression(initializer);
        }
      }
      if (!ts.isNewExpression(created) || !ts.isIdentifier(created.expression)) return undefined;
      const classBinding = bindingAt(checker, created.expression);
      const concrete = classBinding?.valueDeclaration;
      if (!concrete || !classBinding || !ts.isClassDeclaration(concrete) || concrete.getSourceFile() !== call.getSourceFile() ||
          concrete.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)) return undefined;
      const method = checker.getResolvedSignature(call)?.getDeclaration();
      if (!method || !ts.isMethodDeclaration(method) || method.parent !== concrete || method.body === undefined ||
          method.asteriskToken || !localObjectReads(checker, binding, variable, callee.name.text) ||
          !unmodified(checker, classBinding, concrete.parent)) return undefined;
      const constructorName = created.expression.text;
      const prototypeIsLocal = visitBounded(concrete.parent, node => {
        if (!ts.isIdentifier(node) || node === concrete.name || node.text !== constructorName ||
            bindingAt(checker, node) !== classBinding) return;
        const use = node.parent;
        if ((ts.isNewExpression(use) && use.expression === node) || ts.isTypeReferenceNode(use) || ts.isTypeQueryNode(use)) return;
        if (ts.isPropertyAccessExpression(use) && use.expression === node && use.name.text === "prototype" &&
            ts.isPropertyAccessExpression(use.parent) && use.parent.expression === use) return;
        return "stop";
      }, 80_000);
      if (!prototypeIsLocal) return undefined;
      return instanceMethodRemainsStable(concrete, callee.name.text) ? method : undefined;
    };
    const method = prove();
    constructedMethods.set(call, method ?? null);
    return method;
  }
  const writes = new WeakMap<ts.Symbol, ts.BinaryExpression | null>();
  const assignedBeforeUse = (checker: ts.TypeChecker, symbol: ts.Symbol, use: ts.Identifier) => {
    const d = symbol.valueDeclaration;
    if (!d || !ts.isVariableDeclaration(d) || !ts.isVariableDeclarationList(d.parent) ||
        !(d.parent.flags & ts.NodeFlags.Let) || !ts.isVariableStatement(d.parent.parent) ||
        d.parent.parent.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return undefined;
    let write = writes.get(symbol);
    if (write === undefined) {
      let found: ts.BinaryExpression | undefined;
      const stable = visitBounded(d.parent.parent.parent, node => {
        if (!ts.isIdentifier(node) || node === d.name || node.text !== symbol.name || bindingAt(checker, node) !== symbol) return;
        let access: ts.Node = node;
        while ((ts.isPropertyAccessExpression(access.parent) || ts.isElementAccessExpression(access.parent)) &&
            access.parent.expression === access) access = access.parent;
        if (ts.isDeleteExpression(access.parent)) return "stop";
        if (!assigned(access)) return;
        const assignment = access.parent;
        if (found || access !== node || !ts.isBinaryExpression(assignment) || assignment.left !== node ||
            assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(assignment.parent) ||
            (!ts.isBlock(assignment.parent.parent) && !ts.isSourceFile(assignment.parent.parent))) return "stop";
        found = assignment;
      }, 80_000);
      write = stable && found ? found : null;
      writes.set(symbol, write);
    }
    if (!write) return undefined;
    // The assignment must execute before the use in the same activation.
    // Source order alone cannot establish this for branches or deferred closures.
    const block = write.parent.parent;
    let statement: ts.Node = use;
    while (statement.parent !== block) {
      if (ts.isSourceFile(statement) || ts.isFunctionLike(statement) || ts.isClassLike(statement)) return undefined;
      statement = statement.parent;
    }
    return !ts.isFunctionLike(statement) && !ts.isClassLike(statement) && statement.pos >= write.parent.end
      ? write.right : undefined;
  };
  const knownCalls = (checker: ts.TypeChecker, factory: Factory): DirectCalls | null => {
    let incoming = callers.get(factory);
    if (incoming === undefined) {
      if (ts.isMethodDeclaration(factory) && ts.isClassDeclaration(factory.parent)) {
        const owner = factory.parent;
        let methods = classCallers.get(owner);
        if (methods === undefined) {
          methods = localClassMethodCalls(checker, owner, localValues.isRuntimeModule) ?? null;
          classCallers.set(owner, methods);
        }
        incoming = methods?.get(factory) ?? null;
      } else {
        incoming = directCalls(checker, factory) ?? null;
      }
      callers.set(factory, incoming);
    }
    return incoming;
  };
  const isReactCall = (checker: ts.TypeChecker, call: ts.CallExpression,
    api: "createContext" | "useContext" | "useMemo"): boolean => {
    const callee = unwrapCallExpression(call.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
    if (!ts.isIdentifier(name)) return false;
    const key = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
    const imported = importedValue(checker, name, key);
    const defaultImport = key === api ? importedValue(checker, name) : undefined;
    if (!(imported && ts.isStringLiteralLike(imported.module) && imported.module.text === "react" && imported.name === api)) {
      if (!defaultImport || !ts.isStringLiteralLike(defaultImport.module) || defaultImport.module.text !== "react" ||
          defaultImport.name !== "default") return false;
      const symbol = bindingAt(checker, name);
      if (!symbol || !stableFactoryReceiver(checker, symbol, name.getSourceFile())) return false;
    }
    const declared = checker.getResolvedSignature(call)?.getDeclaration();
    return declared !== undefined && fromReactContract(declared);
  };
  const transparentWrappers = new WeakMap<Factory, boolean>();
  const forwardsJsxChildren = (checker: ts.TypeChecker, tag: ts.Identifier) => {
    const factory = callFactory(checker, tag);
    if (!factory || factory.getSourceFile() !== tag.getSourceFile()) return false;
    const cached = transparentWrappers.get(factory);
    if (cached !== undefined) return cached;
    const parameter = factory.parameters[0];
    const object = parameter?.name;
    const child = object && ts.isObjectBindingPattern(object) && object.elements.find(element => {
      const key = element.propertyName ?? element.name;
      return ts.isIdentifier(key) && key.text === "children" && !element.initializer && !element.dotDotDotToken;
    });
    const result = returns.get(factory) ?? factoryReturns(factory);
    returns.set(factory, result);
    let output = result.values.length === 1 ? unwrapCallExpression(result.values[0]!) : undefined;
    for (let depth = 0; output && ts.isJsxFragment(output) && depth < maxDepth; depth++) {
      const content = output.children.filter(node => !ts.isJsxText(node) || node.text.trim() !== "");
      const nested = content.length === 1 ? content[0] : undefined;
      output = nested && ts.isJsxExpression(nested) && !nested.dotDotDotToken && nested.expression
        ? unwrapCallExpression(nested.expression) : undefined;
    }
    const childSymbol = child && ts.isIdentifier(child.name) ? bindingAt(checker, child.name) : undefined;
    const stable = !!(childSymbol && output && ts.isIdentifier(output) && factory.body &&
      result.complete && knownCalls(checker, factory) && unmodified(checker, childSymbol, factory.body) &&
      bindingAt(checker, output) === childSymbol);
    transparentWrappers.set(factory, stable);
    return stable;
  };
  const stableContexts = new WeakMap<ts.Symbol, { readonly hasProvider: boolean } | null>();
  const providerSources = new WeakMap<Factory, Map<ts.Symbol, readonly ts.Expression[]>>();
  const contextValues = (checker: ts.TypeChecker, hook: ts.CallExpression, consumer: ts.Expression) => {
    const arg = hook.arguments.length === 1 ? unwrapCallExpression(hook.arguments[0]!) : undefined;
    if (!arg || !ts.isIdentifier(arg) || !isReactCall(checker, hook, "useContext")) return undefined;
    const symbol = bindingAt(checker, arg);
    const variable = symbol?.valueDeclaration;
    const initializer = constInitializer(symbol);
    if (!symbol || !variable || !initializer || !ts.isVariableDeclaration(variable) ||
        !ts.isSourceFile(variable.parent.parent.parent) || variable.getSourceFile() !== hook.getSourceFile()) return undefined;
    const create = unwrapCallExpression(initializer);
    if (!ts.isCallExpression(create) || create.arguments.length !== 1 || ts.isSpreadElement(create.arguments[0]!) ||
        !isReactCall(checker, create, "createContext")) return undefined;

    let stable = stableContexts.get(symbol);
    if (stable === undefined) {
      let hasProvider = false;
      const scanned = visitBounded(variable.getSourceFile(), node => {
        if (!ts.isIdentifier(node) || node === variable.name || node.text !== symbol.name ||
            bindingAt(checker, node) !== symbol) return;
        const use = node.parent;
        if (ts.isCallExpression(use) && use.arguments[0] === node && isReactCall(checker, use, "useContext")) return;
        if (ts.isPropertyAccessExpression(use) && use.expression === node && use.name.text === "Provider" &&
            (ts.isJsxOpeningElement(use.parent) || ts.isJsxClosingElement(use.parent) ||
              ts.isJsxSelfClosingElement(use.parent)) && use.parent.tagName === use) {
          hasProvider = true;
          return;
        }
        return "stop";
      }, 80_000);
      stable = scanned ? { hasProvider } : null;
      stableContexts.set(symbol, stable);
    }
    if (!stable) return undefined;
    const statement = variable.parent.parent;
    if (!stable.hasProvider && ts.isVariableStatement(statement) &&
        !statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [create.arguments[0]!];
    const owner = enclosingComponent(consumer);
    if (!owner) return undefined;
    let cached = providerSources.get(owner);
    if (!cached) providerSources.set(owner, cached = new Map());
    let values = cached.get(symbol);
    if (values === undefined) {
      const found = new Set<ts.Expression>();
      const seen = new Set<Factory>();
      const pending = [owner];
      let unprovidedRender = false;
      while (pending.length && seen.size < maxValues && found.size < maxValues) {
        const component = pending.pop()!;
        if (seen.has(component)) continue;
        seen.add(component);
        const callers = knownCalls(checker, component);
        if (component !== owner && callers && !callers.renders?.length) unprovidedRender = true;
        for (const render of callers?.renders ?? []) {
          if (extractProfileConstraint(render)) continue;
          const parent = enclosingComponent(render);
          if (!parent || parent === component) continue;
          const path = enclosingRender(render, parent, checker, symbol, tag => forwardsJsxChildren(checker, tag));
          if (path?.providerSeen) {
            if (path.value) found.add(path.value);
          } else if (path) pending.push(parent);
        }
      }
      if (unprovidedRender) found.add(create.arguments[0]!);
      values = [...found];
      cached.set(symbol, values);
    }
    return values;
  };
  return (checker, originSite) => {
    const declarations = new Set<ts.Declaration>();
    const active = new Set<ts.Node>();
    let remaining = 90;
    const invocations = new Map<Factory, ts.CallExpression>();
    function argumentOf(factory: Factory, parameter: ts.ParameterDeclaration): ts.Expression | undefined {
      const invocation = invocations.get(factory);
      const position = factory.parameters.indexOf(parameter) - (factory.parameters[0]?.name.getText() === "this" ? 1 : 0);
      if (!invocation || position < 0 || parameter.dotDotDotToken ||
          invocation.arguments.slice(0, position + 1).some(ts.isSpreadElement)) return undefined;
      return invocation.arguments[position] ?? parameter.initializer;
    }
    function argumentBoolean(node: ts.Identifier): boolean | undefined {
      const symbol = bindingAt(checker, node);
      const param = symbol?.valueDeclaration;
      if (!symbol || !param || !ts.isParameter(param)) return undefined;
      for (const factory of invocations.keys()) {
        if (param.parent !== factory || !unmodified(checker, symbol, factory)) continue;
        const actual = argumentOf(factory, param);
        if (actual) return staticBoolean(actual);
      }
      return undefined;
    }
    let requireFrozen = false;
    let acrossModules = false;
    let importedArgument = false;
    let localMethodArgument = false;
    let reactContext = false;
    let contextValue: ts.Expression | undefined;
    const collectContractType = (result: ts.Type | undefined): boolean => {
      if (result === undefined) return false;
      const variants = result.isUnion() ? result.types : [result];
      let complete = true;
      for (const variant of variants) {
        const signatures = checker.getSignaturesOfType(variant, ts.SignatureKind.Call);
        if (signatures.length === 0 || signatures.length > maxValues) {
          complete = false;
          continue;
        }
        for (const signature of signatures) {
          const target = signature.getDeclaration();
          if (target === undefined || !fromContract(target)) complete = false;
          else declarations.add(target);
        }
      }
      return complete;
    };
    const contractResult = (call: ts.CallExpression, awaited: boolean): boolean => {
      const factory = checker.getResolvedSignature(call)?.getDeclaration();
      if (factory === undefined || !fromContract(factory)) return false;
      const type = checker.getTypeAtLocation(call);
      return collectContractType(awaited ? checker.getAwaitedType(type) : type);
    };
    const stateSetter = (binding: ts.BindingElement): boolean => {
      const pattern = binding.parent;
      if (!ts.isArrayBindingPattern(pattern) || pattern.elements[1] !== binding ||
          binding.dotDotDotToken || binding.initializer) return false;
      const owner = pattern.parent;
      if (!ts.isVariableDeclaration(owner) || !owner.initializer ||
          !ts.isVariableDeclarationList(owner.parent) || !(owner.parent.flags & ts.NodeFlags.Const)) return false;
      const hook = unwrapCallExpression(owner.initializer);
      if (!ts.isCallExpression(hook) || extractProfileConstraint(hook)) return false;
      const identifier = unwrapCallExpression(hook.expression);
      if (!ts.isIdentifier(identifier)) return false;
      const symbol = bindingAt(checker, identifier);
      const imported = symbol?.declarations?.[0];
      if (!imported || !ts.isImportSpecifier(imported) || imported.isTypeOnly || imported.parent.parent.isTypeOnly ||
          (imported.propertyName ?? imported.name).text !== "useState") return false;
      const declaration = checker.getResolvedSignature(hook)?.getDeclaration();
      if (!declaration || !fromReactContract(declaration)) return false;
      const source = binding.getSourceFile();
      if (!unmodified(checker, symbol!, source) || !safeReactTupleSource(source)) return false;
      const type = checker.getTypeAtLocation(hook);
      return checker.isTupleType(type) && collectContractType(checker.getTypeArguments(type as ts.TypeReference)[1]);
    };
    const collect = (expression: ts.Expression, awaited: boolean, depth: number, keys: readonly string[] = []): boolean => {
      const value = unwrapCallExpression(expression);
      if (--remaining < 0 || depth >= maxDepth || declarations.size >= maxValues || active.has(value)) return false;
      active.add(value);
      const previousFrozen = requireFrozen;
      try {
        if (ts.isAwaitExpression(value)) return collect(value.expression, true, depth + 1, keys);
        if (ts.isConditionalExpression(value)) {
          const selected = staticBoolean(value.condition, argumentBoolean);
          if (selected !== undefined) return collect(selected ? value.whenTrue : value.whenFalse, awaited, depth + 1, keys);
          const whenTrue = collect(value.whenTrue, awaited, depth + 1, keys);
          return collect(value.whenFalse, awaited, depth + 1, keys) && whenTrue;
        }
        if (ts.isBinaryExpression(value) && (value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            value.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
          const left = collect(value.left, awaited, depth + 1, keys);
          return collect(value.right, awaited, depth + 1, keys) && left;
        }
        if (ts.isPropertyAccessExpression(value)) {
          return collect(value.expression, awaited, depth + 1, [value.name.text, ...keys]);
        }
        if (ts.isElementAccessExpression(value)) {
          if (ts.isStringLiteralLike(value.argumentExpression) || ts.isNumericLiteral(value.argumentExpression)) {
            return collect(value.expression, awaited, depth + 1, [value.argumentExpression.text, ...keys]);
          }
          const keyType = checker.getTypeAtLocation(value.argumentExpression);
          const candidates = keyType.isUnion() ? keyType.types : [keyType];
          if (candidates.length > maxValues ||
              !candidates.every((candidate) => candidate.isStringLiteral() || candidate.isNumberLiteral())) return false;
          let complete = true;
          for (const candidate of candidates) {
            complete = collect(value.expression, awaited, depth + 1, [String(candidate.value), ...keys]) && complete;
          }
          return complete;
        }
        const frozen = ts.isCallExpression(value) && keys.length ? localValues.frozenLiteral(checker, value) : undefined;
        if (frozen) {
          const key = keys[0]!;
          if (key === "__proto__") return false;
          const property = literalProperty(frozen, key);
          if (keys.length === 1 && property && ts.isMethodDeclaration(property) && property.body) {
            declarations.add(property);
            return true;
          }
          const next = objectMember(frozen, key);
          // Object.freeze is shallow. An escaped path is stable only if
          // every selected object along it is independently immutable.
          requireFrozen = keys.length > 1;
          return next !== undefined && collect(next, awaited, depth, keys.slice(1));
        }
        if (ts.isObjectLiteralExpression(value)) {
          if (requireFrozen) return false;
          const key = keys[0];
          if (keys.length === 1 && key !== "__proto__") {
            const method = literalProperty(value, key!);
            if (method !== undefined && ts.isMethodDeclaration(method) && method.body !== undefined) {
              declarations.add(method);
              return true;
            }
          }
          const member = key === undefined ? undefined : objectMember(value, key);
          if (member) return collect(member, awaited, depth + 1, keys.slice(1));
          // Object spread copies enumerable own fields. A package's prototype
          // method cannot be copied this way. Require an observed literal that
          // explicitly supplies the selected field at the caller.
          const first = value.properties[0];
          if (!key || !first || !ts.isSpreadAssignment(first) || !ts.isIdentifier(first.expression) ||
              value.properties.slice(1).some(p => !p.name || !ts.isIdentifier(p.name) || p.name.text === key)) return false;
          const symbol = bindingAt(checker, first.expression);
          const param = symbol?.valueDeclaration;
          if (!symbol || !param || !ts.isParameter(param) || !ts.isIdentifier(param.name) ||
              !ts.isFunctionDeclaration(param.parent) || !param.parent.body || !unmodified(checker, symbol, param.parent.body)) return false;
          const calls = knownCalls(checker, param.parent);
          if (!calls) return false;
          const pos = param.parent.parameters.indexOf(param);
          for (const call of [...calls.calls, ...importedCalls(checker, param.parent)]) {
            const arg = call.arguments[pos];
            if (!arg || !ts.isObjectLiteralExpression(arg) || extractProfileConstraint(call)) continue;
            const own = objectMember(arg, key);
            if (own && observedMember(own, keys.slice(1), 0) && call.getSourceFile() !== param.getSourceFile()) importedArgument = true;
          }
          return false;
        }
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
          if (keys.length > 0) return false;
          declarations.add(value);
          return true;
        }
        if (ts.isIdentifier(value)) {
          const symbol = bindingAt(checker, value);
          const declaration = symbol?.valueDeclaration;
          if (!keys.length && invocations.size && symbol && (symbol.flags & ts.SymbolFlags.Alias)) {
            const exported = importedFactory(checker, value, factoryExports);
            if (exported && knownCalls(checker, exported) !== null) {
              declarations.add(exported);
              return true;
            }
          }
          if (declaration !== undefined && ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) {
            if (keys.length > 0 || knownCalls(checker, declaration) === null) return false;
            declarations.add(declaration);
            return true;
          }
          if (injectedFactoryMember(value, keys)) {
            importedArgument = true;
            return false;
          }
          if (declaration !== undefined && ts.isParameter(declaration)) {
            return collectParameter(declaration, symbol!, awaited, depth, keys);
          }
          if (declaration !== undefined && ts.isBindingElement(declaration)) {
            if (keys.length === 0 && stateSetter(declaration)) return true;
            const binding = objectBindingPath(declaration);
            if (!binding) return false;
            const {owner} = binding;
            if (ts.isParameter(owner))
              return collectParameter(owner, symbol!, awaited, depth, [...binding.keys, ...keys]);
            if (!ts.isVariableDeclaration(owner) || !owner.initializer || !ts.isVariableDeclarationList(owner.parent) ||
                !(owner.parent.flags & ts.NodeFlags.Const)) return false;
            const source = unwrapCallExpression(owner.initializer);
            if (ts.isIdentifier(source)) {
              const parent = bindingAt(checker, source);
              const param = parent?.valueDeclaration;
              if (param && ts.isParameter(param) && ts.isIdentifier(param.name) &&
                  unmodified(checker, symbol!, owner.parent.parent.parent)) {
                return collectParameter(param, parent!, awaited, depth, [...binding.keys, ...keys]);
              }
            }
            let captured = unwrapCallExpression(owner.initializer);
            for (const key of binding.keys) {
              if (!ts.isObjectLiteralExpression(captured)) return false;
              const member = objectMember(captured, key);
              if (!member) return false;
              captured = unwrapCallExpression(member);
            }
            return collect(captured, awaited, depth + 1, keys);
          }
          const initializer = constInitializer(symbol);
          if (initializer === undefined) return false;
          if (keys.length > 0 && declaration !== undefined && ts.isVariableDeclaration(declaration)) {
            const origin = unwrapCallExpression(initializer);
            if (ts.isCallExpression(origin) && localValues.frozenLiteral(checker, origin))
              return collect(origin, awaited, depth + 1, keys);
            if (ts.isCallExpression(origin) && callFactory(checker, origin.expression) === undefined &&
                importedFactory(checker, origin, factoryExports) === undefined &&
                constructedLocalMethod(checker, origin) === undefined &&
                !isReactCall(checker, origin, "useContext") &&
                !isReactCall(checker, origin, "useMemo")) return false;
            const property = value.parent;
            const directReturnedInstance = ts.isNewExpression(origin) &&
              (ts.isShorthandPropertyAssignment(property) || (ts.isPropertyAssignment(property) && property.initializer === value)) &&
              ts.isObjectLiteralExpression(property.parent) && ts.isReturnStatement(property.parent.parent);
            const forwarded = ts.isReturnStatement(property) && invocations.size > 0 &&
              (ts.isCallExpression(origin) || ts.isNewExpression(origin));
            const providerRead = directReturnedInstance || forwarded || (contextValue && unwrapCallExpression(contextValue) === value)
              ? value : undefined;
            let stable = providerRead ? undefined : localObjects.get(declaration);
            if (stable === undefined) {
              stable = localObjectReads(checker, symbol!, declaration, undefined, providerRead);
              if (!providerRead) localObjects.set(declaration, stable);
            }
            if (!stable) {
              if (!ts.isCallExpression(origin)) return false;
              requireFrozen = true;
            }
          }
          return collect(initializer, awaited, depth + 1, keys);
        }
        if (ts.isNewExpression(value) && keys.length === 1) {
          if (requireFrozen) return false;
          const method = returnedInstanceMethod(checker, value, keys[0]!,
            (binding, scope) => unmodified(checker, binding, scope));
          if (method) declarations.add(method);
          // The allocation proves a candidate; imported prototype changes are
          // not excluded by examining only the constructor's source.
          return false;
        }
        if (!ts.isCallExpression(value)) return false;
        if (keys.length === 0 && contractResult(value, awaited)) return true;
        if (isReactCall(checker, value, "useMemo")) {
          const callback = value.arguments[0] && unwrapCallExpression(value.arguments[0]);
          if (!callback || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))) return false;
          if (value.arguments.some(ts.isSpreadElement) || callback.parameters.length || callback.asteriskToken ||
              callback.modifiers?.some(m=>m.kind===ts.SyntaxKind.AsyncKeyword)) return false;
          const result = factoryReturns(callback);
          let complete = result.complete;
          for (const returned of result.values) complete = collect(returned, awaited, depth + 1, keys) && complete;
          return complete;
        }
        const provided = contextValues(checker, value, originSite);
        if (provided !== undefined) {
          const previous = contextValue;
          reactContext = true;
          try {
            for (const candidate of provided) {
              contextValue = candidate;
              collect(candidate, awaited, depth + 1, keys);
            }
          } finally {
            contextValue = previous;
          }
          // A static JSX path establishes a possible provider. Runtime tree ownership remains open.
          return false;
        }
        const callee = unwrapCallExpression(value.expression);
        const local = ts.isIdentifier(callee) ? callFactory(checker, callee) : undefined;
        const constructed = local === undefined ? constructedLocalMethod(checker, value) : undefined;
        const factory = local ?? constructed ?? importedFactory(checker, value, factoryExports);
        if (factory === undefined || active.has(factory) || (local && factory.getSourceFile() !== value.getSourceFile()) ||
            (!awaited && ts.canHaveModifiers(factory) &&
             ts.getModifiers(factory)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword))) return false;
        if (constructed === undefined && knownCalls(checker, factory) === null) return false;
        active.add(factory);
        invocations.set(factory, value);
        try {
          let result = returns.get(factory);
          if (result === undefined) {
            result = factoryReturns(factory);
            returns.set(factory, result);
          }
          let complete = result.complete;
          for (const returned of result.values) complete = collect(returned, awaited, depth + 1, keys) && complete;
          return complete;
        } finally {
          invocations.delete(factory);
          active.delete(factory);
        }
      } finally {
        requireFrozen = previousFrozen;
        active.delete(value);
      }
    };
    // An untyped helper parameter has no call signature of its own. At each
    // statically observed call, ask the checker for the selected contract member.
    const contractMember = (argument: ts.Expression, keys: readonly string[]): boolean => {
      if (!keys.length || keys.length > maxDepth) return false;
      const value = unwrapCallExpression(argument);
      let type = checker.getTypeAtLocation(value);
      for (const [index, key] of keys.entries()) {
        const property = checker.getPropertyOfType(type, key);
        if (!property) return false;
        // A mock can copy a package method's signature without using its implementation.
        if (index === keys.length - 1 &&
            (!property.declarations?.length || !property.declarations.every(fromContract))) return false;
        type = checker.getTypeOfSymbolAtLocation(property, value);
      }
      const signatures = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
      if (!signatures.length || signatures.length > maxValues || type.isUnion()) return false;
      const members = signatures.map(signature => signature.getDeclaration());
      if (!members.every((member): member is ts.SignatureDeclaration => !!member && fromContract(member))) return false;
      for (const member of members) declarations.add(member);
      return true;
    };
    // Cross-file evidence starts at an actual constructor, not a structural
    // type annotation copied onto another implementation.
    const packageConstructor = (node: ts.Expression, contract: ts.SourceFile, depth: number): boolean => {
      if (depth >= maxDepth) return false;
      let value = node;
      while (ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value)) value = value.expression;
      // A cast can claim another package's constructor without changing the runtime value.
      if (ts.isCallExpression(value)) return commonJsContract(value) === contract;
      if (ts.isPropertyAccessExpression(value)) return packageConstructor(value.expression, contract, depth + 1);
      if (!ts.isIdentifier(value)) return false;
      const symbol = bindingAt(checker, value);
      const d = symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
      if (!d || !unmodified(checker, symbol!, d.getSourceFile())) return false;
      const clause = ts.isImportClause(d) ? d : ts.isNamespaceImport(d) ? d.parent :
        ts.isImportSpecifier(d) && !d.isTypeOnly ? d.parent.parent : undefined;
      if (clause && !clause.isTypeOnly) {
        return checker.getSymbolAtLocation(clause.parent.moduleSpecifier)?.declarations?.includes(contract) === true;
      }
      if (ts.isBindingElement(d)) {
        const binding = objectBindingPath(d);
        if (!binding || !ts.isVariableDeclaration(binding.owner) || !binding.owner.initializer ||
            !ts.isVariableDeclarationList(binding.owner.parent) || !(binding.owner.parent.flags & ts.NodeFlags.Const)) return false;
        return packageConstructor(binding.owner.initializer, contract, depth + 1);
      }
      const init = constInitializer(symbol);
      return init !== undefined && packageConstructor(init, contract, depth + 1);
    };
    const observedStringMember = (argument: ts.Expression, keys: readonly string[]): boolean => {
      if (keys.length !== 1 || remaining <= 0) return false;
      const key = keys[0]!;
      function primitiveStringOrigin(expression: ts.Expression, depth: number): ts.Expression | undefined {
        if (--remaining < 0 || depth >= maxDepth) return undefined;
        const value = unwrapCallExpression(expression);
        if (ts.isStringLiteralLike(value)) return value;
        if (ts.isIdentifier(value)) {
          const symbol = bindingAt(checker, value);
          const initializer = constInitializer(symbol);
          return initializer && symbol && unmodified(checker, symbol, value.getSourceFile())
            ? primitiveStringOrigin(initializer, depth + 1) : undefined;
        }
        return ts.isCallExpression(value) && localValues.trustedPrimitiveStringCall(checker, value) ? value : undefined;
      }
      const origin = primitiveStringOrigin(argument, 0);
      if (!origin || !localValues.safeStringMethod(originSite.getSourceFile(), key)) return false;
      const type = checker.getTypeAtLocation(origin);
      if (!(type.flags & ts.TypeFlags.StringLike)) return false;
      const member = checker.getPropertyOfType(checker.getApparentType(type), key);
      if (!member) return false;
      const callable = checker.getTypeOfSymbolAtLocation(member, origin);
      const signatures = checker.getSignaturesOfType(callable, ts.SignatureKind.Call);
      if (!signatures.length || signatures.length > maxValues) return false;
      const targets = signatures.map(signature => signature.getDeclaration());
      if (!targets.every((target): target is ts.SignatureDeclaration => !!target && localValues.fromTrustedStringLibrary(target)))
        return false;
      for (const target of targets) declarations.add(target);
      return true;
    };
    const observedMember = (argument: ts.Expression, keys: readonly string[], depth: number, awaited = false): boolean => {
      if (--remaining < 0 || depth >= maxDepth || !keys.length) return false;
      const value = unwrapCallExpression(argument);
      if (ts.isAwaitExpression(value)) return observedMember(value.expression, keys, depth + 1, true);
      if (ts.isPropertyAccessExpression(value)) return observedMember(value.expression, [value.name.text, ...keys], depth + 1);
      if (ts.isCallExpression(value)) {
        const factory = callFactory(checker, value.expression) ?? importedFactory(checker, value, factoryExports);
        if (!factory || factory.asteriskToken ||
            (!awaited && ts.canHaveModifiers(factory) && ts.getModifiers(factory)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) ||
            knownCalls(checker, factory) === null) return false;
        let returned = returns.get(factory);
        if (!returned) {
          returned = factoryReturns(factory);
          returns.set(factory, returned);
        }
        // Selecting one of several returns loses its correlation with the
        // caller's arguments. Admit a single, terminal value only.
        if (!returned.complete || returned.values.length !== 1) return false;
        if (factory.body && ts.isBlock(factory.body) &&
            factory.body.statements.slice(0, -1).some(s => exitsBlock(s))) return false;
        return observedMember(returned.values[0]!, keys, depth + 1, awaited);
      }
      if (ts.isObjectLiteralExpression(value)) {
        const member = objectMember(value, keys[0]!);
        return member !== undefined && observedMember(member, keys.slice(1), depth + 1);
      }
      if (ts.isIdentifier(value)) {
        const symbol = bindingAt(checker, value);
        const owner = symbol?.valueDeclaration;
        if (!symbol || !owner || !ts.isVariableDeclaration(owner)) return false;
        const init = constInitializer(symbol);
        if (init) return unmodified(checker, symbol, owner.parent.parent.parent) && observedMember(init, keys, depth + 1, awaited);
        const assigned = assignedBeforeUse(checker, symbol, value);
        return assigned !== undefined && observedMember(assigned, keys, depth + 1, awaited);
      }
      if (!ts.isNewExpression(value)) return false;
      const ctor = checker.getResolvedSignature(value)?.getDeclaration();
      return ctor !== undefined && fromContract(ctor) && packageConstructor(value.expression, ctor.getSourceFile(), 0) &&
        contractMember(value, keys);
    };
    // Follow the return of a factory supplied as an argument. Keep the
    // witness attached to a single caller and an eagerly evaluated factory
    // call. This prevents pairing one caller's factory with another's branch.
    const injectedFactoryMember = (argument: ts.Expression, keys: readonly string[]): boolean => {
      if (!keys.length || remaining <= 0) return false;
      if (!ts.isIdentifier(argument)) return false;
      const variable = bindingAt(checker, argument);
      const value = constInitializer(variable);
      if (!value || !variable) return false;
      const awaited = ts.isAwaitExpression(value);
      const call = ts.isAwaitExpression(value) ? value.expression : value;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.arguments.length) return false;
      const binding = bindingAt(checker, call.expression);
      const d = binding?.valueDeclaration;
      if (!binding || !d) return false;
      const path = ts.isBindingElement(d) ? objectBindingPath(d) : {owner: d, keys: []};
      if (!path || !ts.isParameter(path.owner) || path.owner.dotDotDotToken || path.owner.initializer) return false;
      const param = path.owner;
      const owner = param.parent;
      if (!ts.isFunctionDeclaration(owner) || !owner.body || !unmodified(checker, binding, owner.body)) return false;
      const parent = value.parent;
      if (!ts.isVariableDeclaration(parent) || parent.initializer !== value || !ts.isVariableDeclarationList(parent.parent) ||
          !(parent.parent.flags & ts.NodeFlags.Const) || !ts.isVariableStatement(parent.parent.parent) ||
          parent.parent.parent.parent !== owner.body || owner.body.statements.some(s => s.end <= value.pos && exitsBlock(s))) return false;
      const local = knownCalls(checker, owner);
      if (!local || !reachableFactoryUse(argument, owner)) return false;
      const callers = [...local.calls, ...importedCalls(checker, owner)];
      if (callers.length !== 1) return false;
      const caller = callers[0]!;
      if (extractProfileConstraint(caller) || caller.arguments.some(ts.isSpreadElement) || !reachableFactoryUse(caller)) return false;
      const pos = owner.parameters.indexOf(param) - (owner.parameters[0]?.name.getText() === "this" ? 1 : 0);
      let actual = caller.arguments[pos];
      for (const key of path.keys) {
        if (!actual || !ts.isObjectLiteralExpression(actual)) return false;
        actual = objectMember(actual, key);
      }
      if (!actual) return false;
      const supplied = callFactory(checker, actual);
      if (!supplied || supplied.asteriskToken || supplied.parameters.length || !supplied.body ||
          supplied.getSourceFile() !== caller.getSourceFile() || knownCalls(checker, supplied) === null ||
          (!awaited && ts.canHaveModifiers(supplied) && ts.getModifiers(supplied)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))) return false;
      const result = returns.get(supplied) ?? factoryReturns(supplied);
      returns.set(supplied, result);
      if (!result.complete || result.values.length !== 1 || (ts.isBlock(supplied.body) &&
          supplied.body.statements.slice(0, -1).some(s => exitsBlock(s)))) return false;
      if (!stableFactoryReceiver(checker, variable, owner.body)) return false;
      const returned = unwrapCallExpression(result.values[0]!);
      if (ts.isNewExpression(returned)) return observedMember(returned, keys, 0);
      if (!ts.isIdentifier(returned)) return false;
      const instance = bindingAt(checker, returned);
      const initializer = constInitializer(instance);
      return !!instance && !!initializer && ts.isNewExpression(initializer) &&
        instance.valueDeclaration?.getSourceFile() === supplied.getSourceFile() &&
        stableFactoryReceiver(checker, instance, instance.valueDeclaration.parent.parent.parent) &&
        observedMember(initializer, keys, 0);
    };
    const collectParameter = (parameter: ts.ParameterDeclaration, symbol: ts.Symbol, awaited: boolean,
      depth: number, keys: readonly string[]): boolean => {
      const factory = parameter.parent;
      if (!ts.isFunctionDeclaration(factory) && !ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory) &&
          !ts.isMethodDeclaration(factory)) return false;
      if (factory.body === undefined || (ts.isIdentifier(parameter.name) && parameter.name.text === "this") ||
          parameter.dotDotDotToken !== undefined) return false;
      const position = factory.parameters.indexOf(parameter) - (factory.parameters[0]?.name.getText() === "this" ? 1 : 0);
      if (!unmodified(checker, symbol, factory)) return false;
      if (invocations.has(factory)) {
        // While projecting a particular return value, unrelated callers of
        // the factory cannot contribute arguments to this result.
        const actual = argumentOf(factory, parameter);
        return actual !== undefined && collect(actual, awaited, depth + 1, keys);
      }
      if (requireFrozen) return false;
      const incoming = knownCalls(checker, factory);
      if (!incoming) {
        let callbacks = callbackCalls.get(factory);
        if (callbacks === undefined) {
          callbacks = inlineCallbackCalls(checker, factory, knownCalls) ?? null;
          callbackCalls.set(factory, callbacks);
        }
        if (!callbacks) return false;
        let completeCallback = callbacks.closedCallback === true && callbacks.complete;
        for (const call of callbacks.calls) {
          const arg = call.arguments[position];
          const before = declarations.size;
          const observed = arg !== undefined && (callbacks.closedCallback
            ? observedStringMember(arg, keys) || unwrapCallExpression(arg).kind === ts.SyntaxKind.NullKeyword
            : observedMember(arg, keys, 0));
          if (callbacks.closedCallback && declarations.size > before) localMethodArgument = true;
          completeCallback &&= observed;
        }
        return completeCallback;
      }
      const external = incoming.complete ? [] : importedCalls(checker, factory);
      if (!incoming.complete && position === 0 && keys.length >= 2) {
        const argumentsForField = registryArguments(checker, factory, keys[0]!);
        for (const origin of argumentsForField ?? []) {
          if (observedMember(origin, keys.slice(1), 0)) importedArgument = true;
        }
      }
      let complete = incoming.complete && incoming.calls.length > 0 && external.length === 0;
      if (position === 0 && keys.length > 0) {
        const localRenders = incoming.renders ?? [];
        const externalRenders = incoming.complete || incoming.renderComplete ? [] : importedRenders(checker, factory);
        if ((localRenders.length || externalRenders.length) && stableFactoryReceiver(checker, symbol, factory.body)) {
          complete = incoming.renderComplete === true && external.length === 0 && externalRenders.length === 0;
          for (const render of [...localRenders, ...externalRenders]) {
            const property = extractProfileConstraint(render) === undefined ? explicitJsxProp(render, keys[0]!) : undefined;
            const previous = acrossModules;
            acrossModules ||= render.getSourceFile() !== factory.getSourceFile();
            try {
              const count = declarations.size;
              const found = property !== undefined && collect(property, awaited, depth + 1, keys.slice(1));
              if (acrossModules && declarations.size > count) importedArgument = true;
              complete = found && complete;
            } finally {
              acrossModules = previous;
            }
          }
        }
      }
      for (const call of [...incoming.calls, ...external]) {
        if (acrossModules && extractProfileConstraint(call)) {
          complete = false;
          continue;
        }
        const argument = call.arguments[position] ?? parameter.initializer;
        const previous = acrossModules;
        acrossModules ||= call.getSourceFile() !== factory.getSourceFile();
        try {
          const count = declarations.size;
          const localMethod = ts.isMethodDeclaration(factory) && !acrossModules;
          let found = false;
          if (argument && localMethod) {
            const value = unwrapCallExpression(argument);
            const parameter = ts.isIdentifier(value) ? bindingAt(checker, value)?.valueDeclaration : undefined;
            found = observedStringMember(value, keys) || value.kind === ts.SyntaxKind.NullKeyword ||
              (parameter !== undefined && ts.isParameter(parameter) && collect(value, awaited, depth + 1, keys));
          } else if (argument) {
            found = (acrossModules ? observedMember(argument, keys, 0) : contractMember(argument, keys)) ||
              collect(argument, awaited, depth + 1, keys);
          }
          if (declarations.size > count) {
            if (acrossModules) importedArgument = true;
            else if (localMethod) localMethodArgument = true;
          }
          complete = complete && found;
        } finally {
          acrossModules = previous;
        }
      }
      return complete;
    };
    const complete = collect(originSite, false, 0);
    return declarations.size === 0 && !reactContext ? undefined : {
      declarations: [...declarations], complete,
      ...(importedArgument ? { importedArgument: true } : {}),
      ...(localMethodArgument ? { localMethodArgument: true } : {}),
      ...(reactContext ? { reactContext: true } : {})
    };
  };
}

export function localWasmTableEntry(
  checker: ts.TypeChecker,
  expression: ts.Expression,
  isTableApi: (declaration: ts.Declaration) => boolean
): ts.Expression | undefined {
  if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression) ||
      expression.expression.name.text !== "get" || !ts.isIdentifier(expression.expression.expression)) return undefined;
  const index = (node: ts.Expression | undefined) => node !== undefined && ts.isNumericLiteral(node) &&
    Number.isSafeInteger(Number(node.text)) && Number(node.text) >= 0 ? Number(node.text) : undefined;
  const slot = index(expression.arguments[0]);
  const receiver = expression.expression.expression;
  const binding = bindingAt(checker, receiver);
  const init = constInitializer(binding);
  if (slot === undefined || init === undefined || !ts.isNewExpression(init) || init.arguments?.length !== 1) return undefined;
  const descriptor = unwrapCallExpression(init.arguments[0]!);
  const element = ts.isObjectLiteralExpression(descriptor) ? objectMember(descriptor, "element") : undefined;
  const construct = checker.getResolvedSignature(init)?.getDeclaration();
  const get = checker.getResolvedSignature(expression)?.getDeclaration();
  if (construct === undefined || get === undefined || !isTableApi(construct) || !isTableApi(get) ||
      element === undefined || !ts.isStringLiteralLike(element) || element.text !== "externref") return undefined;
  const declaration = binding!.valueDeclaration as ts.VariableDeclaration;
  const statement = declaration.parent.parent;
  const scope = statement.parent;
  // A private local table can only receive writes from unconditional statements in
  // this block. Calls and aliases that would expose the table invalidate the proof.
  if (!ts.isVariableStatement(statement) || !ts.isBlock(scope)) return undefined;
  let selected: ts.Expression | undefined;
  let lastWrite = -1;
  const scanned = visitBounded(scope, (node) => {
    if (!ts.isIdentifier(node) || node === declaration.name || node.text !== receiver.text ||
        bindingAt(checker, node) !== binding) return;
    const member = node.parent;
    if (!ts.isPropertyAccessExpression(member) || member.expression !== node) return "stop";
    const call = member.parent;
    if (!ts.isCallExpression(call) || call.expression !== member || call.questionDotToken !== undefined ||
        member.questionDotToken !== undefined) return "stop";
    if (member.name.text === "get") return;
    const write = call.parent;
    const position = call.getStart();
    const target = index(call.arguments[0]);
    if (member.name.text !== "set" || !ts.isExpressionStatement(write) || write.parent !== scope ||
        call.arguments.length !== 2 || target === undefined || ts.isSpreadElement(call.arguments[1]!) ||
        position <= statement.end) return "stop";
    if (target === slot && position < expression.getStart() && position > lastWrite) {
      selected = call.arguments[1];
      lastWrite = position;
    }
  });
  // The invocation itself must run on reaching a statement after the write.
  // Lexical positions cannot order a deferred callback or a different branch.
  let use: ts.Node = expression;
  while (use.parent !== scope && ts.isExpression(use.parent)) use = use.parent;
  return scanned && use.parent.parent === scope && (ts.isReturnStatement(use.parent) ||
    ts.isExpressionStatement(use.parent)) ? selected : undefined;
}

interface WasmModuleSource {
  readonly digest: string;
  readonly metadata: WasmBinaryMetadata;
  readonly path?: string;
}

interface WasmCallableOrigin {
  readonly kind: "table" | "export";
  readonly exportName?: string;
  readonly module?: WasmModuleSource;
  readonly slots?: readonly number[];
}

export function createWasmCallableResolver(
  apiOwner: (declaration: ts.Declaration) => string | undefined,
  isNative: (declaration: ts.Declaration, owner: "bytes" | "base64") => boolean,
  isWasmGlobal: (checker: ts.TypeChecker, expression: ts.Expression) => boolean,
  workspaceBinaryReader: (source: ts.SourceFile) => ((call: ts.CallExpression) => WasmModuleSource | undefined) | undefined
): (checker: ts.TypeChecker, expression: ts.Expression) => WasmCallableOrigin | undefined {
  const assignments = new WeakMap<ts.SourceFile, ReadonlyMap<ts.Symbol, readonly ts.Expression[]> | null>();
  const wasmSources = new WeakMap<ts.SourceFile, boolean>();
  const callers = new WeakMap<Factory, DirectCalls | null>();
  const returns = new WeakMap<Factory, ReturnType<typeof factoryReturns>>();
  const embedded = new WeakMap<ts.Expression, WasmModuleSource | null>();
  const decoded = new WeakMap<ts.StringLiteralLike, WasmModuleSource | null>();
  const forBinding = (checker: ts.TypeChecker, source: ts.SourceFile, symbol: ts.Symbol) => {
    let bound = assignments.get(source);
    if (bound === undefined) {
      const writes = new Map<ts.Symbol, ts.Expression[]>();
      const scanned = visitBounded(source, (node) => {
        if (!ts.isBinaryExpression(node) ||
            (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken &&
              node.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionEqualsToken) ||
            !ts.isIdentifier(node.left)) return;
        const target = bindingAt(checker, node.left);
        if (target === undefined) return;
        const values = writes.get(target) ?? [];
        if (values.length <= maxValues) values.push(node.right);
        writes.set(target, values);
      }, 80_000);
      bound = scanned ? writes : null;
      assignments.set(source, bound);
    }
    const values = bound?.get(symbol) ?? [];
    return values.length <= maxValues ? values : [];
  };
  const factoryOf = (checker: ts.TypeChecker, callee: ts.Expression) => {
    const declaration = ts.isIdentifier(callee) ? bindingAt(checker, callee)?.valueDeclaration : undefined;
    const initializer = declaration !== undefined && ts.isVariableDeclaration(declaration) && declaration.initializer
      ? unwrapCallExpression(declaration.initializer) : undefined;
    return callFactory(checker, callee) ??
      (initializer !== undefined && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        ? initializer : undefined);
  };
  const returnValues = (factory: Factory) => {
    let result = returns.get(factory);
    if (result === undefined) {
      result = factoryReturns(factory);
      returns.set(factory, result);
    }
    return result.values;
  };
  const readEmbedded = (checker: ts.TypeChecker, arg: ts.Expression): WasmModuleSource | undefined => {
    if (embedded.has(arg)) return embedded.get(arg) ?? undefined;
    const source = arg.getSourceFile();
    const parameters = new Map<ts.Symbol, ts.Expression>();
    const active = new Set<ts.Node>();
    let budget = 180;
    const find = (expression: ts.Expression, depth: number, base64 = false): WasmModuleSource | undefined => {
      const node = unwrapCallExpression(expression);
      if (--budget < 0 || depth >= 28 || active.has(node)) return undefined;
      active.add(node);
      const follow = (value: ts.Expression) => find(value, depth + 1, base64);
      try {
        if (base64 && ts.isStringLiteralLike(node)) {
          if (decoded.has(node)) return decoded.get(node) ?? undefined;
          if (!node.text.startsWith("AGFzbQE") || node.text.length > 11_184_812) return undefined;
          const bytes = Buffer.from(node.text, "base64");
          const metadata = bytes.toString("base64") === node.text ? readWasmBinaryMetadata(bytes) : undefined;
          const result = metadata === undefined ? undefined : { digest: sha256(bytes), metadata };
          decoded.set(node, result ?? null);
          return result;
        }
        if (ts.isAwaitExpression(node)) return follow(node.expression);
        if (ts.isConditionalExpression(node)) return follow(node.whenTrue) ?? follow(node.whenFalse);
        if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.CommaToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken)) return follow(node.right);
        if (ts.isPropertyAccessExpression(node) && node.name.text === "buffer" && !base64) return follow(node.expression);
        if (ts.isIdentifier(node)) {
          const symbol = bindingAt(checker, node);
          const declaration = symbol?.valueDeclaration;
          if (symbol === undefined || declaration === undefined || declaration.getSourceFile() !== source) return undefined;
          if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
            const match = follow(declaration.initializer);
            if (match !== undefined) return match;
          }
          for (const assigned of forBinding(checker, source, symbol)) {
            const match = follow(assigned);
            if (match !== undefined) return match;
          }
          const input = parameters.get(symbol);
          return input === undefined ? undefined : follow(input);
        }
        if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return undefined;
        const first = node.arguments?.[0];
        const declaration = ts.isNewExpression(node) ||
          (ts.isPropertyAccessExpression(node.expression) && ["from", "fromBase64"].includes(node.expression.name.text))
          ? checker.getResolvedSignature(node)?.getDeclaration() : undefined;
        if (first !== undefined && declaration !== undefined) {
          if (isNative(declaration, "bytes")) return follow(first);
          if (isNative(declaration, "base64") && ts.isCallExpression(node)) {
            const encoding = node.arguments[1];
            if (ts.isPropertyAccessExpression(node.expression) &&
                (node.expression.name.text === "fromBase64" ||
                 (encoding !== undefined && ts.isStringLiteralLike(encoding) && encoding.text === "base64"))) {
              return find(first, depth + 1, true);
            }
          }
        }
        if (!ts.isCallExpression(node)) return undefined;
        const factory = factoryOf(checker, unwrapCallExpression(node.expression));
        if (factory === undefined || factory.getSourceFile() !== source || active.has(factory)) return undefined;
        const current = new Map(parameters);
        active.add(factory);
        try {
          for (const [index, parameter] of factory.parameters.entries()) {
            const input = node.arguments[index] ?? parameter.initializer;
            if (input === undefined || ts.isSpreadElement(input) || !ts.isIdentifier(parameter.name)) continue;
            const symbol = bindingAt(checker, parameter.name);
            if (symbol !== undefined) parameters.set(symbol, input);
          }
          for (const returned of returnValues(factory)) {
            const match = follow(returned);
            if (match !== undefined) return match;
          }
          return undefined;
        } finally {
          active.delete(factory);
          parameters.clear();
          for (const [symbol, value] of current) parameters.set(symbol, value);
        }
      } finally {
        active.delete(node);
      }
    };
    const match = source.text.includes("AGFzbQE") ? find(arg, 0) : undefined;
    embedded.set(arg, match ?? null);
    return match;
  };
  const isolatedBindings = new WeakMap<ts.Identifier, boolean>();
  function isolatedBinding(checker: ts.TypeChecker, use: ts.Identifier, declaration: ts.VariableDeclaration): boolean {
    const cached = isolatedBindings.get(use);
    if (cached !== undefined) return cached;
    const source = use.getSourceFile();
    const statement = declaration.parent.parent;
    const binding = bindingAt(checker, use);
    let uses = 0;
    const stable = binding !== undefined && localConstInitializedBeforeUse(declaration, use) && ts.isVariableStatement(statement) &&
      !ts.getModifiers(statement)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
      // Any other use can expose or mutate a buffer, instance or table.
      visitBounded(source, node => {
        if (ts.isIdentifier(node) && node.text === use.text && bindingAt(checker, node) === binding &&
            ++uses > 2) return "stop";
      });
    isolatedBindings.set(use, stable);
    return stable;
  }
  function isolatedInitializer(checker: ts.TypeChecker, use: ts.Identifier): ts.Expression | undefined {
    const declaration = bindingAt(checker, use)?.valueDeclaration;
    return declaration && ts.isVariableDeclaration(declaration) && isolatedBinding(checker, use, declaration)
      ? declaration.initializer : undefined;
  }
  function staticallySuppliesImports(
    checker: ts.TypeChecker, input: ts.Expression | undefined, metadata: WasmBinaryMetadata
  ): boolean {
    const required = metadata.requiredFunctionImports;
    if (!required) return false;
    let value = input === undefined ? undefined : unwrapCallExpression(input);
    for (let depth = 0; depth < maxDepth && value && ts.isIdentifier(value); depth++) {
      if (value.text === "undefined" && !bindingAt(checker, value)) return required.length === 0;
      const initializer = isolatedInitializer(checker, value);
      if (!initializer) return false;
      value = unwrapCallExpression(initializer);
    }
    if (!value || ts.isVoidExpression(value)) return required.length === 0;
    if (!ts.isObjectLiteralExpression(value)) return false;
    const imports = value;
    return required.every(({ module, name }) => {
      if (module === "__proto__" || name === "__proto__") return false;
      const host = objectMember(imports, module);
      const namespace = host && unwrapCallExpression(host);
      if (!namespace || !ts.isObjectLiteralExpression(namespace)) return false;
      const property = literalProperty(namespace, name);
      if (property && ts.isMethodDeclaration(property)) return property.body !== undefined;
      const initializer = property && ts.isPropertyAssignment(property) && unwrapCallExpression(property.initializer);
      return !!initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
    });
  }
  const readWorkspaceBinary = (
    checker: ts.TypeChecker, arg: ts.Expression, needsModule: boolean,
    read: NonNullable<ReturnType<typeof workspaceBinaryReader>>
  ): WasmModuleSource | undefined => {
    let expression = unwrapCallExpression(arg);
    for (let depth = 0; depth < 10; depth++) {
      if (ts.isCallExpression(expression)) return needsModule ? undefined : read(expression);
      if (ts.isNewExpression(expression)) {
        const declaration = checker.getResolvedSignature(expression)?.getDeclaration();
        const input = expression.arguments?.[0];
        if (!needsModule || !declaration || apiOwner(declaration) !== "Module" ||
            expression.arguments?.length !== 1 || !input ||
            !ts.isPropertyAccessExpression(expression.expression) ||
            !isWasmGlobal(checker, expression.expression.expression)) return;
        needsModule = false;
        expression = unwrapCallExpression(input);
        continue;
      }
      if (!ts.isIdentifier(expression)) return;
      const initializer = isolatedInitializer(checker, expression);
      if (!initializer) return;
      expression = unwrapCallExpression(initializer);
    }
  };
  return (checker, expression) => {
    const source = expression.getSourceFile();
    const site = unwrapCallExpression(expression);
    // Unannotated glue may hide the Table type behind exports and local aliases.
    // Only run this flow analysis in files with a potential WebAssembly origin.
    let containsWasmAPI = wasmSources.get(source);
    if (containsWasmAPI === undefined) {
      containsWasmAPI = source.text.includes("WebAssembly");
      wasmSources.set(source, containsWasmAPI);
    }
    if (!containsWasmAPI && !ts.isCallExpression(site)) return undefined;
    const read = containsWasmAPI ? workspaceBinaryReader(source) : undefined;
    const active = new Set<ts.Node>();
    let remaining = 96;
    const collect = (node: ts.Expression, keys: readonly string[], depth: number, awaited = false,
      table = false, stable = read !== undefined): WasmCallableOrigin | undefined => {
      const value = unwrapCallExpression(node);
      if (--remaining < 0 || depth >= 16 || keys.length > 4 || active.has(value)) return undefined;
      active.add(value);
      const follow = (next: ts.Expression) => collect(next, keys, depth + 1, awaited, table, false);
      try {
        if (ts.isCallExpression(value) || ts.isNewExpression(value)) {
          const callee = unwrapCallExpression(value.expression);
          const object = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
            ? callee.expression : undefined;
          const name = ts.isPropertyAccessExpression(callee) ? callee.name.text :
            ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)
              ? callee.argumentExpression.text : undefined;
          if (name === "get" && keys.length === 0 && !table) {
            const signature = checker.getResolvedSignature(value)?.getDeclaration();
            const origin = containsWasmAPI && object !== undefined
              ? collect(object, [], depth + 1, false, true, stable) : undefined;
            if (origin !== undefined || (signature !== undefined && apiOwner(signature) === "Table")) {
              const slot = value.arguments?.[0];
              const slotType = slot === undefined ? undefined : checker.getTypeAtLocation(slot);
              const choices = slotType === undefined ? [] : slotType.isUnion() ? slotType.types : [slotType];
              const slots = choices.flatMap((choice) => choice.isNumberLiteral() &&
                Number.isSafeInteger(choice.value) && choice.value >= 0 ? [choice.value] : []);
              return { ...origin, kind: "table", ...(slots.length > 0 && slots.length === choices.length &&
                slots.length <= maxValues ? { slots } : {}) };
            }
          }
          if (!containsWasmAPI) return undefined;
          if (name === "instantiate" || name === "instantiateStreaming" || name === "Instance" || name === "Table") {
            const signature = checker.getResolvedSignature(value)?.getDeclaration();
            const owner = signature === undefined ? undefined : apiOwner(signature);
            if (ts.isNewExpression(value) && table && keys.length === 0 && owner === "Table") return { kind: "table" };
            if (keys.length >= 2 && keys.at(-2) === "exports" &&
                ((owner === "Instance" && ts.isNewExpression(value) && keys.length === 2) ||
                (owner === "" && awaited && (name === "instantiate" || name === "instantiateStreaming") &&
                  (keys.length === 2 || (keys.length === 3 && keys[0] === "instance"))))) {
              const arg = value.arguments?.[0];
              const embeddedModule = arg && readEmbedded(checker, arg);
              const workspaceModule = arg && !embeddedModule && stable && read && name !== "instantiateStreaming" &&
                object && isWasmGlobal(checker, object) ? readWorkspaceBinary(checker, arg, keys.length === 2, read) : undefined;
              const module = embeddedModule ?? (workspaceModule &&
                staticallySuppliesImports(checker, value.arguments?.[1], workspaceModule.metadata)
                ? workspaceModule : undefined);
              return { kind: table ? "table" : "export", exportName: keys.at(-1)!, ...(module ? { module } : {}) };
            }
          }
          if (!ts.isCallExpression(value)) return undefined;
          const factory = factoryOf(checker, callee);
          if (factory === undefined || factory.getSourceFile() !== source || active.has(factory) ||
              (!awaited && ts.canHaveModifiers(factory) &&
                ts.getModifiers(factory)?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword))) return undefined;
          active.add(factory);
          try {
            for (const returned of returnValues(factory)) {
              const match = follow(returned);
              if (match !== undefined) return match;
            }
          } finally {
            active.delete(factory);
          }
          return undefined;
        }
        if (!containsWasmAPI) return undefined;
        if (ts.isAwaitExpression(value)) return collect(value.expression, keys, depth + 1, true, table, stable);
        if (ts.isConditionalExpression(value)) return follow(value.whenTrue) ?? follow(value.whenFalse);
        if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.EqualsToken) return follow(value.right);
        if (ts.isPropertyAccessExpression(value)) {
          return collect(value.expression, [value.name.text, ...keys], depth + 1, awaited, table, stable);
        }
        if (ts.isElementAccessExpression(value) && ts.isStringLiteralLike(value.argumentExpression)) {
          return collect(value.expression, [value.argumentExpression.text, ...keys], depth + 1, awaited, table, stable);
        }
        if (!ts.isIdentifier(value)) return undefined;
        const symbol = bindingAt(checker, value);
        const declaration = symbol?.valueDeclaration;
        if (symbol === undefined || declaration === undefined || declaration.getSourceFile() !== source) return undefined;
        if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
          const match = collect(declaration.initializer, keys, depth + 1, awaited, table,
            stable && isolatedBinding(checker, value, declaration));
          if (match !== undefined) return match;
        }
        if (ts.isBindingElement(declaration) && !declaration.initializer && !declaration.dotDotDotToken &&
            ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent)) {
          const binding = declaration.parent.parent;
          const property = declaration.propertyName ?? declaration.name;
          if (binding.initializer && declaration.parent.elements.length === 1 && isolatedBinding(checker, value, binding) &&
              (ts.isIdentifier(property) || ts.isStringLiteralLike(property))) {
            const match = collect(binding.initializer, [property.text, ...keys], depth + 1, awaited, table, stable);
            if (match !== undefined) return match;
          }
        }
        if (ts.isParameter(declaration)) {
          const factory = declaration.parent;
          if (ts.isFunctionDeclaration(factory) || ts.isArrowFunction(factory) || ts.isFunctionExpression(factory)) {
            let incoming = callers.get(factory);
            if (incoming === undefined) {
              incoming = directCalls(checker, factory) ?? null;
              callers.set(factory, incoming);
            }
            const position = factory.parameters.indexOf(declaration);
            for (const call of incoming?.calls ?? []) {
              const argument = call.arguments[position];
              const match = argument === undefined ? undefined : follow(argument);
              if (match !== undefined) return match;
            }
          }
        }
        for (const assigned of forBinding(checker, source, symbol)) {
          const match = follow(assigned);
          if (match !== undefined) return match;
        }
        return undefined;
      } finally {
        active.delete(value);
      }
    };
    return collect(site, [], 0);
  };
}

export function createLocalArrayCallResolver(): (
  checker: ts.TypeChecker, access: ts.ElementAccessExpression
) => CallableValues | undefined {
  const arrays = new WeakMap<ts.Symbol, ArrayValues | null>();
  const returns = new WeakMap<Factory, ReturnType<typeof factoryReturns>>();
  return (checker, access) => {
    const index = checker.getTypeAtLocation(access.argumentExpression);
    const indexTypes = index.isUnion() ? index.types : [index];
    if (indexTypes.length > maxValues ||
        indexTypes.some((type) => !(type.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)))) return undefined;
    const receiver = unwrapCallExpression(access.expression);
    let array: ArrayValues | null | undefined;
    if (ts.isIdentifier(receiver)) {
      const symbol = checker.getSymbolAtLocation(receiver);
      if (symbol === undefined) return undefined;
      array = arrays.get(symbol);
      if (array === undefined) {
        const initializer = constInitializer(symbol);
        const initial = initializer === undefined ? undefined : literalValues(unwrapCallExpression(initializer));
        array = (initial === undefined ? undefined : localArray(checker, symbol, initial)) ?? null;
        arrays.set(symbol, array);
      }
    } else {
      const initial = literalValues(receiver);
      if (initial !== undefined) array = { initial, appended: [] };
    }
    if (array == null) return undefined;

    const slots = indexTypes.filter((type) => type.isNumberLiteral()).map((type) => type.value);
    const finite = slots.length === indexTypes.length;
    const knownSlots = finite ? slots.map((slot) => array.initial[slot]) : array.initial;
    const allSlotsKnown = finite && knownSlots.every((value) => value !== undefined);
    const values = knownSlots.filter((value) => value !== undefined);
    if (!allSlotsKnown) values.push(...array.appended);

    const declarations = new Set<ts.Declaration>();
    const active = new Set<ts.Node>();
    let remaining = maxNodes;
    const collect = (expression: ts.Expression, depth: number): boolean => {
      const value = unwrapCallExpression(expression);
      if (--remaining < 0 || depth >= maxDepth || declarations.size >= maxValues || active.has(value)) return false;
      active.add(value);
      try {
        if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
          declarations.add(value);
          return true;
        }
        if (ts.isIdentifier(value)) {
          const symbol = checker.getSymbolAtLocation(value);
          const declaration = symbol?.valueDeclaration;
          if (declaration !== undefined && ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) {
            declarations.add(declaration);
            return true;
          }
          const initializer = constInitializer(symbol);
          return initializer !== undefined && collect(initializer, depth + 1);
        }
        if (ts.isConditionalExpression(value)) {
          const whenTrue = collect(value.whenTrue, depth + 1);
          return collect(value.whenFalse, depth + 1) && whenTrue;
        }
        if (!ts.isCallExpression(value)) return false;
        const factory = callFactory(checker, value.expression);
        if (factory === undefined || active.has(factory)) return false;
        active.add(factory);
        let result = returns.get(factory);
        if (result === undefined) {
          result = factoryReturns(factory);
          returns.set(factory, result);
        }
        let complete = result.complete && !ts.isMethodDeclaration(factory);
        for (const returned of result.values) complete = collect(returned, depth + 1) && complete;
        active.delete(factory);
        return complete;
      } finally {
        active.delete(value);
      }
    };
    let complete = allSlotsKnown;
    for (const value of values) complete = collect(value, 0) && complete;
    return declarations.size === 0 ? undefined : { declarations: [...declarations], complete };
  };
}
