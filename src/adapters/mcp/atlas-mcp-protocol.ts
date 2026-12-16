import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  RootsListChangedNotificationSchema,
  type CallToolResult
} from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { impactAtlasVersion } from "../../version.js";

import type { AtlasMcpService } from "./atlas-mcp-service.js";
import { atlasRuntimeIdentity } from "./runtime-identity.js";
import {
  atlasExplainInputSchema,
  atlasExplainOutputSchema,
  atlasImpactInputSchema,
  atlasImpactOutputSchema,
  atlasPathInputSchema,
  atlasPathOutputSchema,
  atlasRefreshInputSchema,
  atlasRefreshOutputSchema,
  atlasStatusInputSchema,
  atlasStatusOutputSchema
} from "./tool-schemas.js";

export const atlasMcpInstructions =
  "Call atlas_status before impact analysis. Workspace roots must be authorized by the MCP client roots capability or trusted server startup configuration. On incompatibility, verify the connected server via capabilities.extractorVersions and compare status on a new configured connection. If versions are absent, differ, or only the new connection accepts that generation, reconnect before refreshing. If the current analyzer has no fresh, compatible generation, call atlas_refresh after approval. Treat incomplete completeness as blocking, preserve evidence confidence, and report truncation. Atlas writes only application-owned local state and operates locally.";

export function createAtlasMcpProtocol(
  getService: () => AtlasMcpService | Promise<AtlasMcpService>,
  runtime = atlasRuntimeIdentity()
): McpServer {
  const server = new McpServer(
    { name: "impact-atlas", version: impactAtlasVersion },
    { instructions: atlasMcpInstructions }
  );
  let protocolRootsNeedSync = true;
  server.server.setNotificationHandler(
    RootsListChangedNotificationSchema,
    () => {
      protocolRootsNeedSync = true;
    }
  );
  let syncing: Promise<void> | undefined;
  const readyService = async () => {
    const service = await getService();
    while (protocolRootsNeedSync || syncing) {
      if (!syncing) {
        protocolRootsNeedSync = false;
        syncing = synchronizeClientRoots(server, service).finally(() => {
          syncing = undefined;
        });
      }
      await syncing;
    }
    return service;
  };
  const respond = <T>(operation: () => T | Promise<T>) => toolResult(operation, runtime);

  server.registerTool(
    "atlas_status",
    {
      title: "Get Impact Atlas status",
      description:
        "Inspect the persisted graph generation, analyzer compatibility, workspace freshness, completeness, and Atlas capabilities. For a fresh snapshot, request functionPage or relationPage to inspect indexed symbols and unresolved sites.",
      inputSchema: atlasStatusInputSchema,
      outputSchema: atlasStatusOutputSchema,
      annotations: readOnlyAnnotations()
    },
    async (input) =>
      respond(async () => {
        const service = await readyService();
        return service.status(input);
      })
  );

  server.registerTool(
    "atlas_impact",
    {
      title: "Analyze change impact",
      description:
        "Find impacted entities. For one exact symbol start with summary miniMap:'auto'. Include known plannedFiles and, for signature changes, intent:'signature' before editing. Request includeTargetContext for verified source. Verify candidate tests separately.",
      inputSchema: atlasImpactInputSchema,
      outputSchema: atlasImpactOutputSchema,
      annotations: readOnlyAnnotations()
    },
    async (input) =>
      respond(async () => {
        const service = await readyService();
        return input.workflow ? service.workflow(input) : service.impact(input);
      })
  );

  server.registerTool(
    "atlas_explain",
    {
      title: "Explain an Atlas entity",
      description:
        "Return bounded incoming and outgoing dependency evidence for one path, unique name, or stable entity ID.",
      inputSchema: atlasExplainInputSchema,
      outputSchema: atlasExplainOutputSchema,
      annotations: readOnlyAnnotations()
    },
    async (input) =>
      respond(async () => {
        const service = await readyService();
        return service.explain(input);
      })
  );

  server.registerTool(
    "atlas_path",
    {
      title: "Find a dependency path",
      description:
        "Find one bounded directed evidence path between two indexed entities in the current immutable generation.",
      inputSchema: atlasPathInputSchema,
      outputSchema: atlasPathOutputSchema,
      annotations: readOnlyAnnotations()
    },
    async (input) =>
      respond(async () => {
        const service = await readyService();
        return service.path(input);
      })
  );

  server.registerTool(
    "atlas_refresh",
    {
      title: "Refresh the Impact Atlas index",
      description:
        "Publish a graph, verify a source link, import or remove a test trace, or acknowledge selected verified context. Writes only local Atlas state.",
      inputSchema: atlasRefreshInputSchema,
      outputSchema: atlasRefreshOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: true
      }
    },
    async (input) =>
      respond(async () => {
        const service = await readyService();
        if (input.contextCheck) return service.recordContextCheck(input, input.contextCheck);
        if (input.testTrace) return service.recordTestTrace(input, input.testTrace);
        return input.sourceLink === undefined
          ? service.refresh(input) : service.recordSourceLink(input, input.sourceLink);
      })
  );

  return server;
}

async function synchronizeClientRoots(
  server: McpServer,
  service: AtlasMcpService
): Promise<void> {
  if (server.server.getClientCapabilities()?.roots === undefined) {
    service.replaceProtocolRoots([]);
    return;
  }
  try {
    const response = await server.server.listRoots(
      {},
      { timeout: 5_000, maxTotalTimeout: 5_000 }
    );
    const roots: string[] = [];
    for (const root of response.roots.slice(0, 33)) {
      try {
        const url = new URL(root.uri);
        if (
          url.protocol === "file:" &&
          url.search === "" &&
          url.hash === ""
        ) {
          roots.push(fileURLToPath(url));
        }
      } catch {
        // Invalid and non-file client roots never become filesystem authority.
      }
    }
    service.replaceProtocolRoots(roots);
  } catch {
    service.replaceProtocolRoots([]);
  }
}

function readOnlyAnnotations() {
  return {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true
  } as const;
}

async function toolResult<T>(
  operation: () => T | Promise<T>,
  runtime: ReturnType<typeof atlasRuntimeIdentity>
): Promise<CallToolResult> {
  try {
    const data = await operation();
    const envelope = { ok: true as const, data, runtime: runtime() };
    return {
      structuredContent: envelope,
      content: [
        {
          type: "text",
          text: successSummary(data)
        }
      ]
    };
  } catch (error) {
    const { normalizeAtlasMcpError } = await import("./mcp-errors.js");
    const atlasError = normalizeAtlasMcpError(error);
    const envelope = { ok: false as const, error: atlasError };
    return {
      isError: true,
      structuredContent: envelope,
      content: [
        {
          type: "text",
          text: `${atlasError.code}: ${atlasError.message}`
        }
      ]
    };
  }
}

function successSummary(data: unknown): string {
  if (
    typeof data === "object" &&
    data !== null &&
    "completeness" in data &&
    typeof data.completeness === "object" &&
    data.completeness !== null &&
    "state" in data.completeness
  ) {
    return `Impact Atlas completed the request. Completeness: ${String(data.completeness.state)}.`;
  }
  return "Impact Atlas completed the request.";
}
