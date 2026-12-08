import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  realpathSync
} from "node:fs";
import path from "node:path";

import type { OverlayFreshness } from "../domain/index.js";
import { sha256, stableId } from "../infrastructure/hash.js";
import {
  MAX_WORKSPACE_INPUT_BYTES, normalizeWorkspaceRelativePath,
  snapshotWorkspaceFileHash,
  reuseWorkspaceFileHash,
  readBoundedWorkspaceUtf8,
  type WorkspaceFileHashCache,
  type WorkspaceHashLookup
} from "./bounded-workspace-file.js";

const GIT_DISCOVERY_TIMEOUT_MS = 30_000;
export class GitWorkspaceTimeoutError extends Error {
  constructor(cause: unknown) {
    super("Git workspace discovery exceeded its 30-second time limit.", { cause });
    this.name = "GitWorkspaceTimeoutError";
  }
}

const EVIDENCE_ARTIFACT_DIRECTORY = ".codex-evidence";
const archivedSourceCopy = /^(docs\/(?:[^/]+\/)*evidence\/[^/]+\/deployed-source)\//u;
const buildOutputDirectories = new Set([
  ".next", ".atlas", "build", "coverage", "dist", "out", "target"
]);
const MAX_DEPENDENCY_STORE_READMISSIONS = 256;
const MAX_DEPENDENCY_STORE_READMISSION_PATH = 4_096;
export const WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION =
  "workspace-inputs-v3";
const EXCLUDE_MARKDOWN_PATHSPEC = ":(exclude,icase,glob)**/*.md";
const GIT_ENVIRONMENT_OVERRIDES = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_GLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_WORK_TREE"
] as const;

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export type WorkspaceInputKind = "tracked" | "untracked";

export interface WorkspaceInput {
  readonly path: string;
  readonly absolutePath: string;
  readonly kind: WorkspaceInputKind;
  readonly contentHash: string;
  readonly gitObjectId: string;
  readonly utf16Bom?: true;
  readonly state: "present" | "deleted";
}

export interface WorkspaceIdentity {
  readonly projectId: string;
  readonly revision: string;
  readonly worktreeId: string;
  readonly overlayId: string;
  readonly stagedOverlayId: string;
  readonly unstagedOverlayId: string;
  readonly root: string;
  readonly generatedAt: string;
}

export interface WorkspaceExcludedInput {
  readonly path: string;
  readonly kind: WorkspaceInputKind;
  readonly reason: string;
}

export interface GitWorkspaceSnapshot {
  readonly identity: WorkspaceIdentity;
  readonly inputs: readonly WorkspaceInput[];
  readonly excludedInputs: readonly WorkspaceExcludedInput[];
  readonly status: readonly string[];
  readonly corpusAdmission: WorkspaceCorpusAdmissionReceipt;
}

export interface WorkspaceCorpusAdmissionPolicy {
  readonly reAdmittedDependencyStorePrefixes?: readonly string[];
}

export interface WorkspaceCorpusAdmissionReceipt {
  readonly policyVersion: typeof WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION;
  readonly reAdmittedDependencyStorePrefixes: readonly string[];
}

export interface GitWorkspaceTopology {
  readonly root: string;
  readonly gitDirectory: string;
  readonly commonDirectory: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly objectFormat: "sha1" | "sha256";
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  for (const key of Object.keys(environment)) {
    if (
      GIT_ENVIRONMENT_OVERRIDES.includes(
        key as (typeof GIT_ENVIRONMENT_OVERRIDES)[number]
      ) ||
      key.startsWith("GIT_CONFIG_KEY_") ||
      key.startsWith("GIT_CONFIG_VALUE_") ||
      key.startsWith("GIT_TRACE")
    ) {
      delete environment[key];
    }
  }
  environment.GIT_OPTIONAL_LOCKS = "0";
  environment.GIT_TERMINAL_PROMPT = "0";
  environment.GIT_PAGER = "";
  environment.GIT_ATTR_NOSYSTEM = "1";
  environment.GIT_CONFIG_NOSYSTEM = "1";
  environment.PAGER = "";
  return environment;
}

function gitArguments(safeDirectory: string, args: readonly string[]): string[] {
  return [
    "--no-pager", "-c", "core.fsmonitor=false", "-c", "core.pager=cat",
    "-c", "safe.directory=", "-c", `safe.directory=${safeDirectory}`, ...args
  ];
}

