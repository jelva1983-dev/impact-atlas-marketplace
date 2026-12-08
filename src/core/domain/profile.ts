export type RuntimeTarget = "node" | "browser" | "edge";
export type BuildMode = "development" | "test" | "production";
export type ProfileId = `${RuntimeTarget}:${BuildMode}`;

export interface AnalysisProfile {
  readonly id: ProfileId;
  readonly target: RuntimeTarget;
  readonly mode: BuildMode;
}

const targets = new Set<RuntimeTarget>(["node", "browser", "edge"]);
const modes = new Set<BuildMode>(["development", "test", "production"]);

export function parseProfile(value: string): AnalysisProfile {
  const [target, mode, extra] = value.split(":");

  if (
    extra !== undefined ||
    target === undefined ||
    mode === undefined ||
    !targets.has(target as RuntimeTarget) ||
    !modes.has(mode as BuildMode)
  ) {
    throw new Error(
      `Invalid profile "${value}". Expected <node|browser|edge>:<development|test|production>.`
    );
  }

  return {
    id: `${target}:${mode}` as ProfileId,
    target: target as RuntimeTarget,
    mode: mode as BuildMode
  };
}

export function parseProfiles(
  values: readonly string[] = ["node:development"]
): readonly AnalysisProfile[] {
  const profiles = values.map(parseProfile);
  const unique = new Map(profiles.map((profile) => [profile.id, profile]));
  return [...unique.values()];
}
