import type { SourceLocation } from "../../../core/domain/evidence.js";
import { sha256 } from "../../../core/infrastructure/hash.js";
import {
  DEFAULT_MAX_MIGRATION_BYTES,
  DEFAULT_MAX_MIGRATION_STATEMENTS,
  HARD_MAX_MIGRATION_BYTES,
  HARD_MAX_MIGRATION_STATEMENTS,
  POSTGRES_MIGRATION_EXTRACTOR_ID,
  POSTGRES_MIGRATION_EXTRACTOR_VERSION,
  type PostgresMigrationAnalysis,
  type PostgresMigrationContext,
  type PostgresMigrationIssue,
  type PostgresMigrationStatement,
  type PostgresStatementCategory,
  type PostgresStatementRisk
} from "./postgres-migration-types.js";
import {
  postgresSqlLexicalView,
  scanPostgresSqlStatements,
  type PostgresSqlLexicalView
} from "./postgres-sql-statement-scanner.js";

function splitStatements(
  source: string,
  path: string,
  maximum: number
) {
  const scan = scanPostgresSqlStatements(source, path, maximum);
  const issues: PostgresMigrationIssue[] = scan.issues.map((issue) =>
    issue.kind === "statement_limit"
      ? {
          code: "too_many_statements",
          message: `Migration exceeds the configured ${maximum} statement limit.`,
          location: issue.location
        }
      : {
          code: "unterminated_construct",
          message:
            `Migration ends inside ${issue.state?.replaceAll("_", " ")}.`,
          location: issue.location
        }
  );
  return { statements: scan.statements, issues };
}

function classify(normalized: string): PostgresStatementCategory {
  if (/^(?:CREATE|ALTER|DROP)\s+EXTENSION\b/u.test(normalized)) {
    return "extension";
  }
  if (
    /^(?:CREATE|ALTER|DROP)\s+POLICY\b/u.test(normalized) ||
    /^ALTER\s+TABLE\b.*\b(?:ENABLE|DISABLE|FORCE|NO FORCE)\s+ROW LEVEL SECURITY\b/u.test(
      normalized
    )
  ) {
    return "rls";
  }
  if (
    /^(?:GRANT|REVOKE)\b/u.test(normalized) ||
    /^(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER)\b/u.test(normalized) ||
    /^ALTER\s+DEFAULT PRIVILEGES\b/u.test(normalized) ||
    /^(?:SET|RESET)\s+(?:SESSION AUTHORIZATION|ROLE)\b/u.test(normalized)
  ) {
    return "privilege";
  }
  if (
    /^(?:BEGIN|START TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|SET TRANSACTION|PREPARE TRANSACTION)\b/u.test(
      normalized
    )
  ) {
    return "transaction";
  }
  if (/^(?:INSERT|UPDATE|DELETE|MERGE|COPY|SELECT|WITH)\b/u.test(normalized)) {
    return "dml";
  }
  if (
    /^(?:CREATE|ALTER|DROP|TRUNCATE|COMMENT|REINDEX|CLUSTER|REFRESH MATERIALIZED VIEW)\b/u.test(
      normalized
    )
  ) {
    return "ddl";
  }
  return "unknown";
}

const PUBLIC_COMMANDS = new Set([
  "ALTER",
  "BEGIN",
  "CLUSTER",
  "COMMENT",
  "COMMIT",
  "COPY",
  "CREATE",
  "DELETE",
  "DROP",
  "GRANT",
  "INSERT",
  "MERGE",
  "PREPARE",
  "REFRESH",
  "REINDEX",
  "RELEASE",
  "RESET",
  "REVOKE",
  "ROLLBACK",
  "SAVEPOINT",
  "SELECT",
  "SET",
  "START",
  "TRUNCATE",
  "UPDATE",
  "WITH"
]);

function publicCommand(normalized: string): string {
  const candidate = normalized.split(/\s+/u, 1)[0];
  return candidate !== undefined && PUBLIC_COMMANDS.has(candidate)
    ? candidate
    : "UNKNOWN";
}

function riskFor(
  normalized: string,
  category: PostgresStatementCategory
): PostgresStatementRisk {
  const reasons: string[] = [];
  const destructive =
    /^DROP\b/u.test(normalized) ||
    /^TRUNCATE\b/u.test(normalized) ||
    /^ALTER TABLE\b.*\bDROP (?:COLUMN|CONSTRAINT)\b/u.test(normalized) ||
    (/^DELETE FROM\b/u.test(normalized) && !/\bWHERE\b/u.test(normalized)) ||
    (/^UPDATE\b/u.test(normalized) && !/\bWHERE\b/u.test(normalized));
  if (destructive) {
    reasons.push("Statement can irreversibly remove schema objects or data.");
  }
  if (/\bCASCADE\b/u.test(normalized)) {
    reasons.push("CASCADE can remove dependent objects.");
  }
  const privilegeSensitive =
    category === "privilege" ||
    category === "rls" ||
    category === "extension" ||
    /\bSECURITY (?:DEFINER|INVOKER)\b/u.test(normalized) ||
    /\bOWNER TO\b/u.test(normalized) ||
    /\b(?:FROM|TO) PROGRAM\b/u.test(normalized);
  if (privilegeSensitive) {
    reasons.push("Statement changes or depends on a security boundary.");
  }
  return { destructive, privilegeSensitive, reasons };
}

