import type {
  DatabaseAdapter,
  DatabaseDetectionClaim,
  DatabaseDetectionStream
} from "../../../core/database/database-adapter.js";
import type {
  DatabaseCapability
} from "../../../core/database/database-ir.js";
import {
  createSqlSubsetQueryTargetOperation
} from "../application-query-target-operations.js";

const applicationQueryTargets = createSqlSubsetQueryTargetOperation({
  operationId: "impact-atlas.database.sqlite.application-query-targets",
  operationVersion: "0.1.0",
  identifierMode: "sqlite",
  supportsExecute: false
});

const SQLITE_SIGNALS = new Set([
  "sqlite.autoincrement",
  "sqlite.pragma",
  "sqlite.strict_table",
  "sqlite.virtual_table",
  "sqlite.without_rowid"
]);

const capabilities: readonly DatabaseCapability[] = Object.freeze([
  {
    capabilityId: "detection.static",
    status: "supported"
  },
  {
    capabilityId: "catalog.objects",
    status: "unsupported",
    reason: "SQLite catalog object extraction is not implemented yet."
  },
  {
    capabilityId: "migration.parse",
    status: "partial",
    reason: "SQLite-specific static migration parsing is not complete."
  },
  {
    capabilityId: "application_query.static_targets",
    status: "partial",
    reason:
      "A bounded generic SQL subset is available; SQLite-specific query forms remain unresolved."
  },
  {
    capabilityId: "migration.replay",
    status: "unsupported",
    reason: "Disposable target-database SQLite replay is not implemented yet."
  },
  {
    capabilityId: "catalog.live_introspection",
    status: "unsupported",
    reason: "Read-only target-database SQLite introspection is not implemented yet."
  },
  {
    capabilityId: "security.grants",
    status: "not_applicable",
    reason: "SQLite does not provide PostgreSQL-style database grants."
  },
  {
    capabilityId: "security.row_level",
    status: "not_applicable",
    reason: "SQLite does not provide PostgreSQL-style row-level security."
  }
]);

function hasExclusiveSignal(stream: DatabaseDetectionStream): boolean {
  return stream.signals.some((signal) => SQLITE_SIGNALS.has(signal));
}

function detectSqlite(
  stream: DatabaseDetectionStream
): DatabaseDetectionClaim | undefined {
  if (stream.evidence.length === 0) {
    return undefined;
  }
  if (hasExclusiveSignal(stream)) {
    return {
      confidence: 0.98,
      evidence: stream.evidence,
      reason: "Caller evidence identifies SQLite-exclusive static syntax."
    };
  }
  if (stream.signals.includes("sql.generic")) {
    return {
      confidence: 0.65,
      evidence: stream.evidence,
      reason: "Generic SQL is compatible with SQLite but is not exclusive."
    };
  }
  return undefined;
}

export const sqliteDatabaseAdapter: DatabaseAdapter = Object.freeze({
  identity: Object.freeze({
    adapterId: "impact-atlas.database.sqlite",
    adapterVersion: "0.1.0",
    family: "sqlite",
    dialect: "sqlite",
    flavor: "embedded"
  }),
  capabilities,
  applicationQueryTargets,
  detect: detectSqlite
});
