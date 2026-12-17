import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  type Stats
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import path from "node:path";

import type { WorkspaceIdentity } from "../../core/workspace/git-workspace.js";
import { sha256 } from "../../core/infrastructure/hash.js";

const PRIVATE_DIRECTORY_MODE = 0o700;

export interface AtlasStateLocationOptions {
  readonly stateHome?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<
    Record<string, string | undefined>
  >;
}

export interface AtlasStateLocation {
  readonly stateRoot: string;
  readonly workspaceDirectory: string;
  readonly databasePath: string;
  readonly stateKey: string;
}

type AtlasStateWorkspace = Pick<
  WorkspaceIdentity,
  "projectId" | "worktreeId" | "root"
>;

function samePath(
  left: string,
  right: string,
  platform: NodeJS.Platform
): boolean {
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function absoluteConfiguredPath(value: string, label: string): string {
  if (
    !path.isAbsolute(value) ||
    value.includes("\0") ||
    /^[\\/]{2}/.test(value)
  ) {
    throw new Error(`${label} must be an absolute filesystem path.`);
  }
  return path.resolve(value);
}

export function defaultAtlasStateRoot(
  options: AtlasStateLocationOptions = {}
): string {
  if (options.stateHome !== undefined) {
    return absoluteConfiguredPath(
      options.stateHome,
      "Impact Atlas state home"
    );
  }
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDirectory = options.homeDirectory ?? homedir();
  let base: string;
  if (platform === "win32") {
    const localAppData = environment.LOCALAPPDATA;
    base =
      localAppData !== undefined && path.isAbsolute(localAppData)
        ? localAppData
        : path.join(homeDirectory, "AppData", "Local");
  } else if (platform === "darwin") {
    base = path.join(homeDirectory, "Library", "Application Support");
  } else {
    const xdgStateHome = environment.XDG_STATE_HOME;
    base =
      xdgStateHome !== undefined && path.isAbsolute(xdgStateHome)
        ? xdgStateHome
        : path.join(homeDirectory, ".local", "state");
  }
  return absoluteConfiguredPath(
    path.resolve(base, "impact-atlas", "state-v1"),
    "Impact Atlas state home"
  );
}

export function resolveAtlasStateLocation(
  workspace: AtlasStateWorkspace,
  options: AtlasStateLocationOptions = {}
): AtlasStateLocation {
  const stateRoot = defaultAtlasStateRoot(options);
  const workspaceRoot = path.resolve(workspace.root);
  if (isWithin(workspaceRoot, stateRoot)) {
    throw new Error(
      "Impact Atlas state home must be outside the authorized workspace."
    );
  }
  const stateKey = sha256(
    JSON.stringify({
      version: 1,
      projectId: workspace.projectId,
      worktreeId: workspace.worktreeId,
      canonicalRoot: workspace.root
    })
  );
  const workspaceDirectory = path.join(
    stateRoot,
    "workspaces",
    stateKey
  );
  return {
    stateRoot,
    workspaceDirectory,
    databasePath: path.join(workspaceDirectory, "atlas.sqlite"),
    stateKey
  };
}

function assertPrivateDirectory(
  directory: string,
  stateRoot: string,
  platform: NodeJS.Platform
): void {
  const metadata = lstatSync(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("Impact Atlas state contains an unsafe directory.");
  }
  const canonical = realpathSync.native(directory);
  if (
    !samePath(canonical, path.resolve(directory), platform) ||
    !isWithin(realpathSync.native(stateRoot), canonical)
  ) {
    throw new Error("Impact Atlas state directory containment failed.");
  }
  if (
    platform !== "win32" &&
    typeof process.getuid === "function" &&
    (metadata.uid !== process.getuid() ||
      (metadata.mode & 0o077) !== 0)
  ) {
    throw new Error(
      "Impact Atlas state directory must be private and user-owned."
    );
  }
}

function assertSafeStateFile(filePath: string): void {
  const metadata: Stats | undefined = lstatSync(filePath, { throwIfNoEntry: false });
  if (!metadata) return;
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1
  ) {
    throw new Error("Impact Atlas state contains an unsafe database file.");
  }
}

