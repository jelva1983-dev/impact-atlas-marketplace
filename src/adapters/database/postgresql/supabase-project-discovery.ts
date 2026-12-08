import {
  canonicalDatabaseJson,
  compareCodePoints
} from "../../../core/database/canonical-database-json.js";
import { sha256 } from "../../../core/infrastructure/hash.js";
import type { PostgresMigrationWorkspaceInput } from "./postgres-migration-source.js";
import { readSupabaseConfig } from "./supabase-config-reader.js";
import {
  discoverPostgresMigrations,
  isForwardPostgresMigrationArtifactPath
} from
  "./postgres-migration-discovery.js";
import {
  collectSupabaseProjectGroups,
  type SupabaseProjectGroup
} from "./supabase-project-layout.js";
import {
  DEFAULT_MAX_MIGRATION_CANDIDATES,
  HARD_MAX_MIGRATION_CANDIDATES,
  type PostgresMigrationAnalysis
} from "./postgres-migration-types.js";
import {
  DEFAULT_MAX_SUPABASE_INPUTS,
  DEFAULT_MAX_SUPABASE_PROJECTS,
  HARD_MAX_SUPABASE_INPUTS,
  HARD_MAX_SUPABASE_PROJECTS,
  type SupabaseMigrationDescriptor,
  type SupabaseProjectDiscovery,
  type SupabaseProjectDiscoveryOptions,
  type SupabaseProjectDiscoveryResult,
  type SupabaseProjectIssue
} from "./supabase-project-types.js";

interface ParsedMigrationName {
  readonly version: string;
  readonly name: string;
}

interface AdmittedMigration {
  readonly input: PostgresMigrationWorkspaceInput;
  readonly parsed: ParsedMigrationName;
}

function applyPlacements(
  current: AdmittedMigration[],
  placements: NonNullable<SupabaseProjectDiscoveryOptions["migrationPlacements"]>
): void {
  const byPath = new Map(current.map((entry) => [entry.input.path, entry]));
  const orderedPairs = placements.map(({ path, sha256, before, beforeSha256 }) => {
    const source = byPath.get(path);
    const successor = byPath.get(before);
    if (source?.input.contentHash !== sha256 || successor?.input.contentHash !== beforeSha256 ||
        source === undefined || successor === undefined) {
      throw new Error("A pinned PostgreSQL migration placement no longer matches its source inputs.");
    }
    return { source, successor };
  });
  for (let pass = 0; pass <= orderedPairs.length; pass += 1) {
    let moved = false;
    for (const { source, successor } of orderedPairs) {
      const from = current.indexOf(source);
      const to = current.indexOf(successor);
      if (from <= to) continue;
      current.splice(from, 1);
      current.splice(to, 0, source);
      moved = true;
    }
    if (!moved) return;
  }
  throw new Error("Pinned PostgreSQL migration placements form a cycle.");
}

function issue(
  code: SupabaseProjectIssue["code"],
  pathValue: string,
  message: string,
  severity: SupabaseProjectIssue["severity"] = "error"
): SupabaseProjectIssue {
  return { code, severity, message, path: pathValue };
}

function projectLimit(
  value: number | undefined
): number | SupabaseProjectIssue {
  const selected = value ?? DEFAULT_MAX_SUPABASE_PROJECTS;
  return Number.isSafeInteger(selected) &&
    selected > 0 &&
    selected <= HARD_MAX_SUPABASE_PROJECTS
    ? selected
    : issue(
        "invalid_limit",
        ".",
        `maxProjects must be a positive safe integer no greater than ${HARD_MAX_SUPABASE_PROJECTS}.`
      );
}

function inputLimit(
  value: number | undefined
): number | SupabaseProjectIssue {
  const selected = value ?? DEFAULT_MAX_SUPABASE_INPUTS;
  return Number.isSafeInteger(selected) &&
    selected > 0 &&
    selected <= HARD_MAX_SUPABASE_INPUTS
    ? selected
    : issue(
        "invalid_limit",
        ".",
        `maxInputs must be a positive safe integer no greater than ${HARD_MAX_SUPABASE_INPUTS}.`
      );
}

