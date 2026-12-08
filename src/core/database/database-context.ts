import type {
  DatabaseCatalogContext,
  DatabaseCatalogLayer,
  DatabaseEnvironmentContext,
  DatabaseObservedContext,
  DatabaseReplayContext,
  DatabaseWorkspaceContext
} from "./database-ir.js";
import { compareCodePoints } from "./canonical-database-json.js";

const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

function text(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 512 ||
    CONTROL_CHARACTER.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function workspace(
  context: DatabaseWorkspaceContext
): DatabaseWorkspaceContext {
  if (context.profiles.length === 0 || context.profiles.length > 64) {
    throw new TypeError("Database workspace profiles are invalid.");
  }
  return {
    kind: "workspace",
    projectId: text(context.projectId, "Database project identity"),
    revision: text(context.revision, "Database revision identity"),
    worktreeId: text(context.worktreeId, "Database worktree identity"),
    overlayId: text(context.overlayId, "Database overlay identity"),
    profiles: [...new Set(context.profiles.map((profile) =>
      text(profile, "Database profile")
    ))].sort(compareCodePoints)
  };
}

function environment(
  context: DatabaseEnvironmentContext
): DatabaseEnvironmentContext {
  if (context.authorization !== "explicit_read_only") {
    throw new TypeError(
      "Database environment authorization must be explicit and read-only."
    );
  }
  return {
    kind: "environment",
    environmentId: text(context.environmentId, "Database environment identity"),
    endpointFingerprint: text(
      context.endpointFingerprint,
      "Database endpoint fingerprint"
    ),
    databaseNameFingerprint: text(
      context.databaseNameFingerprint,
      "Database name fingerprint"
    ),
    authorization: "explicit_read_only",
    ...(context.roleFingerprint === undefined
      ? {}
      : {
        roleFingerprint: text(
          context.roleFingerprint,
          "Database role fingerprint"
        )
      })
  };
}

export function normalizeDatabaseCatalogContext(
  layer: DatabaseCatalogLayer,
  context: DatabaseCatalogContext
): DatabaseCatalogContext {
  if (layer === "source_intent" && context.kind === "workspace") {
    return workspace(context);
  }
  if (layer === "replayed" && context.kind === "replay") {
    if (context.disposable !== true) {
      throw new TypeError("Database replay context must be disposable.");
    }
    const normalized: DatabaseReplayContext = {
      kind: "replay",
      formatVersion: context.formatVersion,
      replayId: text(context.replayId, "Database replay identity"),
      disposable: true,
      manifestId: text(
        context.manifestId,
        "Database replay manifest identity"
      ),
      providerFingerprint: text(
        context.providerFingerprint,
        "Database replay provider fingerprint"
      ),
      engineFingerprint: text(
        context.engineFingerprint,
        "Database replay engine fingerprint"
      ),
      verification: context.verification,
      cleanup: context.cleanup,
      workspace: workspace(context.workspace)
    };
    if (
      context.formatVersion !== 1 ||
      context.verification !== "two_clean_runs" ||
      context.cleanup !== "verified"
    ) {
      throw new TypeError(
        "Database replay context requires verified two-run cleanup."
      );
    }
    return normalized;
  }
  if (layer === "live" && context.kind === "environment") {
    return environment(context);
  }
  if (layer === "observed" && context.kind === "observation") {
    const normalized: DatabaseObservedContext = {
      kind: "observation",
      environment: environment(context.environment),
      sourceId: text(context.sourceId, "Database observation source"),
      windowStart: text(context.windowStart, "Observation window start"),
      windowEnd: text(context.windowEnd, "Observation window end")
    };
    return normalized;
  }
  throw new TypeError(
    `Database catalog layer ${layer} is incompatible with context ${context.kind}.`
  );
}