function git(
  cwd: string,
  args: readonly string[],
  safeDirectory: string,
  allowFailure = false,
  maximumBytes = 64 * 1024 * 1024
): Buffer {
  try {
    return execFileSync(
      "git",
      gitArguments(safeDirectory, args),
      {
      cwd,
      encoding: "buffer",
      env: gitEnvironment(),
      maxBuffer: maximumBytes,
      timeout: GIT_DISCOVERY_TIMEOUT_MS,
      stdio: ["ignore", "pipe", allowFailure ? "ignore" : "pipe"]
      }
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new GitWorkspaceTimeoutError(error);
    }
    if (allowFailure && (error as { status?: number }).status === 128) {
      return Buffer.alloc(0);
    }

    throw new Error("Git workspace discovery failed.", {
      cause: error
    });
  }
}

// Git narrows a fixed-string search to exact admitted paths, including the working
// copies of staged and untracked files. Only filenames are returned to the caller.
export function findWorkspaceTextCandidates(workspace: GitWorkspaceSnapshot, paths: string[], word: string) {
  const matched = new Set<string>();
  let unchecked = 0;
  let batch: string[] = [];
  let size = 0;
  const deadline = Date.now() + 20_000;
  const flush = () => {
    if (!batch.length) return;
    if (Date.now() >= deadline) {
      unchecked += batch.length;
    } else {
      try {
        const output = git(workspace.identity.root, [
          "--literal-pathspecs", "-c", "submodule.recurse=false", "grep", "--no-textconv",
          "--untracked", "--no-exclude-standard", "-I", "-i", "-F", "-l", "-z", "-e", word, "--", ...batch
        ], workspace.identity.root);
        const admitted = new Set(batch);
        for (const file of output.toString("utf8").split("\0")) {
          if (admitted.has(file)) matched.add(file);
        }
      } catch (error) {
        // git grep reports an empty result with status 1. The shared Git
        // runner retains that exit status on the original process error.
        const cause = error instanceof Error ? error.cause as { status?: number } | undefined : undefined;
        if (cause?.status !== 1) unchecked += batch.length;
      }
    }
    batch = [];
    size = 0;
  };
  for (const path of paths) {
    if (normalizeWorkspaceRelativePath(path) !== path || path.length > 8_000) {
      unchecked++;
      continue;
    }
    if (size + path.length + 3 > 14_000) flush();
    batch.push(path);
    size += path.length + 3;
  }
  flush();
  return { matched, unchecked };
}

export interface CommitChange {
  readonly status: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly hunks: readonly {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
  }[];
  readonly wholeFile: boolean;
  readonly reviewSignals: readonly string[];
}

