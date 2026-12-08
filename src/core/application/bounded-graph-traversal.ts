import type {
  AnalysisScope,
  DependencyEdge,
  EntityId,
  GraphEntity,
  ProjectGraph,
  TraversalCycle,
  TraversalFrontier,
  TraversalPathReceipt,
  TraversalReport,
  TraversalStopReason
} from "../domain/index.js";
import {
  getDirectionalGraphEdgeIndex,
  getGraphEntityQueryIndex
} from "./graph-query-index.js";

export type TraversalDirection = "forward" | "reverse";

export interface BoundedTraversalOptions {
  readonly direction: TraversalDirection;
  readonly maxDepth: number;
  readonly maxResults: number;
  readonly maxNodes: number;
  readonly maxPaths: number;
  readonly distinctEntities?: boolean;
}

export interface BoundedTraversalResult {
  readonly reachedEntities: readonly EntityId[];
  readonly traversedEdges: readonly DependencyEdge[];
  readonly report: TraversalReport;
}

interface PathState {
  readonly entity: EntityId;
  readonly entities: readonly EntityId[];
  readonly edgeIds: readonly string[];
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isTraversalEligibleEdge(
  edge: DependencyEdge,
  entityById: ReadonlyMap<EntityId, GraphEntity>,
  direction: TraversalDirection = "forward"
): boolean {
  // File/module/symbol membership and publication describe graph structure,
  // not dependency flow. Projection membership (for example symbol -> query)
  // remains traversable because it connects application and database
  // dependencies.
  const reverseSymbolProjection = direction === "reverse" &&
    edge.relation === "contains" &&
    ["file", "module"].includes(entityById.get(edge.source)?.kind ?? "") &&
    entityById.get(edge.target)?.kind === "symbol";
  return edge.relation !== "exports" && (reverseSymbolProjection || !(
    edge.relation === "contains" &&
    ["file", "module", "symbol"].includes(
      entityById.get(edge.target)?.kind ?? ""
    )
  ));
}

function neighbor(
  edge: DependencyEdge,
  direction: TraversalDirection
): EntityId {
  return direction === "forward" ? edge.target : edge.source;
}

function frontierReason(entity: GraphEntity): TraversalStopReason | undefined {
  if (entity.kind === "external_service") return "external-frontier";
  if (
    entity.attributes.dynamic === true ||
    entity.attributes.resolution === "unknown" ||
    entity.attributes.certainty === "unknown"
  ) {
    return "dynamic-frontier";
  }
  return undefined;
}

function traversalStatus(
  scope: AnalysisScope,
  frontiers: readonly TraversalFrontier[]
): "complete" | "partial" | "incomplete" {
  const incompleteReasons = new Set<TraversalStopReason>([
    "dynamic-frontier",
    "depth-limit",
    "node-limit",
    "path-limit",
    "result-limit",
    "unknown-relation",
    "profile-excluded",
    "authorization-boundary",
    "missing-extractor",
    "truncated-mcp-receipt"
  ]);
  if (frontiers.some((frontier) => incompleteReasons.has(frontier.reason))) {
    return "incomplete";
  }
  if (
    scope.truncated ||
    scope.unknownRelations > 0 ||
    scope.parseFailures.length > 0 ||
    scope.skippedInputs.some((input) => input.impact === "unknown_impact") ||
    frontiers.some((frontier) => frontier.reason === "external-frontier")
  ) {
    return "partial";
  }
  return "complete";
}

export function traverseBoundedSimplePaths(
  graph: ProjectGraph,
  scope: AnalysisScope,
  startEntities: readonly EntityId[],
  options: BoundedTraversalOptions
): BoundedTraversalResult {
  const distinctEntities = options.distinctEntities === true;
  const profiles = new Set(scope.profiles);
  const entityById = getGraphEntityQueryIndex(graph).entityById;
  const directionalEdges = getDirectionalGraphEdgeIndex(
    graph,
    options.direction
  );
  const adjacency = new Map<EntityId, readonly DependencyEdge[]>();
  const profileExcluded = new Set<EntityId>();
  const relationPriority = (edge: DependencyEdge): number =>
    options.direction === "reverse" && edge.relation === "tests"
      ? 0
      : options.direction === "reverse" && edge.relation === "contains"
        ? distinctEntities ? 2 : 1
        : distinctEntities ? 1 : 2;
  const edgesFor = (entityId: EntityId): readonly DependencyEdge[] => {
    const cached = adjacency.get(entityId);
    if (cached !== undefined) return cached;
    const candidates = directionalEdges.get(entityId) ?? [];
    const edges: DependencyEdge[] = [];
    for (const edge of candidates) {
      if (!isTraversalEligibleEdge(edge, entityById, options.direction)) {
        continue;
      }
      if (!edge.evidence.some((item) => profiles.has(item.profile))) {
        profileExcluded.add(entityId);
        continue;
      }
      edges.push(edge);
    }
    edges.sort((left, right) =>
      relationPriority(left) - relationPriority(right) ||
      compare(neighbor(left, options.direction), neighbor(right, options.direction)) ||
      compare(left.relation, right.relation) ||
      compare(left.id, right.id)
    );
    adjacency.set(entityId, edges);
    return edges;
  };

  const starts = [...new Set(startEntities)].sort((left, right) => {
    const directTestPriority = (entityId: EntityId): number =>
      options.direction === "reverse" &&
      edgesFor(entityId).some((edge) => edge.relation === "tests")
        ? 0
        : 1;
    return directTestPriority(left) - directTestPriority(right) ||
      compare(left, right);
  });
  if (starts.some((entityId) => !entityById.has(entityId))) {
    throw new Error("Traversal start entity does not belong to this graph.");
  }
  const queue: PathState[] = starts.map((entity) => ({
    entity,
    entities: [entity],
    edgeIds: []
  }));
  const reached = new Set<EntityId>(starts);
  const traversed = new Map<string, DependencyEdge>();
  const finished: TraversalPathReceipt[] = [];
  const cycles: TraversalCycle[] = [];
  const frontierReceipts = new Map<string, TraversalFrontier>();
  const stateBudget = Math.max(
    options.maxPaths,
    options.maxPaths * Math.max(1, options.maxDepth + 1)
  );
  let exploredStates = 0;
  let reachedDepth = 0;
  let sampledDepth = -1;
  let limitReached = false;
  let pendingStopReason: TraversalStopReason = "path-limit";

  const continuationFor = (
    reason: TraversalStopReason
  ): string | undefined =>
    reason === "depth-limit"
      ? "Increase maxDepth within the advertised bound."
      : reason === "result-limit"
        ? "Increase maxResults within the advertised bound."
        : reason === "node-limit"
          ? "Increase maxNodes within the advertised bound."
          : reason === "path-limit"
            ? "Increase maxPaths within the advertised bound."
            : undefined;

  const recordFrontier = (
    entityId: EntityId,
    depth: number,
    reason: TraversalStopReason
  ): void => {
    const key = `${entityId}\0${reason}`;
    const existing = frontierReceipts.get(key);
    if (existing !== undefined && existing.depth >= depth) return;
    const continuation = continuationFor(reason);
    frontierReceipts.set(key, {
      entityId,
      depth,
      reason,
      ...(continuation === undefined ? {} : { continuation })
    });
    reachedDepth = Math.max(reachedDepth, depth);
  };

  const finish = (
    state: PathState,
    reason: TraversalStopReason,
    entities = state.entities,
    edgeIds = state.edgeIds
  ): void => {
    if (distinctEntities && edgeIds.length > sampledDepth) {
      sampledDepth = edgeIds.length;
      finished.length = 0;
    }
    if (finished.length < options.maxPaths && (!distinctEntities || edgeIds.length === sampledDepth)) {
      finished.push({
        entities,
        edgeIds,
        depth: edgeIds.length,
        stopReason: reason
      });
    }
    const entityId = entities.at(-1);
    if (entityId !== undefined) {
      recordFrontier(entityId, edgeIds.length, reason);
    }
    reachedDepth = Math.max(reachedDepth, edgeIds.length);
  };

  let cursor = 0;
  traversal: while (cursor < queue.length) {
    if (!distinctEntities && finished.length >= options.maxPaths) {
      for (const pending of queue.slice(cursor)) {
        recordFrontier(pending.entity, pending.edgeIds.length, "path-limit");
      }
      limitReached = true;
      pendingStopReason = "path-limit";
      break;
    }
    const state = queue[cursor++];
    if (state === undefined) break;
    exploredStates += 1;
    const entity = entityById.get(state.entity);
    if (entity === undefined) {
      finish(state, "missing-extractor");
      continue;
    }
    const boundary = frontierReason(entity);
    if (boundary !== undefined) {
      finish(state, boundary);
      continue;
    }
    const edges = edgesFor(state.entity);
    if (profileExcluded.has(state.entity)) {
      recordFrontier(state.entity, state.edgeIds.length, "profile-excluded");
    }
    if (edges.length === 0) {
      finish(
        state,
        profileExcluded.has(state.entity) ? "profile-excluded" : "terminal"
      );
      continue;
    }
    if (state.edgeIds.length >= options.maxDepth) {
      if (distinctEntities && edges.every((edge) => reached.has(neighbor(edge, options.direction)))) {
        finish(state, "terminal");
        continue;
      }
      finish(state, "depth-limit");
      limitReached = true;
      continue;
    }

    let expanded = false;
    for (const edge of edges) {
      const next = neighbor(edge, options.direction);
      if (!traversed.has(edge.id) && traversed.size >= options.maxResults) {
        finish(state, "result-limit");
        for (const pending of queue.slice(cursor)) {
          recordFrontier(
            pending.entity,
            pending.edgeIds.length,
            "result-limit"
          );
        }
        limitReached = true;
        pendingStopReason = "result-limit";
        break traversal;
      }
      if (!entityById.has(next)) {
        finish(state, "missing-extractor");
        continue;
      }
      traversed.set(edge.id, edge);
      if (state.entities.includes(next)) {
        expanded = true;
        const cycleEntities = [...state.entities, next];
        cycles.push({ entities: cycleEntities, closingEdgeId: edge.id });
        finish(
          state,
          "cycle",
          cycleEntities,
          [...state.edgeIds, edge.id]
        );
        continue;
      }
      if (distinctEntities && reached.has(next)) {
        expanded = true;
        continue;
      }
      if (!reached.has(next) && reached.size >= options.maxNodes) {
        expanded = true;
        finish(
          state,
          "node-limit",
          [...state.entities, next],
          [...state.edgeIds, edge.id]
        );
        limitReached = true;
        continue;
      }
      if (!distinctEntities && exploredStates + queue.length - cursor >= stateBudget) {
        finish(state, "path-limit");
        recordFrontier(next, state.edgeIds.length + 1, "path-limit");
        for (const pending of queue.slice(cursor)) {
          recordFrontier(
            pending.entity,
            pending.edgeIds.length,
            "path-limit"
          );
        }
        limitReached = true;
        pendingStopReason = "path-limit";
        break traversal;
      }
      reached.add(next);
      queue.push({
        entity: next,
        entities: [...state.entities, next],
        edgeIds: [...state.edgeIds, edge.id]
      });
      expanded = true;
    }
    if (!expanded && (distinctEntities || finished.length === 0)) {
      finish(state, "terminal");
    }
  }
  if (cursor < queue.length) {
    for (const pending of queue.slice(cursor)) {
      recordFrontier(pending.entity, pending.edgeIds.length, pendingStopReason);
    }
    limitReached = true;
  }

  const frontiers = [...frontierReceipts.values()].sort((left, right) =>
    left.depth - right.depth ||
    compare(left.entityId, right.entityId) ||
    compare(left.reason, right.reason)
  );
  const deepestDepth = finished.reduce(
    (maximum, receipt) => Math.max(maximum, receipt.depth),
    0
  );
  const deepestPaths = finished
    .filter((receipt) => receipt.depth === deepestDepth)
    .sort((left, right) => compare(JSON.stringify(left), JSON.stringify(right)))
    .slice(0, options.maxPaths);
  const uniqueCycles = new Map<string, TraversalCycle>();
  for (const cycle of cycles) {
    uniqueCycles.set(
      `${cycle.entities.join("\0")}\0${cycle.closingEdgeId}`,
      cycle
    );
  }
  const cycleReceipts = [...uniqueCycles.values()].sort((left, right) =>
    compare(JSON.stringify(left), JSON.stringify(right))
  );
  const truncated = limitReached || frontiers.some((frontier) =>
    ["depth-limit", "node-limit", "path-limit", "result-limit"].includes(
      frontier.reason
    )
  );

  return {
    reachedEntities: [...reached].sort(compare),
    traversedEdges: [...traversed.values()].sort((left, right) =>
      compare(left.id, right.id)
    ),
    report: {
      maxDepth: options.maxDepth,
      maxResults: options.maxResults,
      reachedDepth,
      resultCount: Math.max(0, reached.size - starts.length),
      truncated,
      direction: options.direction,
      status: traversalStatus(scope, frontiers),
      maxNodes: options.maxNodes,
      maxPaths: options.maxPaths,
      currentDepth: reachedDepth,
      visitedNodes: reached.size,
      visitedEntities: [...reached].sort(compare),
      exploredPaths: exploredStates,
      frontierCount: frontiers.length,
      frontiers,
      cycles: cycleReceipts,
      deepestPaths
    }
  };
}
