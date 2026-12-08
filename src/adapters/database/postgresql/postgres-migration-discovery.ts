import { realpathSync } from "node:fs";
import path from "node:path";

import { normalizeWorkspaceRelativePath } from "../../../core/workspace/bounded-workspace-file.js";
import { parsePostgresMigration } from "./postgres-migration-parser.js";
import {
  DEFAULT_MAX_MIGRATION_BYTES,
  DEFAULT_MAX_MIGRATION_CANDIDATES,
  DEFAULT_MAX_MIGRATION_STATEMENTS,
  DEFAULT_MAX_MIGRATION_TOTAL_BYTES,
  HARD_MAX_MIGRATION_BYTES,
  HARD_MAX_MIGRATION_CANDIDATES,
  HARD_MAX_MIGRATION_STATEMENTS,
  HARD_MAX_MIGRATION_TOTAL_BYTES,
  type MigrationIssueCode,
  type PostgresMigrationAnalysis,
  type PostgresMigrationDiscoveryInput,
  type PostgresMigrationDiscoveryOptions,
  type PostgresMigrationDiscoveryResult,
  type PostgresMigrationIssue
} from "./postgres-migration-types.js";
import { readPostgresMigration } from "./postgres-migration-source.js";

const postgresPathPattern = /(?:^|\/)supabase\/migrations\/[^/]+\.sql$/u;
const genericMigrationPattern =
  /(?:^|\/)(?:migrations?|migrate|prisma\/migrations|drizzle)(?:\/|$)/u;
const migrationFileExtension = /\.(?:sql|js|jsx|ts|tsx|rb|py|go)$/u;

export function isPostgresMigrationPath(candidate: string): boolean {
  const normalized = normalizeWorkspaceRelativePath(candidate)?.toLowerCase();
  return normalized !== undefined && postgresPathPattern.test(normalized);
}

export function isForwardPostgresMigrationArtifactPath(
  candidate: string
): boolean {
  const normalized = normalizeWorkspaceRelativePath(candidate)?.toLowerCase();
  if (normalized === undefined || !postgresPathPattern.test(normalized)) {
    return false;
  }
  const basename = normalized.split("/").at(-1)?.replace(/\.sql$/u, "") ?? "";
  return basename !== "run_all_wbs_migrations" && !/(?:^|[._-])(?:rollback|down|verify|verification)$/u
    .test(basename);
}

function looksLikeUnclaimedMigration(candidate: string): boolean {
  const normalized = normalizeWorkspaceRelativePath(candidate)?.toLowerCase();
  return (
    normalized !== undefined &&
    migrationFileExtension.test(normalized) &&
    genericMigrationPattern.test(normalized)
  );
}

function validatedLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
  name: string
): number | PostgresMigrationIssue {
  const selected = value ?? fallback;
  if (
    !Number.isSafeInteger(selected) ||
    selected <= 0 ||
    selected > hardMaximum
  ) {
    return {
      code: "invalid_limit",
      message: `${name} must be a positive safe integer no greater than ${hardMaximum}.`,
      location: { path: ".", startLine: 1, startColumn: 1 }
    };
  }
  return selected;
}

function issue(
  code: MigrationIssueCode,
  pathValue: string,
  message: string
): PostgresMigrationIssue {
  return {
    code,
    message,
    location: { path: pathValue, startLine: 1, startColumn: 1 }
  };
}

