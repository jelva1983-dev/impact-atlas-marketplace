import ts from "typescript";
import { assigned, bindingAt, unwrapCallExpression as unwrap, visitBounded } from "./typescript-callable-values.js";

type SymbolDeclaration = ts.VariableDeclaration & { name: ts.Identifier };
type ClassMethod = ts.MethodDeclaration & { parent: ts.ClassLikeDeclaration; name: ts.ComputedPropertyName };
type IsNativeSymbol = (identifier: ts.Identifier) => boolean;

export function lexicalSymbolDeclaration(
  checker: ts.TypeChecker, expression: ts.Expression, isNativeSymbol: IsNativeSymbol
): SymbolDeclaration | undefined {
  if (!ts.isIdentifier(expression)) return undefined;
  const symbol = checker.getSymbolAtLocation(expression);
  const declaration = symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
  if (!declaration || !ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) ||
      !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
      declaration.getSourceFile() !== expression.getSourceFile()) return undefined;
  const value = declaration.initializer;
  if (!value || !ts.isCallExpression(value) || value.questionDotToken || !ts.isIdentifier(value.expression) ||
      value.expression.text !== "Symbol" || !isNativeSymbol(value.expression) || value.arguments.length > 1 ||
      (value.arguments[0] && !ts.isStringLiteralLike(value.arguments[0]))) return undefined;
  if (expression !== declaration.name && value.end > expression.getStart()) return undefined;
  return declaration as SymbolDeclaration;
}

function classMemberWithThis(expression: ts.Expression): ts.ClassElement | undefined {
  for (let current: ts.Node = expression.parent; !ts.isSourceFile(current); current = current.parent) {
    if (!ts.isFunctionLike(current) && !ts.isPropertyDeclaration(current) && !ts.isClassStaticBlockDeclaration(current)) continue;
    if (ts.isArrowFunction(current)) continue;
    return ts.isClassLike(current.parent) ? current as ts.ClassElement : undefined;
  }
  return undefined;
}

function isStatic(member: ts.ClassElement): boolean {
  return ts.isClassStaticBlockDeclaration(member) || (ts.canHaveModifiers(member) &&
    ts.getModifiers(member)?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword) === true);
}

function localClassValue(checker: ts.TypeChecker, value: ts.Expression): ts.ClassLikeDeclaration | undefined {
  let current = unwrap(value);
  for (let depth = 0; depth < 8 && ts.isIdentifier(current); depth += 1) {
    const declaration = checker.getSymbolAtLocation(current)?.valueDeclaration;
    if (declaration && ts.isClassLike(declaration)) return declaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
        !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)) return undefined;
    current = unwrap(declaration.initializer);
    if (ts.isClassExpression(current)) return current;
  }
  return undefined;
}

function executionFrame(node: ts.Node): ts.Node {
  for (let current = node; !ts.isSourceFile(current); current = current.parent) {
    if (ts.isFunctionLike(current) || ts.isClassStaticBlockDeclaration(current)) return current;
  }
  return node.getSourceFile();
}

function constantReceiver(
  checker: ts.TypeChecker, expression: ts.Expression, stable?: (declaration: ts.VariableDeclaration) => boolean
): ts.Expression | undefined {
  let current = unwrap(expression);
  for (let depth = 0; depth < 8; depth += 1) {
    if (!ts.isIdentifier(current)) return current;
    const symbol = checker.getSymbolAtLocation(current);
    const declaration = symbol?.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration)) return current;
    if (symbol?.declarations?.length !== 1 || !declaration.initializer ||
        !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
        declaration.initializer.end > current.getStart()) return undefined;
    if (stable && (executionFrame(current) !== executionFrame(declaration) || !stable(declaration))) return undefined;
    current = unwrap(declaration.initializer);
  }
  return undefined;
}

function constantPropertyName(checker: ts.TypeChecker, node: ts.PropertyAccessExpression | ts.ElementAccessExpression) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const key = constantReceiver(checker, node.argumentExpression);
  return key && ts.isStringLiteralLike(key) ? key.text : undefined;
}

