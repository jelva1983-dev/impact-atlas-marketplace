import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  prepareBuiltInSourceIntent
} from "../../src/adapters/database/index.js";
import {
  AtlasEngine,
  discoverGitWorkspace,
  normalizedSemanticManifest,
  semanticGraphSignature,
  type IndexMode
} from "../../src/core/index.js";

const temporaryDirectories: string[] = [];

function write(root: string, relativePath: string, content: string): void {
  const absolute = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function repository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-delta-matrix-"));
  temporaryDirectories.push(root);
  write(root, "package.json", JSON.stringify({
    dependencies: { "@supabase/supabase-js": "^2.50.0" }
  }));
  write(root, "package-lock.json", JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { "@supabase/supabase-js": "^2.50.0" } },
      "node_modules/@supabase/supabase-js": { version: "2.50.0" }
    }
  }));
  write(root, "tsconfig.json", JSON.stringify({
    compilerOptions: {
      baseUrl: ".",
      module: "ESNext",
      moduleResolution: "Bundler",
      paths: { "@lib/*": ["src/lib/*"] }
    },
    include: ["src/**/*.ts"]
  }));
  write(root, "src/lib/a.ts", "export function a() { return 'a'; }\n");
  write(root, "src/lib/b.ts", "export function b() { return 'b'; }\n");
  write(root, "src/main.ts", [
    "import { a } from './lib/a.js';",
    "export function main() { return a(); }",
    ""
  ].join("\n"));
  write(root, "src/database.ts", [
    "import { createClient } from '@supabase/supabase-js';",
    "const db = createClient('https://fixture.invalid', 'fixture-public-key');",
    "export function accounts() { return db.from('accounts').select('*'); }",
    ""
  ].join("\n"));
  write(root, "supabase/config.toml", "project_id = \"delta-matrix\"\n");
  write(root, "supabase/migrations/20260801090000_base.sql", [
    "CREATE TABLE public.accounts(id bigint PRIMARY KEY);",
    "ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;",
    "CREATE POLICY account_read ON public.accounts FOR SELECT USING (true);",
    "CREATE FUNCTION public.touch_account(account_id bigint)",
    "RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;",
    ""
  ].join("\n"));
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

function index(engine: AtlasEngine, root: string, mode: IndexMode) {
  const workspace = discoverGitWorkspace(root);
  const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
  return engine.index(
    root,
    ["node:test"],
    mode,
    prepared.analysisContextId,
    prepared.catalogs,
    { bindings: [] },
    prepared.graphExtensions
  );
}

const cases: ReadonlyArray<{
  readonly name: string;
  readonly mutate: (root: string) => void;
}> = [
  { name: "no change", mutate() {} },
  {
    name: "one TypeScript import/call edit",
    mutate(root) {
      write(root, "src/main.ts", [
        "import { b } from './lib/b.js';",
        "export function main() { return b(); }",
        ""
      ].join("\n"));
    }
  },
  {
    name: "add/import one file",
    mutate(root) {
      write(root, "src/lib/c.ts", "export function c() { return 'c'; }\n");
      write(root, "src/main.ts", [
        "import { c } from './lib/c.js';",
        "export function main() { return c(); }",
        ""
      ].join("\n"));
    }
  },
  {
    name: "remove one dependency",
    mutate(root) {
      write(root, "src/main.ts", "export function main() { return 'none'; }\n");
    }
  },
  {
    name: "rename/update import",
    mutate(root) {
      renameSync(path.join(root, "src/lib/a.ts"), path.join(root, "src/lib/renamed.ts"));
      write(root, "src/main.ts", [
        "import { a } from './lib/renamed.js';",
        "export function main() { return a(); }",
        ""
      ].join("\n"));
    }
  },
  {
    name: "delete target with importer remaining",
    mutate(root) {
      unlinkSync(path.join(root, "src/lib/a.ts"));
    }
  },
  {
    name: "add literal relation",
    mutate(root) {
      write(root, "src/database.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', 'fixture-public-key');",
        "export function projects() { return db.from('projects').select('*'); }",
        ""
      ].join("\n"));
    }
  },
  {
    name: "add literal RPC",
    mutate(root) {
      write(root, "src/database.ts", [
        "import { createClient } from '@supabase/supabase-js';",
        "const db = createClient('https://fixture.invalid', 'fixture-public-key');",
        "export function touch() { return db.rpc('touch_account', { account_id: 1 }); }",
        ""
      ].join("\n"));
    }
  },
  {
    name: "add migration object",
    mutate(root) {
      write(root, "supabase/migrations/20260802090000_projects.sql",
        "CREATE TABLE public.projects(id bigint PRIMARY KEY);\n");
    }
  },
  {
    name: "add/change RLS policy",
    mutate(root) {
      write(root, "supabase/migrations/20260802090000_policy.sql", [
        "CREATE POLICY account_write ON public.accounts FOR UPDATE USING (true);",
        ""
      ].join("\n"));
    }
  },
  {
    name: "change tsconfig paths mapping",
    mutate(root) {
      write(root, "tsconfig.json", JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: { "@lib/*": ["src/alternate/*"] }
        },
        include: ["src/**/*.ts"]
      }));
    }
  },
  {
    name: "literal dynamic import",
    mutate(root) {
      write(root, "src/dynamic.ts",
        "export async function load() { return import('./lib/a.js'); }\n");
    }
  },
  {
    name: "non-literal dynamic import",
    mutate(root) {
      write(root, "src/dynamic.ts", [
        "export async function load(target: string) {",
        "  return import(target);",
        "}",
        ""
      ].join("\n"));
    }
  }
];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("full/incremental semantic equivalence delta matrix", () => {
  for (const delta of cases) {
    it(delta.name, () => {
      const root = repository();
      const incrementalEngine = new AtlasEngine({
        databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry()
      });
      index(incrementalEngine, root, "full");
      delta.mutate(root);

      const incremental = index(incrementalEngine, root, "incremental");
      const clean = index(new AtlasEngine({
        databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry()
      }), root, "full");

      expect(incremental.graph.snapshotId).toBe(clean.graph.snapshotId);
      expect(semanticGraphSignature(incremental.graph)).toBe(
        semanticGraphSignature(clean.graph)
      );
      expect(normalizedSemanticManifest(incremental)).toBe(
        normalizedSemanticManifest(clean)
      );
      expect(new Set(incremental.graph.entities.map((item) => item.id)).size)
        .toBe(incremental.graph.entities.length);
      expect(new Set(incremental.graph.edges.map((item) => item.id)).size)
        .toBe(incremental.graph.edges.length);
      expect(incremental.scope.staleEvidence).toBe(0);
      expect(
        incremental.statistics.changedFiles.length +
        incremental.statistics.reusedFiles.length
      ).toBe(incremental.statistics.indexedFiles);
    }, 30_000);
  }
});