export function commitChanges(root: string, base: string, head: string) {
  for (const revision of [base, head]) {
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision) ||
      git(root, ["--no-replace-objects", "cat-file", "-t", revision], root)
        .toString()
        .trim() !== "commit"
    ) {
      throw new Error("Review requires two full Git commit IDs.");
    }
  }
  const raw = nulList(
    git(
      root,
      [
        "--no-replace-objects",
        "diff",
        "--raw",
        "-z",
        "--no-abbrev",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        base,
        head,
        "--",
        EXCLUDE_MARKDOWN_PATHSPEC,
      ],
      root,
    ),
  );
  const changes: CommitChange[] = [];
  let total = 0;
  for (let i = 0; i < raw.length; ) {
    const header = /^:(\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) ([A-Z])\d*$/.exec(
      raw[i++]!,
    );
    if (!header) throw new Error("Invalid Git diff header.");
    const [, oldMode, newMode, oldBlob, newBlob, status] = header;
    const first = raw[i++]!;
    const second = status === "R" || status === "C" ? raw[i++]! : first;
    total++;
    if (changes.length >= 100) continue;
    const hunks: {
      oldStart: number;
      oldCount: number;
      newStart: number;
      newCount: number;
    }[] = [];
    const reviewSignals = new Set<string>();
    let wholeFile =
      status !== "M" ||
      (oldMode !== "100644" && oldMode !== "100755") ||
      oldMode !== newMode;
    if (!wholeFile && oldBlob !== newBlob) {
      try {
        const diff = git(
          root,
          [
            "--no-replace-objects",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--unified=0",
            oldBlob!,
            newBlob!,
          ],
          root,
          false,
          2 * 1024 * 1024,
        ).toString("utf8");
        for (const line of diff.split("\n")) {
          if (!/^[+-](?![+-])/.test(line)) continue;
          const direction = line.startsWith("-") ? "removed" : "added";
          if (
            /\b(?:authorize|canAccess|hasPermission|sessionHasPermission|requireSession|checkPermission|auth\.uid)\s*\(/i.test(
              line,
            )
          )
            reviewSignals.add(direction + "_access_check");
          if (
            /\b(?:Response\.json|NextResponse\.json|res\.json|jsonb_build_object)\s*\(/i.test(
              line,
            )
          )
            reviewSignals.add(direction + "_response_construction");
        }
        for (const m of diff.matchAll(
          /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
        )) {
          hunks.push({
            oldStart: Number(m[1]),
            oldCount: Number(m[2] ?? 1),
            newStart: Number(m[3]),
            newCount: Number(m[4] ?? 1),
          });
          if (hunks.length > 100) break;
        }
        wholeFile = !hunks.length || hunks.length > 100;
      } catch {
        wholeFile = true;
      }
    }
    changes.push({
      status: status!,
      before: status === "A" ? null : first,
      after: status === "D" ? null : second,
      wholeFile,
      reviewSignals: [...reviewSignals].sort(),
      hunks: wholeFile ? [] : hunks,
    });
  }
  return { changes, total, truncated: total > changes.length };
}

export function matchesCommitTree(
  workspace: GitWorkspaceSnapshot,
  revision: string,
) {
  if (workspace.identity.revision !== revision) return false;
  const tree = new Map(
    nulList(
      git(
        workspace.identity.root,
        ["--no-replace-objects", "ls-tree", "-rz", revision],
        workspace.identity.root,
      ),
    ).map((item) => {
      const tab = item.indexOf("\t");
      return [item.slice(tab + 1), item.slice(0, tab).split(" ")[2]] as const;
    }),
  );
  return workspace.inputs.every(
    (file) =>
      file.kind === "tracked" &&
      file.state === "present" &&
      tree.get(file.path) === file.gitObjectId,
  );
}

export function readGitRevisionFile(
  root: string,
  revision: string,
  filePath: string,
  maximumBytes: number
): Buffer {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(revision) ||
      normalizeWorkspaceRelativePath(filePath) !== filePath) {
    throw new TypeError("A pinned Git file requires an exact revision and workspace path.");
  }
  return git(root, ["--no-replace-objects", "cat-file", "blob", `${revision}:${filePath}`],
    root, false, maximumBytes);
}

function nulList(value: Buffer): readonly string[] {
  return value
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replaceAll("\\", "/"));
}

function indexObjectIds(
  indexSnapshot: Buffer
): ReadonlyMap<string, string> {
  const objects = new Map<string, string>();
  for (const entry of indexSnapshot.toString("utf8").split("\0")) {
    if (entry === "") {
      continue;
    }
    const separator = entry.indexOf("\t");
    if (separator < 0) {
      throw new Error("Git returned an invalid index snapshot.");
    }
    const metadata = entry.slice(0, separator).split(" ");
    const objectId = metadata[1];
    const stage = metadata[2];
    if (objectId === undefined || stage === undefined) {
      throw new Error("Git returned an invalid index entry.");
    }
    if (stage === "0") {
      objects.set(entry.slice(separator + 1).replaceAll("\\", "/"), objectId);
    }
  }
  return objects;
}

function canonicalDirectory(value: string): string {
  const resolved = path.resolve(value);
  return realpathSync.native(resolved);
}

interface WorktreeMarkerIdentity {
  readonly device: bigint;
  readonly inode: bigint;
  readonly fileChangeTime?: bigint;
  readonly kind: "directory" | "file";
}

interface WorktreeRootCandidate {
  readonly root: string;
  readonly marker: WorktreeMarkerIdentity;
}

function worktreeMarkerIdentity(root: string): WorktreeMarkerIdentity {
  const marker = path.join(root, ".git");
  const metadata = lstatSync(marker, {
    bigint: true,
    throwIfNoEntry: false
  });
  if (
    metadata === undefined ||
    metadata.isSymbolicLink() ||
    (!metadata.isDirectory() && !metadata.isFile())
  ) {
    throw new Error("Git worktree marker has an unsafe filesystem type.");
  }
  return {
    device: metadata.dev,
    inode: metadata.ino,
    ...(metadata.isFile() ? { fileChangeTime: metadata.ctimeNs } : {}),
    kind: metadata.isDirectory() ? "directory" : "file"
  };
}

