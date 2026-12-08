import type {
  Evidence,
  SourceLocation
} from "../../../core/domain/evidence.js";
import type { PostgresMigrationWorkspaceInput } from "./postgres-migration-source.js";

export const POSTGRES_MIGRATION_EXTRACTOR_ID =
  "postgres-migration-static";
export const POSTGRES_MIGRATION_EXTRACTOR_VERSION = "0.1.0";
export const DEFAULT_MAX_MIGRATION_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_MIGRATION_STATEMENTS = 10_000;
export const DEFAULT_MAX_MIGRATION_CANDIDATES = 10_000;
export const DEFAULT_MAX_MIGRATION_TOTAL_BYTES = 64 * 1024 * 1024;
export const HARD_MAX_MIGRATION_BYTES = 16 * 1024 * 1024;
export const HARD_MAX_MIGRATION_STATEMENTS = 50_000;
export const HARD_MAX_MIGRATION_CANDIDATES = 50_000;
export const HARD_MAX_MIGRATION_TOTAL_BYTES = 256 * 1024 * 1024;

export type PostgresStatementCategory =
  | "ddl"
  | "dml"
  | "privilege"
  | "rls"
  | "extension"
  | "transaction"
  | "unknown";

export type MigrationIssueCode =
  | "input_too_large"
  | "too_many_statements"
  | "invalid_utf8"
  | "unterminated_construct"
  | "unknown_statement"
  | "dynamic_sql"
  | "unsupported_construct"
  | "unsafe_path"
  | "read_failure"
  | "invalid_limit"
  | "candidate_limit"
  | "aggregate_size_limit"
  | "ambiguous_dialect"
  | "deleted_migration"
  | "unclaimed_migration"
  | "content_changed"
  | "not_regular_file"
  | "symlink_rejected";

export interface PostgresMigrationIssue {
  readonly code: MigrationIssueCode;
  readonly message: string;
  readonly location?: SourceLocation;
}

export interface PostgresStatementRisk {
  readonly destructive: boolean;
  readonly privilegeSensitive: boolean;
  readonly reasons: readonly string[];
}

export interface PostgresMigrationStatement {
  readonly ordinal: number;
  readonly fingerprint: string;
  readonly category: PostgresStatementCategory;
  readonly command: string;
  readonly summary: string;
  readonly risk: PostgresStatementRisk;
  readonly location: SourceLocation;
  readonly evidence: Evidence;
  readonly issues: readonly PostgresMigrationIssue[];
}

export interface PostgresMigrationAnalysis {
  readonly path: string;
  readonly contentHash: string;
  readonly statements: readonly PostgresMigrationStatement[];
  readonly issues: readonly PostgresMigrationIssue[];
  readonly complete: boolean;
  readonly unknownRelations: number;
}

export interface PostgresMigrationContext {
  readonly path: string;
  readonly revision: string;
  readonly profile: string;
  readonly validFrom: string;
  readonly maxBytes?: number;
  readonly maxStatements?: number;
}

export type PostgresMigrationDiscoveryInput = PostgresMigrationWorkspaceInput;

export interface PostgresMigrationDiscoveryOptions {
  readonly root: string;
  readonly revision: string;
  readonly profile: string;
  readonly validFrom: string;
  readonly maxBytes?: number;
  readonly maxStatements?: number;
  readonly maxCandidates?: number;
  readonly maxTotalBytes?: number;
  readonly explicitPostgresPaths?: readonly string[];
}

export interface PostgresMigrationDiscoveryResult {
  readonly migrations: readonly PostgresMigrationAnalysis[];
  readonly issues: readonly PostgresMigrationIssue[];
  readonly complete: boolean;
}
