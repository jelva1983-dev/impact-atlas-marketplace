import {
  createDatabaseReplayPreflightReceipt,
  type DatabaseReplayManifest,
  type DatabaseReplayPreflightDisposition,
  type DatabaseReplayPreflightFinding,
  type DatabaseReplayPreflightFindingCode,
  type DatabaseReplayPreflightMigration,
  type DatabaseReplayPreflightReceipt,
  type DatabaseReplayPreflightStatus
} from "../../../core/database/index.js";
import { sha256 } from "../../../core/infrastructure/hash.js";
import {
  postgresSqlLexicalView,
  scanPostgresSqlStatements
} from "./postgres-sql-statement-scanner.js";

export const POSTGRES_REPLAY_PREFLIGHT_POLICY_ID =
  "impact-atlas.postgresql.replay-preflight";
export const POSTGRES_REPLAY_PREFLIGHT_POLICY_VERSION = "0.1.0";
const MAX_MIGRATIONS = 10_000;
const MAX_STATEMENTS = 50_000;
const MAX_FINDINGS = 50_000;
const MAX_MIGRATION_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

// V1 accepts quoted identifiers only. The lexer replaces their contents with
// <IDENT>, which prevents PostgreSQL keywords from being mistaken for names.
const IDENTIFIER = "<IDENT>";
const OBJECT_NAME = `(?:${IDENTIFIER}|PUBLIC\\.${IDENTIFIER})`;
const COLUMN_TYPE =
  "(?:SMALLINT|INT|INTEGER|BIGINT|BOOLEAN|TEXT|BYTEA|DATE|UUID|JSON|JSONB)";
const COLUMN =
  `${IDENTIFIER}\\s+${COLUMN_TYPE}(?:\\s+(?:NULL|NOT\\s+NULL))?`;

const ALLOWED_STATEMENTS = [
  new RegExp(`^CREATE\\s+SCHEMA\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${IDENTIFIER}$`, "u"),
  new RegExp(`^DROP\\s+SCHEMA\\s+(?:IF\\s+EXISTS\\s+)?${IDENTIFIER}$`, "u"),
  new RegExp(`^CREATE\\s+SEQUENCE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${OBJECT_NAME}$`, "u"),
  new RegExp(`^DROP\\s+SEQUENCE\\s+(?:IF\\s+EXISTS\\s+)?${OBJECT_NAME}$`, "u"),
  new RegExp(
    `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${OBJECT_NAME}` +
      `\\s*\\(\\s*${COLUMN}(?:\\s*,\\s*${COLUMN})*\\s*\\)$`,
    "u"
  ),
  new RegExp(`^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${OBJECT_NAME}$`, "u")
] as const;

const DANGER_RULES: readonly {
  readonly code: DatabaseReplayPreflightFindingCode;
  readonly pattern: RegExp;
}[] = [
  {
    code: "EXTERNAL_IO",
    pattern: /^COPY\b|\b(?:FROM|TO)\s+PROGRAM\b/u
  },
  {
    code: "HOST_FILE_ACCESS",
    pattern:
      /\b(?:PG_(?:READ|WRITE)_FILE|PG_READ_BINARY_FILE|PG_LS_DIR|PG_STAT_FILE|PG_FILE_(?:RENAME|UNLINK|SYNC)|LO_(?:IMPORT|EXPORT))\b/u
  },
  {
    code: "EXTENSION_NOT_ALLOWLISTED",
    pattern: /^(?:CREATE|ALTER|DROP)\s+EXTENSION\b/u
  },
  {
    code: "LANGUAGE_NOT_ALLOWLISTED",
    pattern: /^(?:CREATE|ALTER|DROP)\s+(?:TRUSTED\s+)?LANGUAGE\b|\bLANGUAGE\s+(?:C|INTERNAL|PL[A-Z0-9_]*)\b/u
  },
  {
    code: "NETWORK_ACCESS",
    pattern:
      /\b(?:DBLINK|POSTGRES_FDW|FILE_FDW|HTTP|PG_NET|FOREIGN\s+DATA\s+WRAPPER|FOREIGN\s+TABLE|USER\s+MAPPING|CREATE\s+SERVER|ALTER\s+SERVER|DROP\s+SERVER|SUBSCRIPTION|PUBLICATION)\b/u
  },
  {
    code: "DYNAMIC_EXECUTION",
    pattern:
      /^(?:DO|CALL|PREPARE|EXECUTE|DEALLOCATE)\b|^(?:CREATE|ALTER|DROP)(?:\s+OR\s+REPLACE)?\s+(?:FUNCTION|PROCEDURE|TRIGGER|EVENT\s+TRIGGER)\b|\b(?:EXECUTE\s+IMMEDIATE|SECURITY\s+DEFINER)\b/u
  },
  {
    code: "ELEVATED_PRIVILEGE",
    pattern:
      /^(?:GRANT|REVOKE)\b|^(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER)\b|^ALTER\s+DEFAULT\s+PRIVILEGES\b|\bOWNER\s+TO\b|\bAUTHORIZATION\b|^(?:SET|RESET)\s+(?:ROLE|SESSION\s+AUTHORIZATION)\b/u
  },
  {
    code: "RUNTIME_CONFIGURATION",
    pattern:
      /^ALTER\s+SYSTEM\b|^(?:SET|RESET|DISCARD|LOAD|CHECKPOINT)\b/u
  },
  {
    code: "HOST_FILE_ACCESS",
    pattern:
      /^(?:CREATE|ALTER|DROP)\s+(?:DATABASE|TABLESPACE)\b/u
  },
  {
    code: "NONTRANSACTIONAL",
    pattern:
      /^(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE\s+SAVEPOINT|SET\s+TRANSACTION|PREPARE\s+TRANSACTION|VACUUM|CLUSTER)\b|\bCONCURRENTLY\b|^REFRESH\s+MATERIALIZED\s+VIEW\b/u
  },
  {
    code: "NONDETERMINISTIC",
    pattern:
      /\b(?:NOW|CURRENT_(?:TIMESTAMP|DATE|TIME|USER|ROLE|DATABASE|SCHEMA)|LOCAL(?:TIMESTAMP|TIME)|CLOCK_TIMESTAMP|STATEMENT_TIMESTAMP|TRANSACTION_TIMESTAMP|TIMEOFDAY|RANDOM|SETSEED|GEN_RANDOM_UUID|UUID_GENERATE_[A-Z0-9_]+|PG_SLEEP|CURRENT_SETTING|PG_BACKEND_PID|TXID_CURRENT|PG_CURRENT_WAL_LSN|NEXTVAL|CURRVAL|LASTVAL)\b/u
  }
];

