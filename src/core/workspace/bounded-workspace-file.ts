import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
  type Stats
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { TextDecoder } from "node:util";

import { sha256 } from "../infrastructure/hash.js";

export const MAX_WORKSPACE_INPUT_BYTES = 64 * 1024 * 1024;

export type WorkspaceFileReadIssueCode =
  | "content_changed"
  | "input_too_large"
  | "invalid_utf8"
  | "not_regular_file"
  | "read_failure"
  | "symlink_rejected"
  | "unsafe_path";

export interface WorkspaceSnapshotFile {
  readonly path: string;
  readonly absolutePath: string;
  readonly contentHash: string;
}

export interface WorkspaceSnapshotInput extends WorkspaceSnapshotFile {
  readonly state: "present" | "deleted";
}

export interface WorkspaceFileLocation {
  readonly path: string;
  readonly absolutePath: string;
}

export interface WorkspaceFileReadIssue {
  readonly code: WorkspaceFileReadIssueCode;
  readonly message: string;
  readonly observedSizeBytes?: number;
}

interface WorkspaceFileDigest {
  readonly contentHash: string;
  readonly gitObjectId: string;
  readonly utf16Bom?: true;
}

export type WorkspaceFileHashCache = Map<string, {
  readonly stamp: BigIntStats;
  readonly digest: WorkspaceFileDigest;
}>;

export interface WorkspaceHashLookup {
  readonly files: WorkspaceFileHashCache;
  readonly directories: Map<string, string | undefined> | undefined;
}

function sameSnapshotFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs &&
    left.birthtimeNs === right.birthtimeNs &&
    left.ino === right.ino && left.dev === right.dev;
}

function stableHashStamp(stamp: BigIntStats): boolean {
  return stamp.ino !== 0n && stamp.ctimeNs > 0n &&
    stamp.ctimeNs < BigInt(Date.now() - 2_000) * 1_000_000n;
}

/** Revalidates file identity and directory containment on each workspace scan. */
export function reuseWorkspaceFileHash(
  root: string, input: WorkspaceFileLocation, maximumBytes: number,
  format: "sha1" | "sha256", lookup: WorkspaceHashLookup
): WorkspaceFileDigest | undefined {
  const directories = lookup.directories;
  if (!directories) return undefined;
  const parent = path.dirname(input.absolutePath);
  if (!directories.has(parent)) {
    let contained: string | undefined;
    try {
      const directory = realpathSync.native(parent);
      if (isWithinRoot(root, directory)) contained = directory;
    } catch { /* An unresolved directory must use the checked read path. */ }
    directories.set(parent, contained);
  }
  const directory = directories.get(parent);
  if (directory === undefined) return undefined;
  const canonical = path.join(directory, path.basename(input.absolutePath));
  const cached = lookup.files.get(format + ":" + canonical);
  if (!cached) return undefined;
  try {
    const stamp = lstatSync(input.absolutePath, { bigint: true });
    if (stamp.isFile() && stamp.size <= BigInt(maximumBytes) &&
        stableHashStamp(stamp) && sameSnapshotFile(stamp, cached.stamp)) return cached.digest;
  } catch { /* Missing and unreadable files are classified by the checked path. */ }
  return undefined;
}

export class WorkspaceSnapshotReadError extends Error {
  constructor(readonly issue: WorkspaceFileReadIssue) {
    super(`Cannot verify the workspace input snapshot (${issue.code}): ${issue.message}`);
    this.name = "WorkspaceSnapshotReadError";
  }
}

export interface WorkspaceUtf8File {
  readonly buffer: Buffer;
  readonly text: string;
}

function utf16BomEncoding(content: Buffer): "utf-16le" | "utf-16be" | undefined {
  if (content[0] === 0xff && content[1] === 0xfe) return "utf-16le";
  if (content[0] === 0xfe && content[1] === 0xff) return "utf-16be";
  return undefined;
}

export function decodeTypeScriptSource(content: Buffer): string {
  const encoding = utf16BomEncoding(content);
  return encoding === undefined
    ? content.toString("utf8")
    : new TextDecoder(encoding, { fatal: true }).decode(content);
}

