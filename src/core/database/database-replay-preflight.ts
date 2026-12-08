import path from "node:path";

import { stableId } from "../infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import type { DatabaseAdapterIdentity } from "./database-ir.js";

const CONTROL = /[\u0000-\u001F\u007F]/u;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:+/@-]*$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MANIFEST_ID = /^dbreplaymanifest:[a-f0-9]{24}$/u;
const MAX_ID_LENGTH = 512;
const MAX_PATH_LENGTH = 4_096;
const MAX_MIGRATIONS = 10_000;
const MAX_MIGRATION_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_MIGRATION_BYTES = 256 * 1024 * 1024;
const MAX_STATEMENTS = 50_000;
const MAX_FINDINGS = 50_000;
const MAX_TOTAL_PATH_UNITS = 16 * 1024 * 1024;

export type DatabaseReplayPreflightDecision = "approved" | "rejected" | "indeterminate";
export type DatabaseReplayPreflightStatus = "complete" | "truncated" | "failed";
export type DatabaseReplayPreflightDisposition = "allowed" | "denied" | "unknown";

export type DatabaseReplayPreflightFindingCode =
  | "CLIENT_META_COMMAND" | "EXTERNAL_IO" | "HOST_FILE_ACCESS"
  | "NETWORK_ACCESS" | "DYNAMIC_EXECUTION" | "ELEVATED_PRIVILEGE"
  | "RUNTIME_CONFIGURATION" | "EXTENSION_NOT_ALLOWLISTED"
  | "LANGUAGE_NOT_ALLOWLISTED" | "NONTRANSACTIONAL" | "NONDETERMINISTIC"
  | "UNKNOWN_CONSTRUCT" | "MALFORMED_INPUT" | "MANIFEST_MISMATCH"
  | "INPUT_CHANGED" | "LIMIT_EXCEEDED";

export interface DatabaseReplayPreflightLocation {
  readonly path: string;
  readonly startLine: number; readonly startColumn: number;
  readonly endLine?: number; readonly endColumn?: number;
}

export interface DatabaseReplayPreflightFinding {
  readonly code: DatabaseReplayPreflightFindingCode;
  readonly disposition: "denied" | "unknown";
  readonly migrationOrdinal: number;
  readonly statementOrdinal?: number; readonly statementFingerprint?: string;
  readonly location?: DatabaseReplayPreflightLocation;
}

export interface DatabaseReplayPreflightStatement {
  readonly ordinal: number; readonly fingerprint: string;
  readonly disposition: DatabaseReplayPreflightDisposition;
}

export interface DatabaseReplayPreflightMigration {
  readonly ordinal: number; readonly path: string;
  readonly contentHash: string; readonly sizeBytes: number;
  readonly statements: readonly DatabaseReplayPreflightStatement[];
}

export interface DatabaseReplayPreflightReceiptInput {
  readonly manifestId: string;
  readonly adapter: DatabaseAdapterIdentity;
  readonly operation: Readonly<{
    operationId: string; operationVersion: string;
  }>;
  readonly engine: Readonly<{ version: string; runtimeDigest: string }>;
  readonly policy: Readonly<{ policyId: string; policyVersion: string }>;
  readonly decision: DatabaseReplayPreflightDecision;
  readonly status: DatabaseReplayPreflightStatus;
  readonly migrations: readonly DatabaseReplayPreflightMigration[];
  readonly findings: readonly DatabaseReplayPreflightFinding[];
}

export interface DatabaseReplayPreflightLimits {
  readonly migrationCount: number; readonly statementCount: number;
  readonly findingCount: number; readonly totalMigrationBytes: number;
  readonly totalPathUnits: number;
  readonly truncated: boolean;
}

export interface DatabaseReplayPreflightReceipt
  extends DatabaseReplayPreflightReceiptInput {
  readonly formatVersion: 1; readonly receiptId: string;
  readonly executable: boolean;
  readonly limits: DatabaseReplayPreflightLimits;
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
  if (Object.keys(result).some((key) => !fields.includes(key))) {
    throw new TypeError(`${label} contains an unsupported field.`);
  }
  return result;
}

