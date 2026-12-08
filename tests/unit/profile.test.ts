import { describe, expect, it } from "vitest";

import { parseProfile, parseProfiles } from "../../src/core/index.js";

describe("analysis profiles", () => {
  it("models every Phase 1 runtime target and build mode combination", () => {
    const targets = ["node", "browser", "edge"] as const;
    const modes = ["development", "test", "production"] as const;
    const profiles = targets.flatMap((target) =>
      modes.map((mode) => parseProfile(`${target}:${mode}`))
    );

    expect(profiles).toHaveLength(9);
    expect(profiles.map((profile) => profile.id)).toContain(
      "edge:production"
    );
    expect(
      parseProfiles(["node:test", "node:test", "browser:development"])
    ).toHaveLength(2);
  });

  it("rejects unknown or incomplete profiles", () => {
    expect(() => parseProfile("worker:production")).toThrow(
      "Invalid profile"
    );
    expect(() => parseProfile("node")).toThrow("Invalid profile");
  });
});