function validTimestamp(version: string): boolean {
  if (!/^[0-9]{14}$/u.test(version)) {
    return false;
  }
  const parts = [
    version.slice(0, 4),
    version.slice(4, 6),
    version.slice(6, 8),
    version.slice(8, 10),
    version.slice(10, 12),
    version.slice(12, 14)
  ].map(Number);
  const [year, month, day, hour, minute, second] = parts;
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined ||
    year < 1_000
  ) {
    return false;
  }
  const date = new Date(Date.UTC(
    year,
    month - 1,
    day,
    hour,
    minute,
    second
  ));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
}

function parseMigrationName(
  pathValue: string,
  issues: SupabaseProjectIssue[],
  allowDeterministicPartial: boolean
): ParsedMigrationName | undefined {
  const filename = pathValue.split("/").at(-1) ?? "";
  const match = /^([0-9]+)_(.+)\.sql$/u.exec(filename);
  if (
    match === null ||
    match[1] === undefined ||
    match[2] === undefined ||
    match[2].length > 240 ||
    /[\u0000-\u001F\u007F]/u.test(match[2])
  ) {
    issues.push(
      issue(
        "invalid_migration_filename",
        pathValue,
        "Supabase migration filename must be <numeric-version>_<non-empty-name>.sql.",
        allowDeterministicPartial ? "warning" : "error"
      )
    );
    if (!allowDeterministicPartial || !filename.toLowerCase().endsWith(".sql")) {
      return undefined;
    }
    const name = filename.slice(0, -4);
    const numericPrefix = /^([0-9]+)/u.exec(name)?.[1];
    return { version: numericPrefix ?? "0", name };
  }
  const version = match[1];
  if (version.length !== 14) {
    issues.push(
      issue(
        "noncanonical_migration_version",
        pathValue,
        "Legacy numeric migration version is not a canonical 14-digit timestamp.",
        allowDeterministicPartial ? "warning" : "error"
      )
    );
  } else if (!validTimestamp(version)) {
    issues.push(
      issue(
        "invalid_migration_timestamp",
        pathValue,
        "Migration version is not a valid UTC calendar timestamp.",
        allowDeterministicPartial ? "warning" : "error"
      )
    );
  }
  return { version, name: match[2] };
}

function compareVersions(
  left: ParsedMigrationName,
  right: ParsedMigrationName
): number {
  const leftOrder = left.version.replace(/^0+(?=[0-9])/u, "");
  const rightOrder = right.version.replace(/^0+(?=[0-9])/u, "");
  return leftOrder.length - rightOrder.length ||
    compareCodePoints(leftOrder, rightOrder) ||
    compareCodePoints(left.version, right.version) ||
    compareCodePoints(left.name, right.name);
}

function versionIdentity(version: string): string {
  return version.replace(/^0+(?=[0-9])/u, "");
}

