import { compareCodePoints } from
  "../../../core/database/canonical-database-json.js";
import {
  normalizeWorkspaceRelativePath,
  type WorkspaceSnapshotInput
} from "../../../core/workspace/bounded-workspace-file.js";
import type { PostgresMigrationWorkspaceInput } from "./postgres-migration-source.js";
import type { SupabaseProjectIssue } from
  "./supabase-project-types.js";

export interface SupabaseProjectGroup {
  readonly rootPath: string;
  readonly configInputs: WorkspaceSnapshotInput[];
  readonly migrationInputs: PostgresMigrationWorkspaceInput[];
  readonly issues: SupabaseProjectIssue[];
}

interface SupabaseLayoutInput {
  readonly input: WorkspaceSnapshotInput;
  readonly normalized: string;
  readonly rootPath: string;
  readonly tail: readonly string[];
  readonly collisionKey: string;
}

export interface CollectedSupabaseProjectGroups {
  readonly groups: readonly SupabaseProjectGroup[];
  readonly issues: readonly SupabaseProjectIssue[];
}

function issue(
  code: SupabaseProjectIssue["code"],
  pathValue: string,
  message: string
): SupabaseProjectIssue {
  return { code, severity: "error", message, path: pathValue };
}

function groupFor(
  groups: Map<string, SupabaseProjectGroup>,
  rootPath: string
): SupabaseProjectGroup {
  const key = rootPath.normalize("NFC").toLowerCase();
  const existing = groups.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const created: SupabaseProjectGroup = {
    rootPath,
    configInputs: [],
    migrationInputs: [],
    issues: []
  };
  groups.set(key, created);
  return created;
}

function layoutFor(
  input: WorkspaceSnapshotInput
): SupabaseLayoutInput | undefined {
  const normalized = normalizeWorkspaceRelativePath(input.path);
  if (normalized === undefined) {
    return undefined;
  }
  const segments = normalized.split("/");
  let supabaseIndex = -1;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index]?.toLowerCase() === "supabase") {
      supabaseIndex = index;
      break;
    }
  }
  if (supabaseIndex < 0) {
    return undefined;
  }
  const tail = segments.slice(supabaseIndex + 1);
  if (
    !(
      tail.length === 1 && tail[0]?.toLowerCase() === "config.toml" ||
      tail[0]?.toLowerCase() === "migrations"
    )
  ) {
    return undefined;
  }
  return {
    input,
    normalized,
    rootPath: segments.slice(0, supabaseIndex + 1).join("/"),
    tail,
    collisionKey: normalized.normalize("NFC").toLowerCase()
  };
}

function layoutOrder(
  left: SupabaseLayoutInput,
  right: SupabaseLayoutInput
): number {
  return compareCodePoints(left.collisionKey, right.collisionKey) ||
    compareCodePoints(left.normalized, right.normalized) ||
    compareCodePoints(left.input.state, right.input.state) ||
    compareCodePoints(left.input.contentHash, right.input.contentHash) ||
    compareCodePoints(left.input.absolutePath, right.input.absolutePath);
}

function issueOrder(
  left: SupabaseProjectIssue,
  right: SupabaseProjectIssue
): number {
  return compareCodePoints(left.path, right.path) ||
    compareCodePoints(left.code, right.code);
}

export function collectSupabaseProjectGroups(
  inputs: readonly WorkspaceSnapshotInput[]
): CollectedSupabaseProjectGroups {
  const groups = new Map<string, SupabaseProjectGroup>();
  const topLevelIssues: SupabaseProjectIssue[] = [];
  const layouts: SupabaseLayoutInput[] = [];
  for (const input of inputs) {
    const layout = layoutFor(input);
    if (layout !== undefined) {
      layouts.push(layout);
    } else if (
      input.path.replaceAll("\\", "/").toLowerCase().includes("supabase/")
    ) {
      topLevelIssues.push(
        issue(
          "unexpected_supabase_input",
          ".",
          "A Supabase-looking input path is unsafe or unsupported."
        )
      );
    }
  }
  layouts.sort(layoutOrder);
  const collisionCounts = new Map<string, number>();
  for (const layout of layouts) {
    collisionCounts.set(
      layout.collisionKey,
      (collisionCounts.get(layout.collisionKey) ?? 0) + 1
    );
  }
  const reportedCollisions = new Set<string>();
  for (const layout of layouts) {
    const { input, normalized, rootPath, tail } = layout;
    const group = groupFor(groups, rootPath);
    if ((collisionCounts.get(layout.collisionKey) ?? 0) > 1) {
      if (!reportedCollisions.has(layout.collisionKey)) {
        reportedCollisions.add(layout.collisionKey);
        group.issues.push(
          issue(
            "duplicate_migration_path",
            normalized,
            "Supabase inputs collide under case-insensitive normalized path rules."
          )
        );
      }
      continue;
    }
    if (
      rootPath.split("/").at(-1) !== "supabase" ||
      tail[0] !== tail[0]?.toLowerCase()
    ) {
      group.issues.push(
        issue(
          "noncanonical_supabase_path",
          normalized,
          "Supabase paths must use canonical lowercase directory names."
        )
      );
    }
    if (tail.length === 1 && tail[0] === "config.toml") {
      group.configInputs.push({ ...input, path: normalized });
    } else if (
      tail.length === 2 &&
      tail[0] === "migrations" &&
      tail[1] !== undefined
    ) {
      group.migrationInputs.push({ ...input, path: normalized });
    } else {
      group.issues.push(
        issue(
          "unexpected_supabase_input",
          normalized,
          "Only direct SQL children of a Supabase migrations directory are supported."
        )
      );
    }
  }
  return {
    groups: [...groups.values()]
      .map((group) => ({ ...group, issues: group.issues.sort(issueOrder) }))
      .sort((left, right) =>
        compareCodePoints(left.rootPath, right.rootPath)
      ),
    issues: topLevelIssues.sort(issueOrder)
  };
}
