import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { atlasToolNames } from "../../src/adapters/mcp/tool-contracts.js";
import { atlasStatusOutputSchema } from "../../src/adapters/mcp/tool-schemas.js";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

const workspace = {
  projectId: "project:fixture",
  revision: "revision:fixture",
  worktreeId: "worktree:fixture",
  overlayId: "overlay:fixture",
  stagedOverlayId: "staged:fixture",
  unstagedOverlayId: "unstaged:fixture",
  root: "C:/fixture",
  generatedAt: "2026-08-03T00:00:00.000Z"
};

const scope = {
  projectId: workspace.projectId,
  revision: workspace.revision,
  worktreeId: workspace.worktreeId,
  overlayId: workspace.overlayId,
  stagedOverlayId: workspace.stagedOverlayId,
  unstagedOverlayId: workspace.unstagedOverlayId,
  generatedAt: workspace.generatedAt,
  overlayFreshness: "fresh" as const,
  profiles: ["node:development"],
  extractors: [],
  parseFailures: [],
  skippedInputs: [],
  unknownRelations: 0,
  staleEvidence: 0,
  truncated: false
};

const capabilities = {
  apiVersion: "1" as const,
  transport: "stdio" as const,
  persistence: "sqlite-immutable-generations" as const,
  tools: [...atlasToolNames],
  profiles: ["node:development"],
  limits: { maxPaths: 100, maxDepth: 100, maxResults: 500, maxOutputBytes: 1_000_000 },
  hooksRequired: false as const
};

describe("calibration compatibility and generic-core contract", () => {
  it("keeps the public MCP surface at exactly five tools", () => {
    expect(atlasToolNames).toEqual([
      "atlas_status", "atlas_impact", "atlas_explain", "atlas_path",
      "atlas_refresh"
    ]);
  });

  it("accepts both the legacy status shape and the additive calibration summary", () => {
    const legacy = {
      ok: true as const,
      data: {
        indexed: false,
        workspace,
        scope,
        completeness: { state: "complete" as const, verdict: "safe_to_scope" as const, blockingReasons: [], advisoryReasons: [] },
        capabilities
      }
    };
    expect(atlasStatusOutputSchema.parse(legacy)).toEqual(legacy);
    const additive = {
      ...legacy,
      data: {
        ...legacy.data,
        calibration: {
          schemaVersion: "1" as const,
          profiles: [{
            profileId: "node:development",
            lifecycleState: "partially_calibrated" as const,
            generation: "snapshot:fixture",
            validationSequence: 1,
            driftStatus: "current" as const,
            technologies: 2,
            capabilities: {
              supported: 5, partial: 2, unsupported: 0, failed: 0,
              not_applicable: 3, not_checked: 1
            },
            modules: 1,
            seeds: 3,
            recommendedProfiles: ["node:development"],
            unclassifiedEntities: 1,
            ambiguousEntities: 0,
            sharedEntities: 0,
            crossModuleEntities: 0,
            truncated: false
          }]
        }
      }
    };
    expect(atlasStatusOutputSchema.parse(additive)).toEqual(additive);
  });

  it("contains no consumer-specific calibration rules or external graph fallback dependency", () => {
    const files = execFileSync(
      "git",
      ["-c", "safe.directory=", "-c", `safe.directory=${projectRoot}`, "ls-files", "-z", "src/core", "src/adapters", "src/plugins/impact-atlas/skills/impact-atlas/SKILL.md", "package.json", "package-lock.json"],
      { cwd: projectRoot, encoding: "utf8" }
    ).split("\0").filter(Boolean);
    const content = files.map((file) => readFileSync(path.join(projectRoot, file), "utf8")).join("\n");
    expect(content).not.toMatch(/INTERNAL_REFERENCE_PROJECT|\bPRIVATE_TENANT\b|Attendance|Finance|Marketplace/u);
    const dependencyFiles = ["src/core", "src/adapters", "package.json", "package-lock.json"];
    const dependencyPaths = execFileSync(
      "git", ["-c", "safe.directory=", "-c", `safe.directory=${projectRoot}`, "ls-files", "-z", ...dependencyFiles],
      { cwd: projectRoot, encoding: "utf8" }
    ).split("\0").filter(Boolean);
    const dependencyContent = dependencyPaths.map((file) =>
      readFileSync(path.join(projectRoot, file), "utf8")
    ).join("\n");
    expect(dependencyContent).not.toMatch(/\bGraphify\b|\bNetworkX\b|graphify-out/u);
  });
});
