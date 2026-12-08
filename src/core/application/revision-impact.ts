import type { AtlasIndex } from "./atlas-engine.js";
import type { GraphEntity } from "../domain/index.js";
import { getDirectionalGraphEdgeIndex, getGraphEntityQueryIndex } from "./graph-query-index.js";
import { reviewImpact, symbolsAt } from "./change-workflow.js";
import type { CommitChange } from "../workspace/git-workspace.js";

export function revisionImpact(
  index: AtlasIndex,
  changes: readonly CommitChange[],
  side: "before" | "after",
) {
  const files = getGraphEntityQueryIndex(index.graph).entitiesByPath;
  const seeds = new Map<string, GraphEntity>();
  const gaps: string[] = [];
  const selected = changes.flatMap((change) => {
    const file = change[side];
    if (file === null) return [];
    const all = files.get(file) ?? [];
    const symbols = new Map<string, GraphEntity>();
    const sqlSites = /\.sql$/iu.test(file) ? all.filter(entity => entity.kind === "file").flatMap(entity =>
      (getDirectionalGraphEdgeIndex(index.graph, "forward").get(entity.id) ?? [])
        .filter(edge => edge.relation === "references" && edge.evidence.some(item =>
          !item.stale && item.extractorId === "postgres-standalone-routines" && item.location?.path === file))) : [];
    for (const edge of sqlSites) {
      const inHunk = edge.evidence.some(({location}) => location && change.hunks.some(h => {
        const first = side === "before" ? h.oldStart : h.newStart;
        const count = side === "before" ? h.oldCount : h.newCount;
        return count && location.startLine < first + count && (location.endLine ?? location.startLine) >= first;
      }));
      if (change.wholeFile || inHunk) {
        const target = getGraphEntityQueryIndex(index.graph).entityById.get(edge.target);
        if (target) symbols.set(target.id, target);
      }
    }
    // Candidate catalog matches in a script do not establish a deployed change.
    if (sqlSites.length) gaps.push(file);
    let fileScope = change.wholeFile;
    for (const h of change.hunks) {
      const first = side === "before" ? h.oldStart : h.newStart,
        count = side === "before" ? h.oldCount : h.newCount;
      if (!count) continue;
      const match = symbolsAt(index, file, first, first + count - 1);
      if (!match.length) fileScope = true;
      for (const e of match) symbols.set(e.id, e);
    }
    if (fileScope)
      for (const e of all)
        if (e.kind !== "file" && e.kind !== "module") symbols.set(e.id, e);
    if (
      !symbols.size &&
      (fileScope ||
        change.hunks.some(
          (h) => (side === "before" ? h.oldCount : h.newCount) > 0,
        ))
    ) {
      for (const e of all.filter(
        (e) => e.kind === "module" || e.kind === "file",
      ))
        symbols.set(e.id, e);
      if (!gaps.includes(file)) gaps.push(file);
    }
    for (const e of symbols.values()) seeds.set(e.id, e);
    return [
      {
        file,
        scope: fileScope ? "whole_file" : "changed_lines",
        count: symbols.size,
        symbols: [...symbols.values()]
          .slice(0, 16)
          .map((e) => ({ name: e.name, id: e.id })),
        truncated: symbols.size > 16,
      },
    ];
  });
  return { selected, gaps, impact: reviewImpact(index, [...seeds.values()]) };
}