function baseClass(checker: ts.TypeChecker, owner: ts.ClassLikeDeclaration): ts.ClassLikeDeclaration | null | undefined {
  const base = owner.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
  return base === undefined ? null : localClassValue(checker, base);
}

function inheritsFrom(checker: ts.TypeChecker, child: ts.ClassLikeDeclaration, parent: ts.ClassLikeDeclaration): boolean | undefined {
  let current = child;
  for (let depth = 0; depth < 24; depth += 1) {
    if (current === parent) return true;
    const parentClass = baseClass(checker, current);
    if (parentClass === null) return false;
    if (!parentClass) return undefined;
    current = parentClass;
  }
  return undefined;
}

interface KeyUse {
  readonly declaration: SymbolDeclaration;
  readonly methods: ClassMethod[];
  escapedOrWritten: boolean;
}

interface SymbolMemberScope {
  readonly keys: ReadonlyMap<SymbolDeclaration, KeyUse>;
  readonly classes: ReadonlySet<ts.ClassLikeDeclaration>;
  readonly exposedPrototypes: ReadonlySet<ts.ClassLikeDeclaration>;
  readonly detachedMethods: ReadonlySet<ts.Declaration>;
  readonly exportedClasses: ReadonlySet<ts.ClassLikeDeclaration>;
}

function isSymbolWrite(access: ts.ElementAccessExpression): boolean {
  if (assigned(access)) return true;
  let target: ts.Expression = access;
  while (ts.isParenthesizedExpression(target.parent) || ts.isAsExpression(target.parent) ||
      ts.isNonNullExpression(target.parent) || ts.isTypeAssertionExpression(target.parent)) target = target.parent;
  return ts.isDeleteExpression(target.parent);
}

function nativeBuiltinCall(call: ts.CallExpression, builtin: string, member: string, isNative: IsNativeSymbol): boolean {
  const callee = unwrap(call.expression);
  return ts.isPropertyAccessExpression(callee) && callee.name.text === member && ts.isIdentifier(callee.expression) &&
    callee.expression.text === builtin && isNative(callee.expression);
}

function plainPrototypeProperty(name: string): boolean {
  return name !== "__proto__" && name !== "constructor" && name !== "prototype";
}

function localPrototypeUse(prototype: ts.Expression, isNative: IsNativeSymbol): boolean {
  const usage = prototype.parent;
  if (ts.isCallExpression(usage) && usage.arguments[0] === prototype) {
    if (usage.arguments.length === 1 && nativeBuiltinCall(usage, "Object", "create", isNative)) return true;
    const key = usage.arguments[1];
    return usage.arguments.length === 2 && !!key && ts.isStringLiteralLike(key) && plainPrototypeProperty(key.text) &&
      nativeBuiltinCall(usage, "Object", "getOwnPropertyDescriptor", isNative);
  }
  if (ts.isPropertyAccessExpression(usage) && usage.expression === prototype && usage.name.text === "constructor" &&
      ts.isCallExpression(usage.parent) && usage.parent.arguments.length === 2 && usage.parent.arguments[0] === usage &&
      nativeBuiltinCall(usage.parent, "Reflect", "construct", isNative)) return true;
  const property = ts.isPropertyAccessExpression(usage) && usage.expression === prototype ? usage.name.text :
    ts.isElementAccessExpression(usage) && usage.expression === prototype && ts.isStringLiteralLike(usage.argumentExpression)
      ? usage.argumentExpression.text : undefined;
  if (property === undefined || !plainPrototypeProperty(property)) return false;
  const memberUse = usage.parent;
  return !(ts.isCallExpression(memberUse) && unwrap(memberUse.expression) === usage) &&
    !(ts.isTaggedTemplateExpression(memberUse) && memberUse.tag === usage);
}

