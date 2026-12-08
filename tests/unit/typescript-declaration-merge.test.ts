import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AtlasEngine,
  GraphEntityConflictError,
  semanticGraphSignature
} from "../../src/core/index.js";
import { buildTypeScriptGraph } from
  "../../src/core/application/typescript-graph-builder.js";
import { parseProfiles } from "../../src/core/domain/profile.js";
import {
  extractTypeScriptFile,
  type TypeScriptFileFacts
} from "../../src/core/extraction/typescript-extractor.js";
import {
  discoverGitWorkspace,
  type WorkspaceInput
} from "../../src/core/workspace/git-workspace.js";

const temporaryDirectories: string[] = [];
const fixtureSource = readFileSync(
  new URL(
    "../fixtures/typescript-declaration-merge/merged-callable.d.ts",
    import.meta.url
  ),
  "utf8"
);

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function repository(source = fixtureSource): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-declaration-merge-"));
  temporaryDirectories.push(root);
  mkdirSync(path.join(root, "types"));
  writeFileSync(path.join(root, "types", "callable.d.ts"), source, "utf8");
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.invalid");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

function extracted(root: string): {
  readonly workspace: ReturnType<typeof discoverGitWorkspace>;
  readonly input: WorkspaceInput;
  readonly facts: TypeScriptFileFacts;
} {
  const workspace = discoverGitWorkspace(root);
  const input = workspace.inputs.find(
    (candidate) => candidate.path === "types/callable.d.ts"
  );
  if (input === undefined) throw new Error("Fixture input was not discovered.");
  return { workspace, input, facts: extractTypeScriptFile(input) };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("TypeScript merged declaration symbols", () => {
  it("indexes exported type contracts and their local type references", () => {
    const root = repository([
      "export interface Database { public: unknown }",
      "export type ResourceInsert = Database;",
      "export function createTyped(): Database { throw new Error('fixture'); }",
      ""
    ].join("\n"));
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const named = (name: string) => index.graph.entities.find((entity) =>
      entity.kind === "symbol" && entity.name === name
    );
    const database = named("Database");
    const insert = named("ResourceInsert");
    const createTyped = named("createTyped");

    expect(database?.attributes.declarationKind).toBe("interface");
    expect(insert?.attributes.declarationKind).toBe("type_alias");
    expect(index.graph.edges.some((edge) =>
      edge.source === insert?.id && edge.target === database?.id &&
      edge.relation === "references"
    )).toBe(true);
    expect(index.graph.edges.some((edge) =>
      edge.source === createTyped?.id && edge.target === database?.id &&
      edge.relation === "references"
    )).toBe(true);
  });

  it("retains legal type and value namespace facets on one graph identity", () => {
    const root = repository([
      "export interface PerformanceMetrics { loadTime: number }",
      "export const PerformanceMetrics = () => ({ loadTime: 1 });",
      ""
    ].join("\n"));
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const symbols = index.graph.entities.filter((entity) =>
      entity.kind === "symbol" && entity.name === "PerformanceMetrics"
    );

    expect(symbols).toHaveLength(1);
    expect(symbols[0]?.attributes.declarationKinds).toBe(
      '["interface","variable"]'
    );
  });

  it("links file endpoints and tests to exact named import bindings", () => {
    const root = repository([
      "export interface Database { public: unknown }",
      "export function createTyped(): Database { return { public: undefined }; }",
      ""
    ].join("\n"));
    writeFileSync(path.join(root, "types", "consumer.ts"), [
      "import type { Database } from './callable.js';",
      "export type Consumer = Database;",
      ""
    ].join("\n"), "utf8");
    writeFileSync(path.join(root, "types", "consumer.test.ts"), [
      "const { createTyped } = await import('./callable.js');",
      "void createTyped;",
      ""
    ].join("\n"), "utf8");
    git(root, "add", ".");
    git(root, "commit", "-m", "named imports");

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const database = index.graph.entities.find((entity) =>
      entity.kind === "symbol" && entity.name === "Database"
    );
    const createTyped = index.graph.entities.find((entity) =>
      entity.kind === "symbol" && entity.name === "createTyped" &&
      entity.attributes.path === "types/callable.d.ts"
    );
    const consumerFile = index.graph.entities.find((entity) =>
      entity.kind === "file" && entity.attributes.path === "types/consumer.ts"
    );
    const test = index.graph.entities.find((entity) =>
      entity.kind === "test" &&
      entity.attributes.path === "types/consumer.test.ts"
    );

    expect(index.graph.edges.some((edge) =>
      edge.source === consumerFile?.id && edge.target === database?.id &&
      edge.relation === "imports"
    )).toBe(true);
    expect(index.graph.edges.some((edge) =>
      edge.source === test?.id && edge.target === createTyped?.id &&
      edge.relation === "tests"
    )).toBe(true);
  });

  it("accepts a class plus callable declaration as one complete symbol", () => {
    const root = repository();
    const firstFacts = extracted(root);
    const repeatedFacts = extractTypeScriptFile(firstFacts.input);

    expect(repeatedFacts).toEqual(firstFacts.facts);
    expect(firstFacts.facts.declarations.filter((item) => item.name === "CallableNumber").map((item) => item.declarationKind))
      .toEqual(["class", "function"]);

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const symbols = index.graph.entities.filter(
      (entity) => entity.kind === "symbol" && entity.name === "CallableNumber"
    );
    expect(symbols).toHaveLength(1);
    expect(symbols[0]?.attributes).toMatchObject({
      declarationKind: "class",
      declarationKinds: '["class","function"]'
    });

    const declarationEdges = index.graph.edges.filter(
      (edge) => edge.relation === "contains" && edge.target === symbols[0]?.id
    );
    expect(declarationEdges).toHaveLength(2);
    for (const edge of declarationEdges) {
      expect(edge.evidence.map((item) => item.location?.startLine)).toEqual([
        1,
        5
      ]);
      expect(edge.evidence.map((item) => item.location?.path)).toEqual([
        "types/callable.d.ts",
        "types/callable.d.ts"
      ]);
    }
    expect(
      index.graph.edges.filter(
        (edge) => edge.relation === "exports" && edge.source === symbols[0]?.id
      )
    ).toHaveLength(1);
    expect(new Set(index.graph.edges.map((edge) => edge.id)).size).toBe(
      index.graph.edges.length
    );
  });

  it("is independent of declaration extraction order", () => {
    const root = repository();
    const { workspace, input, facts } = extracted(root);
    const profiles = parseProfiles(["node:test"]);
    const normal = buildTypeScriptGraph(workspace, profiles, [input], [facts]);
    const reversed = buildTypeScriptGraph(workspace, profiles, [input], [{
      ...facts,
      declarations: [...facts.declarations].reverse()
    }]);

    expect(semanticGraphSignature(reversed.graph)).toBe(
      semanticGraphSignature(normal.graph)
    );
    expect(reversed.graph.entities).toHaveLength(normal.graph.entities.length);
    expect(reversed.graph.edges).toHaveLength(normal.graph.edges.length);
  });

  it("keeps full and unchanged incremental refreshes equivalent", () => {
    const root = repository();
    const engine = new AtlasEngine();
    const full = engine.index(root, ["node:test"], "full");
    const incremental = engine.index(root, ["node:test"], "incremental");
    const cleanFull = new AtlasEngine().index(root, ["node:test"], "full");

    expect(incremental.statistics.reusedFiles).toEqual([
      "types/callable.d.ts"
    ]);
    expect(semanticGraphSignature(incremental.graph)).toBe(
      semanticGraphSignature(full.graph)
    );
    expect(semanticGraphSignature(cleanFull.graph)).toBe(
      semanticGraphSignature(full.graph)
    );
  });

  it("still rejects unrelated declarations that collide on a graph identity", () => {
    const root = repository([
      "export class Unrelated {}",
      "export const Unrelated = 1;",
      ""
    ].join("\n"));

    expect(() => new AtlasEngine().index(root, ["node:test"], "full"))
      .toThrow(GraphEntityConflictError);
  });

  it("keeps legal repeated method declarations under one class member", () => {
    const root = repository([
      "export declare class Formatter {",
      "  format(value: string): string;",
      "  format(value: number): string;",
      "}",
      ""
    ].join("\n"));
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const methods = index.graph.entities.filter(
      (entity) => entity.kind === "symbol" && entity.name === "Formatter.format"
    );

    expect(methods).toHaveLength(1);
    const evidence = index.graph.edges.find(
      (edge) => edge.relation === "contains" && edge.target === methods[0]?.id
    )?.evidence;
    expect(evidence?.map((item) => item.location?.startLine)).toEqual([2, 3]);
  });

  it("emits one deterministic re-export edge for multiple legal aliases", () => {
    const root = repository([
      "export function formatValue(): string { return 'ok'; }",
      "export { formatValue as formatAlias };",
      ""
    ].join("\n"));
    writeFileSync(
      path.join(root, "types", "index.ts"),
      "export * from './callable.js';\n",
      "utf8"
    );
    git(root, "add", ".");
    git(root, "commit", "-m", "barrel");

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const symbol = index.graph.entities.find(
      (entity) => entity.kind === "symbol" && entity.name === "formatValue"
    );
    const barrel = index.graph.entities.find(
      (entity) => entity.kind === "module" && entity.name === "types/index.ts"
    );
    const edges = index.graph.edges.filter(
      (edge) =>
        edge.relation === "exports" &&
        edge.source === symbol?.id &&
        edge.target === barrel?.id
    );
    expect(edges).toHaveLength(1);
    expect(edges[0]?.evidence).toHaveLength(1);
    expect(edges[0]?.evidence[0]?.detail).toBe(
      "Re-exported as formatAlias, formatValue."
    );
  });
});
