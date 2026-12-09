import ts from "typescript";
import type { DependencyEdge, Evidence, GraphEntity, SourceLocation } from "../domain/index.js";
import { bindLocalSource, importsFunction, localInitializer, locationOf, nodesOf } from "../extraction/local-node-source.js";
import type { AtlasGraphExtension } from "./atlas-graph-extension.js";
import { fileKey, testKey } from "./graph-keys.js";

export const NODE_HTTP_EXTRACTOR_ID = "node-http-local-routes";
export const NODE_HTTP_EXTRACTOR_VERSION = "2";
const httpModules = ["node:http", "http", "node:https", "https"];
const methodPattern = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/u;
const pathPattern = /^\/(?:[A-Za-z0-9._~%/-]*)$/u;
const sourcePath = /\.[cm]?[jt]sx?$/iu;
const maxSourceFiles = 2_000;
const maxSourceBytes = 16 * 1024 * 1024;
const maxSourceFileBytes = 512 * 1024;

interface Route {
  readonly method: string;
  readonly path: string;
  readonly declaration: SourceLocation;
  readonly body: SourceLocation;
}

interface ClientRequest {
  readonly method: string;
  readonly path: string;
  readonly location: SourceLocation;
}

type BoundSource = ReturnType<typeof bindLocalSource>;
type Handler = ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression;

function isHandler(node: ts.Node): node is Handler {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);
}

function ownFunction(node: ts.Node): ts.FunctionLikeDeclaration | undefined {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionLike(parent)) return parent as ts.FunctionLikeDeclaration;
  }
  return undefined;
}

function sameBinding(checker: ts.TypeChecker, expression: ts.Expression, identifier: ts.Identifier): boolean {
  return ts.isIdentifier(expression) &&
    checker.getSymbolAtLocation(expression) === checker.getSymbolAtLocation(identifier);
}

function equalities(expression: ts.Expression): readonly ts.BinaryExpression[] {
  if (ts.isParenthesizedExpression(expression)) return equalities(expression.expression);
  if (!ts.isBinaryExpression(expression)) return [];
  if (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    return [...equalities(expression.left), ...equalities(expression.right)];
  return expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ? [expression] : [];
}

function requestField(checker: ts.TypeChecker, expression: ts.Expression, request: ts.Identifier, depth = 0): "method" | "path" | undefined {
  if (depth > 8) return undefined;
  if (ts.isParenthesizedExpression(expression)) return requestField(checker, expression.expression, request, depth + 1);
  const resolved = localInitializer(checker, expression);
  if (resolved !== expression) return requestField(checker, resolved, request, depth + 1);
  if (!ts.isPropertyAccessExpression(expression)) return undefined;
  if (sameBinding(checker, expression.expression, request))
    return expression.name.text === "method" ? "method" : expression.name.text === "url" ? "path" : undefined;
  if (expression.name.text !== "pathname") return undefined;
  const url = localInitializer(checker, expression.expression);
  if (!ts.isNewExpression(url) || !ts.isIdentifier(url.expression) || url.expression.text !== "URL" ||
      checker.getSymbolAtLocation(url.expression) || !url.arguments?.[0]) return undefined;
  let value = url.arguments[0];
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      ts.isStringLiteralLike(value.right)) value = value.left;
  return requestField(checker, value, request, depth + 1) === "path" ? "path" : undefined;
}

function conditionFields(checker: ts.TypeChecker, expression: ts.Expression, request: ts.Identifier): Partial<Record<"method" | "path", string>> {
  const result: Partial<Record<"method" | "path", string>> = {};
  for (const comparison of equalities(expression)) {
    const [value, field] = ts.isStringLiteralLike(comparison.right)
      ? [comparison.right, comparison.left] : [comparison.left, comparison.right];
    if (!ts.isStringLiteralLike(value)) continue;
    const fieldName = requestField(checker, field, request);
    if (fieldName) result[fieldName] = result[fieldName] !== undefined && result[fieldName] !== value.text ? "" : value.text;
  }
  return result;
}

