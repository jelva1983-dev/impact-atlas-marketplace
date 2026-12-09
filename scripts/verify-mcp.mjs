import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  fileURLToPath,
  pathToFileURL
} from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, "..");
const pluginRoot = process.argv[2] === undefined
  ? path.join(projectRoot, "dist", "plugins", "impact-atlas")
  : path.resolve(process.argv[2]);
const expectedVersion = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8")).version;
const serverPath = path.join(
  pluginRoot,
  "server",
  "stdio-server.cjs"
);
const expectedTools = [
  "atlas_status",
  "atlas_impact",
  "atlas_explain",
  "atlas_path",
  "atlas_refresh"
];

function temporaryRoot(prefix) {
  return realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
}

const stateHome = temporaryRoot("impact-atlas-mcp-verification-");
const fixtureRoot = temporaryRoot("impact-atlas-mcp-fixture-");
const unauthorizedRoot = temporaryRoot("impact-atlas-mcp-unauthorized-");
mkdirSync(path.join(fixtureRoot, "src"));
mkdirSync(path.join(fixtureRoot, "supabase", "migrations"), {
  recursive: true
});
writeFileSync(
  path.join(fixtureRoot, "src", "dependency.ts"),
  "export const dependency = true;\n",
  "utf8"
);
writeFileSync(
  path.join(fixtureRoot, "src", "index.ts"),
  [
    'import { createClient } from "@supabase/supabase-js";',
    'export { dependency } from "./dependency.js";',
    "const database = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
    "const selectedRelation = process.env.SELECTED_RELATION;",
    "export function validateModule(bytes: Uint8Array<ArrayBuffer>) { return WebAssembly.validate(bytes); }",
    "database.from(selectedRelation).select('*');",
    "database.from('private_fixture_relation').select('*');",
    ""
  ].join("\n"),
  "utf8"
);
writeFileSync(
  path.join(fixtureRoot, "package.json"),
  JSON.stringify({
    private: true,
    dependencies: { "@supabase/supabase-js": "2.57.0" }
  }),
  "utf8"
);
writeFileSync(
  path.join(
    fixtureRoot,
    "supabase",
    "migrations",
    "202608160001_anchor.sql"
  ),
  "create table public.fixture_anchor (id bigint primary key);\n",
  "utf8"
);
execFileSync("git", ["init"], { cwd: fixtureRoot, stdio: "ignore" });
execFileSync("git", ["config", "user.email", "atlas@example.invalid"], {
  cwd: fixtureRoot,
  stdio: "ignore"
});
execFileSync("git", ["config", "user.name", "Impact Atlas MCP Verification"], {
  cwd: fixtureRoot,
  stdio: "ignore"
});
execFileSync("git", ["add", "."], { cwd: fixtureRoot, stdio: "ignore" });
execFileSync("git", ["commit", "-m", "fixture"], {
  cwd: fixtureRoot,
  stdio: "ignore"
});
execFileSync("git", ["init"], {
  cwd: unauthorizedRoot,
  stdio: "ignore"
});
const legacyStatePath = path.join(fixtureRoot, ".atlas");
const legacyStateBefore = treeSnapshot(legacyStatePath);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  cwd: path.dirname(path.dirname(serverPath)),
  env: {
    ...getDefaultEnvironment(),
    IMPACT_ATLAS_STATE_HOME: stateHome
  },
  stderr: "pipe",
  maxBufferSize: 1_048_576
});
const client = new Client(
  { name: "impact-atlas-verifier", version: "1.0.0" },
  { capabilities: { roots: { listChanged: false } } }
);
client.setRequestHandler(ListRootsRequestSchema, () => ({
  roots: [{ uri: pathToFileURL(fixtureRoot).href }]
}));
let currentStep = "connect";
let serverStderr = "";
transport.stderr?.on("data", (chunk) => {
  serverStderr += String(chunk);
});

function data(result, toolName) {
  if (
    result.isError ||
    result.structuredContent?.ok !== true ||
    typeof result.structuredContent.data !== "object"
  ) {
    throw new Error(
      `${toolName} failed: ${JSON.stringify(result.structuredContent ?? result.content)}`
    );
  }
  return result.structuredContent.data;
}

