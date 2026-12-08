import type { DatabaseSync } from "node:sqlite";

import type { AtlasIndex } from "../../core/application/atlas-engine.js";
import { normalizeAnalysisContextId } from "../../core/application/analysis-context.js";
import {
  profilesKey,
  rowInteger,
  rowText,
  type SqliteRow
} from "./sqlite-codec.js";

export function assertExistingGenerationMatches(
  database: DatabaseSync,
  index: AtlasIndex,
  semanticHash: string
): void {
  const row = database.prepare(
    `SELECT
       project_id, worktree_id, revision, overlay_id, profiles_key,
       analysis_context_id, semantic_hash, entity_count, edge_count
     FROM generations WHERE snapshot_id = ?`
  ).get(index.graph.snapshotId) as SqliteRow | undefined;
  const mismatches = row === undefined
    ? ["missing_generation"]
    : [
      rowText(row, "project_id") === index.scope.projectId
        ? undefined : "project_id",
      rowText(row, "worktree_id") === index.scope.worktreeId
        ? undefined : "worktree_id",
      rowText(row, "revision") === index.scope.revision
        ? undefined : "revision",
      rowText(row, "overlay_id") === index.scope.overlayId
        ? undefined : "overlay_id",
      rowText(row, "profiles_key") === profilesKey(index.scope.profiles)
        ? undefined : "profiles_key",
      rowText(row, "analysis_context_id") ===
        normalizeAnalysisContextId(index.scope.analysisContextId)
        ? undefined : "analysis_context_id",
      rowText(row, "semantic_hash") === semanticHash
        ? undefined : "semantic_hash",
      rowInteger(row, "entity_count") === index.graph.entities.length
        ? undefined : "entity_count",
      rowInteger(row, "edge_count") === index.graph.edges.length
        ? undefined : "edge_count"
    ].filter((item): item is string => item !== undefined);
  if (mismatches.length > 0) {
    throw new Error(
      "Snapshot identity collision with different generation content or scope: " +
      mismatches.join(", ") + "."
    );
  }
}