export function normalizeWorkspaceRelativePath(
  candidate: string
): string | undefined {
  const normalized = candidate.replaceAll("\\", "/");
  if (
    normalized === "" ||
    /[\u0000-\u001F\u007F]/u.test(normalized) ||
    normalized.includes(":") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//u.test(normalized)
  ) {
    return undefined;
  }
  const segments = normalized.split("/");
  if (segments.some((segment) =>
    segment === "" ||
    segment === ".." ||
    (
      segment !== "." &&
      (
        /[. ]$/u.test(segment) ||
        /^(?:AUX|CON|NUL|PRN|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(segment)
      )
    )
  )) {
    return undefined;
  }
  return segments.filter((segment) => segment !== ".").join("/");
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function sameFile(left: Stats, right: Stats): boolean {
  return (
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    (left.ino === 0 || right.ino === 0 || left.ino === right.ino) &&
    (left.dev === 0 || right.dev === 0 || left.dev === right.dev)
  );
}

function issue(
  code: WorkspaceFileReadIssueCode,
  message: string
): WorkspaceFileReadIssue {
  return { code, message };
}

function resolveSnapshotFile(
  root: string,
  input: WorkspaceFileLocation
): string | WorkspaceFileReadIssue {
  const normalized = normalizeWorkspaceRelativePath(input.path);
  if (normalized === undefined) {
    return issue("unsafe_path", "Input path is not workspace-relative.");
  }
  const expected = path.resolve(root, ...normalized.split("/"));
  if (
    !isWithinRoot(root, expected) ||
    path.relative(expected, path.resolve(input.absolutePath)) !== ""
  ) {
    return issue(
      "unsafe_path",
      "Input path does not match its declared workspace location."
    );
  }
  try {
    if (lstatSync(expected).isSymbolicLink()) {
      return issue(
        "symlink_rejected",
        "Input symlinks are not read by static indexing."
      );
    }
  } catch {
    return issue("read_failure", "Input could not be resolved safely.");
  }
  let canonical: string;
  try {
    canonical = realpathSync.native(expected);
  } catch {
    return issue("read_failure", "Input could not be resolved safely.");
  }
  return isWithinRoot(root, canonical)
    ? canonical
    : issue("unsafe_path", "Input resolves outside the workspace root.");
}

/**
 * Hashes through a verified descriptor. See `readBoundedWorkspaceUtf8` for the
 * concurrent-filesystem mutation boundary shared by both operations.
 */
export function snapshotWorkspaceFileHash(
  input: WorkspaceFileLocation,
  root: string,
  maximumBytes: number,
  gitObjectFormat: "sha1" | "sha256" = "sha1",
  cache?: WorkspaceFileHashCache
): WorkspaceFileDigest | WorkspaceFileReadIssue {
  const resolved = resolveSnapshotFile(root, input);
  if (typeof resolved !== "string") {
    return resolved;
  }
  let before: BigIntStats;
  try {
    before = lstatSync(resolved, { bigint: true });
  } catch {
    return issue("read_failure", "Input could not be read safely.");
  }
  if (before.isSymbolicLink()) {
    return issue(
      "symlink_rejected",
      "Input symlinks are not read by workspace discovery."
    );
  }
  if (!before.isFile()) {
    return issue("not_regular_file", "Input is not a regular file.");
  }
  if (before.size > BigInt(maximumBytes)) {
    return issue(
      "input_too_large",
      `Input exceeds the configured ${maximumBytes} byte snapshot limit.`
    );
  }
  // Keep the content read for recently touched files, including edits that
  // happen within one filesystem timestamp tick. Publication always rehashes.
  const canReuse = cache !== undefined && stableHashStamp(before);
  const key = gitObjectFormat + ":" + resolved;
  const cached = canReuse ? cache?.get(key) : undefined;
  if (cached && sameSnapshotFile(before, cached.stamp)) return cached.digest;
  cache?.delete(key);
  let descriptor: number;
  try {
    descriptor = openSync(
      resolved,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    );
  } catch {
    return issue("read_failure", "Input could not be opened safely.");
  }
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameSnapshotFile(before, opened)) {
      return issue(
        "content_changed",
        "Input changed while its snapshot was being opened."
      );
    }
    const digest = createHash("sha256");
    const gitObjectDigest = createHash(gitObjectFormat);
    gitObjectDigest.update(`blob ${before.size}\0`);
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, Number(before.size))));
    let total = 0;
    let prefix = 0;
    while (true) {
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) {
        break;
      }
      for (let offset = 0; total + offset < 2 && offset < count; offset++) {
        prefix = (prefix << 8) | chunk[offset]!;
      }
      total += count;
      if (total > maximumBytes) {
        return issue(
          "input_too_large",
          `Input grew beyond the configured ${maximumBytes} byte snapshot limit.`
        );
      }
      digest.update(chunk.subarray(0, count));
      gitObjectDigest.update(chunk.subarray(0, count));
    }
    const after = lstatSync(resolved, { bigint: true });
    if (after.isSymbolicLink() || !sameSnapshotFile(opened, after)) {
      return issue(
        "content_changed",
        "Input changed while its snapshot was being read."
      );
    }
    const result = {
      contentHash: digest.digest("hex"),
      gitObjectId: gitObjectDigest.digest("hex"),
      ...(prefix === 0xfffe || prefix === 0xfeff ? { utf16Bom: true as const } : {})
    };
    if (cache && canReuse && cache.size < 25_000) {
      cache.set(key, { stamp: after, digest: result });
    }
    return result;
  } catch {
    return issue("read_failure", "Input could not be snapshotted safely.");
  } finally {
    closeSync(descriptor);
  }
}

