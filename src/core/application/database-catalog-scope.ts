import type {
  DatabaseCatalog,
  DatabaseWorkspaceContext
} from "../database/index.js";
import type { AnalysisProfile } from "../domain/index.js";
import type { Evidence } from "../domain/index.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import path from "node:path";

function catalogWorkspace(
  catalog: DatabaseCatalog
): DatabaseWorkspaceContext | undefined {
  if (catalog.context.kind === "workspace") {
    return catalog.context;
  }
  if (catalog.context.kind === "replay") {
    return catalog.context.workspace;
  }
  return undefined;
}

export function validateDatabaseCatalogScope(
  catalog: DatabaseCatalog,
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[]
): ReadonlySet<string> {
  const claimedPaths = new Set<string>();
  const context = catalogWorkspace(catalog);
  const expectedProfiles = profiles.map((profile) => profile.id).sort();
  if (context !== undefined) {
    const actualProfiles = [...context.profiles].sort();
    if (
      context.projectId !== workspace.identity.projectId ||
      context.revision !== workspace.identity.revision ||
      context.worktreeId !== workspace.identity.worktreeId ||
      context.overlayId !== workspace.identity.overlayId ||
      JSON.stringify(actualProfiles) !== JSON.stringify(expectedProfiles)
    ) {
      throw new TypeError(
        `Database catalog ${catalog.id} belongs to a different workspace scope.`
      );
    }
  }
  const presentPaths = new Set(
    workspace.inputs
      .filter((input) => input.state === "present")
      .map((input) => input.path)
  );
  const historicalPaths = new Set<string>();
  const expectedProvenance = {
    source_intent: "static_source",
    replayed: "replayed_schema",
    live: "live_introspection",
    observed: "runtime_observation"
  } as const;
  const validateEvidence = (evidence: readonly Evidence[]): void => {
    for (const item of evidence) {
      if (item.provenance !== expectedProvenance[catalog.layer]) {
        throw new TypeError(
          `Database catalog ${catalog.id} has incompatible evidence provenance.`
        );
      }
      if (
        context !== undefined &&
        (
          item.revision !== context.revision ||
          !context.profiles.includes(item.profile)
        )
      ) {
        throw new TypeError(
          `Database catalog ${catalog.id} has evidence from another workspace scope.`
        );
      }
      const candidate = item.location?.path;
      if (
        candidate === undefined ||
        catalog.layer === "live" ||
        catalog.layer === "observed" ||
        item.stale
      ) {
        continue;
      }
      const normalized = path.posix.normalize(candidate.replaceAll("\\", "/"));
      if (
        path.posix.isAbsolute(normalized) ||
        path.win32.isAbsolute(candidate) ||
        normalized !== candidate ||
        normalized === ".." ||
        normalized.startsWith("../")
      ) {
        throw new TypeError(
          `Database catalog ${catalog.id} has an invalid workspace evidence path.`
        );
      }
      if (!presentPaths.has(normalized)) {
        const { sourceRevision, sourceContentHash } = item;
        if (catalog.layer !== "source_intent" || sourceRevision === undefined ||
            sourceContentHash === undefined || !/^[a-f0-9]{64}$/u.test(sourceContentHash)) {
          throw new TypeError(`Database catalog ${catalog.id} has an invalid workspace evidence path.`);
        }
        const key = JSON.stringify([normalized, sourceRevision, sourceContentHash]);
        if (!historicalPaths.has(key)) {
          const blob = readGitRevisionFile(workspace.identity.root, sourceRevision, normalized, 4 * 1024 * 1024);
          if (sha256(blob) !== sourceContentHash) {
            throw new TypeError(`Database catalog ${catalog.id} has invalid historical Git evidence.`);
          }
          historicalPaths.add(key);
        }
        continue;
      }
      claimedPaths.add(normalized);
    }
  };
  for (const object of catalog.objects) {
    validateEvidence(object.evidence);
    for (const reference of object.references) {
      validateEvidence(reference.evidence);
    }
  }
  return claimedPaths;
}
import { sha256 } from "../infrastructure/hash.js";
import { readGitRevisionFile } from "../workspace/git-workspace.js";
