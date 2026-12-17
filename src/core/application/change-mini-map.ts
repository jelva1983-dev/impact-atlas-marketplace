import { localGaps } from "./input-coverage.js";
import type { AtlasIndex } from "./atlas-engine.js";
import type { GraphEntity } from "../domain/index.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import { stableId } from "../infrastructure/hash.js";
import { getDirectionalGraphEdgeIndex, getGraphEntityQueryIndex } from "./graph-query-index.js";
import { findMapReferences, mapDeclarations, parseMapFile } from "./map-source.js";

const maxFiles = 2048, maxBytes = 32 * 1024 * 1024, maxParsed = 160;
const maxFileBytes = 1024 * 1024;
const sourcePattern = /\.[cm]?[jt]sx?$/iu;
const excluded = /(?:^coverage\/|(^|\/)(?:node_modules|\.git|\.next|dist|build|vendor)(?:\/|$))/u;
// Cache only static analysis products. Current workspace validation, graph membership,
// page proofs, pin status and test outcomes are recomputed for every request.
type Declaration = NonNullable<ReturnType<typeof mapDeclarations>>;
type CachedMatch = { hash: string; match: Reference; cost: number };
type CheckInventory = {
  key: string;
  graph: Set<string>;
  guards: string[];
  paths: string[];
};
type ScanCache = {
  targetHash: string;
  local: Declaration;
  names: string;
  misses: Map<string, number>;
  matches: Map<string, CachedMatch>;
  versions: Map<string, { hash: string; values: string[] }>;
  inventory?: CheckInventory;
  bytes: number;
};
const scans = new Map<string, ScanCache>();
const maxEntries = 8, maxPerEntry = 2 * 1024 * 1024;
function saveMatch(cache: ScanCache, file: string, hash: string, match: Reference) {
  const size = Buffer.byteLength(JSON.stringify(match)) + Buffer.byteLength(file) + hash.length;
  const previous = cache.matches.get(file);
  if (previous) {
    cache.bytes -= previous.cost;
    cache.matches.delete(file);
  }
  if (cache.bytes + size > maxPerEntry || cache.matches.size >= maxParsed) return;
  cache.bytes += size;
  cache.matches.set(file, { hash, match, cost: size });
}
const validationPath = /(?:^|\/)(?:__tests__|tests?|specs?|scripts|integration|e2e|tools)(?:\/|$)|[.-](?:test|spec|qualification)\./iu;
type Row = { path: string; isTest: boolean };
type Reference = ReturnType<typeof findMapReferences>;
export type MapPin = { key: string; digest: string };
export type PinLookup = (key: string) => string | undefined;
export interface MapOptions {
  miniMap?: boolean | "auto" | undefined;
  mapCursor?: string | undefined;
  readPin?: PinLookup | undefined;
}
export interface MapScope {
  depth: number | undefined;
  limit: number | undefined;
  changed: boolean;
  truncated: boolean;
  signature: boolean;
  planned: number;
  directCallers: number;
  incomingHttp: boolean;
}

function graphVersions(index: AtlasIndex, file: string, cache: ScanCache) {
  const input = index.workspace.inputs.find(i=>i.state === "present" && i.path === file);
  if (!input || !sourcePattern.test(file) || excluded.test(file)) return [];
  const read = readBoundedTypeScriptSource(input, index.workspace.identity.root, maxFileBytes);
  if (!("text" in read)) return [];
  const prior = cache.versions.get(file);
  if (prior?.hash === input.contentHash) return prior.values;
  const parsed = parseMapFile(file, read.text);
  if (!parsed) return [];
  const values = findMapReferences(parsed, "", new Map()).versions;
  if (cache.versions.size >= 64) cache.versions.delete(cache.versions.keys().next().value!);
  if (values.length <= 64) cache.versions.set(file,{hash:input.contentHash,values});
  return values;
}

