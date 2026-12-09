import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [manifestPath, outputPath] = process.argv.slice(2);
if (!manifestPath || !outputPath)
  throw new Error("Usage: node scripts/benchmark-project-workflow.mjs <manifest.json> <report.json>");
const suite = JSON.parse(readFileSync(manifestPath, "utf8"));
const plugin = fileURLToPath(new URL("../dist/plugins/impact-atlas/", import.meta.url));
const release = JSON.parse(readFileSync(path.join(plugin, "release.json"), "utf8"));
if (typeof release !== "string" || !/^[a-f0-9]{64}$/u.test(release)) throw new Error("Invalid packaged release.");
const launcher = path.join(plugin, "releases", release, "server", "stdio-server.mjs");
const milliseconds = start => Math.round(performance.now() - start);

function source(root, candidate) {
  const file = realpathSync.native(path.resolve(root, candidate));
  const relative = path.relative(root, file);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("Source candidate escapes the project root.");
  return readFileSync(file, "utf8").split(/\r?\n/u);
}

function reads(root, files, cache = new Map()) {
  const result = [];
  for (const [file, ranges] of files) {
    const lines = cache.get(file) ?? source(root, file);
    if (!ranges.length) {
      result.push(lines);
      continue;
    }
    const offsets = new Set();
    for (const range of ranges) for (let line = range.startLine; line <= Math.min(range.endLine, lines.length); line++)
      if (line > 0) offsets.add(line - 1);
    result.push([...offsets].sort((a, b) => a - b).map(offset => lines[offset]));
  }
  return { filesOpened: files.size, linesRead: result.reduce((sum, lines) => sum + lines.length, 0),
    text: result.map(lines => lines.join("\n")).join("\n\n") };
}

