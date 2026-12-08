import type {
  DependencyEdge,
  EntityId,
  GraphEntity,
  ProjectGraph,
  RelationConfidence
} from "../domain/index.js";
import { isTraversalEligibleEdge } from "./bounded-graph-traversal.js";

export const ACTIVE_APPLICATION_REACHABILITY_VERSION = "2";

export type ActiveReachabilityClass =
  | "ACTIVE_ENTRY_REACHABLE"
  | "ACTIVE_MEMBER_REACHABLE"
  | "EXPORTED_BUT_UNPROVEN"
  | "DORMANT_OR_ORPHAN"
  | "TEST_ONLY"
  | "GENERATED"
  | "UNKNOWN";

export type StaticReachabilityCertainty = "confirmed" | "may" | "unknown";

export interface ActiveReachabilityReceipt {
  readonly schemaVersion: "impact-atlas.active-reachability.v1";
  readonly classification: ActiveReachabilityClass;
  readonly certainty: StaticReachabilityCertainty;
  readonly rootEntityIds: readonly EntityId[];
  readonly rootEntityIdsTruncated: boolean;
  readonly sourceTruthClass: "SOURCE_STATIC_DERIVATION";
  readonly runtimeExecutionClaimed: false;
}

interface ReachState {
  readonly certainty: StaticReachabilityCertainty;
  readonly roots: ReadonlySet<EntityId>;
  readonly rootsTruncated: boolean;
}

const MAX_REACHABILITY_ROOT_RECEIPTS = 32;

const activeReachabilityCache = new WeakMap<
  ProjectGraph,
  Map<string, ReadonlyMap<EntityId, ActiveReachabilityReceipt>>
>();

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function entityPath(entity: GraphEntity): string | undefined {
  return typeof entity.attributes.path === "string"
    ? entity.attributes.path.replaceAll("\\", "/")
    : undefined;
}

function isTestEntity(entity: GraphEntity): boolean {
  const path = entityPath(entity);
  return entity.kind === "test" || (
    path !== undefined &&
    /(?:^|\/)(?:test|tests|__tests__)\/|(?:\.spec|\.test)\.[cm]?[jt]sx?$/iu
      .test(path)
  );
}

function isGeneratedEntity(entity: GraphEntity): boolean {
  const path = entityPath(entity);
  return entity.kind === "generated_artifact" ||
    entity.attributes.inputKind === "generated" ||
    (path !== undefined && /(?:^|\/)(?:generated|dist|build)(?:\/|$)/iu.test(path));
}

function exportedNames(entity: GraphEntity): readonly string[] {
  const value = entity.attributes.exportedNames;
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
      ? parsed
      : [];
  } catch {
    return [];
  }
}

function isNextPageEntry(entity: GraphEntity): boolean {
  const path = entityPath(entity);
  return entity.kind === "symbol" &&
    path !== undefined &&
    /(?:^|\/)app(?:\/.*)?\/page\.[cm]?[jt]sx?$/u.test(path) &&
    exportedNames(entity).includes("default");
}

function isEntry(entity: GraphEntity): boolean {
  return entity.kind === "route" || isNextPageEntry(entity) ||
    entity.attributes.entryKind === "nextjs_page";
}

function edgeCertainty(edge: DependencyEdge): StaticReachabilityCertainty {
  if (edge.evidence.some((item) =>
    staticEvidenceConfidence(item.confidence, item.extractorId) === "confirmed"
  )) return "confirmed";
  if (edge.evidence.some((item) => staticEvidenceConfidence(item.confidence, item.extractorId) === "may")) return "may";
  return "unknown";
}

function weaker(
  left: StaticReachabilityCertainty,
  right: StaticReachabilityCertainty
): StaticReachabilityCertainty {
  const rank: Readonly<Record<StaticReachabilityCertainty, number>> = {
    confirmed: 0,
    may: 1,
    unknown: 2
  };
  return rank[left] >= rank[right] ? left : right;
}

function certaintyRank(value: StaticReachabilityCertainty): number {
  return value === "confirmed" ? 0 : value === "may" ? 1 : 2;
}

function stronger(
  left: StaticReachabilityCertainty,
  right: StaticReachabilityCertainty
): StaticReachabilityCertainty {
  return weaker(left, right) === left ? right : left;
}

function exportedButUnproven(entity: GraphEntity): boolean {
  if (entity.kind === "api_operation" && entity.attributes.exported === true) {
    return true;
  }
  if (entity.kind !== "symbol" || entity.attributes.exported !== true) {
    return false;
  }
  const path = entityPath(entity) ?? "";
  const componentLike = /\.[jt]sx$/iu.test(path) && /^[A-Z]/u.test(entity.name);
  return !componentLike;
}

function traversableForReachability(
  edge: DependencyEdge,
  entityById: ReadonlyMap<EntityId, GraphEntity>
): boolean {
  if (edge.condition?.split("&&").some((part) => part.trim() === "type-only")) {
    return false;
  }
  const source = entityById.get(edge.source);
  if (
    edge.relation === "imports" &&
    (source?.kind === "file" || source?.kind === "module")
  ) {
    return false;
  }
  if (isTraversalEligibleEdge(edge, entityById)) return true;
  if (edge.relation !== "contains") return false;
  const target = entityById.get(edge.target);
  return source !== undefined && target?.kind === "symbol" &&
    (source.kind === "file" || source.kind === "module") &&
    target.attributes.exported === true;
}