function sameWorktreeMarker(
  left: WorktreeMarkerIdentity,
  right: WorktreeMarkerIdentity
): boolean {
  return left.device === right.device &&
    left.inode === right.inode &&
    left.fileChangeTime === right.fileChangeTime &&
    left.kind === right.kind;
}

function worktreeRootCandidate(
  requested: string
): WorktreeRootCandidate {
  const requestedDevice = lstatSync(requested, { bigint: true }).dev;
  let current = requested;
  while (true) {
    const marker = path.join(current, ".git");
    let metadata;
    try {
      metadata = lstatSync(marker, {
        bigint: true,
        throwIfNoEntry: false
      });
    } catch {
      throw new Error("Git worktree marker cannot be inspected safely.");
    }
    if (metadata !== undefined) {
      if (
        metadata.isSymbolicLink() ||
        (!metadata.isDirectory() && !metadata.isFile())
      ) {
        throw new Error("Git worktree marker has an unsafe filesystem type.");
      }
      return {
        root: current,
        marker: {
          device: metadata.dev,
          inode: metadata.ino,
          ...(metadata.isFile() ? { fileChangeTime: metadata.ctimeNs } : {}),
          kind: metadata.isDirectory() ? "directory" : "file"
        }
      };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error("No Git worktree was found.");
    }
    if (lstatSync(parent, { bigint: true }).dev !== requestedDevice) {
      throw new Error(
        "Git worktree discovery crossed a filesystem boundary."
      );
    }
    current = parent;
  }
}

function workspacePathIdentity(value: string): string {
  return value.toLowerCase();
}

function sameCanonicalPath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function topologyRequest(requestedRoot: string) {
  const requested = canonicalDirectory(requestedRoot);
  const candidate = worktreeRootCandidate(requested);
  const args = [
    "rev-parse", "--show-toplevel",
    "--absolute-git-dir", "--git-common-dir", "--show-object-format"
  ];
  return { requested, candidate, args };
}

export function discoverGitWorkspaceTopology(
  requestedRoot: string, requireExactRoot = false
): GitWorkspaceTopology {
  const request = topologyRequest(requestedRoot);
  const output = git(request.requested, request.args, request.candidate.root);
  return topologyFromOutput(request, output, requireExactRoot);
}

// Capture the filesystem marker before yielding while Git inspects the worktree.
export async function discoverExactGitWorkspaceTopologyAsync(
  requestedRoot: string
): Promise<GitWorkspaceTopology> {
  const request = topologyRequest(requestedRoot);
  const output = await new Promise<Buffer>((resolve, reject) => {
    execFile("git", gitArguments(request.candidate.root, request.args), {
      cwd: request.requested, env: gitEnvironment(), encoding: "buffer",
      timeout: GIT_DISCOVERY_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    }).stdin?.end();
  });
  return topologyFromOutput(request, output, true);
}

function topologyFromOutput(
  { requested, candidate }: ReturnType<typeof topologyRequest>,
  output: Buffer, requireExactRoot: boolean
): GitWorkspaceTopology {
  const [rootText, gitDirectoryText, commonDirectoryText, objectFormatText] =
    output.toString("utf8").trim().split(/\r?\n/u);
  if (!rootText) {
    throw new Error("No Git worktree was found.");
  }
  const root = canonicalDirectory(rootText);
  const requestedRelative = path.relative(root, requested);
  if (
    path.isAbsolute(requestedRelative) ||
    requestedRelative === ".." ||
    requestedRelative.startsWith(`..${path.sep}`)
  ) {
    throw new Error(
      "Git resolved a worktree outside the requested directory boundary."
    );
  }
  if (!sameCanonicalPath(root, candidate.root)) {
    throw new Error(
      "Git resolved a worktree that does not match its filesystem marker."
    );
  }
  if (
    !sameWorktreeMarker(
      candidate.marker,
      worktreeMarkerIdentity(candidate.root)
    )
  ) {
    throw new Error("Git worktree marker changed during discovery.");
  }
  if (requireExactRoot && !sameCanonicalPath(root, requested)) {
    throw new Error(
      "The requested directory is not the exact Git worktree root."
    );
  }
  if (
    gitDirectoryText === undefined ||
    commonDirectoryText === undefined ||
    (objectFormatText !== "sha1" && objectFormatText !== "sha256")
  ) {
    throw new Error("Git returned an unsupported workspace topology.");
  }
  const gitDirectory = canonicalDirectory(gitDirectoryText);
  const commonDirectory = canonicalDirectory(
    path.isAbsolute(commonDirectoryText)
      ? commonDirectoryText
      : path.resolve(requested, commonDirectoryText)
  );
  if (
    !sameWorktreeMarker(
      candidate.marker,
      worktreeMarkerIdentity(candidate.root)
    )
  ) {
    throw new Error("Git worktree marker changed during topology discovery.");
  }
  return {
    root,
    gitDirectory,
    commonDirectory,
    objectFormat: objectFormatText,
    projectId: stableId(
      "project",
      workspacePathIdentity(commonDirectory)
    ),
    worktreeId: stableId(
      "worktree",
      workspacePathIdentity(root)
    )
  };
}

