import type {
  AtlasRefreshProvenance,
  AtlasToolError
} from "./tool-contracts.js";
import {
  GraphEdgeConflictError,
  GraphEntityConflictError
} from "../../core/index.js";
import { GitWorkspaceTimeoutError } from "../../core/workspace/git-workspace.js";
import { WorkspaceSnapshotReadError } from "../../core/workspace/bounded-workspace-file.js";
import { InvalidSymbolSearchError, SymbolSearchUnavailableError } from "../needle3/impact-symbol.js";

const SQLITE_FULL = 13;

export class AtlasMcpError extends Error {
  readonly atlasError: AtlasToolError;

  constructor(error: AtlasToolError) {
    super(error.message);
    this.name = "AtlasMcpError";
    this.atlasError = error;
  }
}

export function atlasMcpError(
  code: AtlasToolError["code"],
  message: string,
  retryable = false,
  details?: Readonly<Record<string, unknown>>
): AtlasMcpError {
  return new AtlasMcpError({
    code,
    message,
    retryable,
    ...(details === undefined ? {} : { details })
  });
}

export function normalizeAtlasMcpError(error: unknown): AtlasToolError {
  if (error instanceof InvalidSymbolSearchError || error instanceof SymbolSearchUnavailableError) {
    return { code: error instanceof InvalidSymbolSearchError ? "INVALID_ARGUMENT" : "STATE_UNAVAILABLE",
      message: error.message, retryable: false };
  }
  if (error instanceof AtlasMcpError) {
    return error.atlasError;
  }
  if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR" &&
      "errcode" in error && error.errcode === SQLITE_FULL) {
    return {
      code: "STATE_UNAVAILABLE",
      message: "The SQLite index reached its storage limit. Free space on the Atlas state drive and retry.",
      retryable: true
    };
  }
  if (error instanceof WorkspaceSnapshotReadError) {
    const changed = error.issue.code === "content_changed";
    return {
      code: changed ? "STALE_WORKSPACE" : "WORKSPACE_UNAVAILABLE",
      message: error.message,
      retryable: changed
    };
  }
  if (error instanceof GitWorkspaceTimeoutError) {
    return {
      code: "WORKSPACE_UNAVAILABLE",
      message: error.message,
      retryable: true
    };
  }
  if (
    error instanceof GraphEntityConflictError ||
    error instanceof GraphEdgeConflictError
  ) {
    return {
      code: "GRAPH_CONFLICT",
      message: "Impact Atlas rejected conflicting immutable graph facts.",
      retryable: false,
      details: {
        conflictCategory: error.category,
        sourceEvidence: error.sourceEvidence
      }
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes("No indexed entity") ||
    message.includes("Entity reference") ||
    message.includes("maxDepth") ||
    message.includes("maxResults") ||
    message.includes("At least one changed")
  ) {
    return {
      code: "INVALID_ARGUMENT",
      message,
      retryable: false
    };
  }
  if (
    message.includes("Not a Git repository") ||
    message.includes("git command failed") ||
    message.includes("Git repository") ||
    message.includes("Git workspace discovery failed")
  ) {
    return {
      code: "WORKSPACE_UNAVAILABLE",
      message: "The authorized Git workspace is unavailable.",
      retryable: false
    };
  }
  if (
    message.includes("project lock") ||
    message.includes("SQLITE_BUSY") ||
    message.includes("database is locked")
  ) {
    return {
      code: "PROJECT_LOCKED",
      message: "Impact Atlas state is busy with another reader or writer.",
      retryable: true
    };
  }
  if (message.includes("stale workspace overlay")) {
    return {
      code: "STALE_WORKSPACE",
      message,
      retryable: true
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: "Impact Atlas could not complete the request.",
    retryable: false
  };
}

export interface AtlasRefreshFailureContext {
  readonly failureStage:
    | "prepare_source_intent"
    | "pre_publish_revalidation"
    | "index_and_publish"
    | "post_publish_revalidation"
    | "bound_receipt";
  readonly canonicalRoot: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly revision: string;
  readonly overlayId: string;
  readonly profiles: readonly string[];
  readonly mode: "incremental" | "full";
}

export function normalizeAtlasRefreshError(
  error: unknown,
  context: AtlasRefreshFailureContext,
  provenance?: AtlasRefreshProvenance
): AtlasMcpError {
  const normalized = normalizeAtlasMcpError(error);
  if (normalized.code !== "INTERNAL_ERROR") {
    return new AtlasMcpError({
      ...normalized,
      ...(provenance === undefined
        ? {}
        : {
            details: {
              ...normalized.details,
              refreshProvenance: provenance
            }
          })
    });
  }
  return atlasMcpError(
    "INTERNAL_ERROR",
    "Impact Atlas could not refresh the requested worktree/profile generation.",
    false,
    {
      operation: "atlas_refresh",
      failureStage: context.failureStage,
      canonicalRoot: context.canonicalRoot,
      projectId: context.projectId,
      worktreeId: context.worktreeId,
      revision: context.revision,
      overlayId: context.overlayId,
      profiles: [...context.profiles],
      mode: context.mode,
      ...(provenance === undefined
        ? {}
        : { refreshProvenance: provenance })
    }
  );
}

export function attachAtlasRefreshProvenance(
  error: unknown,
  provenance: AtlasRefreshProvenance
): AtlasMcpError {
  const normalized = normalizeAtlasMcpError(error);
  return new AtlasMcpError({
    ...normalized,
    details: {
      ...normalized.details,
      refreshProvenance: provenance
    }
  });
}
