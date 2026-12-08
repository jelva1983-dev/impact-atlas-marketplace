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
  operationId: "impact-atlas.database.supabase.application-query-targets",
  operationVersion: "0.1.0",
  identifierMode: "postgresql",
  supportsExecute: true
});

const SUPABASE_SIGNALS = new Set([
  "supabase.auth_schema",
  "supabase.auth_uid",
  "supabase.migration_metadata",
  "supabase.realtime_schema",
  "supabase.storage_schema",
  "supabase.vault_schema"
]);

const capabilities: readonly DatabaseCapability[] = Object.freeze([
  {
    capabilityId: "detection.static",
    status: "supported"
  },
  {
    capabilityId: "detection.platform.supabase",
    status: "supported"
  },
  {
    capabilityId: "catalog.objects",
    status: "partial",
    reason:
      "Static parsing models selected PostgreSQL objects and incomplete platform semantics."
  },
  {
    capabilityId: "migration.parse",
    status: "partial",
    reason:
      "Supabase SQL can use the PostgreSQL parser, but platform semantics are incomplete."
  },
  {
    capabilityId: "application_query.static_targets",
    status: "partial",
    reason:
      "A bounded PostgreSQL-compatible subset is available; client and platform semantics remain incomplete."
  },
  {
    capabilityId: "migration.replay",
    status: "unsupported",
    reason: "Disposable Supabase replay is not connected to this adapter yet."
  },
  {
    capabilityId: "catalog.live_introspection",
    status: "unsupported",
    reason: "Read-only Supabase catalog introspection is not implemented yet."
  },
  {
    capabilityId: "security.grants",
    status: "partial",
    reason: "Supabase grants are modeled separately but not extracted live yet."
  },
  {
    capabilityId: "security.row_level",
    status: "partial",
    reason: "Supabase RLS is modeled separately but not extracted live yet."
  }
]);

function detectSupabase(
  stream: DatabaseDetectionStream
): DatabaseDetectionClaim | undefined {
  if (
    stream.evidence.length === 0 ||
    !stream.signals.some((signal) => SUPABASE_SIGNALS.has(signal))
  ) {
    return undefined;
  }
  return {
    confidence: 0.99,
    evidence: stream.evidence,
    reason: "Caller evidence identifies a Supabase-specific static construct."
  };
}

export const supabaseDatabaseAdapter: DatabaseAdapter = Object.freeze({
  identity: Object.freeze({
    adapterId: "impact-atlas.database.supabase",
    adapterVersion: "0.2.0",
    family: "postgresql",
    dialect: "postgresql",
    flavor: "supabase"
  }),
  capabilities,
  applicationQueryTargets,
  refines: Object.freeze(["impact-atlas.database.postgresql"]),
  detect: detectSupabase
});