function descriptorsFor(
  group: SupabaseProjectGroup,
  options: SupabaseProjectDiscoveryOptions,
  issues: SupabaseProjectIssue[]
): {
  readonly migrations: readonly SupabaseMigrationDescriptor[];
  readonly postgres: ReturnType<typeof discoverPostgresMigrations>;
} {
  const admitted: AdmittedMigration[] = [];
  const selectedMaximum =
    options.maxMigrationCandidates ?? DEFAULT_MAX_MIGRATION_CANDIDATES;
  const validMaximum =
    Number.isSafeInteger(selectedMaximum) &&
    selectedMaximum > 0 &&
    selectedMaximum <= HARD_MAX_MIGRATION_CANDIDATES;
  if (!validMaximum) {
    issues.push(
      issue(
        "invalid_limit",
        group.rootPath,
        `maxMigrationCandidates must be a positive safe integer no greater than ${HARD_MAX_MIGRATION_CANDIDATES}.`
      )
    );
  }
  const orderedInputs = [...group.migrationInputs].sort((left, right) =>
    compareCodePoints(left.path, right.path) ||
    compareCodePoints(left.state, right.state) ||
    compareCodePoints(left.contentHash, right.contentHash)
  );
  if (validMaximum && orderedInputs.length > selectedMaximum) {
    issues.push(
      issue(
        "migration_limit",
        group.rootPath,
        `Supabase migrations exceed the configured ${selectedMaximum} candidate limit.`
      )
    );
  }
  const boundedInputs = validMaximum
    ? orderedInputs.slice(0, selectedMaximum)
    : [];
  for (const input of boundedInputs) {
    if (!isForwardPostgresMigrationArtifactPath(input.path)) {
      issues.push(issue(
        "non_forward_migration_artifact",
        input.path,
        "A rollback, verification, or migration runner SQL artifact was excluded from the ordered forward migration set.",
        "warning"
      ));
      continue;
    }
    if (input.state === "deleted") {
      admitted.push({
        input,
        parsed: parseMigrationName(
          input.path,
          issues,
          options.allowDeterministicPartial === true
        ) ?? {
          version: "",
          name: ""
        }
      });
      continue;
    }
    const parsed = parseMigrationName(
      input.path,
      issues,
      options.allowDeterministicPartial === true
    );
    if (parsed !== undefined) {
      admitted.push({ input, parsed });
    }
  }
  admitted.sort((left, right) =>
    compareVersions(left.parsed, right.parsed) ||
    compareCodePoints(left.input.path, right.input.path)
  );
  const versions = new Map<string, string>();
  for (const entry of admitted) {
    const identity = versionIdentity(entry.parsed.version);
    const prior = versions.get(identity);
    if (entry.parsed.version !== "" && prior !== undefined) {
      issues.push(
        issue(
          "duplicate_migration_version",
          entry.input.path,
          `Migration version ${entry.parsed.version} is duplicated within this Supabase project.`,
          options.allowDeterministicPartial === true ? "warning" : "error"
        )
      );
    } else {
      versions.set(identity, entry.input.path);
    }
  }
  const postgres = discoverPostgresMigrations(
    admitted.map((entry) => entry.input),
    {
      root: options.root,
      revision: options.revision,
      profile: options.profile,
      validFrom: options.validFrom,
      ...(options.maxMigrationBytes === undefined
        ? {}
        : { maxBytes: options.maxMigrationBytes }),
      ...(options.maxMigrationStatements === undefined
        ? {}
        : { maxStatements: options.maxMigrationStatements }),
      ...(options.maxMigrationCandidates === undefined
        ? {}
        : { maxCandidates: options.maxMigrationCandidates }),
      ...(options.maxMigrationTotalBytes === undefined
        ? {}
        : { maxTotalBytes: options.maxMigrationTotalBytes })
    }
  );
  const analyses = new Map<string, PostgresMigrationAnalysis>(
    postgres.migrations.map((analysis) => [analysis.path, analysis])
  );
  const current = admitted.filter((entry) => entry.input.state === "present");
  if (group.rootPath === "supabase" && options.migrationPlacements !== undefined) {
    applyPlacements(current, options.migrationPlacements);
  }
  const migrations = current.map((entry, index) =>
    Object.freeze({
      ordinal: index + 1,
      version: entry.parsed.version,
      name: entry.parsed.name,
      path: entry.input.path,
      contentHash: entry.input.contentHash,
      ...(entry.input.historicalRevision === undefined
        ? {} : { historicalRevision: entry.input.historicalRevision }),
      ...(analyses.get(entry.input.path) === undefined
        ? {}
        : {
            analysis: analyses.get(
              entry.input.path
            ) as PostgresMigrationAnalysis
          })
    })
  );
  return { migrations, postgres };
}