export interface PostgresReplayPreflightSource {
  readonly path: string;
  /**
   * Ephemeral only. SQL text is hashed and scanned, then omitted from receipt.
   */
  readonly sql: string;
}

export interface PostgresReplayPreflightInput {
  readonly manifest: DatabaseReplayManifest;
  readonly sources: readonly PostgresReplayPreflightSource[];
}

interface StatementDecision {
  readonly disposition: DatabaseReplayPreflightDisposition;
  readonly code?: DatabaseReplayPreflightFindingCode;
}

function statementDecision(normalized: string): StatementDecision {
  const danger = DANGER_RULES.find((rule) => rule.pattern.test(normalized));
  if (danger !== undefined) {
    return { disposition: "denied", code: danger.code };
  }
  if (ALLOWED_STATEMENTS.some((pattern) => pattern.test(normalized))) {
    return { disposition: "allowed" };
  }
  return { disposition: "unknown", code: "UNKNOWN_CONSTRUCT" };
}

function expectedMigration(
  manifest: DatabaseReplayManifest,
  index: number,
  disposition: DatabaseReplayPreflightDisposition
): DatabaseReplayPreflightMigration {
  const migration = manifest.migrations[index];
  if (migration === undefined) {
    throw new TypeError("Replay manifest migration is missing.");
  }
  return {
    ordinal: migration.ordinal,
    path: migration.path,
    contentHash: migration.contentHash,
    sizeBytes: migration.sizeBytes,
    statements: migration.statementFingerprints.map((fingerprint, ordinal) => ({
      ordinal: ordinal + 1,
      fingerprint,
      disposition
    }))
  };
}

function finding(
  code: DatabaseReplayPreflightFindingCode,
  disposition: "denied" | "unknown",
  migration: DatabaseReplayPreflightMigration,
  statementOrdinal?: number,
  location?: DatabaseReplayPreflightFinding["location"]
): DatabaseReplayPreflightFinding {
  const statement = statementOrdinal === undefined
    ? undefined
    : migration.statements[statementOrdinal - 1];
  return {
    code,
    disposition,
    migrationOrdinal: migration.ordinal,
    ...(statement === undefined
      ? {}
      : {
          statementOrdinal: statement.ordinal,
          statementFingerprint: statement.fingerprint
        }),
    ...(location === undefined ? {} : { location })
  };
}

function sourceMatches(
  source: PostgresReplayPreflightSource | undefined,
  migration: DatabaseReplayManifest["migrations"][number]
): source is PostgresReplayPreflightSource {
  if (
    source === undefined ||
    typeof source.path !== "string" ||
    typeof source.sql !== "string" ||
    source.path !== migration.path ||
    source.sql.length > MAX_MIGRATION_BYTES
  ) {
    return false;
  }
  const sizeBytes = Buffer.byteLength(source.sql, "utf8");
  return sizeBytes <= MAX_MIGRATION_BYTES &&
    sizeBytes === migration.sizeBytes &&
    sha256(source.sql) === migration.contentHash;
}

function appendFinding(
  findings: DatabaseReplayPreflightFinding[],
  value: DatabaseReplayPreflightFinding
): boolean {
  if (findings.length >= MAX_FINDINGS) {
    return false;
  }
  findings.push(value);
  return true;
}