try {
  // Hold the startup Git result until initialize and tools/list both finish.
  // A synchronous Git probe or eager analyzer import fails this regression.
  const gate = path.join(stateHome, "startup-git.release");
  const probe = new Client({ name: "startup-verifier", version: "1" });
  const startupTransport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--import", pathToFileURL(path.join(projectRoot, "tests", "fixtures", "mcp-startup-hook.mjs")).href,
      path.join(projectRoot, "dist", "adapters", "mcp", "stdio-server.js")
    ],
    env: {
      ...getDefaultEnvironment(),
      IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON: JSON.stringify([fixtureRoot]),
      IMPACT_ATLAS_STATE_HOME: stateHome,
      ATLAS_TEST_GIT_GATE: gate
    },
    stderr: "inherit"
  });
  try {
    await probe.connect(startupTransport, { timeout: 10_000 });
    const catalog = await probe.listTools({}, { timeout: 10_000 });
    if (JSON.stringify(catalog.tools.map(tool => tool.name)) !== JSON.stringify(expectedTools) ||
        !existsSync(gate + ".started")) {
      throw new Error("MCP catalog did not negotiate during startup Git validation.");
    }
    const status = probe.callTool({ name: "atlas_status", arguments: { root: fixtureRoot } });
    const answered = await Promise.race([
      status.then(() => "tool"),
      probe.ping({ timeout: 10_000 }).then(() => "ping")
    ]);
    if (answered !== "ping") throw new Error("Tool ran before its startup root was validated.");
    writeFileSync(gate, "");
    data(await status, "atlas_status");
  } finally {
    writeFileSync(gate, "");
    await probe.close();
    rmSync(gate, { force: true });
    rmSync(gate + ".started", { force: true });
  }
  await client.connect(transport);
  currentStep = "list tools";
  if (client.getServerVersion()?.version !== expectedVersion) {
    throw new Error(`Packaged MCP version does not match package.json (${expectedVersion}).`);
  }
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name);
  if (JSON.stringify(names) !== JSON.stringify(expectedTools)) {
    throw new Error(`Unexpected MCP tools: ${JSON.stringify(names)}`);
  }
  currentStep = "refresh";
  const refresh = data(
    await client.callTool({
      name: "atlas_refresh",
      arguments: { root: fixtureRoot, mode: "incremental" }
    }),
    "atlas_refresh"
  );
  currentStep = "status";
  const statusResult = await client.callTool({
    name: "atlas_status",
    arguments: { root: fixtureRoot }
  });
  const status = data(statusResult, "atlas_status");
  const expectedRelease = JSON.parse(readFileSync(path.resolve(serverPath, "../../release.json"), "utf8"));
  const runtime = statusResult.structuredContent.runtime;
  if (runtime?.state !== "current" || runtime.loadedRelease !== expectedRelease ||
      runtime.installedRelease !== expectedRelease || status.projectCoverage?.index?.generation !== status.snapshotId)
    throw new Error("Status did not identify the loaded release and covered generation.");
  if (
    refresh.databaseReferenceDiagnostics?.totalCount !== 2 ||
    status.databaseReferenceDiagnostics?.totalCount !== 2 ||
    JSON.stringify(status.databaseReferenceDiagnostics).includes(
      "private_fixture_relation"
    )
  ) {
    throw new Error("Database reference diagnostics were not safely visible.");
  }
  currentStep = "impact";
  const impact = data(
    await client.callTool({
      name: "atlas_impact",
      arguments: {
        root: fixtureRoot,
        paths: ["src/index.ts"],
        maxDepth: 3,
        maxResults: 50
      }
    }),
    "atlas_impact"
  );
  currentStep = "packaged TypeScript library resolution";
  const wasm = data(await client.callTool({name:"atlas_explain", arguments:{
    root:fixtureRoot, entityId:"runtime:webassembly", maxResults:20
  }}), "atlas_explain");
  if (!wasm.incoming.some(edge => edge.evidence.some(evidence => evidence.location?.path === "src/index.ts" && evidence.location?.startLine === 5)))
    throw new Error("Packaged analyzer lost WebAssembly.validate from the TypeScript standard libraries.");
  currentStep = "file impact";
  const files = data(await client.callTool({name:"atlas_impact", arguments:{
    root:fixtureRoot, paths:["src/dependency.ts"], workflow:{kind:"files"}
  }}), "atlas_impact");
  if (files.snapshotId !== refresh.snapshotId || files.report.selection !== "resolved" ||
      !files.report.impact.files.some(row => row.path === "src/index.ts"))
    throw new Error("Packaged MCP file diagnosis lost its importing consumer.");
  currentStep = "compact impact batch";
  const compact = data(await client.callTool({name:"atlas_status", arguments:{
    root:fixtureRoot, compact:true
  }}), "atlas_status");
  if (compact.snapshotId !== status.snapshotId || compact.totals.indexedFiles !== status.statistics.indexedFiles)
    throw new Error("Compact status changed the indexed generation or source totals.");
  const summary = data(await client.callTool({name:"atlas_impact", arguments:{
    root:fixtureRoot, paths:["src/dependency.ts", "src/dependency.ts#dependency"], workflow:{kind:"summary"}
  }}), "atlas_impact");
  if (summary.report.reports.length !== 2 ||
      summary.report.reports[0].counts.files !== files.report.impact.page.totalFiles ||
      summary.report.reports.some(report => report.followUp?.workflow.atGeneration !== files.snapshotId))
    throw new Error("Compact impact lost file totals or generation-pinned follow-up.");
  currentStep = "explain";
  const explain = data(
    await client.callTool({
      name: "atlas_explain",
      arguments: {
        root: fixtureRoot,
        entityId: "src/index.ts",
        maxResults: 50
      }
    }),
    "atlas_explain"
  );
  currentStep = "path";
  const dependencyPath = data(
    await client.callTool({
      name: "atlas_path",
      arguments: {
        root: fixtureRoot,
        from: "src/index.ts",
        to: "src/dependency.ts",
        maxDepth: 10,
        maxResults: 50
      }
    }),
    "atlas_path"
  );
  currentStep = "unauthorized root";
  const unauthorized = await client.callTool({
    name: "atlas_status",
    arguments: { root: unauthorizedRoot }
  });
  if (
    unauthorized.isError !== true ||
    unauthorized.structuredContent?.ok !== false ||
    unauthorized.structuredContent.error?.code !==
      "WORKSPACE_NOT_AUTHORIZED"
  ) {
    throw new Error(
      `Unauthorized root was not denied: ${JSON.stringify(
        unauthorized.structuredContent ?? unauthorized.content
      )}`
    );
  }
  currentStep = "state ownership";
  if (readdirSync(stateHome).length === 0) {
    throw new Error("The packaged server did not use its application state home.");
  }
  if (
    JSON.stringify(treeSnapshot(legacyStatePath)) !==
    JSON.stringify(legacyStateBefore)
  ) {
    throw new Error("The packaged server changed repository-local .atlas state.");
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        server: client.getServerVersion(),
        capabilities: client.getServerCapabilities(),
        tools: names,
        snapshotId: refresh.snapshotId,
        indexed: status.indexed,
        calibration: status.calibration,
        completeness: impact.completeness,
        traversal: impact.traversal,
        explainedEntity: explain.entity?.name,
        pathFound: dependencyPath.found,
        unauthorizedRoot: "denied",
        repositoryLocalState: "unchanged"
      },
      null,
      2
    )}\n`
  );
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  throw new Error(
    `MCP verification failed during ${currentStep}: ${message}` +
      (serverStderr === "" ? "" : `\nServer stderr:\n${serverStderr}`)
  );
} finally {
  try {
    await client.close();
  } catch {
    // The primary verification error already explains a closed transport.
  }
  rmSync(stateHome, { recursive: true, force: true });
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(unauthorizedRoot, { recursive: true, force: true });
}

function treeSnapshot(root) {
  if (!existsSync(root)) {
    return [];
  }
  const entries = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      const metadata = statSync(absolute);
      entries.push([
        path.relative(root, absolute).replaceAll("\\", "/"),
        entry.isDirectory() ? "directory" : "file",
        metadata.size,
        metadata.mtimeMs
      ]);
      if (entry.isDirectory()) {
        visit(absolute);
      }
    }
  };
  visit(root);
  return entries.sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  );
}