export function readBoundedWorkspaceUtf8(
  input: WorkspaceSnapshotFile,
  root: string,
  maximumBytes: number
): WorkspaceUtf8File | WorkspaceFileReadIssue {
  const buffer = readBoundedWorkspaceBuffer(input, root, maximumBytes);
  if (!Buffer.isBuffer(buffer)) return buffer;
  try {
    return { buffer, text: new TextDecoder("utf-8", { fatal: true }).decode(buffer) };
  } catch {
    return issue("invalid_utf8", "Input is not valid UTF-8.");
  }
}

export const MAX_LARGE_JAVASCRIPT_FILE_BYTES = 8 * 1024 * 1024;

export function readBoundedTypeScriptSource(
  input: WorkspaceSnapshotFile,
  root: string,
  maximumBytes: number,
  preserveUtf8Bom = false
): WorkspaceUtf8File | WorkspaceFileReadIssue | { readonly code: "invalid_source_encoding"; readonly message: string } {
  const buffer = readBoundedWorkspaceBuffer(input, root, maximumBytes);
  if (!Buffer.isBuffer(buffer)) return buffer;
  const encoding = utf16BomEncoding(buffer);
  try {
    return { buffer, text: new TextDecoder(encoding ?? "utf-8", {
      fatal: true,
      ignoreBOM: encoding === undefined && preserveUtf8Bom
    }).decode(buffer) };
  } catch {
    return encoding === undefined
      ? issue("invalid_utf8", "Input is not valid UTF-8.")
      : { code: "invalid_source_encoding", message: "Input is not valid UTF-16." };
  }
}

/**
 * Reads only a caller-admitted workspace snapshot file and verifies identity
 * before and after the descriptor read. Node does not expose a portable
 * handle-relative `openat` boundary on Windows, so a concurrently privileged
 * filesystem mutator remains outside this static-indexing trust boundary.
 * Detected swaps fail closed and no source text is returned.
 */
export function readBoundedWorkspaceBuffer(
  input: WorkspaceSnapshotFile,
  root: string,
  maximumBytes: number
): Buffer | WorkspaceFileReadIssue {
  const resolved = resolveSnapshotFile(root, input);
  if (typeof resolved !== "string") {
    return resolved;
  }
  let before: Stats;
  try {
    before = lstatSync(resolved);
  } catch {
    return issue("read_failure", "Input could not be read safely.");
  }
  if (before.isSymbolicLink()) {
    return issue(
      "symlink_rejected",
      "Input symlinks are not read by static indexing."
    );
  }
  if (!before.isFile()) {
    return issue("not_regular_file", "Input is not a regular file.");
  }
  if (before.size > maximumBytes) {
    return {
      code: "input_too_large",
      message: `Input is ${before.size} bytes; the configured limit is ${maximumBytes}.`,
      observedSizeBytes: before.size
    };
  }

  let descriptor: number;
  try {
    descriptor = openSync(
      resolved,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    );
  } catch {
    return issue("read_failure", "Input could not be opened safely.");
  }
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || !sameFile(before, opened)) {
      return issue(
        "content_changed",
        "Input changed while it was being opened."
      );
    }
    const buffer = Buffer.alloc(Math.min(before.size, maximumBytes) + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(
        descriptor,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        null
      );
      if (count === 0) {
        break;
      }
      bytesRead += count;
    }
    if (bytesRead > maximumBytes) {
      return issue(
        "input_too_large",
        `Input grew beyond the configured ${maximumBytes} byte limit while reading.`
      );
    }
    if (bytesRead > before.size) {
      return issue("content_changed", "Input grew while it was being read.");
    }
    const after = lstatSync(resolved);
    if (after.isSymbolicLink() || !sameFile(opened, after)) {
      return issue(
        "content_changed",
        "Input changed while it was being read."
      );
    }
    const content = buffer.subarray(0, bytesRead);
    if (sha256(content) !== input.contentHash) {
      return issue(
        "content_changed",
        "Input content no longer matches the workspace snapshot."
      );
    }
    return content;
  } catch {
    return issue("read_failure", "Input could not be read safely.");
  } finally {
    closeSync(descriptor);
  }
}