function lexical(root, task) {
  let matches = "";
  try {
    matches = execFileSync("rg", ["--files-with-matches", "--null", "--fixed-strings",
      "--glob", "!**/node_modules/**", "--glob", "!**/*.md",
      ...task.anchorTerms.flatMap(term => ["-e", term]), "--", ...task.search],
    { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  return new Map(matches.split("\0").filter(Boolean).map(file => [file.replaceAll("\\", "/"), []]));
}

function score(actual, expected, negative = []) {
  const observed = new Set(actual);
  return { found: expected.filter(file => observed.has(file)),
    missed: expected.filter(file => !observed.has(file)),
    falsePositives: negative.filter(file => observed.has(file)),
    outsideOracle: [...observed].filter(file => !expected.includes(file) && !negative.includes(file)).length };
}

function textMetrics(...samples) {
  const texts = samples.map(sample => sample.text);
  let tokens;
  try {
    tokens = JSON.parse(execFileSync(process.env.ATLAS_BENCHMARK_PYTHON ?? "python", ["-X", "utf8", "-c",
      "import json,sys,tiktoken; e=tiktoken.get_encoding('o200k_base'); print(json.dumps([len(e.encode_ordinary(s)) for s in json.load(sys.stdin)]))"],
    { input: JSON.stringify(texts), encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }));
  } catch {
    // UTF-8 byte and line counts are available with or without the optional local tokenizer.
  }
  return samples.map(({ text, ...counts }, i) => ({ ...counts, textBytes: Buffer.byteLength(text),
    tokens: tokens?.[i] ?? null }));
}

async function benchmark(project) {
  const root = realpathSync.native(project.root);
  const stateHome = realpathSync.native(project.stateHome);
  const env = { ...getDefaultEnvironment(), IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON: JSON.stringify([root]),
    IMPACT_ATLAS_STATE_HOME: stateHome,
    ...(project.postgresBaseline && process.env.IMPACT_ATLAS_POSTGRES_BASELINE_JSON ?
      { IMPACT_ATLAS_POSTGRES_BASELINE_JSON: process.env.IMPACT_ATLAS_POSTGRES_BASELINE_JSON } : {}) };
  const client = new Client({ name: "atlas-project-workflow-benchmark", version: "1" });
  const startup = performance.now();
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [launcher], env, stderr: "pipe" }));
  const connectMs = milliseconds(startup);
  async function call(name, args) {
    const arguments_ = { root, ...args };
    const start = performance.now();
    const { structuredContent: envelope } = await client.callTool({ name, arguments: arguments_ }, undefined,
      { timeout: 240_000 });
    if (!envelope?.ok) throw new Error(JSON.stringify(envelope?.error ?? { name, ok: false }));
    if (envelope.runtime?.loadedRelease !== release) throw new Error("MCP did not load the pinned benchmark release.");
    return { data: envelope.data, runtime: envelope.runtime, ms: milliseconds(start),
      text: JSON.stringify({ request: arguments_, response: envelope }) };
  }
  try {
    const status = await call("atlas_status", { compact: true });
    const { data: initial } = status;
    if (initial.generationCompatibility !== "compatible" || initial.scope.overlayFreshness !== "fresh")
      throw new Error("Requires a fresh compatible pre-existing generation for " + project.name);
    const warm = await call("atlas_status", { compact: true });
    const tasks = [];
    for (const task of project.tasks) {
      const startLexical = performance.now();
      const lexicalFiles = lexical(root, task);
      const lexicalRead = reads(root, lexicalFiles);
      const lexicalMs = milliseconds(startLexical);
      const search = await call("atlas_impact", { paths: [task.description],
        workflow: { kind: "files", compact: true, atGeneration: initial.snapshotId } });
      const found = search.data.report.candidates ?? [];
      const matchedIndex = found.findIndex(candidate => candidate.name === task.symbol && candidate.path === task.declaration);
      const candidate = found[matchedIndex];
      const inventory = new Map(), opened = new Map(), cache = new Map();
      let tokensText = search.text, inventoryMs = 0, repeatedFirstPageMs = null, verdict, conditionalHttp;
      if (candidate) {
        const declaration = source(root, candidate.path);
        cache.set(candidate.path, declaration);
        if (!declaration[candidate.line - 1]?.includes(task.symbol.split(".").at(-1)))
          throw new Error("Source did not verify candidate " + candidate.name);
        opened.set(candidate.path, [{ startLine: Math.max(1, candidate.line - 2), endLine: candidate.line + 5 }]);
        const args = { paths: [candidate.id], workflow: { kind: "files", atGeneration: initial.snapshotId } };
        let cursor, first = true;
        do {
          const current = await call("atlas_impact", { ...args, workflow: { ...args.workflow, ...(cursor ? { cursor } : {}) } });
          inventoryMs += current.ms;
          tokensText += "\n" + current.text;
          const impact = current.data.report.impact;
          if (!impact || impact.generation !== initial.snapshotId || impact.page.offset !== inventory.size)
            throw new Error("Impact inventory changed for " + candidate.name);
          for (const row of impact.files) {
            if (inventory.has(row.path)) throw new Error("Duplicate impact file: " + row.path);
            inventory.set(row.path, row);
            if (!opened.has(row.path)) opened.set(row.path, (row.readSites ?? []).map(site => site.range));
          }
          cursor = impact.page.nextCursor;
          if (first) {
            const repeated = await call("atlas_impact", args);
            if (JSON.stringify(repeated.data.report) !== JSON.stringify(current.data.report))
              throw new Error("Repeated inventory differs for " + candidate.name);
            repeatedFirstPageMs = repeated.ms;
            first = false;
          }
          verdict = { completeness: impact.completeness, traversalTruncated: impact.traversalTruncated,
            files: impact.page.totalFiles, tests: impact.totalTests };
        } while (cursor);
        if (task.incomingHttp) {
          const deep = await call("atlas_impact", { paths: [candidate.id], workflow: { kind: "summary", incomingHttp: true } });
          conditionalHttp = { ms: deep.ms, ...deep.data.report.reports[0]?.coverage?.incomingHttp };
        }
      }
      const sourceStarted = performance.now();
      const atlasRead = reads(root, opened, cache);
      const sourceMs = milliseconds(sourceStarted);
      const [lexicalMetrics, atlasMetrics, wireMetrics] = textMetrics(lexicalRead, atlasRead, { text: tokensText });
      const tests = [...inventory.values()].filter(row => row.isTest).map(row => row.path);
      tasks.push({ description: task.description, expectedSymbol: task.symbol, rank: matchedIndex < 0 ? null : matchedIndex + 1,
        lexical: { ms: lexicalMs, ...lexicalMetrics, ...score(lexicalFiles.keys(), task.expectedFiles, task.negativeFiles),
          tests: score([...lexicalFiles.keys()].filter(file => task.expectedTests.includes(file) ||
            /(?:^|\/)(?:test|tests|androidTest)\/|\.(?:test|spec)\./u.test(file)), task.expectedTests) },
        atlas: { descriptionMs: search.ms, inventoryMs, sourceMs, repeatedFirstPageMs, ...atlasMetrics, wire: wireMetrics,
          ...score(inventory.keys(), task.expectedFiles, task.negativeFiles), tests: score(tests, task.expectedTests),
          verdict, conditionalHttp } });
    }
    const after = await call("atlas_status", { compact: true });
    if (after.data.snapshotId !== initial.snapshotId || after.data.scope.overlayId !== initial.scope.overlayId)
      throw new Error("Project changed during benchmark.");
    console.log(JSON.stringify({ project: project.name, coldStatusMs: status.ms, warmStatusMs: warm.ms, tasks: tasks.length }));
    return { name: project.name, generation: initial.snapshotId, revision: initial.scope.revision,
      overlay: initial.scope.overlayId, runtime: status.runtime, connectMs, coldStatusMs: status.ms,
      warmStatusMs: warm.ms, projectCoverage: initial.projectCoverage, tasks };
  } finally {
    await client.close();
  }
}

const projects = [];
for (const project of suite.projects) projects.push(await benchmark(project));
writeFileSync(outputPath, JSON.stringify({
  method: "Sequential fresh MCP processes on pre-existing read-only indices. Cold denotes a new process. The ripgrep baseline starts from known anchor terms and retains entire matched files. Atlas starts from a description and retains declaration and evidence ranges, or a full file when ranges are absent. File quality is scored only on the supplied positive and negative oracle. Tokens are local o200k_base counts; MCP wire includes structured requests and responses for search and inventory. Timings are individual wall-clock observations.",
  projects
}, null, 2) + "\n");
