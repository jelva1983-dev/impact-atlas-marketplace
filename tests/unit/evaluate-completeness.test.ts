import { describe, expect, it } from "vitest";

import {
  evaluateCompleteness,
  type AnalysisScope
} from "../../src/core/index.js";

function completeScope(
  overrides: Partial<AnalysisScope> = {}
): AnalysisScope {
  return {
    projectId: "project-atlas",
    revision: "0123456789abcdef",
    worktreeId: "worktree-main",
    overlayId: "overlay-1",
    stagedOverlayId: "staged-1",
    unstagedOverlayId: "unstaged-1",
    overlayFreshness: "fresh",
    profiles: ["node:production"],
    extractors: [
      {
        extractorId: "typescript",
        extractorVersion: "0.1.0",
        subject: "typescript",
        status: "supported"
      }
    ],
    parseFailures: [],
    skippedInputs: [],
    unknownRelations: 0,
    staleEvidence: 0,
    truncated: false,
    generatedAt: "2026-07-28T00:00:00.000Z",
    ...overrides
  };
}

describe("evaluateCompleteness", () => {
  it("permits scoped safety only for a complete analysis", () => {
    const result = evaluateCompleteness(completeScope());

    expect(result.state).toBe("complete");
    expect(result.verdict).toBe("safe_to_scope");
    expect(result.blockingReasons).toEqual([]);
  });

  it.each([
    [
      "parse failure",
      { parseFailures: [{ path: "src/a.ts", extractorId: "ts", message: "bad AST" }] },
      "PARSE_FAILURE"
    ],
    [
      "unsupported extractor",
      {
        extractors: [
          {
            extractorId: "rust",
            extractorVersion: "0.1.0",
            subject: "rust",
            status: "unsupported" as const
          }
        ]
      },
      "EXTRACTOR_UNAVAILABLE"
    ],
    [
      "unknown relation",
      { unknownRelations: 1 },
      "UNKNOWN_RELATION"
    ],
    [
      "stale overlay",
      { overlayFreshness: "stale" as const },
      "OVERLAY_NOT_FRESH"
    ],
    [
      "truncated traversal",
      { truncated: true },
      "TRUNCATED"
    ]
  ])("marks %s as incomplete", (_name, overrides, expectedCode) => {
    const result = evaluateCompleteness(completeScope(overrides));

    expect(result.state).toBe("incomplete");
    expect(result.verdict).toBe("incomplete");
    expect(result.blockingReasons.map((reason) => reason.code)).toContain(
      expectedCode
    );
  });

  it("allows an explicit safe exclusion but reports it as advisory", () => {
    const result = evaluateCompleteness(
      completeScope({
        skippedInputs: [
          {
            path: "vendor/",
            reason: "Excluded by the configured repository boundary.",
            impact: "safe_exclusion"
          }
        ]
      })
    );

    expect(result.state).toBe("complete");
    expect(result.advisoryReasons).toHaveLength(1);
  });

  it("blocks when a skipped input has unknown impact", () => {
    const result = evaluateCompleteness(
      completeScope({
        skippedInputs: [
          {
            path: "generated/client.ts",
            reason: "Generator provenance is missing.",
            impact: "unknown_impact"
          }
        ]
      })
    );

    expect(result.state).toBe("incomplete");
    expect(result.blockingReasons[0]?.code).toBe(
      "SKIPPED_UNKNOWN_IMPACT"
    );
  });
});