function leavesPrototypeIntact(checker: ts.TypeChecker, expression: ts.Expression, isNative: IsNativeSymbol): boolean {
  if (localPrototypeUse(expression, isNative)) return true;
  const usage = expression.parent;
  if (!ts.isVariableDeclaration(usage) || !ts.isIdentifier(usage.name) ||
      !ts.isVariableDeclarationList(usage.parent) || !(usage.parent.flags & ts.NodeFlags.Const) ||
      !ts.isVariableStatement(usage.parent.parent)) return false;
  const name = usage.name;
  const prototype = checker.getSymbolAtLocation(name);
  if (!prototype) return false;
  return visitBounded(usage.parent.parent.parent, node => {
    if (!ts.isIdentifier(node) || node === name || node.text !== name.text) return;
    const access = node.parent;
    const binding = ts.isShorthandPropertyAssignment(access)
      ? checker.getShorthandAssignmentValueSymbol(access) : checker.getSymbolAtLocation(node);
    if (binding !== prototype) return;
    if (!localPrototypeUse(node, isNative)) return "stop";
  }, 10_000);
}

function reflectedClass(checker: ts.TypeChecker, call: ts.CallExpression, isNative: IsNativeSymbol): ts.ClassLikeDeclaration | null | undefined {
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression) ||
      !["Reflect", "Object"].includes(callee.expression.text) ||
      !["getPrototypeOf", "setPrototypeOf"].includes(callee.name.text) || !isNative(callee.expression)) return undefined;
  if (callee.name.text === "getPrototypeOf" && leavesPrototypeIntact(checker, call, isNative)) return undefined;
  const actual = call.arguments[0] && unwrap(call.arguments[0]);
  if (!actual) return undefined;
  const declaration = checker.getTypeAtLocation(actual).getSymbol()?.valueDeclaration;
  if (declaration && ts.isClassLike(declaration)) return declaration;
  if (callee.name.text === "setPrototypeOf") return null;
  return undefined;
}

