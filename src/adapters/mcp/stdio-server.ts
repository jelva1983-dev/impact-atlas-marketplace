#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createAtlasMcpProtocol } from "./atlas-mcp-protocol.js";
import { atlasRuntimeIdentity } from "./runtime-identity.js";
import { WorkspaceRootAuthorizer } from "./workspace-root-authorizer.js";
import type { AtlasMcpService } from "./atlas-mcp-service.js";
import {
  defaultAtlasStateRoot
} from "../sqlite/atlas-state-location.js";
import {
  createRefreshFailureJournal
} from "./refresh-failure-journal.js";
import { parseRelationDiagnosticMode } from
  "../../core/application/relation-diagnostic-mode.js";

function startupRoots(): readonly string[] {
  const encoded = process.env.IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON;
  if (encoded === undefined || encoded.trim() === "") {
    return [];
  }
  const parsed: unknown = JSON.parse(encoded);
  if (
    !Array.isArray(parsed) ||
    parsed.length > 32 ||
    !parsed.every((item) => typeof item === "string")
  ) {
    throw new Error(
      "IMPACT_ATLAS_AUTHORIZED_ROOTS_JSON must be a JSON array of at most 32 paths."
    );
  }
  return parsed;
}

async function main(): Promise<void> {
  const roots = startupRoots();
  const stateHome = process.env.IMPACT_ATLAS_STATE_HOME;
  const relationDiagnosticMode = parseRelationDiagnosticMode(
    process.env.IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE
  );
  const refreshFailureMode =
    process.env.IMPACT_ATLAS_REFRESH_FAILURE_JOURNAL_MODE;
  const refreshFailurePath =
    process.env.IMPACT_ATLAS_REFRESH_FAILURE_JOURNAL_PATH;
  if (
    refreshFailureMode !== undefined &&
    refreshFailureMode !== "disabled" &&
    refreshFailureMode !== "enabled"
  ) {
    throw new Error(
      "IMPACT_ATLAS_REFRESH_FAILURE_JOURNAL_MODE must be enabled or disabled."
    );
  }
  if (
    (refreshFailureMode === "enabled") !==
      (refreshFailurePath !== undefined && refreshFailurePath.trim() !== "")
  ) {
    throw new Error(
      "Private refresh failure journaling requires explicit enabled mode and path."
    );
  }
  const stateLocation = stateHome === undefined ? {} : { stateHome };
  const authority = WorkspaceRootAuthorizer.fromStartupRoots(roots);
  let service: AtlasMcpService | undefined;
  let loading: Promise<AtlasMcpService> | undefined;
  async function loadService(): Promise<AtlasMcpService> {
    const authorizer = await authority;
    const { AtlasMcpService } = await import("./atlas-mcp-service.js");
    service = new AtlasMcpService({
      relationDiagnosticMode,
      ...(stateHome === undefined ? {} : { stateLocation }),
      ...(refreshFailureMode !== "enabled" || refreshFailurePath === undefined
        ? {}
        : {
          refreshFailureObserverFactory: () => createRefreshFailureJournal({
            journalPath: refreshFailurePath,
            prohibitedRoots: [...roots, defaultAtlasStateRoot(stateLocation)]
          })
        })
    }, authorizer);
    return service;
  }
  const server = createAtlasMcpProtocol(() => loading ??= loadService(), atlasRuntimeIdentity(import.meta.url));
  const transport = new StdioServerTransport(
    process.stdin,
    process.stdout,
    { maxBufferSize: 1_048_576 }
  );
  const close = (): void => {
    service?.close();
  };
  process.once("beforeExit", close);
  process.once("SIGINT", () => {
    close();
    process.exitCode = 130;
  });
  process.once("SIGTERM", () => {
    close();
    process.exitCode = 143;
  });
  // An invalid configured root fails the entire session, including protocol roots.
  // The catalogue can be negotiated while valid roots are still being checked.
  const connected = server.connect(transport);
  try {
    await Promise.all([connected, authority]);
  } catch (error) {
    await server.close();
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Impact Atlas MCP startup failed: ${message}\n`);
  process.exitCode = 1;
});
