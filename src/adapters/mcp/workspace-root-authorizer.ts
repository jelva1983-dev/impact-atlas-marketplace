import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  discoverGitWorkspaceTopology,
  discoverExactGitWorkspaceTopologyAsync,
  type GitWorkspaceSnapshot,
  type GitWorkspaceTopology
} from "../../core/workspace/git-workspace.js";

const MAX_AUTHORIZED_ROOTS = 32;

interface FilesystemIdentity {
  readonly device: bigint;
  readonly inode: bigint;
  readonly kind: "directory" | "file";
}

export interface AuthorizedWorkspaceRoot {
  readonly canonicalRoot: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly gitDirectory: string;
  readonly commonDirectory: string;
  readonly rootIdentity: FilesystemIdentity;
  readonly gitMarkerIdentity: FilesystemIdentity;
  readonly gitDirectoryIdentity: FilesystemIdentity;
  readonly commonDirectoryIdentity: FilesystemIdentity;
}

export class WorkspaceNotAuthorizedError extends Error {
  constructor() {
    super("The requested Git workspace is not authorized for this MCP session.");
    this.name = "WorkspaceNotAuthorizedError";
  }
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function rejectDeviceOrRemotePath(value: string): void {
  if (
    value.includes("\0") ||
    !path.isAbsolute(value) ||
    (process.platform === "win32" && /^[\\/]{2}/.test(value))
  ) {
    throw new WorkspaceNotAuthorizedError();
  }
}

function filesystemIdentity(
  target: string,
  expectedKind: "directory" | "file"
): FilesystemIdentity {
  const metadata = lstatSync(target, { bigint: true });
  const kind = metadata.isDirectory()
    ? "directory"
    : metadata.isFile()
      ? "file"
      : undefined;
  if (
    metadata.isSymbolicLink() ||
    kind !== expectedKind ||
    metadata.dev === 0n ||
    metadata.ino === 0n ||
    (kind === "file" && metadata.nlink !== 1n)
  ) {
    throw new WorkspaceNotAuthorizedError();
  }
  return {
    device: metadata.dev,
    inode: metadata.ino,
    kind
  };
}

function sameFilesystemIdentity(
  left: FilesystemIdentity,
  right: FilesystemIdentity
): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.kind === right.kind
  );
}

function canonicalTrustedRoot(root: string): string {
  rejectDeviceOrRemotePath(root);
  const resolved = path.resolve(root);
  const canonical = realpathSync.native(resolved);
  if (!samePath(resolved, canonical)) {
    throw new WorkspaceNotAuthorizedError();
  }
  return canonical;
}

function trustedRecord(root: string): AuthorizedWorkspaceRoot {
  const canonical = canonicalTrustedRoot(root);
  return recordFromTopology(canonical, discoverGitWorkspaceTopology(canonical, true));
}

function recordFromTopology(canonical: string, topology: GitWorkspaceTopology): AuthorizedWorkspaceRoot {
  if (!samePath(canonical, topology.root)) {
    throw new WorkspaceNotAuthorizedError();
  }
  const marker = path.join(topology.root, ".git");
  const markerMetadata = lstatSync(marker);
  const markerKind = markerMetadata.isDirectory() ? "directory" : "file";
  return {
    canonicalRoot: topology.root,
    projectId: topology.projectId,
    worktreeId: topology.worktreeId,
    gitDirectory: topology.gitDirectory,
    commonDirectory: topology.commonDirectory,
    rootIdentity: filesystemIdentity(topology.root, "directory"),
    gitMarkerIdentity: filesystemIdentity(marker, markerKind),
    gitDirectoryIdentity: filesystemIdentity(
      topology.gitDirectory,
      "directory"
    ),
    commonDirectoryIdentity: filesystemIdentity(
      topology.commonDirectory,
      "directory"
    )
  };
}

function recordKey(record: AuthorizedWorkspaceRoot): string {
  return process.platform === "win32"
    ? record.canonicalRoot.toLowerCase()
    : record.canonicalRoot;
}

export class WorkspaceRootAuthorizer {
  #startupRoots: ReadonlyMap<string, AuthorizedWorkspaceRoot>;
  #protocolRoots: ReadonlyMap<string, AuthorizedWorkspaceRoot> =
    new Map<string, AuthorizedWorkspaceRoot>();

