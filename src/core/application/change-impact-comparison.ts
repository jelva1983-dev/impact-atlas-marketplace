import type { DependencyEdge, GraphEntity, SnapshotId } from "../domain/index.js";
import { normalizeWorkspaceRelativePath } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { getGraphEntityQueryIndex } from "./graph-query-index.js";

type GenerationReader = { readGeneration(id: SnapshotId): AtlasIndex | undefined };

export function readImpactBaseline(
  reader: GenerationReader, current: AtlasIndex, id: string, compatible: (index: AtlasIndex) => boolean
) {
  if (!/^snapshot:[0-9a-f]{24}$/u.test(id)) throw new RangeError("Expected an Atlas snapshot ID.");
  const baseline = id === current.graph.snapshotId ? current : reader.readGeneration(id as SnapshotId);
  const previous = baseline?.workspace.identity;
  const now = current.workspace.identity;
  if (!baseline || previous?.root !== now.root || previous.projectId !== now.projectId ||
      previous.worktreeId !== now.worktreeId || baseline.scope.profiles.length !== current.scope.profiles.length ||
      !baseline.scope.profiles.every((profile, i) => profile === current.scope.profiles[i]) ||
      !compatible(baseline)) {
    throw new RangeError("The baseline generation is unavailable for this worktree, profile and analyzer.");
  }
  return baseline;
}

export function impactInputHashes(index: AtlasIndex) {
  return new Map(index.workspace.inputs.filter(input => input.state === "present")
    .map(input => [input.path, input.contentHash]));
}

export function impactFileChange(
  before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, path: string
) {
  const previous = before.get(path);
  const current = after.get(path);
  if (previous === undefined) return current === undefined ? "unavailable" : "added";
  if (current === undefined) return "removed";
  return previous === current ? "unchanged" : "modified";
}

export function compareImpactWorkspace(
  before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, plannedFiles?: readonly string[]
) {
  const changed = [...new Set([...before.keys(), ...after.keys()])].sort()
    .flatMap(path => {
      const state = impactFileChange(before, after, path);
      return state === "unchanged" || state === "unavailable" ? [] : [{ path, state }];
    });
  const planned = plannedFiles && new Set(plannedFiles.map(path => {
    const relative = normalizeWorkspaceRelativePath(path);
    if (!relative) throw new RangeError("Expected workspace-relative planned file paths.");
    return relative;
  }));
  const outside = planned ? changed.filter(file => !planned.has(file.path)) : [];
  return {
    changedFiles: changed.length,
    examples: changed.slice(0, 8),
    ...(planned ? {
      planComparison: { state: "compared" as const, plannedFiles: planned.size, changedFiles: changed.length,
        insidePlan: changed.length - outside.length, outsidePlan: outside.length,
        examplesOutsidePlan: outside.slice(0, 8).map(file => file.path) }
    } : {})
  };
}

function endpointPath(entity: GraphEntity) {
  const path = entity.attributes.path ?? entity.attributes.sourcePath;
  return typeof path === "string" ? path : undefined;
}

function relationInventory(index: AtlasIndex, edges: Iterable<DependencyEdge>) {
  const { entityById } = getGraphEntityQueryIndex(index.graph);
  const inventory = new Map<string, {
    relation: DependencyEdge["relation"];
    from: string;
    to: string;
    paths: Set<string>;
    evidence: Set<string>;
  }>();
  for (const edge of edges) {
    const from = entityById.get(edge.source);
    const to = entityById.get(edge.target);
    if (!from || !to) continue;
    const evidence = edge.evidence.filter(item => !item.stale && index.scope.profiles.includes(item.profile));
    if (!evidence.length) continue;
    const key = JSON.stringify([from.lineageId, edge.relation, to.lineageId, edge.condition ?? null]);
    let row = inventory.get(key);
    if (!row) {
      row = { relation: edge.relation, from: from.name.slice(0, 120), to: to.name.slice(0, 120),
        paths: new Set(), evidence: new Set() };
      inventory.set(key, row);
    }
    for (const path of [endpointPath(from), endpointPath(to), ...evidence.map(item => item.location?.path)]) {
      if (path) row.paths.add(path);
    }
    for (const item of evidence) row.evidence.add(item.profile + ":" + item.confidence);
  }
  return inventory;
}

export function compareImpactRelations(
  before: AtlasIndex, beforeEdges: Iterable<DependencyEdge>, after: AtlasIndex, afterEdges: Iterable<DependencyEdge>
) {
  const previous = relationInventory(before, beforeEdges);
  const current = relationInventory(after, afterEdges);
  const counts = { added: 0, removed: 0, evidenceChanged: 0 };
  const examples: { change: keyof typeof counts; from: string; to: string; relation: DependencyEdge["relation"];
    paths: string[] }[] = [];
  const reviewPaths = new Set<string>();
  for (const key of new Set([...previous.keys(), ...current.keys()])) {
    const a = previous.get(key);
    const b = current.get(key);
    const row = (b ?? a)!;
    const change = !a ? "added" : !b ? "removed" :
      a.evidence.size !== b.evidence.size || [...a.evidence].some(value => !b.evidence.has(value))
        ? "evidenceChanged" : undefined;
    if (!change) continue;
    counts[change]++;
    const paths = [...new Set([...(a?.paths ?? []), ...(b?.paths ?? [])])].sort();
    for (const path of paths) reviewPaths.add(path);
    if (examples.length < 8) examples.push({
      change, from: row.from, to: row.to, relation: row.relation, paths: paths.slice(0, 3)
    });
  }
  return { counts, examples, reviewPaths };
}
