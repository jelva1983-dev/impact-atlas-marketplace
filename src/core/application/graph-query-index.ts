import type {
  DependencyEdge,
  EntityId,
  GraphEntity,
  ProjectGraph
} from "../domain/index.js";

export interface GraphEntityQueryIndex {
  readonly entityById: ReadonlyMap<EntityId, GraphEntity>;
  readonly entitiesByName: ReadonlyMap<string, readonly GraphEntity[]>;
  readonly entitiesByPath: ReadonlyMap<string, readonly GraphEntity[]>;
}

export interface IncidentGraphEdges {
  readonly incoming: readonly DependencyEdge[];
  readonly outgoing: readonly DependencyEdge[];
}

const entityIndexes = new WeakMap<ProjectGraph, GraphEntityQueryIndex>();
const entityIdLookups = new WeakMap<
  ProjectGraph,
  Map<EntityId, GraphEntity | undefined>
>();
const incomingEdgeIndexes = new WeakMap<
  ProjectGraph,
  ReadonlyMap<EntityId, readonly DependencyEdge[]>
>();
const outgoingEdgeIndexes = new WeakMap<
  ProjectGraph,
  ReadonlyMap<EntityId, readonly DependencyEdge[]>
>();
const incidentEdgeCaches = new WeakMap<
  ProjectGraph,
  Map<EntityId, IncidentGraphEdges>
>();

function append<TKey, TValue>(
  map: Map<TKey, TValue[]>,
  key: TKey,
  value: TValue
): void {
  const current = map.get(key);
  if (current === undefined) {
    map.set(key, [value]);
  } else {
    current.push(value);
  }
}

/** Avoids building the full entity index for a one-off exact-ID lookup. */
export function findGraphEntityById(
  graph: ProjectGraph,
  entityId: EntityId
): GraphEntity | undefined {
  let lookups = entityIdLookups.get(graph);
  if (lookups === undefined) {
    lookups = new Map<EntityId, GraphEntity | undefined>();
    entityIdLookups.set(graph, lookups);
  }
  if (lookups.has(entityId)) return lookups.get(entityId);
  const entity = entityIndexes.get(graph)?.entityById.get(entityId) ??
    graph.entities.find((candidate) => candidate.id === entityId);
  lookups.set(entityId, entity);
  return entity;
}

/**
 * Builds one lazy, generation-scoped entity index without changing the graph's
 * enumerable shape or canonical serialization. Array values retain source
 * graph order so query projections remain byte-for-byte deterministic.
 */
export function getGraphEntityQueryIndex(
  graph: ProjectGraph
): GraphEntityQueryIndex {
  const cached = entityIndexes.get(graph);
  if (cached !== undefined) return cached;

  const entityById = new Map<EntityId, GraphEntity>();
  const entitiesByName = new Map<string, GraphEntity[]>();
  const entitiesByPath = new Map<string, GraphEntity[]>();
  for (const entity of graph.entities) {
    entityById.set(entity.id, entity);
    append(entitiesByName, entity.name, entity);
    if (typeof entity.attributes.path === "string") {
      append(entitiesByPath, entity.attributes.path, entity);
    }
    if (typeof entity.attributes.sourcePath === "string" && entity.attributes.sourcePath !== entity.attributes.path) {
      append(entitiesByPath, entity.attributes.sourcePath, entity);
    }
  }
  const index: GraphEntityQueryIndex = {
    entityById,
    entitiesByName,
    entitiesByPath
  };
  entityIndexes.set(graph, index);
  return index;
}

export function getDirectionalGraphEdgeIndex(
  graph: ProjectGraph,
  direction: "forward" | "reverse"
): ReadonlyMap<EntityId, readonly DependencyEdge[]> {
  const cache = direction === "forward"
    ? outgoingEdgeIndexes
    : incomingEdgeIndexes;
  const cached = cache.get(graph);
  if (cached !== undefined) return cached;
  const edges = new Map<EntityId, DependencyEdge[]>();
  for (const edge of graph.edges) {
    append(edges, direction === "forward" ? edge.source : edge.target, edge);
  }
  cache.set(graph, edges);
  return edges;
}

/** Caches only the requested entity's incident edges for explain queries. */
export function getIncidentGraphEdges(
  graph: ProjectGraph,
  entityId: EntityId
): IncidentGraphEdges {
  let generationCache = incidentEdgeCaches.get(graph);
  if (generationCache === undefined) {
    generationCache = new Map<EntityId, IncidentGraphEdges>();
    incidentEdgeCaches.set(graph, generationCache);
  }
  const cached = generationCache.get(entityId);
  if (cached !== undefined) return cached;
  const incomingIndex = incomingEdgeIndexes.get(graph);
  const outgoingIndex = outgoingEdgeIndexes.get(graph);
  let incoming = incomingIndex && (incomingIndex.get(entityId) ?? []);
  let outgoing = outgoingIndex && (outgoingIndex.get(entityId) ?? []);
  if (incoming === undefined || outgoing === undefined) {
    const collectedIncoming: DependencyEdge[] = [];
    const collectedOutgoing: DependencyEdge[] = [];
    for (const edge of graph.edges) {
      if (incoming === undefined && edge.target === entityId) {
        collectedIncoming.push(edge);
      }
      if (outgoing === undefined && edge.source === entityId) {
        collectedOutgoing.push(edge);
      }
    }
    incoming ??= collectedIncoming;
    outgoing ??= collectedOutgoing;
  }
  const incident: IncidentGraphEdges = { incoming, outgoing };
  generationCache.set(entityId, incident);
  return incident;
}