// Pins attest to reviewed source only. Keep the proof/cursor generation-bound.
// In a complete static graph a disconnected module need not invalidate a pin.
// Reach both callers and dependencies, including every symbol in a linked file.
function pinScope(index: AtlasIndex, files: string[]) {
  const {scope, graph, workspace} = index;
  if (index.completeness.state !== "complete" || scope.unknownRelations || scope.staleEvidence ||
      scope.truncated || scope.parseFailures.length || scope.skippedInputs.length ||
      scope.postgresBaselineId || graph.edges.length > 100_000 || workspace.inputs.length > 5000)
    return graph.snapshotId;
  const {entitiesByPath,entityById} = getGraphEntityQueryIndex(graph);
  const incoming = getDirectionalGraphEdgeIndex(graph,"reverse");
  const outgoing = getDirectionalGraphEdgeIndex(graph,"forward");
  const linked = new Set(files);
  let visits = 0;
  for (const path of linked) {
    const entities = entitiesByPath.get(path);
    if (!entities?.length || linked.size > 256) return graph.snapshotId;
    for (const {id} of entities) {
      for (const edges of [incoming.get(id), outgoing.get(id)]) {
        if (!edges) continue;
        for (const edge of edges) {
          if (++visits > 8192 || edge.relation === "observed_call" ||
              edge.evidence.some(e=>e.stale || e.confidence === "unknown")) return graph.snapshotId;
          if (edge.relation === "contains") continue;
          const other = entityById.get(edge.source === id ? edge.target : edge.source);
          const next = other?.attributes.path ?? other?.attributes.sourcePath;
          if (typeof next !== "string") return graph.snapshotId;
          linked.add(next);
          for (const item of edge.evidence) if (item.location) linked.add(item.location.path);
        }
      }
    }
  }
  return ["static-component-v1", scope.extractors, workspace.corpusAdmission,
    workspace.inputs.filter(i => linked.has(i.path) || !sourcePattern.test(i.path) ||
      /\.d\.[cm]?ts$/iu.test(i.path) || validationPath.test(i.path) || i.state !== "present")
      .map(i=>[i.path,i.state,i.contentHash])];
}

