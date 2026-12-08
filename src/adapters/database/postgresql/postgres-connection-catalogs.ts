import ts from "typescript";
import type { ApplicationQueryConnectionCatalog } from "../../../core/application/application-query-linker.js";
import type { DatabaseCatalog } from "../../../core/database/index.js";
import { bindLocalSource, importsFunction, localInitializer, locationOf, nodesOf } from "../../../core/extraction/local-node-source.js";
import { normalizeWorkspaceRelativePath } from "../../../core/workspace/bounded-workspace-file.js";

type Source = { readonly path: string; readonly content: string };
const variableName = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u;
const connectionOptions = new Set(["connectionString", "ssl", "application_name", "statement_timeout",
  "query_timeout", "connectionTimeoutMillis", "idleTimeoutMillis", "max", "maxUses", "keepAlive",
  "keepAliveInitialDelayMillis"]);

function localClient(checker: ts.TypeChecker, expression: ts.Expression): ts.Expression | undefined {
  const value = localInitializer(checker, expression);
  if (!ts.isCallExpression(value)) return value;
  if (value.questionDotToken || value.arguments.length !== 0 || !ts.isIdentifier(value.expression)) return;
  const factory = localInitializer(checker, value.expression);
  if ((!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) || factory.parameters.length !== 0 ||
      (ts.isFunctionExpression(factory) && factory.asteriskToken) ||
      factory.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return;
  if (!ts.isBlock(factory.body)) return factory.body;
  const statement = factory.body.statements[0];
  if (factory.body.statements.length === 1 && statement && ts.isReturnStatement(statement)) return statement.expression;
}

function constructorRole(checker: ts.TypeChecker, expression: ts.Expression): string | undefined {
  const init = localClient(checker, expression);
  if (!init || !ts.isNewExpression(init) || init.arguments?.length !== 1 ||
      !["Client", "Pool"].some(member => importsFunction(checker, init.expression, ["pg"], member))) return;
  const options = init.arguments[0]!;
  if (!ts.isObjectLiteralExpression(options)) return;
  const properties = new Map<string, ts.Expression>();
  for (const prop of options.properties) {
    if (!ts.isPropertyAssignment(prop) || (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) ||
        !connectionOptions.has(prop.name.text) || properties.has(prop.name.text)) return;
    properties.set(prop.name.text, prop.initializer);
  }
  const connectionString = properties.get("connectionString");
  if (!connectionString) return;
  const value = localInitializer(checker, connectionString);
  if (!ts.isPropertyAccessExpression(value) || value.questionDotToken || !variableName.test(value.name.text)) return;
  const env = value.expression;
  if (!ts.isPropertyAccessExpression(env) || env.questionDotToken || env.name.text !== "env" ||
      !ts.isIdentifier(env.expression) || env.expression.text !== "process" ||
      checker.getSymbolAtLocation(env.expression)) return;
  return value.name.text;
}

export function connectionCatalogsForQueries(sources: readonly Source[],
  catalogsByRoot: ReadonlyMap<string, readonly DatabaseCatalog[]>): ReadonlyMap<string, ApplicationQueryConnectionCatalog> | undefined {
  const manifest = sources.find(item => item.path === "package.json");
  if (!manifest || manifest.content.length > 256 * 1024 || !manifest.content.includes('"postgresConnections"')) return;
  let declared: unknown;
  try { declared = JSON.parse(manifest.content).impactAtlas?.postgresConnections; }
  catch { return; }
  if (!Array.isArray(declared) || declared.length > 32) return;
  const choices = new Map<string, Map<string, ApplicationQueryConnectionCatalog[]>>();
  for (const item of declared) {
    if (!item || typeof item !== "object") continue;
    const { variable, profile, migrationRoot, defaultNamespace } = item;
    if (typeof variable !== "string" || !variableName.test(variable) ||
        typeof profile !== "string" || !/^node:(?:development|test|production)$/u.test(profile) ||
        typeof migrationRoot !== "string" ||
        (migrationRoot !== "." && normalizeWorkspaceRelativePath(migrationRoot) !== migrationRoot) ||
        typeof defaultNamespace !== "string" || !identifier.test(defaultNamespace)) continue;
    const catalogs = catalogsByRoot.get(migrationRoot);
    if (catalogs?.length !== 1) continue;
    const catalog = catalogs[0]!;
    if (catalog.layer !== "source_intent" || catalog.adapter.dialect !== "postgresql") continue;
    const selected = choices.get(variable) ?? new Map<string, ApplicationQueryConnectionCatalog[]>();
    const matches = selected.get(profile) ?? [];
    matches.push({catalogId: catalog.id, defaultNamespace: [defaultNamespace]});
    selected.set(profile, matches);
    choices.set(variable, selected);
  }
  const result = new Map<string, ApplicationQueryConnectionCatalog>();
  const used = [...choices.keys()];
  for (const source of sources) {
    if (!used.length || result.size >= 4096 || source.content.length > 512 * 1024 ||
        !/\.[cm]?[jt]sx?$/u.test(source.path) || !/["']pg["']/u.test(source.content) ||
        !used.some(role => source.content.includes(role))) continue;
    const { file, checker } = bindLocalSource(source.path, source.content);
    const nodes = nodesOf(file);
    const calls: {node: ts.CallExpression; symbol: ts.Symbol; role: string}[] = [];
    for (const node of nodes) {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
          node.expression.name.text !== "query" || !ts.isIdentifier(node.expression.expression)) continue;
      const receiver = node.expression.expression;
      const symbol = checker.getSymbolAtLocation(receiver);
      const definition = symbol?.valueDeclaration;
      if (!symbol || !definition || !ts.isVariableDeclaration(definition)) continue;
      const statement = definition.parent.parent;
      if (ts.isVariableStatement(statement) && statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
      const role = constructorRole(checker, receiver);
      if (role && choices.has(role)) calls.push({node, symbol, role});
    }
    const tracked = new Set(calls.map(call => call.symbol));
    const unsafe = new Set<ts.Symbol>();
    for (const node of nodes) {
      if (!ts.isIdentifier(node)) continue;
      const symbol = checker.getSymbolAtLocation(node);
      if (!symbol || !tracked.has(symbol) ||
          (ts.isVariableDeclaration(node.parent) && node.parent.name === node)) continue;
      const member = node.parent;
      if (ts.isPropertyAccessExpression(member) && member.expression === node &&
          ["query", "connect", "end"].includes(member.name.text) &&
          ts.isCallExpression(member.parent) && member.parent.expression === member) continue;
      unsafe.add(symbol);
    }
    for (const {node, symbol, role} of calls) {
      if (unsafe.has(symbol)) continue;
      const site = locationOf(node);
      for (const [profile, matched] of choices.get(role)!) {
        if (matched.length !== 1 || result.size >= 4096) continue;
        result.set(JSON.stringify([source.path, site.startLine, site.startColumn, profile]), matched[0]!);
      }
    }
  }
  return result;
}
