import ts from "typescript";

import { extractProfileConstraint } from "./profile-condition.js";

export type ComponentRender = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

interface CallerSource {
  readonly source: ts.SourceFile;
  readonly bindings: ReadonlySet<string>;
  readonly hasDynamicImport: boolean;
}

function literalImport(declaration: ts.VariableDeclaration): ts.StringLiteralLike | undefined {
  if (!ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const) ||
      !declaration.initializer || !ts.isAwaitExpression(declaration.initializer)) return undefined;
  const call = declaration.initializer.expression;
  if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword ||
      call.arguments.length !== 1 || !ts.isStringLiteralLike(call.arguments[0]!)) return undefined;
  return extractProfileConstraint(call) === undefined ? call.arguments[0] : undefined;
}

// Only actual value imports establish this argument path. A structural function
// type or a same-named method on an arbitrary object does not identify a caller.
export function importedValue(checker: ts.TypeChecker, name: ts.Identifier, member?: string) {
  return importedSymbolValue(checker.getSymbolAtLocation(name), member);
}

function importedSymbolValue(binding: ts.Symbol | undefined, member?: string) {
  if (binding?.declarations?.length !== 1) return undefined;
  const d = binding.declarations[0]!;
  if (ts.isImportSpecifier(d) && !d.isTypeOnly && !d.parent.parent.isTypeOnly && member === undefined)
    return { module: d.parent.parent.parent.moduleSpecifier, name: (d.propertyName ?? d.name).text };
  if (ts.isImportClause(d) && !d.isTypeOnly && member === undefined)
    return { module: d.parent.moduleSpecifier, name: "default" };
  if (ts.isNamespaceImport(d) && !d.parent.isTypeOnly && member !== undefined)
    return { module: d.parent.parent.moduleSpecifier, name: member };
  if (ts.isVariableDeclaration(d) && member !== undefined) {
    const module = literalImport(d);
    if (module) return { module, name: member };
  }
  if (ts.isBindingElement(d) && !d.dotDotDotToken && !d.initializer && member === undefined &&
      ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(d.parent.parent)) {
    const key = d.propertyName ?? d.name;
    const module = literalImport(d.parent.parent);
    if (module && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) return { module, name: key.text };
  }
  return undefined;
}

function workspaceModule(checker: ts.TypeChecker, specifier: ts.Expression) {
  const module = checker.getSymbolAtLocation(specifier);
  const file = module?.valueDeclaration;
  return module && file && ts.isSourceFile(file) && !file.isDeclarationFile ? { module, file } : undefined;
}

function valueExport(
  checker: ts.TypeChecker, specifier: ts.Expression, name: string,
  exportsByModule: Map<ts.Symbol, Map<string, ts.Symbol>>
) {
  let remaining = 64;
  const active: {module: ts.Symbol; key: string}[] = [];
  const exportsOf = (module: ts.Symbol) => {
    let exports = exportsByModule.get(module);
    if (!exports) {
      exports = new Map(checker.getExportsOfModule(module).map(symbol => [symbol.name, symbol]));
      exportsByModule.set(module, exports);
    }
    return exports;
  };
  type ModuleSource = NonNullable<ReturnType<typeof workspaceModule>>;
  const resolve = (source: ModuleSource, key: string): ts.Declaration | null | undefined => {
    // As in ESM export resolution, a repeated (module, name) contributes
    // no binding on this branch. An uninspected branch remains unknown.
    if (active.some(entry => entry.module === source.module && entry.key === key)) return null;
    if (--remaining < 0) return undefined;
    active.push({module: source.module, key});
    try {
      return resolveValue(source, key);
    } finally {
      active.pop();
    }
  };
  const resolveValue = (source: ModuleSource, key: string): ts.Declaration | null | undefined => {
    const {module, file} = source;
    const symbol = exportsOf(module).get(key);
    if (symbol?.declarations?.length !== 1) return undefined;
    const declaration = symbol.declarations[0]!;
    if (declaration.getSourceFile() === file) {
      if (ts.isExportAssignment(declaration) && !declaration.isExportEquals) {
        const expression = declaration.expression;
        if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) return expression;
        if (!ts.isIdentifier(expression)) return undefined;
        const imported = importedValue(checker, expression);
        if (imported) {
          const next = workspaceModule(checker, imported.module);
          return next && resolve(next, imported.name);
        }
        return localValue(checker.getSymbolAtLocation(expression), file);
      }
      if (!(symbol.flags & ts.SymbolFlags.Alias)) return symbol.valueDeclaration;
      if (!ts.isExportSpecifier(declaration) || declaration.isTypeOnly || declaration.parent.parent.isTypeOnly)
        return undefined;
      const upstream = declaration.parent.parent.moduleSpecifier;
      const binding = declaration.propertyName ?? declaration.name;
      const imported = upstream ? {module: upstream, name: binding.text}
        : importedSymbolValue(checker.getExportSpecifierLocalTargetSymbol(declaration));
      if (imported) {
        const next = workspaceModule(checker, imported.module);
        return next && resolve(next, imported.name);
      }
      return localValue(checker.getImmediateAliasedSymbol(symbol), file);
    }
    if (key === "default") return undefined;
    // The checker may pick the first of conflicting star exports. Inspect every
    // value star so an ambiguous runtime export cannot establish a caller.
    let found: ts.Declaration | undefined;
    for (const statement of file.statements) {
      if (!ts.isExportDeclaration(statement) || statement.isTypeOnly ||
          statement.exportClause || !statement.moduleSpecifier) continue;
      if (--remaining < 0) return undefined;
      const next = workspaceModule(checker, statement.moduleSpecifier);
      if (!next) return undefined;
      if (!exportsOf(next.module).has(key)) continue;
      const target = resolve(next, key);
      if (target === null) continue;
      if (!target || (found && found !== target)) return undefined;
      found = target;
    }
    return found ?? null;
  };
  const source = workspaceModule(checker, specifier);
  const declaration = source && resolve(source, name);
  return source && declaration ? {declaration, reexport: declaration.getSourceFile() !== source.file} : undefined;
}