function collect(index: AtlasIndex, target: string, name: string) {
  const failed = new Set(index.scope.parseFailures.map(f=>f.path));
  if (failed.has(target)) return undefined;
  const input = index.workspace.inputs.find(i => i.state === "present" && i.path === target);
  if (!input || !sourcePattern.test(target) || excluded.test(target)) return undefined;
  const targetRead = readBoundedTypeScriptSource(input, index.workspace.identity.root, maxFileBytes);
  if (!("text" in targetRead)) return undefined;
  const domain = stableId("scan", JSON.stringify([index.workspace.identity.root, index.scope.projectId,
    index.scope.worktreeId, index.scope.profiles, index.scope.analysisContextId, index.scope.postgresBaselineId,
    index.workspace.corpusAdmission.policyVersion, index.scope.extractors.map(x=>[x.extractorId,x.extractorVersion]),target,name]));
  const previous = scans.get(domain);
  const targetReused = previous?.targetHash === input.contentHash;
  const source = targetReused ? undefined : parseMapFile(target, targetRead.text);
  const local = targetReused ? previous!.local : source && mapDeclarations(source, name);
  if (!local) return undefined;
  const names = [...local.entries.keys()];
  const namespace = JSON.stringify(names);
  const cache: ScanCache = previous?.names === namespace ? previous : {
    local, targetHash: input.contentHash, names: namespace, misses: new Map(),
    matches: new Map(), versions: new Map(), bytes: 0
  };
  cache.targetHash = input.contentHash;
  cache.local = local;
  scans.delete(domain);
  if (scans.size >= maxEntries) scans.delete(scans.keys().next().value!);
  scans.set(domain, cache);
  const misses = cache.misses;
  const refs: (Reference & { path: string; hash: string })[] = [];
  const candidates = index.workspace.inputs.filter(input => input.state === "present" && input.path !== target &&
    sourcePattern.test(input.path) && !excluded.test(input.path) &&
    (validationPath.test(input.path) || /(?:^|\/)(?:route|handler|controller)\.[cm]?[jt]sx?$/iu.test(input.path)));
  let bytes = 0, examined = 0, parsed = 0, unavailable = 0, cached = 0, reused = 0;
  const gaps: string[] = [];
  for (const input of candidates) {
    if (examined >= maxFiles || bytes >= maxBytes || parsed >= maxParsed) break;
    examined++;
    // Do not feed a failed extractor input back into the secondary parser.
    if (failed.has(input.path)) {
      unavailable++;
      if (gaps.length < 3) gaps.push(input.path);
      continue;
    }
    const size = misses.get(input.contentHash);
    if (size !== undefined && bytes + size <= maxBytes) {
      bytes += size;
      cached++;
      continue;
    }
    const read = readBoundedTypeScriptSource(input, index.workspace.identity.root, Math.min(maxBytes - bytes, maxFileBytes));
    if (!("text" in read)) {
      unavailable++;
      if (gaps.length < 3) gaps.push(input.path);
      continue;
    }
    bytes += read.buffer.length;
    if (!names.some(n => read.text.includes(n))) {
      if (misses.size >= maxFiles) misses.delete(misses.keys().next().value!);
      misses.set(input.contentHash, read.buffer.length);
      continue;
    }
    parsed++;
    const hit = cache.matches.get(input.path);
    let match: Reference;
    if (hit && hit.hash === input.contentHash) {
      match = hit.match;
      reused++;
    } else {
      const src = parseMapFile(input.path, read.text);
      if (!src) {
        unavailable++;
        if (gaps.length < 3) gaps.push(input.path);
        continue;
      }
      match = findMapReferences(src, target, local.entries);
      saveMatch(cache, input.path, input.contentHash, match);
    }
    if (match.calls.length || match.versions.length) refs.push({ path: input.path, hash: input.contentHash, ...match });
  }
  const tests = refs.filter(f => validationPath.test(f.path) && f.calls.length);
  const routes = refs.filter(f => !validationPath.test(f.path) && f.calls.length);
  const scan = { eligible: candidates.length, examined, cached, unread: candidates.length - examined, unavailable, gaps,
    targetReused, reusedAnalyses: reused, analyzed: parsed - reused };
  const key = stableId("guard", JSON.stringify([index.scope.projectId, index.scope.worktreeId,
    index.scope.profiles, target, name]));
  // Store hashes only. Any change is a request to review, never a successful test.
  const binding = pinScope(index, [target, ...tests.map(f=>f.path), ...routes.map(f=>f.path)]);
  const digest = stableId("evidence", JSON.stringify([key, binding, index.scope.analysisContextId,
    index.scope.postgresBaselineId, index.workspace.corpusAdmission.policyVersion,
    index.workspace.inputs.find(i => i.path === target)?.contentHash,
    [...tests, ...routes].map(f => [f.path, f.hash]).sort((a,b) => a[0]!.localeCompare(b[0]!))]));
  return { cache, local, tests, routes, scan, pin: { key, digest } };
}

function checkPin(pin: MapPin, lookup?: PinLookup) {
  if (!lookup) return "not_checked";
  try {
    const saved = lookup(pin.key);
    return !saved ? "not_pinned" : saved === pin.digest ? "same_source" : "review_changes";
  } catch { return "unavailable"; }
}

