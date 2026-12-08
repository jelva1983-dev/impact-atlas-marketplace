import path from "node:path";

import { stableId } from "../infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import { normalizeDatabaseCatalogContext } from "./database-context.js";
import type {
  DatabaseAdapterIdentity,
  DatabaseWorkspaceContext
} from "./database-ir.js";
import {
  validateReplayRuntimeReference,
  validateReplaySettingName
} from "./database-replay-security.js";

const CONTROL = /[\u0000-\u001F\u007F]/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_TEXT_LENGTH = 2_048;
const MAX_MIGRATIONS = 10_000;
const MAX_MIGRATION_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_MIGRATION_BYTES = 256 * 1024 * 1024;
const MAX_STATEMENT_FINGERPRINTS = 50_000;
const MAX_SETTINGS = 256;
const MAX_EXTENSIONS = 256;

export interface DatabaseReplaySetting {
  readonly name: string;
  readonly valueHash: string;
}

export interface DatabaseReplayExtension {
  readonly name: string;
  readonly version: string;
}

export interface DatabaseReplayMigration {
  readonly ordinal: number;
  readonly path: string;
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly statementFingerprints: readonly string[];
}

export interface DatabaseReplayIsolationPolicy {
  readonly network: "none";
  readonly hostEnvironment: "empty_allowlist";
  readonly inputs: "copied_read_only";
  readonly containerSocket: "absent";
  readonly hostDatabaseAccess: "none";
  readonly privileges: "unprivileged";
  readonly filesystem: "ephemeral";
}

export interface DatabaseReplayResourceLimits {
  readonly cpuTimeMs: number;
  readonly memoryBytes: number;
  readonly processCount: number;
  readonly diskBytes: number;
  readonly statementTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly wallClockTimeoutMs: number;
}

export interface DatabaseReplayManifestInput {
  readonly authorization: "explicit_replay";
  readonly workspace: DatabaseWorkspaceContext;
  readonly targetId: string;
  readonly adapter: DatabaseAdapterIdentity;
  readonly operation: {
    readonly operationId: string;
    readonly operationVersion: string;
  };
  readonly provider: {
    readonly providerId: string;
    readonly providerVersion: string;
  };
  readonly runtime: {
    readonly immutableReference: string;
    readonly sha256Digest: string;
  };
  readonly engine: {
    readonly version: string;
    readonly locale: string;
    readonly collation: string;
    readonly encoding: string;
    readonly timezone: string;
    readonly settings: readonly DatabaseReplaySetting[];
    readonly extensions: readonly DatabaseReplayExtension[];
  };
  readonly migrations: readonly DatabaseReplayMigration[];
  readonly isolation: DatabaseReplayIsolationPolicy;
  readonly limits: DatabaseReplayResourceLimits;
}

export interface DatabaseReplayManifest extends DatabaseReplayManifestInput {
  readonly formatVersion: 1;
  readonly manifestId: string;
}

export type DatabaseReplayCleanup =
  | "not_required"
  | "pending"
  | "verified"
  | "failed";

export type DatabaseReplayDeterminism =
  | "not_verified"
  | "verified_two_clean_runs"
  | "mismatch";

export type DatabaseReplayDiagnosticCode =
  | "REPLAY_AUTHORIZATION_REQUIRED"
  | "REPLAY_MANIFEST_INVALID"
  | "REPLAY_RUNTIME_UNAVAILABLE"
  | "REPLAY_RUNTIME_IDENTITY_MISMATCH"
  | "REPLAY_ISOLATION_UNVERIFIED"
  | "REPLAY_INPUT_CHANGED"
  | "REPLAY_PREFLIGHT_REJECTED"
  | "REPLAY_RESOURCE_LIMIT_EXCEEDED"
  | "REPLAY_STARTUP_FAILED"
  | "REPLAY_MIGRATION_FAILED"
  | "REPLAY_CATALOG_FAILED"
  | "REPLAY_NONDETERMINISTIC"
  | "REPLAY_CLEANUP_FAILED"
  | "REPLAY_CANCELLED"
  | "REPLAY_INTERNAL_FAILURE";