function localValue(symbol: ts.Symbol | undefined, file: ts.SourceFile): ts.Declaration | undefined {
  return symbol?.declarations?.length === 1 && symbol.valueDeclaration?.getSourceFile() === file
    ? symbol.valueDeclaration : undefined;
}

function factoryImport(
  checker: ts.TypeChecker, node: ts.CallExpression | ComponentRender | ts.Identifier, exportsByModule: Map<ts.Symbol, Map<string, ts.Symbol>>
) {
  const callee = ts.isIdentifier(node) ? node : ts.isCallExpression(node) ? node.expression : node.tagName;
  const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
  if (!ts.isIdentifier(root) || (ts.isCallExpression(node) && node.arguments.some(ts.isSpreadElement))) return undefined;
  const origin = importedValue(checker, root, ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined);
  if (!origin || extractProfileConstraint(node)) return undefined;
  const exported = valueExport(checker, origin.module, origin.name, exportsByModule);
  if (!exported) return undefined;
  const d = exported.declaration;
  const fn = ts.isVariableDeclaration(d) && ts.isVariableDeclarationList(d.parent) &&
    (d.parent.flags & ts.NodeFlags.Const) ? d.initializer : d;
  if (!fn || (!ts.isFunctionDeclaration(fn) && !ts.isFunctionExpression(fn) && !ts.isArrowFunction(fn)) ||
      !fn.body || fn.getSourceFile().isDeclarationFile || fn.getSourceFile() === node.getSourceFile()) return undefined;
  return {fn, reexport: exported.reexport};
}

// Forward queries must not depend on the capped reverse caller list.
export function importedFactory(
  checker: ts.TypeChecker, node: ts.CallExpression | ComponentRender | ts.Identifier, exportsByModule: Map<ts.Symbol, Map<string, ts.Symbol>>
) {
  return factoryImport(checker, node, exportsByModule)?.fn;
}

export function indexImportedCallers(
  checker: ts.TypeChecker, sources: Iterable<CallerSource>, maxPerFunction: number
) {
  const calls = new Map<ts.Node, ts.CallExpression[]>();
  const renders = new Map<ts.Node, ComponentRender[]>();
  const reexportCalls = new Map<ts.Node, ts.CallExpression[]>();
  const reexportRenders = new Map<ts.Node, ComponentRender[]>();
  function record<T>(index: Map<ts.Node, T[]>, declaration: ts.Node, site: T): void {
    const incoming = index.get(declaration);
    if (incoming === undefined) index.set(declaration, [site]);
    else if (incoming.length < maxPerFunction) incoming.push(site);
  }
  const exportsByModule = new Map<ts.Symbol, Map<string, ts.Symbol>>();
  for (const {source, bindings, hasDynamicImport} of sources) {
    const pending: ts.Node[] = [source];
    // Imported callers only contribute positive witnesses. Skipping a large
    // file or a spread never makes the caller set complete.
    let budget = 80_000;
    while (pending.length && --budget >= 0) {
      const node = pending.pop()!;
      ts.forEachChild(node, child => { pending.push(child); });
      const call = ts.isCallExpression(node);
      const render = ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
      if (!call && !render) continue;
      if (call && !node.arguments.length) continue;
      const callee = call ? node.expression : node.tagName;
      if (!call && ts.isIdentifier(callee) && !/^[A-Z]/u.test(callee.text)) continue;
      const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
      if (!ts.isIdentifier(root) || (!hasDynamicImport && !bindings.has(root.text))) continue;
      const imported = factoryImport(checker, node, exportsByModule);
      if (!imported) continue;
      const {fn, reexport} = imported;
      if (call) record(reexport ? reexportCalls : calls, fn, node);
      else record(reexport ? reexportRenders : renders, fn, node);
    }
  }
  // Keep the existing witnesses ahead of newly supported paths when bounded.
  for (const [fn, sites] of reexportCalls) {
    const available = maxPerFunction - (calls.get(fn)?.length ?? 0);
    if (available > 0) reexportCalls.set(fn, sites.slice(0, available));
    else reexportCalls.delete(fn);
  }
  for (const [fn, sites] of reexportRenders) for (const site of sites) record(renders, fn, site);
  return { calls, renders, extraCalls: reexportCalls };
}
