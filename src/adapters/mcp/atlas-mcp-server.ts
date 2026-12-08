import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createAtlasMcpProtocol } from "./atlas-mcp-protocol.js";
import { AtlasMcpService } from "./atlas-mcp-service.js";

export { atlasMcpInstructions } from "./atlas-mcp-protocol.js";

export interface AtlasMcpServer {
  readonly server: McpServer;
  readonly service: AtlasMcpService;
}

export function createAtlasMcpServer(
  service = new AtlasMcpService()
): AtlasMcpServer {
  return { server: createAtlasMcpProtocol(() => service), service };
}
