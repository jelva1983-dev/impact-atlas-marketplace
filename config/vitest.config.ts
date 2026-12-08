import { defineConfig } from "vitest/config";

const mcpIntegrationTest = "tests/unit/mcp-server.test.ts";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: [mcpIntegrationTest],
          maxWorkers: 2,
          testTimeout: 30_000,
          sequence: { groupOrder: 0 }
        }
      },
      {
        test: {
          name: "mcp-integration",
          environment: "node",
          include: [mcpIntegrationTest],
          maxWorkers: 1,
          testTimeout: 30_000,
          // Preserve parallel unit execution, then run the CPU-heavy MCP E2E
          // file without competing indexing workers.
          sequence: { groupOrder: 1 }
        }
      }
    ],
    coverage: {
      reporter: ["text", "json-summary"]
    }
  }
});