function discoverRoutes({ file, checker }: BoundSource): Route[] {
  const routes: Route[] = [];
  for (const node of nodesOf(file)) {
    if (!ts.isCallExpression(node) || !importsFunction(checker, node.expression, httpModules, "createServer")) continue;
    const callback = node.arguments.at(-1);
    if (!callback) continue;
    const target = localInitializer(checker, callback);
    const declaration = ts.isIdentifier(target) ? checker.getSymbolAtLocation(target)?.valueDeclaration : target;
    if (!declaration || !isHandler(declaration) || !declaration.body) continue;
    const request = declaration.parameters[0]?.name;
    if (!request || !ts.isIdentifier(request)) continue;
    for (const branch of nodesOf(declaration.body)) {
      if (!ts.isIfStatement(branch) || ownFunction(branch) !== declaration) continue;
      const current = conditionFields(checker, branch.expression, request);
      if (current.method === undefined && current.path === undefined) continue;
      let inherited: Partial<Record<"method" | "path", string>> = {};
      let child: ts.Node = branch;
      for (let parent = child.parent; parent !== declaration; child = parent, parent = parent.parent) {
        if (ts.isIfStatement(parent) && parent.thenStatement === child)
          inherited = { ...conditionFields(checker, parent.expression, request), ...inherited };
      }
      if ((current.method !== undefined && inherited.method !== undefined && current.method !== inherited.method) ||
          (current.path !== undefined && inherited.path !== undefined && current.path !== inherited.path)) continue;
      if (inherited.method !== undefined && inherited.path !== undefined) continue;
      const { method, path } = { ...inherited, ...current };
      if (!method || !path || !methodPattern.test(method) || !pathPattern.test(path) || path.startsWith("//")) continue;
      routes.push({ method, path, declaration: locationOf(branch.expression), body: locationOf(branch.thenStatement) });
    }
  }
  return routes;
}

function staticValue(checker: ts.TypeChecker, expression: ts.Expression, depth = 0): string | number | undefined {
  if (depth > 8) return undefined;
  const resolved = localInitializer(checker, expression);
  if (resolved !== expression) return staticValue(checker, resolved, depth + 1);
  if (ts.isStringLiteralLike(expression)) return expression.text;
  if (ts.isNumericLiteral(expression)) return Number(expression.text.replaceAll("_", ""));
  if (ts.isParenthesizedExpression(expression)) return staticValue(checker, expression.expression, depth + 1);
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticValue(checker, expression.left, depth + 1);
    const right = staticValue(checker, expression.right, depth + 1);
    if (left === undefined || right === undefined) return undefined;
    return typeof left === "number" && typeof right === "number" ? left + right : String(left) + String(right);
  }
  return undefined;
}

