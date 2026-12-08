import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  WorkspaceNotAuthorizedError,
  WorkspaceRootAuthorizer
} from "../../src/adapters/mcp/workspace-root-authorizer.js";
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

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, {
    cwd: root,
    stdio: ["ignore", "ignore", "pipe"]
  });
}

function initialize(root: string): void {
  mkdirSync(root, { recursive: true });
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.invalid");
  git(root, "config", "user.name", "Impact Atlas");
  writeFileSync(path.join(root, "index.ts"), "export {};\n", "utf8");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
}

function fixture(): string {
  const root = createCanonicalTemporaryRoot("atlas-authorized-root-");
  temporaryRoots.push(root);
  initialize(root);
  return root;
}

describe("MCP workspace root authorization", () => {
  it("accepts only an exact pre-authorized canonical Git root", () => {
    const root = fixture();
    const child = path.join(root, "child");
    mkdirSync(child);
    const other = fixture();
    const authorizer = new WorkspaceRootAuthorizer([root]);

    expect(authorizer.authorize(root).canonicalRoot).toBe(root);
    expect(() => authorizer.authorize(child)).toThrow(
      WorkspaceNotAuthorizedError
    );
    expect(() => authorizer.authorize(other)).toThrow(
      WorkspaceNotAuthorizedError
    );
  });

  it("does not reveal whether an unauthorized root exists", () => {
    const root = fixture();
    const other = fixture();
    const missing = path.join(tmpdir(), "atlas-missing-authorized-root");
    const authorizer = new WorkspaceRootAuthorizer([root]);

    const messageFor = (candidate: string): string => {
      try {
        authorizer.authorize(candidate);
        return "authorized";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    expect(messageFor(other)).toBe(messageFor(missing));
  });

  it("rejects a symlink or junction alias even when it resolves to an authorized root", () => {
    const root = fixture();
    const container = createCanonicalTemporaryRoot("atlas-authorized-alias-");
    temporaryRoots.push(container);
    const alias = path.join(container, "alias");
    symlinkSync(
      root,
      alias,
      process.platform === "win32" ? "junction" : "dir"
    );
    const authorizer = new WorkspaceRootAuthorizer([root]);

    expect(() => authorizer.authorize(alias)).toThrow(
      WorkspaceNotAuthorizedError
    );
  });

  it("replaces protocol roots instead of accumulating authority", () => {
    const first = fixture();
    const second = fixture();
    const authorizer = new WorkspaceRootAuthorizer();

    authorizer.replaceProtocolRoots([first]);
    expect(authorizer.authorize(first).canonicalRoot).toBe(first);
    authorizer.replaceProtocolRoots([second]);
    expect(() => authorizer.authorize(first)).toThrow(
      WorkspaceNotAuthorizedError
    );
    expect(authorizer.authorize(second).canonicalRoot).toBe(second);
  });

  it("rejects a root whose filesystem identity changed after authorization", () => {
    const container = createCanonicalTemporaryRoot(
      "atlas-authorized-replacement-"
    );
    temporaryRoots.push(container);
    const root = path.join(container, "root");
    const moved = path.join(container, "moved");
    initialize(root);
    const authorizer = new WorkspaceRootAuthorizer([root]);
    renameSync(root, moved);
    initialize(root);

    expect(() => authorizer.authorize(root)).toThrow(
      WorkspaceNotAuthorizedError
    );
  });

  it("rejects replacement of Git metadata at an authorized path", () => {
    const root = fixture();
    const authorizer = new WorkspaceRootAuthorizer([root]);
    renameSync(path.join(root, ".git"), path.join(root, ".git-replaced"));
    git(root, "init");

    expect(() => authorizer.authorize(root)).toThrow(
      WorkspaceNotAuthorizedError
    );
  });

  it.runIf(process.platform === "win32")(
    "rejects forward-slash UNC and device paths lexically",
    () => {
      const root = fixture();
      const authorizer = new WorkspaceRootAuthorizer([root]);

      for (const candidate of [
        "//server/share/repo",
        "//?/C:/repo",
        "//./pipe/name"
      ]) {
        expect(() => authorizer.authorize(candidate)).toThrow(
          WorkspaceNotAuthorizedError
        );
      }
    }
  );
});
