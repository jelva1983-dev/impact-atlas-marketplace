import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";

// Explicit opt-in for repository-native self-checks only. Keep the identity of
// the full Git inventory for freshness, and separate the graph by analysis ID.
export const selfProfile = "impact-atlas-self-v1";

export function selfWorkspace(snapshot: GitWorkspaceSnapshot): GitWorkspaceSnapshot {
  const present = new Set(snapshot.inputs.filter(i => i.state === "present").map(i => i.path));
  for (const required of ["package.json", "src/core/application/atlas-engine.ts",
    "src/plugins/impact-atlas/.codex-plugin/plugin.json", "plugins/impact-atlas/release.json"]) {
    if (!present.has(required)) throw new Error("Self profile requires an Impact Atlas checkout.");
  }
  const excludedInputs = [...snapshot.excludedInputs];
  const inputs = snapshot.inputs.filter(input => {
    if (!/^plugins\/impact-atlas\/releases\/[0-9a-f]{64}\/(?:hooks|server)\//u.test(input.path)) return true;
    excludedInputs.push({path:input.path, kind:input.kind,
      reason:"Packaged runtime excluded by the self profile. Verify the built plugin separately."});
    return false;
  });
  return {...snapshot, inputs, excludedInputs};
}
