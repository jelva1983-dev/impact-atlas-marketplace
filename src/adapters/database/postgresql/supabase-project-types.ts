import type { PostgresMigrationAnalysis } from
  "./postgres-migration-types.js";

export const DEFAULT_MAX_SUPABASE_CONFIG_BYTES = 256 * 1024;
export const HARD_MAX_SUPABASE_CONFIG_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_SUPABASE_CONFIG_ENTRIES = 10_000;
export const HARD_MAX_SUPABASE_CONFIG_ENTRIES = 50_000;
export const DEFAULT_MAX_SUPABASE_PROJECTS = 100;
export const HARD_MAX_SUPABASE_PROJECTS = 1_000;
export const DEFAULT_MAX_SUPABASE_INPUTS = 50_000;
export const HARD_MAX_SUPABASE_INPUTS = 100_000;

export type SupabaseProjectIssueSeverity = "error" | "warning";

export type SupabaseProjectIssueCode =
  | "config_deleted"
  | "config_duplicate"
  | "config_entry_limit"
  | "config_invalid"
  | "config_invalid_shape"
  | "config_missing"
  | "config_secret_literal"
  | "duplicate_migration_path"
  | "duplicate_migration_version"
  | "invalid_limit"
  | "invalid_migration_filename"
  | "invalid_migration_timestamp"
  | "migration_limit"
  | "input_limit"
  | "noncanonical_migration_version"
  | "non_forward_migration_artifact"
  | "noncanonical_supabase_path"
  | "project_limit"
  | "unexpected_supabase_input"
  | "workspace_file_rejected";

export interface SupabaseProjectIssue {
  readonly code: SupabaseProjectIssueCode;
  readonly severity: SupabaseProjectIssueSeverity;
  readonly message: string;
  readonly path: string;
}

export interface SupabaseStaticConfig {
  readonly path: string;
  readonly projectIdFingerprint?: string;
  readonly databaseMajorVersion?: number;
  readonly apiEnabled?: boolean;
  readonly apiSchemasConfigured: boolean;
  readonly configuredApiSchemas: readonly string[];
  readonly declarativeSchemaPathCount: number;
  readonly environmentReferenceCount: number;
  readonly quarantinedLiteralCount: number;
}

export interface SupabaseMigrationDescriptor {
  readonly ordinal: number;
  readonly version: string;
  readonly name: string;
  readonly path: string;
  readonly contentHash: string;
  readonly historicalRevision?: string;
  readonly analysis?: PostgresMigrationAnalysis;
}

export interface SupabaseProjectDiscovery {
  readonly rootPath: string;
  readonly dialect?: "postgresql";
  readonly config?: SupabaseStaticConfig;
  readonly migrations: readonly SupabaseMigrationDescriptor[];
  readonly migrationSetHash: string;
  readonly migrationSetStatus: "candidate" | "static_snapshot_verified";
  readonly driftStatus: "not_checked";
  readonly issues: readonly SupabaseProjectIssue[];
  readonly postgresIssues: readonly import(
    "./postgres-migration-types.js"
  ).PostgresMigrationIssue[];
  readonly complete: boolean;
}

export interface SupabaseProjectDiscoveryOptions {
  readonly root: string;
  readonly revision: string;
  readonly profile: string;
  readonly validFrom: string;
  readonly maxConfigBytes?: number;
  readonly maxConfigEntries?: number;
  readonly maxProjects?: number;
  readonly maxInputs?: number;
  readonly maxMigrationBytes?: number;
  readonly maxMigrationStatements?: number;
  readonly maxMigrationCandidates?: number;
  readonly maxMigrationTotalBytes?: number;
  readonly migrationPlacements?: readonly import("./postgres-migration-source.js").PostgresMigrationPlacement[];
  /**
   * Admit legacy or noncanonical migration names in deterministic path order
   * and report them as partial evidence. Strict publication leaves this off.
   */
  readonly allowDeterministicPartial?: boolean;
}

export interface SupabaseProjectDiscoveryResult {
  readonly projects: readonly SupabaseProjectDiscovery[];
  readonly issues: readonly SupabaseProjectIssue[];
  readonly complete: boolean;
}
