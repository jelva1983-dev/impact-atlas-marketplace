import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const cliPath = path.join(projectRoot, "dist", "cli", "index.js");
const mcpPath = path.join(
  projectRoot,
  "dist",
  "plugins",
  "impact-atlas",
  "server",
  "stdio-server.cjs"
);
const fixtureRoot = mkdtempSync(
  path.join(tmpdir(), "impact-atlas-diagnostic-rollback-repo-")
);
const cliStateHome = mkdtempSync(
  path.join(tmpdir(), "impact-atlas-diagnostic-rollback-cli-")
);
const mcpStateHome = mkdtempSync(
  path.join(tmpdir(), "impact-atlas-diagnostic-rollback-mcp-")
);
const expectedTools = [
  "atlas_status",
  "atlas_impact",
  "atlas_explain",
  "atlas_path",
  "atlas_refresh"
];

function git(...args) {
  execFileSync("git", args, { cwd: fixtureRoot, stdio: "ignore" });
}

function diagnosticState(databasePath, snapshotId) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare(
      `SELECT metadata_json, semantic_hash
       FROM generations WHERE snapshot_id = ?`
    ).get(snapshotId);
    if (row === undefined) {
      throw new Error("Expected packaged generation is missing.");
    }
    const metadata = JSON.parse(row.metadata_json);
    return {
      semanticHash: row.semantic_hash,
      hasSummary: metadata.relationDiagnostics !== undefined,
      availability:
        metadata.relationDiagnostics === undefined
          ? metadata.relationDiagnosticAvailability?.state ?? "legacy"
          : "available",
      schemaVersion: Number(
        database.prepare("PRAGMA user_version").get().user_version
      ),
      tableNames: database.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      ).all().map((item) => item.name)
    };
  } finally {
    database.close();
  }
}

function runCli(mode, args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      IMPACT_ATLAS_STATE_HOME: cliStateHome,
      IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE: mode
    },
    maxBuffer: 2 * 1024 * 1024
  });
  if (result.status !== expectedStatus) {
    throw new Error(
      `CLI mode ${mode} exited ${String(result.status)}: ${result.stderr}`
    );
  }
  return result;
}

async function runMcp(mode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath],
    cwd: path.dirname(path.dirname(mcpPath)),
    env: {
      ...getDefaultEnvironment(),
      IMPACT_ATLAS_STATE_HOME: mcpStateHome,
      IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE: mode
    },
    stderr: "pipe",
    maxBufferSize: 1_048_576
  });
  const client = new Client(
    { name: "impact-atlas-rollback-verifier", version: "1.0.0" },
    { capabilities: { roots: { listChanged: false } } }
  );
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: [{ uri: pathToFileURL(fixtureRoot).href }]
  }));
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((item) => item.name);
    if (JSON.stringify(tools) !== JSON.stringify(expectedTools)) {
      throw new Error(`Unexpected MCP tools: ${JSON.stringify(tools)}`);
    }
    const result = await client.callTool({
      name: "atlas_refresh",
      arguments: { root: fixtureRoot, mode: "incremental" }
    });
    const data = result.structuredContent?.data;
    if (
      result.isError || result.structuredContent?.ok !== true ||
      typeof data !== "object" || data === null ||
      typeof data.snapshotId !== "string"
    ) {
      throw new Error(`MCP refresh failed: ${JSON.stringify(result)}`);
    }
    return { snapshotId: data.snapshotId, tools };
  } finally {
    await client.close();
  }
}