export interface DatabaseReplayDiagnostic {
  readonly code: DatabaseReplayDiagnosticCode;
  readonly severity: "warning" | "error";
  readonly subject?: "manifest" | "runtime" | "input" | "migration"
    | "catalog" | "cleanup";
}

export type DatabaseReplayRunState =
  | "not_started"
  | "runtime_attested"
  | "inputs_staged"
  | "sandbox_created"
  | "engine_ready"
  | "migrations_applied"
  | "catalog_extracted"
  | "cleanup_verified"
  | "failed";

export interface DatabaseReplayRunSummary {
  readonly ordinal: 1 | 2;
  readonly runId: string;
  readonly state: DatabaseReplayRunState;
  readonly cleanup: DatabaseReplayCleanup;
  readonly engineFingerprint?: string;
  readonly catalogContentId?: string;
  readonly diagnostics: readonly DatabaseReplayDiagnostic[];
}

export interface DatabaseReplayResult {
  readonly status: "succeeded" | "incomplete" | "failed";
  readonly manifestId: string;
  readonly replayId: string;
  readonly determinism: DatabaseReplayDeterminism;
  readonly cleanup: DatabaseReplayCleanup;
  readonly runs: readonly DatabaseReplayRunSummary[];
  readonly diagnostics: readonly DatabaseReplayDiagnostic[];
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function only(
  value: unknown,
  fields: readonly string[],
  label: string
): Record<string, unknown> {
  const result = record(value, label);
  const unexpected = Object.keys(result).find((key) => !fields.includes(key));
  if (unexpected !== undefined) {
    throw new TypeError(`${label} contains an unsupported field.`);
  }
  return result;
}

function text(value: unknown, label: string, maximum = MAX_TEXT_LENGTH): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    value !== value.trim() ||
    CONTROL.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function digest(value: unknown, label: string): string {
  const normalized = text(value, label, 64);
  if (!SHA256.test(normalized)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 digest.`);
  }
  return normalized;
}

function positiveLimit(
  value: unknown,
  label: string,
  maximum: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximum
  ) {
    throw new RangeError(`${label} must be between 1 and ${maximum}.`);
  }
  return value;
}

function normalizedPath(value: unknown): string {
  const candidate = text(value, "Replay migration path", 4_096);
  if (
    candidate.includes("\\") ||
    path.posix.isAbsolute(candidate) ||
    path.win32.isAbsolute(candidate) ||
    path.posix.normalize(candidate) !== candidate ||
    candidate.split("/").some((part) => part === "" || part === "." ||
      part === "..")
  ) {
    throw new TypeError("Replay migration path must be workspace-relative.");
  }
  return candidate;
}

function normalizeAdapter(value: DatabaseAdapterIdentity):
DatabaseAdapterIdentity {
  only(value, [
    "adapterId", "adapterVersion", "family", "dialect", "flavor"
  ], "Replay adapter");
  return {
    adapterId: text(value.adapterId, "Replay adapter ID"),
    adapterVersion: text(value.adapterVersion, "Replay adapter version"),
    family: text(value.family, "Replay adapter family"),
    dialect: text(value.dialect, "Replay adapter dialect"),
    ...(value.flavor === undefined
      ? {}
      : { flavor: text(value.flavor, "Replay adapter flavor") })
  };
}

function normalizeNamedValues<T extends DatabaseReplaySetting |
DatabaseReplayExtension>(
  values: readonly T[],
  label: string,
  maximum: number
): readonly T[] {
  if (!Array.isArray(values) || values.length > maximum) {
    throw new RangeError(`${label} exceeds the limit of ${maximum}.`);
  }
  const normalized = values.map((entry) => {
    const object = only(
      entry,
      "valueHash" in entry ? ["name", "valueHash"] : ["name", "version"],
      label
    );
    const name = text(object.name, `${label} name`, 512);
    if ("valueHash" in entry) {
      return {
        name: validateReplaySettingName(name),
        valueHash: digest(object.valueHash, `${label} value hash`)
      } as T;
    }
    return {
      name,
      version: text(object.version, `${label} version`, 512)
    } as T;
  }).sort((left, right) => compareCodePoints(left.name, right.name));
  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index]?.name === normalized[index - 1]?.name) {
      throw new TypeError(`${label} contains a duplicate name.`);
    }
  }
  return normalized;
}

function normalizeMigrations(
  values: readonly DatabaseReplayMigration[]
): readonly DatabaseReplayMigration[] {
  if (!Array.isArray(values) || values.length > MAX_MIGRATIONS) {
    throw new RangeError(
      `Replay migrations exceed the limit of ${MAX_MIGRATIONS}.`
    );
  }
  const paths = new Set<string>();
  let totalBytes = 0;
  let totalStatements = 0;
  return values.map((migration, index) => {
    only(migration, [
      "ordinal", "path", "contentHash", "sizeBytes", "statementFingerprints"
    ], "Replay migration");
    if (migration.ordinal !== index + 1) {
      throw new TypeError("Replay migration ordinals must be contiguous.");
    }
    const migrationPath = normalizedPath(migration.path);
    if (paths.has(migrationPath)) {
      throw new TypeError("Replay migration paths must be unique.");
    }
    paths.add(migrationPath);
    const sizeBytes = positiveLimit(
      migration.sizeBytes,
      "Replay migration size",
      MAX_MIGRATION_BYTES
    );
    totalBytes += sizeBytes;
    if (totalBytes > MAX_TOTAL_MIGRATION_BYTES) {
      throw new RangeError("Replay migration aggregate byte limit exceeded.");
    }
    if (!Array.isArray(migration.statementFingerprints)) {
      throw new TypeError("Replay statement fingerprints must be an array.");
    }
    totalStatements += migration.statementFingerprints.length;
    if (totalStatements > MAX_STATEMENT_FINGERPRINTS) {
      throw new RangeError(
        "Replay statement fingerprint aggregate limit exceeded."
      );
    }
    return {
      ordinal: migration.ordinal,
      path: migrationPath,
      contentHash: digest(migration.contentHash, "Replay migration content hash"),
      sizeBytes,
      statementFingerprints: migration.statementFingerprints.map(
        (fingerprint: unknown) => digest(
          fingerprint,
          "Replay statement fingerprint"
        )
      )
    };
  });
}

function normalizeIsolation(
  value: DatabaseReplayIsolationPolicy
): DatabaseReplayIsolationPolicy {
  only(value, [
    "network", "hostEnvironment", "inputs", "containerSocket",
    "hostDatabaseAccess", "privileges", "filesystem"
  ], "Replay isolation policy");
  const expected: DatabaseReplayIsolationPolicy = {
    network: "none",
    hostEnvironment: "empty_allowlist",
    inputs: "copied_read_only",
    containerSocket: "absent",
    hostDatabaseAccess: "none",
    privileges: "unprivileged",
    filesystem: "ephemeral"
  };
  for (const key of Object.keys(expected) as
  (keyof DatabaseReplayIsolationPolicy)[]) {
    if (value[key] !== expected[key]) {
      throw new TypeError(`Replay isolation ${key} is not permitted.`);
    }
  }
  return expected;
}

function normalizeLimits(
  value: DatabaseReplayResourceLimits
): DatabaseReplayResourceLimits {
  only(value, [
    "cpuTimeMs", "memoryBytes", "processCount", "diskBytes",
    "statementTimeoutMs", "startupTimeoutMs", "wallClockTimeoutMs"
  ], "Replay resource limits");
  const normalized = {
    cpuTimeMs: positiveLimit(value.cpuTimeMs, "Replay CPU time", 3_600_000),
    memoryBytes: positiveLimit(
      value.memoryBytes, "Replay memory", 16 * 1024 * 1024 * 1024
    ),
    processCount: positiveLimit(value.processCount, "Replay process count", 4_096),
    diskBytes: positiveLimit(
      value.diskBytes, "Replay disk", 64 * 1024 * 1024 * 1024
    ),
    statementTimeoutMs: positiveLimit(
      value.statementTimeoutMs, "Replay statement timeout", 600_000
    ),
    startupTimeoutMs: positiveLimit(
      value.startupTimeoutMs, "Replay startup timeout", 300_000
    ),
    wallClockTimeoutMs: positiveLimit(
      value.wallClockTimeoutMs, "Replay wall-clock timeout", 3_600_000
    )
  };
  if (
    normalized.statementTimeoutMs > normalized.wallClockTimeoutMs ||
    normalized.startupTimeoutMs > normalized.wallClockTimeoutMs ||
    normalized.cpuTimeMs > normalized.wallClockTimeoutMs
  ) {
    throw new RangeError(
      "Replay per-stage limits cannot exceed the wall-clock timeout."
    );
  }
  return normalized;
}

export function createDatabaseReplayManifest(
  input: DatabaseReplayManifestInput
): DatabaseReplayManifest {
  only(input, [
    "authorization", "workspace", "targetId", "adapter", "operation",
    "provider", "runtime", "engine", "migrations", "isolation", "limits"
  ], "Database replay manifest");
  if (input.authorization !== "explicit_replay") {
    throw new TypeError("Database replay requires explicit authorization.");
  }
  only(input.operation, ["operationId", "operationVersion"], "Replay operation");
  only(input.provider, ["providerId", "providerVersion"], "Replay provider");
  only(input.runtime, ["immutableReference", "sha256Digest"], "Replay runtime");
  only(input.engine, [
    "version", "locale", "collation", "encoding", "timezone", "settings",
    "extensions"
  ], "Replay engine");
  const workspace = normalizeDatabaseCatalogContext(
    "source_intent",
    input.workspace
  ) as DatabaseWorkspaceContext;
  const runtimeDigest = digest(input.runtime.sha256Digest, "Replay runtime digest");
  const normalized: DatabaseReplayManifestInput = {
    authorization: "explicit_replay",
    workspace,
    targetId: text(input.targetId, "Replay target ID"),
    adapter: normalizeAdapter(input.adapter),
    operation: {
      operationId: text(input.operation.operationId, "Replay operation ID"),
      operationVersion: text(
        input.operation.operationVersion,
        "Replay operation version"
      )
    },
    provider: {
      providerId: text(input.provider.providerId, "Replay provider ID"),
      providerVersion: text(
        input.provider.providerVersion,
        "Replay provider version"
      )
    },
    runtime: {
      immutableReference: validateReplayRuntimeReference(
        text(input.runtime.immutableReference, "Replay runtime reference"),
        runtimeDigest
      ),
      sha256Digest: runtimeDigest
    },
    engine: {
      version: text(input.engine.version, "Replay engine version", 512),
      locale: text(input.engine.locale, "Replay engine locale", 512),
      collation: text(input.engine.collation, "Replay engine collation", 512),
      encoding: text(input.engine.encoding, "Replay engine encoding", 512),
      timezone: text(input.engine.timezone, "Replay engine timezone", 512),
      settings: normalizeNamedValues(
        input.engine.settings,
        "Replay engine settings",
        MAX_SETTINGS
      ),
      extensions: normalizeNamedValues(
        input.engine.extensions,
        "Replay engine extensions",
        MAX_EXTENSIONS
      )
    },
    migrations: normalizeMigrations(input.migrations),
    isolation: normalizeIsolation(input.isolation),
    limits: normalizeLimits(input.limits)
  };
  const manifestId = stableId(
    "dbreplaymanifest",
    canonicalDatabaseJson(normalized as unknown as DatabaseJsonValue)
  );
  return freezeDatabaseValue(structuredClone({
    formatVersion: 1,
    manifestId,
    ...normalized
  }));
}