function discoverProject(
  group: SupabaseProjectGroup,
  options: SupabaseProjectDiscoveryOptions
): SupabaseProjectDiscovery {
  const issues = [...group.issues];
  const presentConfigs = group.configInputs.filter(
    (input) => input.state === "present"
  );
  if (group.configInputs.some((input) => input.state === "deleted")) {
    issues.push(
      issue(
        "config_deleted",
        `${group.rootPath}/config.toml`,
        "Supabase config is deleted in the current workspace snapshot."
      )
    );
  }
  if (presentConfigs.length === 0) {
    issues.push(
      issue(
        "config_missing",
        `${group.rootPath}/config.toml`,
        "Supabase migrations were found without a current config.toml.",
        options.allowDeterministicPartial === true ? "warning" : "error"
      )
    );
  } else if (presentConfigs.length > 1) {
    issues.push(
      issue(
        "config_duplicate",
        `${group.rootPath}/config.toml`,
        "Multiple Supabase config inputs resolve to the same project."
      )
    );
  }
  const configResult = presentConfigs[0] === undefined
    ? { issues: [] }
    : readSupabaseConfig(presentConfigs[0], {
        root: options.root,
        ...(options.maxConfigBytes === undefined
          ? {}
          : { maxConfigBytes: options.maxConfigBytes }),
        ...(options.maxConfigEntries === undefined
          ? {}
          : { maxConfigEntries: options.maxConfigEntries })
      });
  issues.push(...configResult.issues);
  const discovered = descriptorsFor(group, options, issues);
  const migrationSetHash = sha256(canonicalDatabaseJson({
    domain: "impact-atlas.supabase-migration-set.v1",
    rootPath: group.rootPath,
    migrations: discovered.migrations.map((migration) => [
      migration.ordinal,
      migration.version,
      migration.path,
      migration.contentHash,
      ...(migration.historicalRevision === undefined ? [] : [migration.historicalRevision])
    ])
  }));
  issues.sort((left, right) =>
    compareCodePoints(left.path, right.path) ||
    compareCodePoints(left.code, right.code) ||
    compareCodePoints(left.message, right.message)
  );
  const hasBlockingIssue = issues.some((entry) => entry.severity === "error");
  const hasPartialIdentityIssue = issues.some((entry) => [
    "config_deleted",
    "config_missing",
    "duplicate_migration_version",
    "invalid_migration_filename",
    "invalid_migration_timestamp",
    "non_forward_migration_artifact",
    "noncanonical_migration_version"
  ].includes(entry.code));
  const migrationsVerified =
    !hasBlockingIssue &&
    !hasPartialIdentityIssue &&
    discovered.postgres.complete &&
    discovered.migrations.every(
      (migration) => migration.analysis?.complete === true
    );
  return Object.freeze({
    rootPath: group.rootPath,
    ...(configResult.config === undefined
      ? {}
      : { config: configResult.config }),
    migrations: Object.freeze(discovered.migrations),
    migrationSetHash,
    migrationSetStatus:
      migrationsVerified ? "static_snapshot_verified" : "candidate",
    driftStatus: "not_checked",
    issues: Object.freeze(issues),
    postgresIssues: Object.freeze(discovered.postgres.issues),
    complete:
      migrationsVerified
  });
}

export function discoverSupabaseProjects(
  inputs: readonly PostgresMigrationWorkspaceInput[],
  options: SupabaseProjectDiscoveryOptions
): SupabaseProjectDiscoveryResult {
  const maximumProjects = projectLimit(options.maxProjects);
  const maximumInputs = inputLimit(options.maxInputs);
  if (
    typeof maximumProjects !== "number" ||
    typeof maximumInputs !== "number"
  ) {
    const invalidLimit = typeof maximumProjects !== "number"
      ? maximumProjects
      : maximumInputs as SupabaseProjectIssue;
    return Object.freeze({
      projects: Object.freeze([]),
      issues: Object.freeze([invalidLimit]),
      complete: false
    });
  }
  if (inputs.length > maximumInputs) {
    return Object.freeze({
      projects: Object.freeze([]),
      issues: Object.freeze([
        issue(
          "input_limit",
          ".",
          `Supabase inputs exceed the configured ${maximumInputs} limit.`
        )
      ]),
      complete: false
    });
  }
  const collected = collectSupabaseProjectGroups(inputs);
  const groups = collected.groups;
  if (groups.length > maximumProjects) {
    const limitIssue = issue(
      "project_limit",
      ".",
      `Supabase projects exceed the configured ${maximumProjects} limit.`
    );
    return Object.freeze({
      projects: Object.freeze(
        groups
          .slice(0, maximumProjects)
          .map((group) => discoverProject(group, options))
      ),
      issues: Object.freeze([...collected.issues, limitIssue]),
      complete: false
    });
  }
  const projects = Object.freeze(
    groups.map((group) => discoverProject(group, options))
  );
  return Object.freeze({
    projects,
    issues: Object.freeze([...collected.issues]),
    complete:
      collected.issues.length === 0 &&
      projects.every((project) => project.complete)
  });
}
