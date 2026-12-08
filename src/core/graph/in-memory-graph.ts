import { createHash } from "node:crypto";
import type {
  DependencyEdge,
  EntityId,
  EntityKind,
  Evidence,
  GraphEntity,
  LineageId,
  ProjectGraph,
  RelationKind,
  SourceLocation,
  SnapshotId
} from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";

export function asEntityId(value: string): EntityId {
  return value as EntityId;
}

export function asLineageId(value: string): LineageId {
  return value as LineageId;
}

export function asSnapshotId(value: string): SnapshotId {
  return value as SnapshotId;
}

export interface AddEntityInput {
  readonly key: string;
  readonly lineageKey?: string;
  readonly kind: EntityKind;
  readonly name: string;
  readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

export interface AddEdgeInput {
  readonly source: EntityId;
  readonly target: EntityId;
  readonly relation: RelationKind;
  readonly evidence: readonly Evidence[];
  readonly condition?: string;
}

export interface GraphConflictSourceEvidence {
  readonly declarationKind?: string;
  readonly location: SourceLocation;
}

function safeRelativeSourcePath(value: string): string | undefined {
  const normalized = value.replaceAll("\\", "/");
  if (
    normalized.length === 0 ||
    normalized.length > 4_096 ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//u.test(normalized) ||
    normalized.split("/").some((part) => part === "..") ||
    /[\u0000-\u001f\u007f]/u.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function safeConflictEvidence(
  evidence: readonly GraphConflictSourceEvidence[]
): readonly GraphConflictSourceEvidence[] {
  const safe = new Map<string, GraphConflictSourceEvidence>();
  for (const item of evidence) {
    const path = safeRelativeSourcePath(item.location.path);
    const { startLine, startColumn, endLine, endColumn } = item.location;
    if (
      path === undefined ||
      !Number.isSafeInteger(startLine) ||
      startLine < 1 ||
      !Number.isSafeInteger(startColumn) ||
      startColumn < 1 ||
      (endLine !== undefined &&
        (!Number.isSafeInteger(endLine) || endLine < startLine)) ||
      (endColumn !== undefined &&
        (!Number.isSafeInteger(endColumn) || endColumn < 1))
    ) {
      continue;
    }
    const declarationKind =
      item.declarationKind !== undefined &&
      /^[a-z][a-z0-9_-]{0,63}$/u.test(item.declarationKind)
        ? item.declarationKind
        : undefined;
    const normalized: GraphConflictSourceEvidence = {
      ...(declarationKind === undefined ? {} : { declarationKind }),
      location: {
        path,
        startLine,
        startColumn,
        ...(endLine === undefined ? {} : { endLine }),
        ...(endColumn === undefined ? {} : { endColumn })
      }
    };
    safe.set(JSON.stringify(normalized), deepFreeze(normalized));
  }
  return Object.freeze([...safe.entries()]
    .sort((left, right) => compareCodePoints(left[0], right[0]))
    .slice(0, 16)
    .map((entry) => entry[1]));
}

export class GraphEntityConflictError extends Error {
  readonly category = "ENTITY_FACT_CONFLICT" as const;
  readonly sourceEvidence: readonly GraphConflictSourceEvidence[];

  constructor(
    readonly entityId: EntityId,
    sourceEvidence: readonly GraphConflictSourceEvidence[] = []
  ) {
    super(`Conflicting graph facts produced the same entity ID: ${entityId}.`);
    this.name = "GraphEntityConflictError";
    this.sourceEvidence = safeConflictEvidence(sourceEvidence);
  }
}

export class GraphEdgeConflictError extends Error {
  readonly category = "EDGE_FACT_CONFLICT" as const;
  readonly sourceEvidence: readonly GraphConflictSourceEvidence[];

  constructor(
    readonly edgeId: string,
    sourceEvidence: readonly GraphConflictSourceEvidence[] = []
  ) {
    super(`Conflicting graph facts produced the same edge ID: ${edgeId}.`);
    this.name = "GraphEdgeConflictError";
    this.sourceEvidence = safeConflictEvidence(sourceEvidence);
  }
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalAttributes(
  attributes: Readonly<Record<string, string | number | boolean>>
): string {
  return JSON.stringify(
    Object.entries(attributes).sort(([left], [right]) =>
      compareCodePoints(left, right)
    )
  );
}

function canonicalEvidence(item: Evidence): string {
  return JSON.stringify({
    confidence: item.confidence,
    detail: item.detail ?? null,
    extractorId: item.extractorId,
    extractorVersion: item.extractorVersion,
    kind: item.kind,
    location: item.location ?? null,
    profile: item.profile,
    provenance: item.provenance,
    sourceTruthClass: item.sourceTruthClass ?? null,
    ...(item.sourceRevision === undefined ? {} : { sourceRevision: item.sourceRevision }),
    ...(item.sourceContentHash === undefined ? {} : { sourceContentHash: item.sourceContentHash }),
    revision: item.revision,
    stale: item.stale,
    validFrom: item.validFrom,
    validTo: item.validTo ?? null
  });
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  for (const entry of Object.values(value)) {
    deepFreeze(entry);
  }
  return Object.freeze(value);
}

function normalizedEvidence(
  evidence: readonly Evidence[]
): readonly Evidence[] {
  if (evidence.length === 0 || evidence.length > 256) {
    throw new RangeError("Graph edges require between 1 and 256 evidence records.");
  }
  const byKey = new Map<string, Evidence>();
  for (const item of structuredClone([...evidence])) {
    for (const value of [
      item.extractorId,
      item.extractorVersion,
      item.revision,
      item.profile,
      item.validFrom,
      item.validTo,
      item.detail,
      item.location?.path
    ]) {
      if (value !== undefined && value.length > 4_096) {
        throw new RangeError("Graph edge evidence exceeds the text limit.");
      }
    }
    byKey.set(canonicalEvidence(item), deepFreeze(item));
  }
  return Object.freeze([...byKey.entries()]
    .sort((left, right) => compareCodePoints(left[0], right[0]))
    .map((entry) => entry[1]));
}

function sameEdge(
  edge: DependencyEdge,
  input: AddEdgeInput
): boolean {
  return (
    edge.source === input.source &&
    edge.target === input.target &&
    edge.relation === input.relation &&
    edge.condition === input.condition &&
    JSON.stringify(edge.evidence.map(canonicalEvidence).sort(compareCodePoints)) ===
      JSON.stringify(input.evidence.map(canonicalEvidence).sort(compareCodePoints))
  );
}

export class InMemoryGraphBuilder {
  readonly #snapshotId: SnapshotId;
  readonly #entities = new Map<EntityId, GraphEntity>();
  readonly #edges = new Map<string, DependencyEdge>();

  constructor(snapshotKey: string) {
    this.#snapshotId = asSnapshotId(stableId("snapshot", snapshotKey));
  }

  get snapshotId(): SnapshotId {
    return this.#snapshotId;
  }

  *entitiesOfKind(kind: EntityKind): Iterable<GraphEntity> {
    for (const entity of this.#entities.values()) if (entity.kind === kind) yield entity;
  }

  *edgesOfRelation(relation: RelationKind): Iterable<DependencyEdge> {
    for (const edge of this.#edges.values()) if (edge.relation === relation) yield edge;
  }

  findEntityByKey(key: string): GraphEntity | undefined {
    return this.#entities.get(asEntityId(stableId("entity", key)));
  }

  addEntity(input: AddEntityInput): GraphEntity {
    const id = asEntityId(stableId("entity", input.key));
    const attributes = deepFreeze(
      structuredClone(input.attributes ?? {})
    );
    const existing = this.#entities.get(id);
    if (existing !== undefined) {
      const expectedLineageId = asLineageId(
        stableId("lineage", input.lineageKey ?? input.key)
      );
      if (
        existing.lineageId !== expectedLineageId ||
        existing.kind !== input.kind ||
        existing.name !== input.name ||
        canonicalAttributes(existing.attributes) !==
          canonicalAttributes(attributes)
      ) {
        throw new GraphEntityConflictError(id);
      }
      return existing;
    }

    const entity: GraphEntity = deepFreeze({
      id,
      lineageId: asLineageId(
        stableId("lineage", input.lineageKey ?? input.key)
      ),
      snapshotId: this.#snapshotId,
      kind: input.kind,
      name: input.name,
      attributes
    });
    this.#entities.set(id, entity);
    return entity;
  }

  addEdge(input: AddEdgeInput): DependencyEdge {
    if (!this.#entities.has(input.source) || !this.#entities.has(input.target)) {
      throw new Error(
        `Cannot add ${input.relation} edge for an entity outside this graph.`
      );
    }

    const evidence = normalizedEvidence(input.evidence);
    const normalizedInput = { ...input, evidence };
    const evidenceKey = evidence
      .map((item) =>
        JSON.stringify({
          extractorId: item.extractorId,
          extractorVersion: item.extractorVersion,
          profile: item.profile,
          location: item.location
        })
      )
      .sort(compareCodePoints)
      .join("|");
    const nonStaticEvidenceKey = evidence.some(
      (item) => item.provenance !== "static_source"
    )
      ? `|${evidence.map(canonicalEvidence).sort(compareCodePoints).join("|")}`
      : "";
    const id = stableId(
      "edge",
      `${input.source}|${input.relation}|${input.target}|${input.condition ?? ""}|${evidenceKey}${nonStaticEvidenceKey}`
    );
    const existing = this.#edges.get(id);
    if (existing !== undefined) {
      if (!sameEdge(existing, normalizedInput)) {
        throw new GraphEdgeConflictError(id, evidence
          .filter((item) => item.location !== undefined)
          .map((item) => ({ location: item.location! })));
      }
      return existing;
    }

    const base = {
      id,
      source: input.source,
      target: input.target,
      relation: input.relation,
      directed: true as const,
      evidence
    };
    const edge: DependencyEdge = deepFreeze(
      input.condition === undefined
        ? base
        : { ...base, condition: input.condition }
    );
    this.#edges.set(id, edge);
    return edge;
  }

  build(): ProjectGraph {
    return deepFreeze({
      snapshotId: this.#snapshotId,
      entities: [...this.#entities.values()].sort((left, right) =>
        compareCodePoints(left.id, right.id)
      ),
      edges: [...this.#edges.values()].sort((left, right) =>
        compareCodePoints(left.id, right.id)
      )
    });
  }
}

function semanticEntity(entity: GraphEntity) {
  return {
    id: entity.id,
    lineageId: entity.lineageId,
    kind: entity.kind,
    name: entity.name,
    attributes: entity.attributes
  };
}

function semanticEdge(edge: DependencyEdge) {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    relation: edge.relation,
    directed: edge.directed,
    condition: edge.condition,
    evidence: edge.evidence.map((item) => ({
      kind: item.kind,
      confidence: item.confidence,
      extractorId: item.extractorId,
      extractorVersion: item.extractorVersion,
      revision: item.revision,
      profile: item.profile,
      provenance: item.provenance,
      sourceTruthClass: item.sourceTruthClass,
      sourceRevision: item.sourceRevision,
      sourceContentHash: item.sourceContentHash,
      stale: item.stale,
      location: item.location,
      detail: item.detail
    }))
  };
}

export function semanticGraphSignature(graph: ProjectGraph): string {
  return JSON.stringify({
    entities: graph.entities.map(semanticEntity)
      .sort((left, right) => compareCodePoints(left.id, right.id)),
    edges: graph.edges.map(semanticEdge)
      .sort((left, right) =>
        compareCodePoints(JSON.stringify(left), JSON.stringify(right))
      )
  });
}

// Hash the same JSON as semanticGraphSignature without allocating a string
// for the entire graph. The serialized edge starts with its encoded ID.
export function semanticGraphHash(graph: ProjectGraph): string {
  const hash = createHash("sha256");
  hash.update('{"entities":[');
  const entities = [...graph.entities].sort((left, right) => compareCodePoints(left.id, right.id));
  for (const [position, entity] of entities.entries()) {
    if (position !== 0) hash.update(",");
    hash.update(JSON.stringify(semanticEntity(entity)));
  }
  hash.update('],"edges":[');
  const edges = [...graph.edges].sort((left, right) => {
    if (left.id === right.id) {
      return compareCodePoints(JSON.stringify(semanticEdge(left)), JSON.stringify(semanticEdge(right)));
    }
    return compareCodePoints(JSON.stringify(left.id), JSON.stringify(right.id));
  });
  for (const [position, edge] of edges.entries()) {
    if (position !== 0) hash.update(",");
    hash.update(JSON.stringify(semanticEdge(edge)));
  }
  return hash.update("]}").digest("hex");
}
