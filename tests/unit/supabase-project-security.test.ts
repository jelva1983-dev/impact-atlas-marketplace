import { createHash } from "node:crypto";
import {
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { discoverSupabaseProjects } from
  "../../src/adapters/database/index.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryDirectories: string[] = [];

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function input(root: string, relativePath: string, content: string) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
  return {
    path: relativePath,
    absolutePath,
    contentHash: hash(content),
    state: "present" as const
  };
}

function root(): string {
  const created = createCanonicalTemporaryRoot("atlas-supabase-security-");
  temporaryDirectories.push(created);
  return created;
}

function options(workspaceRoot: string) {
  return {
    root: workspaceRoot,
    revision: "revision-supabase-security-1",
    profile: "node:test",
    validFrom: "2026-07-29T00:00:00.000Z"
  };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("Supabase project discovery security", () => {
  it("does not resolve unsupported bare environment expressions", () => {
    const workspaceRoot = root();
    const canary = "ATLAS_SECRET_CANARY_environment_value";
    const prior = process.env.ATLAS_SUPABASE_TEST_SECRET;
    process.env.ATLAS_SUPABASE_TEST_SECRET = canary;
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      "[auth.external.github]\n" +
        "secret = env(ATLAS_SUPABASE_TEST_SECRET)\n"
    );
    try {
      const result = discoverSupabaseProjects(
        [config],
        options(workspaceRoot)
      );

      expect(result.complete).toBe(false);
      expect(result.projects[0]?.issues.map((entry) => entry.code)).toContain(
        "config_invalid"
      );
      expect(JSON.stringify(result)).not.toContain(canary);
      expect(JSON.stringify(result)).not.toContain(
        "ATLAS_SUPABASE_TEST_SECRET"
      );
    } finally {
      if (prior === undefined) {
        delete process.env.ATLAS_SUPABASE_TEST_SECRET;
      } else {
        process.env.ATLAS_SUPABASE_TEST_SECRET = prior;
      }
    }
  });

  it("quarantines vault literals and accepts encrypted references", () => {
    const workspaceRoot = root();
    const canary = "ATLAS_SECRET_CANARY_vault_value";
    const vault = input(
      workspaceRoot,
      "supabase/config.toml",
      `[db.vault]\nprimary = "${canary}"\n`
    );
    const quarantined = discoverSupabaseProjects(
      [vault],
      options(workspaceRoot)
    );

    expect(quarantined.complete).toBe(false);
    expect(quarantined.projects[0]?.issues.map((entry) => entry.code))
      .toContain("config_secret_literal");
    expect(JSON.stringify(quarantined)).not.toContain(canary);

    const encryptedSource =
      '[auth.hook.custom_access_token]\n' +
      'secrets = ["encrypted:ciphertext"]\n';
    writeFileSync(vault.absolutePath, encryptedSource, "utf8");
    const encrypted = discoverSupabaseProjects(
      [{ ...vault, contentHash: hash(encryptedSource) }],
      options(workspaceRoot)
    );

    expect(encrypted.complete).toBe(true);
    expect(encrypted.projects[0]?.issues).toEqual([]);
    expect(JSON.stringify(encrypted)).not.toContain("ciphertext");
  });

  it("reuses workspace containment and hash checks", () => {
    const workspaceRoot = root();
    const config = input(
      workspaceRoot,
      "supabase/config.toml",
      'project_id = "safe"\n'
    );
    const migration = input(
      workspaceRoot,
      "supabase/migrations/20260728090000_safe.sql",
      "CREATE TABLE public.safe_table(id bigint);"
    );
    const changed = { ...config, contentHash: hash("different") };
    const result = discoverSupabaseProjects(
      [changed, migration],
      options(workspaceRoot)
    );

    expect(result.complete).toBe(false);
    expect(result.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "workspace_file_rejected"
    );

    const target = input(
      workspaceRoot,
      "supabase/target.toml",
      'project_id = "outside"\n'
    );
    rmSync(config.absolutePath);
    try {
      symlinkSync(target.absolutePath, config.absolutePath, "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES") {
        return;
      }
      throw error;
    }
    const linked = discoverSupabaseProjects(
      [{ ...config, contentHash: target.contentHash }, migration],
      options(workspaceRoot)
    );

    expect(linked.complete).toBe(false);
    expect(linked.projects[0]?.issues.map((entry) => entry.code)).toContain(
      "workspace_file_rejected"
    );
  });
});