try {
  git("init");
  git("config", "user.email", "atlas@example.invalid");
  git("config", "user.name", "Impact Atlas Rollback Verification");
  mkdirSync(path.join(fixtureRoot, "src"));
  writeFileSync(
    path.join(fixtureRoot, "src", "index.ts"),
    "export function run() { missing(); }\n",
    "utf8"
  );
  git("add", ".");
  git("commit", "-m", "fixture");

  const cliEnabled = JSON.parse(runCli(
    "enabled",
    ["index", "--root", fixtureRoot, "--full"]
  ).stdout);
  const cliEnabledState = diagnosticState(
    cliEnabled.databasePath,
    cliEnabled.snapshotId
  );
  const cliDisabled = JSON.parse(runCli(
    "diagnostics_disabled",
    ["index", "--root", fixtureRoot, "--full"]
  ).stdout);
  const cliDisabledState = diagnosticState(
    cliDisabled.databasePath,
    cliDisabled.snapshotId
  );
  const cliReenabled = JSON.parse(runCli(
    "enabled",
    ["index", "--root", fixtureRoot, "--full"]
  ).stdout);
  const cliReenabledState = diagnosticState(
    cliReenabled.databasePath,
    cliReenabled.snapshotId
  );
  const invalid = runCli(
    "INVALID_MODE_CANARY",
    ["doctor"],
    1
  );

  const mcpEnabled = await runMcp("enabled");
  const mcpDatabasePath = cliEnabled.databasePath.replace(
    cliStateHome,
    mcpStateHome
  );
  const mcpEnabledState = diagnosticState(
    mcpDatabasePath,
    mcpEnabled.snapshotId
  );
  const mcpDisabled = await runMcp("diagnostics_disabled");
  const mcpDisabledState = diagnosticState(
    mcpDatabasePath,
    mcpDisabled.snapshotId
  );
  const mcpReenabled = await runMcp("enabled");
  const mcpReenabledState = diagnosticState(
    mcpDatabasePath,
    mcpReenabled.snapshotId
  );

  for (const [label, enabled, disabled, reenabled] of [
    ["CLI", cliEnabledState, cliDisabledState, cliReenabledState],
    ["MCP", mcpEnabledState, mcpDisabledState, mcpReenabledState]
  ]) {
    if (
      enabled.availability !== "available" || !enabled.hasSummary ||
      disabled.availability !== "diagnostics_disabled" ||
      disabled.hasSummary || reenabled.availability !== "available" ||
      !reenabled.hasSummary || enabled.semanticHash !== disabled.semanticHash ||
      enabled.semanticHash !== reenabled.semanticHash ||
      enabled.schemaVersion !== 6 || disabled.schemaVersion !== 6 ||
      JSON.stringify(enabled.tableNames) !== JSON.stringify(disabled.tableNames)
    ) {
      throw new Error(`${label} diagnostic rollback state matrix failed.`);
    }
  }
  if (
    cliEnabled.snapshotId === cliDisabled.snapshotId ||
    cliEnabled.snapshotId !== cliReenabled.snapshotId ||
    mcpEnabled.snapshotId === mcpDisabled.snapshotId ||
    mcpEnabled.snapshotId !== mcpReenabled.snapshotId ||
    !invalid.stderr.includes("IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE") ||
    invalid.stderr.includes("INVALID_MODE_CANARY") ||
    existsSync(path.join(fixtureRoot, ".atlas"))
  ) {
    throw new Error("Packaged diagnostic rollback identity/safety gate failed.");
  }

  process.stdout.write(`${JSON.stringify({
    configurationKey: "IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE",
    modes: ["enabled", "diagnostics_disabled", "enabled"],
    cli: {
      snapshots: [
        cliEnabled.snapshotId,
        cliDisabled.snapshotId,
        cliReenabled.snapshotId
      ],
      states: [cliEnabledState, cliDisabledState, cliReenabledState]
    },
    mcp: {
      snapshots: [
        mcpEnabled.snapshotId,
        mcpDisabled.snapshotId,
        mcpReenabled.snapshotId
      ],
      states: [mcpEnabledState, mcpDisabledState, mcpReenabledState],
      tools: mcpEnabled.tools
    },
    invalidMode: "rejected_without_echo",
    repositoryLocalState: "absent"
  }, null, 2)}\n`);
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(cliStateHome, { recursive: true, force: true });
  rmSync(mcpStateHome, { recursive: true, force: true });
}