function relativeGitPath(root: string, value: string): string {
  const absolute = path.resolve(root, value);
  const relative = path.relative(root, absolute);

  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Git returned a path outside the worktree: ${value}`);
  }

  return relative.split(path.sep).join("/");
}

function inputFor(
  root: string,
  relativePath: string,
  kind: WorkspaceInputKind,
  objectFormat: "sha1" | "sha256",
  lookup?: WorkspaceHashLookup
): WorkspaceInput | WorkspaceExcludedInput {
  const declaredPath = relativeGitPath(root, relativePath);
  const normalized = normalizeWorkspaceRelativePath(declaredPath);
  if (normalized === undefined) {
    return {
      path: ".",
      kind,
      reason: "Excluded by the safe workspace input boundary (unsafe_path)."
    };
  }
  const absolutePath = path.join(root, ...normalized.split("/"));
  const location = { path: normalized, absolutePath };
  const cached = lookup && reuseWorkspaceFileHash(root, location, MAX_WORKSPACE_INPUT_BYTES, objectFormat, lookup);

  if (!cached && !existsSync(absolutePath)) {
    return {
      path: normalized,
      absolutePath,
      kind,
      contentHash: sha256("deleted"),
      gitObjectId: sha256("deleted-object"),
      state: "deleted"
    };
  }

  const snapshot = cached ?? snapshotWorkspaceFileHash(
    location,
    root,
    MAX_WORKSPACE_INPUT_BYTES,
    objectFormat,
    lookup?.files
  );
  if ("code" in snapshot) {
    return {
      path: normalized,
      kind,
      reason: `Excluded by the safe workspace input boundary (${snapshot.code}).`
    };
  }

  return {
    path: normalized,
    absolutePath,
    kind,
    contentHash: snapshot.contentHash,
    gitObjectId: snapshot.gitObjectId,
    ...(snapshot.utf16Bom ? { utf16Bom: true } : {}),
    state: "present"
  };
}

function normalizedAdmissionPrefix(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_DEPENDENCY_STORE_READMISSION_PATH
  ) {
    throw new TypeError(
      "Dependency-store re-admission prefix is invalid."
    );
  }
  const normalized = normalizeWorkspaceRelativePath(value);
  if (
    normalized === undefined ||
    !normalized.split("/").includes("node_modules")
  ) {
    throw new TypeError(
      "Dependency-store re-admission requires an exact node_modules segment."
    );
  }
  return normalized;
}

function corpusAdmissionReceipt(
  policy: WorkspaceCorpusAdmissionPolicy
): WorkspaceCorpusAdmissionReceipt {
  const requested = policy.reAdmittedDependencyStorePrefixes ?? [];
  if (
    !Array.isArray(requested) ||
    requested.length > MAX_DEPENDENCY_STORE_READMISSIONS
  ) {
    throw new RangeError(
      "Dependency-store re-admission prefix bound was exceeded."
    );
  }
  const prefixes = [...new Set(requested.map(normalizedAdmissionPrefix))]
    .sort(compareCodePoints);
  return Object.freeze({
    policyVersion: WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION,
    reAdmittedDependencyStorePrefixes: Object.freeze(prefixes)
  });
}

function pathHasPrefix(relativePath: string, prefix: string): boolean {
  return relativePath === prefix || relativePath.startsWith(`${prefix}/`);
}

export function isDependencyStorePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  return normalized.split("/").includes("node_modules");
}

function isReAdmittedDependencyStorePath(
  relativePath: string,
  receipt: WorkspaceCorpusAdmissionReceipt
): boolean {
  return receipt.reAdmittedDependencyStorePrefixes.some((prefix) =>
    pathHasPrefix(relativePath, prefix)
  );
}

function isDefaultBuildOutput(relativePath: string): boolean {
  const firstSegment = relativePath.split("/", 1)[0]?.toLowerCase();
  return (
    firstSegment !== undefined &&
    buildOutputDirectories.has(firstSegment)
  );
}

export function discoverGitWorkspace(
  requestedRoot: string,
  admissionPolicy: WorkspaceCorpusAdmissionPolicy = {},
  fileHashes?: WorkspaceFileHashCache
): GitWorkspaceSnapshot {
  const topology = discoverGitWorkspaceTopology(requestedRoot);
  const root = topology.root;
  const head = git(root, ["rev-parse", "--verify", "HEAD"], root, true)
    .toString("utf8")
    .trim();
  const revision =
    head === ""
      ? `unborn:${sha256("git-empty-revision").slice(0, 40)}`
      : head;

  const indexSnapshot = git(root, ["ls-files", "-z", "--stage", "--", EXCLUDE_MARKDOWN_PATHSPEC], root);
  // --stage includes all tracked paths, including entries with unmerged stages.
  const tracked = new Set(nulList(indexSnapshot).map(record => record.slice(record.indexOf("\t") + 1)));
  const corpusAdmission = corpusAdmissionReceipt(admissionPolicy);
  const untracked = nulList(git(root, [
    "ls-files", "-z", "--others", "--exclude-standard",
    `--exclude=/${EVIDENCE_ARTIFACT_DIRECTORY}/`, "--", EXCLUDE_MARKDOWN_PATHSPEC
  ], root));
  const allPaths = new Map<string, WorkspaceInputKind>();
  const archivedEvidenceRoots = new Set<string>();

  for (const entry of tracked) {
    allPaths.set(entry, "tracked");
  }
  for (const entry of untracked) {
    const archive = archivedSourceCopy.exec(entry)?.[1];
    if (archive !== undefined) {
      archivedEvidenceRoots.add(archive);
      continue;
    }
    allPaths.set(entry, "untracked");
  }

  const dependencyStoreExcludedInputs = [...allPaths.entries()]
    .filter(([entry]) =>
      isDependencyStorePath(entry) &&
      !isReAdmittedDependencyStorePath(entry, corpusAdmission)
    )
    .map(([entry, kind]) => ({
      path: relativeGitPath(root, entry),
      kind,
      reason:
        "Excluded by the generic dependency-store boundary (exact node_modules segment)."
    }));
  const dependencyStoreExcludedPaths = new Set(
    dependencyStoreExcludedInputs.map((input) => input.path)
  );
  const buildExcludedInputs = [...allPaths.entries()]
    .filter(([entry]) =>
      !dependencyStoreExcludedPaths.has(entry) && isDefaultBuildOutput(entry)
    )
    .map(([entry, kind]) => ({
      path: relativeGitPath(root, entry),
      kind,
      reason:
        "Excluded by the default build-output and dependency-cache boundary."
    }))
    .sort((left, right) => compareCodePoints(left.path, right.path));
  const hashLookup = fileHashes && {
    files: fileHashes,
    directories: fileHashes.size ? new Map<string, string | undefined>() : undefined
  };
  const discoveredInputs = [...allPaths.entries()]
    .filter(([entry]) =>
      !dependencyStoreExcludedPaths.has(entry) && !isDefaultBuildOutput(entry)
    )
    .map(([entry, kind]) =>
      inputFor(root, entry, kind, topology.objectFormat, hashLookup)
    );
  const excludedInputs = [
    ...dependencyStoreExcludedInputs,
    ...buildExcludedInputs,
    ...[...archivedEvidenceRoots].map((directory) => ({
      path: directory,
      kind: "untracked" as const,
      reason: "Untracked deployed-source evidence copy is outside the active source graph."
    })),
    ...(lstatSync(path.join(root, EVIDENCE_ARTIFACT_DIRECTORY), {
      throwIfNoEntry: false
    })?.isDirectory() ? [{
      path: EVIDENCE_ARTIFACT_DIRECTORY,
      kind: "untracked" as const,
      reason: "Untracked directory contents are excluded before Git enumeration."
    }] : []),
    ...discoveredInputs.filter(
      (input): input is WorkspaceExcludedInput => "reason" in input
    )
  ]
    .sort((left, right) => compareCodePoints(left.path, right.path));
  const inputs = discoveredInputs
    .filter((input): input is WorkspaceInput => !("reason" in input))
    .sort((left, right) => compareCodePoints(left.path, right.path));
  const indexObjects = indexObjectIds(indexSnapshot);
  const status = [
    ...[...allPaths].filter(([, kind]) => kind === "untracked")
      .map(([entry]) => `?? ${relativeGitPath(root, entry)}`),
    ...inputs
      .filter((input) => input.kind === "tracked" && input.state === "deleted")
      .map((input) => ` D ${input.path}`)
  ].sort(compareCodePoints);
  const projectId = topology.projectId;
  const worktreeId = topology.worktreeId;
  const stagedOverlayId = stableId(
    "staged",
    `${revision}|${sha256(indexSnapshot)}`
  );
  const unstagedOverlayId = stableId(
    "unstaged",
    JSON.stringify({
      revision,
      changes: inputs
        .filter(
          (input) =>
            input.kind === "untracked" ||
            input.state === "deleted" ||
            indexObjects.get(input.path) !== input.gitObjectId
        )
        .map((input) => [
          input.path,
          input.kind,
          input.state,
          input.contentHash
        ])
    })
  );
  const overlayMaterial = JSON.stringify({
    revision,
    worktreeId,
    stagedOverlayId,
    unstagedOverlayId,
    status,
    corpusAdmission,
    excludedInputs: excludedInputs.map(({ path, kind, reason }) => [path, kind, reason]),
    inputs: inputs.map((input) => [
      input.path,
      input.kind,
      input.state,
      input.contentHash,
      input.gitObjectId
    ])
  });

  return {
    identity: {
      projectId,
      revision,
      worktreeId,
      overlayId: stableId("overlay", overlayMaterial),
      stagedOverlayId,
      unstagedOverlayId,
      root,
      generatedAt: new Date().toISOString()
    },
    inputs,
    excludedInputs,
    status,
    corpusAdmission
  };
}

export interface WorkspaceTextChanges {
  readonly path: string;
  readonly state: "text" | "whole_file" | "no_text_changes" | "unavailable";
  readonly ranges: readonly { readonly first: number; readonly last: number }[];
  readonly hasRemovedLines: boolean;
  readonly reason?: "git_worktree_diff_unavailable" | "source_changed_or_unreadable" | "no_indexed_source" | "non_text_diff";
  readonly comparison?: "git_diff" | "pinned_blob";
}

function comparePinnedWorkspaceText(workspace: GitWorkspaceSnapshot, input: WorkspaceInput): WorkspaceTextChanges {
  const fallback = { path: input.path, ranges: [], hasRemovedLines: false };
  const maximumBytes = 4 * 1024 * 1024;
  const { root, revision } = workspace.identity;
  const source = readBoundedWorkspaceUtf8(input, root, maximumBytes);
  if (!("text" in source)) return { ...fallback, state: "unavailable", reason: "source_changed_or_unreadable" };
  try {
    const bytes = readGitRevisionFile(root, revision, input.path, maximumBytes);
    if (bytes.includes(0) || source.buffer.includes(0)) return { ...fallback, state: "unavailable", reason: "non_text_diff" };
    const previous = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split(/\r?\n/u);
    const current = source.text.split(/\r?\n/u);
    let prefix = 0;
    while (prefix < current.length && prefix < previous.length && current[prefix] === previous[prefix]) prefix++;
    // On a read-only mount Git may be able to read a pinned blob while its
    // worktree command cannot run. Keep one conservative interval in that case.
    if (prefix === current.length && prefix === previous.length)
      return { ...fallback, state: "no_text_changes", comparison: "pinned_blob" };
    let last = current.length;
    let previousLast = previous.length;
    while (last > prefix && previousLast > prefix && current[last - 1] === previous[previousLast - 1]) {
      last--;
      previousLast--;
    }
    return { ...fallback, state: "text", comparison: "pinned_blob",
      ranges: last > prefix ? [{ first: prefix + 1, last }] : [],
      hasRemovedLines: previousLast > prefix };
  } catch {
    return { ...fallback, state: "unavailable", reason: "git_worktree_diff_unavailable" };
  }
}

/** Compare a saved review inventory with tracked changes and admitted untracked files. */
export function compareWorkspacePlan(workspace: GitWorkspaceSnapshot, plannedFiles: readonly string[]) {
  const planned = new Set(plannedFiles.map(file => {
    const normalized = normalizeWorkspaceRelativePath(file);
    if (!normalized) throw new RangeError("Expected workspace-relative planned file paths.");
    return normalized;
  }));
  const { root, revision } = workspace.identity;
  try {
    const tracked = revision.startsWith("unborn:") ? workspace.inputs.filter(item => item.kind === "tracked").map(item => item.path)
      : git(root, ["-c", "diff.autoRefreshIndex=false", "diff", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--name-only", "-z", revision, "--"], root, false, 4 * 1024 * 1024)
        .toString("utf8").split("\0").filter(Boolean);
    const changed = new Set([...tracked, ...workspace.inputs.filter(item => item.kind === "untracked").map(item => item.path)]);
    const outside = [...changed].filter(file => !planned.has(file)).sort(compareCodePoints);
    return { state: "compared" as const, baseline: revision, plannedFiles: planned.size, changedFiles: changed.size,
      insidePlan: changed.size - outside.length, outsidePlan: outside.length, examplesOutsidePlan: outside.slice(0, 8) };
  } catch {
    return { state: "unavailable" as const, baseline: revision, reason: "git_worktree_diff_unavailable" };
  }
}

/** Project the final working copy against its indexed HEAD, including staged edits. */
export function readWorkspaceTextChanges(
  workspace: GitWorkspaceSnapshot, requestedPath: string
): WorkspaceTextChanges {
  const { root, revision } = workspace.identity;
  const normalized = normalizeWorkspaceRelativePath(requestedPath);
  const input = workspace.inputs.find(item => item.path === normalized);
  const fallback = { path: normalized ?? requestedPath, ranges: [], hasRemovedLines: false };
  if (!input || input.state !== "present") return {
    ...fallback, state: "unavailable", reason: "no_indexed_source", hasRemovedLines: input?.state === "deleted"
  };
  if (input.kind === "untracked" || revision.startsWith("unborn:"))
    return { ...fallback, state: "whole_file" };

  try {
    const diff = git(root, ["--literal-pathspecs", "-c", "diff.autoRefreshIndex=false",
      "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
      "--no-relative", "--unified=0", revision, "--", input.path], root, false, 4 * 1024 * 1024).toString("utf8");
    const hash = snapshotWorkspaceFileHash(input, root, MAX_WORKSPACE_INPUT_BYTES);
    if ("code" in hash || hash.contentHash !== input.contentHash)
      return { ...fallback, state: "unavailable", reason: "source_changed_or_unreadable" };
    const ranges: { first: number; last: number }[] = [];
    let hasRemovedLines = false;
    for (const match of diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const first = Number(match[2]);
      const count = Number(match[3] ?? 1);
      hasRemovedLines ||= Number(match[1] ?? 1) > 0;
      if (count > 0) ranges.push({ first, last: first + count - 1 });
    }
    return {
      ...fallback, ranges, hasRemovedLines, comparison: "git_diff",
      ...(diff && !ranges.length && !hasRemovedLines ? { reason: "non_text_diff" as const } : {}),
      state: ranges.length || hasRemovedLines ? "text" : diff ? "unavailable" : "no_text_changes"
    };
  } catch {
    return comparePinnedWorkspaceText(workspace, input);
  }
}

export function verifyGitWorkspaceFreshness(
  snapshot: GitWorkspaceSnapshot
): OverlayFreshness {
  try {
    const current = discoverGitWorkspace(
      snapshot.identity.root,
      snapshot.corpusAdmission
    );
    return current.identity.projectId === snapshot.identity.projectId &&
      current.identity.revision === snapshot.identity.revision &&
      current.identity.worktreeId === snapshot.identity.worktreeId &&
      current.identity.overlayId === snapshot.identity.overlayId
      ? "fresh"
      : "stale";
  } catch {
    return "unknown";
  }
}