export function discoverPostgresMigrations(
  inputs: readonly PostgresMigrationDiscoveryInput[],
  options: PostgresMigrationDiscoveryOptions
): PostgresMigrationDiscoveryResult {
  const root = realpathSync.native(path.resolve(options.root));
  const limits = [
    validatedLimit(
      options.maxBytes,
      DEFAULT_MAX_MIGRATION_BYTES,
      HARD_MAX_MIGRATION_BYTES,
      "maxBytes"
    ),
    validatedLimit(
      options.maxStatements,
      DEFAULT_MAX_MIGRATION_STATEMENTS,
      HARD_MAX_MIGRATION_STATEMENTS,
      "maxStatements"
    ),
    validatedLimit(
      options.maxCandidates,
      DEFAULT_MAX_MIGRATION_CANDIDATES,
      HARD_MAX_MIGRATION_CANDIDATES,
      "maxCandidates"
    ),
    validatedLimit(
      options.maxTotalBytes,
      DEFAULT_MAX_MIGRATION_TOTAL_BYTES,
      HARD_MAX_MIGRATION_TOTAL_BYTES,
      "maxTotalBytes"
    )
  ] as const;
  const invalid = limits.find(
    (value): value is PostgresMigrationIssue => typeof value !== "number"
  );
  if (invalid !== undefined) {
    return { migrations: [], issues: [invalid], complete: false };
  }
  const [maxBytes, maxStatements, maxCandidates, maxTotalBytes] =
    limits as readonly [number, number, number, number];
  const requestedExplicitPaths = options.explicitPostgresPaths ?? [];
  if (requestedExplicitPaths.length > maxCandidates) {
    return {
      migrations: [],
      issues: [
        issue(
          "candidate_limit",
          ".",
          `Explicit PostgreSQL paths exceed the configured ${maxCandidates} limit.`
        )
      ],
      complete: false
    };
  }
  const normalizedExplicitPaths = requestedExplicitPaths.map(
    normalizeWorkspaceRelativePath
  );
  if (normalizedExplicitPaths.some((value) => value === undefined)) {
    return {
      migrations: [],
      issues: [
        issue(
          "unsafe_path",
          ".",
          "An explicit PostgreSQL migration path is not workspace-relative."
        )
      ],
      complete: false
    };
  }
  const explicitPaths = new Set(normalizedExplicitPaths as readonly string[]);
  const seenPaths = new Set<string>();
  const candidates: PostgresMigrationDiscoveryInput[] = [];
  const migrations: PostgresMigrationAnalysis[] = [];
  const issues: PostgresMigrationIssue[] = [];
  let migrationCandidateCount = 0;

  for (const input of [...inputs].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  )) {
    const normalized = normalizeWorkspaceRelativePath(input.path);
    if (normalized === undefined) {
      if (looksLikeUnclaimedMigration(input.path)) {
        issues.push(issue("unsafe_path", input.path, "Migration path is unsafe."));
      }
      continue;
    }
    seenPaths.add(normalized);
    const explicitlyPostgres = explicitPaths.has(normalized);
    const postgres = explicitlyPostgres || isPostgresMigrationPath(normalized);
    const migrationLike = looksLikeUnclaimedMigration(normalized);
    if (postgres || migrationLike) {
      migrationCandidateCount += 1;
      if (migrationCandidateCount > maxCandidates) {
        issues.push(
          issue(
            "candidate_limit",
            normalized,
            `Migration candidates exceed the configured ${maxCandidates} limit.`
          )
        );
        break;
      }
    }
    if (input.state === "deleted" && (postgres || migrationLike)) {
      issues.push(
        issue(
          "deleted_migration",
          normalized,
          "A migration input is deleted; prior schema impact must be compared."
        )
      );
    } else if (input.state === "present" && postgres) {
      candidates.push({ ...input, path: normalized });
    } else if (input.state === "present" && migrationLike) {
      issues.push(
        issue(
          normalized.toLowerCase().endsWith(".sql")
            ? "ambiguous_dialect"
            : "unclaimed_migration",
          normalized,
          normalized.toLowerCase().endsWith(".sql")
            ? "Migration dialect is not explicit; PostgreSQL was not assumed."
            : "Code-based migration is not interpreted by the PostgreSQL static adapter."
        )
      );
    }
  }
  for (const explicitPath of explicitPaths) {
    if (!seenPaths.has(explicitPath)) {
      issues.push(
        issue(
          "unclaimed_migration",
          explicitPath,
          "Explicit PostgreSQL migration path is absent from the workspace inputs."
        )
      );
    }
  }
  let totalBytes = 0;
  for (const input of candidates) {
    try {
      const read = readPostgresMigration(input, root, maxBytes);
      if ("code" in read) {
        issues.push(issue(read.code, input.path, read.message));
        continue;
      }
      totalBytes += read.buffer.length;
      if (totalBytes > maxTotalBytes) {
        issues.push(
          issue(
            "aggregate_size_limit",
            input.path,
            `Migration inputs exceed the configured ${maxTotalBytes} aggregate byte limit.`
          )
        );
        break;
      }
      const parsed = parsePostgresMigration(read.text, {
          path: input.path,
          revision: options.revision,
          profile: options.profile,
          validFrom: options.validFrom,
          maxBytes,
          maxStatements
        });
      const historicalRevision = input.historicalRevision;
      migrations.push(Object.freeze({
        ...parsed,
        ...(historicalRevision === undefined ? {} : {
          statements: Object.freeze(parsed.statements.map((statement) => ({
            ...statement,
            evidence: {
              ...statement.evidence,
              sourceRevision: historicalRevision,
              sourceContentHash: input.contentHash
            }
          })))
        }),
        // Bind the analysis to the exact admitted byte snapshot. TextDecoder
        // may consume a UTF-8 BOM before the SQL parser hashes its string.
        contentHash: input.contentHash
      }));
    } catch {
      issues.push(
        issue("read_failure", input.path, "Migration could not be read safely.")
      );
    }
  }

  return {
    migrations,
    issues,
    complete:
      issues.length === 0 &&
      migrations.every((migration) => migration.complete)
  };
}
