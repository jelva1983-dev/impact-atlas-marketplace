import type { RelationDiagnosticPrimaryReason as Reason, RelationDiagnosticProducerId as Producer } from "../domain/relation-diagnostics.js";

// Kept separate from anonymous aggregate diagnostics. Never persist source text, SQL, argument
// values, compiler messages or absolute paths. Entity ids are local to the selected generation.
type Site = readonly [Producer, Reason, string, number, number, string, string, readonly string[]];
type Location = { readonly path: string; readonly startLine: number; readonly startColumn?: number };
type Total = { readonly primaryReason: Reason; readonly count: number };
export interface RelationSites {
  readonly version: 1;
  readonly rows: readonly Site[];
  readonly total: number;
}
const maxRows = 100_000;
const maxBytes = 20 * 1024 * 1024;
const sessions = new WeakMap<object, {rows: Site[]; paths: Set<string>; bytes: number}>();
const entityId = /^entity:[0-9a-f]{24}$/u;
const detail = /^[a-z_]{0,80}$/u;
const validPath = (path: string) => path.length > 0 && path.length <= 1024 &&
  !/^[a-z]:|^[/\\]|[\u0000-\u001f]|(?:^|[/\\])\.\.(?:[/\\]|$)/iu.test(path);
const validPosition = (n: number) => Number.isSafeInteger(n) && n > 0;
const size = (site: Site) => Buffer.byteLength(JSON.stringify(site)) + 1;

export function beginSites(builder: object, inputs: readonly {path:string}[]): void {
  sessions.set(builder, {rows: [], paths: new Set(inputs.map(i => i.path)), bytes: 0});
}

export function recordSite(builder: object, producer: Producer, reason: Reason, at?: Location,
  caller = "", block = "", candidates: readonly string[] = []): void {
  const sink = sessions.get(builder);
  if (!sink || sink.rows.length >= maxRows || sink.bytes >= maxBytes || !at ||
    !validPath(at.path) || !sink.paths.has(at.path) || !validPosition(at.startLine)) return;
  const row: Site = [producer, reason, at.path, at.startLine,
    at.startColumn && validPosition(at.startColumn) ? at.startColumn : 0,
    entityId.test(caller) ? caller : "", detail.test(block) ? block : "",
    [...new Set(candidates.filter(id => entityId.test(id)))].slice(0, 8)];
  const bytes = size(row);
  if (sink.bytes + bytes <= maxBytes) {
    sink.bytes += bytes;
    sink.rows.push(row);
  }
}

export function finishSites(builder: object, totals: readonly Total[]): RelationSites | undefined {
  const sink = sessions.get(builder);
  sessions.delete(builder);
  if (!sink) return undefined;
  const sites: RelationSites = {version: 1, rows: sink.rows, total: totals.reduce((n, t) => n + t.count, 0)};
  return validateSites(sites, totals, sink.paths);
}

export function validateSites(raw: unknown, totals: readonly Total[], paths: ReadonlySet<string>): RelationSites {
  const data = raw as RelationSites;
  const remaining = new Map(totals.map(t => [t.primaryReason, t.count]));
  if (!data || data.version !== 1 || !Array.isArray(data.rows) || data.rows.length > maxRows ||
      data.total !== totals.reduce((n,t) => n + t.count, 0)) throw new Error("Invalid relation site inventory.");
  let bytes = 0;
  for (const row of data.rows as readonly Site[]) {
    if (!Array.isArray(row) || row.length !== 8) throw new Error("Invalid relation site.");
    const [producer, reason, path, line, column, caller, block, candidates] = row;
    const count = remaining.get(reason) ?? 0;
    bytes += size(row);
    if (!count || bytes > maxBytes || typeof producer !== "string" || !producer || !detail.test(producer) ||
        typeof path !== "string" || !paths.has(path) || !validPath(path) ||
        !validPosition(line) || (column !== 0 && !validPosition(column)) ||
        typeof caller !== "string" || (caller !== "" && !entityId.test(caller)) ||
        typeof block !== "string" || !detail.test(block) || !Array.isArray(candidates) ||
        candidates.length > 8 || !candidates.every(id => typeof id === "string" && entityId.test(id)))
      throw new Error("Invalid relation site or inconsistent totals.");
    remaining.set(reason, count - 1);
  }
  return {version: 1, rows: data.rows, total: data.total};
}

export interface SiteRequest {
  readonly snapshotId: string;
  readonly reason?: string | undefined;
  readonly path?: string | undefined;
  readonly callerId?: string | undefined;
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
}
export function sitePage(sites: RelationSites | undefined, snapshotId: string, request: SiteRequest) {
  if (!sites) throw new Error("Relation sites unavailable for this generation.");
  if (request.snapshotId !== snapshotId) throw new Error("Relation site generation changed. Check status again.");
  const {offset = 0, limit = 16} = request;
  if (!Number.isSafeInteger(offset) || offset < 0 || !validPosition(limit) || limit > 50)
    throw new Error("Invalid relation page bounds.");
  const rows = sites.rows.filter(([_, reason, path,,, caller]) =>
    (request.reason === undefined || reason === request.reason) &&
    (request.path === undefined || path === request.path) &&
    (request.callerId === undefined || caller === request.callerId));
  const entries = rows.slice(offset, offset + limit).map(([producer, reason, path, line, column, caller, block, targets]) =>
    ({producer, reason, path, line, ...(column ? {column} : {}), ...(caller ? {callerId: caller} : {}),
      ...(block ? {block} : {}), candidateIds: [...targets]}));
  return {snapshotId, matched: rows.length, unlocated: sites.total - sites.rows.length, entries,
    nextOffset: offset + limit < rows.length ? offset + limit : null};
}
