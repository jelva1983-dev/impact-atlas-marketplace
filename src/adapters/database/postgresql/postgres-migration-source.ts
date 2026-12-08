import path from "node:path";

import { sha256 } from "../../../core/infrastructure/hash.js";
import {
  readBoundedWorkspaceUtf8,
  type WorkspaceFileReadIssue,
  type WorkspaceSnapshotInput,
  type WorkspaceUtf8File
} from "../../../core/workspace/bounded-workspace-file.js";
import {
  readGitRevisionFile,
  type GitWorkspaceSnapshot
} from "../../../core/workspace/git-workspace.js";

const baselinePath = /^supabase\/migrations\/0*1_[A-Za-z0-9_]+\.sql$/u;
const exactGitRevision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const sha256Digest = /^[a-f0-9]{64}$/u;
const placementPath = /^supabase\/migrations\/[A-Za-z0-9][A-Za-z0-9_.-]*\.sql$/u;

export interface PostgresMigrationWorkspaceInput extends WorkspaceSnapshotInput {
  readonly historicalRevision?: string;
}

interface HistoricalPostgresBaseline {
  readonly path: string;
  readonly revision: string;
  readonly sha256: string;
  readonly placements?: readonly PostgresMigrationPlacement[];
}

export interface PostgresMigrationPlacement {
  readonly path: string;
  readonly sha256: string;
  readonly before: string;
  readonly beforeSha256: string;
}

function migrationPlacements(value: unknown): readonly PostgresMigrationPlacement[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    throw new TypeError("PostgreSQL migration placements need one to 64 pinned pairs.");
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry.path !== "string" || !placementPath.test(entry.path) ||
        typeof entry.before !== "string" || !placementPath.test(entry.before) ||
        typeof entry.sha256 !== "string" || !sha256Digest.test(entry.sha256) ||
        typeof entry.beforeSha256 !== "string" || !sha256Digest.test(entry.beforeSha256) ||
        entry.path === entry.before || seen.has(entry.path)) {
      throw new TypeError("A PostgreSQL migration placement has inconsistent paths or hashes.");
    }
    seen.add(entry.path);
    return { path: entry.path, sha256: entry.sha256, before: entry.before, beforeSha256: entry.beforeSha256 };
  }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

export function readHistoricalPostgresBaseline(
  root: string,
  configured: string | undefined
): HistoricalPostgresBaseline | undefined {
  if (configured === undefined) return undefined;
  const parsed = JSON.parse(configured);
  const pins = Array.isArray(parsed) ? parsed : [parsed];
  if (pins.length === 0 || pins.length > 64)
    throw new TypeError("Configure one to 64 historical PostgreSQL baseline pins.");
  const canonical = (value: string): string => process.platform === "win32"
    ? path.resolve(value).toLowerCase() : path.resolve(value);
  const byRoot = new Map<string, (typeof pins)[number]>();
  for (const entry of pins) {
    if (!entry || typeof entry.root !== "string" || !path.isAbsolute(entry.root))
      throw new TypeError("The historical PostgreSQL baseline needs an absolute workspace root.");
    const key = canonical(entry.root);
    if (byRoot.has(key)) throw new TypeError("Historical PostgreSQL baseline pins have duplicate workspace roots.");
    byRoot.set(key, entry);
  }
  const pin = byRoot.get(canonical(root));
  if (!pin) return undefined;
  if (typeof pin.path !== "string" || !baselinePath.test(pin.path) ||
      typeof pin.revision !== "string" || !exactGitRevision.test(pin.revision) ||
      typeof pin.sha256 !== "string" || !sha256Digest.test(pin.sha256)) {
    throw new TypeError("The historical PostgreSQL baseline needs a version 001 SQL path, Git revision and SHA-256.");
  }
  const placements = migrationPlacements(pin.placements);
  return { path: pin.path, revision: pin.revision, sha256: pin.sha256,
    ...(placements === undefined ? {} : { placements }) };
}

export function historicalPostgresBaselineId(
  pin: HistoricalPostgresBaseline | undefined
): string | undefined {
  return pin === undefined ? undefined : sha256(JSON.stringify([
    pin.path, pin.revision, pin.sha256,
    ...(pin.placements === undefined ? [] : [pin.placements])
  ]));
}

export function admitHistoricalPostgresBaseline(
  workspace: GitWorkspaceSnapshot,
  configured: string | undefined
): readonly PostgresMigrationWorkspaceInput[] {
  return admitPostgresBaseline(workspace, readHistoricalPostgresBaseline(workspace.identity.root, configured));
}

export function admitPostgresBaseline(
  workspace: GitWorkspaceSnapshot,
  pin: HistoricalPostgresBaseline | undefined
): readonly PostgresMigrationWorkspaceInput[] {
  if (pin === undefined) return workspace.inputs;
  const present = workspace.inputs.find((input) =>
    input.state === "present" && baselinePath.test(input.path)
  );
  if (present !== undefined) {
    if (present.path !== pin.path || present.contentHash !== pin.sha256) {
      throw new Error("The configured PostgreSQL baseline conflicts with version 001 in the worktree.");
    }
    return workspace.inputs;
  }
  return [
    ...workspace.inputs.filter((input) => input.path !== pin.path),
    {
      path: pin.path,
      absolutePath: path.resolve(workspace.identity.root, pin.path),
      contentHash: pin.sha256,
      state: "present",
      historicalRevision: pin.revision
    }
  ];
}

export function readPostgresMigration(
  input: PostgresMigrationWorkspaceInput,
  root: string,
  maximumBytes: number
): WorkspaceUtf8File | WorkspaceFileReadIssue {
  if (input.historicalRevision === undefined) return readBoundedWorkspaceUtf8(input, root, maximumBytes);
  if (!baselinePath.test(input.path)) {
    return { code: "unsafe_path", message: "A historical PostgreSQL source must be the version 001 baseline." };
  }
  let buffer: Buffer;
  try {
    buffer = readGitRevisionFile(root, input.historicalRevision, input.path, maximumBytes);
  } catch {
    return { code: "read_failure", message: "The pinned PostgreSQL baseline could not be read from Git within bounds." };
  }
  if (buffer.length > maximumBytes || sha256(buffer) !== input.contentHash) {
    return { code: "content_changed", message: "The pinned PostgreSQL baseline does not match its admitted hash." };
  }
  try {
    return { buffer, text: new TextDecoder("utf-8", { fatal: true }).decode(buffer) };
  } catch {
    return { code: "invalid_utf8", message: "The pinned PostgreSQL baseline is not valid UTF-8." };
  }
}
