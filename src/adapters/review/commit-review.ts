import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AtlasEngine,
  type AtlasIndex,
} from "../../core/application/atlas-engine.js";
import { revisionImpact } from "../../core/application/revision-impact.js";
import {
  commitChanges,
  discoverGitWorkspace,
  matchesCommitTree,
} from "../../core/workspace/git-workspace.js";
import {
  createBuiltInDatabaseAdapterRegistry,
  prepareBuiltInSourceIntent,
} from "../database/index.js";

function inTemporaryRevision<T>(
  root: string,
  rev: string,
  profiles: readonly string[],
  scratch: string,
  read: (index: AtlasIndex) => T,
): T {
  const parent = realpathSync.native(scratch);
  const tmp = mkdtempSync(path.join(parent, "revision-"));
  const repo = path.join(tmp, "repo");
  try {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(env))
      if (name.startsWith("GIT_")) delete env[name];
    const configPath = path.join(tmp, "empty.gitconfig");
    writeFileSync(configPath, "", { flag: "wx" });
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: configPath,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_LFS_SKIP_SMUDGE: "1",
    });
    const git = (args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "core.hooksPath=" + path.join(tmp, "disabled-hooks"),
          "-c",
          "safe.directory=" + root,
          ...args,
        ],
        { env, stdio: "pipe", timeout: 120000 },
      );
    git([
      "clone",
      "--local",
      "--shared",
      "--no-checkout",
      "--template=",
      "--",
      root,
      repo,
    ]);
    git([
      "-C",
      repo,
      "-c",
      "core.autocrlf=false",
      "checkout",
      "--detach",
      "--force",
      rev,
    ]);
    const ws = discoverGitWorkspace(repo);
    if (ws.identity.revision !== rev)
      throw new Error("Historical commit mismatch.");
    const prep = prepareBuiltInSourceIntent(ws, profiles);
    const engine = new AtlasEngine({
      databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry(),
    });
    return read(
      engine.index(
        repo,
        profiles,
        "full",
        prep.analysisContextId,
        prep.catalogs,
        undefined,
        prep.graphExtensions,
        undefined,
        [],
        prep.performance,
        undefined,
        ws,
        prep.postgresBaselineId,
      ),
    );
  } finally {
    const canonical = realpathSync.native(tmp);
    if (
      path.dirname(canonical) !== parent ||
      !path.basename(canonical).startsWith("revision-")
    )
      throw new Error("Unexpected scratch directory.");
    rmSync(canonical, { recursive: true, force: true, maxRetries: 3 });
  }
}

function computeCommitReview(
  root: string,
  base: string,
  head: string,
  profiles: readonly string[],
  scratch: string,
  current?: AtlasIndex,
) {
  const delta = commitChanges(root, base, head);
  const analyze = (revision: string, side: "before" | "after") => {
    if (!delta.changes.some((c) => c[side])) return null;
    if (
      current?.scope.overlayFreshness === "fresh" &&
      matchesCommitTree(current.workspace, revision)
    ) {
      return {
        ...revisionImpact(current, delta.changes, side),
        source: "current_generation",
      };
    }
    return inTemporaryRevision(root, revision, profiles, scratch, (index) => ({
      ...revisionImpact(index, delta.changes, side),
      source: "git_commit",
    }));
  };
  const before = analyze(base, "before"),
    after = analyze(head, "after");
  const reviewChecks = delta.changes.flatMap((change) => {
    const file = change.after ?? change.before ?? "";
    const checks = change.reviewSignals.map((signal) => ({
      file,
      signal,
      scenarios: signal.endsWith("access_check")
        ? ["authorized caller", "denied caller", "caller from another tenant"]
        : ["success response contract", "error response contract"],
    }));
    if (/\.sql$/i.test(file))
      checks.push({
        file,
        signal: "changed_database_contract",
        scenarios: [
          "existing caller against new schema",
          "granted role",
          "denied role",
        ],
      });
    if (
      /(?:^|[/_.-])(?:auth|permission|tenant|policy|rls)(?:[/_.-]|$)/i.test(
        file,
      )
    )
      checks.push({
        file,
        signal: "access_boundary_file",
        scenarios: ["authorized caller", "denied caller"],
      });
    return checks;
  });
  const renames = new Map(
    delta.changes
      .filter((c) => c.status === "R")
      .map((c) => [c.before, c.after]),
  );
  const identity = (
    c: { kind: string; name: string; path: string },
    old: boolean,
  ) =>
    JSON.stringify([
      c.kind,
      c.name,
      old ? (renames.get(c.path) ?? c.path) : c.path,
    ]);
  const previous = before?.impact.consumers ?? [],
    next = after?.impact.consumers ?? [];
  const oldKeys = new Set(previous.map((c) => identity(c, true))),
    newKeys = new Set(next.map((c) => identity(c, false)));
  const impactDelta = {
    addedConsumers: next.filter((c) => !oldKeys.has(identity(c, false))),
    removedConsumers: previous.filter((c) => !newKeys.has(identity(c, true))),
    partial:
      delta.truncated ||
      Boolean(
        before?.impact.truncated ||
        after?.impact.truncated ||
        before?.gaps.length ||
        after?.gaps.length ||
        before?.impact.completeness === "incomplete" ||
        after?.impact.completeness === "incomplete",
      ),
  };
  return {
    base,
    head,
    ...delta,
    before,
    after,
    impactDelta,
    reviewChecks,
    scope: "source_only",
  };
}

const commitReviewCache = new WeakMap<
  AtlasIndex["graph"],
  Map<string, ReturnType<typeof computeCommitReview>>
>();

export function reviewCommits(
  root: string, base: string, head: string, profiles: readonly string[],
  scratch: string, current?: AtlasIndex,
) {
  const key = JSON.stringify([root, base, head, profiles]);
  const cache = current && commitReviewCache.get(current.graph);
  const previous = cache?.get(key);
  if (previous) return { ...previous, reuse: "cached_commit_pair" as const };
  const result = computeCommitReview(root, base, head, profiles, scratch, current);
  if (current && Buffer.byteLength(JSON.stringify(result)) <= 1024 * 1024) {
    const entries = cache ?? new Map<string, typeof result>();
    if (entries.size >= 4) entries.delete(entries.keys().next().value!);
    entries.set(key, result);
    commitReviewCache.set(current.graph, entries);
  }
  return { ...result, reuse: "computed" as const };
}