export function classifyActiveApplicationReachability(
  graph: ProjectGraph,
  profiles: readonly string[]
): ReadonlyMap<EntityId, ActiveReachabilityReceipt> {
  const profileKey = [...new Set(profiles)].sort(compare).join("\u0000");
  const cached = activeReachabilityCache.get(graph)?.get(profileKey);
  if (cached !== undefined) return cached;
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const admittedProfiles = new Set(profiles);
  const adjacency = new Map<EntityId, DependencyEdge[]>();
  for (const edge of graph.edges) {
    if (
      edge.evidence.some(item => item.extractorId === "client-test-trace") ||
      !traversableForReachability(edge, entityById) ||
      !edge.evidence.some((item) => admittedProfiles.has(item.profile))
    ) continue;
    const list = adjacency.get(edge.source) ?? [];
    list.push(edge);
    adjacency.set(edge.source, list);
  }
  for (const edges of adjacency.values()) {
    edges.sort((left, right) => compare(left.id, right.id));
  }

  const roots = graph.entities.filter((entity) =>
    isEntry(entity) && !isTestEntity(entity) && !isGeneratedEntity(entity)
  ).sort((left, right) => compare(left.id, right.id));
  const reached = new Map<EntityId, ReachState>();
  const queue: Array<{ readonly entityId: EntityId; readonly rootId: EntityId;
    readonly certainty: StaticReachabilityCertainty }> = [];
  for (const root of roots) {
    reached.set(root.id, {
      certainty: "confirmed",
      roots: new Set([root.id]),
      rootsTruncated: false
    });
    queue.push({ entityId: root.id, rootId: root.id, certainty: "confirmed" });
  }

  let queueIndex = 0;
  while (queueIndex < queue.length) {
    const current = queue[queueIndex];
    queueIndex += 1;
    if (current === undefined) break;
    for (const edge of adjacency.get(current.entityId) ?? []) {
      const target = entityById.get(edge.target);
      if (target === undefined || isTestEntity(target) || isGeneratedEntity(target)) {
        continue;
      }
      const certainty = weaker(current.certainty, edgeCertainty(edge));
      const prior = reached.get(target.id);
      const rootsForTarget = new Set(prior?.roots ?? []);
      const addedRoot = !rootsForTarget.has(current.rootId);
      const recordedRoot = addedRoot &&
        rootsForTarget.size < MAX_REACHABILITY_ROOT_RECEIPTS;
      const rootsTruncated = prior?.rootsTruncated === true ||
        (addedRoot && rootsForTarget.size >= MAX_REACHABILITY_ROOT_RECEIPTS);
      if (recordedRoot) {
        rootsForTarget.add(current.rootId);
      }
      const improved = prior === undefined ||
        certaintyRank(certainty) < certaintyRank(prior.certainty);
      if (prior === undefined || improved || recordedRoot ||
        rootsTruncated !== (prior?.rootsTruncated ?? false)) {
        reached.set(target.id, {
          certainty: prior === undefined
            ? certainty
            : stronger(prior.certainty, certainty),
          roots: rootsForTarget,
          rootsTruncated
        });
        if (prior === undefined || improved || recordedRoot) {
          queue.push({ entityId: target.id, rootId: current.rootId, certainty });
        }
      }
    }
  }

  const receipts = new Map<EntityId, ActiveReachabilityReceipt>();
  const exportedContainers = new Set<EntityId>();
  for (const edge of graph.edges) {
    if (edge.relation !== "contains") continue;
    const source = entityById.get(edge.source);
    const target = entityById.get(edge.target);
    const path = source === undefined ? undefined : entityPath(source);
    if (
      (source?.kind === "file" || source?.kind === "module") &&
      path !== undefined && !/\.[jt]sx$/iu.test(path) &&
      target !== undefined && exportedButUnproven(target)
    ) {
      exportedContainers.add(source.id);
    }
  }
  for (const entity of graph.entities) {
    const state = reached.get(entity.id);
    const classification: ActiveReachabilityClass = isTestEntity(entity)
      ? "TEST_ONLY"
      : isGeneratedEntity(entity)
        ? "GENERATED"
        : isEntry(entity)
          ? "ACTIVE_ENTRY_REACHABLE"
          : state !== undefined
            ? "ACTIVE_MEMBER_REACHABLE"
            : exportedButUnproven(entity) || exportedContainers.has(entity.id)
              ? "EXPORTED_BUT_UNPROVEN"
              : entity.kind === "file" || entity.kind === "module" ||
                  entity.kind === "symbol" || entity.kind === "api_operation"
                ? "DORMANT_OR_ORPHAN"
                : "UNKNOWN";
    receipts.set(entity.id, Object.freeze({
      schemaVersion: "impact-atlas.active-reachability.v1",
      classification,
      certainty: state?.certainty ??
        (classification === "ACTIVE_ENTRY_REACHABLE" ? "confirmed" : "unknown"),
      rootEntityIds: Object.freeze([...(state?.roots ?? [])].sort(compare)),
      rootEntityIdsTruncated: state?.rootsTruncated ?? false,
      sourceTruthClass: "SOURCE_STATIC_DERIVATION",
      runtimeExecutionClaimed: false
    }));
  }
  const graphCache = activeReachabilityCache.get(graph) ?? new Map();
  graphCache.set(profileKey, receipts);
  activeReachabilityCache.set(graph, graphCache);
  return receipts;
}

export function staticEvidenceConfidence(
  confidence: RelationConfidence, extractorId?: string
): StaticReachabilityCertainty {
  if (confidence === "observed" && extractorId === "client-test-trace") return "may";
  return confidence === "confirmed" || confidence === "observed"
    ? "confirmed"
    : confidence === "may"
      ? "may"
      : "unknown";
}
