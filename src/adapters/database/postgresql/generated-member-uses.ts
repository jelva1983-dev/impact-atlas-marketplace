import ts from "typescript";
import type { EntityId, ProjectGraph, SourceLocation } from "../../../core/domain/index.js";
import type { SupabaseApplicationSource } from "./supabase-js-application-linkage-types.js";

interface Selection {
  schemaPath: string;
  keys: string[];
}

interface MemberUse extends Selection {
  location: SourceLocation;
  owner?: string;
  queryId?: EntityId;
  queryTarget?: EntityId;
}

function position(file: ts.SourceFile, node: ts.Node): SourceLocation {
  const start = file.getLineAndCharacterOfPosition(node.getStart(file));
  const end = file.getLineAndCharacterOfPosition(node.end);
  return { path: file.fileName, startLine: start.line + 1, startColumn: start.character + 1,
    endLine: end.line + 1, endColumn: end.character + 1 };
}

// Module/barrel resolution belongs to Atlas's project resolver. The local checker
// binds lexical names (including shadowing) and validates the actual schema fields.
export function generatedMemberUses(
  graph: ProjectGraph,
  sources: readonly SupabaseApplicationSource[],
  schemas: ReadonlyMap<EntityId, string>,
): MemberUse[] {
  if (!schemas.size) return [];
  const bindings = new Map<string, Map<string, string>>();
  const querySites = new Map<string, {id: EntityId; target: EntityId}>();
  const queries = new Map(graph.entities.filter(e => e.kind === "query" && e.attributes.status === "LINKED").map(e => [e.id, e]));
  for (const edge of graph.edges) {
    const schema = schemas.get(edge.target);
    const alias = edge.condition?.match(/(?:^| && )import-binding:[^ ]+->([^ ]+)$/u)?.[1];
    if (edge.relation === "imports" && schema && alias) {
      for (const e of edge.evidence) {
        if (e.stale || !e.location || e.confidence !== "confirmed") continue;
        const locals = bindings.get(e.location.path) ?? new Map<string, string>();
        locals.set(JSON.stringify([e.location.startLine, alias]), schema);
        bindings.set(e.location.path, locals);
      }
    }
    if (queries.has(edge.source) && ["reads", "writes", "executes"].includes(edge.relation)) {
      for (const e of edge.evidence) {
        if (!e.stale && e.confidence === "confirmed" && e.location)
          querySites.set(JSON.stringify([e.location.path, e.location.startLine, e.location.startColumn]), {id:edge.source, target:edge.target});
      }
    }
  }
  if (!bindings.size) return [];
  const paths = new Set([...bindings.keys(), ...schemas.values()]);
  const files = new Map<string, ts.SourceFile>();
  for (const source of sources) if (paths.has(source.path))
    files.set(source.path, ts.createSourceFile(source.path, source.content, ts.ScriptTarget.Latest, true));
  const options: ts.CompilerOptions = { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.Latest };
  const host: ts.CompilerHost = {
    getSourceFile: name => files.get(name), getDefaultLibFileName: () => "",
    writeFile: () => {}, getCurrentDirectory: () => "", getDirectories: () => [],
    fileExists: name => files.has(name), readFile: name => files.get(name)?.text,
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
  };
  const checker = ts.createProgram([...files.keys()], options, host).getTypeChecker();
  const roots = new Map<string, ts.Type>();
  for (const path of new Set(schemas.values())) {
    const file = files.get(path);
    const decl = file?.statements.find(node =>
      (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name.text === "Database");
    if (decl) roots.set(path, checker.getTypeAtLocation(decl));
  }
  const uses: MemberUse[] = [];
  for (const [path, imports] of bindings) {
    const file = files.get(path);
    if (!file) continue;
    const names = new Map<ts.Symbol, string>();
    for (const stmt of file.statements) {
      if (!ts.isImportDeclaration(stmt)) continue;
      const named = stmt.importClause?.namedBindings;
      if (!named || !ts.isNamedImports(named)) continue;
      for (const spec of named.elements) {
        const symbol = checker.getSymbolAtLocation(spec.name);
        const schema = imports.get(JSON.stringify([position(file, stmt).startLine, spec.name.text]));
        if (symbol && schema) names.set(symbol, schema);
      }
    }
    function selection(node: ts.TypeNode, depth = 0): Selection | undefined {
      if (depth > 32) return;
      if (ts.isParenthesizedTypeNode(node)) return selection(node.type, depth + 1);
      if (ts.isIndexedAccessTypeNode(node)) {
        const key = node.indexType;
        if (!ts.isLiteralTypeNode(key) || !ts.isStringLiteralLike(key.literal)) return;
        const base = selection(node.objectType, depth + 1);
        if (base) return { schemaPath: base.schemaPath, keys: [...base.keys, key.literal.text] };
      }
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && !node.typeArguments) {
        const symbol = checker.getSymbolAtLocation(node.typeName);
        if (!symbol) return;
        const path = names.get(symbol);
        if (path) return { schemaPath: path, keys: [] };
        const alias = symbol.declarations?.find(ts.isTypeAliasDeclaration);
        if (alias && !alias.typeParameters && alias.getSourceFile() === file) return selection(alias.type, depth + 1);
      }
      return;
    }
    function emit(node: ts.Node, value: Selection | undefined, query?: {id: EntityId; target: EntityId}) {
      if (!value || value.keys.length < 3 || !file) return;
      let type = roots.get(value.schemaPath);
      for (const key of value.keys) {
        if (!type) return;
        const property = checker.getPropertyOfType(type, key);
        if (!property) return;
        type = checker.getTypeOfSymbolAtLocation(property, node);
      }
      let owner: string | undefined;
      for (let p: ts.Node | undefined = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
        if (ts.isFunctionDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isVariableDeclaration(p) || ts.isInterfaceDeclaration(p)) {
          if (p.name && ts.isIdentifier(p.name) && (p.parent === file ||
              ts.isVariableDeclaration(p) && p.parent.parent.parent === file)) { owner = p.name.text; break; }
        }
      }
      uses.push({ ...value, location: position(file, node), ...(owner ? {owner} : {}), ...(query ? {queryId: query.id, queryTarget: query.target} : {}) });
    }
    function visit(node: ts.Node): void {
      if (ts.isIndexedAccessTypeNode(node) && !(ts.isIndexedAccessTypeNode(node.parent) && node.parent.objectType === node)) {
        emit(node, selection(node));
      }
      if (file && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const receiver = node.expression.expression;
        const loc = position(file, node);
        const site = querySites.get(JSON.stringify([path, loc.startLine, loc.startColumn]));
        const query = site && queries.get(site.id);
        const decl = ts.isIdentifier(receiver) ? checker.getSymbolAtLocation(receiver)?.valueDeclaration : undefined;
        const init = decl && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent) &&
          (decl.parent.flags & ts.NodeFlags.Const) ? decl.initializer : undefined;
        const factory = ts.isCallExpression(receiver) ? receiver : init && ts.isCallExpression(init) ? init : undefined;
        const arg = factory?.typeArguments?.[0];
        const base = arg && selection(arg);
        const target = node.arguments[0];
        if (query && site && base && !base.keys.length && target && ts.isStringLiteralLike(target) &&
            query.attributes.targetName === target.text && typeof query.attributes.targetSchema === "string") {
          const family = node.expression.name.text === "rpc" ? "Functions" : node.expression.name.text === "from" ? "Tables" : undefined;
          if (family) emit(node, {schemaPath: base.schemaPath, keys: [query.attributes.targetSchema, family, target.text]}, site);
        }
      }
      ts.forEachChild(node, visit);
    }
    if (names.size) visit(file);
  }
  return uses;
}
