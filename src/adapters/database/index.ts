import type {
  BuiltInDatabaseAdapter
} from "../../core/database/database-adapter.js";
import {
  DatabaseAdapterRegistry
} from "../../core/database/database-adapter-registry.js";
import {
  postgresqlDatabaseAdapter
} from "./postgresql/postgresql-database-adapter.js";
import {
  supabaseDatabaseAdapter
} from "./postgresql/supabase-database-adapter.js";
import {
  sqliteDatabaseAdapter
} from "./sqlite/sqlite-database-adapter.js";

export { postgresqlDatabaseAdapter } from
  "./postgresql/postgresql-database-adapter.js";
export { supabaseDatabaseAdapter } from
  "./postgresql/supabase-database-adapter.js";
export { sqliteDatabaseAdapter } from
  "./sqlite/sqlite-database-adapter.js";
export {
  SqlDialectSignalError,
  extractSqlDialectSignals,
  type SqlDialectSignalInput
} from "./sql-dialect-signals.js";
export {
  createPostgresCatalog,
  postgresObjectQualifiedName,
  type PostgresCatalog,
  type PostgresCatalogInput,
  type PostgresCatalogObject,
  type PostgresCatalogObjectInput
} from "./postgresql/postgres-catalog.js";
export {
  mapPostgresCatalog,
  type PostgresCatalogMappingInput
} from "./postgresql/postgres-catalog-mapper.js";
export {
  discoverPostgresMigrations,
  isPostgresMigrationPath
} from "./postgresql/postgres-migration-discovery.js";
export {
  parsePostgresMigration
} from "./postgresql/postgres-migration-parser.js";
export {
  parsePostgresSourceOperation,
  DEFAULT_MAX_POSTGRES_SOURCE_STATEMENT_BYTES,
  HARD_MAX_POSTGRES_SOURCE_STATEMENT_BYTES,
  DEFAULT_MAX_POSTGRES_SOURCE_TOKENS,
  HARD_MAX_POSTGRES_SOURCE_TOKENS
} from "./postgresql/postgres-source-operation-parser.js";
export type * from "./postgresql/postgres-source-operation-types.js";
export {
  reduceSupabaseSourceIntent,
  POSTGRES_SOURCE_BASELINE_VERSION,
  POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
  POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
  POSTGRES_SOURCE_INTENT_MECHANICAL_REASONS,
  POSTGRES_SOURCE_INTENT_REDUCER_ID,
  POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
  type PostgresSourceIntentFact,
  type PostgresSourceIntentLimits,
  type PostgresSourceIntentMechanicalReason,
  type PostgresSourceIntentReductionResult,
  type PostgresSourceCatalogTransition,
  type PostgresSourceIntentSnapshot,
  type SupabaseSourceIntentReductionInput
} from "./postgresql/postgres-source-intent-reducer.js";
export {
  discoverSupabaseProjects
} from "./postgresql/supabase-project-discovery.js";
export type * from "./postgresql/supabase-project-types.js";
export {
  publishSupabaseSourceIntent,
  type SupabaseSourceIntentDiscoveryLimits,
  type SupabaseSourceIntentPublicationInput,
  type SupabaseSourceIntentPublicationResult
} from "./postgresql/supabase-source-intent-publication.js";
export {
  analyzeSupabaseGeneratedDatabaseTypes,
  contributeSupabaseGeneratedDatabaseTypes,
  supabaseGeneratedDatabaseTypeCoverage,
  SUPABASE_GENERATED_DATABASE_TYPES_ID,
  SUPABASE_GENERATED_DATABASE_TYPES_VERSION,
  type SupabaseGeneratedDatabaseTypeAnalysis,
  type SupabaseGeneratedDatabaseTypeContribution,
  type SupabaseGeneratedDatabaseTypeFact
} from "./postgresql/supabase-generated-database-types.js";
export {
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION
} from "./postgresql/postgres-source-catalog-reconciliation.js";
export {
  prepareBuiltInSourceIntent,
  type BuiltInSourceIntentPreparation
} from "./postgresql/built-in-source-intent.js";
export { isCompatibleBuiltInGeneration, isCompatibleBuiltInMetadata, isReusableBuiltInGeneration } from
  "./built-in-generation-reuse.js";
export {
  contributeSupabaseApplicationPaths,
  SUPABASE_APPLICATION_PATH_COMPOSITION_VERSION,
  type SupabaseApplicationPathContribution
} from "./postgresql/supabase-application-path-contributor.js";
export {
  createPostgresReplayPreflightReceipt,
  POSTGRES_REPLAY_PREFLIGHT_POLICY_ID,
  POSTGRES_REPLAY_PREFLIGHT_POLICY_VERSION,
  type PostgresReplayPreflightInput,
  type PostgresReplayPreflightSource
} from "./postgresql/postgres-replay-preflight.js";
export type * from "./postgresql/postgres-migration-types.js";
export {
  diffPostgresCatalogs,
  type PostgresSchemaChange,
  type PostgresSchemaDiff
} from "./postgresql/postgres-schema-diff.js";

export const builtInDatabaseAdapters:
readonly BuiltInDatabaseAdapter[] = Object.freeze([
  { trust: "built_in", adapter: postgresqlDatabaseAdapter },
  { trust: "built_in", adapter: sqliteDatabaseAdapter },
  { trust: "built_in", adapter: supabaseDatabaseAdapter }
]);

export function createBuiltInDatabaseAdapterRegistry():
DatabaseAdapterRegistry {
  return new DatabaseAdapterRegistry(builtInDatabaseAdapters);
}