function localHttpPath(url: string | undefined): string | undefined {
  if (url === undefined || url.startsWith("//")) return undefined;
  if (url.startsWith("/")) return url.split(/[?#]/u, 1)[0];
  if (!/^https?:\/\//u.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    if (["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) return parsed.pathname;
  } catch { /* Invalid static URL. */ }
  return undefined;
}

export function httpRequestMethodOption(expression: ts.Expression | undefined): ts.Expression | "GET" | undefined {
  if (expression === undefined) return "GET";
  if (!ts.isObjectLiteralExpression(expression) || expression.properties.some(ts.isSpreadAssignment)) return undefined;
  if (expression.properties.some(property => property.name &&
      (ts.isComputedPropertyName(property.name) ||
       ((ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) && property.name.text === "__proto__")))) return undefined;
  for (const property of [...expression.properties].reverse()) {
    const name = property.name;
    if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && name.text === "method")
      return ts.isPropertyAssignment(property) ? property.initializer : undefined;
  }
  return "GET";
}

function globalFetch(checker: ts.TypeChecker, node: ts.CallExpression): boolean {
  return ts.isIdentifier(node.expression) && node.expression.text === "fetch" && !checker.getSymbolAtLocation(node.expression);
}

function wrapperMethod(checker: ts.TypeChecker, node: ts.CallExpression): string | undefined {
  if (!ts.isIdentifier(node.expression)) return undefined;
  const binding = checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
  if (!binding || !isHandler(binding) || !binding.body) return undefined;
  const first = binding.parameters[0]?.name;
  if (!first || !ts.isIdentifier(first)) return undefined;
  const fetches = nodesOf(binding.body).filter((candidate): candidate is ts.CallExpression =>
    ts.isCallExpression(candidate) && ownFunction(candidate) === binding && globalFetch(checker, candidate));
  const fetch = fetches.length === 1 ? fetches[0] : undefined;
  if (!fetch?.arguments[0] || !sameBinding(checker, fetch.arguments[0], first)) return undefined;
  const selected = httpRequestMethodOption(fetch.arguments[1]);
  if (typeof selected === "string" || (selected && ts.isStringLiteralLike(selected))) return typeof selected === "string" ? selected : selected.text;
  const second = binding.parameters[1]?.name;
  if (!selected || !second || !ts.isIdentifier(second) || binding.parameters[1]?.initializer ||
      !ts.isConditionalExpression(selected) || !ts.isBinaryExpression(selected.condition) ||
      selected.condition.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken ||
      !sameBinding(checker, selected.condition.left, second) || !ts.isIdentifier(selected.condition.right) ||
      selected.condition.right.text !== "undefined" || checker.getSymbolAtLocation(selected.condition.right)?.declarations?.length ||
      !ts.isStringLiteralLike(selected.whenTrue) || !ts.isStringLiteralLike(selected.whenFalse)) return undefined;
  const argument = node.arguments[1];
  if (!argument) return selected.whenTrue.text;
  return ts.isObjectLiteralExpression(argument) || ts.isArrayLiteralExpression(argument) || ts.isStringLiteralLike(argument)
    ? selected.whenFalse.text : undefined;
}

function discoverClientRequests({ file, checker }: BoundSource): ClientRequest[] {
  const clients: ClientRequest[] = [];
  for (const node of nodesOf(file)) {
    if (!ts.isCallExpression(node) || !node.arguments[0]) continue;
    const url = staticValue(checker, node.arguments[0]);
    const path = typeof url === "string" ? localHttpPath(url) : undefined;
    if (!path || !pathPattern.test(path)) continue;
    const selected = globalFetch(checker, node) ? httpRequestMethodOption(node.arguments[1]) : wrapperMethod(checker, node);
    const method = typeof selected === "string" ? selected : selected && ts.isStringLiteralLike(selected) ? selected.text : undefined;
    if (method && methodPattern.test(method)) clients.push({ method, path, location: locationOf(node) });
  }
  return clients;
}

function covers(container: SourceLocation, site: SourceLocation): boolean {
  return site.path === container.path &&
    (site.startLine > container.startLine || (site.startLine === container.startLine && site.startColumn >= container.startColumn)) &&
    (site.startLine < container.endLine! || (site.startLine === container.endLine && site.startColumn <= container.endColumn!));
}

export function prepareNodeHttpExtension(sources: readonly { readonly path: string; readonly content: string }[]): AtlasGraphExtension | undefined {
  const files = sources.filter(source => sourcePath.test(source.path));
  const servers = files.filter(source => /\bcreateServer\b/u.test(source.content) && /["'](?:node:)?https?["']/u.test(source.content));
  if (servers.length === 0) return undefined;
  let bytes = 0;
  let truncated = false;
  const admitted: BoundSource[] = [];
  const selected = [...new Set([...servers, ...files.filter(source => /\bfetch\s*\(/u.test(source.content))])];
  for (const source of selected) {
    const size = Buffer.byteLength(source.content);
    if (size > maxSourceFileBytes || bytes + size > maxSourceBytes || admitted.length >= maxSourceFiles) {
      truncated = true;
      continue;
    }
    bytes += size;
    admitted.push(bindLocalSource(source.path, source.content));
  }
  const byPath = new Set(servers.map(source => source.path));
  const routes = admitted.filter(source => byPath.has(source.file.fileName)).flatMap(discoverRoutes);
  const clients = routes.length ? admitted.flatMap(discoverClientRequests) : [];
  return {
    snapshotKeys: [`${NODE_HTTP_EXTRACTOR_ID}@${NODE_HTTP_EXTRACTOR_VERSION}`],
    contribute({ builder, workspace, profiles }) {
      const { projectId, revision, generatedAt } = workspace.identity;
      const keyOf = (route: Pick<Route, "method" | "path">) => `${route.method} ${route.path}`;
      const targets = new Map<string, GraphEntity[]>();
      const evidence = (location: SourceLocation, confidence: Evidence["confidence"], detail: string): Evidence[] =>
        profiles.map(profile => ({ kind: confidence === "confirmed" ? "extracted" : "inferred", confidence,
          extractorId: NODE_HTTP_EXTRACTOR_ID, extractorVersion: NODE_HTTP_EXTRACTOR_VERSION,
          profile: profile.id, revision, validFrom: generatedAt, stale: false, provenance: "static_source", location, detail }));
      const calls = new Map<string, { target: GraphEntity["id"]; relation: DependencyEdge["relation"]; evidence: Evidence }[]>();
      const serverPaths = new Set(routes.map(route => route.declaration.path));
      for (const relation of ["calls", "reads", "writes", "executes"] as const) {
        for (const edge of builder.edgesOfRelation(relation)) for (const witness of edge.evidence) {
          if (!witness.location || witness.stale || !serverPaths.has(witness.location.path) ||
              (relation === "calls" && witness.confidence !== "confirmed")) continue;
          const bucket = calls.get(witness.location.path) ?? [];
          if (!calls.has(witness.location.path)) calls.set(witness.location.path, bucket);
          bucket.push({ target: edge.target, relation, evidence: witness });
        }
      }
      for (const route of routes) {
        const origin = builder.findEntityByKey(fileKey(projectId, route.declaration.path));
        if (!origin) continue;
        const name = keyOf(route);
        const entry = builder.addEntity({ key: `${projectId}:node-http:${route.declaration.path}:${name}:${route.declaration.startLine}:${route.declaration.startColumn}`,
          kind: "route", name, attributes: { path: route.declaration.path, internalTemplate: route.path,
            method: route.method, entryKind: "node_http_route", sourceIntentOnly: true } });
        const aliases = targets.get(name) ?? [];
        if (!targets.has(name)) targets.set(name, aliases);
        aliases.push(entry);
        builder.addEdge({ source: origin.id, target: entry.id, relation: "contains",
          evidence: evidence(route.declaration, "confirmed", "Node HTTP handler compares the request method and path.") });
        for (const call of calls.get(route.declaration.path) ?? []) {
          if (!covers(route.body, call.evidence.location!)) continue;
          builder.addEdge({ source: entry.id, target: call.target, relation: call.relation,
            evidence: [{ ...call.evidence, extractorId: NODE_HTTP_EXTRACTOR_ID, extractorVersion: NODE_HTTP_EXTRACTOR_VERSION,
              ...(call.relation === "calls" ? { detail: "Resolved TypeScript call within the HTTP route branch." } : {}) }] });
        }
      }
      for (const client of clients) {
        const at = targets.get(keyOf(client));
        if (at?.length !== 1) continue;
        const source = builder.findEntityByKey(testKey(projectId, client.location.path)) ??
          builder.findEntityByKey(fileKey(projectId, client.location.path));
        if (!source) continue;
        builder.addEdge({ source: source.id, target: at[0]!.id, relation: source.kind === "test" ? "tests" : "may_call",
          evidence: evidence(client.location, "may", "Static local HTTP method and address match one route; deployment origin is unverified.") });
      }
      return { truncated, extractors: [{ extractorId: NODE_HTTP_EXTRACTOR_ID, extractorVersion: NODE_HTTP_EXTRACTOR_VERSION,
        subject: "Node HTTP request branches and local HTTP consumers", status: "partial",
        detail: "Literal request branches are indexed. Runtime routing and deployment origin require separate evidence." }] };
    }
  };
}