export function projectMiniMap(index: AtlasIndex, entity: GraphEntity, target: string,
  rows: readonly Row[], options: MapOptions, scope: MapScope, outcomes?: ReadonlyMap<string, string>) {
  const inputGaps = localGaps(index.scope,target,rows.map(r=>r.path),index.relationSites,entity.id);
  const data = entity.kind === "symbol" && index.scope.overlayFreshness === "fresh"
    ? collect(index, target, entity.name) : undefined;
  if (!data) {
    if (options.mapCursor) throw new RangeError("No current map for this cursor.");
    return { inputGaps, state: "unsupported_or_unavailable" as const, followUp: "inspect_source", mode: "manual" as const };
  }
  const { local, tests, routes, scan, pin } = data;
  const testsByPath = new Map(tests.map(t => [t.path, t]));
  const unexamined = scan.unread + scan.unavailable;
  // A new test trace or verified link can change the graph projection without
  // changing the generation. Keep the ordered membership in the cache key.
  const membership = rows.map(r => [r.path,r.isTest]);
  // Outcome is request-local. Never change cached ordering in place.
  const failed = outcomes ? [...outcomes].filter(([,v])=>v==="failed").map(([p])=>p).sort() : [];
  const inventoryKey = stableId("inventory", JSON.stringify([pin.digest, entity.id, membership]));
  const stored = data.cache.inventory;
  const inventoryReused = !unexamined && stored?.key === inventoryKey;
  let plan: CheckInventory;
  if (inventoryReused) {
    plan = stored;
  } else {
    const graph = new Set(rows.map(r => r.path));
    const guards = routes.flatMap(r => r.calls.flatMap(c => c.guard ? [c.guard.value] : []));
    const paths = [...tests.filter(t => !graph.has(t.path)).map(t => t.path),
      ...tests.filter(t => graph.has(t.path)).map(t => t.path),
      ...rows.filter(r => r.isTest && !testsByPath.has(r.path)).map(r => r.path)];
    plan = {key: inventoryKey,graph,guards,paths};
    if (!unexamined && Buffer.byteLength(JSON.stringify([membership,guards,paths])) <= 512 * 1024)
      data.cache.inventory = plan;
    else delete data.cache.inventory;
  }
  const { graph, guards, paths } = plan;
  const failedPaths = new Set(failed);
  const inventory = failed.length ? [...paths.filter(p=>failedPaths.has(p)),
    ...paths.filter(p=>!failedPaths.has(p))] : paths;
  const status = checkPin(pin, options.readPin);
  const proof = stableId("map-proof", JSON.stringify([index.graph.snapshotId, entity.id, pin]));
  const automatic = options.miniMap === "auto";
  const reasons = [
    ...(scope.signature ? ["signature_change"] : []),
    ...(inputGaps.callerMatches ? ["unresolved_caller_sites"] : []),
    ...(scope.planned > 1 ? ["multiple_files"] : []),
    ...(scope.truncated || unexamined ? ["limited_scan"] : []),
    ...(routes.length || scope.incomingHttp ? ["http"] : []),
    ...(local.operations.length ? ["rpc"] : []),
    ...(local.entries.size > 1 || scope.directCallers > 1 ? ["shared_symbol"] : []),
    ...(local.decisions.length > 4 || local.end - local.entries.get(entity.name)! >= 60 ? ["complex_body"] : []),
    ...(tests.length === 0 ? ["no_direct_check"] : []),
    ...(tests.some(t=>!graph.has(t.path)) ? ["outside_graph"] : []),
    ...(tests.some(t=>t.calls.some(c=>c.via !== "import")) ? ["indirect_loading"] : []),
    ...(status === "review_changes" || status === "unavailable" ? ["recheck"] : [])
  ];
  // The cheap mode is a presentation choice only. It never suppresses external
  // candidates, weak bindings, omissions, or a request for behavior verification.
  if (automatic && !reasons.length && tests.length === 1 && inventory.length <= 4 && !outcomes) {
    if (options.mapCursor !== undefined) throw new RangeError("No map continuation for a focused selection.");
    return { inputGaps, state: "focused" as const, mode: "B" as const, scan: {...scan,inventoryReused}, checkpoint: status,
      directCheck: tests[0]!.path, graphOnlyChecks: inventory.filter(file=>!testsByPath.has(file)),
      checks: inventory.length, nextCursor: null, proof,
      review: { required: true, reasons: ["verify_behavior", ...(index.completeness.state !== "complete" ? ["graph_gaps"] : [])] } };
  }
  if (outcomes) reasons.push("test_results");
  if (!reasons.length) reasons.push("multiple_checks");
  const pageSize = automatic ? 48 : 8;
  const pageKey = stableId("map", JSON.stringify([index.graph.snapshotId, entity.id, pin, inventoryKey, scope, pageSize, failed]));
  const match = options.mapCursor && /^(map:[0-9a-f]{24})\.(\d{1,8})$/u.exec(options.mapCursor);
  const offset = match ? Number(match[2]) : 0;
  if (options.mapCursor !== undefined && (!match || match[1] !== pageKey || !offset ||
    offset % pageSize || offset >= inventory.length)) throw new RangeError("Invalid map cursor for this scope.");
  return structuredClone({
    inputGaps, mode: "C" as const, selectionReasons: automatic ? reasons : ["forced"],
    state: "static_only" as const, scan: {...scan,inventoryReused}, checkpoint: unexamined ? "scan_incomplete" : status,
    review: { required: true, reasons: [
      ...(unexamined ? ["scan_gaps"] : []),
      ...(status === "review_changes" ? ["changed_evidence"] : []),
      ...(index.completeness.state !== "complete" ? ["graph_gaps"] : []),
      ...(tests.some(f => !graph.has(f.path)) ? ["outside_graph_candidates"] : []),
      "check_branch_and_assertions"
    ] },
    // Never offer to pin a partial scan or an intermediate page.
    ...(unexamined || offset + pageSize < inventory.length ? {} : { proof }),
    entries: [...local.entries].slice(0, 8), decisions: local.decisions.slice(0, 20),
    operations: local.operations.slice(0, 8),
    routes: routes.slice(0, 5).map(r => ({ path: r.path, calls: r.calls.slice(0, 3), more: Math.max(0, r.calls.length - 3) })),
    omitted: { entries: Math.max(0,local.entries.size-8), decisions: Math.max(0,local.decisions.length-20),
      operations: Math.max(0,local.operations.length-8), routes: Math.max(0,routes.length-5) },
    checks: inventory.length, outsideGraphReport: tests.filter(f => !graph.has(f.path)).length,
    candidates: inventory.slice(offset, offset + pageSize).map(file => {
      const t = testsByPath.get(file);
      const outcome = outcomes?.get(file) ?? "not_reported";
      if (!t) {
        const versions = guards.length ? graphVersions(index, file, data.cache) : [];
        return { path: file, basis: "graph_only", outcome,
          input: !versions.length || !guards.length ? "unknown" :
            versions.some(v => guards.includes(v)) ? "matching_literal" : "different_literals" };
      }
      return { path: file, basis: graph.has(file) ? "graph_and_source" : "source_candidate", outcome,
        calls: t.calls.slice(0, 4).map(c => [c.entry, c.line, c.via, c.load]),
        assertionSites: t.assertions.filter(a => a.expectedCalls !== undefined).slice(0, 2),
        assertions: t.assertions.length, moreCalls: Math.max(0, t.calls.length - 4) };
    }),
    nextCursor: offset + pageSize < inventory.length ? pageKey + "." + (offset + pageSize) : null
  });
}

export function verifyMapPin(index: AtlasIndex, entity: GraphEntity, target: string, proof: string): MapPin {
  const data = entity.kind === "symbol" && index.scope.overlayFreshness === "fresh" && collect(index, target, entity.name);
  if (!data || data.scan.unread || data.scan.unavailable ||
      stableId("map-proof", JSON.stringify([index.graph.snapshotId, entity.id, data.pin])) !== proof)
    throw new RangeError("Map proof must match a complete source scan of this target and generation.");
  return data.pin;
}
