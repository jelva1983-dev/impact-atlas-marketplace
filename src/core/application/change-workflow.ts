import { stableId } from "../infrastructure/hash.js";
import type { AtlasIndex } from "./atlas-engine.js";
import type { DependencyEdge, EntityId, GraphEntity } from "../domain/index.js";
import { EXTERNAL_MEMBER_REFERENCE, MEMBER_CALL_REFERENCE, type SourceLocation } from "../domain/evidence.js";
import {
  getDirectionalGraphEdgeIndex,
  getGraphEntityQueryIndex,
} from "./graph-query-index.js";
import { routineSourceMentions } from "./routine-source-mentions.js";
import { staticEvidenceConfidence } from "./active-reachability.js";
import { AmbiguousEntityReference, EntityNotFoundError, impactQuery, pathQuery, resolveEntityReference } from "./graph-queries.js";
import { compareWorkspacePlan, readWorkspaceTextChanges } from "../workspace/git-workspace.js";
import { normalizeWorkspaceRelativePath, readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import { inspectSelectedSites, type SiteInspectionMode } from "./selected-site-analysis.js";
import { ANDROID_HTTP_CONTRACT_CONDITION } from "./kotlin-http-contract-tests.js";
import {
  compareImpactRelations, compareImpactWorkspace, impactFileChange, impactInputHashes
} from "./change-impact-comparison.js";
import { compactContextFiles, MAX_CONTEXT_FILES, MAX_CONTEXT_RECEIPTS, projectVerifiedContext, type ContextAnchor } from "./verified-context.js";
import { rankSymbolsByDescription } from "./symbol-description-ranking.js";
import { sourceTextTestEdges } from "./source-text-test-evidence.js";
import { bindChangeTestResults, changeTestVerification, type ChangeTestResults } from "./change-test-results.js";
import { inspectIncomingHttp } from "./incoming-http-candidates.js";
import { kotlinReceiverEdges } from "./kotlin-receiver-evidence.js";
import { projectMiniMap, type MapOptions } from "./change-mini-map.js";
import { reviewRisk, versionChecks } from "./change-review.js";
import { mapReviewLeads } from "./map-review-leads.js";

function locationOf(index: AtlasIndex, entity: GraphEntity) {
  const incoming =
    getDirectionalGraphEdgeIndex(index.graph, "reverse").get(entity.id) ?? [];
  return incoming
    .find(
      (edge) =>
        edge.relation === "contains" && edge.evidence.some((e) => e.location),
    )
    ?.evidence.find((e) => e.location)?.location;
}

function describe(index: AtlasIndex, entity: GraphEntity) {
  const location = locationOf(index, entity);
  return {
    id: entity.id,
    name: entity.name,
    kind: entity.kind,
    path: String(entity.attributes.path ?? entity.attributes.sourcePath ?? location?.path ?? ""),
    line: location?.startLine ?? null,
  };
}

export function symbolsAt(
  index: AtlasIndex,
  path: string,
  first: number,
  last: number,
) {
  const entities =
    getGraphEntityQueryIndex(index.graph).entitiesByPath.get(path) ?? [];
  return entities.filter(
    (e) =>
      e.kind === "symbol" &&
      (
        getDirectionalGraphEdgeIndex(index.graph, "reverse").get(e.id) ?? []
      ).some(
        (edge) =>
          edge.relation === "contains" &&
          edge.evidence.some(
            ({ location: loc }) =>
              loc?.path === path &&
              loc.startLine <= last &&
              (loc.endLine ?? loc.startLine) >= first,
          ),
      ),
  );
}

export function entryPoints(index: AtlasIndex, input: string) {
  if (!input.trim() || input.length > 4096)
    throw new Error("Provide a locator of 1 to 4096 characters.");
  const add = (e: GraphEntity, reason: string) => ({
    ...describe(index, e),
    reason,
  });
  try {
    return [add(resolveEntityReference(index, input), "exact_locator")];
  } catch (error) {
    if (error instanceof AmbiguousEntityReference) return error.candidates.map(e => add(e, "ambiguous_locator"));
  }
  const query = getGraphEntityQueryIndex(index.graph);
  const hits = new Map<EntityId, ReturnType<typeof add>>();
  const normalized = input.replaceAll("\\", "/");
  for (const match of normalized.matchAll(
    /(?:^|[ (\n])([^()\n]+?):(\d+)(?::\d+)?(?=\)|\s|$)/g,
  )) {
    let file = match[1]!
      .trim()
      .replace(
        /^(?:at\s+|file:\/\/\/|webpack-internal:\/\/\/|webpack:\/\/\/)/,
        "",
      )
      .replace(/^\.\//, "");
    const root = index.workspace.identity.root.replaceAll("\\", "/") + "/";
    if (
      process.platform === "win32"
        ? file.toLowerCase().startsWith(root.toLowerCase())
        : file.startsWith(root)
    )
      file = file.slice(root.length);
    if (!query.entitiesByPath.has(file)) continue;
    const scoped = symbolsAt(index, file, Number(match[2]), Number(match[2]));
    for (const e of scoped.length
      ? scoped
      : (query.entitiesByPath.get(file) ?? []).filter((e) => e.kind === "file"))
      hits.set(
        e.id,
        add(
          e,
          scoped.length ? "stack_frame_in_declaration" : "stack_frame_file",
        ),
      );
  }
  if (hits.size) return [...hits.values()].slice(0, 8);
  const url =
    /^(?:(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\s+)?((?:https?:\/\/|\/)[^\s]*)$/i.exec(
      input.trim(),
    );
  if (url) {
    if (!URL.canParse(url[2]!, "http://atlas.invalid")) return [];
    const actual = new URL(url[2]!, "http://atlas.invalid").pathname
      .split("/")
      .filter(Boolean);
    for (const e of index.graph.entities) {
      if (e.kind !== "route") continue;
      const route = /^(\w+)\s+(\/.*)$/.exec(e.name);
      if (!route || (url[1] && route[1] !== url[1].toUpperCase())) continue;
      const pattern = route[2]!.split("/").filter(Boolean);
      if (
        pattern.every(
          (p, i) =>
            /^\[\[\.\.\..+\]\]$/.test(p) ||
            (/^\[\.\.\..+\]$/.test(p) && i < actual.length) ||
            (i < actual.length && (/^\[[^\]]+\]$/.test(p) || p === actual[i])),
        ) &&
        (pattern.length === actual.length ||
          /\[\.\.\./.test(pattern.at(-1) ?? ""))
      )
        hits.set(e.id, add(e, "route_pattern"));
    }
    return [...hits.values()].slice(0, 8);
  }
  return rankSymbolsByDescription(index.graph.entities, input).map(entity => add(entity, "identifier_words"));
}

function step(edge: DependencyEdge) {
  const active = edge.evidence.filter(item => !item.stale);
  const e = active.find(item => item.confidence === "confirmed" && item.location) ??
    active.find(item => item.location) ?? active[0];
  return {
    source: edge.source,
    target: edge.target,
    relation: edge.relation,
    confidence: e?.confidence ?? "unknown",
    provenance: e?.provenance ?? null,
    location: e?.location ?? null,
    ...(e && e.confidence !== "confirmed" ? { qualification: e.detail ?? e.kind } : {}),
  };
}

type ImpactSite = {
  path: string;
  line: number;
  column: number;
  endLine: number;
  relation: DependencyEdge["relation"];
  direct: boolean;
  confirmed: boolean;
  edge: DependencyEdge;
  remaining: readonly DependencyEdge[];
};

function recordImpactSites(
  edge: DependencyEdge,
  remaining: readonly DependencyEdge[],
  profiles: readonly string[],
  sites: Map<string, ImpactSite>
) {
  if (edge.relation === "contains") return;
  const direct = remaining.length === 0;
  for (const item of edge.evidence) {
    const loc = item.location;
    if (!loc?.path || item.stale || !profiles.includes(item.profile)) continue;
    const key = JSON.stringify([loc.path, loc.startLine, loc.startColumn]);
    const confirmed = item.confidence === "confirmed";
    const previous = sites.get(key);
    if (!previous || (direct && !previous.direct) ||
        (direct === previous.direct && (confirmed && !previous.confirmed ||
          confirmed === previous.confirmed && signatureRelation(edge.relation) && !signatureRelation(previous.relation)))) {
      sites.set(key, { path: loc.path, line: loc.startLine, column: loc.startColumn, endLine: loc.endLine ?? loc.startLine,
        relation: edge.relation, direct, confirmed, edge, remaining });
    }
  }
}

function collectReviewImpact(
  index: AtlasIndex,
  seeds: readonly GraphEntity[],
  maxDepth = 7,
  limit = 150,
  cursor?: string,
  evidenceFiles?: Set<string>,
  sites?: Map<string, ImpactSite>,
  relations?: Map<string, DependencyEdge>,
) {
  if (
    !Number.isInteger(maxDepth) ||
    maxDepth < 0 ||
    maxDepth > 20 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw new Error("Invalid review traversal bounds.");
  // Cursors identify an immutable traversal and never grant access to another seed or workspace.
  const pageKey = stableId("page", JSON.stringify([index.graph.snapshotId, seeds.map(seed => seed.id), maxDepth, limit,
    ...(index.sourceLinkProjection === undefined ? [] : [index.sourceLinkProjection])]));
  const pageSize = 12;
  let offset = 0;
  if (cursor !== undefined) {
    const match = /^(page:[0-9a-f]{24})\.(\d{1,9})$/.exec(cursor);
    if (!match || match[1] !== pageKey || Number(match[2]) % pageSize !== 0)
      throw new RangeError("Invalid cursor for this generation, seed or traversal bounds.");
    offset = Number(match[2]);
  }
  const reverse = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const sourceTests = maxDepth === 0 ? undefined : sourceTextTestEdges(index, seeds.slice(0, limit));
  const kotlinCalls = maxDepth === 0 ? undefined : kotlinReceiverEdges(index, seeds.slice(0, limit));
  const incoming = (target: EntityId) => {
    const indexed = reverse.get(target) ?? [];
    const tests = sourceTests?.get(target);
    const calls = kotlinCalls?.get(target);
    return tests || calls ? [...indexed, ...tests ?? [], ...calls ?? []] : indexed;
  };
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  const queue = seeds
    .slice(0, limit)
    .map((e) => ({ e, path: [] as DependencyEdge[] }));
  const seen = new Set(queue.map((x) => x.e.id));
  const tests = new Map<
    string,
    {
      test: ReturnType<typeof describe>;
      reason: string;
      chain: ReturnType<typeof step>[];
    }
  >();
  const consumers: (ReturnType<typeof describe> & {
    direct: boolean;
    chain: ReturnType<typeof step>[];
  })[] = [];
  const byConsumer = new Map<EntityId, typeof consumers[number]>();
  const seedCount = seen.size;
  function boundary(at: GraphEntity, next: GraphEntity, edge: DependencyEdge, depth: number, reason: "entities" | "depth") {
    const witness = step(edge);
    return { at: at.id, next: next.id, relation: edge.relation, reason, nextDepth: depth,
      current: describe(index, at), neighbor: describe(index, next),
      location: witness.location, confidence: witness.confidence };
  }
  const frontier: ReturnType<typeof boundary>[] = [];
  const examplesByLimit: Partial<Record<"entities" | "depth", ReturnType<typeof boundary>>> = {};
  let frontierCount = 0;
  const frontierNeighbors = new Set<EntityId>();
  const bounds = { omittedSeeds: Math.max(0, seeds.length - limit), depth: 0, entities: 0 };
  let truncated = bounds.omittedSeeds > 0;
  const seedIds = new Set(queue.map(item => item.e.id));
  const catalogReceipts = new Set<EntityId>();
  const receiptExamples: {id: EntityId; name: string}[] = [];
  const isReceiptReference = (edge: DependencyEdge) => edge.relation === "references" &&
    entities.get(edge.source)?.attributes.objectKind === "catalog_receipt" && !seedIds.has(edge.source);
  const direct = new Set<EntityId>();
  // A generated schema can be imported by hundreds of modules. Follow executable
  // paths and their tests before spending the shared budget on broad references.
  const executable = new Set(["calls", "observed_call", "executes", "tests"]);
  // Reserve the first hop before the executable pass spends slots on indirect
  // callers. Within the hard limit every direct relationship gets first claim.
  const pendingDirect = new Set<EntityId>();
  for (const seed of queue) {
    for (const edge of incoming(seed.e.id)) {
      if (edge.relation !== "contains" && edge.relation !== "exports" && !isReceiptReference(edge) && !seen.has(edge.source) &&
          entities.has(edge.source) && edge.evidence.some(item => !item.stale)) pendingDirect.add(edge.source);
    }
  }
  // When the first hop alone exceeds the budget, reserving all of it would
  // starve executable witnesses (including tests) before any can be reached.
  const reserveDirect = pendingDirect.size <= limit - seen.size;
  const hasRoom = (id: EntityId) => seen.has(id) || (seen.size < limit &&
    (!reserveDirect || pendingDirect.has(id) || seen.size + pendingDirect.size < limit));
  const visitedTests = new Set<EntityId>();
  const memberScopedFiles = new Set<string>();
  for (const pass of ["executable", "member", "all"] as const) {
    // Imports of an entire generated schema do not identify which member the
    // importer uses. Spend the bounded search on independent paths first.
    if (pass === "all" && evidenceFiles) {
      for (const path of evidenceFiles) memberScopedFiles.add(path);
      for (const consumer of consumers) if (consumer.path) memberScopedFiles.add(consumer.path);
      for (const { test } of tests.values()) if (test.path) memberScopedFiles.add(test.path);
    }
    if (pass !== "executable") {
      queue.splice(0, queue.length, ...seeds.slice(0,limit).map(e => ({e, path: []})));
    }
    const scheduled = new Set(queue.map(item => item.e.id));
    for (let i = 0; i < queue.length; i++) {
      const { e, path } = queue[i]!;
      for (const edge of incoming(e.id)) {
        if (
          (pass === "executable" && !executable.has(edge.relation)) ||
          edge.relation === "contains" ||
          edge.relation === "exports" ||
          !edge.evidence.some((x) => !x.stale)
        )
          continue;
        const from = entities.get(edge.source);
        if (!from) continue;
        // Reconciliation attaches receipts to both a catalog object and its
        // source artifacts. They describe evidence, not project consumers.
        if (isReceiptReference(edge)) {
          if (pass === "all" && !catalogReceipts.has(from.id)) {
            catalogReceipts.add(from.id);
            if (receiptExamples.length < 4) receiptExamples.push({id:from.id,name:from.name});
          }
          continue;
        }
        if (pass === "member" && edge.relation === "references" &&
            (from.kind === "generated_artifact" || from.kind === "symbol") &&
            edge.evidence.every(item => item.stale || item.sourceTruthClass === "SOURCE_GENERATED_TYPE")) continue;
        if (evidenceFiles && path.length < maxDepth && hasRoom(from.id)) {
          for (const evidence of edge.evidence) {
            if (!evidence.stale && evidence.location?.path) evidenceFiles.add(evidence.location.path);
          }
          if (sites) recordImpactSites(edge, path, index.scope.profiles, sites);
          relations?.set(edge.id, edge);
        }
        const explicitTest = edge.relation === "tests";
        if (seedIds.has(e.id) && !explicitTest) direct.add(from.id);
        if (explicitTest && visitedTests.has(from.id) && path.length >= maxDepth) continue;
        if (seen.has(from.id) && !explicitTest && (byConsumer.has(from.id) || seedIds.has(from.id))) {
          const existing = byConsumer.get(from.id);
          if (existing && path.length + 1 < existing.chain.length) existing.chain = [edge, ...path].map(step);
          if (pass !== "executable" && existing && !scheduled.has(from.id) && path.length < maxDepth) {
            queue.push({e: from, path:[edge,...path]});
            scheduled.add(from.id);
          }
          continue;
        }
        if (
          path.length >= maxDepth ||
          !hasRoom(from.id)
        ) {
          if (pass !== "all") continue; // Count blocked edges only on the inclusive pass.
          truncated = true;
          const reason = path.length >= maxDepth ? "depth" : "entities";
          bounds[reason]++;
          frontierNeighbors.add(from.id);
          const onPage = frontierCount++ >= offset && frontier.length < pageSize;
          if (onPage || !examplesByLimit[reason]) {
            const stop = boundary(e, from, edge, path.length + 1, reason);
            examplesByLimit[reason] ??= stop;
            if (onPage) frontier.push(stop);
          }
          continue;
        }
        const chain = [edge, ...path];
        if (explicitTest) {
          visitedTests.add(from.id);
          const candidate = describe(index, from);
          const key = candidate.path || candidate.id;
          if (!tests.has(key) || chain.length < tests.get(key)!.chain.length)
            tests.set(key, {
              test: candidate,
              reason: "indexed_test_relationship",
              chain: chain.map(step),
            });
        }
        if (seen.has(from.id) && explicitTest) continue;
        seen.add(from.id);
        pendingDirect.delete(from.id);
        if (!explicitTest) {
          const consumer = { ...describe(index, from), direct: false, chain: chain.map(step) };
          consumers.push(consumer);
          byConsumer.set(from.id, consumer);
          queue.push({ e: from, path: chain });
          scheduled.add(from.id);
        }
      }
    }
  }
  for (const consumer of consumers) consumer.direct = direct.has(consumer.id);
  const relevantPaths = new Set<string>(evidenceFiles);
  for (const id of seen) {
    const attributes = entities.get(id)?.attributes;
    const file = attributes?.path ?? attributes?.sourcePath;
    if (typeof file === "string") relevantPaths.add(file);
  }
  const inputGaps = [
    ...index.scope.parseFailures.filter(item => relevantPaths.has(item.path)).map(item =>
      ({ path: item.path, reason: item.message, analyzer: item.extractorId })),
    ...index.scope.skippedInputs.filter(item => item.impact === "unknown_impact" && relevantPaths.has(item.path))
      .map(item => ({ path: item.path, reason: item.reason, analyzer: null }))
  ];
  consumers.sort((a, b) => Number(b.direct) - Number(a.direct) || a.chain.length - b.chain.length);
  const rankedTests = [...tests.values()].sort((a, b) => a.chain.length - b.chain.length);
  const totalRows = Math.max(consumers.length, rankedTests.length, frontierCount);
  if (offset && offset >= totalRows) throw new RangeError("Cursor exceeds the last result.");
  const nextCursor = offset + pageSize < totalRows ? pageKey + "." + (offset + pageSize) : null;
  return {
    inputGaps: inputGaps.slice(0, 8), additionalInputGaps: Math.max(0, inputGaps.length - 8),
    generation: index.graph.snapshotId,
    revision: index.scope.revision,
    profile: index.scope.profiles,
    completeness: index.completeness.state,
    freshness: index.scope.overlayFreshness,
    seedCount: seeds.length,
    affectedCount: seen.size - seedIds.size,
    directConsumers: consumers.filter(c => c.direct).length,
    indirectConsumers: consumers.filter(c => !c.direct).length,
    bounds: { ...bounds, maxDepth, maxEntities: limit,
      omittedConsumers: Math.max(0, consumers.length - offset - pageSize), omittedTests: Math.max(0, tests.size - offset - pageSize) },
    catalogEvidence: {receiptCount: catalogReceipts.size, examples: receiptExamples},
    frontier, examplesByLimit, distinctFrontierNeighbors: frontierNeighbors.size, memberScopedFiles,
    page: { offset, size: pageSize, nextCursor, totalConsumers: consumers.length, totalTests: tests.size, totalFrontier: frontierCount },
    consumers,
    tests: rankedTests,
    truncated: truncated || consumers.length > 12 || tests.size > 12,
    gaps: [
      ...(tests.size ? [] : ["no_indexed_test_path"]),
      ...(index.completeness.state === "complete"
        ? []
        : ["graph_coverage_incomplete"]),
      ...(truncated ? ["traversal_bound_reached"] : []),
      ...(consumers.length > 12 || tests.size > 12 ? ["display_limit_reached"] : []),
    ],
  };
}

export function reviewImpact(
  index: AtlasIndex, seeds: readonly GraphEntity[], maxDepth = 7, limit = 150, cursor?: string,
) {
  const impact = collectReviewImpact(index, seeds, maxDepth, limit, cursor);
  const { offset, size } = impact.page;
  const { memberScopedFiles: _fileEvidence, ...detail } = impact;
  return { ...detail, consumers: impact.consumers.slice(offset, offset + size), tests: impact.tests.slice(offset, offset + size) };
}

// Preserve distinct call sites even if reverse traversal visits the same caller once.
function incomingSites(index: AtlasIndex, entity: GraphEntity) {
  const incoming = getDirectionalGraphEdgeIndex(index.graph, "reverse").get(entity.id) ?? [];
  const sites = new Map<string, { caller: EntityId; relation: string; location: NonNullable<DependencyEdge["evidence"][number]["location"]>; confidence: string }>();
  for (const edge of incoming) {
    if (!["calls","may_call","executes","tests","references"].includes(edge.relation)) continue;
    for (const item of edge.evidence) {
      if (!item.location || item.stale) continue;
      const key = JSON.stringify([edge.source, edge.relation, item.location]);
      const previous = sites.get(key);
      if (!previous || item.confidence === "confirmed") {
        sites.set(key, { caller: edge.source, relation: edge.relation, location: item.location, confidence: item.confidence });
      }
    }
  }
  return { incomingSiteCount: sites.size, incomingSites: [...sites.values()].slice(0, 12), incomingSitesTruncated: sites.size > 12 };
}

function selectDiagnosticEntity(index: AtlasIndex, input: string) {
  const candidates = entryPoints(index, input);
  const best = candidates[0];
  const selected =
    candidates.length === 1 && best?.reason !== "identifier_words"
      ? best
      : undefined;
  const entity = selected
    ? getGraphEntityQueryIndex(index.graph).entityById.get(selected.id)
    : undefined;
  const selection = entity ? "resolved" as const : candidates.length ? "choose_candidate" as const : "no_match" as const;
  return { candidates, entity, selection };
}

function impactSeeds(index: AtlasIndex, entity: GraphEntity, changed = false) {
  const file = entity.kind === "file" ? describe(index, entity).path : undefined;
  if (!file) {
    if (changed) throw new RangeError("Working-tree change scope requires an indexed file path.");
    return { seeds: [entity], changes: undefined };
  }
  const reverse = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const declarations = (getGraphEntityQueryIndex(index.graph).entitiesByPath.get(file) ?? [])
    .filter(item => item.id !== entity.id && item.kind !== "file" && item.kind !== "repository")
    .map(item => {
      const location = (reverse.get(item.id) ?? [])
        .filter(edge => edge.relation === "contains" || edge.relation === "exposes")
        .flatMap(edge => edge.evidence)
        .find(evidence => !evidence.stale && evidence.location?.path === file)?.location;
      return { item, location };
    });
  const wholeFile = [entity, ...declarations.map(entry => entry.item)];
  if (!changed) return { seeds: wholeFile, changes: undefined };
  const changes = readWorkspaceTextChanges(index.workspace, file);
  const selected = new Set<EntityId>();
  const spans = declarations.flatMap(({ item, location }) => location ? [{
    id: item.id, first: location.startLine, last: location.endLine ?? location.startLine
  }] : []).sort((a, b) => a.first - b.first);
  // Narrow only when every changed line is mapped. Module-level edits can alter
  // imports or initialization for every declaration in the file.
  const allMapped = changes.ranges.length > 0 && changes.ranges.every(({ first, last }) => {
    let covered = first - 1;
    for (const span of spans) {
      if (span.last < first || span.first > last) continue;
      selected.add(span.id);
      if (span.first <= covered + 1) covered = Math.max(covered, span.last);
    }
    return covered >= last;
  });
  return {
    seeds: allMapped ? wholeFile.filter(item => selected.has(item.id)) : wholeFile,
    changes: {
      state: changes.state,
      scope: allMapped ? "changed_declarations" as const : "whole_file" as const,
      ranges: changes.ranges.length,
      ...(changes.reason === undefined ? {} : { reason: changes.reason }),
      ...(changes.comparison === undefined ? {} : { comparison: changes.comparison }),
      baselineReviewNeeded: changes.hasRemovedLines || changes.state === "unavailable"
    }
  };
}

interface ImpactFile {
  readonly path: string;
  readonly directRelations: Set<string>;
  onConfirmedTestChain: boolean;
  isTest: boolean;
  httpContractTest?: true;
}

// Follow only confirmed static call edges between entities admitted by the bounded traversal.
// The shortest general-purpose navigation path can contain an import or a "may" edge.
function confirmedTestChainFiles(
  index: AtlasIndex, seeds: readonly GraphEntity[], consumers: ReadonlySet<EntityId>, testPaths: ReadonlySet<string>, maxDepth: number, profile: string,
) {
  const reverse = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  const queue = seeds.map(seed => seed.id);
  const distance = new Map<EntityId, number>(queue.map(id => [id, 0]));
  const parents = new Map<EntityId, DependencyEdge[]>();
  const witnesses = new Map<string, { depth: number; edges: DependencyEdge[] }>();
  for (let i = 0; i < queue.length; i++) {
    const target = queue[i]!;
    const depth = distance.get(target)! + 1;
    if (depth > maxDepth) continue;
    for (const edge of reverse.get(target) ?? []) {
      if (!["calls", "executes", "tests"].includes(edge.relation) ||
          !edge.evidence.some(item => !item.stale && item.profile === profile && item.confidence === "confirmed")) continue;
      if (edge.relation === "tests") {
        const test = entities.get(edge.source);
        if (!test) continue;
        const path = describe(index, test).path;
        if (!testPaths.has(path)) continue;
        const existing = witnesses.get(path);
        if (!existing) witnesses.set(path, { depth, edges: [edge] });
        else if (existing.depth === depth) existing.edges.push(edge);
      } else if (consumers.has(edge.source)) {
        if (!distance.has(edge.source)) {
          distance.set(edge.source, depth);
          parents.set(edge.source, []);
          queue.push(edge.source);
        }
        if (distance.get(edge.source) === depth) parents.get(edge.source)!.push(edge);
      }
    }
  }

  const files = new Set(witnesses.keys());
  const used = new Set<EntityId>();
  const trace: DependencyEdge[] = [...witnesses.values()].flatMap(value => value.edges);
  for (let i = 0; i < trace.length; i++) {
    const edge = trace[i]!;
    for (const evidence of edge.evidence) {
      if (!evidence.stale && evidence.profile === profile && evidence.confidence === "confirmed" && evidence.location?.path)
        files.add(evidence.location.path);
    }
    if (used.has(edge.target)) continue;
    used.add(edge.target);
    trace.push(...(parents.get(edge.target) ?? []));
  }
  return files;
}

type ContextSite = Pick<ImpactSite, "path" | "line" | "column" | "endLine" | "relation" | "edge">;
type ContextScope = { targetPath: string; files?: readonly string[] | undefined };

function materializeFileImpact(index: AtlasIndex, seeds: readonly GraphEntity[], requestedDepth?: number,
  requestedEntities?: number, relations?: Map<string, DependencyEdge>, context?: ContextScope) {
  let maxDepth = requestedDepth ?? 7;
  let maxEntities = requestedEntities ?? 150;
  const evidenceFiles = new Set<string>();
  const sites = new Map<string, ImpactSite>();
  let traversal = collectReviewImpact(index, seeds, maxDepth, maxEntities, undefined, evidenceFiles, sites, relations);
  const initialBounds = {maxDepth, maxEntities, depthStops: traversal.bounds.depth, entityStops: traversal.bounds.entities,
    omittedSeeds: traversal.bounds.omittedSeeds};
  const expanded = requestedDepth === undefined && requestedEntities === undefined &&
    (initialBounds.depthStops > 0 || initialBounds.entityStops > 0 || initialBounds.omittedSeeds > 0);
  if (expanded) {
    maxDepth = 20;
    maxEntities = 1000;
    evidenceFiles.clear();
    sites.clear();
    relations?.clear();
    traversal = collectReviewImpact(index, seeds, maxDepth, maxEntities, undefined, evidenceFiles, sites, relations);
  }
  const admittedSeeds = seeds.slice(0, maxEntities);
  const files = new Map<string, ImpactFile>();
  function file(path: string): ImpactFile {
    let item = files.get(path);
    if (!item) {
      item = { path, directRelations: new Set(), onConfirmedTestChain: false, isTest: false };
      files.set(path, item);
    }
    return item;
  }

  for (const path of evidenceFiles) file(path);
  // Publication points from the declaration to the exporting module. A
  // cross-file re-export is a review site even without a call in the barrel.
  const outgoing = getDirectionalGraphEdgeIndex(index.graph, "forward");
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  for (const seed of admittedSeeds) {
    if (seed.kind !== "symbol" || maxDepth === 0) continue;
    for (const edge of outgoing.get(seed.id) ?? []) {
      if (edge.relation !== "exports") continue;
      const barrel = entities.get(edge.target);
      const path = barrel?.attributes.path;
      if (barrel?.kind !== "module" || typeof path !== "string" || path === seed.attributes.path) continue;
      const witnesses = edge.evidence.filter(item => !item.stale && index.scope.profiles.includes(item.profile) && item.location?.path === path);
      if (!witnesses.length) continue;
      if (witnesses.some(item => item.confidence === "confirmed")) file(path).directRelations.add("exports");
      else file(path);
      traversal.memberScopedFiles.add(path);
      recordImpactSites(edge, [], index.scope.profiles, sites);
      relations?.set(edge.id, edge);
    }
  }
  const direct = new Map<EntityId, string>();
  for (const consumer of traversal.consumers) {
    if (consumer.path) file(consumer.path);
    if (consumer.direct) direct.set(consumer.id, consumer.path);
  }
  // Use the evidence on the edge to this seed. A caller's representative chain may use another relation.
  const reverse = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  for (const seed of admittedSeeds) for (const edge of reverse.get(seed.id) ?? []) {
    const callerPath = direct.get(edge.source);
    if (callerPath === undefined || ["contains", "exports", "tests"].includes(edge.relation)) continue;
    for (const evidence of edge.evidence) {
      if (evidence.stale) continue;
      const site = evidence.location?.path;
      if (site) file(site);
      if (evidence.confidence === "confirmed" && index.scope.profiles.includes(evidence.profile)) {
        if (site) file(site).directRelations.add(edge.relation);
        if (callerPath) file(callerPath).directRelations.add(edge.relation);
      }
    }
  }

  const testPaths = new Set<string>();
  const seedIds = new Set(admittedSeeds.map(seed => seed.id));
  const includedConsumers = new Set(traversal.consumers.map(item => item.id));
  const contractPriorities = new Set<string>();
  for (const { test, chain } of traversal.tests) {
    if (test.path) {
      file(test.path).isTest = true;
      testPaths.add(test.path);
      for (const edge of outgoing.get(test.id) ?? []) {
        if (edge.relation !== "tests" || edge.condition !== ANDROID_HTTP_CONTRACT_CONDITION ||
            !edge.evidence.some(item => !item.stale && index.scope.profiles.includes(item.profile))) continue;
        if (seedIds.has(edge.target)) contractPriorities.add(test.path);
        if (seedIds.has(edge.target) || includedConsumers.has(edge.target)) file(test.path).httpContractTest = true;
      }
    }
    for (const step of chain) {
      if (step.location?.path) file(step.location.path);
    }
  }
  for (const profile of index.scope.profiles) {
    for (const path of confirmedTestChainFiles(index, admittedSeeds, includedConsumers, testPaths, maxDepth, profile))
      file(path).onConfirmedTestChain = true;
  }

  // A source edge can reach a test file without reaching a "tests" edge
  // (e.g. an inherited method). Classify the file without upgrading its path.
  const {entitiesByPath} = getGraphEntityQueryIndex(index.graph);
  let totalTests = traversal.page.totalTests;
  for (const row of files.values()) {
    if (!row.isTest && entitiesByPath.get(row.path)?.some(entity => entity.kind === "test")) {
      row.isTest = true;
      totalTests++;
    }
  }
  const rows = [...files.values()].map(item => ({ ...item,
    onlyViaAggregateSchema: !traversal.memberScopedFiles.has(item.path), directRelations: [...item.directRelations].sort(),
    verifyFirst: item.directRelations.size > 0 || item.onConfirmedTestChain || contractPriorities.has(item.path) }));
  const hasPriorityFiles = rows.some(row => row.verifyFirst);
  const verificationStrategy = rows.length === 0 ? "no_files_in_scope" : contractPriorities.size > 0 ?
    "direct_http_contract" : hasPriorityFiles ? "confirmed_relations" : "all_files";
  if (!hasPriorityFiles) for (const row of rows) row.verifyFirst = true;
  const traversalTruncated = traversal.bounds.depth > 0 || traversal.bounds.entities > 0 ||
    traversal.bounds.omittedSeeds > 0;
  rows.sort((a, b) => Number(b.verifyFirst) - Number(a.verifyFirst) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const firstEvidence = new Map<string, ImpactSite>();
  const signatureEvidence = new Map<string, ImpactSite>();
  const fileSites = new Map<string, { count: number; sites: ImpactSite[] }>();
  const contextPaths = context && new Set(context.files ??
    [...new Set([context.targetPath, ...rows.map(row => row.path)].filter(Boolean))].slice(0, MAX_CONTEXT_FILES));
  const contextSites = new Map<string, ContextSite[]>();
  const locations = { directConfirmed: 0, directPossible: 0, indirectConfirmed: 0, indirectPossible: 0 };
  const rank = (item: ImpactSite) => Number(item.direct) * 4 + Number(item.confirmed) * 2 +
    Number(item.relation !== "imports");
  const memberSeed = admittedSeeds.some(seed => seed.attributes.typeMember);
  const signatureRank = (site: ImpactSite) => (memberSeed && site.direct ? 16 : 0) +
    (signatureRelation(site.relation) ? 8 : 0) +
    Number(site.direct) * 4 + Number(site.confirmed) * 2 + Number(site.relation === "calls");
  for (const site of sites.values()) {
    if (contextPaths?.has(site.path)) {
      const { path, line, column, endLine, relation, edge } = site;
      const list = contextSites.get(path);
      if (list) list.push({ path, line, column, endLine, relation, edge });
      else contextSites.set(path, [{ path, line, column, endLine, relation, edge }]);
    }
    locations[site.direct
      ? site.confirmed ? "directConfirmed" : "directPossible"
      : site.confirmed ? "indirectConfirmed" : "indirectPossible"]++;
    const previous = firstEvidence.get(site.path);
    if (!previous || rank(site) > rank(previous)) firstEvidence.set(site.path, site);
    const signatureSite = signatureEvidence.get(site.path);
    if (!signatureSite || signatureRank(site) > signatureRank(signatureSite)) signatureEvidence.set(site.path, site);
    let file = fileSites.get(site.path);
    if (!file) {
      file = { count: 0, sites: [] };
      fileSites.set(site.path, file);
    }
    file.count++;
    const sameLine = file.sites.findIndex(item => item.line === site.line);
    if (sameLine >= 0 && rank(file.sites[sameLine]!) >= rank(site)) continue;
    if (sameLine >= 0) file.sites.splice(sameLine, 1);
    if (file.sites.length < 3 || rank(site) > rank(file.sites[2]!)) {
      file.sites.push(site);
      file.sites.sort((a, b) => rank(b) - rank(a) || a.line - b.line);
      file.sites.length = Math.min(file.sites.length, 3);
    }
  }
  const examined = new Set([...admittedSeeds.map(seed => seed.id), ...includedConsumers, ...traversal.tests.map(item => item.test.id)]);
  const boundaryCounts = { dynamic: 0, external: 0 };
  const examples: { kind: keyof typeof boundaryCounts; path?: string; line?: number; relation: string; needs: string }[] = [];
  for (const id of examined) for (const edge of outgoing.get(id) ?? []) {
    const endpoint = entities.get(edge.target);
    if (!endpoint) continue;
    const evidence = edge.evidence.find(item => !item.stale && index.scope.profiles.includes(item.profile));
    if (!evidence) continue;
    const dynamic = endpoint.attributes.dynamic === true || endpoint.attributes.resolution === "unknown" ||
      endpoint.attributes.certainty === "unknown" || endpoint.attributes.terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED";
    const kind = dynamic ? "dynamic" : endpoint.kind === "external_service" ? "external" : undefined;
    if (!kind) continue;
    boundaryCounts[kind]++;
    if (examples.filter(item => item.kind === kind).length < 2 && !examples.some(item => item.kind === kind &&
      item.path === evidence.location?.path && item.line === evidence.location?.startLine)) examples.push({ kind, relation: edge.relation,
      ...(evidence.location ? { path: evidence.location.path, line: evidence.location.startLine } : {}),
      needs: dynamic ? "target binding for the selected runtime/profile" : "implementation or contract of the external target" });
  }
  const examinedScope = { entities: examined.size, frontierNeighbors: traversal.distinctFrontierNeighbors,
    inputGaps: traversal.inputGaps.length + traversal.additionalInputGaps, outgoingBoundaries: boundaryCounts, examples };
  return { rows, totalTests, locations, firstEvidence, signatureEvidence, fileSites, contextSites, examinedScope, traversal, traversalTruncated, verificationStrategy, expanded,
    initialBounds, maxDepth, maxEntities };
}

const fileImpactCache = new WeakMap<AtlasIndex["graph"], Map<string, ReturnType<typeof materializeFileImpact>>>();

function getFileImpact(index: AtlasIndex, seeds: readonly GraphEntity[], maxDepth?: number, maxEntities?: number,
  context?: ContextScope) {
  if (index.scope.overlayFreshness !== "fresh")
    return materializeFileImpact(index, seeds, maxDepth, maxEntities, undefined, context);
  let cache = fileImpactCache.get(index.graph);
  if (!cache) { cache = new Map(); fileImpactCache.set(index.graph, cache); }
  const key = JSON.stringify([seeds.map(seed => seed.id), maxDepth, maxEntities, index.completeness.state, context]);
  const existing = cache.get(key);
  if (existing) return existing;
  const result = materializeFileImpact(index, seeds, maxDepth, maxEntities, undefined, context);
  if (cache.size === 8) cache.delete(cache.keys().next().value!);
  cache.set(key, result);
  return result;
}

function dispatchKey(location: SourceLocation, profile: string) {
  return JSON.stringify([location.path, location.startLine, location.startColumn,
    location.endLine, location.endColumn, profile]);
}

// Query only the callers of this member. Adjacency lists belong to an immutable
// graph projection; a new projection cannot reuse the previous evidence.
const candidateSites = new WeakMap<readonly DependencyEdge[], ReadonlySet<string>>();

function executableSites(edges: readonly DependencyEdge[], entities: ReadonlyMap<EntityId, GraphEntity>) {
  const cached = candidateSites.get(edges);
  if (cached) return cached;
  const sites = new Set<string>();
  for (const edge of edges) {
    if (!["calls", "may_call", "observed_call"].includes(edge.relation)) continue;
    const target = entities.get(edge.target);
    if (target?.kind === "external_service" && !target.attributes.externalExportName) continue;
    for (const item of edge.evidence) {
      if (item.location && !item.stale && item.extractorId !== "client-test-trace")
        sites.add(dispatchKey(item.location, item.profile));
    }
  }
  candidateSites.set(edges, sites);
  return sites;
}

function observedCalls(index: AtlasIndex, seeds: readonly GraphEntity[]) {
  if (!index.sourceLinkProjection) return undefined;
  const incoming = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const outgoing = getDirectionalGraphEdgeIndex(index.graph, "forward");
  const pairs = new Set<string>();
  const examples = [];
  for (const seed of seeds) {
    const list = [...incoming.get(seed.id) ?? [], ...outgoing.get(seed.id) ?? []];
    if (seed.attributes.typeMember || seed.attributes.externalExportName) {
      const owners = new Map<EntityId, Set<string>>();
      for (const ref of incoming.get(seed.id) ?? []) {
        if (ref.relation !== "references") continue;
        for (const item of ref.evidence) {
          if (!item.location || item.stale ||
              (item.detail !== MEMBER_CALL_REFERENCE && item.detail !== EXTERNAL_MEMBER_REFERENCE)) continue;
          let spans = owners.get(ref.source);
          if (!spans) owners.set(ref.source, spans = new Set());
          spans.add(dispatchKey(item.location,item.profile));
        }
      }
      for (const [owner, spans] of owners) for (const edge of outgoing.get(owner) ?? []) {
        if (edge.relation === "observed_call" && edge.evidence.some(e => e.location &&
          spans.has(dispatchKey(e.location,e.profile)))) list.push(edge);
      }
    }
    for (const edge of list) {
      if (edge.relation !== "observed_call" && !(seed.kind === "test" && edge.relation === "tests")) continue;
      for (const e of edge.evidence) {
        if (!e.location || e.stale || e.confidence !== "observed" || !index.scope.profiles.includes(e.profile)) continue;
        const key = JSON.stringify([dispatchKey(e.location,e.profile),edge.target]);
        if (pairs.has(key)) continue;
        pairs.add(key);
        if (examples.length < 3) examples.push({path:e.location.path,line:e.location.startLine,
          column:e.location.startColumn,profile:e.profile,target:edge.target,detail:e.detail ?? e.kind});
      }
    }
  }
  return pairs.size ? {pairs:pairs.size,examples} : undefined;
}

function typeMemberCoverage(index: AtlasIndex, member: GraphEntity) {
  const external = member.kind === "external_service" && member.attributes.externalExportName !== undefined;
  if (!member.attributes.typeMember && !external) return undefined;
  const incoming = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  const outgoing = getDirectionalGraphEdgeIndex(index.graph, "forward");
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  const dispatch = new Map<string, {path: string; line: number; column: number; profile: string; candidate: boolean}>();
  const references = (id: EntityId) => {
    const sites = new Map<string, { path: string; line: number; column: number }>();
    for (const edge of incoming.get(id) ?? []) {
      if (edge.relation !== "references" || entities.get(edge.source)?.attributes.typeMember) continue;
      for (const item of edge.evidence) {
        if (!item.location || item.stale || !index.scope.profiles.includes(item.profile)) continue;
        const {path, startLine: line, startColumn: column, endLine, endColumn} = item.location;
        sites.set(JSON.stringify([path, line, column, endLine, endColumn]), {path, line, column});
        if (id === member.id && (item.detail === MEMBER_CALL_REFERENCE || item.detail === EXTERNAL_MEMBER_REFERENCE)) {
          const key = dispatchKey(item.location, item.profile);
          const candidate = executableSites(outgoing.get(edge.source) ?? [], entities).has(key);
          if (!dispatch.get(key)?.candidate) dispatch.set(key, {path, line, column, profile: item.profile, candidate});
        }
      }
    }
    return [...sites.values()];
  };
  const sites = references(member.id);
  if (external && !dispatch.size) return undefined;
  const missing = [...dispatch.values()].filter(site => !site.candidate);
  const firstByFile = new Map<string, typeof sites[number]>();
  for (const site of sites) if (!firstByFile.has(site.path)) firstByFile.set(site.path, site);
  const coverage = {
    directReferenceSites: sites.length, directFiles: firstByFile.size,
    examples: [...firstByFile.values()].slice(0, 5),
    ...(dispatch.size ? {dispatch: {
      siteProfilesWithCandidate: dispatch.size - missing.length,
      siteProfilesWithoutCandidate: missing.length,
      missing: missing.slice(0, 3).map(({path, line, column, profile}) => ({path, line, column, profile,
        reason: external ? "external_declaration_unverified" as const : "receiver_implementation_unknown" as const}))
    }} : {}),
    runtimeDispatch: "requires_separate_evidence" as const
  };
  if (sites.length) return coverage;
  const parent = (getDirectionalGraphEdgeIndex(index.graph, "forward").get(member.id) ?? [])
    .filter(edge => edge.relation === "references" && edge.evidence.some(item => !item.stale))
    .map(edge => entities.get(edge.target))
    .find(owner => owner && owner.attributes.path === member.attributes.path &&
      (member.name.startsWith(owner.name + ".") || member.name.startsWith(owner.name + "[")));
  if (!parent) return coverage;
  const leads = references(parent.id);
  return { ...coverage, ownerReview: {
    locator: `${parent.attributes.path}#${parent.name}`, reason: "owner_references_only" as const,
    totalSites: leads.length, examples: leads.slice(0, 3)
  }};
}

function implementedSignatures(index: AtlasIndex, method: GraphEntity) {
  if (method.attributes.declarationKind !== "method") return undefined;
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  const contracts = (getDirectionalGraphEdgeIndex(index.graph, "forward").get(method.id) ?? [])
    .filter(edge => edge.relation === "applies_to" && edge.evidence.some(item =>
      !item.stale && index.scope.profiles.includes(item.profile)))
    .map(edge => entities.get(edge.target))
    .filter((target): target is GraphEntity => target?.attributes.typeMember === true);
  if (!contracts.length) return undefined;
  return {
    total: contracts.length,
    signatures: contracts.slice(0, 3).map(target => ({
      locator: `${target.attributes.path}#${target.name}`, ...typeMemberCoverage(index, target)!
    }))
  };
}

function fileImpactPage(index: AtlasIndex, input: string, requestedDepth?: number, requestedEntities?: number,
  cursor?: string, changed = false) {
  const { candidates, entity, selection } = selectDiagnosticEntity(index, input);
  if (!entity) {
    if (cursor) throw new RangeError("A cursor requires a resolved seed.");
    return { selection, candidates, result: undefined };
  }
  const { seeds, changes } = impactSeeds(index, entity, changed);
  const result = getFileImpact(index, seeds, requestedDepth, requestedEntities);
  const { rows, maxDepth, maxEntities } = result;
  const pageSize = 96;
  const pageKey = stableId("files", JSON.stringify([index.graph.snapshotId, entity.id, seeds.map(seed => seed.id),
    maxDepth, maxEntities, changed, index.sourceLinkProjection]));
  const match = cursor === undefined ? undefined : /^(files:[0-9a-f]{24})\.(\d{1,9})$/.exec(cursor);
  if (cursor !== undefined && (!match || match[1] !== pageKey || Number(match[2]) % pageSize !== 0))
    throw new RangeError("Invalid file cursor for this generation, seed or traversal bounds.");
  const offset = Number(match?.[2] ?? 0);
  if (offset && offset >= rows.length) throw new RangeError("Cursor exceeds the last file.");
  const page = { offset, size: pageSize, totalFiles: rows.length, verificationFiles: rows.filter(row => row.verifyFirst).length,
    nextCursor: offset + pageSize < rows.length ? pageKey + "." + (offset + pageSize) : null };
  return { selection, candidates, result, entity, seeds, changes, page, pageRows: rows.slice(offset, offset + pageSize) };
}

export function compactFileInventory(index: AtlasIndex, input: string, requestedDepth?: number, requestedEntities?: number,
  cursor?: string, changed = false) {
  const { selection, candidates, result, entity, page, pageRows, changes } =
    fileImpactPage(index, input, requestedDepth, requestedEntities, cursor, changed);
  if (!result) return { format: "compact" as const, selection, candidates, impact: null };
  const { traversal, traversalTruncated, verificationStrategy, totalTests, fileSites } = result;
  return { format: "compact" as const, selection, candidates, impact: {
    generation: traversal.generation, freshness: traversal.freshness,
    completeness: traversalTruncated || changes?.baselineReviewNeeded ? "incomplete" as const : traversal.completeness,
    traversalTruncated, verificationStrategy, totalTests, page,
    ...(changes ? { changes } : {}),
    coverage: {
      reasons: [...new Set(index.completeness.blockingReasons.map(reason => reason.code))],
      gapsInScope: traversal.inputGaps.length + traversal.additionalInputGaps,
      ...(changes?.baselineReviewNeeded ? { baselineReviewNeeded: true as const } : {}),
      ...(entity.kind === "database_object" && entity.attributes.objectKind === "function" ?
        { detailedSqlSourceLeads: true as const } : {}),
      ...(traversalTruncated ? { depthStops: traversal.bounds.depth,
        entityStops: traversal.bounds.entities, omittedSeeds: traversal.bounds.omittedSeeds } : {})
    },
    files: pageRows.map(row => ({ path: row.path, indexedReadSites: fileSites.get(row.path)?.count ?? 0,
      ...(row.isTest ? { isTest: true as const } : {}),
      ...(row.verifyFirst ? { verifyFirst: true as const } : {}),
      ...(row.httpContractTest ? { httpContractTest: true as const } : {}),
      ...(row.onlyViaAggregateSchema ? { onlyViaAggregateSchema: true as const } : {}),
      ...(row.directRelations.length ? { directRelations: row.directRelations } : {})
    }))
  }};
}

export function diagnoseFiles(index: AtlasIndex, input: string, requestedDepth?: number, requestedEntities?: number,
  cursor?: string, changed = false, inspect?: SiteInspectionMode, inspectFiles?: readonly string[], inspectSiteOffset?: number) {
  const { selection, candidates, result, entity, seeds, changes, page, pageRows } =
    fileImpactPage(index, input, requestedDepth, requestedEntities, cursor, changed);
  if (!result) return { selection, candidates, impact: null };
  const { rows, totalTests, traversal, traversalTruncated, verificationStrategy, expanded, initialBounds, maxDepth, maxEntities,
    fileSites } = result;
  const mentions = routineSourceMentions(index, entity);
  const filePaths = new Set(rows.map(row => row.path));
  const sourceVerification = mentions && { ...mentions,
    additionalFiles: mentions.matches.filter(match => !filePaths.has(match.path)).length,
    matches: mentions.matches.map(match => ({ ...match, inGraphFiles: filePaths.has(match.path) }))
  };
  return { selection, candidates, impact: {
    generation: traversal.generation, revision: traversal.revision, profile: traversal.profile,
    completeness: traversalTruncated || changes?.baselineReviewNeeded ? "incomplete" : traversal.completeness,
    graphCompleteness: traversal.completeness, traversalTruncated, verificationStrategy, freshness: traversal.freshness,
    search: { expanded, initialBounds, seeds: seeds.length, changes },
    catalogEvidence: traversal.catalogEvidence,
    graphCoverage: { observedCalls:observedCalls(index,seeds),
      typeMember: typeMemberCoverage(index, entity), implementedSignatures: implementedSignatures(index, entity),
      unknownRelations: index.scope.unknownRelations, parseFailures: index.scope.parseFailures.length,
      unknownImpactInputs: index.scope.skippedInputs.filter(input => input.impact === "unknown_impact").length,
      staleEvidence: index.scope.staleEvidence, blockingReasons: [...new Set(index.completeness.blockingReasons.map(r => r.code))] },
    frontier: { distinctNeighbors: traversal.distinctFrontierNeighbors, stops: traversal.frontier, examplesByLimit: traversal.examplesByLimit,
      continuation: !changed && traversal.page.totalFrontier > traversal.page.size
        ? { workflow: { kind: "diagnose" as const, cursor: traversal.page.nextCursor }, maxDepth, maxNodes: maxEntities } : null },
    sourceVerification,
    ...(inspect === undefined ? {} : {
      siteAnalysis: inspectSelectedSites(index,seeds,pageRows,inspect,inspectFiles,inspectSiteOffset)
    }),
    totalConsumers: traversal.page.totalConsumers, totalTests, totalFrontier: traversal.page.totalFrontier,
    inputGaps: traversal.inputGaps, additionalInputGaps: traversal.additionalInputGaps,
    bounds: { maxDepth, maxEntities, depth: traversal.bounds.depth, entities: traversal.bounds.entities,
      omittedSeeds: traversal.bounds.omittedSeeds },
    gaps: traversal.gaps.filter(gap => gap !== "display_limit_reached").map(gap =>
      gap === "no_indexed_test_path" && traversalTruncated && !totalTests ? "no_test_in_examined_scope" : gap),
    page,
    files: pageRows.map(row => ({ ...row, ...fileReadSites(fileSites.get(row.path)) })),
  }};
}

function signatureRelation(relation?: DependencyEdge["relation"]) {
  return relation === "calls" || relation === "may_call" || relation === "executes" ||
    relation === "exports" || relation === "exposes" || relation === "tests" || relation === "observed_call";
}

function impactWitness(index: AtlasIndex, site: ImpactSite) {
  const chain = [site.edge, ...site.remaining];
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  const supports = (confirmedOnly: boolean) => index.scope.profiles.some(profile => chain.every((edge, hop) =>
    edge.evidence.some(item => !item.stale && item.profile === profile &&
      (hop !== 0 || item.location?.path === site.path && item.location.startLine === site.line) &&
      (confirmedOnly ? staticEvidenceConfidence(item.confidence, item.extractorId) === "confirmed" : item.confidence !== "unknown"))));
  return { hops: chain.length, certainty: supports(true) ? "confirmed" : supports(false) ? "possible" : "unknown",
    steps: chain.slice(0, 3).map(edge => ({
      from: entities.get(edge.source)?.name.slice(0, 120), relation: edge.relation, to: entities.get(edge.target)?.name.slice(0, 120)
    })) };
}

function readingRange(line: number, last = line) {
  return { startLine: Math.max(1, line - 2), endLine: Math.max(line, Math.min(last, line + 5)) };
}

function fileReadSites(file?: { count: number; sites: readonly ImpactSite[] }) {
  return {
    indexedReadSites: file?.count ?? 0,
    readSites: file?.sites.map(site => ({
      line: site.line, range: readingRange(site.line, site.endLine), reason: site.relation
    })) ?? []
  };
}

export function verifiedContextPlan(index: AtlasIndex, locator: string, requestedFiles: readonly string[] | undefined,
  retained: ReadonlySet<string>, includeSources = false, cursor?: string) {
  const { entity, selection } = comparisonTarget(index, locator);
  if (!entity) throw new RangeError(selection === "choose_candidate" ? "Select one exact indexed entity." :
    "The context locator is not in this generation.");
  const target = describe(index, entity);
  const requested = requestedFiles && [...new Set(requestedFiles.map(file => {
    const path = normalizeWorkspaceRelativePath(file);
    if (!path) throw new RangeError("Context files must be exact workspace-relative paths.");
    return path;
  }))];
  if (requested && requested.length > MAX_CONTEXT_FILES) throw new RangeError("Too many files in a context request.");
  const result = getFileImpact(index, impactSeeds(index, entity).seeds, undefined, undefined,
    { targetPath: target.path, files: requested });
  const paths = new Set([...(target.path ? [target.path] : []), ...result.rows.map(row => row.path)]);
  const selected = requested ?? [...paths].slice(0, MAX_CONTEXT_FILES);
  const outsideScope = selected.filter(path => !paths.has(path));
  const entities = getGraphEntityQueryIndex(index.graph).entityById;
  const location = locationOf(index, entity);
  const anchors = selected.flatMap(path => {
    if (!paths.has(path)) return [];
    const items: ContextAnchor[] = [];
    if (path === target.path && location?.path === path) {
      const { startLine: first, endLine: last } = readingRange(location.startLine, location.endLine);
      items.push({ path, first, last, line: location.startLine, column: location.startColumn,
        fact: { relation: "declares", from: entity, confidence: "confirmed", evidenceKey: entity.kind } });
    }
    const sites = [...(result.contextSites.get(path) ?? [])].sort((a,b) => a.line-b.line || a.column-b.column);
    for (const site of sites) {
      const from = entities.get(site.edge.source);
      const to = entities.get(site.edge.target);
      if (!from || !to) continue;
      const active = site.edge.evidence.filter(item => !item.stale && index.scope.profiles.includes(item.profile) &&
        item.location?.path === path && item.location.startLine === site.line && item.location.startColumn === site.column);
      const best = active.find(item => item.confidence === "confirmed") ?? active[0];
      if (!best) continue;
      const { startLine: first, endLine: last } = readingRange(site.line, site.endLine);
      const evidence = [...new Set(active.map(item => JSON.stringify([item.profile, item.extractorId, item.extractorVersion,
        item.confidence, item.provenance, item.kind])))].sort();
      items.push({ path, first, last, line: site.line, column: site.column,
        fact: { relation: site.relation, from, to, confidence: best.confidence,
          evidenceKey: JSON.stringify([site.column, site.edge.condition ?? null, evidence]) } });
    }
    return items;
  });
  const available = new Set(anchors.map(anchor => anchor.path));
  const key = stableId("context-page", JSON.stringify([index.graph.snapshotId, entity.id, selected]));
  const match = cursor === undefined ? undefined : /^(context-page:[0-9a-f]{24})\.(\d{1,9})$/u.exec(cursor);
  const offset = Number(match?.[2] ?? 0);
  if (cursor !== undefined && (!match || match[1] !== key || !offset ||
      offset % MAX_CONTEXT_RECEIPTS || offset >= anchors.length)) {
    throw new RangeError("Invalid context cursor for this locator, generation or file selection.");
  }
  const last = offset + MAX_CONTEXT_RECEIPTS;
  const page = projectVerifiedContext(index, anchors.slice(offset, last), retained, includeSources);
  const pageProof = page.receipts.length && page.receipts.length === page.items.length ? stableId("context-page-proof",
    JSON.stringify([key, offset, page.receipts])) : undefined;
  return {
    receipts: page.receipts, pageProof,
    report: {
      generation: index.graph.snapshotId, locator, target, files: selected,
      totalFiles: paths.size, unselectedFiles: paths.size - selected.length + outsideScope.length,
      outsideScope, filesWithoutSites: selected.filter(path => paths.has(path) && !available.has(path)),
      totalSites: anchors.length, nextCursor: last < anchors.length ? key + "." + last : null,
      completeness: result.traversalTruncated ? "incomplete" as const : result.traversal.completeness,
      items: page.items
    }
  };
}

export function compactVerifiedPlan(plan: ReturnType<typeof verifiedContextPlan>, storage: "available" | "unavailable") {
  const { report, pageProof } = plan;
  return {
    format: "compact" as const, storage, completeness: report.completeness,
    totalFiles: report.totalFiles, unselectedFiles: report.unselectedFiles,
    totalSites: report.totalSites, nextCursor: report.nextCursor,
    ...(report.outsideScope.length ? { outsideScope: report.outsideScope } : {}),
    ...(report.filesWithoutSites.length ? { filesWithoutSites: report.filesWithoutSites } : {}),
    // A changed test can require a new map pin while every source range is
    // already acknowledged. Revalidate the page without resending its text.
    ...(pageProof && storage === "available" ? { pageProof } : {}),
    files: compactContextFiles(report.items)
  };
}

function sourceExcerpt(index: AtlasIndex, site: ImpactSite) {
  if (index.scope.overlayFreshness !== "fresh") return { excerptState: "stale" as const };
  if (!/\.(?:[cm]?[jt]sx?|sql|pgsql|psql|kt|java|py|rs|go)$/iu.test(site.path))
    return { excerptState: "unavailable" as const };
  const input = index.workspace.inputs.find(item => item.path === site.path && item.state === "present");
  if (!input) return { excerptState: "unavailable" as const };
  const source = readBoundedTypeScriptSource(input, index.workspace.identity.root, 2 * 1024 * 1024);
  if (!("text" in source)) return { excerptState: source.code === "content_changed" ? "stale" as const : "unavailable" as const };
  const excerpt = source.text.split(/\r\n|[\r\n]/u, site.line)[site.line - 1]?.trim().slice(0, 200);
  return excerpt === undefined ? { excerptState: "unavailable" as const } : { excerpt, excerptState: "verified" as const };
}

function selectedImpactChecks(
  target: ReturnType<typeof describe>, result: ReturnType<typeof getFileImpact>, complete: boolean,
  baselineNeeded: boolean, sqlRoutine: boolean
) {
  const { traversal, examinedScope } = result;
  const checks = traversal.inputGaps.slice(0, 2).map(gap => ({
    kind: "inspect_input" as const, path: gap.path, reason: gap.reason.slice(0, 160)
  }));
  const boundaries = [traversal.examplesByLimit.depth, traversal.examplesByLimit.entities]
    .filter(boundary => boundary !== undefined).map(boundary => ({
      kind: "follow_frontier" as const, locator: boundary.next, path: boundary.location?.path || boundary.neighbor.path,
      line: boundary.location?.startLine ?? boundary.neighbor.line, reason: boundary.reason
    }));
  const dynamic = examinedScope.examples.find(example => example.kind === "dynamic");
  const omittedSeeds = traversal.bounds.omittedSeeds;
  return [
    ...(baselineNeeded ? [{ kind: "compare_baseline" as const, path: target.path, line: target.line }] : []),
    ...checks,
    ...boundaries,
    ...(omittedSeeds ? [{ kind: "expand_seed_budget" as const, path: target.path, omittedSeeds }] : []),
    ...(dynamic ? [{ kind: "verify_runtime_binding" as const, path: dynamic.path, line: dynamic.line,
      reason: dynamic.needs }] : []),
    ...(sqlRoutine && !complete ? [{ kind: "inspect_sql_source_leads" as const, path: target.path, line: target.line }] : []),
    ...(!complete && !checks.length && !boundaries.length && !omittedSeeds && !dynamic && !sqlRoutine ? [{
      kind: "check_source_references" as const, path: target.path, line: target.line, symbol: target.name,
      reason: "No blocking site was located in the examined scope; cross-check references and tests in source."
    }] : [])
  ].slice(0, 4);
}

function comparisonImpact(index: AtlasIndex, entity: GraphEntity | undefined, depth?: number, limit?: number) {
  const edges = new Map<string, DependencyEdge>();
  const result = entity && materializeFileImpact(index, impactSeeds(index, entity).seeds, depth, limit, edges);
  return { edges, rows: new Map(result?.rows.map(row => [row.path, row])),
    result, truncated: result?.traversalTruncated ?? false };
}

function comparisonTarget(index: AtlasIndex, locator: string) {
  try {
    const entity = resolveEntityReference(index, locator);
    return { entity, selection: "resolved" as const };
  } catch (error) {
    if (error instanceof AmbiguousEntityReference) return { selection: "choose_candidate" as const };
    if (!(error instanceof EntityNotFoundError)) throw new RangeError("Baseline comparison requires an exact Atlas locator.");
    return { selection: "no_match" as const };
  }
}

function compareSelectedImpact(
  before: AtlasIndex, after: AtlasIndex, locator: string, beforeHashes: ReadonlyMap<string, string>,
  afterHashes: ReadonlyMap<string, string>, depth?: number, limit?: number, cursor?: string
) {
  const previous = comparisonTarget(before, locator);
  const current = comparisonTarget(after, locator);
  const selection = { before: previous.selection, after: current.selection };
  if ((!previous.entity && !current.entity) || previous.selection === "choose_candidate" ||
      current.selection === "choose_candidate") {
    if (cursor) throw new RangeError("A verification cursor requires a comparable selection.");
    return { currentImpact: undefined, delta: { state: "unavailable" as const, selection } };
  }
  const a = comparisonImpact(before, previous.entity, depth, limit);
  const b = before === after ? a : comparisonImpact(after, current.entity, depth, limit);
  const relations = compareImpactRelations(before, a.edges.values(), after, b.edges.values());
  const paths = new Set([...a.rows.keys(), ...b.rows.keys(), ...relations.reviewPaths]);
  // The declaration may be absent from the impact inventory, which contains its consumers.
  const previousTarget = previous.entity && describe(before, previous.entity);
  const currentTarget = current.entity && describe(after, current.entity);
  for (const entity of [previousTarget, currentTarget]) {
    if (entity?.path) paths.add(entity.path);
  }
  const verifyAgain = [...paths].sort().flatMap(path => {
    const sourceChange = impactFileChange(beforeHashes, afterHashes, path);
    const membership = a.rows.has(path) === b.rows.has(path) ? "same" : b.rows.has(path) ? "entered" : "left";
    if ((sourceChange === "unchanged" || sourceChange === "unavailable") &&
        membership === "same" && !relations.reviewPaths.has(path)) return [];
    const readFrom = afterHashes.has(path) ? "current" as const : beforeHashes.has(path) ? "baseline_graph" as const : null;
    const previousSite = a.result?.firstEvidence.get(path);
    const site = readFrom === "baseline_graph" ? previousSite : b.result?.firstEvidence.get(path);
    return [{ path, sourceChange, membership, readFrom, test: b.rows.get(path)?.isTest ?? a.rows.get(path)?.isTest ?? false,
      range: site ? readingRange(site.line, site.endLine) : null,
      ...(membership === "left" && previousSite && readFrom === "current" ?
        { baselineRange: readingRange(previousSite.line, previousSite.endLine) } : {}),
      reason: site?.relation ?? (relations.reviewPaths.has(path) ? "relationship_changed" : "source_changed") }];
  });
  const pageSize = 12;
  const key = stableId("verify", JSON.stringify([before.graph.snapshotId, after.graph.snapshotId, locator, depth, limit]));
  const match = cursor === undefined ? undefined : /^(verify:[0-9a-f]{24})\.(\d{1,9})$/u.exec(cursor);
  const offset = Number(match?.[2] ?? 0);
  if (cursor !== undefined && (!match || match[1] !== key || offset === 0 || offset % pageSize || offset >= verifyAgain.length))
    throw new RangeError("Invalid verification cursor for this locator, generation pair or traversal bounds.");
  return { currentImpact: b.result, delta: {
    state: "compared" as const, selection,
    targets: { before: previousTarget?.id ?? null, after: currentTarget?.id ?? null },
    completeness: previous.entity && current.entity && !a.truncated && !b.truncated &&
      before.completeness.state === "complete" && after.completeness.state === "complete" ? "complete" as const : "incomplete" as const,
    fileDelta: {
      added: [...b.rows.keys()].filter(path => !a.rows.has(path)).length,
      removed: [...a.rows.keys()].filter(path => !b.rows.has(path)).length
    },
    relations: { counts: relations.counts, examples: relations.examples },
    verifyAgain: { total: verifyAgain.length, files: verifyAgain.slice(offset, offset + pageSize),
      nextCursor: offset + pageSize < verifyAgain.length ? key + "." + (offset + pageSize) : null }
  }};
}

export function summarizeImpact(index: AtlasIndex, locators: readonly string[], maxDepth?: number, maxEntities?: number,
  changed = false, options: MapOptions & { intent?: "signature" | undefined; includeExcerpt?: boolean | undefined;
    targetContext?: ((path: string) => ReturnType<typeof compactVerifiedPlan>) | undefined;
    plannedFiles?: readonly string[] | undefined; verificationCursor?: string | undefined;
    testResults?: ChangeTestResults | undefined; incomingHttp?: boolean | undefined } = {},
  comparison?: { baseline: AtlasIndex; current: AtlasIndex }) {
  if (!locators.length || locators.length > 4) throw new RangeError("Expected one to four impact locators.");
  if ((options.mapCursor !== undefined && !options.miniMap) || (options.miniMap && locators.length !== 1))
    throw new RangeError("Use miniMap with one exact locator and the same bounds for continuation.");
  if (comparison && changed) throw new RangeError("Compare the same locators and bounds without changed:true.");
  if (options.verificationCursor !== undefined && (!comparison || locators.length !== 1))
    throw new RangeError("A verification cursor requires one locator and a baseline generation.");
  const baselineHashes = comparison && impactInputHashes(comparison.baseline);
  const currentHashes = comparison && impactInputHashes(comparison.current);
  const workspaceDelta = baselineHashes && currentHashes &&
    compareImpactWorkspace(baselineHashes, currentHashes, options.plannedFiles);
  const planComparison = workspaceDelta ? workspaceDelta.planComparison :
    options.plannedFiles ? compareWorkspacePlan(index.workspace, options.plannedFiles) : undefined;
  const reportedTests = bindChangeTestResults(index, options.testResults);
  return {
    generation: index.graph.snapshotId,
    revision: index.scope.revision,
    profile: index.scope.profiles,
    overlay: index.scope.overlayId,
    planComparison,
    ...(workspaceDelta && comparison ? {
      baselineGeneration: comparison.baseline.graph.snapshotId,
      baselineRevision: comparison.baseline.scope.revision,
      baselineOverlay: comparison.baseline.scope.overlayId,
      workspaceDelta: { changedFiles: workspaceDelta.changedFiles, examples: workspaceDelta.examples }
    } : {}),
    reports: locators.map(locator => {
      const { selection, candidates, entity } = selectDiagnosticEntity(index, locator);
      if (options.miniMap && (!entity || comparisonTarget(index, locator).entity?.id !== entity.id))
        throw new RangeError("A mini map needs one exact indexed locator.");
      const compared = comparison && baselineHashes && currentHashes &&
        compareSelectedImpact(comparison.baseline, comparison.current, locator, baselineHashes, currentHashes,
          maxDepth, maxEntities, options.verificationCursor);
      const delta = compared?.delta;
      if (!entity) return {
        locator, selection, candidates: candidates.slice(0, 3), firstRead: undefined,
        ...(changed ? { coverage: { baselineReviewNeeded: true, reasons: ["NO_CURRENT_DECLARATION"] } } : {}),
        nextChecks: [selection === "choose_candidate" ? { kind: "confirm_locator" as const } :
          { kind: "check_locator_in_source" as const }],
        ...(delta ? { comparison: delta } : {})
      };
      const { seeds, changes } = impactSeeds(index, entity, changed);
      const result = (index === comparison?.current && compared?.currentImpact) ||
        getFileImpact(index, seeds, maxDepth, maxEntities);
      const { rows, totalTests, locations, firstEvidence, signatureEvidence, fileSites, examinedScope, traversal, traversalTruncated } = result;
      const evidence = options.intent === "signature" ? signatureEvidence : firstEvidence;
      const priority = (row: typeof rows[number]) => {
        const site = evidence.get(row.path);
        return Number(signatureRelation(site?.relation)) * 8 +
          Number(site?.direct === true) * (entity.attributes.typeMember ? 20 : 4) + Number(row.verifyFirst) * 2;
      };
      const readPriority = (row: typeof rows[number]) => {
        const site = evidence.get(row.path);
        return Number(row.verifyFirst) * 8 + Number(site?.direct === true) * 4 +
          Number(site !== undefined && site.relation !== "imports") * 2 + Number(site?.confirmed === true);
      };
      const score = options.intent === "signature" ? priority : readPriority;
      const ordered = [...rows].sort((a, b) => score(b) - score(a));
      const shortlist = ordered.slice(0, 5);
      const test = ordered.find(row => row.isTest);
      if (test && !shortlist.some(row => row.isTest)) shortlist.splice(4, 1, test);
      const boundary = traversal.examplesByLimit.depth ?? traversal.examplesByLimit.entities;
      const completeness = traversalTruncated || changes?.baselineReviewNeeded ? "incomplete" : traversal.completeness;
      const target = candidates[0]!;
      const targetLocation = locationOf(index, entity);
      const sqlRoutine = entity.kind === "database_object" && entity.attributes.objectKind === "function";
      const byId = options.incomingHttp ? getGraphEntityQueryIndex(index.graph).entityById : undefined;
      const incomingHttp = byId && inspectIncomingHttp(index, [
        ...seeds, ...traversal.consumers.flatMap(consumer => {
          const route = consumer.kind === "route" && byId.get(consumer.id);
          return route ? [route] : [];
        })
      ]);
      const miniMap = options.miniMap ? projectMiniMap(index, entity, target.path, rows, options, {
          depth: maxDepth, limit: maxEntities, changed, truncated: traversalTruncated,
          signature: options.intent === "signature", planned: options.plannedFiles?.length ?? 0,
          directCallers: rows.filter(row => !row.isTest && row.path !== target.path && firstEvidence.get(row.path)?.direct).length,
          incomingHttp: !!options.incomingHttp
        }, reportedTests) : undefined;
      const leads = options.targetContext && !options.mapCursor && miniMap?.state === "static_only"
        ? mapReviewLeads(index, miniMap.operations, traversal.inputGaps) : undefined;
      const contracts = !options.mapCursor ? versionChecks(index, target.path, entity.name) : undefined;
      const scan = miniMap?.scan;
      const risk = reviewRisk({
        truncated: traversalTruncated || !!contracts?.incomplete || !!scan?.unread || !!scan?.unavailable,
        incomplete: completeness !== "complete" || index.completeness.state !== "complete",
        signature: options.intent === "signature", multi: (options.plannedFiles?.length ?? 0) > 1,
        direct: traversal.directConsumers,
        indirect: !!contracts?.leads.length || (miniMap?.state === "static_only" && !!miniMap.outsideGraphReport),
        failed: !!reportedTests && rows.some(r => reportedTests.get(r.path) === "failed"),
        missingCheck: !rows.some(r => r.isTest) && !miniMap?.checks,
        changed: miniMap?.checkpoint === "review_changes" || !!changes?.baselineReviewNeeded,
        stale: index.scope.overlayFreshness !== "fresh" || index.scope.staleEvidence > 0
      });
      const ranked = miniMap && !options.mapCursor ? ordered.filter(r => r.isTest).map(row => {
        const site = firstEvidence.get(row.path);
        const witness = site && impactWitness(index, site);
        const calls = site && [site.edge,...site.remaining].every(e =>
          e.relation === "calls" || e.relation === "observed_call");
        const outcome = reportedTests?.get(row.path) ?? "not_reported";
        const basis = calls && witness?.certainty === "confirmed"
          ? (site.direct ? "direct_call" : "transitive_call")
          : row.onConfirmedTestChain ? "confirmed_test_chain" : row.httpContractTest ? "http_contract" : "graph_lead";
        return {path:row.path, basis, outcome, line:site?.line, hops:witness?.hops,
          via:witness?.steps[0]?.to,
          rank: (outcome === "failed" ? 8 : 0) + (basis === "direct_call" ? 4 : basis === "transitive_call" ? 3 :
            basis === "confirmed_test_chain" ? 2 : basis === "http_contract" ? 1 : 0)
        };
      }).sort((a,b) => b.rank - a.rank || (a.hops ?? Infinity) - (b.hops ?? Infinity)) : [];
      return {
        locator, selection, target, changes, seeds: seeds.length, completeness,
        risk,
        ...(contracts ? {contractChecks: contracts} : {}),
        ...(ranked.length ? {testPriorities: {first:ranked.slice(0,5).map(({rank,...item}) => item),
          additional:Math.max(0,ranked.length-5)}} : {}),
        ...(options.targetContext && target.path ? { targetContext: options.targetContext(target.path) } : {}),
        ...(leads ? { reviewLeads: leads } : {}),
        ...(miniMap ? { miniMap,
          remaining: { files: rows.length - shortlist.length,
            tests: totalTests - shortlist.filter(row => row.isTest).length } } : {}),
        ...(target.path ? { targetRead: { path: target.path, reason: "declaration",
          range: target.line === null ? null : readingRange(target.line, targetLocation?.endLine),
          ...(baselineHashes && currentHashes ? { sourceChange: impactFileChange(baselineHashes, currentHashes, target.path) } : {})
        } } : {}),
        counts: { files: rows.length, tests: totalTests,
          directConsumers: traversal.directConsumers, indirectConsumers: traversal.indirectConsumers,
          verificationFiles: rows.filter(row => row.verifyFirst).length, locations },
        firstRead: shortlist.map(row => {
          const site = evidence.get(row.path);
          const preview: { excerpt?: string; excerptState?: "verified" | "stale" | "unavailable" } =
            site && options.includeExcerpt ? sourceExcerpt(index, site) : {};
          return { path: row.path, test: row.isTest,
            reason: site?.relation ?? (row.isTest ? "indexed_test" : "indexed_dependency"),
            line: site?.line ?? null, range: site ? readingRange(site.line, site.endLine) : null,
            ...fileReadSites(fileSites.get(row.path)),
            ...(baselineHashes && currentHashes ? { sourceChange: impactFileChange(baselineHashes, currentHashes, row.path) } : {}),
            evidence: site?.confirmed ? "confirmed" :
              site?.edge.evidence.some(e => e.confidence === "observed") ? "observed" : "possible",
            ...(site ? { witness: impactWitness(index, site) } : {}),
            ...preview };
        }),
        nextChecks: selectedImpactChecks(target, result, completeness === "complete", !!changes?.baselineReviewNeeded, sqlRoutine),
        ...(delta ? { comparison: delta } : {}),
        ...(comparison || reportedTests ? { testVerification: changeTestVerification(rows, reportedTests) } : {}),
        coverage: {
          examinedScope,
          ...(incomingHttp ? { incomingHttp } : {}),
          observedCalls: observedCalls(index,seeds),
          typeMember: typeMemberCoverage(index, entity),
          implementedSignatures: implementedSignatures(index, entity),
          reasons: [...new Set(index.completeness.blockingReasons.map(reason => reason.code))],
          unresolvedInGeneration: index.scope.unknownRelations,
          gaps: traversal.inputGaps.slice(0, 2).map(({ path, reason }) => ({ path, reason: reason.slice(0, 160) })),
          furtherGaps: traversal.additionalInputGaps + Math.max(0, traversal.inputGaps.length - 2),
          limits: traversalTruncated ? { depthStops: traversal.bounds.depth, entityStops: traversal.bounds.entities,
            omittedSeeds: traversal.bounds.omittedSeeds, next: boundary?.next, relation: boundary?.relation } : undefined,
          baselineReviewNeeded: changes?.baselineReviewNeeded,
          sourceLeadsInFiles: sqlRoutine
        },
        followUp: { paths: [locator],
          workflow: { kind: "files" as const, atGeneration: index.graph.snapshotId, ...(changed ? { changed } : {}) },
          ...(maxDepth === undefined ? {} : { maxDepth }), ...(maxEntities === undefined ? {} : { maxNodes: maxEntities }) }
      };
    })
  };
}

// Diagnostic observations are searchable without introducing an executable
// edge to an unproven route. A route search also returns same-address leads.
function androidHttpCoverage(index: AtlasIndex, entity: GraphEntity | undefined) {
  if (!entity || (entity.kind !== "route" && entity.attributes.language !== "kotlin" &&
      entity.attributes.language !== "java" && entity.attributes.entryKind !== "android_http_site")) return {};
  const sites=index.graph.entities.filter(s => s.attributes.entryKind==="android_http_site" &&
    (s.id===entity.id || s.attributes.ownerId===entity.id ||
     (entity.kind==="file" && s.attributes.path===entity.attributes.path) ||
     (entity.kind==="route" && (s.attributes.targetRoute===entity.id ||
       (!s.attributes.targetRoute && s.attributes.address===entity.attributes.internalTemplate)))));
  if (!sites.length) return {};
  return {androidHttp:{total:sites.length,truncated:sites.length>100,sites:sites.slice(0,100).map(s=>({
    id:s.id,path:s.attributes.path,line:s.attributes.startLine,column:s.attributes.startColumn,
    status:s.attributes.status,reason:s.attributes.reason,member:s.attributes.member,address:s.attributes.address ?? null,
    targetRoute:s.attributes.targetRoute ?? null
  }))}};
}

export function diagnose(index: AtlasIndex, input: string, maxDepth?: number, maxEntities?: number, cursor?: string) {
  const { candidates, entity, selection } = selectDiagnosticEntity(index, input);
  if (cursor && !entity) throw new RangeError("A cursor requires a resolved seed.");
  const outgoing = entity ? (getDirectionalGraphEdgeIndex(index.graph, "forward").get(entity.id) ?? [])
    .filter(edge => edge.relation !== "contains" && edge.relation !== "exports") : [];
  return {
    ...androidHttpCoverage(index,entity),
    dependencyCount: outgoing.length,
    dependenciesTruncated: outgoing.length > 16,
    ...(entity ? incomingSites(index, entity) : {}),
    candidates,
    selection,
    impact: entity ? reviewImpact(index, impactSeeds(index, entity).seeds, maxDepth, maxEntities, cursor) : null,
    dependencies: outgoing
          .slice(0, 16)
          .map((edge) => ({
            ...step(edge),
            name: getGraphEntityQueryIndex(index.graph).entityById.get(
              edge.target,
            )?.name,
          })),
  };
}


function diagnoseForward(index: AtlasIndex, locator: string, depth: number, limit: number) {
  const { candidates, entity, selection } = selectDiagnosticEntity(index, locator);
  const result = entity && impactQuery(index, [entity.id], depth, Math.min(500, limit), "forward", limit, Math.min(100, limit));
  return { ...androidHttpCoverage(index,entity), candidates, selection, direction: "forward" as const, impact: null,
    dependencies: result?.traversedEdges.slice(0, 16).map(step) ?? [],
    forward: result ? { generation: index.graph.snapshotId, completeness: result.completeness.state,
      traversal: result.traversal, reachedCount: result.impactedEntities.length,
      displayedEdgesTruncated: result.traversedEdges.length > 16, runtimeExecutionClaimed: false } : null };
}

export function diagnoseLocators(index: AtlasIndex, locators: readonly string[], maxDepth?: number, maxEntities?: number,
  cursor?: string, direction: "forward" | "reverse" = "reverse", traceSteps = false) {
  if (!locators.length || locators.length > 4) throw new RangeError("Expected one to four diagnostic locators.");
  if (traceSteps && (direction !== "forward" || locators.length < 2))
    throw new RangeError("Tracing ordered steps requires two to four locators and forward direction.");
  if (direction === "forward") {
    if (cursor) throw new RangeError("Forward diagnosis does not accept a reverse traversal cursor.");
    const depth = maxDepth ?? 7, limit = maxEntities ?? 150;
    const reports = locators.map(s => diagnoseForward(index, s, depth, limit));
    if (!traceSteps) return reports.length === 1 ? reports[0]! : {reports};
    const transitions = reports.slice(1).map((to, i) => {
      const from = reports[i]!;
      if (from.selection !== "resolved" || to.selection !== "resolved")
        return {from: locators[i], to: locators[i + 1], status: "unresolved_endpoint" as const};
      if (from.candidates[0]!.id === to.candidates[0]!.id)
        return {from: locators[i], to: locators[i + 1], status: "same_endpoint" as const};
      const path = pathQuery(index, from.candidates[0]!.id, to.candidates[0]!.id, depth, limit,
        {direction: "forward", allowedRelations: ["calls", "may_call", "executes", "reads", "writes", "observed_call"]}, limit);
      return {from: locators[i], to: locators[i + 1], status: path.found ? "dependency_path" as const :
        path.traversal.truncated ? "search_truncated" as const : "no_indexed_path" as const,
        certainty: path.pathContract.certainty, reason: path.pathContract.exactStopReason,
        edges: path.pathContract.orderedEdges.map(e => ({id:e.edgeId, relation:e.relation, certainty:e.certainty})),
        evidenceOrigins: [...new Set(path.edges.flatMap(e => e.evidence.filter(v => !v.stale).map(v => v.provenance)))] };
    });
    const first = transitions.findIndex(t => t.status !== "dependency_path");
    return {reports, processTrace: {basis: "ordered_dependency_checks", runtimeExecutionClaimed: false,
      firstUnprovenTransition: first < 0 ? null : first + 1, transitions}};
  }
  if (locators.length === 1) return diagnose(index, locators[0]!, maxDepth, maxEntities, cursor);
  if (cursor !== undefined) throw new RangeError("Page a single diagnostic locator at a time.");
  return { reports: locators.map(locator => diagnose(index, locator, maxDepth, maxEntities)) };
}
