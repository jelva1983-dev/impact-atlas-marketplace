import type {
  AnalysisProfile,
  Evidence
} from "../domain/index.js";
import {
  TYPESCRIPT_EXTRACTOR_ID,
  TYPESCRIPT_EXTRACTOR_VERSION,
  type ImportFact
} from "../extraction/typescript-extractor.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";

export function matchingImportProfiles(
  profiles: readonly AnalysisProfile[],
  importFact: Pick<ImportFact, "profileConstraint">
): readonly AnalysisProfile[] {
  const constraint = importFact.profileConstraint;
  if (constraint === undefined) {
    return profiles;
  }
  return profiles.filter(
    (profile) =>
      (constraint.modes === undefined ||
        constraint.modes.includes(profile.mode)) &&
      (constraint.targets === undefined ||
        constraint.targets.includes(profile.target))
  );
}

export function typescriptGraphEvidence(
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  location: Evidence["location"],
  options: {
    readonly confidence?: Evidence["confidence"];
    readonly detail?: string;
    readonly kind?: Evidence["kind"];
  } = {}
): readonly Evidence[] {
  return profiles.map((profile) => ({
    kind: options.kind ?? "resolved",
    confidence: options.confidence ?? "confirmed",
    extractorId: TYPESCRIPT_EXTRACTOR_ID,
    extractorVersion: TYPESCRIPT_EXTRACTOR_VERSION,
    revision: workspace.identity.revision,
    profile: profile.id,
    provenance: "static_source",
    validFrom: workspace.identity.generatedAt,
    stale: false,
    ...(location === undefined ? {} : { location }),
    ...(options.detail === undefined ? {} : { detail: options.detail })
  }));
}
