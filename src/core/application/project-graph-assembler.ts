import type { AnalysisProfile } from "../domain/index.js";
import { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import {
  normalizeAnalysisContextId,
  SOURCE_ONLY_ANALYSIS_CONTEXT_ID
} from "./analysis-context.js";

export function analysisSnapshotKey(
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  requestedAnalysisContextId?: string,
  additionalSnapshotKeys: readonly string[] = []
): string {
  const analysisContextId = normalizeAnalysisContextId(
    requestedAnalysisContextId
  );
  const sourceKey =
    `${workspace.identity.projectId}|${workspace.identity.revision}|` +
    `${workspace.identity.overlayId}|` +
    profiles.map((profile) => profile.id).join(",");
  const contextualKey = analysisContextId === SOURCE_ONLY_ANALYSIS_CONTEXT_ID
    ? sourceKey
    : `${sourceKey}|${analysisContextId}`;
  return additionalSnapshotKeys.length === 0
    ? contextualKey
    : `${contextualKey}|contributors:${
      [...new Set(additionalSnapshotKeys)].sort().join(",")
    }`;
}

export function createAnalysisGraphBuilder(
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  analysisContextId?: string,
  additionalSnapshotKeys: readonly string[] = []
): InMemoryGraphBuilder {
  return new InMemoryGraphBuilder(
    analysisSnapshotKey(
      workspace,
      profiles,
      analysisContextId,
      additionalSnapshotKeys
    )
  );
}

export function selectAnalysisGraphBuilder(
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  analysisContextId: string | undefined,
  builder: InMemoryGraphBuilder | undefined,
  additionalSnapshotKeys: readonly string[] = []
): InMemoryGraphBuilder {
  const expected = createAnalysisGraphBuilder(
    workspace,
    profiles,
    analysisContextId,
    additionalSnapshotKeys
  );
  if (builder !== undefined && builder.snapshotId !== expected.snapshotId) {
    throw new Error(
      "Injected graph builder belongs to a different analysis context."
    );
  }
  return builder ?? expected;
}