function uncertaintyIssues(
  view: PostgresSqlLexicalView,
  category: PostgresStatementCategory,
  location: SourceLocation
): readonly PostgresMigrationIssue[] {
  const issues: PostgresMigrationIssue[] = [];
  if (category === "unknown") {
    issues.push({
      code: "unknown_statement",
      message: "Statement category is not supported by the PostgreSQL adapter.",
      location
    });
  }
  const bodyViews = view.dollarBodies.map((body) =>
    postgresSqlLexicalView(body, false)
  );
  if (
    bodyViews.some((body) => /\b(?:EXECUTE|PREPARE)\b/u.test(body.normalized))
  ) {
    issues.push({
      code: "dynamic_sql",
      message: "Dynamically constructed procedural SQL cannot be resolved statically.",
      location
    });
  }
  const procedural =
    /^DO\b/u.test(view.normalized) ||
    /^(?:CREATE|ALTER)(?: OR REPLACE)?\s+(?:FUNCTION|PROCEDURE)\b/u.test(
      view.normalized
    );
  const metaCommand = /^\\/u.test(view.normalized);
  const externalIo =
    /\bCOPY\b.*\b(?:FROM|TO) PROGRAM\b/u.test(view.normalized) ||
    /\b(?:DBLINK(?:_CONNECT)?|LO_IMPORT|LO_EXPORT|PG_READ_FILE|PG_WRITE_FILE)\b/u.test(
      view.normalized
    );
  if (procedural || metaCommand || externalIo) {
    issues.push({
      code: "unsupported_construct",
      message:
        "Procedural bodies, psql commands, and external I/O are not interpreted by static indexing.",
      location
    });
  }
  return issues;
}

function boundedLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
  name: string,
  path: string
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
      location: { path, startLine: 1, startColumn: 1 }
    };
  }
  return selected;
}

export function parsePostgresMigration(
  sql: string,
  context: PostgresMigrationContext
): PostgresMigrationAnalysis {
  const contentHash = sha256(sql);
  const maxBytes = boundedLimit(
    context.maxBytes,
    DEFAULT_MAX_MIGRATION_BYTES,
    HARD_MAX_MIGRATION_BYTES,
    "maxBytes",
    context.path
  );
  const maxStatements = boundedLimit(
    context.maxStatements,
    DEFAULT_MAX_MIGRATION_STATEMENTS,
    HARD_MAX_MIGRATION_STATEMENTS,
    "maxStatements",
    context.path
  );
  if (typeof maxBytes !== "number" || typeof maxStatements !== "number") {
    const invalid = typeof maxBytes !== "number" ? maxBytes : maxStatements;
    return {
      path: context.path,
      contentHash,
      statements: [],
      issues: [invalid as PostgresMigrationIssue],
      complete: false,
      unknownRelations: 1
    };
  }
  const byteLength = Buffer.byteLength(sql, "utf8");
  if (byteLength > maxBytes) {
    const issue: PostgresMigrationIssue = {
      code: "input_too_large",
      message: `Migration is ${byteLength} bytes; the configured limit is ${maxBytes}.`,
      location: { path: context.path, startLine: 1, startColumn: 1 }
    };
    return {
      path: context.path,
      contentHash,
      statements: [],
      issues: [issue],
      complete: false,
      unknownRelations: 1
    };
  }

  const split = splitStatements(sql, context.path, maxStatements);
  const statements: PostgresMigrationStatement[] = split.statements.map(
    (statement, ordinal) => {
      const view = postgresSqlLexicalView(statement.source);
      const category = classify(view.normalized);
      const command = publicCommand(view.normalized);
      const fingerprint = sha256(statement.source);
      const issues = uncertaintyIssues(view, category, statement.location);
      return {
        ordinal,
        fingerprint,
        category,
        command,
        summary: `${category.toUpperCase()} ${command}`,
        risk: riskFor(view.normalized, category),
        location: statement.location,
        evidence: {
          kind: "extracted",
          confidence: issues.length === 0 ? "confirmed" : "unknown",
          extractorId: POSTGRES_MIGRATION_EXTRACTOR_ID,
          extractorVersion: POSTGRES_MIGRATION_EXTRACTOR_VERSION,
          revision: context.revision,
          profile: context.profile,
          provenance: "static_source",
          validFrom: context.validFrom,
          stale: false,
          location: statement.location,
          detail: `PostgreSQL ${category} statement ${ordinal + 1}; source text omitted.`
        },
        issues
      };
    }
  );
  const issues = [...split.issues, ...statements.flatMap((item) => item.issues)];
  const uncertainStatements = statements.filter(
    (statement) => statement.issues.length > 0
  ).length;
  return { path: context.path, contentHash, statements, issues,
    complete: issues.length === 0,
    unknownRelations: uncertainStatements + (split.issues.length > 0 ? 1 : 0) };
}