function assertSafeStateFiles(databasePath: string): void {
  for (const candidate of [
    databasePath,
    `${databasePath}-journal`,
    `${databasePath}-shm`,
    `${databasePath}-wal`
  ]) {
    assertSafeStateFile(candidate);
  }
}

function assertReadSafeState(databasePath: string): void {
  for (const candidate of [
    `${databasePath}-journal`,
    `${databasePath}-wal`
  ]) {
    if (existsSync(candidate) && lstatSync(candidate).size > 0) {
      throw new Error(
        "Impact Atlas state requires writer recovery before read-only access."
      );
    }
  }
}

export function prepareAtlasStateLocation(
  workspace: AtlasStateWorkspace,
  options: AtlasStateLocationOptions = {}
): AtlasStateLocation {
  const location = resolveAtlasStateLocation(workspace, options);
  const platform = options.platform ?? process.platform;
  mkdirSync(location.stateRoot, {
    recursive: true,
    mode: PRIVATE_DIRECTORY_MODE
  });
  assertPrivateDirectory(
    location.stateRoot,
    location.stateRoot,
    platform
  );
  const workspacesDirectory = path.dirname(location.workspaceDirectory);
  mkdirSync(workspacesDirectory, {
    recursive: true,
    mode: PRIVATE_DIRECTORY_MODE
  });
  assertPrivateDirectory(
    workspacesDirectory,
    location.stateRoot,
    platform
  );
  if (!existsSync(location.workspaceDirectory)) {
    mkdirSync(location.workspaceDirectory, {
      recursive: false,
      mode: PRIVATE_DIRECTORY_MODE
    });
  }
  assertPrivateDirectory(
    location.workspaceDirectory,
    location.stateRoot,
    platform
  );
  assertSafeStateFiles(location.databasePath);
  return location;
}

export function inspectAtlasStateLocation(
  workspace: AtlasStateWorkspace,
  options: AtlasStateLocationOptions = {}
): AtlasStateLocation | undefined {
  const location = resolveAtlasStateLocation(workspace, options);
  if (
    !existsSync(location.stateRoot) ||
    !existsSync(path.dirname(location.workspaceDirectory)) ||
    !existsSync(location.workspaceDirectory)
  ) {
    return undefined;
  }
  const platform = options.platform ?? process.platform;
  assertPrivateDirectory(
    location.stateRoot,
    location.stateRoot,
    platform
  );
  assertPrivateDirectory(
    path.dirname(location.workspaceDirectory),
    location.stateRoot,
    platform
  );
  assertPrivateDirectory(
    location.workspaceDirectory,
    location.stateRoot,
    platform
  );
  assertSafeStateFiles(location.databasePath);
  assertReadSafeState(location.databasePath);
  return existsSync(location.databasePath) ? location : undefined;
}

export function prepareExplicitAtlasStatePath(
  databasePath: string,
  platform: NodeJS.Platform = process.platform
): string {
  const resolved = absoluteConfiguredPath(
    databasePath,
    "Explicit Impact Atlas state path"
  );
  const directory = path.dirname(resolved);
  mkdirSync(directory, {
    recursive: true,
    mode: PRIVATE_DIRECTORY_MODE
  });
  assertPrivateDirectory(directory, directory, platform);
  assertSafeStateFiles(resolved);
  return resolved;
}

export function inspectExplicitAtlasStatePath(
  databasePath: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const resolved = absoluteConfiguredPath(
    databasePath,
    "Explicit Impact Atlas state path"
  );
  const directory = path.dirname(resolved);
  if (!existsSync(directory)) {
    return undefined;
  }
  assertPrivateDirectory(directory, directory, platform);
  assertSafeStateFiles(resolved);
  assertReadSafeState(resolved);
  return existsSync(resolved) ? resolved : undefined;
}

// The publisher's transaction protects the final write. Reserve the expensive
// preparation separately, without holding the graph database open for writing.
// The OS releases this SQLite reservation even if the worker crashes.
export function reserveRefresh(location: AtlasStateLocation): (() => void) | undefined {
  const file = path.join(location.workspaceDirectory, "refresh-guard.sqlite");
  assertSafeStateFiles(file);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0");
    db.exec("BEGIN IMMEDIATE");
    return () => db.close();
  } catch (error) {
    db.close();
    if (error instanceof Error && "errcode" in error && error.errcode === 5) return undefined;
    throw error;
  }
}