export function createUniqueSymbolMethodResolver(isNativeBuiltin: (checker: ts.TypeChecker, identifier: ts.Identifier) => boolean) {
  const bySource = new WeakMap<ts.SourceFile, SymbolMemberScope | null>();
  const stableBindings = new WeakMap<ts.Symbol, boolean>();
  const stableClasses = new WeakMap<ts.ClassLikeDeclaration, boolean>();
  function stableReceiverBinding(checker: ts.TypeChecker, declaration: ts.VariableDeclaration | ts.ClassDeclaration, depth = 0): boolean {
    const name = declaration.name;
    if (!name || !ts.isIdentifier(name) || depth >= 8) return false;
    const symbol = checker.getSymbolAtLocation(name);
    if (!symbol || symbol.declarations?.length !== 1) return false;
    const cached = stableBindings.get(symbol);
    if (cached !== undefined) return cached;
    const scope = ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
      ts.isVariableStatement(declaration.parent.parent) ? declaration.parent.parent.parent : declaration.parent;
    const stable = visitBounded(scope, node => {
      if (!ts.isIdentifier(node) || node === name || node.text !== name.text || bindingAt(checker, node) !== symbol ||
          ts.isPartOfTypeNode(node)) return;
      if (assigned(node)) return "stop";
      const use = node.parent;
      if ((ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) && use.expression === node) {
        const key = constantPropertyName(checker, use);
        if (key === "__proto__" || key === "constructor") return "stop";
        if (key === "prototype" && !leavesPrototypeIntact(checker, use, id => isNativeBuiltin(checker, id))) return "stop";
        if (ts.isElementAccessExpression(use) && key === undefined && isSymbolWrite(use)) return "stop";
        return;
      }
      if ((ts.isNewExpression(use) || ts.isExpressionWithTypeArguments(use)) && use.expression === node) return;
      if (ts.isVariableDeclaration(use) && use.initializer === node && ts.isVariableDeclarationList(use.parent) &&
          (use.parent.flags & ts.NodeFlags.Const) && stableReceiverBinding(checker, use, depth + 1)) return;
      return "stop";
    }, 550_000);
    stableBindings.set(symbol, stable);
    return stable;
  }

  function stableClassReceiver(checker: ts.TypeChecker, owner: ts.ClassLikeDeclaration): boolean {
    const cached = stableClasses.get(owner);
    if (cached !== undefined) return cached;
    const stable = !owner.members.some(member => ts.canHaveDecorators(member) && ts.getDecorators(member)?.length) &&
      !(ts.canHaveDecorators(owner) && ts.getDecorators(owner)?.length) && visitBounded(owner, node => {
        if (node !== owner && ts.isClassLike(node)) return "skip";
        if (node.kind !== ts.SyntaxKind.ThisKeyword && node.kind !== ts.SyntaxKind.SuperKeyword) return;
        if (classMemberWithThis(node as ts.Expression)?.parent !== owner) return;
        const use = node.parent;
        if (node.kind === ts.SyntaxKind.SuperKeyword && ts.isCallExpression(use) && use.expression === node) return;
        if ((ts.isPropertyAccessExpression(use) || ts.isElementAccessExpression(use)) && use.expression === node) {
          const key = constantPropertyName(checker, use);
          if (key === "constructor" || key === "__proto__" || (ts.isElementAccessExpression(use) && isSymbolWrite(use))) return "stop";
          if (key === "prototype" && !leavesPrototypeIntact(checker, use, id => isNativeBuiltin(checker, id))) return "stop";
          return;
        }
        if (ts.isVariableDeclaration(use) && use.initializer === node && ts.isVariableDeclarationList(use.parent) &&
            (use.parent.flags & ts.NodeFlags.Const) && stableReceiverBinding(checker, use)) return;
        return "stop";
      }, 550_000);
    stableClasses.set(owner, stable);
    return stable;
  }

  function fixedClass(checker: ts.TypeChecker, expression: ts.Expression): ts.ClassLikeDeclaration | undefined {
    const value = constantReceiver(checker, expression, declaration => stableReceiverBinding(checker, declaration));
    if (!value) return undefined;
    if (ts.isClassExpression(value)) return value;
    if (!ts.isIdentifier(value)) return undefined;
    const symbol = checker.getSymbolAtLocation(value);
    const declaration = symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
    if (!symbol || !declaration || !ts.isClassDeclaration(declaration) || declaration.end > value.getStart()) return undefined;
    return stableReceiverBinding(checker, declaration) ? declaration : undefined;
  }
  function exactMethod(checker: ts.TypeChecker, receiver: ts.Expression, methods: readonly ClassMethod[], key: KeyUse) {
    const constructed = ts.isNewExpression(receiver);
    const owner = fixedClass(checker, constructed ? receiver.expression : receiver);
    if (!owner) return undefined;
    let current = owner;
    let target: ClassMethod | undefined;
    for (let depth = 0; depth < 24; depth += 1) {
      if (!stableClassReceiver(checker, current)) return undefined;
      if (constructed && current.members.some(member => ts.isConstructorDeclaration(member) && member.body &&
          !visitBounded(member.body, node => {
            if (ts.isFunctionLike(node) || ts.isClassLike(node)) return "skip";
            if (ts.isReturnStatement(node) && node.expression) return "stop";
          }))) return undefined;
      const matches = methods.filter(method => method.parent === current && isStatic(method) !== constructed);
      if (matches.length > 1) return undefined;
      target ??= matches[0];
      const parent = current.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
      if (!parent) return target && { owner, target };
      const base = fixedClass(checker, parent);
      if (!base || base.getSourceFile() !== key.declaration.getSourceFile()) return undefined;
      current = base;
    }
    return undefined;
  }
  function inspect(checker: ts.TypeChecker, source: ts.SourceFile): SymbolMemberScope | null {
    const isNative = (identifier: ts.Identifier) => isNativeBuiltin(checker, identifier);
    const names = new Set<string>();
    const receiverMethods = new Set<ts.Declaration>();
    const receiverMethodNames = new Set<string>();
    const classes = new Set<ts.ClassLikeDeclaration>();
    const declarations = new Map<SymbolDeclaration, KeyUse>();
    const pending: ts.Node[] = [source];
    let remaining = 550_000;
    while (pending.length && remaining > 0) {
      remaining -= 1;
      const node = pending.pop()!;
      ts.forEachChild(node, child => { pending.push(child); });
      if (ts.isClassLike(node)) classes.add(node);
      if (ts.isCallExpression(node) && ts.isElementAccessExpression(node.expression)) {
        const receiver = constantReceiver(checker, node.expression.expression);
        const method = receiver?.kind === ts.SyntaxKind.ThisKeyword ? classMemberWithThis(receiver) : undefined;
        if (method && method.name && ts.isIdentifier(method.name)) {
          receiverMethods.add(method);
          receiverMethodNames.add(method.name.text);
        }
      }
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer || !ts.isCallExpression(node.initializer) ||
          !ts.isIdentifier(node.initializer.expression) || node.initializer.expression.text !== "Symbol") continue;
      const declaration = lexicalSymbolDeclaration(checker, node.name, isNative);
      if (!declaration) continue;
      names.add(declaration.name.text);
      const statement = declaration.parent.parent;
      const escapedOrWritten = ts.isVariableStatement(statement) &&
        statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
      declarations.set(declaration, { declaration, methods: [], escapedOrWritten });
    }
    if (pending.length) return null;
    const exposedPrototypes = new Set<ts.ClassLikeDeclaration>();
    const detachedMethods = new Set<ts.Declaration>();
    const exportedClasses = new Set<ts.ClassLikeDeclaration>();
    const moduleSymbol = checker.getSymbolAtLocation(source);
    for (const exported of moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []) {
      const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      const declaration = symbol.valueDeclaration;
      const owner = declaration && ts.isClassLike(declaration) ? declaration :
        declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)
          ? localClassValue(checker, declaration.name) : undefined;
      if (owner) exportedClasses.add(owner);
    }
    const detached = (receiver: ts.Expression, name: string) => {
      const declaration = checker.getPropertyOfType(checker.getTypeAtLocation(receiver), name)?.valueDeclaration;
      if (declaration && receiverMethods.has(declaration)) detachedMethods.add(declaration);
    };
    pending.push(source);
    remaining = 550_000;
    while (pending.length && remaining > 0) {
      remaining -= 1;
      const node = pending.pop()!;
      ts.forEachChild(node, child => { pending.push(child); });
      if (ts.isCallExpression(node)) {
        const owner = reflectedClass(checker, node, isNative);
        if (owner === null) return null;
        if (owner) exposedPrototypes.add(owner);
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const name = constantPropertyName(checker, node);
        if (name === "prototype" && !leavesPrototypeIntact(checker, node, isNative)) {
          const owner = localClassValue(checker, node.expression);
          if (owner) exposedPrototypes.add(owner);
        } else if (name && receiverMethodNames.has(name) &&
            (!ts.isCallExpression(node.parent) || node.parent.expression !== node)) {
          detached(node.expression, name);
        }
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const name = node.propertyName ?? node.name;
        const holder = node.parent.parent;
        if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && receiverMethodNames.has(name.text) &&
            (ts.isVariableDeclaration(holder) || ts.isParameter(holder)) && holder.initializer) detached(holder.initializer, name.text);
      }
      if (!ts.isIdentifier(node) || !names.has(node.text)) continue;
      const parent = node.parent;
      const symbol = ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent) :
        ts.isShorthandPropertyAssignment(parent) ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
      const use = declarations.get(symbol?.valueDeclaration as SymbolDeclaration);
      if (use === undefined || node === use.declaration.name) continue;
      if (ts.isComputedPropertyName(parent) && parent.expression === node) {
        const member = parent.parent;
        if (ts.isMethodDeclaration(member) && ts.isClassLike(member.parent)) {
          if (member.body) use.methods.push(member as ClassMethod);
        } else use.escapedOrWritten = true;
      } else if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) {
        if (isSymbolWrite(parent)) use.escapedOrWritten = true;
      } else {
        use.escapedOrWritten = true;
      }
    }
    return pending.length ? null : { keys: declarations, classes, detachedMethods, exposedPrototypes, exportedClasses };
  }

  return (checker: ts.TypeChecker, site: ts.CallExpression): readonly ClassMethod[] | undefined => {
    const isNative = (identifier: ts.Identifier) => isNativeBuiltin(checker, identifier);
    const callee = site.expression;
    if (!ts.isElementAccessExpression(callee)) return undefined;
    const key = lexicalSymbolDeclaration(checker, callee.argumentExpression, isNative);
    if (!key) return undefined;
    const receiver = constantReceiver(checker, callee.expression, declaration => stableReceiverBinding(checker, declaration));
    if (!receiver) return undefined;
    const holder = unwrap(callee.expression);
    const source = site.getSourceFile();
    let uses = bySource.get(source);
    if (uses === undefined) {
      uses = inspect(checker, source);
      bySource.set(source, uses);
    }
    if (!uses) return undefined;
    const use = uses.keys.get(key);
    if (!use || use.escapedOrWritten) return undefined;
    if (receiver.kind !== ts.SyntaxKind.ThisKeyword && receiver.kind !== ts.SyntaxKind.SuperKeyword) {
      const exact = exactMethod(checker, receiver, use.methods, use);
      if (!exact) return undefined;
      for (const prototype of [...uses.exposedPrototypes, ...uses.exportedClasses]) {
        if (inheritsFrom(checker, prototype, exact.owner) !== false ||
            inheritsFrom(checker, exact.owner, prototype) !== false) return undefined;
      }
      return [exact.target];
    }
    const owner = classMemberWithThis(receiver);
    if (!owner || !ts.isClassLike(owner.parent)) return undefined;
    const aliasedThis = receiver !== holder;
    if (aliasedThis) {
      for (const related of uses.classes) {
        if ((inheritsFrom(checker, related, owner.parent) === true || inheritsFrom(checker, owner.parent, related) === true) &&
            !stableClassReceiver(checker, related)) return undefined;
      }
    }
    const declaration = checker.getResolvedSignature(site)?.declaration;
    if (!declaration || !ts.isMethodDeclaration(declaration) || !ts.isComputedPropertyName(declaration.name) ||
        lexicalSymbolDeclaration(checker, declaration.name.expression, isNative) !== key)
      return undefined;
    const direct = use.methods.find(method => method.parent === declaration.parent && isStatic(method) === isStatic(declaration));
    if (!direct || isStatic(direct) !== isStatic(owner)) return undefined;
    if (uses?.detachedMethods.has(owner)) return undefined;
    for (const exposed of uses?.exposedPrototypes ?? []) {
      if (inheritsFrom(checker, exposed, owner.parent) !== false ||
          inheritsFrom(checker, direct.parent, exposed) !== false) return undefined;
    }
    const methods = use.methods.filter(method => isStatic(method) === isStatic(owner));
    if (new Set(methods.map(method => method.parent)).size !== methods.length) return undefined;
    const base = baseClass(checker, owner.parent);
    if (ts.isConstructorDeclaration(owner) && base !== null && !owner.body?.statements.some(statement =>
      statement.end <= receiver.getStart(source) && ts.isExpressionStatement(statement) &&
      ts.isCallExpression(statement.expression) && statement.expression.expression.kind === ts.SyntaxKind.SuperKeyword)) return undefined;
    if (receiver.kind === ts.SyntaxKind.SuperKeyword)
      return base && inheritsFrom(checker, base, direct.parent) === true ? [direct] : undefined;
    for (const exported of uses?.exportedClasses ?? []) {
      if (inheritsFrom(checker, exported, owner.parent) !== false) return undefined;
    }
    if (inheritsFrom(checker, owner.parent, direct.parent) !== true) return undefined;
    const targets = [direct];
    for (const method of methods) {
      if (method === direct) continue;
      const relationship = inheritsFrom(checker, method.parent, owner.parent);
      if (relationship === undefined) return undefined;
      if (relationship) targets.push(method);
    }
    return targets;
  };
}
