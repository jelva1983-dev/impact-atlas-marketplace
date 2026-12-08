import { describe, expect, it } from "vitest";

import { projectBoundedMcpReceipt } from
  "../../src/adapters/mcp/atlas-mcp-service.js";
import {
  evaluateCompleteness,
  type AnalysisScope
} from "../../src/core/index.js";

function oversizedAlreadyTruncatedScope(): AnalysisScope {
  return {
    projectId: "project:mcp-projection",
    revision: "fixture-revision",
    worktreeId: "worktree:mcp-projection",
    analysisContextId: "analysis-context:source-only",
    overlayId: "overlay:fixture",
    stagedOverlayId: "staged:fixture",
    unstagedOverlayId: "unstaged:fixture",
    overlayFreshness: "fresh",
    profiles: ["node:test"],
    extractors: [{
      extractorId: "typescript-ast",
      extractorVersion: "0.7.0",
      semanticIdentity: "private-semantic-identity",
      subject: "fixture",
      status: "supported"
    }],
    parseFailures: Array.from({ length: 256 }, (_, index) => ({
      path: `src/failure-${index}.ts`,
      extractorId: "fixture",
      message: `parse failure ${index}`
    })),
    skippedInputs: Array.from({ length: 256 }, (_, index) => ({
      path: `docs/skipped-${index}.md`,
      reason: `skipped input ${index}`,
      impact: "unknown_impact" as const
    })),
    unknownRelations: 0,
    staleEvidence: 0,
    truncated: true,
    generatedAt: "2026-08-18T00:00:00.000Z"
  };
}

describe("MCP public scope projection", () => {
  it("recomputes completeness when an already-truncated scope is bounded", () => {
    const scope = oversizedAlreadyTruncatedScope();
    const internalCompleteness = evaluateCompleteness(scope);
    const projected = projectBoundedMcpReceipt({
      scope,
      completeness: internalCompleteness
    });

    expect(projected.scope.parseFailures).toHaveLength(128);
    expect(projected.scope.skippedInputs).toHaveLength(128);
    expect(projected.scope.truncated).toBe(true);
    expect(projected.scope.extractors[0]).not.toHaveProperty(
      "semanticIdentity"
    );
    expect(projected.completeness).toEqual(
      evaluateCompleteness(projected.scope)
    );
    expect(projected.completeness.blockingReasons.length).toBeLessThan(
      internalCompleteness.blockingReasons.length
    );
  });
});
