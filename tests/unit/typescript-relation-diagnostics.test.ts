import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import ts from "typescript";
import { factoryReturns } from "../../src/core/extraction/typescript-callable-values.js";
import { vitestTracePlugin } from "../../src/adapters/testing/vitest-trace.js";
import {bindTestTrace, checkTraceSyntax, type TestTrace} from "../../src/core/application/test-observations.js";
import { diagnoseFiles, summarizeImpact } from "../../src/core/application/change-workflow.js";

import {
  AtlasEngine,
  semanticGraphSignature,
  SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
  type AtlasGraphExtension
} from "../../src/core/index.js";
import {
  createRelationDiagnosticAccumulator,
  RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS
} from "../../src/core/application/relation-diagnostic-accumulator.js";
import { createAnalysisGraphBuilder } from
  "../../src/core/application/project-graph-assembler.js";
import { buildTypeScriptGraph } from
  "../../src/core/application/typescript-graph-builder.js";
import { parseProfiles } from "../../src/core/domain/profile.js";
import { extractTypeScriptFile, type TypeScriptFileFacts } from
  "../../src/core/extraction/typescript-extractor.js";
import { createTypeScriptProjectResolver } from
  "../../src/core/extraction/typescript-project-resolver.js";
import { discoverGitWorkspace } from
  "../../src/core/workspace/git-workspace.js";
import { normalizeAtlasMcpError } from "../../src/adapters/mcp/mcp-errors.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function repository(files: Readonly<Record<string, string | Buffer>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-relation-diagnostics-"));
  temporaryRoots.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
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

function location(pathValue: string, line: number) {
  return {
    path: pathValue,
    startLine: line,
    startColumn: 1,
    endLine: line,
    endColumn: 2
  };
}

function branchFacts(
  sourceHash: string,
  targetHash: string
): readonly TypeScriptFileFacts[] {
  return [
    {
      path: "src/source.ts",
      contentHash: sourceHash,
      declarations: [
        {
          name: "existingCaller",
          symbolIdentity: "source:existingCaller",
          declarationKind: "function",
          exportedNames: ["existingCaller"],
          location: location("src/source.ts", 1)
        },
        {
          name: "existingTarget",
          symbolIdentity: "source:existingTarget",
          declarationKind: "function",
          exportedNames: ["existingTarget"],
          location: location("src/source.ts", 2)
        }
      ],
      imports: [
        {
          moduleSpecifier: "./target.js",
          bindings: [{
            localName: "missingBinding",
            importedName: "missingBinding",
            typeOnly: false
          }],
          location: location("src/source.ts", 3),
          dynamic: false,
          typeOnly: false
        },
        {
          moduleSpecifier: "./missing-import.js",
          bindings: [],
          location: location("src/source.ts", 4),
          dynamic: false,
          typeOnly: false
        }
      ],
      exports: [
        {
          localName: "missingLocal",
          exportedName: "missingLocal",
          location: location("src/source.ts", 5),
          typeOnly: false
        },
        {
          localName: "missingReexport",
          exportedName: "missingReexport",
          moduleSpecifier: "./target.js",
          location: location("src/source.ts", 6),
          typeOnly: false
        },
        {
          localName: "missingTargetExport",
          exportedName: "missingTargetExport",
          moduleSpecifier: "./missing-reexport.js",
          location: location("src/source.ts", 7),
          typeOnly: false
        }
      ],
      calls: [
        {
          callerName: "existingCaller",
          calleeName: "missingCallTarget",
          location: location("src/source.ts", 8)
        },
        {
          callerName: "missingCallerAndTarget",
          calleeName: "alsoMissingTarget",
          location: location("src/source.ts", 9)
        },
        {
          callerName: "missingCaller",
          calleeName: "existingTarget",
          location: location("src/source.ts", 10)
        }
      ],
      staticFileReads: [],
      parseFailures: [],
      unknownRelations: 0,
      unknownRelationDiagnostics: []
    },
    {
      path: "src/target.ts",
      contentHash: targetHash,
      declarations: [{
        name: "present",
        symbolIdentity: "target:present",
        declarationKind: "function",
        exportedNames: ["present"],
        location: location("src/target.ts", 1)
      }],
      imports: [],
      exports: [],
      calls: [],
      staticFileReads: [],
      parseFailures: [],
      unknownRelations: 0,
      unknownRelationDiagnostics: []
    }
  ];
}