export function createPostgresReplayPreflightReceipt(
  input: PostgresReplayPreflightInput
): DatabaseReplayPreflightReceipt {
  const { manifest } = input;
  const sources = Array.isArray(input.sources) ? input.sources : [];
  let status: DatabaseReplayPreflightStatus = "complete";
  const findings: DatabaseReplayPreflightFinding[] = [];
  const migrations: DatabaseReplayPreflightMigration[] = [];
  let totalBytes = 0;
  let totalStatements = 0;

  const compatible =
    manifest.adapter.family === "postgresql" &&
    manifest.adapter.dialect === "postgresql" &&
    /^17(?:\.[0-9]+){1,2}$/u.test(manifest.engine.version) &&
    manifest.migrations.length <= MAX_MIGRATIONS &&
    sources.length === manifest.migrations.length;
  if (!compatible) {
    status = "failed";
  }

  for (let index = 0; index < manifest.migrations.length; index += 1) {
    const expected = manifest.migrations[index];
    if (expected === undefined) {
      continue;
    }
    const source = sources[index];
    if (!sourceMatches(source, expected)) {
      const migration = expectedMigration(manifest, index, "unknown");
      migrations.push(migration);
      appendFinding(
        findings,
        finding("INPUT_CHANGED", "unknown", migration)
      );
      status = "failed";
      continue;
    }

    const bytes = Buffer.byteLength(source.sql, "utf8");
    totalBytes += bytes;
    if (
      bytes > MAX_MIGRATION_BYTES ||
      totalBytes > MAX_TOTAL_BYTES ||
      totalStatements + expected.statementFingerprints.length > MAX_STATEMENTS
    ) {
      const migration = expectedMigration(manifest, index, "unknown");
      migrations.push(migration);
      appendFinding(
        findings,
        finding("LIMIT_EXCEEDED", "unknown", migration)
      );
      status = "truncated";
      continue;
    }

    const scan = scanPostgresSqlStatements(
      source.sql,
      expected.path,
      Math.max(1, MAX_STATEMENTS - totalStatements)
    );
    totalStatements += scan.statements.length;
    const fingerprints = scan.statements.map((statement) =>
      sha256(statement.source)
    );
    const statementIdentityMatches =
      fingerprints.length === expected.statementFingerprints.length &&
      fingerprints.every(
        (value, ordinal) => value === expected.statementFingerprints[ordinal]
      );
    if (!statementIdentityMatches) {
      const migration = expectedMigration(manifest, index, "unknown");
      migrations.push(migration);
      appendFinding(
        findings,
        finding("MANIFEST_MISMATCH", "unknown", migration)
      );
      status = "failed";
      continue;
    }

    const decisions = scan.statements.map((statement) =>
      statementDecision(postgresSqlLexicalView(statement.source).normalized)
    );
    const migration: DatabaseReplayPreflightMigration = {
      ordinal: expected.ordinal,
      path: expected.path,
      contentHash: expected.contentHash,
      sizeBytes: expected.sizeBytes,
      statements: decisions.map((decision, ordinal) => ({
        ordinal: ordinal + 1,
        fingerprint: expected.statementFingerprints[ordinal] as string,
        disposition: decision.disposition
      }))
    };
    migrations.push(migration);

    decisions.forEach((decision, ordinal) => {
      if (decision.code !== undefined) {
        const statement = scan.statements[ordinal];
        if (!appendFinding(
          findings,
          finding(
            decision.code,
            decision.disposition === "denied" ? "denied" : "unknown",
            migration,
            ordinal + 1,
            statement?.location
          )
        )) {
          status = "truncated";
        }
      }
    });
    if (scan.metaCommands.length > 0) {
      if (!appendFinding(
        findings,
        finding(
          "CLIENT_META_COMMAND",
          "denied",
          migration,
          undefined,
          scan.metaCommands[0]
        )
      )) {
        status = "truncated";
      }
    }
    if (scan.metaCommandsTruncated) {
      status = "truncated";
    }
    if (scan.issues.length > 0) {
      const limited = scan.issues.some((issue) =>
        issue.kind === "statement_limit"
      );
      appendFinding(
        findings,
        finding(
          limited ? "LIMIT_EXCEEDED" : "MALFORMED_INPUT",
          "unknown",
          migration,
          undefined,
          scan.issues[0]?.location
        )
      );
      status = limited ? "truncated" : "failed";
    }
  }

  const hasDenied = migrations.some((migration) =>
    migration.statements.some((statement) => statement.disposition === "denied")
  ) || findings.some((item) => item.disposition === "denied");
  const hasUnknown = migrations.some((migration) =>
    migration.statements.some((statement) => statement.disposition === "unknown")
  ) || findings.some((item) => item.disposition === "unknown");
  const decision = status !== "complete"
    ? "indeterminate"
    : hasDenied
      ? "rejected"
      : hasUnknown
        ? "indeterminate"
        : "approved";

  return createDatabaseReplayPreflightReceipt({
    manifestId: manifest.manifestId,
    adapter: manifest.adapter,
    operation: manifest.operation,
    engine: {
      version: manifest.engine.version,
      runtimeDigest: manifest.runtime.sha256Digest
    },
    policy: {
      policyId: POSTGRES_REPLAY_PREFLIGHT_POLICY_ID,
      policyVersion: POSTGRES_REPLAY_PREFLIGHT_POLICY_VERSION
    },
    decision,
    status,
    migrations,
    findings
  });
}
