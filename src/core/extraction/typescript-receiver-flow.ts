import ts from "typescript";
import { assigned, bindingAt, constInitializer, directCalls, factoryReturns, localObjectReads, returnedInstanceMethod, visitBounded } from "./typescript-callable-values.js";

type Factory = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
const callable = (node: ts.Node): node is Factory =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);

function peel(value: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value) || ts.isSatisfiesExpression(value))
    value = value.expression;
  return value;
}

// Trace a member through a bounded, closed set of *source* inputs. Type-only
// signatures, spread arguments, escapes and unknown branches leave the site open.
export function createReceiverFlow() {
  const sources = new WeakMap<ts.ParameterDeclaration, readonly ts.Expression[] | null>();
  const callers = new WeakMap<Factory, ReturnType<typeof directCalls> | null>();
  const returns = new WeakMap<Factory, ReturnType<typeof factoryReturns>>();
  let remaining = 120_000;
  function inputs(checker: ts.TypeChecker, parameter: ts.ParameterDeclaration): readonly ts.Expression[] | undefined {
    if (sources.has(parameter)) return sources.get(parameter) ?? undefined;
    sources.set(parameter, null);
    const fn = parameter.parent;
    if (!callable(fn) || !fn.body || !ts.isIdentifier(parameter.name) || parameter.dotDotDotToken ||
      parameter.initializer || !ts.isExternalModule(fn.getSourceFile())) return;
    const pos = fn.parameters.indexOf(parameter);
    if (pos < 0 || fn.parameters[0]?.name.getText() === "this") return;
    const sym = bindingAt(checker, parameter.name);
    if (!sym || !visitBounded(fn.body, node => {
      if (ts.isIdentifier(node) && bindingAt(checker,node) === sym && assigned(node)) return "stop";
    }, 16_000)) return;
    let sites: readonly ts.CallExpression[];
    if (ts.isCallExpression(fn.parent) && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
      // Inline callback passed directly to a local helper. Only direct calls
      // through its formal parameter are admitted. Passing it on is an escape.
      const invocation = fn.parent;
      const slot = invocation.arguments.indexOf(fn);
      const callee = peel(invocation.expression);
      if (slot < 0 || !ts.isIdentifier(callee) || invocation.arguments.some(ts.isSpreadElement)) return;
      const symbol = bindingAt(checker,callee);
      if (symbol?.declarations?.length !== 1) return;
      const decl = symbol.valueDeclaration;
      const helper = decl && ts.isFunctionDeclaration(decl) ? decl : constInitializer(symbol);
      if (!helper || !callable(helper) || !helper.body || helper.getSourceFile() !== fn.getSourceFile() ||
          helper.parameters[0]?.name.getText() === "this" || (ts.isFunctionExpression(fn) && fn.name)) return;
      const cb = helper.parameters[slot];
      if (!cb || !ts.isIdentifier(cb.name) || cb.dotDotDotToken || cb.initializer) return;
      const callback = bindingAt(checker,cb.name);
      const found: ts.CallExpression[] = [];
      if (!callback || !visitBounded(helper.body,node => {
        if (!ts.isIdentifier(node)) return;
        if (node.text === "arguments" || node.text === "eval") return "stop";
        if (node.text !== cb.name.getText() || bindingAt(checker,node) !== callback) return;
        const parent = node.parent;
        if (!ts.isCallExpression(parent) || parent.expression !== node || found.length >= 16) return "stop";
        found.push(parent);
      }, 16_000)) return;
      sites = found;
    } else {
      if (!callers.has(fn)) callers.set(fn, directCalls(checker,fn) ?? null);
      const refs = callers.get(fn);
      if (!refs?.complete) return;
      sites = refs.calls;
    }
    if (!sites.length || sites.length > 16) return;
    const values: ts.Expression[] = [];
    for (const site of sites) {
      const arg = site.arguments[pos];
      if (!arg || site.arguments.some(ts.isSpreadElement)) return;
      values.push(arg);
    }
    sources.set(parameter, values);
    return values;
  }

  const stableClasses = new WeakMap<ts.Symbol, boolean>();
  function verifiedMethod(checker: ts.TypeChecker, value: ts.NewExpression, key: string) {
    return returnedInstanceMethod(checker, value, key, (symbol, scope) => {
      const cls = symbol.valueDeclaration;
      if (!cls || !ts.isClassDeclaration(cls) || !cls.name || cls.getSourceFile() !== value.getSourceFile() ||
          cls.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) return false;
      const cached = stableClasses.get(symbol);
      if (cached !== undefined) return cached;
      const safe = visitBounded(scope, node => {
        if (!ts.isIdentifier(node) || node === cls.name || node.text !== symbol.name ||
            bindingAt(checker,node) !== symbol) return;
        const use = node.parent;
        if ((ts.isNewExpression(use) && use.expression === node) || ts.isTypeReferenceNode(use) ||
            ts.isTypeQueryNode(use)) return;
        // An alias, a prototype access, or a constructor value escaping this scope
        // prevents this fallback from proving which implementation is invoked.
        return "stop";
      }, 80_000);
      stableClasses.set(symbol,safe);
      return safe;
    });
  }

  // Check the creating expression before accepting a method declaration.
  // A structural interface or a union of possible classes cannot identify a factory.
  function constructed(checker: ts.TypeChecker, raw: ts.Expression, method: ts.MethodDeclaration,
    depth = 0): boolean {
    if (depth >= 6 || --remaining < 0) return false;
    const value = peel(raw);
    if (ts.isNewExpression(value))
      return !!method.name && ts.isIdentifier(method.name) && verifiedMethod(checker,value,method.name.text) === method;
    if (ts.isIdentifier(value)) {
      const binding = bindingAt(checker,value);
      const init = constInitializer(binding);
      const decl = binding?.valueDeclaration;
      return !!init && !!binding && !!decl && ts.isVariableDeclaration(decl) &&
        localObjectReads(checker,binding,decl,method.name.getText(),
          ts.isReturnStatement(value.parent) ? value : undefined) && constructed(checker,init,method,depth+1);
    }
    if (!ts.isCallExpression(value) || !ts.isIdentifier(value.expression)) return false;
    const binding = bindingAt(checker,value.expression);
    const decl = binding?.valueDeclaration;
    const fn = decl && ts.isFunctionDeclaration(decl) ? decl : constInitializer(binding);
    if (!fn || !callable(fn) || !fn.body || fn.asteriskToken ||
      fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
    if (!returns.has(fn)) returns.set(fn, factoryReturns(fn));
    const result = returns.get(fn)!;
    return result.complete && result.values.length > 0 &&
      result.values.every(v => constructed(checker,v,method,depth+1));
  }

  return (checker: ts.TypeChecker, receiver: ts.Expression, key: string): readonly ts.Declaration[] | undefined => {
    if (remaining <= 0 || key === "__proto__" || key === "constructor") return;
    const active = new Set<ts.Node>();
    const declarations = new Set<ts.Declaration>();
    let budget = 64;
    function trace(raw: ts.Expression, awaited = false, transported = false): boolean {
      const value = peel(raw);
      if (--budget < 0 || --remaining < 0 || active.has(value) || ts.isAsExpression(value) ||
          ts.isTypeAssertionExpression(value)) return false;
      active.add(value);
      try {
        if (ts.isConditionalExpression(value))
          return trace(value.whenTrue, awaited, transported) && trace(value.whenFalse, awaited, transported);
        if (ts.isAwaitExpression(value)) return trace(value.expression, true, transported);
        if (ts.isIdentifier(value)) {
          const binding = bindingAt(checker,value);
          const decl = binding?.valueDeclaration;
          if (!decl || binding?.declarations?.length !== 1) return false;
          if (ts.isParameter(decl)) {
            const values = inputs(checker,decl);
            return !!values && values.every(v => trace(v,awaited,true));
          }
          const init = constInitializer(binding);
          if (init) return trace(init,awaited,transported);
        }
        if (ts.isObjectLiteralExpression(value) && transported && !awaited) {
          if (value.properties.some(p => ts.isSpreadAssignment(p) || !p.name || ts.isComputedPropertyName(p.name))) return false;
          const matches = value.properties.filter(p => p.name &&
            (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
          const prop = matches[0];
          if (matches.length !== 1 || !prop) return false;
          if (ts.isMethodDeclaration(prop) && prop.body) { declarations.add(prop); return true; }
          if (ts.isShorthandPropertyAssignment(prop) && !prop.objectAssignmentInitializer) {
            const sym = bindingAt(checker,prop.name);
            const decl = sym?.valueDeclaration;
            const impl = decl && ts.isFunctionDeclaration(decl) ? decl : constInitializer(sym);
            if (!impl || !callable(impl) || !impl.body || sym?.declarations?.length !== 1) return false;
            declarations.add(impl);
            return true;
          }
          if (!ts.isPropertyAssignment(prop)) return false;
          const impl = peel(prop.initializer);
          if (ts.isIdentifier(impl)) {
            const binding = bindingAt(checker,impl);
            const init = constInitializer(binding);
            if (!init || !callable(init) || !init.body || init.getSourceFile()!==value.getSourceFile()) return false;
            declarations.add(init);
            return true;
          }
          if (!ts.isArrowFunction(impl) && !ts.isFunctionExpression(impl)) return false;
          declarations.add(impl);
          return true;
        }
        if (ts.isCallExpression(value)) {
          const id = peel(value.expression);
          let binding = ts.isIdentifier(id) ? bindingAt(checker,id) :
            ts.isPropertyAccessExpression(id) ? checker.getSymbolAtLocation(id.name) : undefined;
          if (binding && binding.flags & ts.SymbolFlags.Alias) binding = checker.getAliasedSymbol(binding);
          const decl = binding?.valueDeclaration;
          const fn = decl && (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) ? decl : constInitializer(binding);
          const exact = ts.isIdentifier(id) || (ts.isPropertyAccessExpression(id) && ts.isIdentifier(id.expression) &&
            (bindingAt(checker,id.expression)?.declarations?.some(ts.isNamespaceImport) ||
              (decl && ts.isMethodDeclaration(decl) && ts.isClassDeclaration(decl.parent) &&
                !decl.parent.heritageClauses?.some(h=>h.token===ts.SyntaxKind.ExtendsKeyword) && constructed(checker,id.expression,decl))));
          if (exact && binding?.declarations?.length === 1 && fn && callable(fn) && fn.body && !fn.asteriskToken &&
              !fn.getSourceFile().isDeclarationFile && !value.arguments.some(ts.isSpreadElement)) {
            const asyncFn = fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
            if (asyncFn && !awaited) return false;
            if (!returns.has(fn)) returns.set(fn, factoryReturns(fn));
            const result = returns.get(fn)!;
            return result.complete && result.values.length > 0 && result.values.every(v => trace(v,awaited && !asyncFn,true));
          }
        }
        if (!transported) return false;
        const rawType = checker.getTypeAtLocation(value);
        const type = awaited ? checker.getAwaitedType(rawType) : rawType;
        if (!type || type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) return false;
        const variants = type.isUnion() ? type.types : [type];
        return variants.length <= 8 && variants.every(variant => {
          const prop = checker.getPropertyOfType(variant,key);
          if (!prop || prop.flags & ts.SymbolFlags.Optional) return false;
          const member = checker.getTypeOfSymbolAtLocation(prop,value);
          const signatures = checker.getSignaturesOfType(member,ts.SignatureKind.Call);
          return signatures.length > 0 && signatures.length <= 16 && signatures.every(signature => {
            const decl = signature.getDeclaration();
            if (!decl || (!decl.getSourceFile().isDeclarationFile &&
              (!ts.isNewExpression(value) || verifiedMethod(checker,value,key) !== decl))) return false;
            declarations.add(decl);
            return true;
          });
        });
      } finally { active.delete(value); }
    }
    if (!trace(receiver) || !declarations.size || declarations.size > 16) return;
    const found = [...declarations];
    // Distinct built-ins can share a runtime entity but represent different methods.
    if (found.length > 1 && found.some(decl => decl.parent !== found[0]!.parent)) return;
    return found;
  };
}
