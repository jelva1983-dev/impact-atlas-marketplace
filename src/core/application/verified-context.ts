import type { DependencyEdge, GraphEntity, RelationConfidence } from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { rangeResolver } from "./context-range.js";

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
  readonly mapProof?: string | undefined;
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
  const resolvers = new Map<string, ReturnType<typeof rangeResolver>>();
  const configuration = [...inputs.values()].filter(i =>
    /(?:^|\/)(?:package(?:-lock)?|tsconfig(?:\.[^/]+)?|jsconfig)\.json$/u.test(i.path) &&
    !i.path.split("/").includes("node_modules")).map(i => [i.path, i.contentHash]);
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
    if (!sources.has(path)) {
      const read = readBoundedTypeScriptSource(input, index.workspace.identity.root, 2 * 1024 * 1024);
      sources.set(path, "text" in read ? read.text.split(/\r\n|[\r\n]/u) : null);
    }
    const range = sources.get(path)?.slice(first - 1, last);
    if (!range?.length || range.length !== last - first + 1 || range.some(text => text.length > 400)) {
      return { ...row, state: "unavailable" as const };
    }
    const source = range.join("\n");
    const lines = sources.get(path)!;
    if (!resolvers.has(path) && lines) resolvers.set(path, rangeResolver(path, lines));
    const local = from === path && fact.confidence === "confirmed" &&
      (fact.relation === "declares" || fact.relation === "calls")
      ? resolvers.get(path)?.(fact.from.name, line, column, first, last, source) : undefined;
    const fileKey = (file?: string) => file === path && local ? local : file && inputs.get(file)?.contentHash;
    const id = stableId("context", JSON.stringify([
      "source-context-v3", binding, configuration, path, local ?? [input.contentHash, first, last, line, column],
      fact.relation, fact.from.lineageId, fileKey(from), fact.to?.lineageId, fileKey(to),
      fact.confidence, fact.evidenceKey
    ]));
    const reusable = retained.has(id);
    if (!includeSources && !reusable) return { ...row, id, state: "read" as const };
    const proof = stableId("context-proof", id + "\0" + source);
    receipts.push({ id, proof });
    if (reusable) return { ...row, id, state: "reuse" as const, textOnly: true as const };
    return { ...row, id, state: "read" as const, source, proof };
  });
  return { items, receipts };
}

type ProjectedSite = ReturnType<typeof projectVerifiedContext>["items"][number];
export interface CompactContextSite {
  line: number;
  column: number;
  reusedRange?: [number, number];
  textOnly?: true;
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
    if (item.state === "reuse") {
      site.reusedRange = [item.range.startLine, item.range.endLine];
      site.textOnly = true;
    }
    if (item.state === "unavailable") site.unavailable = true;
    fact.sites.push(site);
    if ("source" in item && item.source !== undefined) {
      item.source.split("\n").forEach((text, offset) => file.lines.set(item.range.startLine + offset, text));
    }
  }
  // A page may mix one new site and previously verified overlapping sites.
  // Their receipts still bind the full ranges. Only omit duplicate display
  // lines for this exact path in this same verified page.
  for (const file of files.values()) {
    for (const fact of file.facts.values()) for (const site of fact.sites) {
      if (!site.reusedRange || !site.textOnly) continue;
      const [first,last] = site.reusedRange;
      for (let n=first; n<=last; n++) file.lines.delete(n);
    }
  }
  return [...files].map(([path, file]) => ({ path, facts: [...file.facts.values()],
    ...(file.lines.size ? { source: mergeSourceLines(file.lines) } : {})
  }));
}
