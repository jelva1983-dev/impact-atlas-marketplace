import {
  linkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  inspectAtlasStateLocation,
  inspectExplicitAtlasStatePath,
  prepareAtlasStateLocation,
  prepareExplicitAtlasStatePath,
  resolveAtlasStateLocation,
  reserveRefresh
} from "../../src/adapters/sqlite/atlas-state-location.js";
import type {
  WorkspaceIdentity
} from "../../src/core/workspace/git-workspace.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function temporary(prefix: string): string {
  const root = createCanonicalTemporaryRoot(prefix);
  temporaryRoots.push(root);
  return root;
}

function identity(
  root: string,
  projectId = "project:one",
  worktreeId = "worktree:one"
): WorkspaceIdentity {
  return {
    projectId,
    revision: "revision",
    worktreeId,
    overlayId: "overlay",
    stagedOverlayId: "staged",
    unstagedOverlayId: "unstaged",
    root,
    generatedAt: "2026-07-29T00:00:00.000Z"
  };
}

describe("application-owned Atlas state location", () => {
  it("reserves expensive refresh across connections and releases it on close", () => {
    const repo = temporary("atlas-lock-test-");
    const stateHome = temporary("atlas-lock-home-");
    const first = prepareAtlasStateLocation(identity(repo), {stateHome});
    const second = prepareAtlasStateLocation(identity(repo,"project:one","worktree:other"), {stateHome});
    const release = reserveRefresh(first);
    expect(release).toBeTypeOf("function");
    try {
      expect(reserveRefresh(first)).toBeUndefined();
      const different = reserveRefresh(second);
      expect(different).toBeTypeOf("function");
      different?.();
    } finally { release?.(); }
    const next = reserveRefresh(first);
    expect(next).toBeTypeOf("function");
    next?.();
    expect(readdirSync(repo)).toEqual([]);
  });

  it("rejects linked refresh guards without touching the linked file", () => {
    const repo = temporary("atlas-link-test-");
    const stateHome = temporary("atlas-link-home-");
    const location = prepareAtlasStateLocation(identity(repo), {stateHome});
    const sentinel = path.join(repo, "sentinel");
    writeFileSync(sentinel, "user data");
    linkSync(sentinel, path.join(location.workspaceDirectory, "refresh-guard.sqlite"));
    expect(() => reserveRefresh(location)).toThrow("unsafe database file");
  });

  it("derives a deterministic opaque per-worktree path outside the repository", () => {
    const repository = temporary("atlas-state-repository-");
    const stateHome = temporary("atlas-state-home-");
    const first = resolveAtlasStateLocation(identity(repository), {
      stateHome
    });
    const again = resolveAtlasStateLocation(identity(repository), {
      stateHome
    });
    const linked = resolveAtlasStateLocation(
      identity(repository, "project:one", "worktree:two"),
      { stateHome }
    );

    expect(again).toEqual(first);
    expect(linked.databasePath).not.toBe(first.databasePath);
    expect(first.databasePath.startsWith(`${stateHome}${path.sep}`)).toBe(
      true
    );
    expect(first.databasePath.startsWith(`${repository}${path.sep}`)).toBe(
      false
    );
    expect(path.basename(path.dirname(first.databasePath))).toMatch(
      /^[0-9a-f]{64}$/
    );
    expect(first.databasePath).not.toContain(path.basename(repository));
  });

  it("inspects a missing state location without creating files", () => {
    const repository = temporary("atlas-state-repository-");
    const stateHome = temporary("atlas-state-home-");

    expect(
      inspectAtlasStateLocation(identity(repository), { stateHome })
    ).toBeUndefined();
    expect(readdirSync(stateHome)).toEqual([]);
  });

  it("prepares private directories but leaves SQLite creation to the writer", () => {
    const repository = temporary("atlas-state-repository-");
    const stateHome = temporary("atlas-state-home-");
    const location = prepareAtlasStateLocation(identity(repository), {
      stateHome
    });

    expect(readdirSync(location.workspaceDirectory)).toEqual([]);
    expect(
      inspectAtlasStateLocation(identity(repository), { stateHome })
    ).toBeUndefined();
  });

  it("rejects a configured state home inside the repository", () => {
    const repository = temporary("atlas-state-repository-");

    expect(() =>
      resolveAtlasStateLocation(identity(repository), {
        stateHome: path.join(repository, ".atlas-state")
      })
    ).toThrow("must be outside");
  });

  it("rejects a linked application state root", () => {
    const repository = temporary("atlas-state-repository-");
    const container = temporary("atlas-state-container-");
    const target = temporary("atlas-state-target-");
    const stateHome = path.join(container, "linked-state");
    symlinkSync(
      target,
      stateHome,
      process.platform === "win32" ? "junction" : "dir"
    );

    expect(() =>
      prepareAtlasStateLocation(identity(repository), { stateHome })
    ).toThrow("unsafe directory");
  });

  it("rejects a multiply linked database before SQLite opens it", () => {
    const repository = temporary("atlas-state-repository-");
    const stateHome = temporary("atlas-state-home-");
    const location = prepareAtlasStateLocation(identity(repository), {
      stateHome
    });
    const sentinel = path.join(location.workspaceDirectory, "sentinel");
    writeFileSync(sentinel, "do-not-open", "utf8");
    linkSync(sentinel, location.databasePath);

    expect(() =>
      prepareAtlasStateLocation(identity(repository), { stateHome })
    ).toThrow("unsafe database file");
  });

  it("requires an absolute private explicit state path", () => {
    expect(() =>
      prepareExplicitAtlasStatePath("relative/atlas.sqlite")
    ).toThrow("absolute filesystem path");
    expect(() =>
      inspectExplicitAtlasStatePath("relative/atlas.sqlite")
    ).toThrow("absolute filesystem path");
  });

  it.runIf(process.platform === "win32")(
    "rejects forward-slash UNC and device state paths",
    () => {
      for (const candidate of [
        "//server/share/atlas.sqlite",
        "//?/C:/atlas.sqlite",
        "//./pipe/atlas"
      ]) {
        expect(() =>
          prepareExplicitAtlasStatePath(candidate)
        ).toThrow("absolute filesystem path");
      }
    }
  );
});