  constructor(startupRoots: readonly string[] = []) {
    this.#startupRoots = this.#recordsFor(startupRoots, false);
  }

  static async fromStartupRoots(roots: readonly string[]): Promise<WorkspaceRootAuthorizer> {
    if (roots.length > MAX_AUTHORIZED_ROOTS) {
      throw new Error(`At most ${MAX_AUTHORIZED_ROOTS} Impact Atlas roots may be authorized.`);
    }
    const authorizer = new WorkspaceRootAuthorizer();
    const records = await Promise.all(roots.map(async root => {
      const canonical = canonicalTrustedRoot(root);
      const topology = await discoverExactGitWorkspaceTopologyAsync(canonical);
      return recordFromTopology(canonical, topology);
    }));
    authorizer.#startupRoots = new Map(records.map(record => [recordKey(record), record]));
    return authorizer;
  }

  replaceProtocolRoots(roots: readonly string[]): void {
    this.#protocolRoots = this.#recordsFor(roots, true);
  }

  authorize(requestedRoot: string): AuthorizedWorkspaceRoot {
    let resolved: string;
    let canonical: string;
    try {
      rejectDeviceOrRemotePath(requestedRoot);
      resolved = path.resolve(requestedRoot);
      canonical = realpathSync.native(resolved);
    } catch {
      throw new WorkspaceNotAuthorizedError();
    }
    if (!samePath(resolved, canonical)) {
      throw new WorkspaceNotAuthorizedError();
    }
    const key =
      process.platform === "win32"
        ? canonical.toLowerCase()
        : canonical;
    const record =
      this.#protocolRoots.get(key) ?? this.#startupRoots.get(key);
    if (record === undefined) {
      throw new WorkspaceNotAuthorizedError();
    }
    this.revalidate(record);
    return record;
  }

  revalidate(record: AuthorizedWorkspaceRoot): GitWorkspaceTopology {
    try {
      const marker = path.join(record.canonicalRoot, ".git");
      if (
        !sameFilesystemIdentity(
          record.rootIdentity,
          filesystemIdentity(record.canonicalRoot, "directory")
        ) ||
        !sameFilesystemIdentity(
          record.gitMarkerIdentity,
          filesystemIdentity(marker, record.gitMarkerIdentity.kind)
        ) ||
        !sameFilesystemIdentity(
          record.gitDirectoryIdentity,
          filesystemIdentity(record.gitDirectory, "directory")
        ) ||
        !sameFilesystemIdentity(
          record.commonDirectoryIdentity,
          filesystemIdentity(record.commonDirectory, "directory")
        )
      ) {
        throw new WorkspaceNotAuthorizedError();
      }
      const topology = discoverGitWorkspaceTopology(
        record.canonicalRoot,
        true
      );
      if (
        !samePath(topology.root, record.canonicalRoot) ||
        !samePath(topology.gitDirectory, record.gitDirectory) ||
        !samePath(topology.commonDirectory, record.commonDirectory) ||
        topology.projectId !== record.projectId ||
        topology.worktreeId !== record.worktreeId
      ) {
        throw new WorkspaceNotAuthorizedError();
      }
      return topology;
    } catch {
      throw new WorkspaceNotAuthorizedError();
    }
  }

  assertWorkspace(
    authorized: AuthorizedWorkspaceRoot,
    workspace: GitWorkspaceSnapshot
  ): void {
    const topology = this.revalidate(authorized);
    if (
      !samePath(topology.root, workspace.identity.root) ||
      topology.projectId !== workspace.identity.projectId ||
      topology.worktreeId !== workspace.identity.worktreeId
    ) {
      throw new WorkspaceNotAuthorizedError();
    }
  }

  #recordsFor(
    roots: readonly string[],
    ignoreInvalid: boolean
  ): ReadonlyMap<string, AuthorizedWorkspaceRoot> {
    if (roots.length > MAX_AUTHORIZED_ROOTS) {
      if (ignoreInvalid) {
        return new Map();
      }
      throw new Error(
        `At most ${MAX_AUTHORIZED_ROOTS} Impact Atlas roots may be authorized.`
      );
    }
    const records = new Map<string, AuthorizedWorkspaceRoot>();
    for (const root of roots) {
      try {
        const record = trustedRecord(root);
        records.set(recordKey(record), record);
      } catch (error) {
        if (!ignoreInvalid) {
          throw error;
        }
      }
    }
    return records;
  }
}
