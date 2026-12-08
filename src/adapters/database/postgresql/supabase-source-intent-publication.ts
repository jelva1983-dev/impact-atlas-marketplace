import {
  analysisContextIdForDatabaseCatalogs
} from "../../../core/application/analysis-context.js";
import type {
  ApplicationQueryResolutionPolicy
} from "../../../core/application/application-query-linker.js";
import type {
  AtlasIndex,
  IndexMode
} from "../../../core/application/atlas-engine.js";
import {
  LocalAtlasDaemon,
  type PublishedIndex
} from "../../../core/application/local-atlas-daemon.js";
import type { DatabaseCatalog } from "../../../core/database/index.js";
import { parseProfiles } from "../../../core/domain/profile.js";
import type {
  GitWorkspaceSnapshot
} from "../../../core/workspace/git-workspace.js";
import {
  reduceSupabaseSourceIntent,
  type PostgresSourceIntentLimits,
  type PostgresSourceIntentReductionResult,
  type PostgresSourceIntentSnapshot
} from "./postgres-source-intent-reducer.js";
import { discoverSupabaseProjects } from "./supabase-project-discovery.js";
import type {
  SupabaseProjectDiscoveryOptions,
  SupabaseProjectDiscoveryResult
} from "./supabase-project-types.js";

export type SupabaseSourceIntentDiscoveryLimits = Omit<
  SupabaseProjectDiscoveryOptions,
  "profile" | "revision" | "root" | "validFrom"
>;

export interface SupabaseSourceIntentPublicationInput {
  readonly daemon: LocalAtlasDaemon;
  readonly workspace: GitWorkspaceSnapshot;
  readonly profileValues?: readonly string[];
  readonly mode?: IndexMode;
  readonly discoveryLimits?: SupabaseSourceIntentDiscoveryLimits;
  readonly reducerLimits?: PostgresSourceIntentLimits;
  readonly priorSnapshots?: ReadonlyMap<string, PostgresSourceIntentSnapshot>;
  readonly applicationQueryPolicy?: ApplicationQueryResolutionPolicy;
  readonly beforePublish?: (index: AtlasIndex) => void;
}

export interface SupabaseSourceIntentPublicationResult {
  readonly analysisContextId: string;
  readonly catalogs: readonly DatabaseCatalog[];
  readonly discovery: SupabaseProjectDiscoveryResult;
  readonly reductions: readonly PostgresSourceIntentReductionResult[];
  readonly publication: PublishedIndex;
}

const DEFAULT_APPLICATION_QUERY_POLICY: ApplicationQueryResolutionPolicy = {
  bindings: []
};

/**
 * Publishes one workspace generation only after every admitted Supabase
 * project has produced a bounded source-intent catalog.
 */
export async function publishSupabaseSourceIntent(
  input: SupabaseSourceIntentPublicationInput
): Promise<SupabaseSourceIntentPublicationResult> {
  const profileValues = input.profileValues ?? ["node:development"];
  const profiles = parseProfiles(profileValues);
  const discoveryProfile = profiles[0];
  if (discoveryProfile === undefined) {
    throw new Error(
      "Supabase source-intent publication requires at least one profile."
    );
  }

  const workspace = input.workspace;
  const discovery = discoverSupabaseProjects(workspace.inputs, {
    root: workspace.identity.root,
    revision: workspace.identity.revision,
    profile: discoveryProfile.id,
    validFrom: workspace.identity.generatedAt,
    ...input.discoveryLimits
  });
  if (!discovery.complete || discovery.projects.length === 0) {
    throw new Error(
      "Supabase source-intent discovery is incomplete; publication refused."
    );
  }

  const context = {
    kind: "workspace" as const,
    projectId: workspace.identity.projectId,
    revision: workspace.identity.revision,
    worktreeId: workspace.identity.worktreeId,
    overlayId: workspace.identity.overlayId,
    profiles: profiles.map((profile) => profile.id)
  };
  const reductions = discovery.projects.map((project) => {
    const priorSnapshot = input.priorSnapshots?.get(project.rootPath);
    return reduceSupabaseSourceIntent({
      project,
      workspaceInputs: workspace.inputs,
      root: workspace.identity.root,
      context,
      generatedAt: workspace.identity.generatedAt,
      ...(input.reducerLimits === undefined
        ? {}
        : { limits: input.reducerLimits }),
      ...(priorSnapshot === undefined ? {} : { priorSnapshot })
    });
  });
  if (reductions.some((reduction) =>
    reduction.catalog === undefined ||
    reduction.snapshot === undefined ||
    reduction.truncated
  )) {
    throw new Error(
      "Supabase source-intent reduction is not publishable; publication refused."
    );
  }

  const catalogs = reductions.map((reduction) =>
    reduction.catalog as DatabaseCatalog
  );
  const analysisContextId =
    analysisContextIdForDatabaseCatalogs(catalogs);
  const publication = await input.daemon.indexAndPublish(
    workspace.identity.root,
    profileValues,
    input.mode ?? "incremental",
    analysisContextId,
    catalogs,
    input.applicationQueryPolicy ?? DEFAULT_APPLICATION_QUERY_POLICY,
    input.beforePublish
  );

  return Object.freeze({
    analysisContextId,
    catalogs: Object.freeze(catalogs),
    discovery,
    reductions: Object.freeze(reductions),
    publication
  });
}
