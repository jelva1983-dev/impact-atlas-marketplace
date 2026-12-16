import type { AtlasIndex } from "./atlas-engine.js";

export interface FunctionRequest {
  readonly snapshotId: string;
  readonly path?: string | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}

const kinds = new Set(["function","method","FunctionDeclaration","MethodDeclaration","ConstructorDeclaration"]);
export function functionPage(index: AtlasIndex, request: FunctionRequest) {
  const {snapshotId, offset = 0, limit = 16} = request;
  if (index.graph.snapshotId !== snapshotId || index.scope.overlayFreshness !== "fresh")
    throw new Error("Function pages require the selected fresh generation.");
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50)
    throw new Error("Invalid function page bounds.");
  const functions = index.graph.entities.filter(({kind, attributes:a}) =>
    kind === "symbol" && typeof a.path === "string" && !a.typeMember && !a.nonCallable &&
    (kinds.has(String(a.declarationKind)) || a.functionValue === true));
  const selected = functions.filter(e => !request.path || e.attributes.path === request.path)
    .sort((a,b) => {
      const x = String(a.attributes.path), y = String(b.attributes.path);
      if (x !== y) return x < y ? -1 : 1;
      const diff = Number(a.attributes.startLine ?? 0) - Number(b.attributes.startLine ?? 0);
      return diff || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
  const entries = selected.slice(offset, offset + limit).map(e => ({
    id: String(e.id), name: e.name, path: String(e.attributes.path),
    line: Number(e.attributes.startLine ?? 0) || null, kind: e.attributes.functionValue ? "function_value" : String(e.attributes.declarationKind),
    incoming: 0, possibleIncoming: 0, outgoing: 0, possibleOutgoing: 0, locatedOpen: 0
  }));
  const byId = new Map(entries.map(row => [row.id, row]));
  for (const e of index.graph.edges) {
    if (e.relation !== "calls" && e.relation !== "may_call") continue;
    const source = byId.get(e.source), target = byId.get(e.target);
    const possible = e.relation === "may_call" || !e.evidence.some(x => x.confidence === "confirmed");
    if (source) source[possible ? "possibleOutgoing" : "outgoing"]++;
    if (target) target[possible ? "possibleIncoming" : "incoming"]++;
  }
  for (const row of index.relationSites?.rows ?? []) {
    const source = byId.get(row[5]);
    if (source) source.locatedOpen++;
  }
  return {snapshotId, indexedFunctions: functions.length, matched: selected.length,
    entries, nextOffset: offset + limit < selected.length ? offset + limit : null};
}
