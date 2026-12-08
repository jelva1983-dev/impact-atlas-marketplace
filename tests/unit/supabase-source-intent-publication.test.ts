import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  publishSupabaseSourceIntent
} from "../../src/adapters/database/index.js";
import {
  SqliteAtlasStore
} from "../../src/adapters/sqlite/sqlite-atlas-store.js";
import {
  discoverGitWorkspace,
  LocalAtlasDaemon
} from "../../src/core/index.js";

const temporaryDirectories: string[] = [];

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function fixtureRepository(): string {
  const root = mkdtempSync(
    path.join(tmpdir(), "atlas-source-intent-publication-")
  );
  temporaryDirectories.push(root);
  const files = {
    "src/index.ts": "export const application = true;\n",
    "supabase/config.toml":
      'project_id = "atlas-publication-fixture"\n',
    "supabase/migrations/20260729090000_create_accounts.sql": [
      "CREATE TABLE public.accounts(",
      "  id bigint PRIMARY KEY,",
      "  email text NOT NULL",
      ");",
      "ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;"
    ].join("\n")
  };
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, "utf8");
  }
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

function databasePath(): string {
  const directory = mkdtempSync(
    path.join(tmpdir(), "atlas-source-intent-state-")
  );
  temporaryDirectories.push(directory);
  return path.join(directory, "atlas.sqlite");
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("publishSupabaseSourceIntent", () => {
  it("atomically publishes the reduced catalog through the SQLite store",
    async () => {
      const root = fixtureRepository();
      const workspace = discoverGitWorkspace(root);
      const store = new SqliteAtlasStore(databasePath());
      const daemon = new LocalAtlasDaemon(
        store,
        createBuiltInDatabaseAdapterRegistry()
      );

      try {
        const published = await publishSupabaseSourceIntent({
          daemon,
          workspace,
          profileValues: ["node:test"],
          mode: "full"
        });
        const current = daemon.readCurrentSnapshot(
          workspace,
          ["node:test"],
          published.analysisContextId
        );

        expect(published.publication.published).toBe(true);
        expect(published.discovery.complete).toBe(true);
        expect(published.reductions).toHaveLength(1);
        expect(published.catalogs).toHaveLength(1);
        expect(current?.graph.snapshotId).toBe(
          published.publication.index.graph.snapshotId
        );
        expect(current?.graph.entities.some((entity) =>
          entity.kind === "database_object" &&
          entity.name === "public.accounts"
        )).toBe(true);

        let beforePublishCalls = 0;
        await expect(publishSupabaseSourceIntent({
          daemon,
          workspace,
          profileValues: ["node:test"],
          mode: "full",
          beforePublish() {
            beforePublishCalls += 1;
            throw new Error("authorization changed");
          }
        })).rejects.toThrow("authorization changed");

        const preserved = daemon.readCurrentSnapshot(
          workspace,
          ["node:test"],
          published.analysisContextId
        );
        expect(beforePublishCalls).toBe(1);
        expect(preserved?.graph.snapshotId).toBe(
          published.publication.index.graph.snapshotId
        );
      } finally {
        store.close();
      }
    });

  it("does not enter publication when bounded reduction fails", async () => {
    const root = fixtureRepository();
    const workspace = discoverGitWorkspace(root);
    const store = new SqliteAtlasStore(databasePath());
    const daemon = new LocalAtlasDaemon(
      store,
      createBuiltInDatabaseAdapterRegistry()
    );
    let beforePublishCalls = 0;

    try {
      await expect(publishSupabaseSourceIntent({
        daemon,
        workspace,
        profileValues: ["node:test"],
        mode: "full",
        reducerLimits: { maxObjects: 1 },
        beforePublish() {
          beforePublishCalls += 1;
        }
      })).rejects.toThrow(
        "source-intent reduction is not publishable"
      );

      expect(beforePublishCalls).toBe(0);
    } finally {
      store.close();
    }
  });
});
