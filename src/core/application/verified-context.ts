import type { DependencyEdge, GraphEntity, RelationConfidence } from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";

export const MAX_CONTEXT_FILES = 8;
export const MAX_CONTEXT_RECEIPTS = MAX_CONTEXT_FILES * 3;

export interface ContextReceipt {
  readonly id: string;
  readonly proof: string;
}

export interface ContextCheck {
  readonly generation: string;
  readonly target: string;
  readonly files?: readonly string[] | undefined;
  readonly cursor?: string | undefined;
  readonly receipts?: readonly ContextReceipt[] | undefined;
  readonly pageProof?: string | undefined;
}

export interface ContextAnchor {
  readonly path: string;
  readonly first: number;
  readonly last: number;
  readonly line: number;
  readonly column: number;
  readonly fact: {
    readonly relation: DependencyEdge["relation"] | "declares";
    readonly from: GraphEntity;
    readonly to?: GraphEntity | undefined;
    readonly confidence: RelationConfidence;
    readonly evidenceKey: string;
  };
}

const sourcePath = (entity: GraphEntity | undefined) => {
  const path = entity?.attributes.path ?? entity?.attributes.sourcePath;
  return typeof path === "string" ? path : undefined;
};

/** Reuse only source and immediate graph evidence that still hold in this index. */
export function projectVerifiedContext(
  index: AtlasIndex, anchors: readonly ContextAnchor[], retained: ReadonlySet<string>,
  includeSources: boolean
) {
  const inputs = new Map(index.workspace.inputs.filter(input => input.state === "present").map(input => [input.path, input]));
  const sources = new Map<string, readonly string[] | null>();
  const hashes = [...new Set(index.scope.extractors.map(item => item.extractorId + ":" + item.extractorVersion))].sort();
  const binding = [index.workspace.identity.projectId, index.workspace.identity.worktreeId,
    index.scope.profiles, index.scope.analysisContextId, index.scope.postgresBaselineId,
    index.workspace.corpusAdmission.policyVersion, hashes];
  const receipts: ContextReceipt[] = [];
  const items = anchors.map(({ path, first, last, line, column, fact }) => {
    const from = sourcePath(fact.from);
    const to = sourcePath(fact.to);
    const input = inputs.get(path);
    const row = {
      path, range: { startLine: first, endLine: last }, line, column,
      evidence: { relation: fact.relation, from: fact.from.name.slice(0, 120), to: fact.to?.name.slice(0, 120) ?? null,
        confidence: fact.confidence }
    };
    if (!input || (from && !inputs.has(from)) || (to && !inputs.has(to))) {
      return { ...row, state: "unavailable" as const };
    }
    const id = stableId("context", JSON.stringify([
      "source-context-v1", binding, path, input.contentHash, first, last, line, fact.relation,
      fact.from.lineageId, from && inputs.get(from)?.contentHash,
      fact.to?.lineageId, to && inputs.get(to)?.contentHash, fact.confidence, fact.evidenceKey
    ]));
    const reusable = retained.has(id);
    if (!includeSources && !reusable) return { ...row, id, state: "read" as const };
    if (!sources.has(path)) {
      const read = readBoundedTypeScriptSource(input, index.workspace.identity.root, 2 * 1024 * 1024);
      sources.set(path, "text" in read ? read.text.split(/\r\n|[\r\n]/u) : null);
    }
    const range = sources.get(path)?.slice(first - 1, last);
    if (!range?.length || range.length !== last - first + 1 || range.some(text => text.length > 400)) {
      return { ...row, state: "unavailable" as const };
    }
    const source = range.join("\n");
    const proof = stableId("context-proof", id + "\0" + source);
    receipts.push({ id, proof });
    if (reusable) return { ...row, id, state: "reuse" as const };
    return { ...row, id, state: "read" as const, source, proof };
  });
  return { items, receipts };
}

type ProjectedSite = ReturnType<typeof projectVerifiedContext>["items"][number];
export interface CompactContextSite {
  line: number;
  column: number;
  reusedRange?: [number, number];
  unavailable?: true;
}

type CompactFact = ProjectedSite["evidence"] & { sites: CompactContextSite[] };

function mergeSourceLines(lines: ReadonlyMap<number, string>) {
  const sections: { startLine: number; lines: string[] }[] = [];
  for (const [line, text] of [...lines].sort(([a], [b]) => a - b)) {
    const current = sections.at(-1);
    if (current && line === current.startLine + current.lines.length) current.lines.push(text);
    else sections.push({ startLine: line, lines: [text] });
  }
  return sections.map(section => ({ startLine: section.startLine, source: section.lines.join("\n") }));
}

/** Repeated paths, source lines and per-site acknowledgement IDs stay out of compact MCP replies. */
export function compactContextFiles(items: readonly ProjectedSite[]) {
  const files = new Map<string, { facts: Map<string, CompactFact>; lines: Map<number, string> }>();
  for (const item of items) {
    let file = files.get(item.path);
    if (!file) {
      file = { facts: new Map(), lines: new Map() };
      files.set(item.path, file);
    }
    const key = JSON.stringify(item.evidence);
    let fact = file.facts.get(key);
    if (!fact) {
      fact = { ...item.evidence, sites: [] };
      file.facts.set(key, fact);
    }
    const site: CompactContextSite = { line: item.line, column: item.column };
    if (item.state === "reuse") site.reusedRange = [item.range.startLine, item.range.endLine];
    if (item.state === "unavailable") site.unavailable = true;
    fact.sites.push(site);
    if ("source" in item && item.source !== undefined) {
      item.source.split("\n").forEach((text, offset) => file.lines.set(item.range.startLine + offset, text));
    }
  }
  return [...files].map(([path, file]) => ({ path, facts: [...file.facts.values()],
    ...(file.lines.size ? { source: mergeSourceLines(file.lines) } : {})
  }));
}
