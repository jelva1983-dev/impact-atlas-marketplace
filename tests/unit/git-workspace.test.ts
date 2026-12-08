import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileHashCache } from "../../src/core/workspace/bounded-workspace-file.js";

import {
  discoverGitWorkspace,
  isDependencyStorePath,
  verifyGitWorkspaceFreshness
} from "../../src/core/index.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryDirectories: string[] = [];

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function repository(): string {
  const root = createCanonicalTemporaryRoot("impact-atlas-workspace-");
  temporaryDirectories.push(root);
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  return root;
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("discoverGitWorkspace", () => {
  it("reuses verified hashes and detects same-size replacement with restored mtime", () => {
    const root = repository();
    const source = path.join(root, "active.ts");
    writeFileSync(source, "export const n = 1;");
    git(root, "add", ".");
    git(root, "commit", "-m", "cached input");
    const timestamp = statSync(source);
    const now = vi.spyOn(Date, "now").mockImplementation(() => new Date().getTime() + 3_000);
    try {
      const cache: WorkspaceFileHashCache = new Map();
      const base = discoverGitWorkspace(root, {}, cache);
      expect(cache.size).toBe(1);
      const observed = cache.values().next().value;
      expect(discoverGitWorkspace(root, {}, cache).identity.overlayId).toBe(base.identity.overlayId);
      expect(cache.values().next().value).toBe(observed);
      writeFileSync(source, "export const n = 2;");
      utimesSync(source, timestamp.atime, timestamp.mtime);
      const edited = discoverGitWorkspace(root, {}, cache);
      expect(edited.identity.overlayId).not.toBe(base.identity.overlayId);
      expect(edited.identity.overlayId).toBe(discoverGitWorkspace(root).identity.overlayId);
      rmSync(source);
      expect(discoverGitWorkspace(root, {}, cache).inputs[0]?.state).toBe("deleted");
    } finally {
      now.mockRestore();
    }
  });

  it("rechecks the boundary when a cached file's parent changes to an external link", () => {
    const root = repository();
    const outside = repository();
    const directory = path.join(root, "src");
    mkdirSync(directory);
    writeFileSync(path.join(directory, "active.ts"), "export const n = 1;");
    writeFileSync(path.join(outside, "active.ts"), "export const n = 2;");
    git(root, "add", ".");
    git(root, "commit", "-m", "contained input");
    const now = vi.spyOn(Date, "now").mockImplementation(() => new Date().getTime() + 3_000);
    try {
      const cache: WorkspaceFileHashCache = new Map();
      discoverGitWorkspace(root, {}, cache);
      expect(cache.size).toBe(1);
      renameSync(directory, path.join(root, "previous-src"));
      symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
      const current = discoverGitWorkspace(root, {}, cache);
      expect(current.inputs.map(input => input.path)).not.toContain("src/active.ts");
      expect(current.excludedInputs).toContainEqual(expect.objectContaining({
        path: "src/active.ts", reason: expect.stringContaining("unsafe_path")
      }));
      expect(current.identity.overlayId).toBe(discoverGitWorkspace(root).identity.overlayId);
    } finally {
      now.mockRestore();
    }
  });
  it("resolves the common Git directory from a nested working directory", () => {
    const root = repository();
    const nested = path.join(root, "src", "nested");
    mkdirSync(nested, { recursive: true });
    const fromRoot = discoverGitWorkspace(root).identity;
    const fromNested = discoverGitWorkspace(nested).identity;
    expect(fromNested.root).toBe(fromRoot.root);
    expect(fromNested.projectId).toBe(fromRoot.projectId);
    expect(fromNested.worktreeId).toBe(fromRoot.worktreeId);
  });

  it("keeps Markdown out of source discovery, Git staging and freshness", () => {
    const root = repository();
    const doc = "guide.md";
    const nested = "notes.md/active.ts";
    mkdirSync(path.join(root, "notes.md"));
    writeFileSync(path.join(root, nested), "export const n = 1;");
    writeFileSync(path.join(root, "page.mdx"), "import Widget from './widget';");
    writeFileSync(path.join(root, doc), "# Initial");
    git(root, "add", ".");
    git(root, "commit", "-m", "fixture");
    const base = discoverGitWorkspace(root);
    expect(base.inputs.map((input) => input.path)).toEqual([nested, "page.mdx"]);
    const expectSameInputs = () => {
      const snapshot = discoverGitWorkspace(root);
      expect(snapshot.identity.overlayId).toBe(base.identity.overlayId);
      expect(snapshot.identity.stagedOverlayId).toBe(base.identity.stagedOverlayId);
      expect(snapshot.identity.unstagedOverlayId).toBe(base.identity.unstagedOverlayId);
      expect(snapshot.inputs).toEqual(base.inputs);
      expect(snapshot.excludedInputs).toEqual(base.excludedInputs);
      expect(snapshot.status).toEqual(base.status);
    };
    writeFileSync(path.join(root, doc), "# Edited");
    writeFileSync(path.join(root, "notes.md", "new.MD"), "# New");
    expectSameInputs();
    git(root, "add", ".");
    expectSameInputs();
    git(root, "mv", doc, "renamed.Md");
    expectSameInputs();
    git(root, "rm", "-f", "renamed.Md");
    expectSameInputs();
    expect(verifyGitWorkspaceFreshness(base)).toBe("fresh");
    writeFileSync(path.join(root, nested), "export const n = 2;");
    expect(verifyGitWorkspaceFreshness(base)).toBe("stale");
  });

  it("matches only the exact case-sensitive dependency-store segment", () => {
    expect(isDependencyStorePath("node_modules/pkg/index.ts")).toBe(true);
    expect(isDependencyStorePath("tests\\stress\\node_modules\\pkg\\index.ts"))
      .toBe(true);
    expect(isDependencyStorePath("src/node_modules-helper.ts")).toBe(false);
    expect(isDependencyStorePath("src/node_modules_like/index.ts")).toBe(false);
    expect(isDependencyStorePath("src/Node_Modules/pkg/index.ts")).toBe(false);
  });

  it("prunes root evidence artifacts and distinguishes neighboring source paths", () => {
    const root = repository();
    for (const directory of [".codex-evidence", "src/.codex-evidence"]) {
      mkdirSync(path.join(root, directory), { recursive: true });
      writeFileSync(path.join(root, directory, "entry.ts"), "export const value = 1;");
    }
    const snapshot = discoverGitWorkspace(root);
    expect(snapshot.inputs.map((input) => input.path)).toContain("src/.codex-evidence/entry.ts");
    expect(snapshot.inputs.map((input) => input.path)).not.toContain(".codex-evidence/entry.ts");
    expect(snapshot.excludedInputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ".codex-evidence", kind: "untracked" })
    ]));
  });

  it("reports archived source copies separately while keeping tracked files", () => {
    const root = repository();
    const copy = "docs/ux/evidence/capture/deployed-source";
    mkdirSync(path.join(root, copy), { recursive: true });
    writeFileSync(path.join(root, copy, "tracked.ts"), "export const tracked = true;");
    git(root, "add", `${copy}/tracked.ts`);
    writeFileSync(path.join(root, copy, "untracked.ts"), "export const archived = true;");
    writeFileSync(path.join(root, "active.ts"), "export const active = true;");
    const result = discoverGitWorkspace(root);
    expect(result.inputs.map((input) => input.path)).toEqual(expect.arrayContaining([
      `${copy}/tracked.ts`, "active.ts"
    ]));
    expect(result.inputs.map((input) => input.path)).not.toContain(`${copy}/untracked.ts`);
    expect(result.excludedInputs).toContainEqual(expect.objectContaining({ path: copy }));
  });

  it("excludes exact dependency stores at any depth and preserves negative controls", () => {
    const root = repository();
    const files: Readonly<Record<string, string>> = {
      "tests/stress/node_modules/dependency/index.ts":
        "export const dependency = true;\n",
      "fixtures/node_modules/operator-dependency/index.ts":
        "export const admitted = true;\n",
      "src/node_modules-helper.ts": "export const helper = true;\n",
      "src/node_modules_like/index.ts": "export const lookalike = true;\n",
      "src/Node_Modules/case.ts": "export const caseVariant = true;\n",
      "src/build-tools/index.ts": "export const buildTools = true;\n",
      "packages/target-runtime/index.ts": "export const runtime = true;\n",
      "vendor/domain/index.ts": "export const domain = true;\n",
      "types/contracts.d.ts": "export interface Contract { value: string }\n",
      "packages/source-package/index.ts": "export const sourcePackage = true;\n",
      "package.json": JSON.stringify({
        name: "corpus-boundary-negative-controls",
        packageManager: "npm@11.16.0",
        atlas: { dependencyStore: "vendor/domain" }
      })
    };
    for (const [relativePath, content] of Object.entries(files)) {
      const fullPath = path.join(root, ...relativePath.split("/"));
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }
    git(root, "add", ".");
    git(root, "commit", "-m", "dependency boundary fixture");

    const defaultSnapshot = discoverGitWorkspace(root);
    const defaultPaths = defaultSnapshot.inputs.map((input) => input.path);
    expect(defaultPaths).not.toContain(
      "tests/stress/node_modules/dependency/index.ts"
    );
    expect(defaultPaths).not.toContain(
      "fixtures/node_modules/operator-dependency/index.ts"
    );
    expect(defaultSnapshot.excludedInputs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: "tests/stress/node_modules/dependency/index.ts",
        reason:
          "Excluded by the generic dependency-store boundary (exact node_modules segment)."
      })
    ]));
    expect(defaultPaths).toEqual(expect.arrayContaining([
      "package.json",
      "packages/source-package/index.ts",
      "packages/target-runtime/index.ts",
      "src/Node_Modules/case.ts",
      "src/build-tools/index.ts",
      "src/node_modules-helper.ts",
      "src/node_modules_like/index.ts",
      "types/contracts.d.ts",
      "vendor/domain/index.ts"
    ]));

    const admitted = discoverGitWorkspace(root, {
      reAdmittedDependencyStorePrefixes: [
        "fixtures\\node_modules\\operator-dependency"
      ]
    });
    expect(admitted.inputs.map((input) => input.path)).toContain(
      "fixtures/node_modules/operator-dependency/index.ts"
    );
    expect(admitted.inputs.map((input) => input.path)).not.toContain(
      "tests/stress/node_modules/dependency/index.ts"
    );
    expect(admitted.corpusAdmission).toEqual({
      policyVersion: "workspace-inputs-v3",
      reAdmittedDependencyStorePrefixes: [
        "fixtures/node_modules/operator-dependency"
      ]
    });
    expect(admitted.identity.overlayId).not.toBe(
      defaultSnapshot.identity.overlayId
    );
    expect(verifyGitWorkspaceFreshness(admitted)).toBe("fresh");
  });

  it("rejects repository-like or unbounded dependency re-admission policy", () => {
    const root = repository();
    expect(() => discoverGitWorkspace(root, {
      reAdmittedDependencyStorePrefixes: ["vendor/domain"]
    })).toThrow(/exact node_modules segment/u);
    expect(() => discoverGitWorkspace(root, {
      reAdmittedDependencyStorePrefixes: Array.from(
        { length: 257 },
        (_, index) => `fixtures/node_modules/dependency-${index}`
      )
    })).toThrow(/bound was exceeded/u);
  });

  it("does not read external targets through a re-admitted dependency symlink", () => {
    const root = repository();
    const outside = mkdtempSync(path.join(tmpdir(), "atlas-dependency-outside-"));
    temporaryDirectories.push(outside);
    const canary = "ATLAS_DEPENDENCY_EXTERNAL_TARGET_CANARY";
    const target = path.join(outside, "secret.ts");
    const link = path.join(
      root,
      "fixtures",
      "node_modules",
      "operator-dependency",
      "linked.ts"
    );
    mkdirSync(path.dirname(link), { recursive: true });
    writeFileSync(target, canary, "utf8");
    try {
      symlinkSync(target, link, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") return;
      throw error;
    }

    const snapshot = discoverGitWorkspace(root, {
      reAdmittedDependencyStorePrefixes: [
        "fixtures/node_modules/operator-dependency"
      ]
    });
    expect(snapshot.inputs.map((input) => input.path)).not.toContain(
      "fixtures/node_modules/operator-dependency/linked.ts"
    );
    expect(snapshot.excludedInputs).toContainEqual({
      path: "fixtures/node_modules/operator-dependency/linked.ts",
      kind: "untracked",
      reason: "Excluded by the safe workspace input boundary (symlink_rejected)."
    });
    expect(JSON.stringify(snapshot)).not.toContain(canary);
  });

  it("does not traverse an external junction under a re-admitted dependency", () => {
    if (process.platform !== "win32") return;
    const root = repository();
    const outside = mkdtempSync(path.join(tmpdir(), "atlas-junction-outside-"));
    temporaryDirectories.push(outside);
    const canary = "ATLAS_DEPENDENCY_EXTERNAL_JUNCTION_CANARY";
    writeFileSync(path.join(outside, "secret.ts"), canary, "utf8");
    const link = path.join(
      root,
      "fixtures",
      "node_modules",
      "operator-dependency",
      "external"
    );
    mkdirSync(path.dirname(link), { recursive: true });
    try {
      symlinkSync(outside, link, "junction");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") return;
      throw error;
    }

    const snapshot = discoverGitWorkspace(root, {
      reAdmittedDependencyStorePrefixes: [
        "fixtures/node_modules/operator-dependency"
      ]
    });
    expect(snapshot.inputs.some((input) =>
      input.path.startsWith(
        "fixtures/node_modules/operator-dependency/external/"
      )
    )).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain(canary);
  });

  it("represents an unborn repository without requiring HEAD", () => {
    const root = repository();
    writeFileSync(
      path.join(root, "unborn.ts"),
      "export const unborn = true;\n",
      "utf8"
    );

    const snapshot = discoverGitWorkspace(root);

    expect(snapshot.identity.revision).toMatch(/^unborn:[a-f0-9]{40}$/);
    expect(snapshot.inputs.map((input) => input.path)).toEqual(["unborn.ts"]);
    expect(verifyGitWorkspaceFreshness(snapshot)).toBe("fresh");
  });

  it("includes tracked and untracked non-ignored files and fingerprints overlays", () => {
    const root = repository();
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "dist"));
    mkdirSync(path.join(root, "build"));
    writeFileSync(
      path.join(root, ".gitignore"),
      "dist/\n*.secret\n",
      "utf8"
    );
    writeFileSync(
      path.join(root, "src", "tracked.ts"),
      "export const tracked = true;\n",
      "utf8"
    );
    writeFileSync(
      path.join(root, "src", "untracked.ts"),
      "export const untracked = true;\n",
      "utf8"
    );
    writeFileSync(path.join(root, "local.secret"), "ignored\n", "utf8");
    writeFileSync(path.join(root, "dist", "output.js"), "ignored\n", "utf8");
    writeFileSync(
      path.join(root, "build", "generated.js"),
      "generated\n",
      "utf8"
    );
    git(root, "add", ".gitignore", "src/tracked.ts");
    git(root, "commit", "-m", "fixture");

    const first = discoverGitWorkspace(root);
    const paths = first.inputs.map((input) => input.path);

    expect(paths).toEqual([
      ".gitignore",
      "src/tracked.ts",
      "src/untracked.ts"
    ]);
    expect(
      first.inputs.find((input) => input.path === "src/tracked.ts")?.kind
    ).toBe("tracked");
    expect(
      first.inputs.find((input) => input.path === "src/untracked.ts")?.kind
    ).toBe("untracked");
    expect(paths).not.toContain("local.secret");
    expect(paths).not.toContain("dist/output.js");
    expect(paths).not.toContain("build/generated.js");
    expect(first.excludedInputs.map((input) => input.path)).toEqual([
      "build/generated.js"
    ]);

    writeFileSync(
      path.join(root, "src", "tracked.ts"),
      "export const tracked = false;\n",
      "utf8"
    );
    const second = discoverGitWorkspace(path.join(root, "src"));

    expect(second.identity.projectId).toBe(first.identity.projectId);
    expect(second.identity.worktreeId).toBe(first.identity.worktreeId);
    expect(second.identity.revision).toBe(first.identity.revision);
    expect(second.identity.overlayId).not.toBe(first.identity.overlayId);
  });

  it("separates clean, staged and unstaged overlay fingerprints", () => {
    const root = repository();
    const sourcePath = path.join(root, "source.ts");
    writeFileSync(sourcePath, "export const value = 1;\n", "utf8");
    git(root, "add", "source.ts");
    git(root, "commit", "-m", "fixture");

    const clean = discoverGitWorkspace(root);
    expect(clean.status).toEqual([]);

    writeFileSync(sourcePath, "export const value = 2;\n", "utf8");
    git(root, "add", "source.ts");
    const staged = discoverGitWorkspace(root);

    expect(staged.identity.stagedOverlayId).not.toBe(
      clean.identity.stagedOverlayId
    );
    expect(staged.identity.unstagedOverlayId).toBe(
      clean.identity.unstagedOverlayId
    );

    writeFileSync(sourcePath, "export const value = 3;\n", "utf8");
    const unstaged = discoverGitWorkspace(root);

    expect(unstaged.identity.stagedOverlayId).toBe(
      staged.identity.stagedOverlayId
    );
    expect(unstaged.identity.unstagedOverlayId).not.toBe(
      staged.identity.unstagedOverlayId
    );
    expect(unstaged.identity.overlayId).not.toBe(staged.identity.overlayId);
  });

  it("gives linked worktrees distinct worktree and overlay identities", () => {
    const root = repository();
    writeFileSync(
      path.join(root, "source.ts"),
      "export const value = 1;\n",
      "utf8"
    );
    git(root, "add", "source.ts");
    git(root, "commit", "-m", "fixture");
    git(root, "branch", "fixture-worktree");

    const worktreeParent = createCanonicalTemporaryRoot("impact-atlas-linked-");
    temporaryDirectories.push(worktreeParent);
    const linkedRoot = path.join(worktreeParent, "worktree");
    git(root, "worktree", "add", linkedRoot, "fixture-worktree");

    const main = discoverGitWorkspace(root);
    const linked = discoverGitWorkspace(linkedRoot);

    expect(linked.identity.projectId).toBe(main.identity.projectId);
    expect(linked.identity.revision).toBe(main.identity.revision);
    expect(linked.identity.worktreeId).not.toBe(main.identity.worktreeId);
    expect(linked.identity.overlayId).not.toBe(main.identity.overlayId);
  });

  it("detects a workspace snapshot that became stale", () => {
    const root = repository();
    const sourcePath = path.join(root, "source.ts");
    writeFileSync(sourcePath, "export const value = 1;\n", "utf8");
    git(root, "add", "source.ts");
    git(root, "commit", "-m", "fixture");
    const snapshot = discoverGitWorkspace(root);

    writeFileSync(sourcePath, "export const value = 2;\n", "utf8");

    expect(verifyGitWorkspaceFreshness(snapshot)).toBe("stale");
  });

  it("excludes symlinks before workspace content hashing", () => {
    const root = repository();
    const outside = mkdtempSync(
      path.join(tmpdir(), "impact-atlas-outside-")
    );
    temporaryDirectories.push(outside);
    const canary = "ATLAS_SECRET_CANARY_outside-workspace";
    const target = path.join(outside, "secret.txt");
    const link = path.join(root, "linked.txt");
    writeFileSync(target, canary, "utf8");
    try {
      symlinkSync(target, link, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        return;
      }
      throw error;
    }

    const snapshot = discoverGitWorkspace(root);

    expect(snapshot.inputs.map((input) => input.path)).not.toContain(
      "linked.txt"
    );
    expect(snapshot.excludedInputs).toContainEqual({
      path: "linked.txt",
      kind: "untracked",
      reason: "Excluded by the safe workspace input boundary (symlink_rejected)."
    });
    expect(JSON.stringify(snapshot)).not.toContain(canary);
  });

  it("does not execute a repository-configured textconv filter", () => {
    const root = repository();
    const canary = path.join(root, "textconv-executed");
    const script = path.join(root, "textconv-canary.cjs");
    writeFileSync(
      path.join(root, ".gitattributes"),
      "*.txt diff=atlas_canary\n",
      "utf8"
    );
    writeFileSync(path.join(root, "value.txt"), "before\n", "utf8");
    writeFileSync(
      script,
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(canary)}, "executed");`,
        'process.stdout.write("converted");',
        ""
      ].join("\n"),
      "utf8"
    );
    const quote = (value: string): string =>
      `"${value.replaceAll("\\", "/").replaceAll('"', '\\"')}"`;
    git(
      root,
      "config",
      "diff.atlas_canary.textconv",
      `${quote(process.execPath)} ${quote(script)}`
    );
    git(root, "add", ".");
    git(root, "commit", "-m", "textconv fixture");
    writeFileSync(path.join(root, "value.txt"), "after\n", "utf8");

    discoverGitWorkspace(root);

    expect(existsSync(canary)).toBe(false);
  });

  it("does not execute a repository-configured clean filter", () => {
    const root = repository();
    const canary = path.join(root, "clean-filter-executed");
    const script = path.join(root, "clean-filter-canary.cjs");
    writeFileSync(
      path.join(root, ".gitattributes"),
      "*.txt filter=atlas_canary\n",
      "utf8"
    );
    writeFileSync(path.join(root, "value.txt"), "before\n", "utf8");
    git(root, "add", ".");
    git(root, "commit", "-m", "clean filter fixture");
    writeFileSync(
      script,
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(canary)}, "executed");`,
        'process.stdin.pipe(process.stdout);',
        ""
      ].join("\n"),
      "utf8"
    );
    const quote = (value: string): string =>
      `"${value.replaceAll("\\", "/").replaceAll('"', '\\"')}"`;
    git(
      root,
      "config",
      "filter.atlas_canary.clean",
      `${quote(process.execPath)} ${quote(script)}`
    );
    writeFileSync(path.join(root, "value.txt"), "after\n", "utf8");

    discoverGitWorkspace(root);

    expect(existsSync(canary)).toBe(false);
  });

  it("ignores inherited Git repository redirection variables", () => {
    const root = repository();
    const other = repository();
    writeFileSync(path.join(root, "root.ts"), "export {};\n", "utf8");
    writeFileSync(path.join(other, "other.ts"), "export {};\n", "utf8");
    const previousGitDirectory = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(other, ".git");
    try {
      const snapshot = discoverGitWorkspace(root);
      expect(snapshot.identity.root).toBe(root);
      expect(snapshot.inputs.map((input) => input.path)).toContain(
        "root.ts"
      );
      expect(snapshot.inputs.map((input) => input.path)).not.toContain(
        "other.ts"
      );
    } finally {
      if (previousGitDirectory === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = previousGitDirectory;
      }
    }
  });

  it("rejects a repository-local worktree redirect before reading outside files", () => {
    const root = repository();
    const outside = mkdtempSync(
      path.join(tmpdir(), "impact-atlas-worktree-redirect-")
    );
    temporaryDirectories.push(outside);
    writeFileSync(
      path.join(outside, "outside-secret.ts"),
      "export const secret = 'must-not-be-read';\n",
      "utf8"
    );
    git(root, "config", "core.worktree", outside);

    expect(() => discoverGitWorkspace(root)).toThrow(
      "outside the requested directory boundary"
    );
  });

  it("rejects a dangling nested worktree marker instead of falling through to an outer repository", () => {
    const root = repository();
    const nested = path.join(root, "nested");
    mkdirSync(nested);
    try {
      symlinkSync(
        path.join(nested, "missing-git-marker"),
        path.join(nested, ".git"),
        "file"
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        return;
      }
      throw error;
    }

    expect(() => discoverGitWorkspace(nested)).toThrow(
      "unsafe filesystem type"
    );
  });
});
