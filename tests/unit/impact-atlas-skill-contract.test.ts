import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { normalizeAtlasRefreshError } from
  "../../src/adapters/mcp/mcp-errors.js";
import { atlasToolNames } from
  "../../src/adapters/mcp/tool-contracts.js";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);
const normalizeCrLf = (text: string): string =>
  text.replace(/\r\n/gu, "\n");

const skillSource = readFileSync(
  path.join(
    projectRoot,
    "src",
    "plugins",
    "impact-atlas",
    "skills",
    "impact-atlas",
    "SKILL.md"
  ),
  "utf8"
);
const skill = normalizeCrLf(skillSource);

describe("Impact Atlas skill integration contract", () => {
  it("keeps semantic checks portable across LF and CRLF only", () => {
    const lfSkill = normalizeCrLf(skillSource);
    const crlfSkill = lfSkill.replace(/\n/gu, "\r\n");
    const requiredMultilinePhrase =
      "the user explicitly\nrequests that profile";
    const requiredWording = "Never substitute the main worktree";
    const requiredPathExample = "`path/to/file.ts#symbolName` form";
    const containsRequired = (text: string, required: string): boolean =>
      normalizeCrLf(text).includes(required);

    expect(normalizeCrLf(lfSkill)).toBe(lfSkill);
    expect(normalizeCrLf(crlfSkill)).toBe(lfSkill);
    for (const representation of [lfSkill, crlfSkill]) {
      expect(containsRequired(representation, requiredMultilinePhrase)).toBe(true);
      expect(containsRequired(representation, requiredWording)).toBe(true);
      expect(containsRequired(representation, requiredPathExample)).toBe(true);
    }

    const semanticMutation = lfSkill.replace(
      requiredWording,
      "Always substitute the main worktree"
    );
    const missingPhrase = lfSkill.replace(requiredMultilinePhrase, "");
    const wordingMutation = lfSkill.replace(
      requiredMultilinePhrase,
      "the user implicitly\nrequests that profile"
    );
    const pathMutation = lfSkill.replace(
      requiredPathExample,
      "`path/to/file.ts#renamedSymbol` form"
    );
    const loneCr = lfSkill.replace(
      requiredMultilinePhrase,
      "the user explicitly\rrequests that profile"
    );

    expect(containsRequired(semanticMutation, requiredWording)).toBe(false);
    expect(containsRequired(missingPhrase, requiredMultilinePhrase)).toBe(false);
    expect(containsRequired(wordingMutation, requiredMultilinePhrase)).toBe(false);
    expect(containsRequired(pathMutation, requiredPathExample)).toBe(false);
    expect(normalizeCrLf(loneCr)).toContain("explicitly\rrequests");
    expect(containsRequired(loneCr, requiredMultilinePhrase)).toBe(false);
  });

  it("reuses the accepted node:development generation without a profile sweep", () => {
    expect(skill).toContain("Call `atlas_status` first with that exact root");
    expect(skill).toContain("the MCP default is `node:development`");
    expect(skill).toContain("`scope.overlayFreshness` is `fresh`, and `generationCompatibility` is\n   `compatible`");
    expect(skill).toContain("`generationCompatibility: incompatible`");
    expect(skill).toContain("Never sweep or probe all supported");
    expect(skill).toContain("never expand to additional\n   profiles automatically");
  });

  it.each(["browser", "edge"])(
    "permits an explicit or directly evidenced %s profile only as a separate result",
    (profile) => {
      expect(skill).toContain("the user explicitly\nrequests that profile");
      expect(skill).toContain("target change contains direct evidence that it is\nrelevant");
      expect(skill).toContain("Call `atlas_status` separately for each justified profile");
      expect(skill).toContain("each as a separate generation and coverage result");
      expect(skill).toContain(`\`${profile}\``);
    }
  );

  it("pins every Atlas call and refresh to the exact current worktree", () => {
    expect(skill).toContain("Resolve the exact canonical Git root for the current worktree");
    expect(skill).toContain("questions. Pass\n   the same exact root and profile to every call");
    expect(skill).toContain("report the current canonical root and\n`worktreeId`");
    expect(skill).toContain("Never substitute the main worktree");
    expect(skill).toContain("refresh incrementally only for that exact authorized worktree");
  });

  it("fails closed on a real refresh or engine failure", () => {
    expect(skill).toContain("If `atlas_refresh` fails non-recoverably");
    expect(skill).toContain("Return the full bounded error receipt");
    expect(skill).toContain("Atlas returns `INTERNAL_ERROR`");
    expect(skill).toContain("failure as `ATLAS_ENGINE_FAILURE`");
    expect(skill).toContain("Do not attempt seed repair on an invalid generation");
    expect(skill).toContain("claim that Atlas cleared the change scope, merge, or deployment");
    expect(skill).toContain("Continue already authorized independent work");
  });

  it("repairs a directory seed such as src/features/module-x", () => {
    expect(skill).toContain("Never pass a directory, path prefix, glob");
    expect(skill).toContain("`src/features/module-x` are discovery scopes, not entity locators");
    expect(skill).toContain("Reject directories");
  });

  it("rejects a nonexistent file seed before retrying Atlas", () => {
    expect(skill).toContain("Confirm the file\nexists inside the canonical worktree");
    expect(skill).toContain("nonexistent files");
  });

  it("repairs a file seed that is missing its extension", () => {
    expect(skill).toContain("including its extension");
    expect(skill).toContain("extensionless file guesses");
  });

  it("treats a logical module label as a discovery scope", () => {
    expect(skill).toContain("Logical module labels");
    expect(skill).toContain("logical module\nlabel directly to `atlas_impact`");
  });

  it("normalizes Windows slashes without changing the repository root", () => {
    expect(skill).toContain("replacing Windows\nbackslashes with `/`");
    expect(skill).toContain("keeping the\nworkspace-relative root");
  });

  it("accepts an exact indexed TypeScript file", () => {
    expect(skill).toContain("an exact indexed workspace-root-relative file path");
    expect(skill).toContain("including its extension");
  });

  it("accepts internal declarations and indexed untracked files", () => {
    expect(skill).toContain("`path/to/file.ts#symbolName` form");
    expect(skill).toContain("including a non-exported declaration");
    expect(skill).toContain("An untracked file\ncan be a valid seed when present in the indexed overlay");
  });

  it("keeps build artifacts out of the consumer repository in read-only review", () => {
    expect(skill).toContain("a no-emit typecheck");
    expect(skill).toContain("caches outside the consumer repository or run them on an external scratch\ncopy");
  });

  it("accepts an exact unique RPC or database object", () => {
    expect(skill).toContain("an exact unique indexed entity name");
    expect(skill).toContain("a database object such as `public.items`");
    expect(skill).toContain("RPC, relation, migration-defined object");
  });

  it("continues when the first seed is invalid and a repaired seed is valid", () => {
    expect(skill).toContain("Validate candidates with `atlas_impact` one at a time");
    expect(skill).toContain("Stop repairing that logical seed when one\n   canonical entry entity succeeds");
    expect(skill).toContain("Continue the review when at least one canonical entry entity");
  });

  it("stops after bounded repair exhaustion", () => {
    expect(skill).toContain("at most three repaired attempts");
    expect(skill).toContain("`ENTITY_SEED_RESOLUTION_FAILED`");
    expect(skill).toContain("`ATLAS_FAILED_REVIEW_STOPPED`");
    expect(skill).toContain("Never repeat an\n   identical invalid request");
  });

  it("does not invoke Graphify for INVALID_ARGUMENT seed repair", () => {
    expect(skill).toContain("`INVALID_ARGUMENT`, `No indexed\nentity matches`");
    expect(skill).toContain("Seed repair never invokes Graphify");
  });

  it("does not trigger a nine-profile sweep for INVALID_ARGUMENT", () => {
    expect(skill).toContain("do not change profiles during seed repair");
    expect(skill).toContain("or a nine-profile sweep");
  });

  it("stops immediately on INTERNAL_ERROR", () => {
    expect(skill).toContain("Atlas returns `INTERNAL_ERROR`");
    expect(skill).toContain("stop the Atlas workflow immediately");
    expect(skill).toContain("Do not attempt seed repair");
  });

  it("reuses an existing node:development generation during seed repair", () => {
    expect(skill).toContain("Reuse that exact generation when `indexed` is true");
    expect(skill).toContain("Do not refresh and do not change profiles during seed repair");
  });

  it("discovers multiple concrete seeds for a large module", () => {
    expect(skill).toContain("discover the module inventory before the first\nimpact traversal");
    expect(skill).toContain("Build multiple concrete entry seeds");
    expect(skill).toContain("UI routes/components, Server\nActions, domain services");
    expect(skill).toContain("RPC/database objects, migrations, external\nconsumers, and tests");
    expect(skill).toContain("Never claim full module coverage from a\nsingle seed");
  });

  it("consumes compatible calibration without overstating unsupported capabilities", () => {
    expect(skill).toContain("When `atlas_status` returns a bounded `calibration` summary");
    expect(skill).toContain("`supported`, `partial`, `unsupported`");
    expect(skill).toContain("Profile recommendations do not imply that a generation exists");
    expect(skill).toContain("A golden path remains\n`proposed`");
  });

  it.each(["CHANGE", "REVIEW", "MODULE_AUDIT", "RELEASE"])(
    "defines the generic %s workflow",
    (mode) => expect(skill).toContain(`### ${mode}`)
  );

  it("keeps READ_ONLY_REVIEW validations separate from command-free STATIC_ANALYSIS_ONLY", () => {
    expect(skill).toContain("READ_ONLY_REVIEW permits no source edit");
    expect(skill).toContain("For tests and builds that generate files, redirect all output and");
    expect(skill).toContain("STATIC_ANALYSIS_ONLY is stricter and command-free");
    expect(skill).toContain("no source edit, tests, build,\nlint, typecheck");
  });

  it("contains no consumer-specific workflow vocabulary", () => {
    expect(skill).not.toMatch(/INTERNAL_REFERENCE_PROJECT|PRIVATE_TENANT|Attendance|Finance|Marketplace/u);
  });

  it("uses the explicit caller-input and fatal Atlas reason taxonomy", () => {
    for (const reason of [
      "CALLER_INPUT_ERROR_REPAIRED",
      "ENTITY_SEED_RESOLUTION_FAILED",
      "ATLAS_ENGINE_FAILURE",
      "ATLAS_REFRESH_FAILURE",
      "ATLAS_GENERATION_FAILURE"
    ]) {
      expect(skill).toContain(`\`${reason}\``);
    }
    expect(skill).toContain("not by `retryable` alone");
  });

  it.each(["Graphify", "NetworkX", "`graphify-out`"])(
    "prohibits an automatic %s fallback",
    (engine) => {
      expect(skill).toContain(engine);
      expect(skill).toContain("An alternate dependency graph requires specific user authorization");
      expect(skill).toContain("such findings under their own evidence source");
    }
  );

  it("requires explicit approval and truthful labeling for source-only work", () => {
    expect(skill).toContain("explicitly authorized source-only review");
    expect(skill).toContain("Report the evidence for that work");
    expect(skill).toContain("Report\nsuch findings under their own evidence source.");
  });

  it("defines exactly the four allowed review classifications", () => {
    const classifications = [...skill.matchAll(
      /^- `((?:ATLAS|SOURCE_ONLY)[A-Z_]+)`:/gmu
    )].map((match) => match[1]);
    expect(classifications).toEqual([
      "ATLAS_BACKED_REVIEW",
      "ATLAS_INCOMPLETE_WITH_SOURCE_VERIFICATION",
      "ATLAS_FAILED_REVIEW_STOPPED",
      "SOURCE_ONLY_REVIEW_EXPLICITLY_APPROVED"
    ]);
  });

  it("keeps the MCP surface at exactly five tools", () => {
    expect(atlasToolNames).toEqual([
      "atlas_status",
      "atlas_impact",
      "atlas_explain",
      "atlas_path",
      "atlas_refresh"
    ]);
  });

  it("returns an actionable bounded receipt for an unknown refresh failure", () => {
    const error = normalizeAtlasRefreshError(
      new Error("unbounded implementation detail"),
      {
        failureStage: "index_and_publish",
        canonicalRoot: "C:\\workspace\\linked",
        projectId: "project:one",
        worktreeId: "worktree:linked",
        revision: "a".repeat(40),
        overlayId: "overlay:one",
        profiles: ["node:development"],
        mode: "incremental"
      }
    ).atlasError;

    expect(error).toEqual({
      code: "INTERNAL_ERROR",
      message:
        "Impact Atlas could not refresh the requested worktree/profile generation.",
      retryable: false,
      details: {
        operation: "atlas_refresh",
        failureStage: "index_and_publish",
        canonicalRoot: "C:\\workspace\\linked",
        projectId: "project:one",
        worktreeId: "worktree:linked",
        revision: "a".repeat(40),
        overlayId: "overlay:one",
        profiles: ["node:development"],
        mode: "incremental"
      }
    });
    expect(JSON.stringify(error)).not.toContain("unbounded implementation detail");
  });
});
