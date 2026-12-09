import ts from "typescript";
import type { GraphEntity } from "../domain/index.js";
import { isTypeScriptJavaScriptPath } from "../extraction/typescript-extractor.js";
import { typeScriptSourceProgram } from "../extraction/typescript-source-program.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { getDirectionalGraphEdgeIndex, getGraphEntityQueryIndex } from "./graph-query-index.js";
import { httpRequestMethodOption } from "./node-http-contributor.js";
import { singularSymbolWord, splitSymbolWords } from "./symbol-name-terms.js";

const sourceFileLimit = 48;
const sourceSizeLimit = 256 * 1024;
const totalSourceLimit = 4 * 1024 * 1024;
const candidateLimit = 6;

function literalRoutePath(text: string): string | undefined {
  return text === "/" || /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/u.test(text) &&
    !text.split("/").some(part => part === "." || part === "..") ? text : undefined;
}

function address(expression: ts.Expression | undefined) {
  if (expression && ts.isStringLiteralLike(expression)) {
    const path = literalRoutePath(expression.text);
    if (path) return { path, reason: "relative_request_origin_unverified" as const };
  }
  if (!expression || !ts.isTemplateExpression(expression) || expression.head.text !== "" ||
    expression.templateSpans.length !== 1) return undefined;
  const path = literalRoutePath(expression.templateSpans[0]!.literal.text);
  return path ? { path, reason: "runtime_base_url_unverified" as const } : undefined;
}

function receiver(node: ts.CallExpression) {
  const callee = node.expression;
  if (ts.isIdentifier(callee) && callee.text === "fetch") return callee;
  if (ts.isPropertyAccessExpression(callee) && !callee.questionDotToken &&
    callee.name.text === "fetch" && ts.isIdentifier(callee.expression) && callee.expression.text === "globalThis")
    return callee.expression;
  return undefined;
}

type RouteCandidate = { locator: string; path: string; line: number; method: string; requestPath: string;
  reason: "relative_request_origin_unverified" | "runtime_base_url_unverified"; matchingRoutes: number };

/** Match HTTP request syntax to an already reached fixed route and preserve the unresolved origin. */
export function inspectIncomingHttp(index: AtlasIndex, selected: readonly GraphEntity[]) {
  const routes = new Map<string, Set<string>>();
  const routeTerms = new Set<string>();
  for (const entity of selected) {
    const { method, internalTemplate } = entity.attributes;
    if (entity.kind !== "route" || typeof method !== "string" ||
      typeof internalTemplate !== "string" || !literalRoutePath(internalTemplate)) continue;
    const key = method + " " + internalTemplate;
    const matches = routes.get(key) ?? new Set<string>();
    matches.add(entity.id);
    routes.set(key, matches);
    splitSymbolWords(internalTemplate).map(singularSymbolWord).filter(word => word !== "api")
      .forEach(word => routeTerms.add(word));
  }
  if (!routes.size) return undefined;
  const { entitiesByName } = getGraphEntityQueryIndex(index.graph);
  for (const [locator, matches] of routes) for (const route of entitiesByName.get(locator) ?? []) {
    if (route.kind === "route") matches.add(route.id);
  }
  const locations = new Map<string, Set<string>>();
  const reverse = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const runtime = entitiesByName.get("runtime:web") ?? [];
  for (const entity of runtime) if (entity.kind === "external_service") {
    for (const edge of reverse.get(entity.id) ?? []) {
      if (edge.relation !== "calls" && edge.relation !== "may_call") continue;
      for (const evidence of edge.evidence) {
        const loc = evidence.location;
        if (!loc || evidence.stale || evidence.provenance !== "static_source" ||
          !index.scope.profiles.includes(evidence.profile) || !isTypeScriptJavaScriptPath(loc.path)) continue;
        const sites = locations.get(loc.path) ?? new Set<string>();
        sites.add(`${loc.startLine}:${loc.startColumn}`);
        locations.set(loc.path, sites);
      }
    }
  }
  const prioritized = [...locations.keys()].map(path => ({ path, rank: splitSymbolWords(path).map(singularSymbolWord)
    .filter(word => routeTerms.has(word)).length })).sort((a, b) => b.rank - a.rank || a.path.localeCompare(b.path));
  const inputs = new Map(index.workspace.inputs.filter(input => input.state === "present").map(input => [input.path, input]));
  const candidates: RouteCandidate[] = [];
  let opened = 0;
  let bytes = 0;
  let matches = 0;
  for (const { path } of prioritized.slice(0, sourceFileLimit)) {
    const remaining = Math.min(sourceSizeLimit, totalSourceLimit - bytes);
    if (remaining <= 0) break;
    const input = inputs.get(path);
    if (!input) continue;
    const read = readBoundedTypeScriptSource(input, index.workspace.identity.root, remaining, true);
    if (!("text" in read)) continue;
    opened++;
    bytes += read.buffer.byteLength;
    if (!read.text.includes("fetch")) continue;
    const text = read.text;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    let checker: ts.TypeChecker | undefined;
    const sites = locations.get(path)!;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && !node.questionDotToken) {
        const binding = receiver(node);
        const target = binding && address(node.arguments[0]);
        const option = target && httpRequestMethodOption(node.arguments[1]);
        const method = typeof option === "string" ? option : option && ts.isStringLiteralLike(option) ?
          option.text.toUpperCase() : undefined;
        const options = target && method && routes.get(method + " " + target.path);
        if (options && binding && target && method) {
          const point = source.getLineAndCharacterOfPosition(node.getStart(source));
          if (sites.has(`${point.line + 1}:${point.character + 1}`)) {
            checker ??= typeScriptSourceProgram(source, text).getTypeChecker();
            if (!checker.getSymbolAtLocation(binding)) {
              matches++;
              if (candidates.length < candidateLimit) candidates.push({
                locator: options.size > 1 ? method + " " + target.path : options.values().next().value!,
                path, line: point.line + 1, method, requestPath: target.path,
                reason: target.reason, matchingRoutes: options.size
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { scope: "indexed_web_runtime_call_sites" as const, candidateFiles: prioritized.length,
    sourceFilesOpened: opened, unexaminedFiles: prioritized.length - opened, matches, candidates };
}
