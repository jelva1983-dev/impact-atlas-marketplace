import { describe, expect, it } from "vitest";

import config from "../../config/vitest.config.js";

describe("complete-suite scheduling contract", () => {
  it("pins the complete unit suite to two workers before serialized MCP integration", () => {
    const resolved = config as unknown as {
      readonly test: {
        readonly environment: string;
        readonly include: readonly string[];
        readonly testTimeout: number;
        readonly projects: readonly unknown[];
      };
    };

    expect({
      environment: resolved.test.environment,
      include: resolved.test.include,
      testTimeout: resolved.test.testTimeout
    }).toEqual({
      environment: "node",
      include: ["tests/**/*.test.ts"],
      testTimeout: 30_000
    });

    expect(resolved.test.projects).toEqual([
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/unit/mcp-server.test.ts"],
          maxWorkers: 2,
          testTimeout: 30_000,
          sequence: { groupOrder: 0 }
        }
      },
      {
        test: {
          name: "mcp-integration",
          environment: "node",
          include: ["tests/unit/mcp-server.test.ts"],
          maxWorkers: 1,
          testTimeout: 30_000,
          sequence: { groupOrder: 1 }
        }
      }
    ]);
  });
});
