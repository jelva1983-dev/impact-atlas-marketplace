import type { DependencyEdge, EntityId, Evidence, GraphEntity, ProjectGraph, SnapshotId } from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { fileKey, testKey } from "./graph-keys.js";
import { getDirectionalGraphEdgeIndex, getGraphEntityQueryIndex } from "./graph-query-index.js";
import { resolveEntityReference } from "./graph-queries.js";
import { SOURCE_FILE_READ_TEST_CONDITION } from "./typescript-test-contributor.js";

export interface VerifiedSourceLink {
  readonly source: EntityId;
  readonly target: EntityId;
  readonly testHash: string;
  readonly targetHash: string;
  readonly targetPath: string;
  readonly readLine: number;
}

export interface SourceLinkProposal {
  readonly generation: string;
  readonly testPath: string;
  readonly target: string;
  readonly readLine?: number | undefined;
}

export type SourceLinkResult = {
  readonly snapshotId: SnapshotId;
  readonly sourceLink: {
    readonly state: "recorded" | "already_indexed";
    readonly source: EntityId;
    readonly target: EntityId;
    readonly testPath: string;
    readonly targetPath: string;
    readonly readLine: number;
  } | {
    readonly state: "unverified";
    readonly reason: "source_or_target_unavailable" | "exact_file_read_unproven";
  };
};

function verifiedFileRead(index: AtlasIndex, source: EntityId, targetPath: string, line?: number): Evidence | undefined {
  const file = stableId("entity", fileKey(index.scope.projectId, targetPath)) as EntityId;
  const test = getGraphEntityQueryIndex(index.graph).entityById.get(source);
  const incoming = getDirectionalGraphEdgeIndex(index.graph, "reverse");
  for (const edge of incoming.get(file) ?? []) {
    if (edge.source !== source || edge.relation !== "tests" || edge.condition !== SOURCE_FILE_READ_TEST_CONDITION) continue;
    const witness = edge.evidence.find(evidence => evidence.provenance === "static_source" &&
      evidence.location !== undefined && evidence.location.path === test?.attributes.path &&
      (line === undefined || evidence.location.startLine === line) && usableEvidence(index, evidence));
    if (witness !== undefined) return witness;
  }
  return undefined;
}

function usableEvidence(index: AtlasIndex, evidence: Evidence): boolean {
  return !evidence.stale && (evidence.confidence === "confirmed" || evidence.confidence === "may") &&
    index.scope.profiles.includes(evidence.profile);
}

function hasTestLink(index: AtlasIndex, source: EntityId, target: EntityId): boolean {
  return getDirectionalGraphEdgeIndex(index.graph, "reverse").get(target)?.some(edge =>
    edge.source === source && edge.relation === "tests" && edge.evidence.some(evidence => usableEvidence(index, evidence))) === true;
}

function sourcePath(entity: GraphEntity | undefined): string | undefined {
  if (entity === undefined || typeof entity.attributes.path !== "string") return undefined;
  return entity.attributes.path;
}

export function verifySourceLink(index: AtlasIndex, proposal: SourceLinkProposal): {
  readonly result: SourceLinkResult;
  readonly link?: VerifiedSourceLink;
} {
  const snapshotId = index.graph.snapshotId;
  const testPath = proposal.testPath.replaceAll("\\", "/").replace(/^\.\//u, "");
  const source = stableId("entity", testKey(index.scope.projectId, testPath)) as EntityId;
  const test = getGraphEntityQueryIndex(index.graph).entityById.get(source);
  let target: GraphEntity | undefined;
  try { target = resolveEntityReference(index, proposal.target); } catch { /* No unique indexed target. */ }
  const targetPath = sourcePath(target);
  const testInput = index.workspace.inputs.find(input => input.path === testPath && input.state === "present");
  const targetInput = index.workspace.inputs.find(input => input.path === targetPath && input.state === "present");
  if (test?.kind !== "test" || target === undefined || !["file", "symbol", "route"].includes(target.kind) ||
      targetPath === undefined || testInput === undefined || targetInput === undefined) {
    return { result: { snapshotId, sourceLink: { state: "unverified", reason: "source_or_target_unavailable" } } };
  }
  const readLine = verifiedFileRead(index, source, targetPath, proposal.readLine)?.location?.startLine;
  if (readLine === undefined) {
    return { result: { snapshotId, sourceLink: { state: "unverified", reason: "exact_file_read_unproven" } } };
  }
  const alreadyIndexed = hasTestLink(index, source, target.id);
  const result = { snapshotId, sourceLink: { state: alreadyIndexed ? "already_indexed" : "recorded",
    source, target: target.id, testPath, targetPath, readLine } } as const;
  return alreadyIndexed ? { result } : { result, link: { source, target: target.id,
    testHash: testInput.contentHash, targetHash: targetInput.contentHash, targetPath, readLine } };
}

const projections = new WeakMap<ProjectGraph, { key: string; graph: ProjectGraph }>();

export function withVerifiedSourceLinks(index: AtlasIndex, links: readonly VerifiedSourceLink[]): AtlasIndex {
  if (links.length === 0 || index.scope.overlayFreshness !== "fresh") return index;
  const key = stableId("source-links", JSON.stringify(links));
  const cached = projections.get(index.graph);
  if (cached?.key === key) {
    return cached.graph === index.graph ? index : { ...index, graph: cached.graph, sourceLinkProjection: key };
  }
  const { entityById } = getGraphEntityQueryIndex(index.graph);
  const inputs = new Map(index.workspace.inputs.filter(input => input.state === "present").map(input => [input.path, input.contentHash]));
  const edges: DependencyEdge[] = [];
  for (const link of links) {
    const test = entityById.get(link.source);
    const testPath = sourcePath(test);
    const targetPath = sourcePath(entityById.get(link.target));
    if (test?.kind !== "test" || testPath === undefined || targetPath !== link.targetPath ||
        inputs.get(testPath) !== link.testHash || inputs.get(targetPath) !== link.targetHash) continue;
    const witness = verifiedFileRead(index, link.source, targetPath, link.readLine);
    if (witness === undefined || hasTestLink(index, link.source, link.target)) continue;
    edges.push({
      id: stableId("edge", JSON.stringify([link.source, link.target, "verified-test-source-read", link.readLine])),
      source: link.source, target: link.target, relation: "tests", directed: true,
      condition: "verified-test-source-read",
      evidence: [{ ...witness, kind: "inferred", confidence: "may", sourceContentHash: link.testHash,
        detail: "Atlas verified that the test reads this exact source file. Coverage of the selected symbol or route is unproven." }]
    });
  }
  const graph = edges.length === 0 ? index.graph : Object.freeze({ ...index.graph, edges: Object.freeze([...index.graph.edges, ...edges]) });
  projections.set(index.graph, { key, graph });
  return graph === index.graph ? index : { ...index, graph, sourceLinkProjection: key };
}