describe("TypeScript relation diagnostic attribution", () => {
  it("rejects altered TypeScript bytes for a previously discovered workspace input", () => {
    const root = repository({ "src/value.ts": "export function expected() { return 1; }" });
    const input = discoverGitWorkspace(root).inputs.find(file => file.path === "src/value.ts")!;
    writeFileSync(path.join(root, "src/value.ts"), "export function unexpected() { return 2; }");
    let result: unknown;
    try {
      result = extractTypeScriptFile(input);
    } catch (error) {
      result = normalizeAtlasMcpError(error);
    }
    expect(result).toMatchObject({code: "STALE_WORKSPACE", retryable: true});
  });

  it("preserves TypeScript checker capacity for previously supported sources", () => {
    const encoded = Buffer.from("\uFEFF//" + "A".repeat(1024 * 1024 - 3), "utf16le");
    const files = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [
      `a/encoded-${i.toString().padStart(2, "0")}.mjs`, encoded
    ]));
    const root = repository({ ...files, "src/small.mjs": [
      "async function readValues() { return new Map([['key', 'value']]); }",
      "",
      "export async function read() { return (await readValues()).get('key')?.trim(); }"
    ].join("\n") });
    const index = new AtlasEngine().index(root, ["node:development"]);
    const runtime = index.graph.entities.find(entity => entity.name === "runtime:ecmascript");
    expect(index.graph.edges.some(edge => edge.target === runtime?.id && edge.relation === "may_call" &&
      edge.evidence.some(({location}) => location?.path === "src/small.mjs" &&
        location.startLine === 3 && location.endColumn === 78))).toBe(true);
  });

  it("traces callable React context values through actual provider ancestry", () => {
    const root = repository({
      "src/context.tsx": [
        "import { createContext, useContext as readContext, useMemo } from 'react';",
        "function provided() { return 1; }",
        "function unrelated() { return 2; }",
        "function fallback() { return 3; }",
        "const Scope = createContext({ run: fallback });",
        "function makeValue() { return { run: provided }; }",
        "function useScope() { return readContext(Scope); }",
        "function Child() { const value = useScope(); return <div>{value.run()}</div>; }",
        "function Level() { return <section><Child /></section>; }",
        "function Drop({children}: {children?: unknown}) { return null; }",
        "function Transparent({children}: {children?: unknown}) { return <>{children}</>; }",
        "export function Unprovided() { return <Level />; }",
        "export function Outside() { return <Scope.Provider value={{ run: unrelated }}><Drop><Child /></Drop></Scope.Provider>; }",
        "export function Dead() { return false && <Scope.Provider value={{ run: unrelated }}><Child /></Scope.Provider>; }",
        "export function ShortCircuit() { return 'truthy' || <Scope.Provider value={{ run: unrelated }}><Child /></Scope.Provider>; }",
        "function standalone() { return 17; }",
        "const NoProvider = createContext<{run: () => number}>({run: standalone});",
        "export function DefaultOnly() { return <div>{readContext(NoProvider).run()}</div>; }",
        "export function Root() {",
        "  const value = useMemo(() => makeValue(), []);",
        "  return <Scope.Provider value={value}><Transparent><Level /></Transparent></Scope.Provider>;",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const targets = new Set(graph.edges.filter(edge =>
      edge.relation === "may_call" && names.get(edge.source) === "Child" &&
      edge.evidence.some(item => item.location?.startLine === 8)
    ).map(edge => names.get(edge.target)));
    expect(targets.has("provided")).toBe(true);
    expect(targets.has("fallback")).toBe(true);
    expect(targets.has("unrelated")).toBe(false);
    expect(graph.edges.some(edge => names.get(edge.source) === "DefaultOnly" &&
      names.get(edge.target) === "standalone" && edge.relation === "may_call")).toBe(true);
  });

  it("links UTF-16 TypeScript source in both byte orders and reports malformed encoding", () => {
    const source = (name: string) => Buffer.from(
      "\uFEFFimport { target } from './target.js';\nexport function " + name +
        "() { return target(); }\n",
      "utf16le"
    );
    const root = repository({
      "src/little.ts": source("little"),
      "src/big.ts": source("big").swap16(),
      "src/target.ts": "export function target() { return 42; }",
      "src/malformed.ts": Buffer.from([0xff, 0xfe, 0x61])
    });
    const { graph, scope } = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    for (const [name, file] of [["little", "little.ts"], ["big", "big.ts"]] as const) {
      expect(graph.edges.some(edge =>
        edge.relation === "calls" && names.get(edge.source) === name &&
        names.get(edge.target) === "target" &&
        edge.evidence.some(item => item.location?.path === `src/${file}` && item.location.startLine === 2)
      )).toBe(true);
    }
    expect(scope.parseFailures).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "src/malformed.ts", message: expect.stringContaining("UTF-16") })
    ]));
    expect(scope.parseFailures.some(failure =>
      failure.path === "src/little.ts" || failure.path === "src/big.ts"
    )).toBe(false);
  });

  it("follows imported package contracts through wrappers, hooks and test fixture callbacks", () => {
    const root = repository({
      "jest.config.json": JSON.stringify({ testMatch: ["**/*.test.ts"] }),
      "scripts/setup.mjs": "process.env.ATLAS_FIXTURE = 'example'; process.exitCode = 0;",
      "scripts/shadow.ts": "export function local(process: any) { return process.cwd(); }",
      "src/messages.ts": [
        "import { getTranslations } from 'next-intl/server';",
        "type Translator = Awaited<ReturnType<typeof getTranslations>>;",
        "export async function translator(): Promise<Translator> { return getTranslations('fixture'); }"
      ].join("\n"),
      "src/action.ts": [
        "import { translator } from './messages.js';",
        "import { useState } from 'react';",
        "export async function action() {",
        "  const t = await translator();",
        "  t('title'); t.has('title');",
        "  const [rows] = useState(['one']);",
        "  rows.filter(row => row.trim()).map(row => row.toUpperCase());",
        "  process.cwd();",
        "}"
      ].join("\n"),
      "tests/hooks.test.ts": [
        "const stub = jest.fn();",
        "stub.mockResolvedValue(1).mockReturnValue(2);",
        "const unrelated = (input: any) => input.mockReturnValue(0);",
        "function libraryShadow(jest: any) { const local = jest.fn(); local.mockReturnValue(3); }"
      ].join("\n"),
      "tests/smoke.ts": [
        "import { test } from '@playwright/test';",
        "test('fixture', async ({page}) => {",
        "  await page.locator('button').first().click();",
        "});"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(result.graph.entities.map((entity) => [entity.id, entity.name]));
    const calls = (to: string, path: string, line: number) => result.graph.edges.flatMap((edge) =>
      names.get(edge.target) === to && edge.relation === "may_call"
        ? edge.evidence.filter((item) => item.location?.path === path && item.location.startLine === line)
        : []);
    expect(calls("next-intl", "src/action.ts", 5)).toHaveLength(4);
    expect(calls("runtime:ecmascript", "src/action.ts", 7).length).toBeGreaterThanOrEqual(4);
    expect(calls("runtime:node", "src/action.ts", 8).map((item) => item.profile)).toEqual(["node:test"]);
    expect(calls("runtime:node", "scripts/shadow.ts", 1)).toHaveLength(0);
    expect(calls("jest", "tests/hooks.test.ts", 2)).toHaveLength(4);
    expect(calls("jest", "tests/hooks.test.ts", 3)).toHaveLength(0);
    expect(calls("jest", "tests/hooks.test.ts", 4)).toHaveLength(0);
    expect(calls("@playwright/test", "tests/smoke.ts", 3)).toHaveLength(6);
    expect(result.scope.unknownRelations).toBeGreaterThan(0);
  });

  it("indexes class expression properties and constructor assignments with separate static members", () => {
    const root = repository({
      "src/reader.mjs": [
        "export const Reader = class LocalReader {",
        "  static code() { return 'static'; }",
        "  constructor(value) { this.code = value, this.rows = ['one']; }",
        "  read() { return this.code + this.rows.length; }",
        "  invoke() { return this.code(); }",
        "};",
        "const reader = new Reader('instance');",
        "reader.read();",
        "Reader.code();"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const hasEdge = (from: string, to: string, relation: string) => graph.edges.some((edge) =>
      names.get(edge.source) === from && names.get(edge.target) === to && edge.relation === relation
    );
    expect(hasEdge("Reader.read", "Reader.code", "references")).toBe(true);
    expect(hasEdge("Reader.read", "Reader.rows", "references")).toBe(true);
    expect(hasEdge("Reader.code", "Reader", "references")).toBe(true);
    expect(hasEdge("Reader.invoke", "Reader.static.code", "calls")).toBe(false);
    expect(hasEdge("Reader.invoke", "Reader.code", "calls")).toBe(false);
    expect(hasEdge("src/reader.mjs", "Reader.static.code", "calls")).toBe(true);
  });

  it("uses the Node file encoding through JavaScript bindings and derived call chains", () => {
    const root = repository({
      "scripts/edit.mjs": [
        "import fs from 'fs';",
        "export function update(file) {",
        "  let content = fs.readFileSync(file, 'utf8');",
        "  content = content.replace('old', 'new');",
        "  return content.indexOf('new');",
        "}",
        "export function scan(file, options) { return fs.readFileSync(file, options).trim(); }",
        "export function binary(file) { return fs.readFileSync(file).indexOf(128); }",
        "export function text(file) { return fs.readFileSync(file, {encoding: 'UTF-8'}); }",
        "export function callback(file) { fs.readFile(file, 'utf8', (err, data) => data.trim()); }"
      ].join("\n"),
      "scripts/use.mjs": [
        "import { text } from './edit.mjs';",
        "import { readFile } from 'node:fs/promises';",
        "export function separateModule(file) { return text(file).trim().split(' '); }",
        "export async function read(file) { return (await readFile(file, 'utf8')).split(' ').map(s => s.trim()); }",
        "export function ordinary(value) { return String(value).trim(); }"
      ].join("\n"),
      "scripts/use.cjs": [
        "const { readFileSync: read } = require('node:fs');",
        "exports.find = file => read(file, 'utf8').indexOf('x');",
        "exports.shadow = function (require, file) { return require('node:fs').readFileSync(file, 'utf8').trim(); };"
      ].join("\n"),
      "scripts/list.mjs": [
        "import { readdirSync } from 'node:fs';",
        "import { execFileSync } from 'node:child_process';",
        "export function listing(dir) { return readdirSync(dir, {withFileTypes:true}).filter(entry => entry.isFile()); }",
        "export function label(executable) { return execFileSync(executable, [], {encoding:'utf8'}).trim(); }"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(result.graph.entities.map((entity) => [entity.id, entity.name]));
    const calls = (path: string, line: number, target: string, includeConfirmed = false) => result.graph.edges.flatMap((edge) =>
      names.get(edge.target) === target && (edge.relation === "may_call" || (includeConfirmed && edge.relation === "calls"))
        ? edge.evidence.filter((item) => item.location?.path === path && item.location.startLine === line)
        : []);
    for (const [path, line] of [
      ["scripts/edit.mjs", 4], ["scripts/edit.mjs", 5], ["scripts/edit.mjs", 10],
      ["scripts/use.mjs", 3], ["scripts/use.mjs", 4], ["scripts/use.cjs", 2],
      ["scripts/list.mjs", 3], ["scripts/list.mjs", 4]
    ] as const) {
      const profiles = new Set(calls(path, line, "runtime:ecmascript").map((item) => item.profile));
      expect(profiles, `${path}:${line}`).toEqual(new Set(["node:test"]));
    }
    expect(calls("scripts/edit.mjs", 7, "runtime:ecmascript")).toHaveLength(0);
    expect(calls("scripts/edit.mjs", 8, "runtime:ecmascript")).toHaveLength(0);
    expect(calls("scripts/edit.mjs", 8, "node:fs").map((item) => item.profile)).toEqual(["node:test"]);
    expect(calls("scripts/use.cjs", 3, "runtime:ecmascript")).toHaveLength(0);
    expect(calls("scripts/list.mjs", 3, "node:fs").map((item) => item.profile)).toEqual(["node:test"]);
    expect(new Set(calls("scripts/use.mjs", 5, "runtime:ecmascript", true).map((item) => item.profile)))
      .toEqual(new Set(["node:test", "browser:test"]));
  });

  it("follows an imported Node child process and its streams only in Node profiles", () => {
    const root = repository({
      "src/child.ts": [
        "import { spawn } from 'node:child_process';",
        "export function watch(command: string) {",
        "  const child = spawn(command, [], { stdio: ['ignore', 'pipe', 'pipe'] });",
        "  child.stdout?.on('data', chunk => chunk.toString());",
        "  child.once('close', () => {});",
        "  return child.kill();",
        "}",
        "export function shadow(spawn: any) { return spawn('demo').kill(); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const childProcess = graph.entities.find(entity => entity.name === "node:child_process");
    const evidence = graph.edges.flatMap(edge => edge.target === childProcess?.id &&
      (edge.relation === "calls" || edge.relation === "may_call") ? edge.evidence : []);

    for (const line of [4, 5, 6]) {
      expect(new Set(evidence.filter(item => item.location?.startLine === line).map(item => item.profile)))
        .toEqual(new Set(["node:test"]));
    }
    expect(evidence.filter(item => item.location?.startLine === 8)).toEqual([]);
  });

  it("binds methods on typed Node HTTP handlers and readline callbacks", () => {
    const root = repository({
      "src/server.ts": [
        "import { createServer } from 'node:http';",
        "import { createInterface } from 'node:readline';",
        "const server = createServer((request, response) => {",
        "  response.setHeader('content-type', 'text/plain');",
        "  response.writeHead(200).end(request.url ?? '/');",
        "});",
        "server.close();",
        "export function read(input: object) {",
        "  const reader = createInterface({ input });",
        "  reader.on('line', line => line.includes('a'));",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const profilesAt = (name: string, line: number) => new Set(graph.edges.flatMap(edge =>
      names.get(edge.target) === name && ["calls", "may_call"].includes(edge.relation)
        ? edge.evidence.filter(item => item.location?.startLine === line).map(item => item.profile) : []));

    for (const line of [4, 5, 7]) expect(profilesAt("node:http", line)).toEqual(new Set(["node:test"]));
    expect(profilesAt("node:readline", 10)).toEqual(new Set(["node:test"]));
    expect(profilesAt("runtime:ecmascript", 10)).toEqual(new Set(["node:test"]));
  });

  it("follows imported WebSocket and HTTPS event callbacks and Node timer handles", () => {
    const root = repository({
      "package.json": JSON.stringify({ dependencies: { ws: "8.18.2" } }),
      "src/socket.ts": [
        "import WebSocket from 'ws';",
        "export function connect(url: string) { return new WebSocket(url); }"
      ].join("\n"),
      "src/io.ts": [
        "import { connect } from './socket.js';",
        "import https from 'node:https';",
        "export function watch(url: string) {",
        "  const connection = connect(url);",
        "  connection.on('message', raw => String(raw));",
        "  connection.once('open', () => connection.send('ready'));",
        "  const request = https.get(url, response => {",
        "    response.on('data', chunk => chunk.toString());",
        "  });",
        "  request.setTimeout(500);",
        "  const timer = setInterval(() => {}, 500);",
        "  timer.unref();",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const at = (line: number, target: string) => new Set(graph.edges.flatMap(edge =>
      names.get(edge.target) === target && ["calls", "may_call"].includes(edge.relation)
        ? edge.evidence.filter(item => item.location?.startLine === line).map(item => item.profile) : []));

    for (const [line, target] of [[5, "ws"], [6, "ws"], [8, "node:http"], [10, "node:http"], [11, "runtime:node"], [12, "runtime:node"]] as const) {
      expect(at(line, target), target + " at " + line).toEqual(new Set(["node:test"]));
    }
  });

  it("keeps the validated array type of an object that also contains a Zod record", () => {
    const root = repository({
      "package.json": JSON.stringify({ dependencies: { zod: "4.4.3" } }),
      "src/schema.ts": "import { z } from 'zod'; export const Config = z.object({ buckets: z.record(z.string(), z.string()), labels: z.array(z.string()) }); export type Config = z.infer<typeof Config>;",
      "src/use.ts": [
        "import { Config } from './schema.js';",
        "export function validate(raw: unknown) {",
        "  return Config.parse(raw).labels.includes('ready');",
        "}",
        "export const typed = (config: Config) => config.labels.some(label => label.length > 0);",
        "export const opaque = (config: any) => config.labels.includes('ready');"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const lines = graph.edges.flatMap(edge =>
      names.get(edge.target) === "runtime:ecmascript" && ["calls", "may_call"].includes(edge.relation)
        ? edge.evidence.filter(item => item.location?.path === "src/use.ts").map(item => item.location?.startLine) : []);
    expect(lines).toEqual(expect.arrayContaining([3, 5]));
    expect(lines).not.toContain(6);
  });

  it("tracks a closed Promise executor through a local wrapper without guessing escaped settlements", () => {
    const root = repository({
      "src/run.mjs": [
        "const result = (listen) => new Promise((accept, reject) => {",
        "  let output = '';",
        "  listen(chunk => { output += chunk; });",
        "  listen(() => accept(output));",
        "  listen(() => reject(new Error('failed')));",
        "});",
        "export const known = async (listen) => (await result(listen)).match(/ok/);",
        "const unknown = (listen) => new Promise(resolve => { listen(resolve); resolve('a'); });",
        "export const open = async (listen) => (await unknown(listen)).match(/ok/);"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const lines = graph.edges.flatMap(edge =>
      names.get(edge.target) === "runtime:ecmascript" && ["calls", "may_call"].includes(edge.relation)
        ? edge.evidence.map(item => item.location?.startLine) : []);
    expect(lines).toContain(7);
    expect(lines).not.toContain(9);
  });

  it("records references to precise type contract members without dispatching to an interface", () => {
    const root = repository({
      "src/types.ts": "export interface Provider { mode: string; secondary: string; send(): void; }",
      "src/use.ts": [
        "import type { Provider } from './types.js';",
        "export class Worker {",
        "  constructor(readonly provider: Provider) {}",
        "  mode() { return this.provider.mode; }",
        "  run() { this.provider.send(); }",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const from = (name: string, relations: string[]) => graph.edges.filter(edge =>
      names.get(edge.source) === name && relations.includes(edge.relation)).map(edge => names.get(edge.target));
    expect(from("Worker.mode", ["references"])).toContain("Provider.mode");
    expect(from("Worker.mode", ["references"])).not.toContain("Provider.secondary");
    expect(from("Worker.run", ["calls", "may_call"])).not.toContain("Provider.send");
  });

  it("follows Node process values and hash results in Node profiles", () => {
    const root = repository({
      "scripts/setup.cjs": "process.env.ATLAS_FIXTURE = 'test'; process.exitCode = 0;\n",
      "scripts/options.mjs": [
        "import {createHash, randomUUID} from 'node:crypto';",
        "export const parse = (name) => {",
        "  const args = process.argv.slice(2);",
        "  return args.indexOf(name);",
        "};",
        "export const normalize = () => process.env.ATLAS_OTHER?.trim();",
        "export const label = (input) => createHash('sha256').update(input).digest('hex').slice(0, 8);",
        "export const bytes = (input) => createHash('sha256').update(input).digest().indexOf(7);",
        "import path from 'node:path';",
        "export const name = () => path.resolve(randomUUID().slice(0, 8)).endsWith('x');"
      ].join("\n"),
      "scripts/other.ts": [
        "export function shadow(process: any, name: string) {",
        "  const args = process.argv.slice(2);",
        "  return args.indexOf(name);",
        "}",
        "export function custom(hash: any) { return hash.update('fixture').digest('hex'); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const profilesAt = (target: string, file: string, line: number) => graph.edges.flatMap((edge) =>
      edge.relation === "may_call" && names.get(edge.target) === target
        ? edge.evidence.filter((evidence) => evidence.location?.path === file && evidence.location.startLine === line)
          .map((evidence) => evidence.profile)
        : []);
    for (const line of [3, 4, 6, 7]) {
      expect(profilesAt("runtime:ecmascript", "scripts/options.mjs", line), `options.mjs:${line}`).toEqual(["node:test"]);
    }
    expect(profilesAt("node:crypto", "scripts/options.mjs", 7)).toEqual(["node:test", "node:test"]);
    expect(profilesAt("runtime:ecmascript", "scripts/options.mjs", 8)).toHaveLength(0);
    expect(profilesAt("runtime:ecmascript", "scripts/options.mjs", 10)).toEqual(["node:test", "node:test"]);
    expect(profilesAt("node:crypto", "scripts/options.mjs", 8)).toEqual(["node:test", "node:test", "node:test"]);
    expect(profilesAt("runtime:ecmascript", "scripts/other.ts", 3)).toHaveLength(0);
    expect(profilesAt("node:crypto", "scripts/other.ts", 5)).toHaveLength(0);
  });

  it("follows Node version strings and crypto buffers only when the built-in supplies the value", () => {
    const root = repository({
      "scripts/values.mjs": [
        "import crypto, {randomBytes as bytes} from 'node:crypto';",
        "export const major = process.versions.node.split('.')[0];",
        "const version = process.version;",
        "export const parts = version.split('.');",
        "export const token = crypto.randomBytes(8).toString('hex');",
        "export const other = bytes(8).toString('hex');",
        "bytes(8, (_error, result) => result.toString('hex'));",
        "bytes(8, () => {}).toString('hex');",
        "const changed = bytes(8); changed.toString = () => 'local'; changed.toString('hex');",
        "bytes(8, null).toString('hex');"
      ].join("\n"),
      "scripts/replaced.mjs": [
        "const props = process.versions;",
        "Object.defineProperty(props, 'node', { value: {split() { return []; }} });",
        "export const parts = process.versions.node.split('.');"
      ].join("\n"),
      "scripts/shadowed.mjs": "export function fake(process) { return process.versions.node.split('.'); }",
      "scripts/global.mjs": "Object.defineProperty(globalThis.process.versions, 'node', {value: {split() {}}});\n" +
        "process.versions.node.split('.');",
      "scripts/reassigned.mjs": "import crypto from 'node:crypto';\n" +
        "const portable = crypto; Object.defineProperty(portable, 'randomBytes', {value: () => ({toString() {}})});\n" +
        "const value = crypto.randomBytes(8); value.toString('hex');",
      "scripts/buffer-proto.mjs": "import {randomBytes} from 'crypto';\n" +
        "Buffer.prototype.toString = () => 'override';\nrandomBytes(8).toString('hex');",
      "scripts/indexed-buffer.mjs": "const bytes = Buffer.alloc(16);\n" +
        "export function encode(index) { bytes[index >> 2] |= 1; return bytes.toString('hex'); }",
      "scripts/browser-callback.mjs": "export function run(page) {\n" +
        "  page.evaluate(() => Object.assign(window, { config: true }));\n" +
        "  Object.assign(globalThis, { localConfig: true });\n" +
        "  return process.cwd();\n}"
    });
    const {graph} = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const profiles = (target: string, file: string, line: number) => graph.edges.filter(
      edge => edge.relation === "may_call" && names.get(edge.target) === target).flatMap(
      edge => edge.evidence.filter(witness => witness.location?.path === file && witness.location.startLine === line)
        .map(witness => witness.profile));
    for (const line of [2, 4]) {
      expect(profiles("runtime:ecmascript", "scripts/values.mjs", line)).toEqual(["node:test"]);
    }
    for (const line of [5, 6, 7]) {
      expect(profiles("node:buffer", "scripts/values.mjs", line)).toEqual(["node:test"]);
    }
    for (const line of [8, 9, 10]) {
      expect(profiles("node:buffer", "scripts/values.mjs", line)).toHaveLength(0);
    }
    expect(profiles("runtime:ecmascript", "scripts/replaced.mjs", 3)).toHaveLength(0);
    expect(profiles("runtime:ecmascript", "scripts/shadowed.mjs", 1)).toHaveLength(0);
    expect(profiles("runtime:ecmascript", "scripts/global.mjs", 2)).toHaveLength(0);
    expect(profiles("node:buffer", "scripts/reassigned.mjs", 3)).toHaveLength(0);
    expect(profiles("node:buffer", "scripts/buffer-proto.mjs", 3)).toHaveLength(0);
    expect(profiles("node:buffer", "scripts/indexed-buffer.mjs", 2)).toEqual(["node:test"]);
    expect(profiles("runtime:node", "scripts/browser-callback.mjs", 4)).toEqual(["node:test"]);
  });

  it("links proven binary views to runtime methods and keeps replacements unresolved", () => {
    const files: Record<string, string> = {
      "views.mjs": [
        "const view = new DataView(new ArrayBuffer(32));",
        "const bytes = new Uint8Array(view.buffer);",
        "bytes[0] = 1;",
        "export const read = () => view.getUint16(0);",
        "export const cut = () => bytes['subarray'](0, 2);",
        "export const inline = () => new globalThis.DataView(view.buffer).getUint8(0);",
        "export const absent = () => view.map(() => 0);",
        "export const shadowed = (DataView) => new DataView().getUint16(0);"
      ].join("\n"),
      "new-methods.mjs": [
        "const parent = Object.getPrototypeOf(globalThis.Uint8Array.prototype);",
        "Reflect.defineProperty(parent, 'subarray', { value() {} });",
        "export const replaced = () => new Int16Array(4).subarray(0);"
      ].join("\n"),
      "local-prototype.mjs": [
        "Uint8Array.prototype.subarray = () => 0;",
        "export const replaced = () => new Uint8Array(4).subarray(0);",
        "export const unaffected = () => new Int16Array(4).subarray(0);"
      ].join("\n"),
      "changed.mjs": [
        "const prototype = globalThis.DataView.prototype;",
        "prototype.getUint16 = () => 0;",
        "const view = new DataView(new ArrayBuffer(16));",
        "export const replaced = () => view.getUint16(0);",
        "Object.setPrototypeOf(view, {});",
        "export const changedPrototype = () => view.getUint8(0);"
      ].join("\n"),
      "overwritten.mjs": [
        "Object.defineProperty(globalThis, 'DataView', { value: class {} });",
        "export const unknown = () => new DataView().getUint8(0);"
      ].join("\n"),
      "eval.mjs": [
        "eval(source);",
        "export const unknown = () => new DataView(new ArrayBuffer(8)).getUint8(0);"
      ].join("\n"),
      "aliases.mjs": [
        "const Native = DataView;",
        "const view = new Native(new ArrayBuffer(8));",
        "const wrapped = { view };",
        "let alias = view; alias.getUint8 = () => 0;",
        "wrapped.view.getUint16 = () => 0;",
        "Native.prototype.getInt8 = () => 0;",
        "Reflect.getPrototypeOf(view).getInt16 = () => 0;",
        "export const read1 = () => view.getUint8(0);",
        "export const read2 = () => view.getUint16(0);",
        "export const read3 = () => view.getInt8(0);",
        "export const read4 = () => view.getInt16(0);",
        "export const untouched = () => view.getInt32(0);"
      ].join("\n"),
      "assigned-aliases.mjs": [
        "const view = new DataView(new ArrayBuffer(8));",
        "let alias; alias = view; alias.getUint8 = () => 0;",
        "const wrapped = {}; wrapped.view = view; wrapped.view.getUint16 = () => 0;",
        "export const read1 = () => view.getUint8(0);",
        "export const read2 = () => view.getUint16(0);",
        "export const untouched = () => view.getInt32(0);"
      ].join("\n"),
      "indexed-writes.mjs": [
        "export function collect(key) {",
        "  const view = new Uint8Array(16); let i = 0;",
        "  view[i++] = 7;",
        "  view.set([2]);",
        "  view[key] = 4;",
        "  return view.subarray(0);",
        "}",
        "export function repeated(key) {",
        "  const view = new Uint8Array(16);",
        "  for (let i = 0; i < 2; i++) {",
        "    view.set([2]);",
        "    view[key] = 4;",
        "  }",
        "}",
        "export function initializedInHeader(willRepeat) {",
        "  for (const view = new Uint8Array(16); willRepeat();) {",
        "    view.set([2]);",
        "    view.set = () => {};",
        "  }",
        "}"
      ].join("\n"),
      "evaluation-order.mjs": [
        "const view = new DataView(new ArrayBuffer(8));",
        "export class Example {",
        "  static result = view.getUint8(0);",
        "  [(view.getUint8 = () => 0, 'field')] = 0;",
        "}",
        "const other = new DataView(new ArrayBuffer(8));",
        "export const [result = other.getUint8(0)] = [(other.getUint8 = () => 0, undefined)];"
      ].join("\n"),
      "switch.mjs": [
        "export function safe(caseId, key) {",
        "  let alias;",
        "  switch (caseId) {",
        "    case 0: { const view = new Uint8Array(16);",
        "      view.set([2]);",
        "      alias = view; }",
        "    default: if (alias) alias[key] = 0;",
        "  }",
        "}",
        "export function unknown(caseId) {",
        "  const view = new Uint8Array(16);",
        "  switch (caseId) {",
        "    default: view.set([2]); break;",
        "    case (view.set = () => {}, 0): break;",
        "  }",
        "}"
      ].join("\n")
    };
    const root = repository(files);
    const { graph } = new AtlasEngine().index(root, ["node:development"]);
    const runtime = graph.entities.find(entity => entity.name === "runtime:ecmascript");
    const inferredSites = graph.edges
      .filter(edge => edge.target === runtime?.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence.flatMap(({ location }) => {
        const line = location && files[location.path]?.split("\n")[location.startLine - 1];
        const expression = location?.endColumn === undefined ? undefined
          : line?.slice(location.startColumn - 1, location.endColumn - 1);
        return location && expression && /(?:\.(?:get(?:Uint|Int)(?:8|16|32)|subarray|set)|\['subarray'\])\(/u.test(expression)
          ? [[location.path, location.startLine]] : [];
      }));
    expect(inferredSites).toEqual(expect.arrayContaining([
      ["views.mjs", 4], ["views.mjs", 5], ["views.mjs", 6], ["local-prototype.mjs", 3],
      ["aliases.mjs", 12], ["assigned-aliases.mjs", 6], ["indexed-writes.mjs", 4], ["switch.mjs", 5]
    ]));
    for (const site of [["views.mjs", 7], ["views.mjs", 8], ["new-methods.mjs", 3],
      ["local-prototype.mjs", 2], ["changed.mjs", 4], ["changed.mjs", 6], ["overwritten.mjs", 2],
      ["eval.mjs", 2], ["aliases.mjs", 8], ["aliases.mjs", 9], ["aliases.mjs", 10], ["aliases.mjs", 11],
      ["assigned-aliases.mjs", 4], ["assigned-aliases.mjs", 5], ["indexed-writes.mjs", 6], ["indexed-writes.mjs", 11],
      ["indexed-writes.mjs", 17], ["evaluation-order.mjs", 3], ["evaluation-order.mjs", 7], ["switch.mjs", 13]]) {
      expect(inferredSites).not.toContainEqual(site);
    }
  });

  it("traces named external re-exports as distinct package boundaries through workspace barrels", () => {
    const root = repository({
      "surface.ts": "export { Bar as Plot, Line } from '@visual/widgets/series';",
      "barrel.ts": "export * from './surface.js';",
      "unknown.ts": "export * from '@visual/widgets/unknown';",
      "chart.ts": "import { Plot, Line } from './barrel.js';\nexport function chart() { Plot(); Line(); }",
      "typebarrel.ts": "export type { Shared } from '@visual/widgets/types';\nexport * from './runtime.js';",
      "type-use.ts": "import type { Shared } from './typebarrel.js';\nexport type Selected = Shared;",
      "runtime.ts": "export function Shared() { return 1; }",
      "shapes.ts": "export interface Shared { label: string; }",
      "local-typebarrel.ts": "export type { Shared } from './shapes.js';\nexport * from './runtime.js';",
      "local-star.ts": "export type * from './shapes.js';\nexport * from './runtime.js';",
      "ordinary-type.ts": "import { Shared } from './local-typebarrel.js';\nexport type OrdinaryType = Shared;",
      "local-calls.mjs": [
        "import { Shared as Explicit } from './local-typebarrel.js';",
        "import { Shared as Star } from './local-star.js';",
        "export function localCalls() { Explicit(); Star(); }"
      ].join("\n"),
      "calls.mjs": "import { Shared } from './typebarrel.js';\nexport function callShared() { return Shared(); }",
      "files.ts": "export { readFileSync as load } from 'node:fs';\nexport type { Stats as NodeStats } from 'node:fs';",
      "reader.ts": "import { load } from './files.js';\nexport function read() { return load('file'); }",
      "file-stats.ts": "import type { NodeStats } from './files.js';\nexport type FileStats = NodeStats;",
    });
    const { graph, relationDiagnostics } = new AtlasEngine({ relationDiagnosticSummaryEnabled: true })
      .index(root, ["node:development", "browser:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const edge = (from: string, to: string, relation: string) => graph.edges.some(item =>
      names.get(item.source) === from && names.get(item.target) === to && item.relation === relation);
    for (const name of ["Bar", "Line"]) {
      const external = `@visual/widgets/series#${name}`;
      expect(edge("chart", external, "may_call")).toBe(true);
      expect(edge(external, "@visual/widgets", "references")).toBe(true);
    }
    expect(edge("callShared", "Shared", "calls")).toBe(true);
    expect(edge("callShared", "@visual/widgets/types#Shared", "may_call")).toBe(false);
    expect(edge("Selected", "@visual/widgets/types#Shared", "references")).toBe(true);
    const symbols = new Map(graph.entities.map(entity => [entity.id, entity]));
    expect(graph.edges.filter(item => names.get(item.source) === "OrdinaryType" && item.relation === "references")
      .map(item => symbols.get(item.target)?.attributes.path)).toEqual(["shapes.ts"]);
    const localTargets = graph.edges.filter(item => names.get(item.source) === "localCalls" && item.relation === "calls");
    expect(localTargets.flatMap(item => item.evidence.filter(witness => witness.profile === "node:development").map(witness => [
      symbols.get(item.target)?.attributes.path, witness.location?.startLine
    ]))).toEqual([["runtime.ts", 3], ["runtime.ts", 3]]);
    expect(graph.edges.filter(item => names.get(item.source) === "read" && names.get(item.target) === "node:fs#readFileSync")
      .flatMap(item => item.evidence.map(({ profile }) => profile))).toEqual(["node:development"]);
    expect(graph.edges.filter(item => names.get(item.source) === "FileStats" && names.get(item.target) === "node:fs#Stats")
      .flatMap(item => item.evidence.map(({ profile }) => profile))).toEqual(["browser:development", "node:development"]);
    expect(relationDiagnostics?.summary.primaryReasonTotals)
      .toContainEqual({ primaryReason: "TS_REEXPORT_TARGET_EXPORT_MAP_UNAVAILABLE", count: 1 });
    expect(relationDiagnostics?.summary.primaryReasonTotals.some(row => row.primaryReason === "TS_IMPORT_BINDING_EXPORT_ABSENT"))
      .toBe(false);
  });

  it("indexes ESM default expressions and namespace re-exports with their own dependencies", () => {
    const root = repository({
      "src/runtime.ts": "export function open() { return 1; }\nexport default open;",
      "src/barrel.ts": "export * as api from './runtime.js';",
      "src/config.ts": "function makeConfig() { return { enabled: true }; }\nexport default makeConfig();",
      "src/handler.ts": "import { open } from './runtime.js';\nexport default () => open();",
      "src/consumer.ts": [
        "import { api } from './barrel.js';",
        "import namedDefault from './runtime.js';",
        "import settings from './config.js';",
        "import handler from './handler.js';",
        "export function consume() { api.open(); namedDefault(); handler(); return settings.enabled; }"
      ].join("\n")
    });
    const { graph, relationDiagnostics } = new AtlasEngine({ relationDiagnosticSummaryEnabled: true })
      .index(root, ["node:development"]);
    const entities = new Map(graph.entities.map(entity => [entity.id, entity]));
    const names = (relation: string, witnessPath: string, line: number) => graph.edges
      .filter(edge => edge.relation === relation)
      .flatMap(edge => edge.evidence.filter(witness =>
        witness.location?.path === witnessPath && witness.location.startLine === line
      ).map(() => [entities.get(edge.source)?.name, entities.get(edge.target)?.name, entities.get(edge.target)?.attributes.path]));
    expect(names("calls", "src/consumer.ts", 5)).toEqual(expect.arrayContaining([
      ["consume", "open", "src/runtime.ts"], ["consume", "default", "src/handler.ts"]
    ]));
    expect(names("calls", "src/config.ts", 2)).toContainEqual(["default", "makeConfig", "src/config.ts"]);
    expect(names("imports", "src/consumer.ts", 3)).toEqual(expect.arrayContaining([
      ["src/consumer.ts", "default", "src/config.ts"]
    ]));
    expect(graph.entities.find(entity => entity.name === "default" && entity.attributes.path === "src/config.ts")?.attributes.exported)
      .toBe(true);
    expect(relationDiagnostics?.summary.primaryReasonTotals.some(row => row.primaryReason === "TS_IMPORT_BINDING_EXPORT_ABSENT"))
      .toBe(false);
  });

  it("traces documented external wildcard exports and preserves unresolved export-map coverage", () => {
    const root = repository({
      "src/testing.ts": [
        "export * from '@testing-library/react';",
        "export function customRender() {}",
        "export { customRender as render };"
      ].join("\n"),
      "src/consumer.ts": [
        "import { screen, waitFor, render, undocumented } from './testing.js';",
        "export function useTests() { render(); waitFor(() => screen.getByRole('button')); undocumented(); }"
      ].join("\n")
    });
    const { graph, relationDiagnostics } = new AtlasEngine({ relationDiagnosticSummaryEnabled: true })
      .index(root, ["node:test"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const sources = graph.edges.filter(edge => names.get(edge.source) === "useTests" &&
      (edge.relation === "calls" || edge.relation === "may_call"));
    expect(sources.map(edge => names.get(edge.target))).toEqual(expect.arrayContaining([
      "customRender", "@testing-library/react#waitFor"
    ]));
    expect(sources.map(edge => names.get(edge.target))).not.toContain("@testing-library/react#render");
    const consumerImports = graph.edges.filter(edge => names.get(edge.source) === "src/consumer.ts" && edge.relation === "imports");
    expect(consumerImports.map(edge => names.get(edge.target))).toContain("@testing-library/react#screen");
    expect(consumerImports.map(edge => names.get(edge.target))).not.toContain("@testing-library/react#undocumented");
    expect(relationDiagnostics?.summary.primaryReasonTotals).toEqual(expect.arrayContaining([
      { primaryReason: "TS_REEXPORT_TARGET_EXPORT_MAP_UNAVAILABLE", count: 1 },
      { primaryReason: "TS_IMPORT_BINDING_EXPORT_ABSENT", count: 1 }
    ]));
  });

  it("keeps ambiguous exports and known non-callable export values out of call resolution", () => {
    const root = repository({
      "src/local.ts": "export function waitFor() { return 1; }\nexport function work() { return 2; }",
      "src/ambiguous.ts": "export * from '@testing-library/react';\nexport * from './local.js';",
      "src/values.ts": "export * as api from './local.js';\nexport * as fs from 'node:fs';",
      "src/nested.ts": "export * as tools from './values.js';",
      "src/default-namespace.ts": "import * as alias from './local.js';\nexport default alias;",
      "src/number.ts": "export default 42;",
      "src/object.ts": "export default { label: 'sample' };",
      "src/factory.ts": "const make = () => ({ enabled: true });\nexport default make();",
      "src/consumer.ts": [
        "import { waitFor } from './ambiguous.js';",
        "import { api, fs } from './values.js';",
        "import alias from './default-namespace.js';",
        "import number from './number.js';",
        "import object from './object.js';",
        "import factory from './factory.js';",
        "import { tools } from './nested.js';",
        "export function invalid() { waitFor(); api(); alias(); number(); object(); factory(); tools.api(); fs.nonexistent(); }",
        "export function valid() { api.work(); alias.work(); tools.api.work(); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const consumerCalls = graph.edges.filter(edge => (edge.relation === "calls" || edge.relation === "may_call") &&
      edge.evidence.some(witness => witness.location?.path === "src/consumer.ts"));
    expect(consumerCalls.filter(edge => names.get(edge.source) === "invalid")).toEqual([]);
    expect(consumerCalls.filter(edge => names.get(edge.source) === "valid").flatMap(edge =>
      edge.evidence.map(() => names.get(edge.target)))).toEqual(["work", "work", "work"]);
  });

  it("preserves a workspace declaration of a different global process", () => {
    const root = repository({
      "types/globals.d.ts": "declare var process: { argv: unknown };\n",
      "src/options.mjs": "export const find = (name) => process.argv.slice(2).indexOf(name);\n"
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const library = graph.entities.find((entity) => entity.name === "runtime:ecmascript");
    expect(graph.edges.some((edge) => edge.target === library?.id && edge.relation === "may_call" &&
      edge.evidence.some((evidence) => evidence.location?.path === "src/options.mjs"))).toBe(false);
  });

  it("links callable members of var and let literals without assuming a rewritten binding", () => {
    const root = repository({
      "src/handlers.mjs": [
        "var table = { invoke: () => table.support(), support: () => 'supported' };",
        "export const run = () => table.invoke();",
        "export function inner() {",
        "  let local = { run() { return 'inner'; } };",
        "  return local.run();",
        "}",
        "let replaced = { run: () => 'old' };",
        "export function set(next) { ({replaced} = next); }",
        "export const read = () => replaced.run();",
        "let changed = { run: () => 'old' };",
        "export function setMethod(next) { changed.run = next; }",
        "export const readMethod = () => changed.run();",
        "let loop = { run: () => 'old' };",
        "export function setByLoop(items) { for (loop of items) {} }",
        "export const readLoop = () => loop.run();",
        "export function alias() { let callback = () => 7; return callback(); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const entities = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const targets = (name: string) => graph.edges.filter((edge) =>
      (edge.relation === "calls" || edge.relation === "may_call") && entities.get(edge.source) === name
    ).map((edge) => entities.get(edge.target));
    expect(targets("run")).toContain("table.invoke");
    expect(targets("table.invoke")).toContain("table.support");
    expect(targets("inner").some((name) => /^local@\d+:\d+\.run$/u.test(name ?? ""))).toBe(true);
    for (const [caller, stale] of [["read", "replaced.run"], ["readMethod", "changed.run"], ["readLoop", "loop.run"]]) {
      expect(targets(caller!)).not.toContain(stale);
    }
    expect(targets("alias").some((name) => /^callback@\d+:\d+$/u.test(name ?? ""))).toBe(true);
  });

  it("uses the Zod error shape selected by the import and the locked package version", () => {
    const registry = (version: string) => ({
      version, resolved: `https://registry.npmjs.org/zod/-/zod-${version}.tgz`
    });
    const manifest = (zod: string) => JSON.stringify({
      type: "module", packageManager: "npm@10.9.2", dependencies: { zod }
    });
    const legacyLock = (version: string) => JSON.stringify({ lockfileVersion: 3,
      packages: { "": { dependencies: { zod: `^${version}` } }, "node_modules/zod": registry(version) } });
    const validation = (specifier: string, property: "errors" | "issues") => [
      `import { z } from "${specifier}";`,
      "export function parse(input: unknown) {",
      "  const result = z.string().safeParse(input);",
      "  if (result.success) return result.data;",
      `  return result.error.${property}.map(issue => issue.path.join(".")).join(", ");`,
      "}"
    ].join("\n");
    const root = repository({
      ".gitignore": "node_modules/\n",
      "package.json": manifest("^4.0.15"),
      "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {
        "": { dependencies: { zod: "^4.0.15" } },
        "node_modules/zod": registry("4.0.15"),
        "packages/legacy/node_modules/zod": registry("3.25.76"),
        "packages/renamed/node_modules/zod": { ...registry("3.25.76"), name: "validator" },
        "packages/fork/node_modules/zod": { version: "3.25.76",
          resolved: "https://example.invalid/zod-3.25.76.tgz" }
      } }),
      "src/modern.ts": validation("zod", "issues"),
      "src/wrong-version.ts": validation("zod", "errors"),
      "src/v3.ts": validation("zod/v3", "errors"),
      "src/v4.ts": validation("zod/v4", "errors"),
      "src/namespace.ts": [
        "import * as z from 'zod/v4'; import {string as text} from 'zod/v4';",
        "z.string().min(2).describe('name').optional();",
        "z.int().nonnegative();",
        "z.looseObject({name: text()}).strict();",
        "text().regex(/x/);",
        "z.string().nonnegative();",
        "z.int().nonexistent();"
      ].join("\n"),
      "src/namespace-v3.ts": "import * as z from 'zod/v3';\nz.string().min(2);\nz.int().nonnegative();",
      "packages/legacy/src/actions.ts": validation("zod", "errors"),
      "packages/renamed/src/actions.ts": validation("zod", "errors"),
      "packages/fork/src/actions.ts": validation("zod", "errors"),
      "packages/old/package-lock.json": legacyLock("3.24.4"),
      "packages/old/src/actions.ts": validation("zod/v3", "errors"),
      "packages/future/package-lock.json": legacyLock("5.0.0"),
      "packages/future/src/actions.ts": validation("zod/v3", "errors"),
      "packages/fallback/package-lock.json": '{"lockfileVersion":3,"packages":{}}',
      "packages/fallback/src/actions.ts": validation("zod", "errors"),
      "packages/pnpm/package.json": '{"type":"module","packageManager":"pnpm@10.3.0"}',
      "packages/pnpm/src/actions.ts": validation("zod", "errors"),
      "packages/pinned/package-lock.json": legacyLock("4.0.15"),
      "packages/pinned/npm-shrinkwrap.json": legacyLock("3.25.76"),
      "packages/pinned/src/actions.ts": validation("zod", "errors")
    });
    const engine = new AtlasEngine();
    const profiles = ["node:development"];
    const { graph } = engine.index(root, profiles);
    const zodPackage = graph.entities.find(e => e.kind === "external_service" && e.name === "zod")!;
    const packageSites = graph.edges.filter(edge => edge.target === zodPackage.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence).map(e => e.location);
    const reachesOuterMethod = (file: string, line: number) => {
      const code = readFileSync(path.join(root, file), "utf8").split("\n")[line - 1]!;
      return packageSites.some(site => site?.path === file && site.startLine === line &&
        site.startColumn === 1 && site.endColumn === code.length);
    };
    expect([2,3,4,5,6,7].map(line => reachesOuterMethod("src/namespace.ts", line)))
      .toEqual([true, true, true, true, false, false]);
    expect([2,3].map(line => reachesOuterMethod("src/namespace-v3.ts", line))).toEqual([true, false]);
    const linkedCalls = (path: string, indexed = graph) => {
      const runtime = indexed.entities.find(entity => entity.name === "runtime:ecmascript");
      return indexed.edges.filter(edge => edge.target === runtime?.id &&
        (edge.relation === "calls" || edge.relation === "may_call")).flatMap(edge =>
        edge.evidence.filter(evidence => evidence.location?.path === path && evidence.location.startLine === 5));
    };
    for (const path of ["src/modern.ts", "src/v3.ts", "packages/legacy/src/actions.ts", "packages/pinned/src/actions.ts"])
      expect(linkedCalls(path), path).toHaveLength(3);
    for (const path of ["src/wrong-version.ts", "src/v4.ts", "packages/renamed/src/actions.ts", "packages/fork/src/actions.ts",
      "packages/old/src/actions.ts", "packages/future/src/actions.ts", "packages/pnpm/src/actions.ts"])
      expect(linkedCalls(path), path).toHaveLength(0);
    writeFileSync(path.join(root, "package.json"), manifest("^3.25.76"));
    writeFileSync(path.join(root, "package-lock.json"), legacyLock("3.25.76"));
    const updated = engine.index(root, profiles).graph;
    expect(linkedCalls("src/wrong-version.ts", updated)).toHaveLength(3);
    expect(linkedCalls("packages/fallback/src/actions.ts", updated)).toHaveLength(3);
    const installed = path.join(root, "node_modules", "zod");
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, "package.json"), '{"name":"zod","version":"4.0.15","types":"index.d.ts"}');
    writeFileSync(path.join(installed, "index.d.ts"), "export declare const z: unknown;");
    const afterInstallationChange = new AtlasEngine().index(root, profiles).graph;
    expect(afterInstallationChange.snapshotId).toBe(updated.snapshotId);
    expect(semanticGraphSignature(afterInstallationChange)).toBe(semanticGraphSignature(updated));
    function lockedVersion(issuerPath: string) {
      const current = discoverGitWorkspace(root);
      const issuer = current.inputs.find(input => input.path === issuerPath)!;
      const resolver = createTypeScriptProjectResolver(current, current.inputs);
      return resolver.resolve("zod", issuer, undefined, undefined, "zod").packageVersion;
    }
    for (const [label, contrary] of [
      ["stale request", manifest("^4.0.15")],
      ["alias", manifest("npm:validator@3.25.76")],
      ["direct override", JSON.stringify({ type: "module", overrides: { zod: "npm:validator@3.25.76" } })],
      ["nested override", JSON.stringify({ type: "module", overrides: { wrapper: { "zod@3": { ".": "npm:validator@3.25.76" } } } })],
      ["malformed root manifest", "{"],
      ["over-budget root manifest", JSON.stringify({
        description: " ".repeat(16 * 1024 * 1024), dependencies: { zod: "^4.0.15" }
      })]
    ] as const) {
      writeFileSync(path.join(root, "package.json"), contrary);
      expect(lockedVersion("src/wrong-version.ts"), label).toBeUndefined();
    }
    writeFileSync(path.join(root, "package.json"), manifest("^3.25.76"));
    writeFileSync(path.join(root, "packages/legacy/package.json"), "{");
    expect(lockedVersion("packages/legacy/src/actions.ts"), "malformed issuer manifest").toBeUndefined();

    writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {
      "": { dependencies: { zod: "^3.25.76" } },
      "node_modules/zod": registry("3.25.76"),
      "packages/legacy": { dependencies: { zod: "^3.25.76" } }
    } }));
    writeFileSync(path.join(root, "packages/legacy/src/package.json"), '{"type":"module","private":true}');
    writeFileSync(path.join(root, "packages/legacy/package.json"), manifest("^3.25.76"));
    expect(lockedVersion("packages/legacy/src/actions.ts"), "aligned owning workspace").toBe("3.25.76");
    writeFileSync(path.join(root, "packages/legacy/package.json"), manifest("^4.0.15"));
    expect(lockedVersion("packages/legacy/src/actions.ts"), "stale owning workspace").toBeUndefined();
  });

  it("uses the TypeScript project that explicitly includes a file outside the config directory", () => {
    const root = repository({
      "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./configs/tsconfig.web.json" }] }),
      "configs/tsconfig.web.json": JSON.stringify({
        compilerOptions: { module: "ESNext", moduleResolution: "Bundler", paths: { "@shared/*": ["../shared/*"] } },
        include: ["../apps/web/**/*.ts"]
      }),
      "apps/web/entry.ts": "export { load } from '@shared/load';",
      "shared/load.ts": "export function load() {}"
    });
    const workspace = discoverGitWorkspace(root);
    const issuer = workspace.inputs.find(({ path }) => path === "apps/web/entry.ts")!;
    const resolver = createTypeScriptProjectResolver(workspace, workspace.inputs);
    expect(resolver.resolve("@shared/load", issuer)).toEqual({
      workspacePath: "shared/load.ts", external: false, configPath: "configs/tsconfig.web.json"
    });
  });

  it("uses compiler defaults for files outside every TypeScript project's scope", () => {
    const root = repository({
      "packages/api/tsconfig.json": JSON.stringify({
        compilerOptions: { module: "ESNext", moduleResolution: "Bundler", paths: { "@api/*": ["./src/*"] } }
      }),
      "packages/api/src/load.ts": "export function load() {}",
      "scripts/task.ts": "export { load } from '@api/load';"
    });
    const workspace = discoverGitWorkspace(root);
    const issuer = workspace.inputs.find(({ path }) => path === "scripts/task.ts")!;
    const resolver = createTypeScriptProjectResolver(workspace, workspace.inputs);
    expect(resolver.resolve("@api/load", issuer)).toEqual({
      external: true, configPath: "<compiler-defaults>"
    });
  });

  it("uses the compiler's import and require conditions for a package self-reference", () => {
    const root = repository({
      "package.json": JSON.stringify({
        type: "module", name: "@atlas-test/current",
        exports: { ".": { import: "./src/esm.ts", require: "./src/common.cts" } }
      }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
      "src/esm.ts": "export function esm() {}",
      "src/common.cts": "export function common() {}",
      "src/entry.ts": "import { esm } from '@atlas-test/current'; esm();",
      "src/driver.cts": [
        "import cjs = require('@atlas-test/current');",
        "export async function run() {",
        "  cjs.common();",
        "  const esm = await import('@atlas-test/current');",
        "  esm.esm();",
        "}"
      ].join("\n")
    });
    const workspace = discoverGitWorkspace(root);
    const issuer = workspace.inputs.find(({ path }) => path === "src/entry.ts")!;
    const resolver = createTypeScriptProjectResolver(workspace, workspace.inputs);
    expect(resolver.resolve("@atlas-test/current", issuer).workspacePath).toBe("src/esm.ts");
    expect(resolver.resolve("@atlas-test/current", issuer, true).workspacePath).toBe("src/common.cts");

    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const paths = new Map(graph.entities.map(entity => [entity.id, entity.attributes.path ?? entity.name]));
    const destinations = (line: number) => graph.edges.filter(edge => edge.relation === "imports" &&
      edge.evidence.some(witness => witness.location?.path === "src/driver.cts" && witness.location.startLine === line))
      .map(edge => paths.get(edge.target));
    expect(new Set(destinations(1))).toEqual(new Set(["src/common.cts"]));
    expect(new Set(destinations(4))).toEqual(new Set(["src/esm.ts"]));
  });

  it("identifies Playwright assertions by the imported expect and receiver type", () => {
    const root = repository({
      "tests/smoke.spec.ts": [
        "import {test, expect} from '@playwright/test';",
        "test('fixture', async ({page}) => {",
        "  await expect(page.getByRole('button')).toBeVisible();",
        "  await expect.soft(page).not.toHaveURL('/blocked');",
        "  expect([1]).toHaveLength(1);",
        "  expect({kind:'plain'}).toBeVisible();",
        "});",
        "export const unknown = (value: any) => expect(value).toBeVisible();",
        "export const shadow = (expect: any) => expect({}).toBeVisible();"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const target = graph.entities.find((entity) => entity.name === "@playwright/test");
    const sites = graph.edges.filter((edge) => edge.target === target?.id && edge.relation === "may_call")
      .flatMap((edge) => edge.evidence.map((evidence) => evidence.location?.startLine));
    expect(sites).toEqual(expect.arrayContaining([3, 4, 5]));
    for (const line of [6, 8, 9]) expect(sites).not.toContain(line);
  });

  it("traces Playwright calls through fixtures, event callbacks and returned handles", () => {
    const root = repository({
      "tests/browser-contract.spec.ts": [
        "import { test as browserTest, expect } from '@playwright/test';",
        "browserTest('fixture', async ({page, context}) => {",
        "  await page.evaluate(() => document.title);",
        "  await context.setOffline(true);",
        "  await page.route('**/example', async (route, request) => {",
        "    const method = request.method();",
        "    await route.fulfill({body: method});",
        "  });",
        "  page.on('request', request => {",
        "    request.resourceType();",
        "  });",
        "  const result = await page.request.get('/example');",
        "  result.status();",
        "  await page.keyboard.press('Tab');",
        "  for (const frame of page.frames()) {",
        "    await frame.getByRole('link').getAttribute('href');",
        "  }",
        "  await expect(page).toHaveScreenshot();",
        "});",
        "export const shadow = async (page: any) => page.evaluate(() => 'local');",
        "browserTest('replacement', async ({page}) => {",
        "  Object.assign(page, {evaluate: () => 'replacement'});",
        "  await page.evaluate(() => 'ignored');",
        "});"
      ].join("\n"),
      "src/runner.mjs": [
        "const {chromium} = await import('playwright');",
        "const browser = await chromium.launch();",
        "const page = await browser.newPage();",
        "await page.evaluate(() => document.title);"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const packageCalls = (name: string, source: string) => {
      const target = graph.entities.find((entity) => entity.name === name);
      expect(target).toBeDefined();
      return graph.edges.filter((edge) => edge.target === target?.id && edge.relation === "may_call")
        .flatMap((edge) => edge.evidence.filter((evidence) => evidence.location?.path === source &&
          evidence.confidence === "may").map((evidence) => evidence.location!.startLine));
    };
    const fixtureCalls = packageCalls("@playwright/test", "tests/browser-contract.spec.ts");
    expect(fixtureCalls).toEqual(expect.arrayContaining([3, 4, 5, 6, 7, 9, 10, 12, 13, 14, 15, 16, 18]));
    for (const line of [20, 23]) expect(fixtureCalls).not.toContain(line);
    expect(packageCalls("playwright", "src/runner.mjs")).toEqual(expect.arrayContaining([3, 4]));
  });

  it("resolves stable nested object methods and preserves unknowns for exposed branches", () => {
    const root = repository({
      "src/registry.mjs": [
        "const dispatch = {",
        "  operations: { files: { read() { return 1; } } },",
        "  changing: { read() { return 2; } },",
        "  exposed: { read() { return 3; } },",
        "  deeper: { files: { read() { return 4; } } },",
        "  'operations.files.read'() { return 5; }",
        "};",
        "dispatch.changing.read = () => 0;",
        "const alias = dispatch.exposed;",
        "alias.read = () => 0;",
        "const deeperAlias = dispatch.deeper.files;",
        "deeperAlias.read = () => 0;",
        "export const call = () => dispatch.operations.files.read();",
        "export const reference = () => dispatch.operations.files.read;",
        "export const dotted = () => dispatch['operations.files.read']();",
        "export const exposedReference = () => dispatch.exposed.read;",
        "export const missing = () => [dispatch.changing.read(), dispatch.exposed.read(), dispatch.deeper.files.read()];"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const targets = (source: string, relation: string) => graph.edges
      .filter((edge) => names.get(edge.source) === source &&
        (edge.relation === relation || (relation === "calls" && edge.relation === "may_call")))
      .map((edge) => names.get(edge.target));
    expect(targets("call", "calls")).toContain('dispatch["operations"].files.read');
    expect(targets('dispatch["operations"].files.read', "references")).toContain('dispatch["operations"].files');
    expect(targets('dispatch["operations"].files', "references")).toContain('dispatch["operations"]');
    expect(targets('dispatch["operations"]', "references")).toContain("dispatch");
    expect(targets("reference", "references")).toContain('dispatch["operations"].files.read');
    expect(targets("dotted", "calls")).toContain("dispatch.operations.files.read");
    expect(targets("exposedReference", "references")).toContain('dispatch["exposed"].read');
    for (const name of ['dispatch["changing"].read', 'dispatch["exposed"].read', 'dispatch["deeper"].files.read']) {
      expect(targets("missing", "calls")).not.toContain(name);
    }
  });

  it("traces exact references to frozen configuration fields across files", () => {
    const root = repository({
      "src/config.ts": [
        "export const limits = Object.freeze({ budget: 4, reserve: 2, nested: Object.freeze({ color: 'blue' }) });",
        "Object.keys(limits.nested);",
        "const fake = (Object: { freeze(value: object): any }) => Object.freeze({ budget: 9 });",
        "export const arbitrary = fake({ freeze: input => input });"
      ].join("\n"),
      "src/use.ts": [
        "import { limits, arbitrary } from './config.js';",
        "export const reserve = () => limits.reserve;",
        "export const color = () => limits.nested.color;",
        "export const badCall = () => (limits.budget as any)();",
        "export const fakeBudget = () => arbitrary.budget;"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const targets = (source: string, relations: string[]) => graph.edges.filter(edge =>
      names.get(edge.source) === source && relations.includes(edge.relation)).map(edge => names.get(edge.target));

    expect(targets("reserve", ["references"])).toContain("limits.reserve");
    expect(targets("reserve", ["references"])).not.toContain("limits.budget");
    expect(targets("color", ["references"])).toContain('limits["nested"].color');
    expect(graph.edges.find(edge => names.get(edge.source) === "color" &&
      names.get(edge.target) === 'limits["nested"].color')?.evidence.every(item => item.confidence === "may")).toBe(true);
    expect(targets("badCall", ["calls", "may_call"])).not.toContain("limits.budget");
    expect(targets("fakeBudget", ["references"])).not.toContain("arbitrary.budget");
  });

  it("traces exact data properties initialized in class fields without merging neighboring fields", () => {
    const nested = (keys: string[], leaf: string) => keys.reduceRight((value, key) => `{${key}:${value}}`, leaf);
    const root = repository({
      "src/packet.mjs": [
        "export class Packet {",
        "  constructor() { this.data = { status: 'ready', nested: { score: 2 }, other: false }; }",
        "  getStatus() { return this.data.status; }",
        "  getScore() { return this.data.nested.score; }",
        "  getOther() { function unrelated() { this.data = {}; } return (this).data.other; }",
        "}",
        "export class Derived extends Packet { readStatus() { return this.data['status']; } }",
        "export class Unstable {",
        "  constructor() { this.data = { status: 'ready' }; }",
        "  read(input) { this.data = input; return this.data.status; }",
        "}",
        "export class Nested {",
        "  constructor() { this.data = { details: { score: 1 }, name: 'safe' }; }",
        "  read(input) { const data = this.data; data.details = input; return this.data.details.score; }",
        "  name() { return this.data.name; }",
        "}",
        "export class Early {",
        "  constructor() { const read = () => this.data.details.score; read(); this.data = { details: {score: 2} }; }",
        "}",
        "export class Deferred {",
        "  constructor() { const read = () => this.data.details.score; this.data = { details: {score: 2} }; read(); }",
        "}",
        "export class Overrides extends Packet { read(input) { this.data.nested = input; return this.data.nested.score; } }",
        "export class Bounded {",
        `  constructor() { this.data = {a:${nested(["b", "c", "d", "e", "f", "g", "h"], "1")}, b:${nested(["c", "d", "e", "f", "g", "h"], "2")}}; }`,
        "  eight() { return this.data.a.b.c.d.e.f.g; }",
        "  nine() { return this.data.a.b.c.d.e.f.g.h; }",
        "}",
        "export function unrelated(data) { return data.status; }",
        "export function otherReceiver(row) { return row.a.b.c.d.e.f.g.h; }",
        "export function deeperReceiver(row) { return row.a.b.c.d.e.f.g.h.i.j; }"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const incoming = (target: string) => new Set(graph.edges.filter(
      edge => edge.relation === "references" && names.get(edge.target) === target)
      .map(edge => names.get(edge.source)));
    expect(incoming("Packet.data.status")).toEqual(new Set(["Packet.getStatus", "Derived.readStatus"]));
    expect(incoming("Packet.data.nested.score")).toEqual(new Set(["Packet.getScore"]));
    expect(incoming("Packet.data.other")).toEqual(new Set(["Packet.getOther"]));
    expect(incoming("Unstable.data.status").size).toBe(0);
    expect(incoming("Nested.data.details.score").size).toBe(0);
    expect(incoming("Nested.data.name")).toEqual(new Set(["Nested.name"]));
    expect(incoming("Early.data.details.score").size).toBe(0);
    expect(incoming("Deferred.data.details.score").size).toBe(1);
    expect(incoming("Bounded.data.a.b.c.d.e.f.g")).toEqual(new Set(["Bounded.eight", "Bounded.nine"]));
    expect(incoming("Bounded.a.b.c.d.e.f.g.h").size).toBe(0);
  });

  it("links destructuring reads to their proven class record fields", () => {
    const root = repository({
      "package.json": "{}",
      "src/record.mjs": [
        "class Base {",
        "  constructor() { this.data = { title: 'record', meta: { count: 2 }, 3: 'three' }; }",
        "}",
        "export class Reader extends Base {",
        "  read() { const {title: label = 'default'} = this.data; const {meta: {count}} = this.data; const {[3]: position} = this.data; return [label, count, position]; }",
        "  grouped() { const {title, meta: {count}} = this.data; return [title, count]; }",
        "  precedingDefault() { const {absent = invalid(), title} = this.data; return title; }",
        "  precedingComputed() { const {[null.invalid]: value, title} = this.data; return title; }",
        "  defaultObject() { const {meta: {count} = another} = this.data; return count; }",
        "  computed() { const {[key()]: value, ...rest} = this.data; return [value, rest]; }",
        "}",
        "export class ReplacingReader extends Base {",
        "  replace(another) { this.data = another; }",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "export class BorrowedReader extends Base {",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "export const borrowed = BorrowedReader.prototype.read.call({data: {title: 'different'}});",
        "export class StoredReader extends Base {",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "export const foreign = {data: {title: 'different'}, read: StoredReader.prototype.read};",
        "foreign.read();",
        "export class ExtractedReader extends Base {",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "const {read: extracted} = ExtractedReader.prototype;",
        "export const other = {data: {title: 'different'}, read: extracted};",
        "other.read();",
        "export class AssignedReader extends Base {",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "let read; ({read} = AssignedReader.prototype);",
        "export const assigned = {data: {title: 'different'}, read};",
        "assigned.read();",
        "export class NestedExtractionReader extends Base {",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "const {proto: {read: nested}} = {proto: NestedExtractionReader.prototype};",
        "export const extractedNested = {data: {title: 'different'}, read: nested};",
        "extractedNested.read();",
        "class ParentReader {",
        "  data = { title: 'parent' };",
        "  read() { const {title} = this.data; return title; }",
        "}",
        "class ChildReader extends ParentReader { data = { title: 'own' }; }",
        "export const childValue = new ChildReader().read();",
        "class NestedParent {",
        "  data = { outer: { title: 'parent' } };",
        "  read() { const {outer: {title}} = this.data; return title; }",
        "}",
        "class NestedChild extends NestedParent { constructor() { super(); const src = this.data; src.outer = { title: 'own' }; } }",
        "export const nestedChildValue = new NestedChild().read();",
        "class AssignedParent {",
        "  data = { outer: { title: 'parent' } };",
        "  read() { const {outer: {title}} = this.data; return title; }",
        "}",
        "class AssignedChild extends AssignedParent { constructor() { super(); Object.assign(this.data, {outer: {title: 'own'}}); } }",
        "export const assignedChildValue = new AssignedChild().read();",
        "class ReflectedParent {",
        "  data = { outer: { title: 'parent' } };",
        "  read() { const {outer: {title}} = this.data; return title; }",
        "}",
        "class ReflectedChild extends ReflectedParent { constructor() { super(); Reflect.set(this.data, 'outer', {title: 'own'}); } }",
        "export const reflectedChildValue = new ReflectedChild().read();",
        "class SiblingParent {",
        "  data = { outer: { title: 'parent' } };",
        "  read() { const {outer: {title}} = this.data; return title; }",
        "}",
        "class SiblingChild extends SiblingParent { constructor() { super(); Object.assign(this.data, {other: 1}); Reflect.set(this.data, 'another', 2); } }",
        "export const siblingChildValue = new SiblingChild().read();",
        "export class DescriptorReader extends Base {",
        "  read() {",
        "    Object.defineProperty(this.data, 'title', {__proto__: {get() { throw Error('unread'); }}});",
        "    const {title, meta} = this.data;",
        "    return [title, meta];",
        "  }",
        "}"
      ].join("\n"),
      "src/cast.mts": [
        "class CastReader { data = {title: 'first'}; read() { const {title} = this.data; return title; } }",
        "class TypedReader { data = {title: 'first'}; read() { const {title} = this.data; return title; } }",
        "class ConditionalReader { data = {title: 'first'}; read() { const {title} = this.data; return title; } }",
        "const {read: cast} = CastReader.prototype as unknown as {read: () => string};",
        "const prototype: {read: () => string} = TypedReader.prototype;",
        "const {read: typed} = prototype;",
        "const {read: conditional} = true ? ConditionalReader.prototype : CastReader.prototype;",
        "export const values = [cast, typed, conditional].map(read => ({data: {title: 'second'}, read}).read());"
      ].join("\n"),
      "src/decorated.mts": [
        "function changeField() { return () => ({title: 'replacement'}); }",
        "function changeMethod(method: () => string) { return () => method.call({data: {title: 'replacement'}}); }",
        "function changeClass<T extends new () => {data: {title: string}}>(base: T) {",
        "  return class extends base { data = {title: 'replacement'}; };",
        "}",
        "export class DecoratedField { @changeField data = {title: 'first'}; read() { const {title} = this.data; return title; } }",
        "export class DecoratedMethod { data = {title: 'first'}; @changeMethod read() { const {title} = this.data; return title; } }",
        "@changeClass export class DecoratedClass { data = {title: 'first'}; read() { const {title} = this.data; return title; } }",
        "class DecoratedChildParent { data = {title: 'first'}; read() { const {title} = this.data; return title; } }",
        "@changeClass class DecoratedChild extends DecoratedChildParent {}",
        "export const decoratedChild = new DecoratedChild().read();",
        "export class UndecoratedControl { data = {title: 'first'}; read() { const {title} = this.data; return title; } }"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const fieldsFor = (caller: string) => graph.edges.filter(edge =>
      edge.relation === "references" && names.get(edge.source) === caller &&
        (names.get(edge.target)?.startsWith("Base.data.") || names.get(edge.target)?.startsWith("Base.data["))
    ).map(edge => names.get(edge.target));
    expect(fieldsFor("Reader.read").sort()).toEqual([
      "Base.data.meta", "Base.data.meta.count", "Base.data.title", 'Base.data["3"]'
    ]);
    expect(fieldsFor("Reader.grouped").sort()).toEqual(["Base.data.meta", "Base.data.meta.count", "Base.data.title"]);
    expect(fieldsFor("Reader.precedingDefault")).toEqual([]);
    expect(fieldsFor("Reader.precedingComputed")).toEqual([]);
    expect(fieldsFor("Reader.defaultObject")).toEqual(["Base.data.meta"]);
    expect(fieldsFor("Reader.computed")).toEqual([]);
    expect(fieldsFor("ReplacingReader.read")).toEqual([]);
    expect(fieldsFor("BorrowedReader.read")).toEqual([]);
    expect(fieldsFor("StoredReader.read")).toEqual([]);
    expect(fieldsFor("ExtractedReader.read")).toEqual([]);
    expect(fieldsFor("AssignedReader.read")).toEqual([]);
    expect(fieldsFor("NestedExtractionReader.read")).toEqual([]);
    expect(graph.edges.some(edge => edge.relation === "references" &&
      names.get(edge.source) === "ParentReader.read" && names.get(edge.target) === "ParentReader.data.title")).toBe(false);
    expect(graph.edges.some(edge => edge.relation === "references" &&
      names.get(edge.source) === "NestedParent.read" && names.get(edge.target) === "NestedParent.data.outer.title")).toBe(false);
    const readsOwnField = (reader: string, path: string) => graph.edges.some(edge =>
      edge.relation === "references" && names.get(edge.source) === reader + ".read" &&
      names.get(edge.target) === reader + ".data." + path);
    expect(readsOwnField("AssignedParent", "outer.title")).toBe(false);
    expect(readsOwnField("ReflectedParent", "outer.title")).toBe(false);
    expect(readsOwnField("SiblingParent", "outer.title")).toBe(true);
    for (const reader of ["DecoratedField", "DecoratedMethod", "DecoratedClass", "DecoratedChildParent"]) {
      expect(graph.entities.some(entity => entity.name === reader + ".read")).toBe(true);
      expect(readsOwnField(reader, "title")).toBe(false);
    }
    expect(readsOwnField("UndecoratedControl", "title")).toBe(true);
    for (const reader of ["CastReader", "TypedReader", "ConditionalReader"]) {
      expect(graph.entities.some(entity => entity.name === reader + ".read")).toBe(true);
      expect(graph.edges.some(edge => edge.relation === "references" &&
        names.get(edge.source) === reader + ".read" && names.get(edge.target) === reader + ".data.title")).toBe(false);
    }
    expect(fieldsFor("DescriptorReader.read")).toEqual([]);
  });

  it("links properties added to a literal record in a proven constructor sequence", () => {
    const path = "src/packet.mjs";
    const root = repository({
      [path]: [
        "class Packet { constructor() { this.state = { existing: 1 }; } }",
        "class Choice extends Packet {",
        "  constructor() { super(), this.state['mode'] = 'selected', this.state.count = 2; }",
        "  read() { return [this.state.mode, this.state.count, this.state.existing]; }",
        "}",
        "class Derived extends Choice { readMode() { return this.state.mode; } }",
        "class Own {",
        "  constructor() { this.state = {}, this.state.enabled = true; }",
        "  read() { return this.state.enabled; }",
        "}",
        "class Conditional extends Packet {",
        "  constructor(flag) { super(); if (flag) this.state.mode = 'maybe'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class Duplicate extends Choice {",
        "  constructor() { super(); this.state.mode = 'other'; }",
        "  readDuplicate() { return this.state.mode; }",
        "}",
        "class EarlyReturn extends Packet {",
        "  constructor(flag) { super(); if (flag) return; this.state.mode = 'later'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class WrongOrder {",
        "  constructor() { this.state.enabled = true; this.state = {}; }",
        "  read() { return this.state.enabled; }",
        "}",
        "class Replaced extends Packet {",
        "  constructor() { super(); this.state.mode = 'later'; }",
        "  read(state) { this.state = state; return this.state.mode; }",
        "}",
        "class ReturningBase { constructor() { this.state = {}; return externalReceiver(); } }",
        "class ReturningDerived extends ReturningBase {",
        "  constructor() { super(); this.state.mode = 'unexpected receiver'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class EarlyField extends Packet {",
        "  initial = this.state.mode;",
        "  constructor() { super(); this.state.mode = 'after field'; }",
        "}",
        "class EarlyDispatch extends Packet {",
        "  constructor() { super(); this.read(); this.state.mode = 'after read'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class ParentDispatch {",
        "  constructor() { this.state = {}; this.read(); }",
        "}",
        "class ChildDispatch extends ParentDispatch {",
        "  constructor() { super(); this.state.mode = 'after super'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class Deleted extends Packet {",
        "  constructor() { super(); this.state.mode = 'deleted'; Reflect.deleteProperty(this.state, 'mode'); }",
        "  read() { return this.state.mode; }",
        "}",
        "class Aliased extends Packet {",
        "  constructor() { super(); const state = this.state; this.state.mode = 'first'; state.mode = 'second'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class ForeignBase { constructor() { return externalReceiver(); } }",
        "class LiteralOwner extends ForeignBase {",
        "  constructor() { super(); this.state = {}; this.state.mode = 'foreign'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class AccessorBase { get state() { return {}; } set state(value) {} }",
        "class AccessorOwner extends AccessorBase {",
        "  constructor() { super(); this.state = {}; this.state.mode = 'transient'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class Escaped extends Packet {",
        "  constructor(flag) { super(); const state = this.state; this.state.mode = 'later';",
        "    mutate(flag ? { state } : {}); }",
        "  read() { return this.state.mode; }",
        "}",
        "class Tagged extends Packet {",
        "  constructor() { super(); this.state.mode = 'later'; mutationTag`value: ${this.state}`; }",
        "  read() { return this.state.mode; }",
        "}",
        "class WrappedDispatch extends Packet {",
        "  constructor() { super(); const early = () => this.read(); early(); this.state.mode = 'later'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class GetterDispatch extends Packet {",
        "  get current() { return this.read(); }",
        "  constructor() { super(); const early = this.current; this.state.mode = 'later'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class DispatchInAssignment extends Packet {",
        "  constructor() { super(); this.state.mode = this.read() ?? 'later'; }",
        "  read() { return this.state.mode; }",
        "}",
        "class CapturedDispatch extends Packet {",
        "  constructor() { super(); const self = this; run(); this.state.mode = 'later';",
        "    function run() { self.read(); } }",
        "  read() { return this.state.mode; }",
        "}",
        "class CapturedDelete extends Packet {",
        "  constructor() { super(); const state = this.state; this.state.mode = 'later';",
        "    function clear() { delete state.mode; } clear(); }",
        "  read() { return this.state.mode; }",
        "}",
        "class StaticAccessor {",
        "  static get state() { return {}; }",
        "  constructor() { this.state = {}; this.state.mode = 'instance'; }",
        "  read() { function foreign() { delete this.state.mode; } return this.state.mode; }",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const targets = (caller: string) => new Set(graph.edges.filter(edge =>
      edge.relation === "references" && names.get(edge.source) === caller).map(edge => names.get(edge.target)));
    expect([...targets("Choice.read")]).toEqual(expect.arrayContaining([
      "Choice.state.mode", "Choice.state.count", "Packet.state.existing"
    ]));
    expect(targets("Derived.readMode").has("Choice.state.mode")).toBe(true);
    expect(targets("Own.read").has("Own.state.enabled")).toBe(true);
    expect(targets("StaticAccessor.read").has("StaticAccessor.state.mode")).toBe(true);
    for (const [caller, property] of [
      ["Conditional.read", "Conditional.state.mode"],
      ["Duplicate.readDuplicate", "Choice.state.mode"],
      ["Duplicate.readDuplicate", "Duplicate.state.mode"],
      ["EarlyReturn.read", "EarlyReturn.state.mode"],
      ["WrongOrder.read", "WrongOrder.state.enabled"],
      ["Replaced.read", "Replaced.state.mode"],
      ["ReturningDerived.read", "ReturningDerived.state.mode"],
      ["EarlyField.initial", "EarlyField.state.mode"],
      ["EarlyDispatch.read", "EarlyDispatch.state.mode"],
      ["ChildDispatch.read", "ChildDispatch.state.mode"],
      ["Deleted.read", "Deleted.state.mode"],
      ["Aliased.read", "Aliased.state.mode"],
      ["LiteralOwner.read", "LiteralOwner.state.mode"],
      ["AccessorOwner.read", "AccessorOwner.state.mode"],
      ["Escaped.read", "Escaped.state.mode"],
      ["Tagged.read", "Tagged.state.mode"],
      ["WrappedDispatch.read", "WrappedDispatch.state.mode"],
      ["GetterDispatch.read", "GetterDispatch.state.mode"],
      ["DispatchInAssignment.read", "DispatchInAssignment.state.mode"],
      ["CapturedDispatch.read", "CapturedDispatch.state.mode"],
      ["CapturedDelete.read", "CapturedDelete.state.mode"]
    ] as const) expect(targets(caller).has(property), `${caller} must not resolve to ${property}`).toBe(false);
  });

  it("indexes constructor parameter properties and conditionally initialized fields", () => {
    const root = repository({
      "src/reader.ts": [
        "class Store { readonly values = [1, 2]; }",
        "export class Reader {",
        "  constructor(private readonly source: string, private readonly store: Store, ready: boolean) {",
        "    ready && (this.status = this.phase = 1);",
        "    ready ? (this.error = null) : (this.error = new Error('offline'));",
        "    if (ready) { this.session = 'ready'; } else { this.session = 'idle'; }",
        "  }",
        "  read() { return [this.source, this.status, this.phase, this.error, this.session]; }",
        "  size() { return this.store.values.length; }",
        "}",
        "export function readStore(store: Store) { return store.values.filter(value => value > 0); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const referenced = graph.edges.filter((edge) => names.get(edge.source) === "Reader.read" && edge.relation === "references")
      .map((edge) => names.get(edge.target));
    expect(referenced).toEqual(expect.arrayContaining([
      "Reader.source", "Reader.status", "Reader.phase", "Reader.error", "Reader.session"
    ]));
    const referencesFrom = (source: string) => graph.edges
      .filter((edge) => names.get(edge.source) === source && edge.relation === "references")
      .map((edge) => names.get(edge.target));
    expect(referencesFrom("Reader.size")).toEqual(expect.arrayContaining([
      "Reader.store", "Store.values", "runtime:ecmascript"
    ]));
    expect(referencesFrom("readStore")).toContain("Store.values");
  });

  it("follows explicit JSX callbacks into local and imported components", () => {
    const root = repository({
      "src/widget.tsx": [
        "export function Widget({label}: {label: () => string}) {",
        "  return <span>{label()}</span>;",
        "}"
      ].join("\n"),
      "src/view.tsx": [
        "import {useTranslations} from 'next-intl';",
        "import {Widget} from './widget.js';",
        "const override = () => 'override';",
        "const supplied = () => 'supplied';",
        "function Panel({render: show}: {render: () => string}) { return <i>{show()}</i>; }",
        "const Overwritten = ({render}: {render: () => string}) => <span>{render()}</span>;",
        "function Changed(props: {render: () => string}) {",
        "  const ref = props; ref.render = override;",
        "  return <p>{props.render()}</p>;",
        "}",
        "export function View(props: Record<string, unknown>) {",
        "  const t = useTranslations('demo');",
        "  return <><Panel {...props} render={t}></Panel><Widget label={supplied} />",
        "    <Overwritten render={supplied} {...props} /><Changed render={supplied} /></>;",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const callees = (name: string) => graph.edges.filter((edge) => names.get(edge.source) === name &&
      ["calls", "may_call"].includes(edge.relation)).map((edge) => names.get(edge.target));
    expect(callees("Panel")).toContain("next-intl");
    expect(callees("Widget")).toContain("supplied");
    expect(callees("Overwritten")).not.toContain("supplied");
    expect(callees("Changed")).not.toContain("supplied");
  });

  it("traces members returned by a workspace factory through namespace imports", () => {
    const root = repository({
      "src/factory.ts": [
        "export function open(): { read: () => string } {",
        "  function read() { return 'result'; }",
        "  return {read};",
        "}"
      ].join("\n"),
      "src/read.ts": [
        "import * as registry from './factory.js';",
        "const store = registry.open();",
        "export function execute() { return store.read(); }",
        "export function unknown(registry: any) { return registry.open().read(); }"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:test"]);
    const { graph } = index;
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const callees = (name: string) => graph.edges.filter((edge) => names.get(edge.source) === name &&
      ["calls", "may_call"].includes(edge.relation)).map((edge) => names.get(edge.target));
    expect(callees("execute")).toEqual(expect.arrayContaining([expect.stringMatching(/^read@/u)]));
    expect(callees("unknown")).not.toEqual(expect.arrayContaining([expect.stringMatching(/^read@/u)]));
    const scopedIndex = { ...index, graph: { ...graph, edges: graph.edges.filter(edge =>
      !(names.get(edge.source) === "execute" && names.get(edge.target)?.startsWith("read@") &&
        ["calls","may_call"].includes(edge.relation))) } };
    const locate = "src/read.ts#execute";
    const fast = diagnoseFiles(scopedIndex,locate,undefined,undefined,undefined,false,"sites").impact?.siteAnalysis;
    expect(fast?.sites).toEqual(expect.arrayContaining([
      expect.objectContaining({path:"src/read.ts",line:3,kind:"call"})
    ]));
    const deep = diagnoseFiles(scopedIndex,locate,undefined,undefined,undefined,false,"deep").impact?.siteAnalysis;
    expect(deep).toMatchObject({closedWorld:false,sourceFilesOpened:["src/read.ts","src/factory.ts"]});
    expect(deep?.sites).toEqual(expect.arrayContaining([
      expect.objectContaining({path:"src/read.ts",line:3,reason:"candidate_from_scoped_analysis",
        targets:[expect.objectContaining({path:"src/factory.ts",evidence:"scoped_candidate"})]})
    ]));
    expect(deep?.sites.some(site => site.path === "src/read.ts" && site.line === 4)).toBe(false);
  });

  it("links finite conditional receivers held in a const without widening an open typed parameter", () => {
    const root = repository({
      "tsconfig.json": JSON.stringify({compilerOptions:{baseUrl:".",paths:{"@src/*":["src/*"]}}}),
      "src/handlers.ts": [
        "export class First { run() { return 1; } }",
        "export class Second { run() { return 2; } }"
      ].join("\n"),
      "src/entry.ts": [
        "import {First,Second} from '@src/handlers';",
        "export function finite(flag: boolean) { const choice = flag ? new First() : new Second(); return choice.run(); }",
        "export function open(choice: First | Second) { return choice.run(); }"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root,["node:test"]);
    const names = new Map(graph.entities.map(entity => [entity.id,entity.name]));
    const targets = (owner: string) => graph.edges.filter(edge => names.get(edge.source) === owner &&
        edge.relation === "may_call").map(edge => names.get(edge.target));
    expect(targets("finite")).toEqual(expect.arrayContaining(["First.run","Second.run"]));
    expect(targets("open")).not.toEqual(expect.arrayContaining(["First.run","Second.run"]));
  });

  it("pages unresolved source locations within one selected symbol", () => {
    const root = repository({
      "src/handler.ts": [
        "export function run(input: any) {",
        ...Array.from({ length: 105 }, (_, index) => `  input.method${index}();`),
        "}"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:test"]);
    const locator = "src/handler.ts#run";
    const first = diagnoseFiles(index,locator,undefined,undefined,undefined,false,"sites").impact?.siteAnalysis;
    expect(first).toMatchObject({siteOffset:0,nextSiteOffset:96,withheldSites:9});
    expect(first?.sites).toHaveLength(96);
    const next = diagnoseFiles(index,locator,undefined,undefined,undefined,false,"sites",[],first?.nextSiteOffset ?? 0)
      .impact?.siteAnalysis;
    expect(next).toMatchObject({siteOffset:96,nextSiteOffset:null,withheldSites:0});
    expect(next?.sites.map(site => site.line)).toEqual([98,99,100,101,102,103,104,105,106]);
  });

  it("distinguishes compiler syntax and missing imports from unproven dispatch in file inspection", () => {
    const root = repository({
      "src/broken.ts": "export const test = ;\n",
      "src/use.ts": "import {load} from './missing';\nexport const run = () => load();\n"
    });
    const index = new AtlasEngine().index(root,["node:test"]);
    const inspect = (path: string) => diagnoseFiles(index,path,undefined,undefined,undefined,false,"deep").impact?.siteAnalysis;
    expect(inspect("src/broken.ts")?.sites).toContainEqual(expect.objectContaining({
      line:1,reason:"typescript_syntax_error",diagnosticCode:1109
    }));
    expect(inspect("src/use.ts")?.sites).toContainEqual(expect.objectContaining({
      line:1,reason:"workspace_import_not_resolved_by_compiler"
    }));
  });

  it("tracks JavaScript fields initialized by explicit writes in class methods", () => {
    const root = repository({
      "src/parser.mjs": [
        "class State { constructor() { this.position = 0; } }",
        "export class Parser extends State {",
        "  load(value) {",
        "    this.buffer = value;",
        "    this.position = 1;",
        "    function elsewhere() { this.detached = 'external'; }",
        "    elsewhere.call({});",
        "  }",
        "  current() { return this.buffer?.[this.position]; }",
        "  detachedValue() { return this.detached; }",
        "  static buffer = 'separate';",
        "}",
        "export class Lexer {",
        "  constructor() { const initial = (this.offset = 1); this.begin(initial); }",
        "  begin(offset) { this.snapshot = { offset }; }",
        "  read() { return [this.offset, this.snapshot]; }",
        "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const entities = new Map(graph.entities.map(entity => [entity.id, entity]));
    const from = (source: string) => graph.edges.filter(edge => edge.relation === "references" &&
      entities.get(edge.source)?.name === source).map(edge => entities.get(edge.target));
    expect(from("Lexer.read").map(entity => entity?.name)).toEqual(expect.arrayContaining(["Lexer.offset", "Lexer.snapshot"]));
    expect(from("Parser.current").map(entity => entity?.name)).toContain("State.position");
    for (const name of ["Parser.position", "Parser.detached"]) {
      expect(graph.entities.some(entity => entity.name === name)).toBe(false);
    }
    const inferred = graph.entities.find(entity => entity.name === "Lexer.snapshot");
    expect(inferred?.attributes.inferredClassField).toBe(true);
    expect(graph.edges.some(edge => edge.target === inferred?.id && edge.evidence.some(v => v.confidence === "may"))).toBe(true);
  });

  it("preserves the type of values returned by a React context", () => {
    const root = repository({
      "src/context.tsx": [
        "import React, {useContext} from 'react';",
        "const rows = React.createContext<readonly string[]>([]);",
        "export const read = () => useContext(rows).filter(value => value.length > 0);",
        "export const other = (useContext: any) => useContext(rows).filter(Boolean);"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["browser:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const builtinCalls = graph.edges.filter((edge) => names.get(edge.target) === "runtime:ecmascript" &&
      ["calls", "may_call"].includes(edge.relation));
    expect(builtinCalls.some((edge) => names.get(edge.source) === "read")).toBe(true);
    expect(builtinCalls.some((edge) => names.get(edge.source) === "other")).toBe(false);
  });

  it("binds returned object methods through a proven local instance and an imported factory", () => {
    const root = repository({
      "src/factory.ts": [
        "export function open(): { read(): string } {",
        "  return { read() { return 'known'; } };",
        "}"
      ].join("\n"),
      "src/service.ts": [
        "import * as factory from './factory.js';",
        "class Builder {",
        "  state = 0;",
        "  open() { return factory.open(); }",
        "}",
        "const builder = new Builder();",
        "builder.state = 1;",
        "const store = builder.open();",
        "export function read() { return store.read(); }",
        "const replaced = factory.open();",
        "const alias = replaced;",
        "alias.read = () => 'other';",
        "export function replacedRead() { return replaced.read(); }",
        "class Other { open() { return factory.open(); } }",
        "Object.assign(Other.prototype, {open: () => ({read: () => 'replacement'})});",
        "const other = new Other();",
        "export function changedPrototype() { return other.open().read(); }",
        "function makeBuilder() { const fresh = new Builder(); fresh.state = 1; return fresh; }",
        "const fromHelper = makeBuilder();",
        "const fromHelperStore = fromHelper.open();",
        "export function readThroughHelper() { return fromHelperStore.read(); }",
        "class Aliased { open() { return factory.open(); } }",
        "const Alias = Aliased;",
        "Alias.prototype.open = () => ({ read: () => 'replacement' });",
        "const viaAlias = new Aliased();",
        "export function changedAliasPrototype() { return viaAlias.open().read(); }",
        "class ReplacedConstructor {",
        "  constructor() { return { open: () => ({ read: () => 'replacement' }) }; }",
        "  open() { return factory.open(); }",
        "}",
        "const viaCtor = new ReplacedConstructor();",
        "export function replacedConstructor() { return viaCtor.open().read(); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const entities = new Map(graph.entities.map(entity => [entity.id, entity]));
    const reachesOriginalMethod = (source: string) => graph.edges.some(edge => {
      const from = entities.get(edge.source);
      const to = entities.get(edge.target);
      return from?.name === source && to?.attributes.path === "src/factory.ts" &&
        /^read@/u.test(to.name) && (edge.relation === "may_call" || edge.relation === "calls");
    });
    expect(reachesOriginalMethod("read")).toBe(true);
    expect(reachesOriginalMethod("readThroughHelper")).toBe(true);
    expect(reachesOriginalMethod("replacedRead")).toBe(false);
    expect(reachesOriginalMethod("changedPrototype")).toBe(false);
    expect(reachesOriginalMethod("changedAliasPrototype")).toBe(false);
    expect(reachesOriginalMethod("replacedConstructor")).toBe(false);
  });

  it("finds invocation targets through standard Function call, apply and bound results", () => {
    const root = repository({
      "src/adapters.ts": [
        "const target = (text: string) => text.length;",
        "export const use = () => target.call(undefined, 'demo');",
        "export const apply = () => target.apply(undefined, ['demo']);",
        "export const own = (obj: object) => Object.prototype.hasOwnProperty.call(obj, 'demo');",
        "export const bind = () => target.bind(undefined, 'demo');",
        "const saved = target.bind(undefined, 'demo');",
        "export const bound = () => saved();",
        "export const immediate = () => target.bind(undefined, 'demo')();",
        "export const supplied = (callback: typeof target) => callback.call(undefined, 'demo');",
        "const callSource = (text: string) => text.length;",
        "const wrapper = Object.assign(callSource, {call: () => 'custom'});",
        "export const custom = () => wrapper.call();",
        "const different = (text: string) => text.length;",
        "const customBind = Object.assign(different, {bind: () => () => 7});",
        "const customBound = customBind.bind();",
        "export const customResult = () => customBound();",
        "function captured() { return 'captured'; }",
        "const service = { query: captured };",
        "const savedQuery = service.query.bind(service);",
        "service.query = function replacement() { return 'replacement'; };",
        "export const afterReplacement = () => savedQuery();"
      ].join("\n"),
      "src/overridden.ts": [
        "function overriddenTarget(value: number) { return value; }",
        "Function.prototype.bind = function replacement() { return () => 0; } as typeof Function.prototype.bind;",
        "const boundToReplacement = overriddenTarget.bind(null, 2);",
        "export function usesReplacement() { return boundToReplacement(); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const calls = (from: string, to: string) => graph.edges.filter((edge) =>
      names.get(edge.source) === from && names.get(edge.target) === to && edge.relation === "may_call");
    expect(calls("use", "target")).toHaveLength(1);
    expect(calls("apply", "target")).toHaveLength(1);
    expect(calls("own", "runtime:ecmascript")).toHaveLength(1);
    expect(calls("bind", "target")).toHaveLength(0);
    expect(calls("bound", "target")).toHaveLength(1);
    expect(calls("immediate", "target")).toHaveLength(1);
    expect(calls("supplied", "target")).toHaveLength(0);
    expect(calls("custom", "callSource")).toHaveLength(0);
    expect(calls("customResult", "different")).toHaveLength(0);
    expect(calls("afterReplacement", "captured")).toHaveLength(1);
    expect(calls("usesReplacement", "overriddenTarget")).toHaveLength(0);
  });

  it("attributes built-in calls in deliberately selected Jest environments", () => {
    // Keep the suite pragma inside the fixture from selecting an environment for Vitest itself.
    const environmentTag = "@" + "jest-environment";
    const header = `/**\n * ${environmentTag} jsdom\n */\n`;
    const suite = [
      "jest.fn();",
      "expect(1).not.toBe(2);",
      "it('runs', () => {});",
      "expect(1).toBeInTheDocument();",
      "jest.requireActual('./other').run();",
      "function shadow(expect: any) { expect(1).toBe(1); }"
    ].join("\n");
    const files = {
      "suite/manual.ts": header + suite,
      "suite/plain.ts": suite,
      "suite/late.ts": "export {};\n" + header + suite,
      "suite/competing.ts": header + "import 'vitest';\n" + suite,
      "suite/ignored.ts": header + suite,
      "outside/suite.ts": header + suite,
      "suite/shadow.ts": header + "const jest = {fn() {}};\n" + suite,
      "suite/custom.ts": `/** ${environmentTag} other */\n` + suite,
      "suite/ambiguous.ts": `/**\n * ${environmentTag} node\n * ${environmentTag} jsdom\n */\n` + suite
    };
    const sites = (injectGlobals: boolean) => {
      const root = repository({
        ...files,
        "jest.config.json": JSON.stringify({
          roots: ["<rootDir>/suite"], testMatch: ["**/*.test.ts"],
          testPathIgnorePatterns: ["suite/ignored"], injectGlobals
        })
      });
      const {graph} = new AtlasEngine().index(root, ["node:development"]);
      const target = graph.entities.find(entity => entity.kind === "external_service" && entity.name === "jest")?.id;
      return graph.edges.filter(edge => edge.target === target && edge.relation === "may_call")
        .flatMap(edge => edge.evidence.map(e => [e.location?.path, e.location?.startLine, e.location?.startColumn, edge.condition]));
    };
    const edges = sites(true);
    expect(new Set(edges.map(site => site[0]))).toEqual(new Set(["suite/manual.ts"]));
    expect(edges.map(site => site[1])).toEqual(expect.arrayContaining([4, 5, 6, 7, 8]));
    expect(edges.filter(site => site[1] === 5)).toHaveLength(2);
    // The inner Jest calls remain visible. The extension matcher and arbitrary result method stay open.
    for (const line of [7, 8]) expect(edges.filter(site => site[1] === line)).toHaveLength(1);
    expect(edges.some(site => site[1] === 9)).toBe(false);
    expect(edges.every(site => site[3] === "executed by Jest with globals enabled")).toBe(true);
    expect(sites(false)).toEqual([]);
  });

  it("links parameterized registrations to the runner only when its binding is proven", () => {
    const root = repository({
      "package.json": "{}",
      "jest.config.json": JSON.stringify({testMatch: ["**/jest-*.test.ts"]}),
      "jest-registered.test.ts": [
        "it.each([1])('x', () => {});",
        "describe.only.each([1])('x', () => {});",
        "test.each`value\n ${1}`('x', () => {});",
        "function other(it: any) { it.each([1])('x', () => {}); }",
        "test.concurrent.only.each([1])('x', () => {});",
        "fit.each([1])('x', () => {});"
      ].join("\n"),
      "jest-modified.test.ts": [
        "globalThis.it.each = () => () => {};",
        "it.each([1])('x', () => {});"
      ].join("\n"),
      "other.ts": "it.each([1])('x', () => {});",
      "imported.ts": [
        "import {test as check} from '@jest/globals';",
        "import * as suite from 'vitest';",
        "check.each([1])('x', () => {});",
        "suite.test.skip.each([1])('x', () => {});",
        "check.each = (() => () => {}) as any;",
        "(check.each)([1])('x', () => {});",
        "suite.test.for([1])('x', () => {});",
        "suite.suite.for([1])('x', () => {});"
      ].join("\n"),
      "jest-aliased.test.ts": "const alias = it; alias.each = replacement;\nit.each([1])('x', () => {});",
      "fake-suite.ts": "import * as suite from 'vitest'; const {test: alias} = suite; alias.each = replacement;\n" +
        "suite.test.each([1])('x', () => {});",
      "mocked-suite.ts": "import {test, vi} from 'vitest'; vi.mock('vitest', factory);\ntest.each([1])('x', () => {});",
      "rewritten-export.ts": "import {test as primary, test as altered} from 'vitest'; altered.each = replacement;\n" +
        "primary.each([1])('x', () => {});",
      "separate.ts": "import {test as check} from '@jest/globals';\ncheck.each([1])('x', () => {});"
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const targets = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const edges = (path: string, line: number, name: string) => graph.edges
      .filter(edge => edge.relation === "may_call" && targets.get(edge.target) === name)
      .flatMap(edge => edge.evidence.filter(value => value.location?.path === path && value.location.startLine === line));
    expect(edges("jest-registered.test.ts", 1, "jest")).toHaveLength(2);
    expect(edges("jest-registered.test.ts", 2, "jest")).toHaveLength(2);
    expect(edges("jest-registered.test.ts", 3, "jest")).toHaveLength(1);
    expect(edges("jest-registered.test.ts", 5, "jest")).toHaveLength(0);
    expect(edges("jest-registered.test.ts", 6, "jest")).toHaveLength(2);
    expect(edges("jest-registered.test.ts", 7, "jest")).toHaveLength(2);
    expect(edges("jest-modified.test.ts", 2, "jest")).toHaveLength(0);
    expect(edges("other.ts", 1, "jest")).toHaveLength(0);
    expect(edges("imported.ts", 4, "vitest")).toHaveLength(2);
    expect(edges("imported.ts", 6, "@jest/globals")).toHaveLength(0);
    expect(edges("imported.ts", 7, "vitest")).toHaveLength(2);
    expect(edges("imported.ts", 8, "vitest")).toHaveLength(2);
    const outer = (path: string, line: number, name: string) =>
      edges(path, line, name).filter(edge => (edge.location?.endColumn ?? 0) > 24);
    expect(outer("jest-aliased.test.ts", 2, "jest")).toHaveLength(0);
    expect(outer("fake-suite.ts", 2, "vitest")).toHaveLength(0);
    expect(outer("mocked-suite.ts", 2, "vitest")).toHaveLength(0);
    expect(outer("rewritten-export.ts", 2, "vitest")).toHaveLength(0);
    expect(edges("separate.ts", 2, "@jest/globals")).toHaveLength(2);
  });

  it("attributes only built-in assertions from an imported Vitest expect to the runner", () => {
    const root = repository({
      "suite.ts": [
        "import {expect as check} from 'vitest'; import * as runner from 'vitest';",
        "check(1).toBe(1);",
        "const verify = check; verify([1]).not.toContain(2);",
        "runner.expect(Promise.resolve(1)).resolves.not.toBeNull();",
        "check(Promise.reject(1)).rejects.toEqual(1);",
        "check(true).toSatisfy(Boolean);",
        "check(1).customMatcher();",
        "function local(check: any) { check(1).toBe(1); }",
        "check(1).customChain.toBe(1);",
        "check.extend({ customMatcher() {} });"
      ].join("\n"),
      "setup.ts": "import {expect as check} from 'vitest'; check.extend({toBe() {}});",
      "affected.ts": "import './setup'; import {expect} from 'vitest';\nexpect(1).toBe(1);",
      "mocked.ts": "import {expect,vi} from 'vitest'; vi.mock('vitest', factory);\nexpect(1).toBe(1);",
      "other.ts": "export const expect = (n: unknown) => ({toBe(value: unknown){}});",
      "lookalike.ts": "import {expect} from './other';\nexpect(1).toBe(1);"
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const runner = graph.entities.find(e => e.kind === "external_service" && e.name === "vitest")!;
    const witnesses = graph.edges.filter(edge => edge.target === runner.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence).filter(item => item.detail?.includes("statically traced package binding"));
    expect(witnesses.every(item => item.confidence === "may")).toBe(true);
    expect(witnesses.map(item => [item.location?.path, item.location?.startLine]).sort()).toEqual(
      [2,3,4,5,6].map(line => ["suite.ts", line]));
  });

  it("traces immutable providers through project aliases without mixing factory invocations", () => {
    const root = repository({
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@example/api": ["./lib/api.ts"] } } }),
      "lib/api.ts": [
        "export interface Channel { send(): void }",
        "export function wrap(channel: Channel): { box: { channel: Channel } } {",
        "  return Object.freeze({box: Object.freeze({channel})});",
        "}",
        "export function make(): Channel {",
        "  const channel: Channel = Object.freeze({ send() {} });",
        "  return channel;",
        "}"
      ].join("\n"),
      "app.ts": [
        "import {wrap, make, type Channel} from '@example/api';",
        "function alternative() {}",
        "const first = wrap(make());",
        "const second = wrap(Object.freeze({send: alternative}));",
        "first.box.channel.send();",
        "second.box.channel.send();",
        "const mutable: Channel = {send: alternative};",
        "const third = wrap(mutable);",
        "mutable.send = () => {};",
        "third.box.channel.send();",
        "export function unknown(c: Channel) { c.send(); }",
        "export function shadow(Object: any) { const x = wrap(Object.freeze({send: alternative})); x.box.channel.send(); }",
        "function secondary() {}",
        "function choose(flag: boolean): Channel { return {send: flag ? alternative : secondary}; }",
        "const a = choose(true); const b = choose(false);",
        "a.send();",
        "b.send();"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(index.graph.entities.map(e => [e.id, e.name]));
    const calls = (line: number) => index.graph.edges.filter(e =>
      ["calls", "may_call"].includes(e.relation) && e.evidence.some(v =>
        v.location?.path === "app.ts" && v.location.startLine === line)).map(e => names.get(e.target));
    expect(calls(5)).toEqual([expect.stringMatching(/^send@/)]);
    expect(calls(6)).toEqual(["alternative"]);
    expect(calls(10)).toEqual([]);
    expect(calls(11)).toEqual([]);
    expect(calls(12)).not.toContain("alternative");
    expect(calls(16)).toEqual(["alternative"]);
    expect(calls(17)).toEqual(["secondary"]);
    expect(index.graph.edges.some(e => names.get(e.source) === "make" &&
      names.get(e.target)?.startsWith("send@") && e.relation === "references")).toBe(true);
    const usage = diagnoseFiles(index, "lib/api.ts#Channel.send").impact!.graphCoverage.typeMember;
    expect(usage?.dispatch).toMatchObject({siteProfilesWithCandidate: 4, siteProfilesWithoutCandidate: 3});
  });

  it("recognizes Jest manifest suffixes and stops on complex or conflicting configuration", () => {
    const manifest = (testRegex: string) => JSON.stringify({jest: {testRegex}});
    const tests = "it('one', () => expect(true).toBe(true));";
    const root = repository({
      "package.json": manifest("\\.spec\\.ts$"),
      "nested/enabled.spec.ts": tests,
      "nested/ignored.test.ts": tests
    });
    const engine = new AtlasEngine();
    const paths = () => {
      const {graph} = engine.index(root, ["node:development"]);
      const jest = graph.entities.find(e => e.kind === "external_service" && e.name === "jest");
      return [...new Set(graph.edges.filter(e => e.target === jest?.id && e.relation === "may_call")
        .flatMap(e => e.evidence.map(item => item.location?.path)))];
    };
    expect(paths()).toEqual(["nested/enabled.spec.ts"]);
    writeFileSync(path.join(root, "package.json"), manifest("(.+)+$"));
    expect(paths()).toEqual([]);
    writeFileSync(path.join(root, "package.json"), manifest("\\.spec\\.ts$"));
    writeFileSync(path.join(root, "jest.config.js"), "throw new Error('never execute');");
    expect(paths()).toEqual([]);
  });

  it("grounds otherwise unbound callback observations in the nearest exact executable body", () => {
    const input = [
      "export function invoke(fn:()=>number) { return fn(); }",
      "export function factory() { 'use strict'; return target; function target(){return 7;} }",
      "export function other(fn:()=>number) { return () => fn(); }",
      "export function guarded(fn:()=>number) { if(typeof window!=='undefined') fn(); }",
      "export function copy() { const call=(f:()=>number)=>f(); return call; }"
    ].join("\n");
    const root=repository({"impl.ts":input,"run.test.ts":"export const run=1;"});
    const index=new AtlasEngine().index(root,["node:development"]);
    const opts={testPath:"run.test.ts",profile:"node:development",runId:"local",
      callerPaths:["impl.ts"],targetPaths:["impl.ts"],output:path.join(path.dirname(root),"unused-atlas-trace.json")};
    const transformed=vitestTracePlugin(index,opts).transform(input,path.join(root,"impl.ts"))!.code;
    const code=ts.transpileModule(transformed,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
    const env:Record<string,{active:boolean;pairs:Map<string,TestTrace["calls"][number]>}>={};
    const run=new Function("globalThis","exports",code+"; return exports;")(env,{});
    const state=Object.values(env)[0]!;
    state.active=true;
    expect(run.invoke(run.factory())).toBe(7);
    const calls=[...state.pairs.values()];
    expect(calls).toMatchObject([{site:{startLine:1},target:{startLine:2},owner:{startLine:1}}]);
    const trace={...opts,generation:index.graph.snapshotId,calls};
    expect(bindTestTrace(index,trace)?.calls).toHaveLength(1);
    expect(checkTraceSyntax(index,trace)).toBe(true);
    const wrong={...calls[0]!,owner:calls[0]!.target};
    expect(checkTraceSyntax(index,{...trace,calls:[wrong]})).toBe(false);
    const line=input.split("\n")[2]!, col=line.indexOf("fn();")+1;
    const nested={...wrong,site:{path:"impl.ts",startLine:3,startColumn:col,endLine:3,endColumn:col+4},
      owner:{path:"impl.ts",startLine:3,startColumn:1,endLine:3,endColumn:line.length+1}};
    expect(checkTraceSyntax(index,{...trace,calls:[nested]})).toBe(false);
    const guarded=input.split("\n")[3]!, start=guarded.indexOf("fn();")+1;
    expect(checkTraceSyntax(index,{...trace,calls:[{...wrong,
      site:{path:"impl.ts",startLine:4,startColumn:start,endLine:4,endColumn:start+4},
      owner:{path:"impl.ts",startLine:4,startColumn:1,endLine:4,endColumn:guarded.length+1}}]})).toBe(false);
    expect(run.copy()(run.factory())).toBe(7);
    const copied = {...trace,calls:[...state.pairs.values()]};
    expect(bindTestTrace(index,copied)?.calls).toHaveLength(2);
    expect(checkTraceSyntax(index,copied)).toBe(true);
  });

  it("instruments only exact selected sources and binds function identity despite renames", () => {
    const input = [
      "'use strict';",
      "interface Sink { run(x: number): number }",
      "export class Handler { value = 7; run(x: number) { return this.value + x; } }",
      "export const pair = { run: (x:number) => x * 3 };",
      "export class Numeric { run(x: number) {return x;} 1() {} }",
      "export class BigKey { '1'() {} 1n() {} }",
      "export function setup(vi: {mock():void}) {vi.mock();}",
      "export function invoke(s?: Sink) { let n=0; const result=s?.run(++n); return [n,result]; }"
    ].join("\n");
    const root=repository({"impl.ts":input,"run.test.ts":"export const run=1;"});
    const index=new AtlasEngine().index(root,["node:development"]);
    const opts={testPath:"run.test.ts",profile:"node:development",runId:"local",
      callerPaths:["impl.ts"],targetPaths:["impl.ts"],output:path.join(path.dirname(root),"unused-atlas-trace.json")};
    expect(()=>vitestTracePlugin(index,{...opts,output:path.join(root,"src.json")})).toThrow();
    expect(()=>vitestTracePlugin(index,{...opts,output:process.execPath})).toThrow(/new trace/);
    const plugin=vitestTracePlugin(index,opts);
    const suite = plugin.transform("export const run=1;",path.join(root,"run.test.ts"))!.code;
    const hook = ts.transpileModule(suite,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
    const warnings: string[] = [];
    const invoke = (f: () => void) => f();
    new Function("globalThis","exports","require","console","process",hook)(
      {}, {}, () => ({beforeAll: invoke, afterAll: invoke}), {warn: (msg: string) => warnings.push(msg)}, {});
    expect(warnings).toEqual([expect.stringContaining("no_observations")]);
    expect(()=>plugin.transform(input+" ",path.join(root,"impl.ts"))).toThrow();
    const transformed=plugin.transform(input,path.join(root,"impl.ts"))!.code;
    expect(transformed.startsWith("'use strict';")).toBe(true);
    expect(transformed).toContain("vi.mock();");
    expect(transformed).toContain("class BigKey { '1'() {} 1n() {} }");
    const code=ts.transpileModule(transformed,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
    const env:Record<string,{active:boolean;pairs:Map<string,unknown>}>={};
    // Execute only the fixed, synthetic fixture above.
    const run=new Function("globalThis","exports",code+"; return exports;")(env,{});
    const state=Object.values(env)[0]!;
    state.active=true;
    expect(run.invoke()).toEqual([0,undefined]);
    expect(run.invoke(new run.Handler())).toEqual([1,8]);
    expect(run.invoke(run.pair)).toEqual([1,3]);
    expect([...state.pairs.values()]).toMatchObject([
      {target:{path:"impl.ts",startLine:3}},
      {target:{path:"impl.ts",startLine:4}}
    ]);
    expect(run.invoke(new run.Numeric())).toEqual([1,1]);
    expect(run.invoke({run:()=>42})).toEqual([1,42]);
    expect(state.pairs.size).toBe(2);
  });

  it("tracks function and class metadata without manufacturing calls", () => {
    const root = repository({
      "api.ts": "export function sum(x: number) { return x; } export class Thing {}",
      "read.ts": [
        "import { sum as calc, Thing } from './api.js';",
        "export function label() { return [calc.name, calc.length, Thing.name]; }",
        "export function invalid() { calc.name(); }"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(e => [e.id, e.name]));
    const targets = graph.edges.filter(e => ["sum", "Thing"].includes(names.get(e.target)!))
      .flatMap(e => e.evidence.filter(v => v.location?.path === "read.ts" && v.location.startLine > 1)
        .map(v => [v.location!.startLine, e.relation, names.get(e.target)]));
    expect(targets.filter(([line, kind]) => line === 2 && kind === "references")
      .map(([, , name]) => name).sort()).toEqual(["Thing", "sum", "sum"]);
    expect(targets.some(([, kind]) => kind === "calls" || kind === "may_call")).toBe(false);
  });

  it("closes only exhaustive switch returns and preserves possible fallthrough", () => {
    const closed = (clauses: string) => {
      const file = ts.createSourceFile("select.ts", "function select(x) { switch(x) {" + clauses + "}}",
        ts.ScriptTarget.Latest, true);
      return factoryReturns(file.statements[0] as ts.FunctionDeclaration).complete;
    };
    expect(closed("case 0: return a; case 1: default: return b;")).toBe(true);
    expect(closed("case 0: return a;")).toBe(false);
    expect(closed("case 0: if (x) break; return a; default: return b;")).toBe(false);
    expect(closed("default: return a; case 0:")).toBe(false);
    expect(closed("case 0: return; default: return b;")).toBe(false);
  });

  it("follows forwarded class instances and imported callbacks without trusting shadowed methods", () => {
    const root = repository({
      "use.spec.ts": "import { One } from './library.js'; const one = new One(); one.run();",
      "library.ts": [
        "export class Base { run() {} setup() {} }",
        "export class One extends Base {}",
        "export class Two extends Base { run() {} }",
        "export class Shadow extends Base { constructor() {super(); this.run = () => {}; } }",
        "export function alpha() {} export function beta() {}"
      ].join("\n"),
      "router.ts": [
        "import {One, Two, Shadow, alpha as first, beta} from './library.js';",
        "interface Port {run(): void}",
        "function pick(x: boolean) { if (x) return new One(); return new Two(); }",
        "export function make(x: boolean): Port { const item = pick(x); item.setup(); return item; }",
        "export function bad(): Port { return new Shadow(); }",
        "export function callback(x: number) { switch (x) {case 0: return first; default: return beta;} }"
      ].join("\n"),
      "entry.ts": [
        "import {make, bad, callback} from './router.js';",
        "export function execute(x: boolean, y: number) {",
        "const item = make(x);",
        "item.run();",
        "const work = callback(y);",
        "work();",
        "const replaced = bad();",
        "replaced.run();",
        "}"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(index.graph.entities.map(e => [e.id, e.name]));
    const targets = (line: number) => index.graph.edges.filter(e =>
      (e.relation === "may_call" || e.relation === "calls") && e.evidence.some(item =>
        item.location?.path === "entry.ts" && item.location.startLine === line))
      .map(e => names.get(e.target)).sort();
    expect(targets(4)).toEqual(["Base.run", "Two.run"]);
    expect(targets(6)).toEqual(["alpha", "beta"]);
    expect(targets(8)).not.toContain("Base.run");
    const impact = diagnoseFiles(index, "library.ts#Base.run").impact!;
    expect(impact.files.find(row => row.path === "use.spec.ts")?.isTest).toBe(true);
    expect(impact.totalTests).toBe(1);
  });

  it("keeps an unfamiliar package member as a source lead without asserting an executable target", () => {
    const root = repository({
      "client.test.mjs": [
        "import {Queue as Endpoint} from '@vendor/queue/worker';",
        "const queue = new Endpoint(); queue.enqueue();",
        "function shadow(Endpoint) { const other = new Endpoint(); other.enqueue(); }"
      ].join("\n"),
      "ports.ts": [
        "import type {Queue as Backend} from '@vendor/queue/worker';",
        "export interface Context { backend: Backend }",
        "export function submit(c: Context) { c.backend?.enqueue(); }",
        "export function other(c: any) { c.backend.enqueue(); }"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:development"]);
    const member = index.graph.entities.find(e => e.name === "@vendor/queue/worker#Queue.enqueue")!;
    const edges = index.graph.edges.filter(e => e.target === member.id);
    expect(edges.map(e => e.relation).sort()).toEqual(["references", "references", "tests"]);
    expect(edges.every(e => e.evidence.every(item => item.confidence === "may"))).toBe(true);
    expect(index.scope.unknownRelations).toBeGreaterThanOrEqual(2);
    const impact = diagnoseFiles(index, member.id).impact!;
    expect(impact.totalTests).toBe(1);
    expect(impact.graphCoverage.typeMember?.dispatch)
      .toMatchObject({siteProfilesWithCandidate: 0, siteProfilesWithoutCandidate: 2,
        missing: expect.arrayContaining([
          expect.objectContaining({path: "client.test.mjs", line: 2, reason: "external_declaration_unverified"}),
          expect.objectContaining({path: "ports.ts", line: 3, reason: "external_declaration_unverified"})
        ])});
  });

  it("keeps the exact interface signature and traced dispatch distinct", () => {
    const root = repository({
      "api.ts": "export interface API { run(): void; other(): void; unused?(): void }",
      "invoke.ts": [
        "import type { API as Service } from './api.js';",
        "export function invoke(s?: Service) { s?.run(); s?.['run'](); }"
      ].join("\n"),
      "other.ts": [
        "import type { API } from './api.js';",
        "export function other(s: API) { s.other(); }",
        "interface Unrelated { run(): void }",
        "export function unrelated(s: Unrelated) { s.run(); }"
      ].join("\n"),
      "start.ts": [
        "import { invoke } from './invoke.js';",
        "import type {API} from './api.js';",
        "class Live implements API { run() {} other() {} }",
        "class Unused { run() {} other() {} }",
        "invoke(new Live());"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(index.graph.entities.map(e => [e.id, e.name]));
    const edges = index.graph.edges.filter(e => names.get(e.source) === "invoke");
    expect(edges.some(e => names.get(e.target) === "API.run" && e.relation === "references")).toBe(true);
    expect(edges.some(e => names.get(e.target) === "API.run" && e.relation !== "references")).toBe(false);
    expect(edges.some(e => names.get(e.target) === "Live.run" && e.relation === "may_call")).toBe(true);
    expect(edges.some(e => names.get(e.target) === "Unused.run")).toBe(false);
    const report = diagnoseFiles(index, "api.ts#API.run").impact!;
    expect(report.graphCoverage.typeMember).toMatchObject({directReferenceSites: 2, directFiles: 1});
    expect(report.files.map(f => f.path)).not.toContain("other.ts");
    expect(diagnoseFiles(index, "start.ts#Live.run").impact!.graphCoverage.implementedSignatures)
      .toMatchObject({total: 1, signatures: [{locator: "api.ts#API.run", directReferenceSites: 2}]});
    expect(diagnoseFiles(index, "start.ts#Unused.run").impact!.graphCoverage.implementedSignatures).toBeUndefined();
    expect(summarizeImpact(index, ["api.ts#API.unused"]).reports[0]).toMatchObject({
      counts: {files: 0}, coverage: {typeMember: {directReferenceSites: 0, ownerReview: {locator: "api.ts#API"}}}
    });
  });

  it("loads compiler declarations only for a matching locked compiler, including derived arrays", () => {
    const version = ts.version;
    const locked = (v: string) => ({version: v, resolved: `https://registry.npmjs.org/typescript/-/typescript-${v}.tgz`});
    const example = [
      "import type {TypeChecker, Node, SourceFile} from 'typescript';",
      "export function run(c: TypeChecker, n: Node, file: SourceFile) {",
      "  c.getSymbolAtLocation(n); file.statements.some(s => !!s);",
      "}",
      "export function fake(c: any, n: Node) { c.getSymbolAtLocation(n); }"
    ].join("\n");
    const root = repository({
      "package.json": JSON.stringify({devDependencies: {typescript: version}}),
      "package-lock.json": JSON.stringify({lockfileVersion: 3, packages: {
        "": {devDependencies: {typescript: version}}, "node_modules/typescript": locked(version),
        "older/node_modules/typescript": locked("4.0.0")
      }}),
      "main.ts": example, "older/main.ts": example
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(e => [e.id, e.name]));
    const sites = (name: string) => graph.edges.filter(e => names.get(e.target) === name && e.relation === "may_call")
      .flatMap(e => e.evidence.map(item => [item.location?.path, item.location?.startLine]));
    expect(sites("typescript#TypeChecker.getSymbolAtLocation")).toEqual([["main.ts", 3]]);
    expect(sites("runtime:ecmascript")).toContainEqual(["main.ts", 3]);
  });

  it("attributes compiler outputs to a unique emitting project as possible dependencies", () => {
    const config = (rootDir: string, noEmit = false) => JSON.stringify({
      compilerOptions: {rootDir, outDir: "compiled", noEmit}, include: [rootDir + "/**/*.ts"]
    });
    const root = repository({
      "tsconfig.json": config("src"), "tsconfig.other.json": config("other"),
      "tsconfig.off.json": config("off", true),
      "src/lib.ts": "export function load() { return [{entries: [1]}]; }",
      "src/shared.ts": "export function collision() {}",
      "other/shared.ts": "export function collision() {}",
      "off/missing.ts": "export function missing() {}",
      "main.mjs": [
        "import {load} from './compiled/lib.js';",
        "import {collision} from './compiled/shared.js';",
        "import {missing} from './compiled/missing.js';",
        "load().some(item => item.entries.some(v => !!v)); collision(); missing();"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
    const calls = graph.edges.filter(e => ["calls", "may_call"].includes(e.relation) &&
      e.evidence.some(item => item.location?.path === "main.mjs"));
    expect(calls.find(e => names.get(e.target) === "load")).toMatchObject({
      relation: "may_call", evidence: [expect.objectContaining({confidence: "may"})]
    });
    expect(calls.some(e => ["missing", "collision"].includes(names.get(e.target)!))).toBe(false);
    expect(calls.filter(e => names.get(e.target) === "runtime:ecmascript")
      .flatMap(e => e.evidence)).toHaveLength(2);
  });

  it("resolves file metadata and handles in Node without matching arbitrary method names", () => {
    const root = repository({"read.ts": [
      "import {open} from 'fs/promises'; import {lstatSync as inspect} from 'node:fs';",
      "export async function check(p:string) { const h=await open(p);",
      " const m=await h.stat();",
      " await h.close();",
      " const link=inspect(p);",
      " return m.isFile() &&",
      " !link.isSymbolicLink(); }",
      "export function fake(m:any) { m.isFile(); }",
      "export function replaced(p:string) { const other=inspect(p); other.isFile=()=>false;",
      " return other.isFile(); }"
    ].join("\n")});
    const {graph} = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(graph.entities.map(e => [e.id,e.name]));
    const hits = graph.edges.filter(e => e.relation === "may_call" &&
      names.get(e.target)?.startsWith("node:fs")).flatMap(e => e.evidence.map(i => [i.location?.startLine,i.profile]));
    for (const line of [3,4,6,7]) expect(hits).toContainEqual([line,"node:test"]);
    expect(hits.some(([line,profile]) => line === 8 || line === 10 || profile === "browser:test")).toBe(false);
  });

  it("matches a catalogued SDK subpath against the exact owner's lockfile", () => {
    const name = "@modelcontextprotocol/sdk";
    const fixture = (version: string) => {
      const manifest = {dependencies: {[name]: version}};
      return repository({
        "package.json": JSON.stringify(manifest),
        "package-lock.json": JSON.stringify({lockfileVersion:3,packages:{"":manifest,
          ["node_modules/"+name]:{version,resolved:"https://registry.npmjs.org/"+name+"/-/sdk-"+version+".tgz"}}}),
        "main.ts": "import type {Client} from '@modelcontextprotocol/sdk/client/index.js'; export function run(c:Client) {c.callTool({name:'a'}); c.close();}"
      });
    };
    for (const version of ["1.30.0","1.29.0"]) {
      const {graph} = new AtlasEngine().index(fixture(version), ["node:development"]);
      const method = graph.entities.find(e => e.name === name + "/client/index.js#Client.callTool");
      expect(graph.edges.some(e => e.target === method?.id && e.relation === "may_call")).toBe(version === "1.30.0");
      const inherited = graph.entities.find(e => e.name === name + "/shared/protocol.js#Protocol.close");
      expect(graph.edges.some(e => e.target === inherited?.id && e.relation === "may_call")).toBe(version === "1.30.0");
    }
  });

  it("separates block-local types and retains the signature of copied methods", () => {
    const root = repository({"api.ts": [
      "export function first() { interface API {run():void}",
      " return (x:API) => { const invoke = x.run;",
      " invoke(); }; }",
      "export function second() { type API = {run():void}",
      " return (x:API) => x.run(); }"
    ].join("\n")});
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const methods = graph.entities.filter(e => /^API@.*\.run$/.test(e.name));
    expect(methods).toHaveLength(2);
    for (const method of methods) {
      const line = method.name.startsWith("API@1:") ? 3 : 5;
      const refs = graph.edges.filter(e => e.target === method.id && e.relation === "references");
      const sites = refs.flatMap(e => e.evidence.map(i => i.location?.startLine));
      expect(sites).toContain(line);
      expect(sites).not.toContain(line === 3 ? 5 : 3);
      expect(graph.edges.some(e => e.target === method.id && ["may_call","calls"].includes(e.relation))).toBe(false);
    }
  });

  it("requires an unambiguous locked dependency chain for parser return types", () => {
    const packages = Object.fromEntries([
      ["@lezer/java", "1.1.5"], ["@lezer/lr", "1.4.12"], ["@lezer/common", "1.5.5"]
    ].map(([name, version]) => ["node_modules/" + name, {
      version, resolved: `https://registry.npmjs.org/${name}/-/${name!.split("/").at(-1)}-${version}.tgz`
    }]));
    const manifest = {dependencies: {"@lezer/java": "1.1.5"}};
    const lock = (shadowed: boolean) => JSON.stringify({lockfileVersion: 3, packages: {
      "": manifest, ...packages, ...(shadowed ? {"node_modules/@lezer/lr/node_modules/@lezer/common": {version: "1.0.0"}} : {})
    }});
    const code = "import {parser} from '@lezer/java'; export function find() { return parser.parse('').topNode.getChild('Body'); }";
    const root = repository({
      "package.json": JSON.stringify(manifest), "package-lock.json": lock(false), "src/main.ts": code,
      "other/package.json": JSON.stringify(manifest), "other/package-lock.json": lock(true), "other/main.ts": code
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const method = graph.entities.find(e => e.name === "@lezer/common#SyntaxNode.getChild");
    expect(graph.edges.filter(e => e.target === method?.id && e.relation === "may_call")
      .flatMap(e => e.evidence.map(item => item.location?.path))).toEqual(["src/main.ts"]);
  });

  it("follows node:sqlite statement methods only in a Node profile and keeps row types opaque", () => {
    const root = repository({
      "store.ts": [
        "import { DatabaseSync } from 'node:sqlite';",
        "const db = new DatabaseSync(':memory:');",
        "db.prepare('SELECT 1').get();",
        "const statement = db.prepare('SELECT 1');",
        "statement.all().map(row => row);",
        "statement.run();",
        "statement.get().save();",
        "function local(db: any) { db.prepare('x').get(); }",
        "const other = db.prepare('SELECT 1'); other.run = custom;",
        "other.run();"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development", "browser:development"]);
    const sqlite = graph.entities.find(e => e.kind === "external_service" && e.name === "node:sqlite")!;
    const calls = graph.edges.filter(edge => edge.target === sqlite.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence).filter(item => item.location?.path === "store.ts");
    const lines = readFileSync(path.join(root, "store.ts"), "utf8").split("\n");
    const endOf = (line: number, call: string) => lines[line - 1]!.indexOf(call) + call.length + 1;
    const at = (line: number, call: string) => calls.filter(({location}) => location?.startLine === line &&
      location.endColumn === endOf(line, call)).map(value => value.profile);
    for (const [line, call] of [[3, ".get()"], [5, "statement.all()"], [6, "statement.run()"], [7, "statement.get()"]] as const)
      expect(at(line, call)).toEqual(["node:development"]);
    for (const [line, call] of [[7, ".save()"], [8, ".get()"], [10, "other.run()"]] as const)
      expect(at(line, call)).toEqual([]);
  });

  it("traces native methods through complete uniform factory returns without assuming mutable methods", () => {
    const root = repository({
      "package.json": "{}",
      "factories.mjs": [
        "function text(flag) { if (flag) return 'ready'; return 'fallback'; }",
        "export const label = text(flag).trim();",
        "const values = flag => { if (flag) return [1]; return [2]; };",
        "export const mapped = values(flag).map(String);",
        "async function asyncText(flag) { if (flag) return 'ready'; return 'fallback'; }",
        "export const selected = (await asyncText(flag)).trim();",
        "function mixed(flag) { if (flag) return 'ready'; return [1]; }",
        "export const ambiguous = mixed(flag).trim();",
        "function partial(flag) { if (flag) return; return 'ready'; }",
        "export const maybe = partial(flag).trim();",
        "const changed = [1]; changed.map = replacement;",
        "function mutable(flag) { if (flag) return changed; return [2]; }",
        "export const overridden = mutable(flag).map(String);",
        "function overwritten(flag) { if (flag) return 'ready'; return 'other'; }",
        "overwritten = replacement;",
        "export const assigned = overwritten(flag).trim();",
        "function* generator(flag) { if (flag) return [1]; return [2]; }",
        "export const invalid = generator(flag).join(',');",
        "export const awaitedArray = (await values(flag)).filter(Boolean);",
        "async function asyncValues(flag) { if (flag) return [1]; return [2]; }",
        "export const assimilated = (await asyncValues(flag)).filter(Boolean);",
        "async function boxed(flag) { if (flag) return new String('a'); return new String('b'); }",
        "export const boxedLabel = (await boxed(flag)).trim();"
      ].join("\n"),
      "uninitialized.mjs": [
        "export const early = start();",
        "function start() { return createText(true).trim(); }",
        "const createText = flag => { if (flag) return 'ready'; return 'fallback'; };"
      ].join("\n"),
      "captured-constant.mjs": [
        "function value(flag) { if (flag) return early; return 'fallback'; }",
        "export const premature = value(true).trim();",
        "const early = 'ready';",
        "export const initialized = value(true).trim();"
      ].join("\n"),
      "factory-wrapper.mjs": [
        "function text(flag) { if (flag) return 'a'; return 'b'; }",
        "function replaced(flag) { return text(flag); }",
        "replaced = replacement;",
        "export const replacedResult = replaced(true).trim();",
        "function intact(flag) { return text(flag); }",
        "export const intactResult = intact(true).trim();",
        "const holder = { produce(flag) { return text(flag); } };",
        "holder.produce = replacement;",
        "export const changedMember = holder.produce(true).trim();",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "function* sequence(flag) { return values(flag); }",
        "export const generatorResult = sequence(true).join(',');",
        "const result = { output: values(true) };",
        "result.output = { map: replacement };",
        "export const rewritten = result.output.map(String);",
        "export const resolved = (await Promise.resolve(text(true))).trim();"
      ].join("\n"),
      "factory-branches.ts": [
        "function numberValue(flag: boolean) { if (flag) return 1; return 2; }",
        "function textValue(flag: boolean) { if (flag) return 'a'; return 'b'; }",
        "const asText = 3 as unknown as string;",
        "const asNumber = 'three' as unknown as number;",
        "export const falseConcatenation = (numberValue(true) + asText).trim();",
        "export const falseAddition = (numberValue(true) + asNumber).toFixed(0);",
        "export const falseBranch = (false ? textValue(true) : (3 as unknown as string)).trim();",
        "export const verified = (numberValue(true) + 'three').trim();"
      ].join("\n"),
      "mutation.mjs": [
        "const prototype = Object.getPrototypeOf([]);",
        "Object.defineProperty(prototype, 'map', { value: replacement });"
      ].join("\n"),
      "depends-on-mutation.mjs": [
        "import './mutation.mjs';",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const mapped = values(flag).map(String);"
      ].join("\n"),
      "local-mutation.mjs": [
        "const prototype = RegExp.prototype;",
        "prototype.test = replacement;",
        "function expression(flag) { if (flag) return /a/; return /b/; }",
        "export const tested = expression(flag).test('a');"
      ].join("\n"),
      "global-mutation.mjs": [
        "globalThis.String = replacement;",
        "function text(flag) { if (flag) return String(1); return String(2); }",
        "export const label = text(flag).trim();"
      ].join("\n"),
      "split-factory.mjs": [
        "function text(flag) { if (flag) return 'ready'; return 'fallback'; }",
        "export const result = text(flag).split({[Symbol.split]() { return 42; }}).join(',');",
        "export const ordinary = text(flag).split(',').join(';');",
        "function delegated(flag) { if (flag) return 'x'.replace({[Symbol.replace]() { return 42; }}, ''); return 'y'; }",
        "export const unexpected = delegated(flag).trim();"
      ].join("\n"),
      "escaped-factory.mjs": [
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "function mutate(array) { array.map = replacement; }",
        "const items = values(flag);",
        "mutate(items);",
        "export const result = items.map(String);"
      ].join("\n"),
      "reflective-alias.mjs": [
        "const reflection = Object;",
        "const prototype = reflection.getPrototypeOf([]);",
        "prototype.map = replacement;",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const result = values(flag).map(String);"
      ].join("\n"),
      "legacy-prototype.mjs": [
        "const entries = [];",
        "entries.__proto__.map = replacement;",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const result = values(flag).map(String);"
      ].join("\n"),
      "constructor-prototype-alias.mjs": [
        "const NativeArray = Array;",
        "NativeArray.prototype.map = replacement;",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const result = values(flag).map(String);"
      ].join("\n"),
      "created-prototype-alias.mjs": [
        "const prototype = Object.getPrototypeOf(new Array());",
        "prototype.map = replacement;",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const result = values(flag).map(String);"
      ].join("\n"),
      "prototype-escape.mjs": [
        "function patch(prototype) { prototype.map = replacement; }",
        "patch(Array.prototype);",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const result = values(flag).map(String);"
      ].join("\n"),
      "prototype-inspection.mjs": [
        "Object.getOwnPropertyDescriptor(Array.prototype, 'map');",
        "function values(flag) { if (flag) return [1]; return [2]; }",
        "export const result = values(flag).map(String);"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:development"]);
    const runtime = graph.entities.find(entity => entity.name === "runtime:ecmascript");
    const lines = graph.edges
      .filter(edge => edge.relation === "may_call" && edge.target === runtime?.id)
      .flatMap(edge => edge.evidence
        .filter(item => item.detail === "All source returns from the bound factory identify a native receiver family.")
        .map(item => [item.location?.path, item.location?.startLine].join(":")));
    expect(lines.sort()).toEqual([
      "captured-constant.mjs:4", "factories.mjs:2", "factories.mjs:4", "factories.mjs:6",
      "factory-branches.ts:8", "factory-wrapper.mjs:6", "prototype-inspection.mjs:3",
      "split-factory.mjs:2", "split-factory.mjs:3", "split-factory.mjs:3"
    ]);
  });

  it("follows array operations on known Jest and Vitest mock histories", () => {
    const root = repository({
      "package.json": "{}",
      "jest.config.json": JSON.stringify({testMatch: ["**/*.test.ts"]}),
      "history.test.ts": [
        "const fn = jest.fn();",
        "fn.mock.calls.filter(Boolean);",
        "let restored;",
        "beforeEach(() => { restored = jest.fn(); });",
        "it('uses fixture', () => restored.mock.calls.map(x => x));",
        "const fake = {mock: {calls: {map() {}}}} as any as jest.Mock;",
        "fake.mock.calls.map(x => x);",
        "jest.fn().mock.calls.map(Boolean);"
      ].join("\n"),
      "vitest.ts": "import {vi} from 'vitest';\nconst fn = vi.fn();\nfn.mock.calls.map(x => x);",
      "rewritten.ts": "import {vi} from 'vitest';\nconst alias = vi; Object.assign(alias,{fn: replacement});\n" +
        "vi.fn().mock.calls.map(x => x);",
      "replaced-history.ts": "import {vi} from 'vitest';\nconst fn = vi.fn();\nfn.mock.calls = replacement;\n" +
        "fn.mock.calls.map(x => x);",
      "replaced-array.ts": "import {vi} from 'vitest';\nconst proto = Object.getPrototypeOf([]); proto.map = replacement;\n" +
        "vi.fn().mock.calls.map(x => x);",
      "patch.ts": "Array.prototype.filter = replacement;",
      "imported-effect.ts": "import './patch'; import {vi} from 'vitest';\nvi.fn().mock.calls.filter(Boolean);",
      "aliased-history.ts": "import {vi} from 'vitest'; const f = vi.fn();\n" +
        "const history = f.mock.calls; history.filter = replacement;\nf.mock.calls.filter(Boolean);",
      "reflective-history.ts": "import {vi} from 'vitest'; const f = vi.fn();\n" +
        "Object.assign(f.mock.calls, {filter: replacement});\nf.mock.calls.filter(Boolean);",
      "mocked-runner.ts": "import {vi} from 'vitest'; vi.mock('vitest', factory);\nvi.fn().mock.calls.filter(Boolean);",
      "ambient-alias.test.ts": "const alias = jest; alias.fn = replacement; const f = jest.fn();\nf.mock.calls.filter(Boolean);",
      "spied-runner.ts": "import {vi} from 'vitest'; vi.spyOn(vi, 'fn').mockReturnValue(replacement);\n" +
        "vi.fn().mock.calls.filter(Boolean);",
      "spied-array.test.ts": "jest.spyOn(Array.prototype, 'map').mockImplementation(replacement);\n" +
        "jest.fn().mock.calls.map(Boolean);",
      "cast-history.ts": "const fake = {mock: {calls: {filter() { return 19; }}}} as unknown as {mock: {calls: unknown[][]}};\n" +
        "fake.mock.calls.filter(Boolean);"
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const runtime = graph.entities.find(entity => entity.name === "runtime:ecmascript" && entity.kind === "external_service");
    const sites = graph.edges.filter(edge => edge.target === runtime?.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence.map(witness => [witness.location?.path, witness.location?.startLine]));
    expect(sites).toContainEqual(["history.test.ts", 2]);
    expect(sites).toContainEqual(["history.test.ts", 5]);
    expect(sites).toContainEqual(["history.test.ts", 8]);
    expect(sites).toContainEqual(["vitest.ts", 3]);
    expect(sites).not.toContainEqual(["history.test.ts", 7]);
    expect(sites).not.toContainEqual(["rewritten.ts", 3]);
    expect(sites).not.toContainEqual(["replaced-history.ts", 4]);
    expect(sites).not.toContainEqual(["replaced-array.ts", 3]);
    expect(sites).not.toContainEqual(["imported-effect.ts", 2]);
    expect(sites).not.toContainEqual(["aliased-history.ts", 3]);
    expect(sites).not.toContainEqual(["reflective-history.ts", 3]);
    expect(sites).not.toContainEqual(["mocked-runner.ts", 2]);
    expect(sites).not.toContainEqual(["ambient-alias.test.ts", 2]);
    expect(sites).not.toContainEqual(["spied-runner.ts", 2]);
    expect(sites).not.toContainEqual(["spied-array.test.ts", 2]);
    expect(sites).not.toContainEqual(["cast-history.ts", 2]);
    const methods = new Set(graph.entities.filter(entity => entity.attributes.path === "cast-history.ts" &&
      entity.name.endsWith(".calls.filter")).map(entity => entity.id));
    expect(graph.edges.some(edge => methods.has(edge.target) && edge.relation === "may_call" &&
      edge.evidence.some(witness => witness.location?.path === "cast-history.ts" && witness.location.startLine === 2)))
      .toBe(true);
  });

  it("identifies imported Jest matchers and mock type assertions through their bindings", () => {
    const root = repository({
      "jest.config.json": JSON.stringify({ testMatch: ["**/*.test.ts"] }),
      "tests/imported.test.ts": [
        "import {expect, jest} from '@jest/globals';",
        "const value = async () => 1;",
        "expect(1).not.toBe(2);",
        "expect(value()).resolves.toBe(1);",
        "(value as jest.MockedFunction<typeof value>).mockResolvedValueOnce(2);",
        "export function shadow(expect: any) { return expect(1).toBe(1); }"
      ].join("\n"),
      "tests/ambient.test.ts": [
        "import {load, untouched} from '../src/dependency.js';",
        "import {read} from '../src/not-mocked.js';",
        "jest.mock('../src/dependency.js');",
        "const value = async () => 1;",
        "const stub = value as jest.MockedFunction<typeof value>;",
        "stub.mockResolvedValueOnce(2);",
        "export function unknown(test: any) { test.mockResolvedValueOnce(2); }",
        "const mocked = jest.mocked(load);",
        "mocked.mockResolvedValueOnce(2);",
        "const plain = jest.mocked(read);",
        "plain.mockResolvedValueOnce(2);",
        "export function shadow(jest: any) { const local = jest.mocked(untouched); local.mockResolvedValueOnce(2); }"
      ].join("\n"),
      "src/dependency.ts": "export const load = async () => 1; export const untouched = async () => 2;",
      "src/not-mocked.ts": "export const read = async () => 1;",
      "src/ordinary.ts": "export const use = (value: any) => (value as jest.Mock).mockResolvedValueOnce(2);"
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const sites = (target: string, file: string) => graph.edges.flatMap((edge) =>
      names.get(edge.target) === target && edge.relation === "may_call"
        ? edge.evidence.filter((evidence) => evidence.location?.path === file)
          .map((evidence) => evidence.location!.startLine)
        : []);
    expect(sites("@jest/globals", "tests/imported.test.ts")).toEqual(expect.arrayContaining([3, 4, 5]));
    expect(sites("@jest/globals", "tests/imported.test.ts")).not.toContain(6);
    expect(sites("jest", "tests/ambient.test.ts")).toContain(6);
    expect(sites("jest", "tests/ambient.test.ts")).not.toContain(7);
    expect(sites("jest", "tests/ambient.test.ts")).toContain(9);
    expect(sites("jest", "tests/ambient.test.ts")).not.toContain(11);
    expect(sites("jest", "tests/ambient.test.ts")).not.toContain(12);
    expect(sites("jest", "src/ordinary.ts")).toHaveLength(0);
  });

  it("links fluent Jest fixture calls when a declaration file types the configured globals", () => {
    const root = repository({
      "jest.config.json": JSON.stringify({ testMatch: ["**/*.test.ts"] }),
      "tests/globals.d.ts": [
        "declare function beforeEach(callback: () => void): void;",
        "declare function test(name: string, callback: () => void): void;",
        "declare function describe(name: string, callback: () => void): void;"
      ].join("\n"),
      "tests/declared.test.ts": [
        "import {jest} from '@jest/globals';",
        "describe('declared globals', () => {",
        "  let fixture: any;",
        "  beforeEach(() => { fixture = {send: jest.fn()}; });",
        "  test('chain', () => {",
        "    fixture.send.mockResolvedValueOnce(1)",
        "      .mockResolvedValueOnce(2);",
        "  });",
        "  fixture.send.mockResolvedValueOnce(3);",
        "});",
        "Object.assign(window, { appBridge: { send() {} } });"
      ].join("\n"),
      "tests/rebound.test.ts": [
        "import {jest} from '@jest/globals';",
        "Object.assign(globalThis, { beforeEach: () => {} });",
        "let fixture: any;",
        "beforeEach(() => { fixture = {send: jest.fn()}; });",
        "test('rebound', () => fixture.send.mockResolvedValueOnce(1).mockResolvedValueOnce(2));"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const target = graph.entities.find(entity => entity.name === "@jest/globals");
    const locations = graph.edges.filter(edge => edge.target === target?.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence.flatMap(evidence => evidence.location ? [evidence.location.endLine] : []));
    expect(locations).toEqual(expect.arrayContaining([6, 7]));
    expect(locations).not.toContain(9);
    expect(graph.edges.some(edge => edge.target === target?.id && edge.relation === "may_call" &&
      edge.evidence.some(({location}) => location?.path === "tests/rebound.test.ts" && location.startLine === 5)))
      .toBe(false);
  });

  it("finds Jest mocks in literal fixtures and in the owning suite's setup hook", () => {
    const root = repository({
      "jest.config.json": JSON.stringify({ testMatch: ["**/*.test.ts"] }),
      "tests/fixtures.test.ts": [
        "import {beforeEach as setup, it as check, jest} from '@jest/globals';",
        "const local: any = {api: {send: jest.fn()}};",
        "local.api.send.mockResolvedValueOnce(1);",
        "let fixture: any;",
        "setup(() => { fixture = {api: {send: jest.fn()}}; });",
        "check('initialized', () => fixture.api.send.mockResolvedValueOnce(1));",
        "fixture.api.send.mockResolvedValueOnce(0);",
        "const overridden: any = {api: {send: jest.fn()}};",
        "const alias = overridden.api; alias.send = {mockResolvedValueOnce: () => 0} as any;",
        "overridden.api.send.mockResolvedValueOnce(2);",
        "export function other(setup: any) {",
        "  let fixture: any;",
        "  setup(() => { fixture = {api: {send: jest.fn()}}; });",
        "  check('shadow', () => fixture.api.send.mockResolvedValueOnce(0));",
        "}",
        "const reflected = {send: jest.fn()};",
        "(reflected.send as jest.Mock).mockResolvedValueOnce(1);",
        "Reflect.set(reflected, 'send', {mockResolvedValueOnce: () => 0});",
        "reflected.send.mockResolvedValueOnce(2);"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const jest = graph.entities.find((entity) => entity.name === "@jest/globals");
    const lines = graph.edges.filter((edge) => edge.target === jest?.id && edge.relation === "may_call")
      .flatMap((edge) => edge.evidence.map(({location}) => location?.startLine));
    expect(lines).toEqual(expect.arrayContaining([3, 6, 17]));
    for (const line of [7, 10, 14, 19]) expect(lines).not.toContain(line);
  });

  it("traces package calls and array results through Supabase filters without assuming RPC result types", () => {
    const root = repository({
      "src/client.ts": [
        "import {createClient} from '@supabase/supabase-js';",
        "export const database = (url: string, key: string) => createClient(url, key);"
      ].join("\n"),
      "src/queries.ts": [
        "import {database} from './client.js';",
        "export async function rows(url: string, key: string, name: string) {",
        "  const client = database(url, key);",
        "  const query = client.from(name).select('id').eq('enabled', true);",
        "  const {data} = await query;",
        "  data?.filter(row => row.id).map(row => row.id);",
        "  const response = await client.from(name).update({enabled: false}).select('id');",
        "  response.data?.map(row => row.id);",
        "  const rpc = await client.rpc(name);",
        "  rpc.data?.map((row: unknown) => row);",
        "  const single = await query.maybeSingle();",
        "  single.data?.map((row: unknown) => row);",
        "}",
        "export function unrelated(value: any) { value.from('items').select('id').eq('enabled', true); }"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const sites = (target: string) => graph.edges.flatMap((edge) =>
      names.get(edge.target) === target && edge.relation === "may_call"
        ? edge.evidence.filter((item) => item.location?.path === "src/queries.ts")
          .map((item) => item.location!.startLine)
        : []);
    expect(sites("@supabase/supabase-js")).toEqual(expect.arrayContaining([4, 7, 9, 11]));
    expect(sites("@supabase/supabase-js")).not.toContain(14);
    expect(sites("runtime:ecmascript")).toEqual(expect.arrayContaining([6, 8]));
    expect(sites("runtime:ecmascript")).not.toContain(10);
    expect(sites("runtime:ecmascript")).not.toContain(12);
  });

  it("uses project types and indexed declarations for unresolved calls and member references", () => {
    const root = repository({
      "tsconfig.json": JSON.stringify({ compilerOptions: {
        baseUrl: ".", paths: { "@local/*": ["src/*"] }
      } }),
      "src/factory.ts": [
        "export class Logger { write(value: string) { return value; } }",
        "export const logger = new Logger();",
        "export class Other { write(value: string) { return value.toUpperCase(); } }",
        "export const other = new Other();",
        "export function names(): string[] { return ['one']; }",
        "export function getKey(): 'write' { return 'write'; }",
        "export function callback() { return () => 1; }",
        "export enum ErrorCode { Missing, Denied }",
        "export const permissions = { items: { write: 'items:write' } } as const;"
      ].join("\n"),
      "src/source.ts": [
        "import { logger, other, names, getKey, callback, ErrorCode, permissions } from '@local/factory';",
        "export function useIt(index: number, supplied: any, contract: { write(v: string): void }) {",
        "  logger.write('direct');",
        "  names().map(value => value.trim());",
        "  names()[index]?.trim();",
        "  logger[getKey()]('computed');",
        "  callback()();",
        "  const code = ErrorCode.Missing;",
        "  const permission = permissions.items.write;",
        "  supplied.write('unknown');",
        "  contract.write('interface only');",
        "  return { code, permission };",
        "}",
        "export function branch(flag: boolean) {",
        "  (flag ? logger : other).write('which implementation');",
        "}",
        "export function partiallyKnown(source?: typeof names) {",
        "  (source ?? names)();",
        "}",
        "export function onlyCallback(source: typeof names) {",
        "  source();",
        "}"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:test"]);
    const entities = new Map(result.graph.entities.map((entity) => [entity.id, entity]));
    const uses = (line: number, relation: string, target: string | RegExp) =>
      result.graph.edges.some((edge) => {
        const name = entities.get(edge.target)?.name;
        return edge.relation === relation &&
          (typeof target === "string" ? name === target : name !== undefined && target.test(name)) &&
          edge.evidence.some((item) => item.location?.path === "src/source.ts" &&
            item.location.startLine === line && item.confidence === "may");
      });
    expect(uses(3, "may_call", "Logger.write")).toBe(true);
    expect(uses(4, "may_call", "runtime:ecmascript")).toBe(true);
    expect(uses(5, "may_call", "runtime:ecmascript")).toBe(true);
    expect(uses(6, "may_call", "Logger.write")).toBe(true);
    expect(uses(7, "may_call", /^anonymous@/u)).toBe(true);
    expect(uses(8, "references", "ErrorCode.Missing")).toBe(true);
    expect(uses(9, "references", "permissions")).toBe(true);
    expect(uses(10, "may_call", "Logger.write")).toBe(false);
    expect(uses(11, "may_call", "Logger.write")).toBe(false);
    expect(uses(15, "may_call", "Logger.write")).toBe(true);
    expect(uses(15, "may_call", "Other.write")).toBe(true);
    expect(uses(18, "may_call", "names")).toBe(true);
    expect(uses(21, "may_call", "names")).toBe(false);
    const owner = result.graph.entities.find((entity) => entity.name === "ErrorCode")!;
    const missing = result.graph.entities.find((entity) => entity.name === "ErrorCode.Missing")!;
    expect(result.graph.edges.some((edge) => edge.relation === "references" &&
      edge.source === missing.id && edge.target === owner.id)).toBe(true);
    expect(result.relationDiagnostics?.summary.primaryReasonTotals)
      .toContainEqual({ primaryReason: "TS_CALL_TARGET_ABSENT", count: 3 });
    expect(result.relationDiagnostics?.summary.primaryReasonTotals)
      .toContainEqual({ primaryReason: "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED", count: 1 });
  });

  it("tracks callable array slots and preserves uncertainty in factory-generated values", () => {
    const root = repository({
      "src/fixed.ts": [
        "function first() { return 1; }",
        "const second = () => 2;",
        "const table = [first, second, function third() { return 3; }];",
        "export const chosen = (index: 0 | 2) => table[index]();",
        "export const expression = (index: 0 | 1) => [first, second][index]();",
        "declare const publish: (value: unknown) => void;",
        "const escaped: any[] = [first];",
        "publish({escaped});",
        "export const external = (index: number) => escaped[index]();",
        "const changed: any[] = [first];",
        "changed[0] = second;",
        "export const overwritten = (index: number) => changed[index]();"
      ].join("\n"),
      "src/factory.mjs": [
        "export class Factory {",
        "  static create(kind) {",
        "    if (kind === 1) return this.sampled();",
        "    if (kind === 2) return new Function('return 0');",
        "    return this.interpolated();",
        "  }",
        "  static sampled() { return function sampledFn() { return 1; }; }",
        "  static interpolated() { return function interpolatedFn() { return 2; }; }",
        "  static compose(kinds) {",
        "    const a = [];",
        "    for (const k of kinds) a.push(this.create(k));",
        "    return function composite() {",
        "      for (let r = 0, n = a.length; r < n; r++) a[r]();",
        "    };",
        "  }",
        "}"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(result.graph.entities.map((entity) => [entity.id, entity.name.split("@", 1)[0]]));
    const sites = (file: string, line: number) => result.graph.edges.filter((edge) => edge.relation === "may_call" &&
      edge.evidence.some((item) => item.location?.path === file && item.location.startLine === line &&
        item.confidence === "may" && item.detail === "Locally tracked array values identify a possible call target."));
    const targets = (file: string, line: number) => sites(file, line).map((edge) => names.get(edge.target)).sort();
    expect(targets("src/fixed.ts", 4)).toEqual(["first", "third"]);
    expect(targets("src/fixed.ts", 5)).toEqual(["first", "second"]);
    expect(targets("src/fixed.ts", 9)).toEqual([]);
    expect(targets("src/fixed.ts", 12)).toEqual([]);
    expect(targets("src/factory.mjs", 13)).toEqual(["interpolatedFn", "sampledFn"]);
    expect(sites("src/factory.mjs", 13).map((edge) => names.get(edge.source))).toEqual(["composite", "composite"]);
    expect(result.relationDiagnostics?.summary.primaryReasonTotals)
      .toContainEqual({ primaryReason: "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED", count: 3 });
  });

  it("identifies mock members on resolved Jest imports and fluent chains through casts", () => {
    const root = repository({
      "tests/mocks.test.ts": [
        "import {jest as testJest} from '@jest/globals';",
        "import {first, second} from '../src/dependencies.js';",
        "import {plain} from '../src/plain.js';",
        "import {restored} from '../src/restored.js';",
        "testJest.mock('../src/dependencies.js');",
        "testJest.mock('../src/restored.js');",
        "testJest.unmock('../src/restored.js');",
        "const alias = first as any;",
        "alias.mockResolvedValueOnce(2).mockResolvedValueOnce(3);",
        "(second as any).mockResolvedValueOnce(2);",
        "((testJest.fn() as any)).mockReturnValue(2);",
        "(plain as any).mockResolvedValueOnce(2);",
        "(restored as any).mockResolvedValueOnce(2);",
        "export function shadow(testJest: any) { (testJest.fn() as any).mockReturnValue(2); }",
        "import {mocked as manuallyMocked, unmocked} from '../src/manual.js';",
        "const mocked = testJest.fn();",
        "testJest.mock('../src/manual.js', () => ({mocked, unmocked: () => 0}));",
        "const fromFactory = testJest.mocked(manuallyMocked);",
        "fromFactory.mockResolvedValueOnce(4);",
        "(unmocked as any).mockResolvedValueOnce(4);"
      ].join("\n"),
      "src/dependencies.ts": "export const first = async () => 1; export const second = async () => 2;",
      "src/plain.ts": "export const plain = async () => 1;",
      "src/restored.ts": "export const restored = async () => 1;",
      "src/manual.ts": "export const mocked = async () => 0; export const unmocked = async () => 1;"
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const target = graph.entities.find((entity) => entity.name === "@jest/globals");
    const spans = graph.edges.filter((edge) => edge.relation === "may_call" && edge.target === target?.id)
      .flatMap((edge) => edge.evidence.map((item) => item.location?.startLine));
    expect(spans.filter((line) => line === 9)).toHaveLength(2);
    expect(spans).toEqual(expect.arrayContaining([10, 11, 19]));
    for (const ignored of [12, 13, 14, 20]) expect(spans).not.toContain(ignored);
  });

  it("traces SDK-derived strings and auth operations without assigning targets to lookalike objects", () => {
    const root=repository({
      "src/catalog.ts": [
        "import {createClient} from '@supabase/supabase-js';",
        "export async function read() {",
        "  const db = createClient('https://example.invalid','fixture');",
        "  const {error} = await db.from('catalog').select();",
        "  if (error?.message.includes('missing')) return;",
        "  const {data} = await db.auth.admin.listUsers();",
        "  data.users.map((user) => user.email?.trim());",
        "  const response = await db.auth.signInWithPassword({});",
        "  return response.error?.message.startsWith('invalid');",
        "}",
        "export const unknown=(db:any)=>db.auth.signInWithPassword({});",
        "export async function shadow(createClient:()=>any) {",
        "  return (await createClient().from('test').select()).error.message.includes('missing');",
        "}",
        "export async function unchecked() {",
        "  const db = createClient('https://example.invalid','fixture');",
        "  const {data} = await db.from('catalog').select().returns<string>();",
        "  return data?.includes('without a proved result type');",
        "}",
        "export async function patched() {",
        "  const db = createClient('https://example.invalid','fixture');",
        "  db.auth.signInWithPassword = async () => ({data: null, error: null});",
        "  return db.auth.signInWithPassword({});",
        "}"
      ].join("\n")
    });
    const {graph}=new AtlasEngine().index(root,["node:test"]);
    const names=new Map(graph.entities.map(e=>[e.id,e.name]));
    const target=(name:string)=>graph.edges.filter(e=>e.relation==="may_call" && names.get(e.target)===name)
      .flatMap(e=>e.evidence.map(v=>v.location?.startLine));
    expect(target("@supabase/supabase-js")).toEqual(expect.arrayContaining([6,8]));
    expect(target("runtime:ecmascript")).toEqual(expect.arrayContaining([5,7,9]));
    expect(target("@supabase/supabase-js")).not.toContain(11);
    expect(target("@supabase/supabase-js")).not.toContain(23);
    expect(target("runtime:ecmascript")).not.toContain(13);
    expect(target("runtime:ecmascript")).not.toContain(18);
  });

  it("follows built-ins from fresh collection elements and string expressions", () => {
    const root=repository({
      "app.ts": [
        "export function trimName(x:unknown){ return ('prefix' + x).trim(); }",
        "export const trimFirst = () => 'a | b'.split('|')[0]?.trim();",
        "export function names(items:object){ for (const key of Object.keys(items)) key.toUpperCase(); }",
        "export function pair(){ const [a,b] = [12, 'b']; return [a.toFixed(2),b.trim()]; }",
        "export function mixed(){ for (const item of [{trim(){}}, '']) item.trim(); }",
        "export function shadow(Object:any){ for (const key of Object.keys({})) key.trim(); }",
        "export function unknown(x:any){ return x[0].trim(); }",
        "export function patched(){ const list:any = []; list.map = () => 1; const [value] = [list]; return value.map(); }"
      ].join("\n"),
      "iterated.js": [
        "Array.prototype[Symbol.iterator] = function* () { yield {trim(){}}; };",
        "const [value] = ['a']; value.trim(); const alias = value; alias.trim();",
        "for (const item of ['b']) item.trim();"
      ].join("\n")
    });
    const {graph}=new AtlasEngine().index(root,["node:test"]);
    const rt=graph.entities.find(e=>e.name==="runtime:ecmascript")!.id;
    const sites=graph.edges.filter(e=>e.target===rt && ["calls","may_call"].includes(e.relation))
      .flatMap(e=>e.evidence.filter(v=>v.location?.path==="app.ts").map(v=>v.location!.startLine));
    expect(sites).toEqual(expect.arrayContaining([1,2,3,4]));
    expect(sites.filter(line=>line===4)).toHaveLength(2);
    expect(graph.edges.some(e=>e.target===rt && e.evidence.some(v=>v.location?.path==="iterated.js" && v.location.startLine>1))).toBe(false);
    for(const line of [5,6,7,8]) expect(sites).not.toContain(line);
  });

  it("traces native Promise executor callbacks by binding and position", () => {
    const root = repository({
      "src/pending.ts": [
        "export const ready = new Promise<void>((complete, fail) => {",
        "  const settle = complete;",
        "  queueMicrotask(() => settle());",
        "  fail?.('unavailable');",
        "  function nested(complete: () => void) { complete(); }",
        "});",
        "export const overwritten = new Promise<void>((complete) => {",
        "  complete = () => {}; complete();",
        "});",
        "export function custom(Promise: any) { return new Promise((resolve) => resolve()); }",
        "export const extra = new Promise((resolve, reject, other) => other());",
        "export function unrelated(resolve: () => void) { resolve(); }"
      ].join("\n"),
      "src/mapped.cjs": [
        "new Promise(function(resolve){ arguments[0] = () => 1; resolve(); });",
        "new Promise(function(resolve){ (() => { arguments[0] = () => 1; })(); resolve(); });"
      ].join("\n"),
      "src/redeclared.cjs": [
        "new Promise(function(resolve) { function resolve(){}; resolve(); });",
        "new Promise(function(resolve) { var resolve = () => 0; resolve(); });"
      ].join("\n"),
      "src/patched.cjs": "globalThis.Promise = Custom; new Promise((resolve) => resolve());",
      "src/reflect.cjs": "Reflect.set(globalThis, 'Promise', Other); new Promise((finish) => finish());",
      "src/direct-write.cjs": "Promise = Other; new Promise((finish) => finish());",
      "src/with.cjs": "new Promise((resolve) => { with ({resolve() {}}) resolve(); });",
      "src/eval.cjs": "new Promise((resolve) => { eval('resolve = Other'); resolve(); });",
      "src/branch.ts": "export const result = new Promise((ok, no) => (Math.random() < 0.5 ? ok : no)(0));",
      "src/mixed.ts": "export const result = new Promise((ok) => (Math.random() < 0.5 ? ok : custom)(0));"
    });
    const {graph} = new AtlasEngine().index(root, ["node:test"]);
    const runtime = graph.entities.find(e => e.name === "runtime:ecmascript")!.id;
    const settling = graph.edges.filter(e => e.target === runtime && e.relation === "may_call")
      .flatMap(e => e.evidence.filter(v => v.detail?.includes("Promise constructor")));
    expect(settling.map(v => [v.location?.path,v.location?.startLine,v.detail?.includes("resolve function")]).sort())
      .toEqual([["src/branch.ts",1,false],["src/pending.ts",3,true],["src/pending.ts",4,false]]);
  });

  it("keeps declared prototype methods when a descriptor is added for a different property", () => {
    const root=repository({
      "reader.js": [
        "function Reader() {}",
        "Reader.prototype.read = function () { return 3; };",
        "Object.defineProperty(Reader.prototype, 'caption', {get() {return 'label';}});",
        "export function scan() { return new Reader().read(); }"
      ].join("\n")
    });
    const {graph}=new AtlasEngine().index(root,["node:test"]);
    const method=graph.entities.find(e=>e.name.startsWith("Reader.prototype.read@"))?.id;
    expect(method).toBeDefined();
    expect(graph.edges.some(e=>e.target===method && ["calls","may_call"].includes(e.relation) &&
      e.evidence.some(v=>v.location?.startLine===4))).toBe(true);
  });

  it("uses a Node profile for a CommonJS module without trusting a patched process or a shadowed require", () => {
    const root=repository({
      "cli.js": [
        "const fs=require('node:fs');",
        "process.stderr.write('ready');",
        "process.exit(0);",
        "function install(process) { process.exit(1); }"
      ].join("\n"),
      "patched.js": "const fs=require('node:fs'); process.exit=()=>0; process.exit(2);",
      "assign.js": "const fs=require('node:fs'); Object.assign(process,{exit(){}}); process.exit(2);",
      "reflect.js": "const fs=require('node:fs'); Reflect.set(process,'exit',()=>0); process.exit(2);",
      "with.js": "const fs=require('node:fs'); with({process:{exit(){}}}) { process.exit(2); }",
      "holder.js": "const fs=require('node:fs'); const holder={process}; holder.process.exit=()=>0; process.exit(2);",
      "local.js": "function invoke(require, process) { const fs=require('node:fs'); process.exit(2); }",
      "global.js": "process.exit(3);"
    });
    const {graph}=new AtlasEngine().index(root,["node:development","browser:development"]);
    const node=graph.entities.find(e=>e.name==="runtime:node")!.id;
    const evidence=graph.edges.filter(e=>e.target===node && e.relation==="may_call").flatMap(e=>e.evidence);
    expect(evidence.filter(v=>v.location?.path==="cli.js").map(v=>v.location?.startLine)).toEqual(expect.arrayContaining([2,3]));
    expect(evidence.every(v=>v.profile==="node:development")).toBe(true);
    expect(evidence.some(v=>v.location?.path==="cli.js" && v.location.startLine===4)).toBe(false);
    for (const path of ["patched.js","local.js","assign.js","reflect.js","with.js","holder.js"])
      expect(evidence.some(v=>v.location?.path===path),path).toBe(false);
  });

  it("resolves imported testing-library result and query methods without matching local lookalikes", () => {
    const root = repository({
      "tests/component.tsx": [
        "import { render as mount, screen, within } from '@testing-library/react';",
        "import userEvent, { userEvent as namedUser } from '@testing-library/user-event';",
        "function mountView() { return mount(<button/>); }",
        "export async function testView() {",
        "  const view = mountView();",
        "  view.rerender(<button/>);",
        "  const {unmount} = view; unmount();",
        "  screen.getByRole('button').click();",
        "  const element = await within(view.container).findByText('Save');",
        "  element.closest('form');",
        "  await userEvent.setup().click(element);",
        "  const runner = namedUser.setup(); await runner.tab();",
        "  const mocks = {rerender() {}, unmount() {}}; mocks.rerender(); mocks.unmount();",
        "}",
        "export function other(mount: () => any) { mount().rerender(null); }",
        "export function custom() {",
        "  const result = mount(<button/>, {queries:{getByRole(){}}});",
        "  result.getByRole('button');",
        "}",
        "export function changed() {",
        "  let view: any = mount(<button/>); view = {};",
        "  view.rerender(null);",
        "}",
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map(e => [e.id,e.name]));
    const lines = (target:string) => graph.edges.filter(e => (e.relation === "may_call" || e.relation === "calls") && names.get(e.target) === target)
      .flatMap(e => e.evidence.map(v => v.location?.startLine));
    expect(lines("@testing-library/react")).toEqual(expect.arrayContaining([6,7,8,9]));
    expect(lines("@testing-library/user-event")).toEqual(expect.arrayContaining([11,12]));
    expect(lines("runtime:web")).toEqual(expect.arrayContaining([8,10]));
    for (const line of [13,15,18,22]) expect(lines("@testing-library/react")).not.toContain(line);
  });

  it("follows validation results and decimal arithmetic through known package exports", () => {
    const root = repository({
      "src/amount.ts": [
        "import Decimal from 'decimal.js';",
        "import {z} from 'zod';",
        "const schema = z.object({name: z.string().trim().optional()}).superRefine((data, context) => {",
        "  if (!data.name) context.addIssue({code: 'custom', message: 'Name required'});",
        "});",
        "export function validate(input: unknown) {",
        "  const result = schema.safeParse(input);",
        "  if (!result.success) return result.error.flatten();",
        "  return result.data.name?.toUpperCase();",
        "}",
        "const value = (input: Decimal.Value) => new Decimal(input);",
        "export const total = (input: string) => value(input).plus(2).toDecimalPlaces(2).toNumber();",
        "export const unknown = (input: any) => input.plus(2).toNumber();",
        "const kind = z.enum(['a', 'b', 'unknown']).exclude(['unknown']);",
        "const allowed: Record<z.infer<typeof kind>, ReadonlySet<string>> = {a: new Set(['1']), b: new Set(['2'])};",
        "export const choices = z.object({kind}).superRefine((input, context) => {",
        "  if (!allowed[input.kind].has('1')) context.addIssue({code: 'custom'});",
        "});"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const lines = (target: string) => graph.edges.filter((edge) => edge.relation === "may_call" && names.get(edge.target) === target)
      .flatMap((edge) => edge.evidence.map((item) => item.location?.startLine));
    expect(lines("zod")).toEqual(expect.arrayContaining([4, 7, 8]));
    expect(lines("runtime:ecmascript")).toContain(9);
    expect(lines("runtime:ecmascript")).toContain(17);
    expect(lines("decimal.js").filter((line) => line === 12)).toHaveLength(3);
    expect(lines("decimal.js")).not.toContain(13);
  });

  it("traces locally supplied callbacks and awaited factory results through structural type aliases", () => {
    const root = repository({
      "src/callbacks.ts": [
        "import {getTranslations} from 'next-intl/server';",
        "type Read = (key: string) => string;",
        "function invoke(callback: Read) { return callback('status'); }",
        "const fallback = (_key: string) => 'local';",
        "async function translator(): Promise<Read> { return (await getTranslations('test')) as Read; }",
        "export async function run() {",
        "  const t = await translator();",
        "  invoke(t);",
        "  invoke(fallback);",
        "  t('title');",
        "}",
        "export function callbackFromOutside(callback: typeof fallback) { return callback('title'); }",
        "function reassigned(callback: Read, other: Read) { callback = other; return callback('title'); }",
        "export function unknown(other: Read) { return reassigned(fallback, other); }",
        "export function missingAwait() { const fn = translator() as unknown as Read; return fn('title'); }",
        "export function partlyKnown(callback: Read) { return callback('title'); }",
        "export function knownCaller() { return partlyKnown(fallback); }",
        "function build(): {translate: Read} { return { translate: (_key) => 'label' }; }",
        "export const objectCall = () => { const copy = build(); return copy.translate('label'); };",
        "export const changed = () => { const copy = build(); copy.translate = fallback; return copy.translate('label'); };"
      ].join("\n")
    });
    const index = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(index.graph.entities.map((entity) => [entity.id, entity.name]));
    const introduced = (line: number) => index.graph.edges.filter((edge) => edge.relation === "may_call" &&
      edge.evidence.some((item) => item.location?.startLine === line &&
        item.detail === "Local call arguments and return values identify a possible call target."))
      .map((edge) => names.get(edge.target)).sort();
    expect(introduced(3)).toEqual(["fallback", "next-intl"]);
    expect(introduced(10)).toEqual(["next-intl"]);
    for (const line of [12, 13, 15]) expect(introduced(line)).toEqual([]);
    expect(introduced(16)).toEqual(["fallback"]);
    expect(introduced(19)).toEqual([expect.stringMatching(/^anonymous@18:/u)]);
    expect(introduced(20)).toEqual([]);
    expect(index.relationDiagnostics?.summary.primaryReasonTotals.some((item) =>
      item.primaryReason === "TS_CALL_TARGET_ABSENT" && item.count >= 3)).toBe(true);
  });

  it("recognizes Next request APIs and React transitions or events by their imported types", () => {
    const root = repository({
      "src/integrations.ts": [
        "import {cookies, headers} from 'next/headers';",
        "import {useRouter, useSearchParams} from 'next/navigation';",
        "import React, {useTransition, type FormEvent} from 'react';",
        "export async function read() {",
        "  const request = await headers();",
        "  request.get('referer')?.trim();",
        "  (await cookies()).get('ui')?.value.trim();",
        "}",
        "export function handle(event: FormEvent, other: React.KeyboardEvent) {",
        "  event.preventDefault();",
        "  other.stopPropagation();",
        "  const [, transition] = useTransition();",
        "  transition(() => useRouter().refresh());",
        "  useSearchParams()?.get('item')?.trim();",
        "}",
        "export const arbitrary = (input: any) => input.preventDefault();"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const sites = (target: string) => graph.edges.filter((edge) => edge.relation === "may_call" && names.get(edge.target) === target)
      .flatMap((edge) => edge.evidence.map((evidence) => evidence.location?.startLine));
    expect(sites("next")).toEqual(expect.arrayContaining([6, 7, 13, 14]));
    expect(sites("react")).toEqual(expect.arrayContaining([10, 11, 13]));
    expect(sites("runtime:ecmascript")).toEqual(expect.arrayContaining([6, 7, 14]));
    expect(sites("react")).not.toContain(16);
  });

  it("follows pg namespace types and actual arguments of local helpers to package methods", () => {
    const root = repository({
      "package.json": "{}",
      "types.ts": [
        "import driver from 'pg';",
        "import type {PoolClient} from 'pg';",
        "export function byType(c: driver.Client) { return c.query('select 1'); }",
        "export function pooled(c: PoolClient) { return c.query('select 1'); }",
        "export function other(c: {query(): void}) { c.query(); }",
        "const fake: {query: driver.Client['query']} = {query: (() => 42) as any};",
        "function throughMock(value: any) { return value.query(); }",
        "throughMock(fake);"
      ].join("\n"),
      "helpers.mjs": [
        "import pg from 'pg';",
        "const client = new pg.Client();",
        "function read(value) { return value.query('select 1'); }",
        "function nested({connection: {client: value}}) { return value.query('select 2'); }",
        "function arbitrary(value) { return value.query(); }",
        "function changed(value) { value.query = () => 1; return value.query(); }",
        "read(client); nested({connection: {client}});",
        "arbitrary({query() { return 42; }}); changed(client);",
        "export function openInput(value) { return value.query('select 3'); }",
        "openInput(client);",
        "function mixed(value) { return value.query('select 4'); }",
        "mixed(client); mixed(globalThis.unverified);",
        "export function neverCalled(value) { return value.query(); }"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:development"]);
    const ids = new Set(result.graph.entities.filter(e => e.name === "pg" && e.kind === "external_service").map(e => e.id));
    const calls = result.graph.edges.filter(e => ids.has(e.target) && e.relation === "may_call")
      .flatMap(e => e.evidence.map(v => [v.location?.path, v.location?.startLine]));
    expect(calls.filter(([p]) => p === "types.ts").map(([,l]) => l)).toEqual(expect.arrayContaining([3,4]));
    expect(calls).not.toContainEqual(["types.ts",5]);
    expect(calls).not.toContainEqual(["types.ts",7]);
    const lines = calls.filter(([p]) => p === "helpers.mjs").map(([,l]) => l);
    expect(lines).toEqual(expect.arrayContaining([3,4,9,11]));
    for (const line of [5,6,13]) expect(lines).not.toContain(line);
    const uncovered = (body: string) => {
      const fixture = repository({"package.json": "{}", "file.mjs": [
        "import pg from 'pg';", "const client = new pg.Client();", body, "read(client);"
      ].join("\n")});
      return new AtlasEngine().index(fixture, ["node:development"]).relationDiagnostics?.summary.primaryReasonTotals
        .find(item => item.primaryReason === "TS_CALL_TARGET_ABSENT")?.count ?? 0;
    };
    expect(uncovered("function read(value) { return value.query('select 1'); }")).toBe(0);
    expect(uncovered("export function read(value) { return value.query('select 1'); }")).toBeGreaterThan(0);
  });

  it("traces concrete arguments through value imports and keeps exported callers open", () => {
    const root = repository({
      "package.json": "{}",
      "helpers.mjs": [
        "export function direct(value) { return value.query(); }",
        "export function nested({connection: {db}}) { return db.query(); }",
        "export function forwarded(value) { return value.query(); }",
        "export function unknown(value) { return value.query(); }",
        "export function castOnly(value) { return value.query(); }",
        "export function wrongScope(value) { return value.query(); }",
        "export function overwritten(value) { return value.query(); }",
        "export function dynamic(value) { return value.query(); }",
        "export function otherName(value) { return value.end(); }",
        ...["factory", "once", "branch", "multiple", "later", "deferred", "promise"].map(name =>
          `export function ${name}(value) { return value.query(); }`)
      ].join("\n"),
      "bridge.mjs": "import {forwarded} from './helpers.mjs'; export function bridge({db}) { forwarded(db); }",
      "driver.ts": [
        "import pg from 'pg';",
        "import {direct as use, castOnly, wrongScope, overwritten, otherName} from './helpers.mjs';",
        "import {bridge} from './bridge.mjs';",
        "const db = new pg.Client();",
        "use(db); bridge({db}); otherName(db);",
        "const {nested: next} = await import('./helpers.mjs'); next({connection: {db}});",
        "const ns = await import('./helpers.mjs'); ns.dynamic(db);",
        "const fake = {} as pg.Client; castOnly(fake);",
        "function shadow(wrongScope: Function) { wrongScope(db); }",
        "const changed = new pg.Client(); changed.query = (() => {}) as any; overwritten(changed);",
        "const other = await import('./' + 'helpers.mjs'); other.unknown(db);",
        "async function make() { const c = new pg.Client(); await c.connect(); return c; }",
        "const made = await make(); ns.factory(made);",
        "let once; once = new pg.Client(); if (Date.now()) { ns.once(once); }",
        "let branch; if (Date.now()) { branch = new pg.Client(); } ns.branch(branch);",
        "let multiple; multiple = new pg.Client(); multiple = fake; ns.multiple(multiple);",
        "let later; ns.later(later); later = new pg.Client();",
        "let deferred; deferred = new pg.Client(); function callback() { ns.deferred(deferred); }",
        "const promise = make(); ns.promise(promise);"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:development"]);
    const pg = result.graph.entities.find(e => e.name === "pg" && e.kind === "external_service");
    const lines = result.graph.edges.filter(e => e.target === pg?.id && e.relation === "may_call")
      .flatMap(e => e.evidence.filter(v => v.location?.path === "helpers.mjs" && v.confidence === "may")
        .map(v => v.location!.startLine));
    expect(new Set(lines)).toEqual(new Set([1, 2, 3, 8, 9, 10, 11]));
    expect(result.relationDiagnostics?.summary.primaryReasonTotals.find(
      row => row.primaryReason === "TS_CALL_ARGUMENT_TARGET_SET_OPEN")?.count).toBe(7);
  });

  it("traces value arguments through named and star re-exports without crossing ambiguous or type-only exports", () => {
    const root = repository({
      "package.json": "{}",
      "driver.ts": [
        "import pg from 'pg';",
        "import * as exports from './barrel';",
        "import {left as ambiguous} from './ambiguous';",
        "import {typeOnly} from './types';",
        "import {typeStar} from './type-star';",
        "import {cyclic} from './cycle-a';",
        "import def from './default';",
        "const db = new pg.Client();",
        "exports.alias(db); exports.star(db); exports.local(db); exports.short(db);",
        "ambiguous(db); typeOnly(db); typeStar(db); cyclic(db); def(db);"
      ].join("\n"),
      "functions.ts": [
        "export function primary(db) { return db.query(); }",
        "export function star(db) { return db.query(); }",
        "export function local(db) { return db.query(); }",
        "export function left(db) { return db.query(); }",
        "export function typeOnly(db) { return db.query(); }",
        "export function typeStar(db) { return db.query(); }",
        "export function cyclic(db) { return db.query(); }",
        "export function short(db) { return db.query(); }",
        "export function defaultTarget(db) { return db.query(); }"
      ].join("\n"),
      "barrel.ts": "export * from './middle';",
      "middle.ts": [
        "export {primary as alias, star} from './functions';",
        "import {local as internal} from './functions';",
        "export {internal as local};",
        "import {short} from './functions'; export {short};"
      ].join("\n"),
      "ambiguous.ts": "export * from './functions'; export * from './other';",
      "other.ts": "export function left(db) { return db.query(); }",
      "types.ts": "export type {typeOnly} from './functions';",
      "type-star.ts": "export type * from './functions';",
      "cycle-a.ts": "export * from './cycle-b'; export * from './functions';",
      "cycle-b.ts": "export * from './cycle-a';",
      "default.ts": "import {defaultTarget} from './functions'; export default defaultTarget;"
    });
    const result = new AtlasEngine().index(root, ["node:development"]);
    const pg = result.graph.entities.find(entity => entity.name === "pg" && entity.kind === "external_service");
    const lines = result.graph.edges.filter(edge => edge.target === pg?.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence.filter(value => value.location?.path === "functions.ts")
        .map(value => value.location!.startLine));
    expect(new Set(lines)).toEqual(new Set([1, 2, 3, 7, 8, 9]));
    expect(result.graph.edges.some(edge => edge.target === pg?.id && edge.evidence.some(
      value => value.location?.path === "other.ts"))).toBe(false);
    expect(result.relationDiagnostics?.summary.primaryReasonTotals.find(
      row => row.primaryReason === "TS_CALL_ARGUMENT_TARGET_SET_OPEN")?.count).toBe(6);
  });

  it("preserves earlier direct argument evidence when a barrel has many callers", () => {
    const root = repository({
      "package.json": "{}",
      "a-barrel-user.ts": [
        "import {run} from './barrel';",
        ...Array.from({length: 32}, () => "run(globalThis.unproven);")
      ].join("\n"),
      "barrel.ts": "export {run} from './helper';",
      "helper.ts": "export function run(value) { return value.query(); }",
      "z-direct-user.ts": "import pg from 'pg'; import {run} from './helper'; run(new pg.Client());"
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const pg = graph.entities.find(entity => entity.name === "pg" && entity.kind === "external_service");
    expect(graph.edges.some(edge => edge.target === pg?.id && edge.relation === "may_call" &&
      edge.evidence.some(value => value.location?.path === "helper.ts"))).toBe(true);
  });

  it("follows a React state setter passed as a JSX callback", () => {
    const root = repository({
      "package.json": "{}",
      "Form.tsx": [
        "import {useState as state} from 'react';",
        "function Dialog({onClose}) { return <button onClick={() => onClose(false)} />; }",
        "function UnknownDialog({onClose}) { return <button onClick={() => onClose(false)} />; }",
        "export function Form({make}) {",
        "  const [, setOpen] = state(true);",
        "  const [, unknown] = make(true);",
        "  return <><Dialog onClose={setOpen} /><UnknownDialog onClose={unknown} /></>;",
        "}"
      ].join("\n"),
      "direct-mutation.ts": "const proto = Array.prototype; Object.defineProperty(proto, Symbol.iterator, {value: custom});",
      "bridge.ts": "import './direct-mutation';",
      "blocked.tsx": [
        "import './bridge';",
        "import {useState} from 'react';",
        "function Dialog({onClose}) { return <button onClick={() => onClose(false)} />; }",
        "export function Form() { const [, setter] = useState(true); return <Dialog onClose={setter} />; }"
      ].join("\n"),
      "blocked-package.tsx": [
        "import React, {useState} from 'react';",
        "modify(React);",
        "function Dialog({onClose}) { return <button onClick={() => onClose(false)} />; }",
        "export function Form() { const [, setter] = useState(true); return <Dialog onClose={setter} />; }"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const react = graph.entities.find(entity => entity.name === "react" && entity.kind === "external_service");
    expect(react).toBeDefined();
    const lines = graph.edges.filter(edge => edge.target === react?.id && edge.relation === "may_call")
      .flatMap(edge => edge.evidence.filter(value => value.location?.path === "Form.tsx")
        .map(value => value.location!.startLine));
    expect(lines).toContain(2);
    expect(lines).not.toContain(3);
    expect(graph.edges.some(edge => edge.target === react?.id && edge.relation === "may_call" &&
      edge.evidence.some(value => value.location?.path.startsWith("blocked") && value.location.startLine === 3)))
      .toBe(false);
  });

  it("correlates guarded dynamic registry entries with the context of their own runner invocation", () => {
    const driver = (label: string, assertion: string, source: string, before = "") => [
      "import assert from 'node:assert/strict'; import pg from 'pg'; import {dispatch} from './runner.mjs';",
      // A write to another property produces a synthetic JS declaration for the ambient process.
      "process.env.FIXTURE = 'local';",
      "const choices = process.argv.slice(2).filter(x => x.length).map(x => x.slice(1));",
      "const fake = {ok() {}};",
      assertion + ".ok(choices.every(k => ['" + label + "'].includes(k)));",
      before,
      "const batch = [];",
      "for (const id of choices) {",
      "  const ns = await import(`./task-${id}.mjs`);",
      "  batch.push({invoke: ns.work});",
      "}",
      "await dispatch({jobs: batch, channel: " + source + "});"
    ].join("\n");
    const files: Record<string, string> = {
      "package.json": "{}",
      "runner.mjs": [
        "export async function dispatch({jobs: todo, channel: chosen}) {",
        "  const env = {store: chosen};",
        "  for (const job of todo) { await job.invoke(env); }",
        "}"
      ].join("\n"),
      "separate-entry.mjs": "process.argv = []; export {};",
      "first.mjs": driver("alpha", "assert", "new pg.Client()"),
      "second.mjs": driver("beta", "assert", "{}"),
      "wrong-assert.mjs": driver("gamma", "fake", "new pg.Client()"),
      "mutated.mjs": driver("delta", "assert", "new pg.Client()", "choices.push('omega');"),
      "missing.mjs": driver("missing", "assert", "new pg.Client()"),
      "lookalike.mjs": driver("epsilon", "assert", "new pg.Client()").replace(
        "process.argv.slice(2).filter(x => x.length).map(x => x.slice(1))",
        "{ every: () => true, *[Symbol.iterator]() { yield 'unused'; } }")
    };
    for (const label of ["alpha", "beta", "gamma", "delta", "omega", "epsilon", "unused"])
      files["task-" + label + ".mjs"] = "export function work({store: handle}) { return handle.query(); }";
    const {graph} = new AtlasEngine().index(repository(files), ["node:development"]);
    const pg = graph.entities.find(e => e.kind === "external_service" && e.name === "pg")!;
    const calls = graph.edges.filter(e => e.relation === "may_call");
    const importsFrom = (path: string) => graph.edges.filter(e => e.relation === "imports" &&
      e.evidence.some(v => v.location?.path === path && v.confidence === "may"))
      .map(e => graph.entities.find(t => t.id === e.target)?.attributes.path);
    expect(importsFrom("first.mjs")).toContain("task-alpha.mjs");
    expect(importsFrom("first.mjs")).not.toContain("task-beta.mjs");
    expect(importsFrom("wrong-assert.mjs")).not.toContain("task-gamma.mjs");
    expect(importsFrom("mutated.mjs")).not.toContain("task-delta.mjs");
    expect(importsFrom("lookalike.mjs")).not.toContain("task-epsilon.mjs");
    const jobs = graph.entities.filter(e => e.kind === "symbol" && e.name === "work");
    const selected = jobs.filter(job => calls.some(e => e.target === job.id &&
      e.evidence.some(v => v.location?.path === "runner.mjs" && v.confidence === "may")));
    expect(selected.map(e => e.attributes.path).sort()).toEqual(["task-alpha.mjs", "task-beta.mjs"]);
    expect(jobs.filter(job => calls.some(e => e.source === job.id && e.target === pg.id))
      .map(e => e.attributes.path)).toEqual(["task-alpha.mjs"]);
    expect(graph.edges.filter(e => e.relation === "calls" && selected.some(s => s.id === e.target ||
      (e.source === s.id && e.target === pg.id)))).toEqual([]);
  });

  it("keeps computed module/export pairs correlated and traces actual arguments through ESM namespace loaders", () => {
    const rows = "export function alpha({storage}) {storage.query()}\nexport function beta({storage}) {storage.query()}";
    const root = repository({
      "package.json": '{"type":"module"}',
      "jobs/a.mjs": rows,
      "jobs/b.mjs": rows,
      "jobs/plain.mjs": "export function connect({storage}) {storage.query()}",
      "jobs/driver.mjs": "export function start({storage}) {storage.query()}",
      "jobs/overridden.mjs": "export {default} from './default.mjs'; export function start({storage}) {storage.query()}",
      "jobs/default.mjs": "export default {start() {}}",
      "jobs/replaced.mjs": "export function start({storage}) {storage.query()} start=() => {};",
      "jobs/mutated.mjs": "export function start({storage}) {storage.query()}",
      "scripts/patched.mjs": [
        "import {fileURLToPath,pathToFileURL} from 'node:url'; import path from 'node:path'; import pg from 'pg';",
        "path.join=()=>'/elsewhere'; const base=fileURLToPath(new URL('../',import.meta.url));",
        "const {start}=await import(pathToFileURL(path.join(base,'jobs/mutated.mjs'))); start({storage:new pg.Client()});"
      ].join("\n"),
      "jobs/x.mjs": "export function useX(cb) {cb()}",
      "jobs/y.mjs": "export function useY(cb) {cb()}",
      "scripts/varying.mjs": [
        "function first(){} function second(){}",
        "for(const [part,key] of [['x','useX'],['y','useY']]) {",
        " const ns=await import('../jobs/'+part+'.mjs');",
        " await ns[key](part==='x' ? first : second);",
        "}"
      ].join("\n"),
      "scripts/tuple.mjs": [
        "import pg from 'pg'; const storage=new pg.Client();",
        "for(const [part,key] of [['a','alpha'],['b','beta']]) {",
        " const ns=await import('../jobs/'+part+'.mjs');",
        " await ns[key]({storage});",
        "}",
        "for(const [part,key] of [['a','beta']]) {",
        " const ns=await import('../jobs/'+part+'.mjs');",
        " for(const key of process.argv) await ns[key]({storage});",
        "}",
        "for(const [part,key] of [['a','beta'],['b','alpha']]) {",
        " const ns=await import('../jobs/'+part+'.mjs');",
        " if(part==='a') await ns[key]({storage});",
        "}",
        "for(const [part,key] of [['a','beta'],['b','alpha']]) {",
        " const ns=await import('../jobs/'+part+'.mjs');",
        " await ns[key]({storage}); break;",
        "}"
      ].join("\n"),
      "scripts/load.mjs": [
        "import pg from 'pg'; import {fileURLToPath,pathToFileURL} from 'node:url'; import path from 'node:path';",
        "const base=fileURLToPath(new URL('../',import.meta.url)); const storage=new pg.Client();",
        "const load=async relative=>{const m=await import(pathToFileURL(base+'/'+relative));return m.default??m;};",
        "const {start: run}=await load('jobs/driver.mjs'); run({storage});",
        "const {start: other}=await load('jobs/overridden.mjs'); other({storage});",
        "const ns=await import('../jobs/plain.mjs'); const {connect: execute}=ns.default??ns; execute({storage});",
        "const target=path.join(base,'jobs/driver.mjs'); const {start: direct}=await import(pathToFileURL(target)); direct({storage});",
        "const unknown=path.join(process.cwd(),'jobs/driver.mjs'); const {start: opaque}=await import(pathToFileURL(unknown)); opaque({storage});",
        "const changed=await import('../jobs/replaced.mjs'); const {start: replaced}=changed.default??changed; replaced({storage});"
      ].join("\n")
    });
    const {graph} = new AtlasEngine().index(root, ["node:development"]);
    const entities = new Map(graph.entities.map(e => [e.id, e]));
    const targets = (file: string, line: number) => new Set(graph.edges.filter(e => e.relation === "may_call" &&
      entities.get(e.target)?.kind === "symbol" && e.evidence.some(v => v.location?.path === file && v.location.startLine === line))
      .map(e => {const t = entities.get(e.target)!; return t.attributes.path + "#" + t.name;}));
    expect(targets("scripts/tuple.mjs", 4)).toEqual(new Set(["jobs/a.mjs#alpha","jobs/b.mjs#beta"]));
    expect(targets("scripts/tuple.mjs", 8)).toEqual(new Set());
    expect(targets("scripts/tuple.mjs", 12)).toEqual(new Set());
    expect(targets("scripts/tuple.mjs", 16)).toEqual(new Set());
    expect(targets("scripts/load.mjs", 4)).toContain("jobs/driver.mjs#start");
    expect(targets("scripts/load.mjs", 5)).not.toContain("jobs/overridden.mjs#start");
    expect(targets("scripts/load.mjs", 6)).toContain("jobs/plain.mjs#connect");
    expect(targets("scripts/load.mjs", 7)).toContain("jobs/driver.mjs#start");
    expect(targets("scripts/load.mjs", 8)).not.toContain("jobs/driver.mjs#start");
    expect(targets("scripts/load.mjs", 9)).not.toContain("jobs/replaced.mjs#start");
    expect(targets("scripts/patched.mjs", 3)).not.toContain("jobs/mutated.mjs#start");
    expect(targets("scripts/varying.mjs", 4)).toEqual(new Set(["jobs/x.mjs#useX","jobs/y.mjs#useY"]));
    expect(targets("jobs/x.mjs", 1)).not.toContain("scripts/varying.mjs#second");
    expect(targets("jobs/y.mjs", 1)).not.toContain("scripts/varying.mjs#first");
    const pg = graph.entities.find(e => e.kind === "external_service" && e.name === "pg")!.id;
    const consumers = graph.edges.filter(e => e.target === pg && e.relation === "may_call")
      .map(e => entities.get(e.source)!).filter(s => String(s.attributes.path).startsWith("jobs/"));
    expect(new Set(consumers.map(s => s.attributes.path + "#" + s.name))).toEqual(new Set([
      "jobs/a.mjs#alpha","jobs/b.mjs#beta","jobs/plain.mjs#connect","jobs/driver.mjs#start"
    ]));
  });

  it("traces observed constructor arguments through wrappers, own fields and imported factories", () => {
    const files: Record<string, string> = {
      "package.json": "{}",
      "sink.mjs": Array.from({length: 12}, (_, i) =>
        `export function sink${i}(db) { return db.query(); }`).join("\n"),
      "factory.mjs": "import pg from 'pg'; export async function make() { return {db: new pg.Client()}; } " +
        "export function choose(flag) { if (flag) return new pg.Client(); return {query(){}}; }",
      "wrap.mjs": [
        "import {sink2,sink3,sink4,sink5} from './sink.mjs';",
        "export function forward(input) { const {db: copied} = input; sink2(copied); read({...input, label: 1}); }",
        "function read({db}) { sink3(db); }",
        "export function override(input) { const obj = {...input, db: {query(){}}}; sink4(obj.db); }",
        "export function inherited(input) { readCopy({...input}); }",
        "function readCopy(copy) { sink5(copy); }"
      ].join("\n"),
      "entry.mjs": [
        "import {createRequire} from 'node:module'; import {make,choose} from './factory.mjs';",
        "import {forward,override,inherited} from './wrap.mjs'; import {sink0,sink1,sink6,sink7,sink8,sink10,sink11} from './sink.mjs';",
        "const require = createRequire(import.meta.url); const {Client} = require('pg');",
        "let db; db = new Client(); sink0(db); forward({db}); override({db}); inherited(db);",
        "let result; result = await make(); sink1(result.db);",
        "function invoke(cb) { let value; value = new Client(); cb(value); }",
        "invoke(value => sink6(value));",
        "function pair(value, cb) { cb(value); } pair(db, () => {}); pair({}, v => sink7(v));",
        "function dead(cb) { throw Error(); cb(new Client()); } dead(v => sink8(v));",
        "sink10(choose(false)); function exits(cb) { if(true) return; cb(new Client()); } exits(v => sink11(v));"
      ].join("\n"),
      "cast.ts": "import {Buffer} from 'node:buffer'; import pg from 'pg'; import {sink9} from './sink.mjs'; " +
        "const Wrong = Buffer as unknown as typeof pg.Client; sink9(new Wrong());"
    };
    const {graph} = new AtlasEngine().index(repository(files), ["node:development"]);
    const pg = graph.entities.find(e => e.kind === "external_service" && e.name === "pg")!;
    const sites = graph.edges.filter(e => e.target === pg.id && ["calls", "may_call"].includes(e.relation))
      .flatMap(e => e.evidence.filter(v => v.location?.path === "sink.mjs").map(v => v.location!.startLine));
    expect(new Set(sites)).toEqual(new Set([1, 2, 3, 4, 7]));
  });

  it("tracks a client's injected factory without crossing callers or treating a replaced query as the package method", () => {
    const files: Record<string, string> = {"package.json": "{}"};
    const entry: string[] = ["import pg from 'pg'; const connect = async () => { const c = new pg.Client(); await c.connect(); return c; };"];
    const add = (name: string, body: string, invocation = "{connect}", prefix = "") => {
      files[name + ".mjs"] = [
        "export async function work({connect, flag}) {",
        "  const read = client => client.query();",
        body,
        "}"
      ].join("\n");
      entry.push(`import {work as ${name}} from './${name}.mjs'; ${prefix} ${name}(${invocation});`);
    };
    const setup = "  const value = await connect(); ";
    add("valid", setup + "read(value);");
    add("multiple", setup + "read(value);");
    entry.push("multiple({connect: () => ({query(){}})});");
    add("changed", setup + "const other = value; other.query = () => 0; read(value);");
    add("localMutation", setup + "const reset = x => x.query = () => 0; reset(value); read(value);");
    add("defined", setup + "Object.defineProperty(value, 'query', {value: () => 0}); read(value);");
    add("noAwait", "  const value = connect(); read(value);");
    add("unreachable", setup + "throw Error(); read(value);");
    add("guarded", setup + "if (flag) read(value);", "{connect, flag: false}");
    add("deadCaller", setup + "read(value);", "{connect}", "if (false)");
    entry.push("const changedFactory = () => { const c = new pg.Client(); const alias = c; alias.query = () => 0; return c; };");
    add("changedFactoryResult", setup + "read(value);", "{connect: changedFactory}");
    entry.push("const mixedFactory = () => { if (Math.random()) return new pg.Client(); return {}; };");
    add("mixed", setup + "read(value);", "{connect: mixedFactory}");
    files["entry.mjs"] = entry.join("\n");
    const {graph} = new AtlasEngine().index(repository(files), ["node:development"]);
    const pg = graph.entities.find(e => e.kind === "external_service" && e.name === "pg")!;
    const witnesses = graph.edges.filter(e => e.target === pg.id && ["calls", "may_call"].includes(e.relation))
      .flatMap(e => e.evidence.filter(v => v.location?.startLine === 2 && v.location.path !== "entry.mjs")
        .map(v => [v.location!.path, e.relation, v.confidence]));
    expect(witnesses).toEqual([["valid.mjs", "may_call", "may"]]);
  });

  it("proves Node package calls through CommonJS, createRequire, and the ambient Buffer", () => {
    const root = repository({
      "package.json": "{}",
      "data.json": "{\"ok\":true}",
      "scripts/anchored.mjs": [
        "import {createRequire} from 'node:module'; import path from 'node:path'; import {fileURLToPath} from 'node:url';",
        "const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');",
        "const require = createRequire(path.join(root, 'package.json'));",
        "const {chromium} = require('playwright');",
        "const browser = await chromium.launch();",
        "export const page = await browser.newPage();",
        "export const data = require('./data.json');",
        "export const shadow = (require) => require('playwright').chromium.launch();"
      ].join("\n"),
      "scripts/node-calls.cjs": [
        "require('dotenv').config({path: 'fixture.env'});",
        "const {Pool} = require('pg');",
        "exports.read = async () => {",
        "  const pool = new Pool();",
        "  const {rows} = await pool.query('select 1');",
        "  const text = Buffer.from(' data ', 'utf8').toString().trim();",
        "  return rows.map(() => text);",
        "};",
        "exports.shadow = (require, Buffer) => require('dotenv').config(Buffer.from('untyped'));"
      ].join("\n"),
      "scripts/package.mjs": [
        "import {createRequire as makeRequire} from 'node:module';",
        "const load = makeRequire(import.meta.url);",
        "const {Client} = load('pg');",
        "export async function run() {",
        "  const client = new Client();",
        "  await client.connect();",
        "  return (await client.query('select 1')).rows.map(x => x);",
        "}",
        "export const shadow = (load) => load('dotenv').config();"
      ].join("\n"),
      "src/route.ts": [
        "import {NextRequest, NextResponse} from 'next/server';",
        "import {z} from 'zod';",
        "export function POST(request: NextRequest) {",
        "  const key = request.headers.get('x-example');",
        "  return NextResponse.json({key});",
        "}",
        "export const numeric = z.number().int().safe();"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test", "browser:test"]);
    const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const at = (target: string, file: string, line: number, relation = "may_call") => graph.edges.filter((edge) =>
      names.get(edge.target) === target && edge.relation === relation).flatMap((edge) => edge.evidence.filter((item) =>
        item.location?.path === file && item.location.startLine === line));
    const cjs = "scripts/node-calls.cjs";
    const esm = "scripts/package.mjs";
    const anchored = "scripts/anchored.mjs";
    expect(graph.edges.some(edge => names.get(edge.target) === "playwright" &&
      edge.relation !== "imports" && edge.evidence.some(e => e.location?.path === anchored && e.location.startLine === 5))).toBe(true);
    expect(graph.edges.some(edge => names.get(edge.target) === "playwright" &&
      edge.evidence.some(e => e.location?.path === anchored && e.location.startLine === 8))).toBe(false);
    expect(graph.edges.some(edge => edge.relation === "imports" && edge.evidence.some(e =>
      e.location?.path === anchored && e.location.startLine === 7) && names.get(edge.target)?.includes("data.json"))).toBe(true);
    expect(at("dotenv", cjs, 1).map((item) => item.profile)).toEqual(["node:test"]);
    expect(at("pg", cjs, 5, "calls").some((item) => item.profile === "node:test")).toBe(true);
    expect(new Set(at("node:buffer", cjs, 6).map((item) => item.profile))).toEqual(new Set(["node:test"]));
    expect(at("runtime:ecmascript", cjs, 6).map((item) => item.profile)).toEqual(["node:test"]);
    expect(at("runtime:ecmascript", cjs, 7).map((item) => item.profile)).toEqual(["node:test"]);
    expect(at("dotenv", cjs, 9)).toHaveLength(0);
    expect(at("node:buffer", cjs, 9)).toHaveLength(0);
    expect(at("pg", esm, 3, "imports").length).toBeGreaterThan(0);
    expect(at("pg", esm, 6, "calls").some((item) => item.profile === "node:test")).toBe(true);
    expect(at("runtime:ecmascript", esm, 7).map((item) => item.profile)).toEqual(["node:test"]);
    expect(at("dotenv", esm, 9)).toHaveLength(0);
    expect(at("runtime:web", "src/route.ts", 4).length).toBeGreaterThan(0);
    expect(at("next", "src/route.ts", 5, "calls").length).toBeGreaterThan(0);
    expect(at("zod", "src/route.ts", 7).length).toBeGreaterThan(0);
  });

  it("keeps DOM calls unresolved when the containing project excludes that compiler library", () => {
    const root = repository({
      "tsconfig.json": JSON.stringify({ compilerOptions: { lib: ["ES2020"] } }),
      "src/source.ts": "export function lookup() { return document.getElementById('x')?.closest('div'); }"
    });
    const result = new AtlasEngine().index(root, ["node:test"]);
    expect(result.graph.entities.some((entity) => entity.name === "runtime:web")).toBe(false);
    expect(result.relationDiagnostics?.summary.primaryReasonTotals).toEqual(expect.arrayContaining([
      { primaryReason: "TS_CALL_TARGET_ABSENT", count: 1 },
      { primaryReason: "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED", count: 1 }
    ]));
  });
  it("traces lexical call alternatives, returned functions and fixed member keys", () => {
    const root = repository({
      "src/source.ts": [
        'const key = "run" as const;',
        "const first = () => 1;",
        "function second() { return 2; }",
        "const factory = () => () => first();",
        "export function caller(flag: boolean, dynamic: () => void, unknownKey: string) {",
        "  class Inner {",
        "    #helper() { return second(); }",
        "    [key]() { return this.#helper(); }",
        "  }",
        "  const service = new Inner();",
        "  service[key]();",
        "  (flag ? first : second)();",
        "  factory()();",
        "  (dynamic ?? second)();",
        "  service[unknownKey]();",
        "}"
      ].join("\n")
    });
    const result = new AtlasEngine().index(root, ["node:test"]);
    const graph = result.graph;
    const entities = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
    const calls = (line: number) => graph.edges.flatMap((edge) =>
      edge.evidence.some((evidence) => evidence.location?.startLine === line) &&
      (edge.relation === "calls" || edge.relation === "may_call")
        ? [{ relation: edge.relation, target: entities.get(edge.target) }]
        : []
    );
    expect(calls(8)).toContainEqual({ relation: "calls", target: expect.stringMatching(/Inner@.*\.#helper/u) });
    expect(calls(11)).toContainEqual({ relation: "calls", target: expect.stringMatching(/Inner@.*\.run/u) });
    expect(calls(12)).toEqual(expect.arrayContaining([
      { relation: "may_call", target: "first" }, { relation: "may_call", target: "second" }
    ]));
    expect(calls(13)).toContainEqual({ relation: "may_call", target: expect.stringMatching(/^anonymous@/u) });
    expect(calls(14)).toContainEqual({ relation: "may_call", target: "second" });
    expect(calls(15)).toEqual([]);
    expect(result.scope.unknownRelations).toBe(2);
  });

  it("infers standard members from local function and Promise results", () => {
    const root = repository({
      "src/source.ts": [
        "const values = async () => [1, 2];",
        "function number(): number { return 4; }",
        "export async function caller() {",
        "  values().then(() => number());",
        "  return (await values()).map(n => n);",
        "}",
        "export function printer() { return number().toFixed(2).trim(); }",
        "function shadow(Promise: { resolve(): unknown }) { return Promise.resolve().then(() => 1); }"
      ].join("\n")
    });
    const { graph, scope } = new AtlasEngine().index(root, ["node:test"]);
    const runtime = graph.entities.find((entity) => entity.name === "runtime:ecmascript")!;
    const runtimeLocations = graph.edges.filter((edge) => edge.target === runtime.id)
      .flatMap((edge) => edge.evidence.map((evidence) => evidence.location?.startLine));
    expect(runtimeLocations).toEqual(expect.arrayContaining([4, 5, 7]));
    expect(runtimeLocations).not.toContain(8);
    expect(scope.unknownRelations).toBeGreaterThan(0);
  });
  it("traces array-producing Promise combinators and numeric array or string methods", () => {
    const root = repository({
      "src/check.ts": [
        "export async function check(values: Promise<string>[]) {",
        "  const all = await Promise.all(values);",
        "  const results = await Promise.allSettled(values);",
        "  all.map(x => x);", "  results.filter(x => x);",
        "  all.indexOf('a').toFixed(1);", "  'abc'.indexOf('b').toString();",
        "  const one = await Promise.race(values);", "  one.map(x => x);", "}",
        "async function shadow(Promise: any) {",
        "  const custom = await Promise.all([]);", "  custom.filter(Boolean);", "}"
      ].join("\n")
    });
    const { graph } = new AtlasEngine().index(root, ["node:test"]);
    const runtime = graph.entities.find((entity) => entity.name === "runtime:ecmascript")!;
    const sites = graph.edges.filter((edge) => edge.target === runtime.id)
      .flatMap((edge) => edge.evidence.map((item) => item.location?.startLine));
    expect(sites).toEqual(expect.arrayContaining([4, 5, 6, 7]));
    expect(sites).not.toContain(9);
    expect(sites).not.toContain(13);
  });

  it("attributes every current graph-builder predicate without semantic drift", () => {
    const root = repository({
      "src/source.ts": "export const source = true;\n",
      "src/target.ts": "export const target = true;\n"
    });
    const workspace = discoverGitWorkspace(root);
    const profiles = parseProfiles(["node:test"]);
    const inputs = workspace.inputs.filter(
      (input) => input.state === "present"
    );
    const source = inputs.find((input) => input.path === "src/source.ts")!;
    const target = inputs.find((input) => input.path === "src/target.ts")!;
    const facts = branchFacts(source.contentHash, target.contentHash);

    const legacy = buildTypeScriptGraph(workspace, profiles, inputs, facts);
    const generationId = createAnalysisGraphBuilder(
      workspace,
      profiles
    ).snapshotId;
    const accumulator = createRelationDiagnosticAccumulator({
      projectId: workspace.identity.projectId,
      worktreeId: workspace.identity.worktreeId,
      profiles: profiles.map((profile) => profile.id),
      generationId
    });
    const attributed = buildTypeScriptGraph(
      workspace,
      profiles,
      inputs,
      facts,
      { relationDiagnostics: accumulator }
    );
    const summary = accumulator.finalize().summary;

    expect(attributed.unknownRelations).toBe(10);
    expect(summary.totalAttempts).toBe(10);
    expect(semanticGraphSignature(attributed.graph)).toBe(
      semanticGraphSignature(legacy.graph)
    );
    expect(attributed.graph.entities).toEqual(legacy.graph.entities);
    expect(attributed.graph.edges).toEqual(legacy.graph.edges);
    expect(attributed.unknownRelations).toBe(legacy.unknownRelations);
    expect(Object.fromEntries(summary.primaryReasonTotals.map((item) => [
      item.primaryReason,
      item.count
    ]))).toEqual({
      TS_CALL_CALLER_ABSENT: 1,
      TS_CALL_CALLER_AND_TARGET_ABSENT: 1,
      TS_CALL_TARGET_ABSENT: 1,
      TS_IMPORT_BINDING_EXPORT_ABSENT: 2,
      TS_IMPORT_TARGET_UNRESOLVED: 2,
      TS_LOCAL_EXPORT_SYMBOL_ABSENT: 1,
      TS_REEXPORT_REQUESTED_EXPORT_ABSENT: 1,
      TS_REEXPORT_TARGET_EXPORT_MAP_UNAVAILABLE: 1
    });
  });

  it("globally reconciles engine totals and preserves uninstrumented producers", () => {
    const root = repository({
      "src/main.ts": [
        "export function run(dynamicTarget: string) { unknownCall(); return import(dynamicTarget); }",
        ""
      ].join("\n"),
      "src/target.ts": "export const target = true;\n"
    });
    const extension: AtlasGraphExtension = {
      snapshotKeys: ["relation-diagnostic-test-extension-v1"],
      contribute() {
        return {
          unknownRelations: 5,
          unknownRelationContributions: [
            {
              producerId: "supabase_application_database",
              producerVersion: "3",
              primaryReason: "UNATTRIBUTED",
              count: 2,
              facets: RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS
            },
            {
              producerId: "nextjs_route_action_test",
              producerVersion: "2",
              primaryReason: "UNATTRIBUTED",
              count: 3,
              facets: RELATION_DIAGNOSTIC_UNATTRIBUTED_FACETS
            }
          ]
        };
      }
    };
    const index = new AtlasEngine().index(
      root,
      ["node:test"],
      "full",
      SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
      [],
      { bindings: [] },
      [extension]
    );
    const summary = index.relationDiagnostics?.summary;
    expect(summary).toBeDefined();
    expect(summary?.totalAttempts).toBe(index.scope.unknownRelations);
    expect(summary?.producerTotals.reduce(
      (sum, item) => sum + item.count,
      0
    )).toBe(index.scope.unknownRelations);
    expect(summary?.primaryReasonTotals.reduce(
      (sum, item) => sum + item.count,
      0
    )).toBe(index.scope.unknownRelations);
    expect(summary?.producerTotals).toEqual(expect.arrayContaining([
      expect.objectContaining({
        producerId: "typescript_extractor",
        producerVersion: "2"
      }),
      expect.objectContaining({
        producerId: "typescript_graph_builder",
        producerVersion: "4"
      }),
      {
        producerId: "supabase_application_database",
        producerVersion: "3",
        count: 2
      },
      {
        producerId: "nextjs_route_action_test",
        producerVersion: "2",
        count: 3
      }
    ]));
    expect(summary?.primaryReasonTotals).toContainEqual({
      primaryReason: "UNATTRIBUTED",
      count: 5
    });
  });

  it("fails closed when an extension count lacks exact producer attribution", () => {
    const root = repository({
      "src/main.ts": "export const main = true;\n"
    });
    const invalid: AtlasGraphExtension = {
      snapshotKeys: ["invalid-relation-diagnostic-extension"],
      contribute() {
        return { unknownRelations: 1 };
      }
    };
    expect(() => new AtlasEngine().index(
      root,
      ["node:test"],
      "full",
      SOURCE_ONLY_ANALYSIS_CONTEXT_ID,
      [],
      { bindings: [] },
      [invalid]
    )).toThrow(/extension relation diagnostic reconciliation/u);
  });
});
