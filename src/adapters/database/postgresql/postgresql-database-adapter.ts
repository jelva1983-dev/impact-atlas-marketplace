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
  operationId: "impact-atlas.database.postgresql.application-query-targets",
  operationVersion: "0.1.0",
  identifierMode: "postgresql",
  supportsExecute: true
});

const POSTGRESQL_SIGNALS = new Set([
  "postgresql.cast",
  "postgresql.create_extension",
  "postgresql.dollar_quote",
  "postgresql.plpgsql",
  "postgresql.serial",
  "postgresql.security_definer"
]);

const capabilities: readonly DatabaseCapability[] = Object.freeze([
  {
    capabilityId: "detection.static",
    status: "supported"
  },
  {
    capabilityId: "catalog.objects",
    status: "partial",
    reason:
      "Static parsing models selected object families; absence is not globally confirmed."
  },
  {
    capabilityId: "migration.parse",
    status: "partial",
    reason:
      "Static PostgreSQL classification exists, but full grammar coverage is incomplete."
  },
  {
    capabilityId: "application_query.static_targets",
    status: "partial",
    reason:
      "A bounded generic SQL subset is available; dialect-specific constructs remain unresolved."
  },
  {
    capabilityId: "migration.replay",
    status: "unsupported",
    reason: "Disposable PostgreSQL replay is not connected to this adapter yet."
  },
  {
    capabilityId: "catalog.live_introspection",
    status: "unsupported",
    reason: "Read-only PostgreSQL catalog introspection is not implemented yet."
  },
  {
    capabilityId: "security.grants",
    status: "partial",
    reason: "Grant concepts are modeled but live extraction is not implemented."
  },
  {
    capabilityId: "security.row_level",
    status: "partial",
    reason: "RLS concepts are modeled but live extraction is not implemented."
  }
]);

function hasExclusiveSignal(stream: DatabaseDetectionStream): boolean {
  return stream.signals.some((signal) => POSTGRESQL_SIGNALS.has(signal));
}

function detectPostgresql(
  stream: DatabaseDetectionStream
): DatabaseDetectionClaim | undefined {
  if (stream.evidence.length === 0) {
    return undefined;
  }
  if (hasExclusiveSignal(stream)) {
    return {
      confidence: 0.98,
      evidence: stream.evidence,
      reason: "Caller evidence identifies PostgreSQL-exclusive static syntax."
    };
  }
  if (stream.signals.includes("sql.generic")) {
    return {
      confidence: 0.65,
      evidence: stream.evidence,
      reason: "Generic SQL is compatible with PostgreSQL but is not exclusive."
    };
  }
  return undefined;
}

export const postgresqlDatabaseAdapter: DatabaseAdapter = Object.freeze({
  identity: Object.freeze({
    adapterId: "impact-atlas.database.postgresql",
    adapterVersion: "0.2.0",
    family: "postgresql",
    dialect: "postgresql",
    flavor: "community"
  }),
  capabilities,
  applicationQueryTargets,
  detect: detectPostgresql
});