function identifier(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH ||
    value !== value.trim() ||
    CONTROL.test(value) ||
    !SAFE_ID.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

function digest(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 digest.`);
  }
  return value;
}

function ordinal(value: unknown, expected: number, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value !== expected ||
    expected < 1
  ) {
    throw new TypeError(`${label} must be contiguous and one-based.`);
  }
  return expected;
}

function positive(value: unknown, maximum: number, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new RangeError(`${label} is outside its supported bound.`);
  }
  return value;
}

function workspacePath(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    value !== value.trim() ||
    CONTROL.test(value) ||
    value.includes("\\") ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value) ||
    path.posix.normalize(value) !== value ||
    value.split("/").some((part) =>
      part === "" || part === "." || part === "..")
  ) {
    throw new TypeError("Preflight path must be workspace-relative.");
  }
  return value;
}

function normalizeAdapter(
  value: DatabaseAdapterIdentity
): DatabaseAdapterIdentity {
  only(value, [
    "adapterId", "adapterVersion", "family", "dialect", "flavor"
  ], "Preflight adapter");
  return {
    adapterId: identifier(value.adapterId, "Preflight adapter ID"),
    adapterVersion: identifier(
      value.adapterVersion,
      "Preflight adapter version"
    ),
    family: identifier(value.family, "Preflight adapter family"),
    dialect: identifier(value.dialect, "Preflight adapter dialect"),
    ...(value.flavor === undefined
      ? {}
      : { flavor: identifier(value.flavor, "Preflight adapter flavor") })
  };
}

interface MigrationNormalization {
  readonly migrations: readonly DatabaseReplayPreflightMigration[];
  readonly statements: number;
  readonly totalBytes: number;
  readonly totalPathUnits: number;
  readonly dispositions: readonly DatabaseReplayPreflightDisposition[];
}

function normalizeMigrations(
  values: readonly DatabaseReplayPreflightMigration[]
): MigrationNormalization {
  if (!Array.isArray(values) || values.length > MAX_MIGRATIONS) {
    throw new RangeError("Preflight migration count exceeds its bound.");
  }
  const paths = new Set<string>();
  const dispositions: DatabaseReplayPreflightDisposition[] = [];
  let statementCount = 0;
  let totalBytes = 0;
  let totalPathUnits = 0;
  const migrations = values.map((migration, migrationIndex) => {
    only(migration, [
      "ordinal", "path", "contentHash", "sizeBytes", "statements"
    ], "Preflight migration");
    const migrationOrdinal = ordinal(
      migration.ordinal,
      migrationIndex + 1,
      "Preflight migration ordinal"
    );
    const normalizedPath = workspacePath(migration.path);
    if (paths.has(normalizedPath)) {
      throw new TypeError("Preflight migration paths must be unique.");
    }
    paths.add(normalizedPath);
    totalPathUnits += normalizedPath.length;
    if (totalPathUnits > MAX_TOTAL_PATH_UNITS) {
      throw new RangeError("Preflight path budget exceeded.");
    }
    const sizeBytes = positive(
      migration.sizeBytes,
      MAX_MIGRATION_BYTES,
      "Preflight migration size"
    );
    totalBytes += sizeBytes;
    if (totalBytes > MAX_TOTAL_MIGRATION_BYTES) {
      throw new RangeError("Preflight migration byte budget exceeded.");
    }
    if (!Array.isArray(migration.statements)) {
      throw new TypeError("Preflight statements must be an array.");
    }
    statementCount += migration.statements.length;
    if (statementCount > MAX_STATEMENTS) {
      throw new RangeError("Preflight statement count exceeds its bound.");
    }
    const statements = migration.statements.map((
      statement: DatabaseReplayPreflightStatement,
      index: number
    ) => {
      only(statement, [
        "ordinal", "fingerprint", "disposition"
      ], "Preflight statement");
      const disposition = statement.disposition;
      if (
        disposition !== "allowed" &&
        disposition !== "denied" &&
        disposition !== "unknown"
      ) {
        throw new TypeError("Preflight statement disposition is invalid.");
      }
      dispositions.push(disposition);
      return {
        ordinal: ordinal(
          statement.ordinal,
          index + 1,
          "Preflight statement ordinal"
        ),
        fingerprint: digest(
          statement.fingerprint,
          "Preflight statement fingerprint"
        ),
        disposition
      };
    });
    return {
      ordinal: migrationOrdinal,
      path: normalizedPath,
      contentHash: digest(
        migration.contentHash,
        "Preflight migration content hash"
      ),
      sizeBytes,
      statements
    };
  });
  return {
    migrations,
    statements: statementCount,
    totalBytes,
    totalPathUnits,
    dispositions
  };
}

function location(
  value: DatabaseReplayPreflightLocation,
  migrationPath: string
): DatabaseReplayPreflightLocation {
  only(value, [
    "path", "startLine", "startColumn", "endLine", "endColumn"
  ], "Preflight finding location");
  const normalizedPath = workspacePath(value.path);
  if (normalizedPath !== migrationPath) {
    throw new TypeError("Preflight finding location path is inconsistent.");
  }
  const startLine = positive(value.startLine, 10_000_000, "Start line");
  const startColumn = positive(
    value.startColumn,
    10_000_000,
    "Start column"
  );
  const endLine = value.endLine === undefined
    ? undefined
    : positive(value.endLine, 10_000_000, "End line");
  const endColumn = value.endColumn === undefined
    ? undefined
    : positive(value.endColumn, 10_000_000, "End column");
  if (
    (endLine === undefined) !== (endColumn === undefined) ||
    (endLine !== undefined &&
      (endLine < startLine ||
        (endLine === startLine && (endColumn as number) < startColumn)))
  ) {
    throw new TypeError("Preflight finding location range is invalid.");
  }
  return {
    path: normalizedPath,
    startLine,
    startColumn,
    ...(endLine === undefined ? {} : { endLine, endColumn: endColumn as number })
  };
}

const FINDING_CODES = new Set<DatabaseReplayPreflightFindingCode>([
  "CLIENT_META_COMMAND", "EXTERNAL_IO", "HOST_FILE_ACCESS", "NETWORK_ACCESS",
  "DYNAMIC_EXECUTION", "ELEVATED_PRIVILEGE", "RUNTIME_CONFIGURATION",
  "EXTENSION_NOT_ALLOWLISTED", "LANGUAGE_NOT_ALLOWLISTED",
  "NONTRANSACTIONAL", "NONDETERMINISTIC", "UNKNOWN_CONSTRUCT",
  "MALFORMED_INPUT", "MANIFEST_MISMATCH", "INPUT_CHANGED", "LIMIT_EXCEEDED"
]);

function normalizeFindings(
  values: readonly DatabaseReplayPreflightFinding[],
  migrations: readonly DatabaseReplayPreflightMigration[]
): readonly DatabaseReplayPreflightFinding[] {
  if (!Array.isArray(values) || values.length > MAX_FINDINGS) {
    throw new RangeError("Preflight finding count exceeds its bound.");
  }
  return values.map((finding) => {
    only(finding, [
      "code", "disposition", "migrationOrdinal", "statementOrdinal",
      "statementFingerprint", "location"
    ], "Preflight finding");
    if (
      !FINDING_CODES.has(finding.code) ||
      (finding.disposition !== "denied" &&
        finding.disposition !== "unknown")
    ) {
      throw new TypeError("Preflight finding is invalid.");
    }
    const migration = migrations[finding.migrationOrdinal - 1];
    if (
      migration === undefined ||
      migration.ordinal !== finding.migrationOrdinal
    ) {
      throw new TypeError("Preflight finding migration is invalid.");
    }
    const statement = finding.statementOrdinal === undefined
      ? undefined
      : migration.statements[finding.statementOrdinal - 1];
    if (
      finding.statementOrdinal === undefined &&
      finding.statementFingerprint !== undefined
    ) {
      throw new TypeError("Preflight finding statement identity is incomplete.");
    }
    if (
      finding.statementOrdinal !== undefined &&
      (
        statement === undefined ||
        statement.ordinal !== finding.statementOrdinal ||
        finding.statementFingerprint === undefined ||
        finding.statementFingerprint !== statement.fingerprint ||
        statement.disposition !== finding.disposition
      )
    ) {
      throw new TypeError("Preflight finding statement is inconsistent.");
    }
    return {
      code: finding.code,
      disposition: finding.disposition,
      migrationOrdinal: finding.migrationOrdinal,
      ...(statement === undefined
        ? {}
        : {
          statementOrdinal: statement.ordinal,
          statementFingerprint: statement.fingerprint
        }),
      ...(finding.location === undefined
        ? {}
        : { location: location(finding.location, migration.path) })
    };
  });
}

export function createDatabaseReplayPreflightReceipt(
  input: DatabaseReplayPreflightReceiptInput
): DatabaseReplayPreflightReceipt {
  only(input, [
    "manifestId", "adapter", "operation", "engine", "policy", "decision",
    "status", "migrations", "findings"
  ], "Database replay preflight receipt");
  if (!MANIFEST_ID.test(input.manifestId)) {
    throw new TypeError("Preflight manifest identity is invalid.");
  }
  only(input.operation, [
    "operationId", "operationVersion"
  ], "Preflight operation");
  only(input.engine, [
    "version", "runtimeDigest"
  ], "Preflight engine");
  only(input.policy, ["policyId", "policyVersion"], "Preflight policy");
  if (
    !["approved", "rejected", "indeterminate"].includes(input.decision) ||
    !["complete", "truncated", "failed"].includes(input.status)
  ) {
    throw new TypeError("Preflight decision or status is invalid.");
  }
  const migrationResult = normalizeMigrations(input.migrations);
  const findings = normalizeFindings(input.findings, migrationResult.migrations);
  const allAllowed = migrationResult.dispositions.every(
    (disposition) => disposition === "allowed");
  const hasDenied =
    migrationResult.dispositions.includes("denied") ||
    findings.some((finding) => finding.disposition === "denied");
  const hasUnknown =
    migrationResult.dispositions.includes("unknown") ||
    findings.some((finding) => finding.disposition === "unknown");
  if (
    (input.decision === "approved" &&
      (input.status !== "complete" || !allAllowed || findings.length > 0)) ||
    (input.decision === "rejected" &&
      (input.status !== "complete" || !hasDenied)) ||
    (input.decision === "indeterminate" &&
      input.status === "complete" && !hasUnknown) ||
    ((input.status === "truncated" || input.status === "failed") &&
      input.decision !== "indeterminate")
  ) {
    throw new TypeError("Preflight decision is inconsistent with its facts.");
  }
  const normalized: DatabaseReplayPreflightReceiptInput = {
    manifestId: input.manifestId,
    adapter: normalizeAdapter(input.adapter),
    operation: {
      operationId: identifier(
        input.operation.operationId, "Preflight operation ID"),
      operationVersion: identifier(
        input.operation.operationVersion, "Preflight operation version")
    },
    engine: {
      version: identifier(input.engine.version, "Preflight engine version"),
      runtimeDigest: digest(
        input.engine.runtimeDigest, "Preflight runtime digest")
    },
    policy: {
      policyId: identifier(input.policy.policyId, "Preflight policy ID"),
      policyVersion: identifier(
        input.policy.policyVersion, "Preflight policy version")
    },
    decision: input.decision,
    status: input.status,
    migrations: migrationResult.migrations,
    findings
  };
  const executable = normalized.decision === "approved" &&
    normalized.status === "complete" && allAllowed && findings.length === 0;
  const limits: DatabaseReplayPreflightLimits = {
    migrationCount: normalized.migrations.length,
    statementCount: migrationResult.statements,
    findingCount: findings.length,
    totalMigrationBytes: migrationResult.totalBytes,
    totalPathUnits: migrationResult.totalPathUnits,
    truncated: normalized.status === "truncated"
  };
  const receiptId = stableId("dbreplaypreflight", canonicalDatabaseJson({
    ...normalized, executable, limits
  } as unknown as DatabaseJsonValue));
  return freezeDatabaseValue(structuredClone({
    formatVersion: 1, receiptId, ...normalized, executable, limits
  }));
}
