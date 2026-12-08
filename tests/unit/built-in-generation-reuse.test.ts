import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isReusableBuiltInGeneration,
  postgresqlDatabaseAdapter,
  sqliteDatabaseAdapter,
  supabaseDatabaseAdapter
} from "../../src/adapters/database/index.js";
import { AtlasEngine, type AtlasIndex } from "../../src/core/index.js";
import { historicalPostgresBaselineId } from
  "../../src/adapters/database/postgresql/postgres-migration-source.js";

const directories: string[] = [];

function repository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-generation-reuse-"));
  directories.push(root);
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "index.ts"), "export {};\n", "utf8");
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "atlas@example.test"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Impact Atlas Tests"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "fixture"], {
    cwd: root,
    stdio: "ignore"
  });
  return root;
}

function withExtractor(
  index: AtlasIndex,
  extractorId: string,
  extractorVersion: string
): AtlasIndex {
  return {
    ...index,
    scope: {
      ...index.scope,
      extractors: [
        ...index.scope.extractors,
        {
          extractorId,
          extractorVersion,
          subject: "selected built-in database adapter",
          status: "supported"
        }
      ]
    }
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (directories.length > 0) {
    rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

describe("built-in generation reuse", () => {
  it("invalidates fresh generations when the historical PostgreSQL baseline changes", () => {
    const base = new AtlasEngine().index(repository(), ["node:test"], "full");
    const variable = "IMPACT_ATLAS_POSTGRES_BASELINE_JSON";
    const pin = { root: base.workspace.identity.root, path: "supabase/migrations/001_baseline.sql",
      revision: "a".repeat(40), sha256: "b".repeat(64) };
    vi.stubEnv(variable, JSON.stringify(pin));
    expect(isReusableBuiltInGeneration(base, "enabled")).toBe(false);
    const pinned = { ...base, scope: { ...base.scope, postgresBaselineId: historicalPostgresBaselineId(pin)! } };
    expect(isReusableBuiltInGeneration(pinned, "enabled")).toBe(true);
    vi.stubEnv(variable, JSON.stringify({ ...pin, sha256: "c".repeat(64) }));
    expect(isReusableBuiltInGeneration(pinned, "enabled")).toBe(false);
    vi.stubEnv(variable, undefined);
    expect(isReusableBuiltInGeneration(pinned, "enabled")).toBe(false);
    expect(isReusableBuiltInGeneration(base, "enabled")).toBe(true);
  });

  it("accepts only current versions of explicitly trusted database adapters", () => {
    const base = new AtlasEngine().index(repository(), ["node:test"], "full");
    for (const adapter of [
      postgresqlDatabaseAdapter,
      sqliteDatabaseAdapter,
      supabaseDatabaseAdapter
    ]) {
      expect(isReusableBuiltInGeneration(withExtractor(
        base,
        adapter.identity.adapterId,
        adapter.identity.adapterVersion
      ), "enabled")).toBe(true);
      expect(isReusableBuiltInGeneration(withExtractor(
        base,
        adapter.identity.adapterId,
        "future-version"
      ), "enabled")).toBe(false);
    }
    expect(isReusableBuiltInGeneration(withExtractor(
      base,
      "third-party.database.adapter",
      "1.0.0"
    ), "enabled")).toBe(false);
  });

  it("selects the historical baseline for the exact workspace and rejects duplicate roots", () => {
    const first = new AtlasEngine().index(repository(), ["node:test"], "full");
    const second = new AtlasEngine().index(repository(), ["node:test"], "full");
    const third = new AtlasEngine().index(repository(), ["node:test"], "full");
    const variable = "IMPACT_ATLAS_POSTGRES_BASELINE_JSON";
    const pin = { root: first.workspace.identity.root, path: "supabase/migrations/001_baseline.sql",
      revision: "a".repeat(40), sha256: "b".repeat(64) };
    const other = { ...pin, root: second.workspace.identity.root, sha256: "c".repeat(64) };
    const pinned = (generation: typeof first, baseline: typeof pin) => ({
      ...generation,
      scope: { ...generation.scope, postgresBaselineId: historicalPostgresBaselineId(baseline)! }
    });
    vi.stubEnv(variable, JSON.stringify([other, pin]));
    expect(isReusableBuiltInGeneration(pinned(first, pin), "enabled")).toBe(true);
    expect(isReusableBuiltInGeneration(pinned(second, other), "enabled")).toBe(true);
    expect(isReusableBuiltInGeneration(pinned(second, pin), "enabled")).toBe(false);
    expect(isReusableBuiltInGeneration(third, "enabled")).toBe(true);
    vi.stubEnv(variable, JSON.stringify([other, pin, { ...pin, root: pin.root + "/." }]));
    expect(() => isReusableBuiltInGeneration(first, "enabled")).toThrow(/duplicate workspace roots/i);
  });
});
