import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "../../../core/database/canonical-database-json.js";
import {
  createDatabaseCatalog,
  databaseObjectIdentityKey,
  type DatabaseCatalog,
  type DatabaseCatalogObjectInput,
  type DatabaseCoverage,
  type DatabaseDiagnostic,
  type DatabaseObjectIdentity,
  type DatabaseObjectReferenceInput,
  type DatabaseObjectSelector,
  type DatabaseWorkspaceContext
} from "../../../core/database/database-ir.js";
import type { Evidence } from "../../../core/domain/evidence.js";
import type {
  RelationDiagnosticAggregate,
  RelationDiagnosticFacets
} from "../../../core/domain/relation-diagnostics.js";
import { sha256 } from "../../../core/infrastructure/hash.js";
import { readPostgresMigration, type PostgresMigrationWorkspaceInput } from "./postgres-migration-source.js";
import {
  postgresSqlLexicalView,
  scanPostgresSqlStatements
} from "./postgres-sql-statement-scanner.js";
import {
  DEFAULT_MAX_MIGRATION_BYTES,
  HARD_MAX_MIGRATION_BYTES
} from "./postgres-migration-types.js";
import {
  MAX_POSTGRES_ENUM_LABEL_OPERANDS,
  MAX_POSTGRES_ENUM_LABEL_WORK_BYTES,
  MAX_POSTGRES_ENUM_LABELS_PER_TYPE,
  MAX_POSTGRES_TYPE_OPERATIONS_PER_MIGRATION,
  builtinRoutineIdentity,
  parsePostgresSourceOperation,
  parsePostgresTemporaryTypeChange,
  type PostgresTemporaryTypeChange
} from "./postgres-source-operation-parser.js";
import {
  MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES,
  isAdmittedPostgresIdentifier,
  isRedactedPostgresRelation,
  isSecretLikePostgresIdentifier
} from "./postgres-redacted-identifiers.js";
import type {
  PostgresColumnSourceOperation,
  PostgresConstraintSourceOperation,
  PostgresDefaultPrivilegeSourceOperation,
  PostgresFunctionSourceOperation,
  PostgresGrantSourceOperation,
  PostgresIndexSourceOperation,
  PostgresOwnershipSourceOperation,
  PostgresPolicySourceOperation,
  PostgresRoleMembershipSourceOperation,
  PostgresRoleSourceOperation,
  PostgresSourceIdentifier,
  PostgresSourceOperation,
  PostgresSourceOperationIssue,
  PostgresSourceOperationWork,
  PostgresSourceQualifiedName,
  PostgresSourceTypeDependencySelector,
  PostgresTypeSourceOperation,
  PostgresViewSourceOperation
} from "./postgres-source-operation-types.js";
import { supabaseDatabaseAdapter } from "./supabase-database-adapter.js";
import { postgresqlDatabaseAdapter } from "./postgresql-database-adapter.js";
import type {
  SupabaseMigrationDescriptor,
  SupabaseProjectDiscovery
} from "./supabase-project-types.js";

export const POSTGRES_SOURCE_INTENT_REDUCER_ID =
  "postgres-source-intent-reducer";
export const POSTGRES_SOURCE_INTENT_REDUCER_VERSION = "0.27.0";
export const POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID =
  "postgresql_source_intent_reducer" as const;
export const POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION = "2" as const;
export const POSTGRES_SOURCE_BASELINE_VERSION =
  "supabase-postgresql-source-v1";

function sourceCatalogIdentity(project: SupabaseProjectDiscovery): { sourceScopeId?: string } {
  const canonicalRoot = project.rootPath.normalize("NFC").toLowerCase();
  if (project.dialect === "postgresql") return { sourceScopeId: `source-scope:${sha256(`node-pg:${canonicalRoot}`)}` };
  return canonicalRoot === "supabase" ? {} : { sourceScopeId: `source-scope:${sha256(canonicalRoot)}` };
}

export const POSTGRES_SOURCE_INTENT_MECHANICAL_REASONS = Object.freeze([
  "PG_SOURCE_COLUMN_PARENT_TABLE_ABSENT",
  "PG_SOURCE_CONSTRAINT_PARENT_TABLE_ABSENT",
  "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED",
  "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED",
  "PG_SOURCE_INDEX_PARENT_TABLE_ABSENT",
  "PG_SOURCE_TRIGGER_PARENT_TABLE_ABSENT",
  "PG_SOURCE_OWNERSHIP_TARGET_ABSENT",
  "PG_SOURCE_RLS_TABLE_ABSENT",
  "PG_SOURCE_POLICY_TABLE_ABSENT"
] as const);
export type PostgresSourceIntentMechanicalReason =
  typeof POSTGRES_SOURCE_INTENT_MECHANICAL_REASONS[number];

const POSTGRES_SOURCE_INTENT_MECHANICAL_FACETS = Object.freeze({
  referenceFamily: "database_reference",
  originClass: "workspace_input",
  languageFileFamily: "sql",
  supportedBoundaryClass: "declared_supported",
  resolutionOutcome: "target_absent",
  completenessImpact: "blocks_complete",
  safeLocationClass: "database_object",
  boundsState: "within_bounds"
} satisfies RelationDiagnosticFacets);

export const DEFAULT_MAX_SOURCE_OPERATIONS = 50_000;
export const HARD_MAX_SOURCE_OPERATIONS = 100_000;
export const DEFAULT_MAX_SOURCE_OBJECTS = 25_000;
export const HARD_MAX_SOURCE_OBJECTS = 50_000;
export const DEFAULT_MAX_SOURCE_EVIDENCE_PER_OBJECT = 32;
export const HARD_MAX_SOURCE_EVIDENCE_PER_OBJECT = 256;
export const DEFAULT_MAX_SOURCE_DIAGNOSTICS = 2_000;
export const HARD_MAX_SOURCE_DIAGNOSTICS = 10_000;
export const DEFAULT_MAX_SOURCE_SERIALIZED_BYTES = 32 * 1024 * 1024;
export const HARD_MAX_SOURCE_SERIALIZED_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_SOURCE_CHECKPOINT_COPY_UNITS = 20_000_000;
export const HARD_MAX_SOURCE_CHECKPOINT_COPY_UNITS = 20_000_000;

const MAX_POSTGRES_TYPE_DEPENDENCY_EDGES_PER_TYPE = 1_024;
const MAX_POSTGRES_TYPE_DEPENDENCY_UNITS_PER_OPERATION = 1_024;
const MAX_POSTGRES_TYPE_DEPENDENCY_UNITS_PER_REDUCTION = 100_000;
const MAX_POSTGRES_TYPE_CASCADE_IDENTITIES_PER_REDUCTION = 10_000;
const MAX_POSTGRES_TYPE_CASCADE_TRANSITIONS_PER_REDUCTION = 50_000;
const ENUM_DEFINITION_IDENTITY_DOMAIN =
  "impact-atlas:postgresql:enum-definition-identity:v1";
const INTERNAL_REDUCER_TEST_HOOK = Symbol.for(
  "impact-atlas.postgresql.source-intent-reducer.test"
);

interface InternalReducerTestHook {
  scanLookupCalls?: number;
  scanLookupVisits?: number;
  exactLookupVisits?: number;
  collectionCopies?: number;
  collectionCopyEntries?: number;
  typeDetailScans?: number;
  typeDetailAllocations?: number;
  cascadeIdentityAdmitted?: number;
  cascadeIdentityDuplicates?: number;
  schemaCascadeDuplicateEncounters?: number;
  schemaCascadePlanCopies?: number;
  primeSchemaDropDependencyUnits?: number;
  exerciseCascadeIdentityAdmission?: (
    uniqueAttempts: number
  ) => {
    readonly admitted: number;
    readonly duplicateEncounters: number;
    readonly enqueued: number;
    readonly exhausted: boolean;
    readonly encounters: number;
    readonly retained: number;
  };
  exerciseCollectionAdmission?: (
    priorDependencyUnits: number,
    entryCount: number,
    sorted: boolean,
    edgeEncounters: number,
    attempts: number
  ) => {
    readonly admitted: number;
    readonly rejected: number;
    readonly copies: number;
    readonly dependencyUnits: number;
    readonly cascadeTransitions: number;
  };
  exerciseTypeDetailAdmission?: (
    priorDependencyUnits: number,
    detailCount: number
  ) => {
    readonly admitted: boolean;
    readonly allocations: number;
    readonly dependencyUnits: number;
  };
}

function reducerTestHook(): InternalReducerTestHook | undefined {
  if (process.env.NODE_ENV !== "test") return undefined;
  const target = globalThis as unknown as {
    [key: symbol]: InternalReducerTestHook | undefined;
  };
  const retained = target[INTERNAL_REDUCER_TEST_HOOK] ?? {};
  target[INTERNAL_REDUCER_TEST_HOOK] = retained;
  return retained;
}

// Resolve the test-only channel once. Production reductions then pay only a
// predictable undefined check instead of repeated environment/global lookups.
const internalReducerTestHook = reducerTestHook();

function incrementTestMetric(
  metric: "scanLookupCalls" | "scanLookupVisits" | "exactLookupVisits" |
    "collectionCopies" | "collectionCopyEntries" | "typeDetailScans" |
    "typeDetailAllocations" | "cascadeIdentityAdmitted" |
    "cascadeIdentityDuplicates" | "schemaCascadeDuplicateEncounters" |
    "schemaCascadePlanCopies",
  units = 1
): void {
  const hook = internalReducerTestHook;
  if (hook === undefined) return;
  hook[metric] = (hook[metric] ?? 0) + units;
}

const COVERAGE_SUBJECTS = [
  "source_intent.columns",
  "source_intent.configuration",
  "source_intent.constraints",
  "source_intent.default_privileges",
  "source_intent.enum_labels",
  "source_intent.extensions",
  "source_intent.functions",
  "source_intent.indexes",
  "source_intent.migration_history",
  "source_intent.object_privileges",
  "source_intent.ownership",
  "source_intent.policies",
  "source_intent.rls",
  "source_intent.role_memberships",
  "source_intent.roles",
  "source_intent.schemas",
  "source_intent.tables",
  "source_intent.triggers",
  "source_intent.type_dependencies",
  "source_intent.types",
  "source_intent.views"
] as const;

type CoverageSubject = typeof COVERAGE_SUBJECTS[number];
type CoverageStatus = DatabaseCoverage["status"];

interface FactParent {
  readonly kind: string;
  readonly namespace: readonly string[];
  readonly name: string;
  readonly signature?: string;
}

interface FactReference {
  readonly runtimeName?: true;
  readonly unresolvedNamespace?: true;
  readonly siteEvidence?: readonly Evidence[];
  readonly relation: string;
  readonly target: FactParent;
  readonly priorRoutineCallContract?: string;
  readonly copiedRoutineSource?: { readonly creationOrdinal: number; readonly definitionFingerprint: string };
}

export interface PostgresSourceIntentFact {
  readonly kind: string;
  readonly identity: DatabaseObjectIdentity;
  readonly attributes: Readonly<Record<string, DatabaseJsonValue>>;
  readonly references: readonly FactReference[];
  readonly evidence: readonly Evidence[];
  readonly dialectDetail?: DatabaseJsonValue;
}

export interface PostgresSourceMigrationIdentity {
  readonly ordinal: number;
  readonly version: string;
  readonly path: string;
  readonly contentHash: string;
  readonly historicalRevision?: string;
}

export interface PostgresSourceCatalogTransition {
  readonly identity: string;
  readonly parentIdentity?: string;
  readonly action: "create" | "drop";
  readonly eventCount: number;
  readonly ambiguous: boolean;
  readonly evidence: readonly Evidence[];
}

export interface PostgresSourceIntentSnapshot {
  readonly formatVersion: 2;
  readonly snapshotId: string;
  readonly reducerId: typeof POSTGRES_SOURCE_INTENT_REDUCER_ID;
  readonly reducerVersion: typeof POSTGRES_SOURCE_INTENT_REDUCER_VERSION;
  readonly baselineVersion: typeof POSTGRES_SOURCE_BASELINE_VERSION;
  readonly adapterId: string;
  readonly contextBindingHash: string;
  readonly projectRootPath: string;
  readonly migrationIdentities: readonly PostgresSourceMigrationIdentity[];
  readonly migrationSetHash: string;
  readonly configProjectionHash: string;
  readonly driftStatus: "not_checked";
  readonly sourceCatalogTransitions:
    readonly PostgresSourceCatalogTransition[];
  readonly facts: readonly PostgresSourceIntentFact[];
  readonly coverage: readonly DatabaseCoverage[];
  readonly diagnostics: readonly DatabaseDiagnostic[];
  readonly operationCount: number;
  readonly sessionSearchPath?: Exclude<SourceSearchPath, "default">;
  readonly temporaryTypes?: readonly (readonly [string, TemporaryTypeState])[];
  readonly temporaryTypesUnresolved?: true;
}

export interface PostgresSourceIntentLimits {
  readonly maxMigrationBytes?: number;
  readonly maxOperations?: number;
  readonly maxObjects?: number;
  readonly maxEvidencePerObject?: number;
  readonly maxDiagnostics?: number;
  readonly maxSerializedBytes?: number;
  readonly maxCheckpointCopyUnits?: number;
}

export interface SupabaseSourceIntentReductionInput {
  readonly project: SupabaseProjectDiscovery;
  readonly workspaceInputs: readonly PostgresMigrationWorkspaceInput[];
  readonly root: string;
  readonly context: DatabaseWorkspaceContext;
  readonly generatedAt: string;
  readonly limits?: PostgresSourceIntentLimits;
  readonly priorSnapshot?: PostgresSourceIntentSnapshot;
}

export interface PostgresSourceIntentReductionResult {
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly catalog?: DatabaseCatalog;
  readonly snapshot?: PostgresSourceIntentSnapshot;
  readonly coverage: readonly DatabaseCoverage[];
  readonly diagnostics: readonly DatabaseDiagnostic[];
  readonly mechanicalSites?: readonly MechanicalSite[];
  readonly relationDiagnostics: readonly RelationDiagnosticAggregate[];
}

interface ValidatedLimits {
  readonly maxMigrationBytes: number;
  readonly maxOperations: number;
  readonly maxObjects: number;
  readonly maxEvidencePerObject: number;
  readonly maxDiagnostics: number;
  readonly maxSerializedBytes: number;
  readonly maxCheckpointCopyUnits: number;
}

interface MutableFact {
  kind: string;
  identity: {
    namespace: string[];
    name: string;
    signature?: string;
    parent?: FactParent;
  };
  attributes: Record<string, DatabaseJsonValue>;
  references: FactReference[];
  evidence: Evidence[];
  dialectDetail?: DatabaseJsonValue;
  evidenceLimitExceeded?: boolean;
}

type SourceSearchPath = "default" | "public" | "catalog_first" | "catalog_before_temporary" | "unknown";
type TemporaryTypeState = Readonly<Pick<Extract<PostgresTemporaryTypeChange, { action: "create" }>, "kind" | "dropOnCommit">>;
const temporaryTriggerKey = sha256("trigger");

function literalSourceSearchPath(value: string | undefined): Exclude<SourceSearchPath, "default"> {
  if (value === undefined) return "unknown";
  const schemas = value.split(",").map((part) => {
    const name = part.trim();
    if (/^[a-z_][a-z_\d$]*$/iu.test(name)) return name.toLowerCase();
    if (/^(?:"[a-z_\d$]*"|'[a-z_\d$]*')$/iu.test(name)) return name.slice(1, -1);
    return name === "" && value.trim() === "" ? "" : undefined;
  });
  if (schemas.includes(undefined)) return "unknown";
  if (schemas.length === 1 && schemas[0] === "public") return "public";
  // PostgreSQL searches an unlisted pg_catalog before the configured schemas.
  if (schemas.indexOf("pg_catalog") > 0) return "unknown";
  return schemas.indexOf("pg_temp") > schemas.indexOf("pg_catalog") ? "catalog_before_temporary" : "catalog_first";
}

function unqualifiedSourcePathUnresolved(path: SourceSearchPath | undefined): boolean {
  return path === "unknown" || path === "catalog_first" || path === "catalog_before_temporary";
}

function recordTemporaryTypeChange(state: MutableState, change: PostgresTemporaryTypeChange, maxObjects: number): boolean {
  const existing = state.temporaryTypes?.get(change.name);
  if (change.action === "create") {
    if (existing) return false;
    state.temporaryTypes ??= new Map();
    if (state.temporaryTypes.size >= maxObjects) state.temporaryTypesUnresolved = true;
    else state.temporaryTypes.set(change.name, {kind: change.kind, dropOnCommit: change.dropOnCommit});
    return false;
  }
  const types = state.temporaryTypes;
  if (!types || existing?.kind !== change.kind) return false;
  const path = state.localSearchPath ?? state.sessionSearchPath;
  const targetIsTemporary = change.explicitTemporarySchema ||
    path === undefined || path === "default" || path === "public" || path === "catalog_first";
  if (change.action === "drop") {
    if (targetIsTemporary && change.cascade) types.delete(change.name);
    return targetIsTemporary;
  }
  if (types.has(change.nextName)) return false;
  if (targetIsTemporary) types.delete(change.name);
  if (types.size >= maxObjects) state.temporaryTypesUnresolved = true;
  else types.set(change.nextName, existing);
  return targetIsTemporary;
}

interface MutableState {
  facts: Map<string, MutableFact>;
  forwardReferences: Map<string, Map<string, number>>;
  reverseReferences: Map<string, Map<string, number>>;
  targetReferenceMultiplicity: Map<string, number>;
  factReferenceMultiplicity: Map<string, number>;
  factSchemaContainmentMultiplicity: Map<string, number>;
  retainedReferenceMultiplicity: number;
  checkpointReferenceCopyMultiplicity: number;
  typeIdentities: Map<string, string>;
  typeSchemaIdentities: Map<string, Set<string>>;
  schemaContainment: Map<string, Set<string>>;
  schemaContainmentEntries: number;
  enumLabelMembership: Map<string, Map<string, number>>;
  retainedEnumSlots: number;
  retainedEnumBytes: number;
  unresolvedTypeDependencies: Set<string>;
  coverage: Map<CoverageSubject, CoverageStatus>;
  diagnostics: DatabaseDiagnostic[];
  sourceCatalogTransitions: Map<string, PostgresSourceCatalogTransition>;
  mechanicalSites: MechanicalSite[];
  mechanicalReasonCounts: Map<PostgresSourceIntentMechanicalReason, number>;
  terminalDiagnostic?: DatabaseDiagnostic;
  operationCount: number;
  truncated: boolean;
  work: {
    checkpointCopyUnits: number;
    enumLabelOperands: number;
    enumLabelDecodedBytes: number;
    typeTransitions: number;
    typeDependencyUnits: number;
    cascadeTransitions: number;
  };
  cascadeIdentities: Set<string>;
  lineageAttempts: Map<string, number>;
  lineageSerial: number;
  transaction?: StateCheckpoint | "commit_only";
  sessionSearchPath?: Exclude<SourceSearchPath, "default">;
  localSearchPath?: SourceSearchPath;
  temporaryTypes?: Map<string, TemporaryTypeState>;
  temporaryTypesUnresolved?: true;
  transactionAborted?: OperationContext["location"];
  savepoints?: Array<{ name: string; checkpoint: StateCheckpoint }>;
  /** Before-images for a group whose only fact mutation is putFact. */
  insertGroup?: Map<string, MutableFact | undefined>;
}

interface StateCheckpoint {
  readonly facts: Map<string, MutableFact>;
  readonly forwardReferences: Map<string, Map<string, number>>;
  readonly reverseReferences: Map<string, Map<string, number>>;
  readonly targetReferenceMultiplicity: Map<string, number>;
  readonly factReferenceMultiplicity: Map<string, number>;
  readonly factSchemaContainmentMultiplicity: Map<string, number>;
  readonly retainedReferenceMultiplicity: number;
  readonly checkpointReferenceCopyMultiplicity: number;
  readonly typeIdentities: Map<string, string>;
  readonly typeSchemaIdentities: Map<string, Set<string>>;
  readonly schemaContainment: Map<string, Set<string>>;
  readonly schemaContainmentEntries: number;
  readonly enumLabelMembership: Map<string, Map<string, number>>;
  readonly retainedEnumSlots: number;
  readonly retainedEnumBytes: number;
  readonly unresolvedTypeDependencies: Set<string>;
  readonly coverage: Map<CoverageSubject, CoverageStatus>;
  readonly sourceCatalogTransitions:
    Map<string, PostgresSourceCatalogTransition>;
  readonly diagnosticCount: number;
  readonly sessionSearchPath?: Exclude<SourceSearchPath, "default">;
  readonly localSearchPath?: SourceSearchPath;
  readonly temporaryTypes?: ReadonlyMap<string, TemporaryTypeState>;
  readonly temporaryTypesUnresolved?: true;
}

interface ResolvedName {
  readonly schema: string;
  readonly name: string;
}

interface OperationContext {
  readonly operationIndex?: number;
  readonly knownCommit?: true;
  readonly appliedInlineColumnAdds?: Set<number>;
  readonly routineHeaderQuotingUncertain?: true;
  readonly routineTypeLookupUncertain?: true;
  readonly evidence: Evidence;
  readonly location: Evidence["location"];
}

const trustedSnapshots = new WeakSet<object>();

function stableContextHash(context: DatabaseWorkspaceContext): string {
  return sha256(canonicalDatabaseJson(context as unknown as DatabaseJsonValue));
}

function configProjectionHash(project: SupabaseProjectDiscovery): string {
  return sha256(canonicalDatabaseJson({
    config: project.config === undefined
      ? null
      : {
          apiEnabled: project.config.apiEnabled ?? null,
          apiSchemasConfigured: project.config.apiSchemasConfigured,
          configuredApiSchemas: [...project.config.configuredApiSchemas],
          databaseMajorVersion: project.config.databaseMajorVersion ?? null,
          declarativeSchemaPathCount:
            project.config.declarativeSchemaPathCount,
          environmentReferenceCount:
            project.config.environmentReferenceCount,
          path: project.config.path,
          projectIdFingerprint:
            project.config.projectIdFingerprint ?? null,
          quarantinedLiteralCount:
            project.config.quarantinedLiteralCount
        },
    rootPath: project.rootPath
  }));
}

function validateLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number
): number | undefined {
  const selected = value ?? fallback;
  return Number.isSafeInteger(selected) &&
    selected > 0 &&
    selected <= hardMaximum
    ? selected
    : undefined;
}

function validateLimits(
  limits: PostgresSourceIntentLimits | undefined
): ValidatedLimits | undefined {
  const selected = {
    maxMigrationBytes: validateLimit(
      limits?.maxMigrationBytes,
      DEFAULT_MAX_MIGRATION_BYTES,
      HARD_MAX_MIGRATION_BYTES
    ),
    maxOperations: validateLimit(
      limits?.maxOperations,
      DEFAULT_MAX_SOURCE_OPERATIONS,
      HARD_MAX_SOURCE_OPERATIONS
    ),
    maxObjects: validateLimit(
      limits?.maxObjects,
      DEFAULT_MAX_SOURCE_OBJECTS,
      HARD_MAX_SOURCE_OBJECTS
    ),
    maxEvidencePerObject: validateLimit(
      limits?.maxEvidencePerObject,
      DEFAULT_MAX_SOURCE_EVIDENCE_PER_OBJECT,
      HARD_MAX_SOURCE_EVIDENCE_PER_OBJECT
    ),
    maxDiagnostics: validateLimit(
      limits?.maxDiagnostics,
      DEFAULT_MAX_SOURCE_DIAGNOSTICS,
      HARD_MAX_SOURCE_DIAGNOSTICS
    ),
    maxSerializedBytes: validateLimit(
      limits?.maxSerializedBytes,
      DEFAULT_MAX_SOURCE_SERIALIZED_BYTES,
      HARD_MAX_SOURCE_SERIALIZED_BYTES
    ),
    maxCheckpointCopyUnits: validateLimit(
      limits?.maxCheckpointCopyUnits,
      DEFAULT_MAX_SOURCE_CHECKPOINT_COPY_UNITS,
      HARD_MAX_SOURCE_CHECKPOINT_COPY_UNITS
    )
  };
  return Object.values(selected).some((value) => value === undefined)
    ? undefined
    : selected as ValidatedLimits;
}

function emptyCoverage(
  status: CoverageStatus = "supported",
  detail?: string
): readonly DatabaseCoverage[] {
  return COVERAGE_SUBJECTS.map((subject) => ({
    subject,
    status,
    extractorId: POSTGRES_SOURCE_INTENT_REDUCER_ID,
    extractorVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
    ...(detail === undefined ? {} : { detail })
  }));
}

function failureResult(
  code: string,
  message: string,
  status: CoverageStatus = "failed",
  truncated = false
): PostgresSourceIntentReductionResult {
  const diagnostics: readonly DatabaseDiagnostic[] = Object.freeze([{
    code,
    severity: "error",
    message,
    adapterId: supabaseDatabaseAdapter.identity.adapterId
  }]);
  return freezeDatabaseValue({
    complete: false,
    truncated,
    coverage: emptyCoverage(
      status,
      "Final source-intent publication was withheld."
    ),
    diagnostics,
    relationDiagnostics: Object.freeze([])
  });
}

function factKey(fact: Pick<MutableFact, "kind" | "identity">): string {
  return canonicalDatabaseJson({
    identity: {
      name: fact.identity.name,
      namespace: fact.identity.namespace,
      parent:
        (fact.identity.parent as unknown as DatabaseJsonValue | undefined) ??
        null,
      signature: fact.identity.signature ?? null
    },
    kind: fact.kind
  });
}

function parentKey(parent: FactParent): string {
  return databaseObjectIdentityKey({
    family: "postgresql",
    dialect: "postgresql",
    kind: parent.kind,
    identity: {
      namespace: parent.namespace,
      name: parent.name,
      ...(parent.signature === undefined
        ? {}
        : { signature: parent.signature })
    }
  });
}

function selectorKey(target: FactParent): string {
  return canonicalDatabaseJson({
    kind: target.kind,
    name: target.name,
    namespace: target.namespace,
    signature: target.signature ?? null
  });
}

function selectorKeyForFact(fact: MutableFact): string {
  const selected = selectorKey({
    kind: fact.kind,
    namespace: fact.identity.namespace,
    name: fact.identity.name,
    ...(fact.identity.signature === undefined
      ? {}
      : { signature: fact.identity.signature })
  });
  return fact.identity.parent === undefined
    ? selected
    : canonicalDatabaseJson({
        identity: selected,
        parent: selectorKey(fact.identity.parent)
      });
}

function columnSelectorKey(
  schema: string,
  table: string,
  column: string
): string {
  return canonicalDatabaseJson({
    identity: selectorKey({
      kind: "column",
      namespace: [schema],
      name: column
    }),
    parent: selectorKey({
      kind: "table",
      namespace: [schema],
      name: table
    })
  });
}

function cloneEvidence(evidence: Evidence): Evidence {
  return structuredClone(evidence);
}

function transitionQualifiedName(value: PostgresSourceQualifiedName): {
  readonly schema: string;
  readonly name: string;
} {
  const parts = value.parts.map((part) => part.value);
  return {
    schema: parts.length > 1 ? parts.at(-2) as string : "public",
    name: parts.at(-1) as string
  };
}

function sourceCatalogTransitionIdentity(
  kind: string,
  schema: string,
  name: string,
  parent?: string,
  signature?: string
): string {
  if (kind === "column" && parent !== undefined) {
    return `postgresql://${schema}/table/${parent}/column/${name}`;
  }
  return `postgresql://${schema}/${kind}/${name}${
    signature === undefined ? "" : `(${signature})`
  }`;
}

function sourceCatalogTransitionEvents(
  operation: PostgresSourceOperation
): readonly {
  readonly identity: string;
  readonly parentIdentity?: string;
  readonly action: "create" | "drop";
}[] {
  const event = (
    identity: string,
    action: "create" | "drop",
    parentIdentity?: string
  ): {
    readonly identity: string;
    readonly parentIdentity?: string;
    readonly action: "create" | "drop";
  } => ({
    identity,
    action,
    ...(parentIdentity === undefined ? {} : { parentIdentity })
  });
  if (operation.family === "schema" && operation.action === "drop") {
    const name = schemaName(operation.object);
    return name === undefined ? [] : [event(sourceCatalogTransitionIdentity("schema", "public", name), "drop")];
  }
  if (operation.family === "function") {
    const value = transitionQualifiedName(operation.object);
    const identity = sourceCatalogTransitionIdentity(
      operation.routineKind,
      value.schema,
      value.name,
      undefined,
      operation.identityArguments ?? "unknown"
    );
    if (operation.action === "drop") return [event(identity, "drop")];
    if (operation.action === "create" || operation.action === "create_or_replace") {
      return [event(identity, "create")];
    }
    if (operation.action === "rename" && operation.renameTo !== undefined) {
      return [
        event(identity, "drop"),
        event(sourceCatalogTransitionIdentity(
          operation.routineKind,
          value.schema,
          operation.renameTo.value,
          undefined,
          operation.identityArguments ?? "unknown"
        ), "create")
      ];
    }
    if (operation.action === "set_schema" && operation.object.parts.length === 2 &&
        operation.schema !== undefined &&
        operation.schema.value !== value.schema) {
      return [
        event(identity, "drop"),
        event(sourceCatalogTransitionIdentity(
          operation.routineKind,
          operation.schema.value,
          value.name,
          undefined,
          operation.identityArguments ?? "unknown"
        ), "create")
      ];
    }
    return [];
  }
  if (operation.family === "trigger") {
    if (operation.action === "set_user_enabled") return [];
    const table = transitionQualifiedName(operation.table);
    const identity = sourceCatalogTransitionIdentity(
      "trigger",
      table.schema,
      operation.object.value
    );
    if (operation.action === "drop") return [event(identity, "drop")];
    if (operation.action === "create") return [event(identity, "create")];
    if (operation.action === "rename" && operation.renameTo !== undefined) {
      return [
        event(identity, "drop"),
        event(sourceCatalogTransitionIdentity(
          "trigger",
          table.schema,
          operation.renameTo.value
        ), "create")
      ];
    }
    return [];
  }
  if (operation.family === "column") {
    const table = transitionQualifiedName(operation.table);
    const parentIdentity = sourceCatalogTransitionIdentity(
      "table",
      table.schema,
      table.name
    );
    const identity = sourceCatalogTransitionIdentity(
      "column",
      table.schema,
      operation.column.value,
      table.name
    );
    if (operation.action === "drop") return [event(identity, "drop", parentIdentity)];
    if (operation.action === "add") return [event(identity, "create", parentIdentity)];
    if (operation.action === "rename" && operation.renameTo !== undefined) {
      return [
        event(identity, "drop", parentIdentity),
        event(sourceCatalogTransitionIdentity(
          "column",
          table.schema,
          operation.renameTo.value,
          table.name
        ), "create", parentIdentity)
      ];
    }
    return [];
  }
  if (operation.family === "policy") {
    if (operation.sourceCondition === "procedural_conditional") return [];
    const table = transitionQualifiedName(operation.table);
    const identity = sourceCatalogTransitionIdentity(
      "policy",
      table.schema,
      operation.object.value
    );
    if (operation.action === "drop") return [event(identity, "drop")];
    if (operation.action === "create") return [event(identity, "create")];
    return [];
  }
  if (operation.family === "view") {
    const source = transitionQualifiedName(operation.object);
    const kind = operation.materialized ? "materialized_view" : "view";
    const identity = sourceCatalogTransitionIdentity(kind, source.schema, source.name);
    if (operation.action === "drop") return [event(identity, "drop")];
    if (operation.action === "create" || operation.action === "create_or_replace") {
      return [event(identity, "create")];
    }
    if (operation.action === "rename" && operation.renameTo !== undefined) {
      return [event(identity, "drop"), event(sourceCatalogTransitionIdentity(
        kind, source.schema, operation.renameTo.value
      ), "create")];
    }
    if (operation.action === "set_schema" && operation.object.parts.length === 2 &&
        operation.schema !== undefined && source.schema !== operation.schema.value) {
      return [event(identity, "drop"), event(sourceCatalogTransitionIdentity(
        kind, operation.schema.value, source.name
      ), "create")];
    }
    return [];
  }
  if (operation.family === "table" || operation.family === "index") {
    const value = transitionQualifiedName(operation.object);
    const parent = operation.family === "index" && operation.table !== undefined
      ? transitionQualifiedName(operation.table)
      : undefined;
    const parentIdentity = parent === undefined
      ? undefined
      : sourceCatalogTransitionIdentity("table", parent.schema, parent.name);
    const schema = operation.object.parts.length === 1 && parent !== undefined
      ? parent.schema
      : value.schema;
    const identity = sourceCatalogTransitionIdentity(
      operation.family,
      schema,
      value.name
    );
    if (operation.action === "drop") return [event(identity, "drop", parentIdentity)];
    if (operation.action === "create") return [event(identity, "create", parentIdentity)];
    if (operation.family === "table" && operation.action === "set_schema" &&
        operation.object.parts.length === 2 && operation.schema !== undefined &&
        operation.schema.value !== schema) {
      return [
        event(identity, "drop"),
        event(sourceCatalogTransitionIdentity("table", operation.schema.value, value.name), "create")
      ];
    }
    if (operation.action === "rename" && operation.renameTo !== undefined) {
      return [
        event(identity, "drop", parentIdentity),
        event(sourceCatalogTransitionIdentity(
          operation.family,
          schema,
          operation.renameTo.value
        ), "create", parentIdentity)
      ];
    }
  }
  return [];
}

function recordSourceCatalogTransitions(
  state: MutableState,
  operation: PostgresSourceOperation,
  context: OperationContext,
  rejectedAtomically: boolean,
  limits: ValidatedLimits
): void {
  for (const event of sourceCatalogTransitionEvents(operation)) {
    const prior = state.sourceCatalogTransitions.get(event.identity);
    const evidenceByIdentity = new Map<string, Evidence>();
    for (const evidence of [
      ...(prior?.evidence ?? []),
      context.evidence
    ]) {
      evidenceByIdentity.set(
        canonicalDatabaseJson(evidence as unknown as DatabaseJsonValue),
        evidence
      );
    }
    const currentEvidenceKey = canonicalDatabaseJson(
      context.evidence as unknown as DatabaseJsonValue
    );
    let evidence = [...evidenceByIdentity.entries()]
      .sort(([left], [right]) => compareCodePoints(left, right))
      .map(([, value]) => cloneEvidence(value));
    if (evidence.length > limits.maxEvidencePerObject) {
      const terminalEvidence = evidenceByIdentity.get(currentEvidenceKey);
      const retainedPriorLimit = limits.maxEvidencePerObject - 1;
      const priorEvidence = evidence
        .filter((item) =>
          canonicalDatabaseJson(item as unknown as DatabaseJsonValue) !==
            currentEvidenceKey
        );
      evidence = retainedPriorLimit === 0
        ? []
        : priorEvidence.slice(-retainedPriorLimit);
      if (terminalEvidence !== undefined) {
        evidence.push(cloneEvidence(terminalEvidence));
      }
      evidence.sort((left, right) => compareCodePoints(
        canonicalDatabaseJson(left as unknown as DatabaseJsonValue),
        canonicalDatabaseJson(right as unknown as DatabaseJsonValue)
      ));
    }
    const parentIdentity = event.parentIdentity ?? prior?.parentIdentity;
    state.sourceCatalogTransitions.set(event.identity, {
      identity: event.identity,
      ...(parentIdentity === undefined
        ? {}
        : { parentIdentity }),
      action: event.action,
      eventCount: (prior?.eventCount ?? 0) + 1,
      ambiguous:
        (prior?.ambiguous ?? false) ||
        (prior?.parentIdentity !== undefined &&
          event.parentIdentity !== undefined &&
          prior.parentIdentity !== event.parentIdentity) ||
        rejectedAtomically ||
        (operation.family === "function" && operation.bodyCopiedFrom !== undefined) ||
        operation.condition !== "always",
      evidence
    });
  }
}

function cloneFact(fact: MutableFact): MutableFact {
  return {
    kind: fact.kind,
    identity: structuredClone(fact.identity),
    attributes: structuredClone(fact.attributes),
    references: structuredClone(fact.references),
    evidence: fact.evidence.map(cloneEvidence),
    ...(fact.dialectDetail === undefined
      ? {}
      : { dialectDetail: structuredClone(fact.dialectDetail) }),
    ...(fact.evidenceLimitExceeded === undefined
      ? {}
      : { evidenceLimitExceeded: fact.evidenceLimitExceeded })
  };
}

function recordIndexTransition(
  state: MutableState,
  index: MutableFact,
  action: "create" | "drop",
  origin: PostgresSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): void {
  const schema = index.identity.namespace[0];
  if (schema === undefined) return;
  const parent = index.identity.parent;
  recordSourceCatalogTransitions(state, {
    family: "index",
    action,
    formatVersion: origin.formatVersion,
    ordinal: origin.ordinal,
    condition: origin.condition,
    statementFingerprint: origin.statementFingerprint,
    object: { parts: [{ value: schema, quoted: true }, { value: index.identity.name, quoted: true }] },
    ...(parent?.namespace[0] === undefined ? {} : { table: {
      parts: [{ value: parent.namespace[0], quoted: true }, { value: parent.name, quoted: true }]
    } })
  }, context, false, limits);
}

function cloneFacts(
  facts: ReadonlyMap<string, MutableFact>
): Map<string, MutableFact> {
  return new Map([...facts.values()].map((fact) => {
    const cloned = cloneFact(fact);
    return [factKey(cloned), cloned];
  }));
}

function cloneReferenceIndex(
  index: ReadonlyMap<string, ReadonlyMap<string, number>>
): Map<string, Map<string, number>> {
  return new Map([...index].map(([key, entries]) => [
    key,
    new Map(entries)
  ]));
}

function cloneLabelMembership(
  index: ReadonlyMap<string, ReadonlyMap<string, number>>
): Map<string, Map<string, number>> {
  return new Map([...index].map(([key, entries]) => [
    key,
    new Map(entries)
  ]));
}

function cloneSetIndex(
  index: ReadonlyMap<string, ReadonlySet<string>>
): Map<string, Set<string>> {
  return new Map([...index].map(([key, entries]) => [
    key,
    new Set(entries)
  ]));
}

function admitCheckpointWork(
  state: MutableState, limits: ValidatedLimits, units: number, context?: OperationContext
): boolean {
  state.work.checkpointCopyUnits += units;
  if (state.work.checkpointCopyUnits > limits.maxCheckpointCopyUnits) {
    state.truncated = true;
    degrade(state, COVERAGE_SUBJECTS, "failed");
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_CHECKPOINT_WORK_BUDGET_EXCEEDED",
        "error",
        "PostgreSQL atomic checkpoint copying exceeds the configured reduction bound.",
        context?.location
      )
    );
    return false;
  }
  return true;
}

// These operations write through putFact, including any referenced relation frontiers.
// All other groups retain the full checkpoint used by the general DDL reducer.
function canJournalInsertGroup(operations: readonly PostgresSourceOperation[]): boolean {
  return operations.every((operation) =>
    (operation.family === "table" && operation.action === "create") ||
    ((operation.family === "column" || operation.family === "constraint") &&
      operation.action === "add")
  );
}

function restoreInsertGroup(state: MutableState, prior: ReadonlyMap<string, MutableFact | undefined>): void {
  for (const [key, before] of prior) {
    const current = state.facts.get(key);
    if (current !== undefined) unindexFact(state, current);
    if (before === undefined) {
      state.facts.delete(key);
    } else {
      state.facts.set(key, before);
      indexFact(state, before);
    }
  }
}

function checkpoint(
  state: MutableState,
  limits: ValidatedLimits,
  context?: OperationContext
): StateCheckpoint | undefined {
  const copiedFactCount = state.facts.size +
    state.sourceCatalogTransitions.size + (state.temporaryTypes?.size ?? 0);
  const copiedReferenceUnits = state.checkpointReferenceCopyMultiplicity;
  const copiedContainmentEntries = state.schemaContainmentEntries;
  const copiedAggregateIndexEntries = state.factReferenceMultiplicity.size +
    state.factSchemaContainmentMultiplicity.size;
  const retainedLabelSlots = state.retainedEnumSlots;
  if (!admitCheckpointWork(state, limits,
    copiedFactCount + copiedReferenceUnits + copiedContainmentEntries +
    copiedAggregateIndexEntries + retainedLabelSlots, context)) return undefined;
  return {
    facts: cloneFacts(state.facts),
    forwardReferences: cloneReferenceIndex(state.forwardReferences),
    reverseReferences: cloneReferenceIndex(state.reverseReferences),
    targetReferenceMultiplicity: new Map(state.targetReferenceMultiplicity),
    factReferenceMultiplicity: new Map(state.factReferenceMultiplicity),
    factSchemaContainmentMultiplicity: new Map(
      state.factSchemaContainmentMultiplicity
    ),
    retainedReferenceMultiplicity: state.retainedReferenceMultiplicity,
    checkpointReferenceCopyMultiplicity:
      state.checkpointReferenceCopyMultiplicity,
    typeIdentities: new Map(state.typeIdentities),
    typeSchemaIdentities: cloneSetIndex(state.typeSchemaIdentities),
    schemaContainment: cloneSetIndex(state.schemaContainment),
    schemaContainmentEntries: state.schemaContainmentEntries,
    enumLabelMembership: cloneLabelMembership(state.enumLabelMembership),
    retainedEnumSlots: state.retainedEnumSlots,
    retainedEnumBytes: state.retainedEnumBytes,
    unresolvedTypeDependencies: new Set(state.unresolvedTypeDependencies),
    coverage: new Map(state.coverage),
    sourceCatalogTransitions: new Map(
      [...state.sourceCatalogTransitions].map(([identity, transition]) => [
        identity,
        structuredClone(transition)
      ])
    ),
    diagnosticCount: state.diagnostics.length,
    ...(state.sessionSearchPath === undefined ? {} : { sessionSearchPath: state.sessionSearchPath }),
    ...(state.localSearchPath === undefined ? {} : { localSearchPath: state.localSearchPath }),
    ...(state.temporaryTypes === undefined ? {} : { temporaryTypes: new Map(state.temporaryTypes) }),
    ...(state.temporaryTypesUnresolved ? { temporaryTypesUnresolved: true as const } : {})
  };
}

function restoreCheckpoint(
  state: MutableState,
  saved: StateCheckpoint
): void {
  state.facts = saved.facts;
  state.forwardReferences = saved.forwardReferences;
  state.reverseReferences = saved.reverseReferences;
  state.targetReferenceMultiplicity = saved.targetReferenceMultiplicity;
  state.factReferenceMultiplicity = saved.factReferenceMultiplicity;
  state.factSchemaContainmentMultiplicity =
    saved.factSchemaContainmentMultiplicity;
  state.retainedReferenceMultiplicity = saved.retainedReferenceMultiplicity;
  state.checkpointReferenceCopyMultiplicity =
    saved.checkpointReferenceCopyMultiplicity;
  state.typeIdentities = saved.typeIdentities;
  state.typeSchemaIdentities = saved.typeSchemaIdentities;
  state.schemaContainment = saved.schemaContainment;
  state.schemaContainmentEntries = saved.schemaContainmentEntries;
  state.enumLabelMembership = saved.enumLabelMembership;
  state.retainedEnumSlots = saved.retainedEnumSlots;
  state.retainedEnumBytes = saved.retainedEnumBytes;
  state.unresolvedTypeDependencies = saved.unresolvedTypeDependencies;
  state.coverage = saved.coverage;
  state.sourceCatalogTransitions = saved.sourceCatalogTransitions;
  state.diagnostics.length = saved.diagnosticCount;
  if (saved.sessionSearchPath === undefined) delete state.sessionSearchPath;
  else state.sessionSearchPath = saved.sessionSearchPath;
  if (saved.localSearchPath === undefined) delete state.localSearchPath;
  else state.localSearchPath = saved.localSearchPath;
  if (saved.temporaryTypes) state.temporaryTypes = new Map(saved.temporaryTypes);
  else delete state.temporaryTypes;
  if (saved.temporaryTypesUnresolved) state.temporaryTypesUnresolved = true;
  else delete state.temporaryTypesUnresolved;
}

function rank(status: CoverageStatus): number {
  switch (status) {
    case "supported":
      return 0;
    case "partial":
      return 1;
    case "unsupported":
      return 2;
    case "failed":
      return 3;
  }
}

function degrade(
  state: MutableState,
  subjects: readonly CoverageSubject[],
  status: CoverageStatus = "partial"
): void {
  for (const subject of subjects) {
    const prior = state.coverage.get(subject) ?? "supported";
    if (rank(status) > rank(prior)) {
      state.coverage.set(subject, status);
    }
  }
}

function addDiagnostic(
  state: MutableState,
  limits: ValidatedLimits,
  diagnostic: DatabaseDiagnostic
): void {
  if (state.diagnostics.length < limits.maxDiagnostics) {
    state.diagnostics.push(diagnostic);
  } else {
    state.truncated = true;
    degrade(state, COVERAGE_SUBJECTS, "failed");
  }
  if (state.truncated) {
    state.terminalDiagnostic = diagnostic;
  }
}

type MechanicalSite = {reason: PostgresSourceIntentMechanicalReason; location: NonNullable<Evidence["location"]>};

function recordMechanicalReason(
  state: MutableState,
  reason: PostgresSourceIntentMechanicalReason, location: Evidence["location"]
): void {
  if (location && state.mechanicalSites.length < 100_000) state.mechanicalSites.push({reason, location});
  const prior = state.mechanicalReasonCounts.get(reason) ?? 0;
  if (!Number.isSafeInteger(prior) || prior >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError(
      "PostgreSQL source-intent diagnostic count exceeds safe integer bounds."
    );
  }
  state.mechanicalReasonCounts.set(reason, prior + 1);
}

function mechanicalRelationDiagnostics(
  state: MutableState
): readonly RelationDiagnosticAggregate[] {
  return Object.freeze(
    [...state.mechanicalReasonCounts.entries()]
      .sort(([left], [right]) => compareCodePoints(left, right))
      .map(([primaryReason, count]) => Object.freeze({
        primaryReason,
        count,
        facets: primaryReason.endsWith("_UNRESOLVED")
          ? {...POSTGRES_SOURCE_INTENT_MECHANICAL_FACETS, resolutionOutcome: "unresolved" as const}
          : POSTGRES_SOURCE_INTENT_MECHANICAL_FACETS
      }))
  );
}

function diagnostic(
  code: string,
  severity: DatabaseDiagnostic["severity"],
  message: string,
  location?: DatabaseDiagnostic["location"]
): DatabaseDiagnostic {
  return {
    code,
    severity,
    message,
    adapterId: supabaseDatabaseAdapter.identity.adapterId,
    ...(location === undefined ? {} : { location })
  };
}

function operationEvidence(
  statementEvidence: Evidence,
  operation: PostgresSourceOperation
): Evidence {
  return {
    ...statementEvidence,
    sourceTruthClass: "SOURCE_MIGRATION",
    detail:
      `Accepted PostgreSQL ${operation.family} ${operation.action} transition; source text omitted.`
  };
}

function baselineEvidence(
  input: SupabaseSourceIntentReductionInput
): Evidence {
  const historical = input.project.config === undefined ? input.project.migrations[0] : undefined;
  const baselinePath = input.project.config?.path ??
    input.project.migrations[0]?.path;
  return {
    kind: "resolved",
    confidence: "confirmed",
    extractorId: POSTGRES_SOURCE_INTENT_REDUCER_ID,
    extractorVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
    revision: input.context.revision,
    ...(historical?.historicalRevision === undefined ? {} : {
      sourceRevision: historical.historicalRevision,
      sourceContentHash: historical.contentHash
    }),
    profile: input.context.profiles[0] ?? "unknown",
    provenance: "static_source",
    sourceTruthClass: input.project.config === undefined
      ? "SOURCE_MIGRATION"
      : "SOURCE_CONFIG",
    validFrom: input.generatedAt,
    stale: false,
    ...(baselinePath === undefined
      ? {}
      : {
          location: {
            path: baselinePath,
            startLine: 1,
            startColumn: 1
          }
        }),
    detail:
      "Versioned Supabase PostgreSQL source baseline; source text omitted."
  };
}

function withEvidence(
  fact: MutableFact,
  evidence: Evidence,
  limits: ValidatedLimits
): MutableFact {
  const fingerprint = canonicalDatabaseJson(evidence as unknown as DatabaseJsonValue);
  if (fact.evidence.some((item) =>
    canonicalDatabaseJson(item as unknown as DatabaseJsonValue) === fingerprint
  )) {
    return fact;
  }
  fact.evidence.push(evidence);
  fact.evidence.sort((left, right) =>
    compareCodePoints(
      canonicalDatabaseJson(left as unknown as DatabaseJsonValue),
      canonicalDatabaseJson(right as unknown as DatabaseJsonValue)
    )
  );
  if (fact.evidence.length > limits.maxEvidencePerObject) {
    fact.evidenceLimitExceeded = true;
    fact.evidence = fact.evidence.slice(
      fact.evidence.length - limits.maxEvidencePerObject
    );
  }
  return fact;
}

interface RetainedEnumMetrics {
  readonly labels: readonly {
    readonly hash: string;
    readonly order: number;
  }[];
  readonly slots: number;
  readonly bytes: number;
}

function retainedEnumMetricsForFact(
  fact: MutableFact
): RetainedEnumMetrics {
  if (fact.kind !== "type" || !Array.isArray(fact.attributes.labels)) {
    return { labels: [], slots: 0, bytes: 0 };
  }
  const labels: { hash: string; order: number }[] = [];
  let bytes = 0;
  for (const value of fact.attributes.labels) {
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value)
    ) {
      continue;
    }
    const label = value as Record<string, DatabaseJsonValue>;
    if (
      typeof label.hash === "string" &&
      typeof label.order === "number" &&
      Number.isSafeInteger(label.order) &&
      label.order >= 0 &&
      typeof label.decodedByteLength === "number" &&
      Number.isSafeInteger(label.decodedByteLength) &&
      label.decodedByteLength >= 0
    ) {
      labels.push({ hash: label.hash, order: label.order });
      bytes += Buffer.byteLength(label.hash, "utf8") +
        label.decodedByteLength;
    }
  }
  return { labels, slots: labels.length, bytes };
}

function schemaContainmentNames(fact: MutableFact): Set<string> {
  const schemas = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.length > 0) schemas.add(value);
  };
  if (fact.kind === "schema" && fact.identity.namespace.length === 0) {
    add(fact.identity.name);
  }
  add(fact.identity.namespace[0]);
  add(fact.identity.parent?.namespace[0]);
  if (fact.identity.parent?.kind === "schema") {
    add(fact.identity.parent.name);
  }
  for (const reference of fact.references) {
    add(reference.target.namespace[0]);
    if (reference.target.kind === "schema") add(reference.target.name);
  }
  add(fact.attributes.tableSchema);
  add(fact.attributes.schema);
  return schemas;
}

function indexFact(state: MutableState, fact: MutableFact): void {
  const key = factKey(fact);
  const containmentNames = schemaContainmentNames(fact);
  for (const schema of containmentNames) {
    const entries = state.schemaContainment.get(schema) ?? new Set<string>();
    if (!entries.has(key)) {
      entries.add(key);
      state.schemaContainmentEntries += 1;
    }
    state.schemaContainment.set(schema, entries);
  }
  if (containmentNames.size > 0) {
    state.factSchemaContainmentMultiplicity.set(key, containmentNames.size);
  }
  const targets = new Map<string, number>();
  const addTarget = (target: string): void => {
    targets.set(target, (targets.get(target) ?? 0) + 1);
  };
  for (const reference of fact.references) {
    addTarget(selectorKey(reference.target));
  }
  if (fact.kind === "constraint") {
    const schema = fact.attributes.tableSchema;
    const table = fact.attributes.tableName;
    if (typeof schema === "string" && typeof table === "string" &&
        fact.attributes.ownerColumnBindingUnresolved !== true) {
      for (const columns of [fact.attributes.columns, fact.attributes.includedColumns]) {
        if (!Array.isArray(columns)) continue;
        for (const column of columns) {
          if (typeof column === "string") addTarget(columnSelectorKey(schema, table, column));
        }
      }
    }
    const referencedTable = fact.references.find((reference) =>
      reference.relation === "references" &&
      reference.target.kind === "table"
    )?.target;
    const referencedColumns = fact.attributes.referencedColumns;
    if (referencedTable !== undefined && Array.isArray(referencedColumns) &&
        fact.attributes.referencedColumnBindingUnresolved !== true &&
        fact.attributes.referencedTableBindingUnresolved !== true) {
      for (const column of referencedColumns) {
        if (typeof column === "string") {
          addTarget(columnSelectorKey(
            referencedTable.namespace[0] ?? "",
            referencedTable.name,
            column
          ));
        }
      }
    }
  }
  if (targets.size > 0) {
    state.forwardReferences.set(key, targets);
  }
  for (const [target, multiplicity] of targets) {
    state.targetReferenceMultiplicity.set(
      target,
      (state.targetReferenceMultiplicity.get(target) ?? 0) + multiplicity
    );
    const dependents = state.reverseReferences.get(target) ?? new Map();
    dependents.set(key, (dependents.get(key) ?? 0) + multiplicity);
    state.reverseReferences.set(target, dependents);
  }
  const logicalReferenceMultiplicity = [...targets.values()].reduce(
    (count, multiplicity) => count + multiplicity,
    0
  );
  if (logicalReferenceMultiplicity > 0) {
    state.factReferenceMultiplicity.set(key, logicalReferenceMultiplicity);
  }
  state.retainedReferenceMultiplicity += logicalReferenceMultiplicity;
  state.checkpointReferenceCopyMultiplicity +=
    fact.references.length + logicalReferenceMultiplicity * 2;
  const retainedEnum = retainedEnumMetricsForFact(fact);
  state.retainedEnumSlots += retainedEnum.slots;
  state.retainedEnumBytes += retainedEnum.bytes;
  if (fact.kind === "type") {
    state.typeIdentities.set(selectorKeyForFact(fact), key);
    const schema = fact.identity.namespace[0] ?? "";
    const schemaTypes = state.typeSchemaIdentities.get(schema) ??
      new Set<string>();
    schemaTypes.add(key);
    state.typeSchemaIdentities.set(schema, schemaTypes);
    state.enumLabelMembership.set(
      key,
      new Map(retainedEnum.labels.map((label) => [
        label.hash,
        label.order
      ]))
    );
  }
  if (
    Array.isArray(fact.attributes.typeDependencies) &&
    fact.attributes.typeDependencies.some((value) =>
      typeof value === "object" && value !== null && !Array.isArray(value) &&
      (value as Record<string, DatabaseJsonValue>).resolution === "unresolved"
    )
  ) {
    state.unresolvedTypeDependencies.add(key);
  }
}

function unindexFact(state: MutableState, fact: MutableFact): void {
  const key = factKey(fact);
  for (const schema of schemaContainmentNames(fact)) {
    const entries = state.schemaContainment.get(schema);
    if (entries?.delete(key) === true) {
      state.schemaContainmentEntries -= 1;
    }
    if (entries?.size === 0) state.schemaContainment.delete(schema);
  }
  let logicalReferenceMultiplicity = 0;
  for (const [target, multiplicity] of
    state.forwardReferences.get(key) ?? []) {
    logicalReferenceMultiplicity += multiplicity;
    const retainedTargetMultiplicity =
      (state.targetReferenceMultiplicity.get(target) ?? 0) - multiplicity;
    if (retainedTargetMultiplicity > 0) {
      state.targetReferenceMultiplicity.set(
        target,
        retainedTargetMultiplicity
      );
    } else {
      state.targetReferenceMultiplicity.delete(target);
    }
    const dependents = state.reverseReferences.get(target);
    if (dependents === undefined) continue;
    const next = (dependents.get(key) ?? 0) - multiplicity;
    if (next > 0) {
      dependents.set(key, next);
    } else {
      dependents.delete(key);
    }
    if (dependents.size === 0) {
      state.reverseReferences.delete(target);
    }
  }
  state.retainedReferenceMultiplicity -= logicalReferenceMultiplicity;
  state.checkpointReferenceCopyMultiplicity -=
    fact.references.length + logicalReferenceMultiplicity * 2;
  const retainedEnum = retainedEnumMetricsForFact(fact);
  state.retainedEnumSlots -= retainedEnum.slots;
  state.retainedEnumBytes -= retainedEnum.bytes;
  state.forwardReferences.delete(key);
  state.unresolvedTypeDependencies.delete(key);
  if (fact.kind === "type") {
    state.typeIdentities.delete(selectorKeyForFact(fact));
    const schema = fact.identity.namespace[0] ?? "";
    const schemaTypes = state.typeSchemaIdentities.get(schema);
    schemaTypes?.delete(key);
    if (schemaTypes?.size === 0) {
      state.typeSchemaIdentities.delete(schema);
    }
    state.enumLabelMembership.delete(key);
  }
  state.factReferenceMultiplicity.delete(key);
  state.factSchemaContainmentMultiplicity.delete(key);
}

function deleteFact(state: MutableState, fact: MutableFact): void {
  const key = factKey(fact);
  const identity = selectorKeyForFact(fact);
  unindexFact(state, fact);
  state.facts.delete(key);
  state.reverseReferences.delete(identity);
}

function replaceFactReferences(
  state: MutableState,
  fact: MutableFact,
  references: readonly FactReference[]
): void {
  unindexFact(state, fact);
  fact.references = [...structuredClone(references)];
  indexFact(state, fact);
}

function rebuildIndexes(state: MutableState): void {
  state.forwardReferences = new Map();
  state.reverseReferences = new Map();
  state.targetReferenceMultiplicity = new Map();
  state.factReferenceMultiplicity = new Map();
  state.factSchemaContainmentMultiplicity = new Map();
  state.retainedReferenceMultiplicity = 0;
  state.checkpointReferenceCopyMultiplicity = 0;
  state.typeIdentities = new Map();
  state.typeSchemaIdentities = new Map();
  state.schemaContainment = new Map();
  state.schemaContainmentEntries = 0;
  state.enumLabelMembership = new Map();
  state.retainedEnumSlots = 0;
  state.retainedEnumBytes = 0;
  state.unresolvedTypeDependencies = new Set();
  for (const fact of state.facts.values()) {
    indexFact(state, fact);
  }
}

function putFact(
  state: MutableState,
  limits: ValidatedLimits,
  fact: MutableFact
): boolean {
  const key = factKey(fact);
  if (!state.facts.has(key) && state.facts.size >= limits.maxObjects) {
    state.truncated = true;
    degrade(state, COVERAGE_SUBJECTS, "failed");
    return false;
  }
  const replaced = state.facts.get(key);
  if (state.insertGroup !== undefined && !state.insertGroup.has(key)) {
    if (!admitCheckpointWork(state, limits, 1)) return false;
    state.insertGroup.set(key, replaced);
  }
  if (replaced !== undefined) {
    unindexFact(state, replaced);
  }
  state.facts.set(key, fact);
  indexFact(state, fact);
  return true;
}

function selectorForFact(fact: FactParent): DatabaseObjectSelector {
  return {
    family: "postgresql",
    dialect: "postgresql",
    kind: fact.kind,
    identity: {
      namespace: fact.namespace,
      name: fact.name,
      ...(fact.signature === undefined ? {} : { signature: fact.signature })
    }
  };
}

function resolveQualified(
  state: MutableState,
  qualified: PostgresSourceQualifiedName,
  family: CoverageSubject,
  operationContext: OperationContext,
  limits: ValidatedLimits
): ResolvedName | undefined {
  const values = qualified.parts.map((part) => part.value);
  if (values.length === 2) {
    return { schema: values[0] as string, name: values[1] as string };
  }
  if (values.length === 1) {
    const publicSchema = [...state.facts.values()].some((fact) =>
      fact.kind === "schema" &&
      fact.identity.namespace.length === 0 &&
      fact.identity.name === "public"
    );
    if (publicSchema) {
      if (state.coverage.get("source_intent.schemas") !== "supported") {
        degrade(state, [family]);
        if (!state.diagnostics.some((entry) =>
          entry.code === "POSTGRES_SOURCE_NAMESPACE_ASSUMED_PUBLIC"
        )) {
          addDiagnostic(
            state,
            limits,
            diagnostic(
              "POSTGRES_SOURCE_NAMESPACE_ASSUMED_PUBLIC",
              "warning",
              "An unqualified identifier was retained against the explicit public-schema baseline while broader namespace coverage is incomplete.",
              operationContext.location
            )
          );
        }
      }
      return { schema: "public", name: values[0] as string };
    }
    degrade(state, [family, "source_intent.schemas"]);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_NAMESPACE_AMBIGUOUS",
        "warning",
        "An unqualified identifier could not be resolved by the accepted source baseline.",
        operationContext.location
      )
    );
    return undefined;
  }
  degrade(state, [family, "source_intent.schemas"]);
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_CROSS_DATABASE_UNSUPPORTED",
      "warning",
      "Cross-database qualified identity is outside the static reducer subset.",
      operationContext.location
    )
  );
  return undefined;
}

function sourceNamespaceUncertain(
  state: MutableState,
  requested: PostgresSourceQualifiedName,
  resolved: ResolvedName,
  kinds: readonly string[]
): boolean {
  if (requested.parts.length !== 1) return false;
  const searchPath = state.localSearchPath ?? state.sessionSearchPath;
  if (searchPath !== undefined && searchPath !== "default") return unqualifiedSourcePathUnresolved(searchPath);
  return [...state.facts.values()].some((fact) =>
    fact.identity.name === resolved.name && kinds.includes(fact.kind) &&
    fact.identity.namespace[0] !== resolved.schema
  );
}

function schemaName(
  qualified: PostgresSourceQualifiedName
): string | undefined {
  return qualified.parts.length === 1
    ? qualified.parts[0]?.value
    : undefined;
}

// Only fallback for built-in signatures whose entire identity is known. Keep
// declaration spelling and provenance stable. Never guess a user-defined type.
function sameBuiltinRoutine(a: string, b: string): boolean {
  if (/[".]/u.test(a) || /[".]/u.test(b)) return false;
  const left = builtinRoutineIdentity(a), right = builtinRoutineIdentity(b);
  return !!left && !!right && left.length === right.length &&
    left.every((type, i) => type !== undefined && type === right[i]);
}

function findSimple(
  state: MutableState,
  kind: string,
  namespace: readonly string[],
  name: string,
  signature?: string
): MutableFact | undefined {
  incrementTestMetric("scanLookupCalls");
  let alias: MutableFact | undefined;
  let ambiguous = false;
  for (const fact of state.facts.values()) {
    incrementTestMetric("scanLookupVisits");
    if (fact.kind !== kind || fact.identity.name !== name ||
        fact.identity.namespace.length !== namespace.length ||
        !fact.identity.namespace.every((entry, index) => entry === namespace[index])) continue;
    if (fact.identity.signature === signature) return fact;
    if (kind === "function" && signature !== undefined && fact.identity.signature !== undefined &&
        sameBuiltinRoutine(signature, fact.identity.signature)) {
      ambiguous ||= alias !== undefined;
      alias = fact;
    }
  }
  return ambiguous ? undefined : alias;
}

function findExactTopLevel(
  state: MutableState,
  kind: string,
  namespace: readonly string[],
  name: string,
  signature?: string
): MutableFact | undefined {
  incrementTestMetric("exactLookupVisits");
  return state.facts.get(factKey({
    kind,
    identity: {
      namespace: [...namespace],
      name,
      ...(signature === undefined ? {} : { signature })
    }
  }));
}

function objectParent(
  kind: string,
  resolved: ResolvedName,
  signature?: string
): FactParent {
  return {
    kind,
    namespace: [resolved.schema],
    name: resolved.name,
    ...(signature === undefined ? {} : { signature })
  };
}

function uniqueExactRelationParent(
  state: MutableState,
  resolved: ResolvedName
): MutableFact | undefined {
  // An inferred frontier must not make a concrete table ambiguous when the
  // forward migrations subsequently establish its identity.
  return findExactTopLevel(state, "table", [resolved.schema], resolved.name) ??
    findExactTopLevel(state, "relation_frontier", [resolved.schema], resolved.name);
}

const managedSupabaseRelations: ReadonlyMap<string, {
  readonly names: readonly string[];
  readonly reason: string;
}> = new Map([
  ["storage", { names: ["objects", "buckets"], reason: "supabase_managed_storage_relation" }],
  ["auth", { names: ["users"], reason: "supabase_managed_auth_relation" }],
  ["realtime", { names: ["messages"], reason: "supabase_managed_realtime_relation" }]
]);

function managedSupabaseRelationReason(table: ResolvedName): string | undefined {
  const managed = managedSupabaseRelations.get(table.schema);
  return managed?.names.includes(table.name) ? managed.reason : undefined;
}

function recordRemovedManagedRelations(
  state: MutableState,
  schema: string,
  operation: Extract<PostgresSourceOperation, { family: "schema" }>,
  context: OperationContext,
  limits: ValidatedLimits
): void {
  for (const name of managedSupabaseRelations.get(schema)?.names ?? []) {
    recordSourceCatalogTransitions(state, {
      family: "table",
      action: "drop",
      formatVersion: operation.formatVersion,
      ordinal: operation.ordinal,
      condition: operation.condition,
      object: { parts: [{ value: schema, quoted: true }, { value: name, quoted: true }] },
      statementFingerprint: operation.statementFingerprint
    }, context, false, limits);
  }
}

function managedSupabaseRelation(
  state: MutableState,
  table: ResolvedName,
  context: OperationContext,
  limits: ValidatedLimits
): MutableFact | undefined {
  const frontierReason = managedSupabaseRelationReason(table);
  if (frontierReason === undefined) return undefined;
  const identity = sourceCatalogTransitionIdentity("table", table.schema, table.name);
  if (state.sourceCatalogTransitions.get(identity)?.action === "drop") return undefined;
  // These relations are provisioned outside application migrations.
  const frontier: MutableFact = {
    kind: "relation_frontier",
    identity: { namespace: [table.schema], name: table.name },
    attributes: {
      creationOrdinal: state.operationCount,
      existenceConfidence: "may",
      frontierReason
    },
    references: [],
    evidence: [{
      ...context.evidence,
      kind: "inferred",
      confidence: "may",
      detail: "Source DDL depends on a Supabase-managed relation."
    }]
  };
  if (!putFact(state, limits, frontier)) return undefined;
  degrade(state, ["source_intent.tables"]);
  return frontier;
}

function relationParentEvidence(parent: MutableFact, evidence: Evidence): Evidence {
  return parent.kind.endsWith("_frontier")
    ? {
        ...evidence,
        kind: "inferred",
        confidence: "may",
        detail: "DDL references a relation whose defining baseline is absent."
      }
    : evidence;
}

function referencedTableFrontier(
  state: MutableState,
  table: ResolvedName,
  context: OperationContext,
  limits: ValidatedLimits
): MutableFact | undefined {
  const identity = sourceCatalogTransitionIdentity("table", table.schema, table.name);
  if (state.sourceCatalogTransitions.get(identity)?.action === "drop") return undefined;
  const frontier: MutableFact = {
    kind: "relation_frontier",
    identity: { namespace: [table.schema], name: table.name },
    attributes: {
      creationOrdinal: state.operationCount,
      existenceConfidence: "may",
      frontierReason: "qualified_foreign_key_target"
    },
    references: [],
    evidence: [{
      ...context.evidence,
      kind: "inferred",
      confidence: "may",
      detail: "A foreign key names this exact relation; its defining baseline is unavailable."
    }]
  };
  if (!putFact(state, limits, frontier)) return undefined;
  degrade(state, ["source_intent.tables"]);
  return frontier;
}

function conditionAllowsCreate(
  state: MutableState,
  operation: PostgresSourceOperation,
  existing: MutableFact | undefined,
  subject: CoverageSubject,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (existing !== undefined) {
    if (operation.condition === "if_not_exists") {
      return false;
    }
    degrade(state, [subject], "failed");
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_CREATE_CONFLICT",
        "error",
        "A create transition conflicts with a proven existing identity.",
        context.location
      )
    );
    return false;
  }
  if (
    operation.condition === "if_not_exists" &&
    state.coverage.get(subject) !== "supported"
  ) {
    degrade(state, [subject]);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_CONDITIONAL_AMBIGUOUS",
        "warning",
        "A conditional create transition has unknown prior existence.",
        context.location
      )
    );
    return true;
  }
  return true;
}

function conditionAllowsExisting(
  state: MutableState,
  operation: PostgresSourceOperation,
  existing: MutableFact | undefined,
  subject: CoverageSubject,
  context: OperationContext,
  limits: ValidatedLimits
): existing is MutableFact {
  if (existing !== undefined) {
    return true;
  }
  if (
    operation.condition === "if_exists" &&
    state.coverage.get(subject) === "supported"
  ) {
    return false;
  }
  degrade(
    state,
    [subject],
    operation.condition === "if_exists" ? "partial" : "failed"
  );
  addDiagnostic(
    state,
    limits,
    diagnostic(
      operation.condition === "if_exists"
        ? "POSTGRES_SOURCE_CONDITIONAL_AMBIGUOUS"
        : "POSTGRES_SOURCE_MISSING_IDENTITY",
      operation.condition === "if_exists" ? "warning" : "error",
      operation.condition === "if_exists"
        ? "A conditional transition has unknown prior existence."
        : "A transition targets an identity not proven by accepted source state.",
      context.location
    )
  );
  return false;
}

function rekey(state: MutableState): void {
  state.facts = new Map(
    [...state.facts.values()].map((fact) => [factKey(fact), fact])
  );
  rebuildIndexes(state);
}

function sameTarget(left: FactParent, right: FactParent): boolean {
  return left.kind === right.kind &&
    left.name === right.name &&
    left.signature === right.signature &&
    canonicalDatabaseJson(left.namespace) ===
      canonicalDatabaseJson(right.namespace);
}

function rewriteTarget(target: FactParent, prior: FactParent, next: FactParent): FactParent {
  return sameTarget(target, prior) ? structuredClone(next) : target;
}

function rewriteReferences(
  state: MutableState,
  prior: FactParent,
  next: FactParent
): void {
  rewriteRelocatedReferences(state, new Map([[selectorKey(prior), next]]));
}

function rewriteRelocatedReferences(state: MutableState, relocations: ReadonlyMap<string, FactParent>): void {
  for (const fact of state.facts.values()) {
    if (fact.identity.parent !== undefined) {
      const parent = relocations.get(selectorKey(fact.identity.parent));
      if (parent !== undefined) fact.identity.parent = structuredClone(parent);
    }
    let changed = false;
    fact.references = fact.references.map((reference) => {
      if (reference.runtimeName) return reference;
      const target = relocations.get(selectorKey(reference.target));
      if (target === undefined) return reference;
      changed = true;
      return { ...reference, target: structuredClone(target) };
    });
    if (changed && (fact.kind === "grant" || fact.kind === "ownership")) refreshDerivedIdentity(fact);
  }
}

function refreshDerivedIdentity(fact: MutableFact): void {
  if (fact.kind === "role_membership") {
    const role = fact.attributes.role;
    const member = fact.attributes.member;
    if (typeof role === "string" && typeof member === "string") {
      fact.identity.name = canonicalDatabaseJson([role, member]);
    }
    return;
  }
  if (fact.kind === "default_privilege") {
    const role = fact.attributes.forRole;
    const schema = fact.attributes.schema;
    const targetKind = fact.attributes.targetKind;
    const grantee = fact.attributes.grantee;
    if (
      (typeof role === "string" || role === null) &&
      (typeof schema === "string" || schema === null) &&
      typeof targetKind === "string" &&
      typeof grantee === "string"
    ) {
      fact.identity.name = canonicalDatabaseJson([
        role,
        schema,
        targetKind,
        grantee
      ]);
    }
    return;
  }
  if (fact.kind !== "grant" && fact.kind !== "ownership") {
    return;
  }
  const target = fact.references[0]?.target;
  const actor = fact.kind === "grant"
    ? fact.attributes.grantee
    : fact.attributes.owner;
  if (target !== undefined && typeof actor === "string") {
    fact.identity.namespace = [...target.namespace];
    fact.identity.parent = structuredClone(target);
    fact.identity.name = canonicalDatabaseJson([
      target.kind,
      target.namespace,
      target.name,
      target.signature ?? null,
      actor
    ]);
  }
}
function explicitRenameDetail(
  operation: PostgresSourceOperation,
  prior: FactParent
): DatabaseJsonValue {
  return {
    explicitRename: true,
    priorIdentityHash: sha256(canonicalDatabaseJson({
      kind: prior.kind,
      name: prior.name,
      namespace: prior.namespace,
      signature: prior.signature ?? null
    })),
    statementFingerprint: operation.statementFingerprint
  };
}

interface TypeDependencyInput {
  readonly selector: PostgresSourceTypeDependencySelector;
  readonly relation: "argument_type" | "column_type" | "result_type";
  readonly position?: number;
}

interface ResolvedTypeDependencies {
  readonly references: readonly FactReference[];
  readonly details: readonly DatabaseJsonValue[];
}

interface TypeDependencyPlan {
  readonly input: TypeDependencyInput;
  readonly target?: FactParent;
  readonly schema?: string;
  readonly type?: string;
}

function typeTarget(
  schema: string,
  name: string
): FactParent {
  return { kind: "type", namespace: [schema], name };
}

function typeFactForTarget(
  state: MutableState,
  target: FactParent
): MutableFact | undefined {
  const key = state.typeIdentities.get(selectorKey(target));
  return key === undefined ? undefined : state.facts.get(key);
}

function typeFactForQualified(
  state: MutableState,
  name: PostgresSourceQualifiedName,
  context: OperationContext,
  limits: ValidatedLimits
): { readonly resolved: ResolvedName; readonly fact?: MutableFact } | undefined {
  const values = name.parts.map((part) => part.value);
  let resolved: ResolvedName | undefined;
  if (values.length === 2) {
    resolved = { schema: values[0] as string, name: values[1] as string };
  } else if (
    values.length === 1 &&
    findExactTopLevel(state, "schema", [], "public") !== undefined
  ) {
    resolved = { schema: "public", name: values[0] as string };
    if (state.coverage.get("source_intent.schemas") !== "supported") {
      degrade(state, ["source_intent.types"]);
      if (!state.diagnostics.some((entry) =>
        entry.code === "POSTGRES_SOURCE_NAMESPACE_ASSUMED_PUBLIC"
      )) {
        addDiagnostic(
          state,
          limits,
          diagnostic(
            "POSTGRES_SOURCE_NAMESPACE_ASSUMED_PUBLIC",
            "warning",
            "An unqualified type identity was retained against the explicit public-schema baseline while broader namespace coverage is incomplete.",
            context.location
          )
        );
      }
    }
  }
  if (resolved === undefined) {
    degrade(state, ["source_intent.types", "source_intent.schemas"]);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_NAMESPACE_AMBIGUOUS",
        "warning",
        "A type identity could not be resolved to one accepted schema.",
        context.location
      )
    );
    return undefined;
  }
  const fact = typeFactForTarget(
    state,
    typeTarget(resolved.schema, resolved.name)
  );
  return {
    resolved,
    ...(fact === undefined ? {} : { fact })
  };
}

const relationRowTypeKinds = ["table", "view", "materialized_view", "foreign_table", "partitioned_table"];

function isTypeReference(reference: FactReference): boolean {
  return (reference.target.kind === "type" || relationRowTypeKinds.includes(reference.target.kind)) && [
    "argument_type",
    "column_type",
    "result_type"
  ].includes(reference.relation) ||
    (reference.target.kind === "type" && reference.relation === "grants_on");
}

function resolveTypeDependencies(
  state: MutableState,
  inputs: readonly TypeDependencyInput[],
  dependent: MutableFact,
  context: OperationContext,
  limits: ValidatedLimits
): ResolvedTypeDependencies | undefined {
  const admission: TypeDependencyAdmission = { recordCandidateUnits: 0 };
  const subjects: readonly CoverageSubject[] = [
    "source_intent.type_dependencies",
    ...(dependent.kind === "column"
      ? ["source_intent.columns" as const]
      : dependent.kind === "function" || dependent.kind === "procedure"
        ? ["source_intent.functions" as const]
        : [])
  ];
  for (const reference of dependent.references) {
    if (
      isTypeReference(reference) &&
      !admitTypeDependencyWork(state, context, limits, subjects)
    ) {
      return undefined;
    }
  }
  const dependentKey = factKey(dependent);
  const retainedTargets = new Map<string, number>();
  const plans: TypeDependencyPlan[] = [];
  const unresolvedRowReferences: FactReference[] = [];
  for (const input of inputs) {
    if (!admitTypeDependencyRecordCandidate(
      state,
      admission,
      context,
      limits,
      subjects
    )) {
      return undefined;
    }
    const parts = input.selector.name.parts;
    const exact = input.selector.resolution === "resolved" &&
      parts.length === 2;
    if (!exact) {
      if (!admitTypeDependencyWork(state, context, limits, subjects)) {
        return undefined;
      }
      const name = parts.length === 1 ? parts[0]?.value : undefined;
      if (name !== undefined) {
        if (!prechargeCollectionCopy(
          state, state.schemaContainment.size * relationRowTypeKinds.length, false, 0, context, limits, subjects
        )) return undefined;
        for (const schema of state.schemaContainment.keys()) {
          for (const kind of relationRowTypeKinds) {
            const candidate = findExactTopLevel(state, kind, [schema], name);
            if (candidate === undefined) continue;
            const target = mutableFactTarget(candidate);
            const key = selectorKey(target);
            const pending = retainedTargets.get(key) ?? 0;
            const retained = (state.targetReferenceMultiplicity.get(key) ?? 0) -
              (state.reverseReferences.get(key)?.get(dependentKey) ?? 0);
            if (retained + pending + 1 > MAX_POSTGRES_TYPE_DEPENDENCY_EDGES_PER_TYPE) {
              failTypeDependencyAdmission(state, context, limits, "statement", subjects);
              return undefined;
            }
            retainedTargets.set(key, pending + 1);
            unresolvedRowReferences.push({ relation: input.relation, target, unresolvedNamespace: true });
          }
        }
      }
      plans.push({ input });
      continue;
    }
    if (!admitTypeDependencyRecordCandidate(
      state,
      admission,
      context,
      limits,
      subjects
    )) {
      return undefined;
    }
    const schema = parts[0]?.value;
    const type = parts[1]?.value;
    if (schema === undefined || type === undefined) {
      plans.push({ input });
      continue;
    }
    const namedType = typeTarget(schema, type);
    if (!admitTypeDependencyWork(state, context, limits, subjects)) {
      return undefined;
    }
    let target: FactParent | undefined;
    if (state.typeIdentities.has(selectorKey(namedType))) {
      target = namedType;
    } else {
      const relations = relationRowTypeKinds.flatMap((kind) => {
        const fact = findExactTopLevel(state, kind, [schema], type);
        return fact === undefined ? [] : [fact];
      });
      if (relations.length === 1) target = mutableFactTarget(relations[0]!);
    }
    if (target === undefined) {
      if (!admitTypeDependencyWork(state, context, limits, subjects)) {
        return undefined;
      }
      plans.push({ input });
      continue;
    }
    const targetKey = selectorKey(target);
    if (!admitTypeDependencyWork(state, context, limits, subjects)) {
      return undefined;
    }
    const priorForDependent =
      state.reverseReferences.get(targetKey)?.get(dependentKey) ?? 0;
    const retainedCount =
      (state.targetReferenceMultiplicity.get(targetKey) ?? 0) -
      priorForDependent;
    if (!admitTypeDependencyWork(state, context, limits, subjects)) {
      return undefined;
    }
    const pendingForDependent = retainedTargets.get(targetKey) ?? 0;
    if (retainedCount + pendingForDependent + 1 >
      MAX_POSTGRES_TYPE_DEPENDENCY_EDGES_PER_TYPE) {
      failTypeDependencyAdmission(
        state,
        context,
        limits,
        "statement",
        subjects
      );
      return undefined;
    }
    if (!admitTypeDependencyWork(state, context, limits, subjects)) {
      return undefined;
    }
    retainedTargets.set(targetKey, pendingForDependent + 1);
    plans.push({ input, target, schema, type });
  }
  const references: FactReference[] = unresolvedRowReferences;
  const details: DatabaseJsonValue[] = [];
  const unresolvedRelations = new Set<string>();
  for (const plan of plans) {
    if (
      plan.target === undefined ||
      plan.schema === undefined ||
      plan.type === undefined
    ) {
      unresolvedRelations.add(plan.input.relation);
      details.push({
        arrayDimensions: plan.input.selector.arrayDimensions,
        ...(plan.input.position === undefined
          ? {}
          : { position: plan.input.position }),
        relation: plan.input.relation,
        resolution: "unresolved"
      });
      continue;
    }
    const typeReferenceEvidence = context.evidence.kind === "extracted" &&
      context.evidence.confidence === "unknown" &&
      relationRowTypeKinds.includes(plan.target.kind)
      ? [{
          ...context.evidence,
          kind: "resolved" as const,
          confidence: "confirmed" as const,
          extractorId: POSTGRES_SOURCE_INTENT_REDUCER_ID,
          extractorVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
          detail: "The qualified row type in the source declaration resolves to this catalog relation."
        }]
      : undefined;
    references.push({
      relation: plan.input.relation,
      target: plan.target,
      ...(typeReferenceEvidence === undefined ? {} : { siteEvidence: typeReferenceEvidence })
    });
    details.push({
      arrayDimensions: plan.input.selector.arrayDimensions,
      ...(plan.input.position === undefined
        ? {}
        : { position: plan.input.position }),
      relation: plan.input.relation,
      resolution: "exact",
      schema: plan.schema,
      type: plan.type,
      ...(plan.target.kind === "type" ? {} : { targetKind: plan.target.kind })
    });
  }
  if (unresolvedRelations.size > 0) {
    degrade(state, [
      "source_intent.type_dependencies",
      ...(unresolvedRelations.has("column_type")
        ? ["source_intent.columns" as const]
        : []),
      ...(unresolvedRelations.has("argument_type") ||
          unresolvedRelations.has("result_type")
        ? ["source_intent.functions" as const]
        : [])
    ]);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_TYPE_DEPENDENCY_UNRESOLVED",
        "warning",
        "A column or routine type dependency could not be resolved to one accepted exact type identity.",
        context.location
      )
    );
  }
  return { references, details };
}

function acceptedEnumDefinitionHash(fact: MutableFact): string {
  return sha256(`${ENUM_DEFINITION_IDENTITY_DOMAIN}\u0000${canonicalDatabaseJson({
    labels: fact.attributes.labels ?? [],
    name: fact.identity.name,
    namespace: fact.identity.namespace,
    subtype: "enum"
  })}`);
}

function enumLineage(fact: MutableFact): string | undefined {
  const value = fact.attributes.definitionIdentity;
  return typeof value === "string" ? value : undefined;
}

function chargeLineageAttempts(
  state: MutableState,
  lineage: string,
  attempts: number,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const next = (state.lineageAttempts.get(lineage) ?? 0) + attempts;
  state.lineageAttempts.set(lineage, next);
  if (next <= MAX_POSTGRES_ENUM_LABELS_PER_TYPE) return true;
  degrade(state, ["source_intent.enum_labels"], "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_ENUM_LABEL_COUNT_EXCEEDED",
      "error",
      "PostgreSQL enum label attempts exceed the modeled lineage limit.",
      context.location
    )
  );
  return false;
}

interface RetainedEnumLabelValue {
  readonly decodedByteLength: number;
  readonly hash: string;
}

function retainedEnumLabelValues(
  fact: MutableFact
): RetainedEnumLabelValue[] | undefined {
  const labels = fact.attributes.labels;
  if (!Array.isArray(labels) || labels.length > MAX_POSTGRES_ENUM_LABELS_PER_TYPE) {
    return undefined;
  }
  const retained: RetainedEnumLabelValue[] = [];
  for (const value of labels) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return undefined;
    }
    const label = value as Record<string, DatabaseJsonValue>;
    if (
      typeof label.hash !== "string" ||
      typeof label.decodedByteLength !== "number" ||
      !Number.isSafeInteger(label.decodedByteLength) ||
      label.decodedByteLength < 0
    ) {
      return undefined;
    }
    retained.push({
      decodedByteLength: label.decodedByteLength,
      hash: label.hash
    });
  }
  return retained;
}

function prechargeRetainedEnumWork(
  state: MutableState,
  labels: readonly RetainedEnumLabelValue[],
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  let bytes = 0;
  for (const label of labels) {
    bytes += Buffer.byteLength(label.hash, "utf8") + label.decodedByteLength;
  }
  state.work.enumLabelOperands += labels.length;
  state.work.enumLabelDecodedBytes += bytes;
  if (
    state.work.enumLabelOperands <= MAX_POSTGRES_ENUM_LABEL_OPERANDS &&
    state.work.enumLabelDecodedBytes <= MAX_POSTGRES_ENUM_LABEL_WORK_BYTES
  ) {
    return true;
  }
  state.truncated = true;
  degrade(state, COVERAGE_SUBJECTS, "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_ENUM_LABEL_WORK_EXCEEDED",
      "error",
      "PostgreSQL retained enum state exceeds a fixed work bound.",
      context.location
    )
  );
  return false;
}

function prechargeFactEnumWork(
  state: MutableState,
  fact: MutableFact,
  context: OperationContext,
  limits: ValidatedLimits,
  options: {
    readonly append?: RetainedEnumLabelValue;
    readonly replacement?: {
      readonly index: number;
      readonly label: RetainedEnumLabelValue;
    };
  } = {}
): boolean {
  const labels = fact.attributes.labels;
  if (!Array.isArray(labels) || labels.length > MAX_POSTGRES_ENUM_LABELS_PER_TYPE) {
    state.truncated = true;
    return false;
  }
  let slots = labels.length;
  let bytes = 0;
  for (const [index, value] of labels.entries()) {
    const replacement = options.replacement?.index === index
      ? options.replacement.label
      : undefined;
    if (replacement !== undefined) {
      bytes += Buffer.byteLength(replacement.hash, "utf8") +
        replacement.decodedByteLength;
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      state.truncated = true;
      return false;
    }
    const label = value as Record<string, DatabaseJsonValue>;
    if (
      typeof label.hash !== "string" ||
      typeof label.decodedByteLength !== "number"
    ) {
      state.truncated = true;
      return false;
    }
    bytes += Buffer.byteLength(label.hash, "utf8") +
      label.decodedByteLength;
  }
  if (options.append !== undefined) {
    slots += 1;
    bytes += Buffer.byteLength(options.append.hash, "utf8") +
      options.append.decodedByteLength;
  }
  state.work.enumLabelOperands += slots;
  state.work.enumLabelDecodedBytes += bytes;
  if (
    state.work.enumLabelOperands <= MAX_POSTGRES_ENUM_LABEL_OPERANDS &&
    state.work.enumLabelDecodedBytes <= MAX_POSTGRES_ENUM_LABEL_WORK_BYTES
  ) {
    return true;
  }
  state.truncated = true;
  degrade(state, COVERAGE_SUBJECTS, "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_ENUM_LABEL_WORK_EXCEEDED",
      "error",
      "PostgreSQL retained enum state exceeds a fixed work bound.",
      context.location
    )
  );
  return false;
}

function setEnumLabels(
  state: MutableState,
  fact: MutableFact,
  labels: readonly {
    readonly decodedByteLength: number;
    readonly hash: string;
  }[]
): void {
  const oldKey = factKey(fact);
  const prior = retainedEnumMetricsForFact(fact);
  let nextBytes = 0;
  for (const label of labels) {
    nextBytes += Buffer.byteLength(label.hash, "utf8") +
      label.decodedByteLength;
  }
  state.retainedEnumSlots += labels.length - prior.slots;
  state.retainedEnumBytes += nextBytes - prior.bytes;
  fact.attributes.labels = labels.map((label, order) => ({
    decodedByteLength: label.decodedByteLength,
    hash: label.hash,
    order
  }));
  fact.attributes.labelCount = labels.length;
  fact.attributes.definitionHash = acceptedEnumDefinitionHash(fact);
  state.enumLabelMembership.set(
    oldKey,
    new Map(labels.map((label, order) => [label.hash, order]))
  );
}

function rewriteTypeDependencyDetails(
  fact: MutableFact,
  prior: FactParent,
  next: FactParent
): void {
  const value = fact.attributes.typeDependencies;
  if (!Array.isArray(value)) return;
  fact.attributes.typeDependencies = value.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return item;
    }
    const detail = item as Record<string, DatabaseJsonValue>;
    return detail.resolution === "exact" &&
      detail.schema === prior.namespace[0] &&
      detail.type === prior.name
      ? { ...detail, schema: next.namespace[0] ?? "", type: next.name }
      : detail;
  }) as DatabaseJsonValue;
}

interface TypeIdentitySpelling {
  readonly schema?: string;
  readonly name?: string;
}

function canonicalSourceIdentifier(identifier: PostgresSourceIdentifier): string {
  return identifier.quoted
    ? `"${identifier.value.replace(/"/gu, '""')}"`
    : identifier.value;
}

function splitQualifiedTypeText(value: string): {
  readonly schema: string;
  readonly name: string;
  readonly suffix: string;
} | undefined {
  let cursor = 0;
  const skipSpace = (): void => {
    while (/\s/u.test(value[cursor] ?? "")) cursor += 1;
  };
  const component = (): string | undefined => {
    skipSpace();
    const start = cursor;
    if (value[cursor] === "\"") {
      cursor += 1;
      while (cursor < value.length) {
        const current = value[cursor] ?? "";
        if (current === "\"" && value[cursor + 1] === "\"") {
          cursor += 2;
        } else if (current === "\"") {
          cursor += 1;
          return value.slice(start, cursor);
        } else {
          cursor += 1;
        }
      }
      return undefined;
    }
    while (/^[A-Za-z0-9_$]$/u.test(value[cursor] ?? "")) cursor += 1;
    return cursor === start ? undefined : value.slice(start, cursor);
  };
  const schema = component();
  if (schema === undefined) return undefined;
  skipSpace();
  if (value[cursor] !== ".") return undefined;
  cursor += 1;
  const name = component();
  if (name === undefined) return undefined;
  skipSpace();
  const suffix = value.slice(cursor).replace(/\s/gu, "");
  if (!/^(?:\[(?:[0-9]+)?\])*$/u.test(suffix)) return undefined;
  return { schema, name, suffix };
}

function rewriteQualifiedTypeText(
  value: string,
  spelling: TypeIdentitySpelling
): string | undefined {
  const parsed = splitQualifiedTypeText(value);
  if (parsed === undefined) return undefined;
  return `${spelling.schema ?? parsed.schema}.` +
    `${spelling.name ?? parsed.name}${parsed.suffix}`;
}

function splitCanonicalIdentityArguments(value: string): string[] | undefined {
  if (value.length === 0) return [];
  const parts: string[] = [];
  let start = 0;
  let parentheses = 0;
  let brackets = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const current = value[index] ?? "";
    if (quoted) {
      if (current === "\"" && value[index + 1] === "\"") {
        index += 1;
      } else if (current === "\"") {
        quoted = false;
      }
      continue;
    }
    if (current === "\"") {
      quoted = true;
    } else if (current === "(") {
      parentheses += 1;
    } else if (current === ")") {
      parentheses -= 1;
    } else if (current === "[") {
      brackets += 1;
    } else if (current === "]") {
      brackets -= 1;
    } else if (current === "," && parentheses === 0 && brackets === 0) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
    if (parentheses < 0 || brackets < 0) return undefined;
  }
  if (quoted || parentheses !== 0 || brackets !== 0) {
    return undefined;
  }
  parts.push(value.slice(start));
  return parts;
}

type RoutineTypeDetailPositions = ReadonlyMap<string, readonly number[]>;

const EMPTY_ROUTINE_TYPE_DETAIL_POSITIONS: RoutineTypeDetailPositions =
  new Map();

function typeDetailDiscoveryWork(detailCount: number): number {
  return detailCount * 3 + codePointSortWork(detailCount) * 2;
}

function collectRoutineTypeDetailPositions(
  state: MutableState,
  fact: MutableFact,
  context: OperationContext,
  limits: ValidatedLimits
): RoutineTypeDetailPositions | undefined {
  if (fact.kind !== "function" && fact.kind !== "procedure") {
    return EMPTY_ROUTINE_TYPE_DETAIL_POSITIONS;
  }
  const details = fact.attributes.typeDependencies;
  if (!Array.isArray(details) || details.length === 0) {
    return EMPTY_ROUTINE_TYPE_DETAIL_POSITIONS;
  }
  if (!prechargeCollectionWork(
    state,
    typeDetailDiscoveryWork(details.length),
    0,
    context,
    limits,
    ["source_intent.type_dependencies", "source_intent.types"]
  )) {
    return undefined;
  }
  incrementTestMetric("typeDetailScans");
  incrementTestMetric("typeDetailAllocations");
  const staged = new Map<string, Set<number>>();
  for (const item of details) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const detail = item as Record<string, DatabaseJsonValue>;
    if (
      detail.resolution === "exact" &&
      detail.relation === "argument_type" &&
      typeof detail.schema === "string" &&
      typeof detail.type === "string" &&
      typeof detail.position === "number" &&
      Number.isSafeInteger(detail.position) &&
      detail.position >= 0
    ) {
      const target = selectorKey({
        kind: typeof detail.targetKind === "string" && relationRowTypeKinds.includes(detail.targetKind)
          ? detail.targetKind : "type",
        namespace: [detail.schema],
        name: detail.type
      });
      const positions = staged.get(target) ?? new Set<number>();
      positions.add(detail.position);
      staged.set(target, positions);
    }
  }
  const result = new Map<string, readonly number[]>();
  const targets = [...staged.keys()].sort(compareCodePoints);
  for (const target of targets) {
    result.set(
      target,
      [...(staged.get(target) ?? [])].sort((left, right) => left - right)
    );
  }
  return result;
}

function rewriteRoutineTypeIdentity(
  fact: MutableFact,
  spelling: TypeIdentitySpelling,
  positions: readonly number[]
): boolean {
  if (fact.kind !== "function" && fact.kind !== "procedure") return true;
  if (positions.length === 0) return true;
  const signature = fact.identity.signature;
  if (signature === undefined) return false;
  const parts = splitCanonicalIdentityArguments(signature);
  if (parts === undefined) return false;
  for (const position of positions) {
    const current = parts[position];
    if (current === undefined) return false;
    const rewritten = rewriteQualifiedTypeText(current, spelling);
    if (rewritten === undefined) return false;
    parts[position] = rewritten;
  }
  const next = parts.join(",");
  fact.identity.signature = next;
  if (typeof fact.attributes.identityArguments === "string") {
    fact.attributes.identityArguments = next;
  }
  return true;
}

function rewriteColumnTypeIdentity(
  fact: MutableFact,
  prior: FactParent,
  spelling: TypeIdentitySpelling
): boolean {
  if (fact.kind !== "column" || !fact.references.some((reference) =>
    reference.relation === "column_type" &&
    sameTarget(reference.target, prior)
  )) {
    return true;
  }
  const dataType = fact.attributes.dataType;
  if (typeof dataType !== "string") return false;
  const rewritten = rewriteQualifiedTypeText(dataType, spelling);
  if (rewritten === undefined) return false;
  fact.attributes.dataType = rewritten;
  return true;
}

function failTypeRekeyUnknown(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits
): false {
  state.truncated = true;
  degrade(state, COVERAGE_SUBJECTS, "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_TYPE_CASCADE_INCOMPLETE",
      "error",
      "PostgreSQL type identity rewrite reached an unmodeled dependent identity.",
      context.location
    )
  );
  return false;
}

function mutableFactTarget(fact: MutableFact): FactParent {
  return {
    kind: fact.kind,
    namespace: [...fact.identity.namespace],
    name: fact.identity.name,
    ...(fact.identity.signature === undefined
      ? {}
      : { signature: fact.identity.signature })
  };
}

function codePointSortWork(entryCount: number): number {
  return entryCount <= 1
    ? 0
    : entryCount * Math.ceil(Math.log2(entryCount));
}

interface CollectionWorkLedger {
  typeDependencyUnits: number;
  cascadeTransitions: number;
}

function chargeCollectionLedger(
  ledger: CollectionWorkLedger,
  dependencyUnits: number,
  cascadeTransitions: number
): "admitted" | "dependency_exhausted" | "cascade_exhausted" {
  ledger.typeDependencyUnits += dependencyUnits;
  ledger.cascadeTransitions += cascadeTransitions;
  if (ledger.typeDependencyUnits >
    MAX_POSTGRES_TYPE_DEPENDENCY_UNITS_PER_REDUCTION) {
    return "dependency_exhausted";
  }
  if (ledger.cascadeTransitions >
    MAX_POSTGRES_TYPE_CASCADE_TRANSITIONS_PER_REDUCTION) {
    return "cascade_exhausted";
  }
  return "admitted";
}

function prechargeCollectionWork(
  state: MutableState,
  dependencyUnits: number,
  cascadeTransitions: number,
  context: OperationContext,
  limits: ValidatedLimits,
  subjects: readonly CoverageSubject[] = COVERAGE_SUBJECTS
): boolean {
  const admission = chargeCollectionLedger(
    state.work,
    dependencyUnits,
    cascadeTransitions
  );
  if (admission === "dependency_exhausted") {
    failTypeDependencyAdmission(
      state,
      context,
      limits,
      "reduction",
      subjects
    );
    return false;
  }
  if (admission === "cascade_exhausted") {
    return failCascadeAdmission(state, context, limits);
  }
  return true;
}

function prechargeCollectionCopy(
  state: MutableState,
  entryCount: number,
  sorted: boolean,
  edgeEncounters: number,
  context: OperationContext,
  limits: ValidatedLimits,
  subjects: readonly CoverageSubject[] = COVERAGE_SUBJECTS
): boolean {
  return prechargeCollectionWork(
    state,
    entryCount + edgeEncounters +
      (sorted ? codePointSortWork(entryCount) : 0),
    edgeEncounters,
    context,
    limits,
    subjects
  );
}

function recordCollectionCopy(entryCount: number): void {
  incrementTestMetric("collectionCopies");
  incrementTestMetric("collectionCopyEntries", entryCount);
}

function prechargeStagedRekeyWork(
  state: MutableState,
  affected: ReadonlySet<string>,
  referenceMatches: (target: FactParent) => boolean,
  detailMatches: (detail: Readonly<Record<string, DatabaseJsonValue>>) => boolean,
  indexedLookups: number,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  let dependencyUnits = indexedLookups;
  for (const key of affected) {
    const fact = state.facts.get(key);
    if (fact === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    const logicalIndexEntries =
      state.factReferenceMultiplicity.get(key) ?? 0;
    const details = fact.attributes.typeDependencies;
    const detailCount = Array.isArray(details) ? details.length : 0;
    dependencyUnits +=
      2 +
      fact.references.length * 2 +
      logicalIndexEntries * 6 +
      (state.factSchemaContainmentMultiplicity.get(key) ?? 0) * 2 +
      detailCount * 2;
    if (fact.kind === "type") {
      dependencyUnits += 4 +
        (state.enumLabelMembership.get(key)?.size ?? 0) * 2;
    }
    if (state.unresolvedTypeDependencies.has(key)) dependencyUnits += 2;
  }
  if (!prechargeCollectionWork(
    state,
    dependencyUnits,
    affected.size,
    context,
    limits
  )) {
    return false;
  }
  let matchingReferences = 0;
  let matchingDetails = 0;
  for (const key of affected) {
    const fact = state.facts.get(key);
    if (fact === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    for (const reference of fact.references) {
      if (referenceMatches(reference.target)) matchingReferences += 1;
    }
    const details = fact.attributes.typeDependencies;
    if (!Array.isArray(details)) continue;
    for (const item of details) {
      if (
        typeof item === "object" &&
        item !== null &&
        !Array.isArray(item) &&
        detailMatches(item as Record<string, DatabaseJsonValue>)
      ) {
        matchingDetails += 1;
      }
    }
  }
  return prechargeCollectionWork(
    state,
    matchingReferences * 2 + matchingDetails,
    matchingReferences,
    context,
    limits
  );
}

function typeRekeyCollision(
  state: MutableState,
  staged: ReadonlyMap<string, MutableFact>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const originals = new Set(staged.keys());
  const nextKeys = new Set<string>();
  for (const fact of staged.values()) {
    const nextKey = factKey(fact);
    if (
      nextKeys.has(nextKey) ||
      (state.facts.has(nextKey) && !originals.has(nextKey))
    ) {
      degrade(state, ["source_intent.types"], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_CREATE_CONFLICT",
          "error",
          "A type identity rewrite conflicts with a proven accepted identity.",
          context.location
        )
      );
      return true;
    }
    nextKeys.add(nextKey);
  }
  return false;
}

function rewriteIndexedTypeIdentity(
  state: MutableState,
  fact: MutableFact,
  next: FactParent,
  operation: PostgresTypeSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const prior: FactParent = {
    kind: "type",
    namespace: [...fact.identity.namespace],
    name: fact.identity.name
  };
  const priorTargetKey = selectorKey(prior);
  const nextTargetKey = selectorKey(next);
  if (state.typeIdentities.has(nextTargetKey)) {
    degrade(state, ["source_intent.types"], "failed");
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_CREATE_CONFLICT",
        "error",
        "A type identity rewrite conflicts with a proven accepted identity.",
        context.location
      )
    );
    return true;
  }
  if (!prechargeFactEnumWork(state, fact, context, limits)) {
    return false;
  }
  const spelling: TypeIdentitySpelling = {
    ...(operation.action === "rename" && operation.renameTo !== undefined
      ? { name: canonicalSourceIdentifier(operation.renameTo) }
      : {}),
    ...(operation.action === "set_schema" && operation.schema !== undefined
      ? { schema: canonicalSourceIdentifier(operation.schema) }
      : {})
  };
  const typeKey = factKey(fact);
  const priorDependents = state.reverseReferences.get(priorTargetKey) ??
    new Map<string, number>();
  if (!prechargeCollectionCopy(
    state,
    priorDependents.size,
    true,
    state.targetReferenceMultiplicity.get(priorTargetKey) ?? 0,
    context,
    limits
  )) {
    return false;
  }
  const dependents = [...priorDependents]
    .sort(([left], [right]) => compareCodePoints(left, right));
  recordCollectionCopy(dependents.length);
  if (!prechargeCollectionCopy(
    state,
    1 + dependents.length,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  const affected = new Set<string>();
  affected.add(typeKey);
  for (const [dependentKey] of dependents) affected.add(dependentKey);
  recordCollectionCopy(affected.size);
  const derivedSelectors = new Set<string>();
  const derivedFrontier: FactParent[] = [];
  if (!prechargeCollectionCopy(
    state,
    dependents.length * 2,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  const routineTypeDetails = new Map<string, RoutineTypeDetailPositions>();
  for (const [dependentKey] of dependents) {
    const dependent = state.facts.get(dependentKey);
    if (dependent === undefined) continue;
    const details = collectRoutineTypeDetailPositions(
      state,
      dependent,
      context,
      limits
    );
    if (details === undefined) return false;
    if (dependent.kind === "function" || dependent.kind === "procedure") {
      routineTypeDetails.set(dependentKey, details);
    }
    if ((details.get(priorTargetKey)?.length ?? 0) > 0) {
      derivedFrontier.push(mutableFactTarget(dependent));
    }
  }
  for (let cursor = 0; cursor < derivedFrontier.length; cursor += 1) {
    const target = derivedFrontier[cursor];
    if (target === undefined) continue;
    const targetKey = selectorKey(target);
    if (derivedSelectors.has(targetKey)) continue;
    if (!prechargeCollectionWork(state, 1, 0, context, limits)) return false;
    derivedSelectors.add(targetKey);
    const selectorDependents = state.reverseReferences.get(targetKey) ??
      new Map<string, number>();
    const selectorEdgeCount =
      state.targetReferenceMultiplicity.get(targetKey) ?? 0;
    if (!prechargeCollectionWork(
      state,
      selectorDependents.size * 2 + selectorEdgeCount,
      selectorEdgeCount,
      context,
      limits
    )) {
      return false;
    }
    for (const [dependentKey] of selectorDependents) {
      affected.add(dependentKey);
      const dependent = state.facts.get(dependentKey);
      if (dependent !== undefined) {
        const dependentTarget = mutableFactTarget(dependent);
        if (state.reverseReferences.has(selectorKey(dependentTarget))) {
          derivedFrontier.push(dependentTarget);
        }
      }
    }
  }
  recordCollectionCopy(derivedFrontier.length + derivedSelectors.size);
  if (!prechargeCollectionCopy(
    state,
    affected.size + derivedSelectors.size * 2,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  if (!prechargeStagedRekeyWork(
    state,
    affected,
    (target) => sameTarget(target, prior) ||
      derivedSelectors.has(selectorKey(target)),
    (detail) => detail.resolution === "exact" &&
      detail.schema === prior.namespace[0] &&
      detail.type === prior.name,
    1 + derivedSelectors.size,
    context,
    limits
  )) {
    return false;
  }
  const staged = new Map<string, MutableFact>();
  const stagedType = cloneFact(fact);
  stagedType.identity.namespace = [...next.namespace];
  stagedType.identity.name = next.name;
  stagedType.dialectDetail = explicitRenameDetail(operation, prior);
  stagedType.attributes.definitionHash = acceptedEnumDefinitionHash(stagedType);
  withEvidence(stagedType, context.evidence, limits);
  staged.set(typeKey, stagedType);
  const queue: Array<{ prior: FactParent; next: FactParent }> = [];
  const queued = new Set<string>();
  const enqueue = (before: FactParent, after: FactParent): void => {
    const key = `${selectorKey(before)}\u0000${selectorKey(after)}`;
    if (selectorKey(before) === selectorKey(after) || queued.has(key)) return;
    queued.add(key);
    queue.push({ prior: before, next: after });
  };
  for (const [dependentKey] of dependents) {
    const original = state.facts.get(dependentKey);
    if (original === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    const dependent = staged.get(dependentKey) ?? cloneFact(original);
    const before = mutableFactTarget(dependent);
    if (
      !rewriteColumnTypeIdentity(dependent, prior, spelling) ||
      !rewriteRoutineTypeIdentity(
        dependent,
        spelling,
        routineTypeDetails.get(dependentKey)?.get(priorTargetKey) ?? []
      )
    ) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    dependent.references = dependent.references.map((reference) => ({
      ...reference,
      target: rewriteTarget(reference.target, prior, next)
    }));
    if (dependent.identity.parent !== undefined) {
      dependent.identity.parent = rewriteTarget(
        dependent.identity.parent,
        prior,
        next
      );
    }
    rewriteTypeDependencyDetails(dependent, prior, next);
    refreshDerivedIdentity(dependent);
    staged.set(dependentKey, dependent);
    const after = mutableFactTarget(dependent);
    if (state.reverseReferences.has(selectorKey(before))) {
      enqueue(before, after);
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const identity = queue[cursor];
    if (identity === undefined) continue;
    const identityTargetKey = selectorKey(identity.prior);
    const indexedIdentityDependents =
      state.reverseReferences.get(identityTargetKey) ??
        new Map<string, number>();
    if (!prechargeCollectionCopy(
      state,
      indexedIdentityDependents.size,
      true,
      state.targetReferenceMultiplicity.get(identityTargetKey) ?? 0,
      context,
      limits
    )) {
      return false;
    }
    const identityDependents = [...indexedIdentityDependents]
      .sort(([left], [right]) => compareCodePoints(left, right));
    recordCollectionCopy(identityDependents.length);
    for (const [dependentKey] of identityDependents) {
      const original = state.facts.get(dependentKey);
      if (original === undefined) {
        return failTypeRekeyUnknown(state, context, limits);
      }
      const dependent = staged.get(dependentKey) ?? cloneFact(original);
      const before = mutableFactTarget(dependent);
      dependent.references = dependent.references.map((reference) => ({
        ...reference,
        target: rewriteTarget(
          reference.target,
          identity.prior,
          identity.next
        )
      }));
      if (dependent.identity.parent !== undefined) {
        dependent.identity.parent = rewriteTarget(
          dependent.identity.parent,
          identity.prior,
          identity.next
        );
      }
      refreshDerivedIdentity(dependent);
      staged.set(dependentKey, dependent);
      const after = mutableFactTarget(dependent);
      if (state.reverseReferences.has(selectorKey(before))) {
        enqueue(before, after);
      }
    }
  }
  recordCollectionCopy(staged.size + queue.length + queued.size);
  if (!prechargeCollectionCopy(
    state,
    staged.size * 2,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  recordCollectionCopy(staged.size * 2);
  if (typeRekeyCollision(state, staged, context, limits)) return true;
  if (!prechargeCollectionCopy(
    state,
    staged.size,
    true,
    0,
    context,
    limits
  )) {
    return false;
  }
  const removalOrder = [...staged].sort(([left], [right]) =>
    compareCodePoints(left, right)
  );
  recordCollectionCopy(removalOrder.length);
  for (const [oldKey] of removalOrder) {
    const original = state.facts.get(oldKey);
    if (original === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    unindexFact(state, original);
    state.facts.delete(oldKey);
  }
  if (!prechargeCollectionCopy(
    state,
    staged.size,
    true,
    0,
    context,
    limits
  )) {
    return false;
  }
  const insertionOrder = [...staged.values()].sort((left, right) =>
    compareCodePoints(factKey(left), factKey(right))
  );
  recordCollectionCopy(insertionOrder.length);
  for (const fact of insertionOrder) {
    state.facts.set(factKey(fact), fact);
    indexFact(state, fact);
  }
  state.reverseReferences.delete(priorTargetKey);
  return true;
}

function schemaTargetRewrite(
  target: FactParent,
  priorSchema: FactParent,
  nextSchema: FactParent,
  priorName: string,
  nextName: string
): FactParent {
  if (sameTarget(target, priorSchema)) return structuredClone(nextSchema);
  return target.namespace[0] === priorName
    ? {
        ...target,
        namespace: [nextName, ...target.namespace.slice(1)]
      }
    : target;
}

function rewriteIndexedSchemaIdentity(
  state: MutableState,
  schema: MutableFact,
  operation: Extract<PostgresSourceOperation, { family: "schema" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (operation.renameTo === undefined) return true;
  const priorName = schema.identity.name;
  const nextName = operation.renameTo.value;
  const conflict = findExactTopLevel(state, "schema", [], nextName);
  if (conflict !== undefined && conflict !== schema) {
    degrade(state, ["source_intent.schemas"], "failed");
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_CREATE_CONFLICT",
        "error",
        "A schema identity rewrite conflicts with a proven accepted identity.",
        context.location
      )
    );
    return true;
  }
  const priorSchema: FactParent = {
    kind: "schema",
    namespace: [],
    name: priorName
  };
  const nextSchema: FactParent = {
    kind: "schema",
    namespace: [],
    name: nextName
  };
  const indexedTypeKeys = state.typeSchemaIdentities.get(priorName) ??
    new Set<string>();
  if (!prechargeCollectionCopy(
    state,
    indexedTypeKeys.size,
    true,
    0,
    context,
    limits
  )) {
    return false;
  }
  const typeKeys = [...indexedTypeKeys]
    .sort(compareCodePoints);
  recordCollectionCopy(typeKeys.length);
  for (const typeKey of typeKeys) {
    const type = state.facts.get(typeKey);
    if (type === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    if (!prechargeFactEnumWork(state, type, context, limits)) return false;
  }
  const containedFacts = state.schemaContainment.get(priorName) ??
    new Set<string>();
  if (!prechargeCollectionCopy(
    state,
    containedFacts.size + 1,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  const affected = new Set(containedFacts);
  affected.add(factKey(schema));
  recordCollectionCopy(affected.size);
  const derivedSelectors = new Set<string>();
  const derivedFrontier: FactParent[] = [];
  if (!prechargeCollectionCopy(
    state,
    containedFacts.size,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  for (const key of containedFacts) {
    const candidate = state.facts.get(key);
    if (candidate === undefined || candidate.identity.namespace[0] !== priorName ||
        !relationRowTypeKinds.includes(candidate.kind)) continue;
    const selected = mutableFactTarget(candidate);
    const dependents = state.reverseReferences.get(selectorKey(selected));
    if (dependents === undefined) continue;
    if (!prechargeCollectionCopy(state, dependents.size, false, 0, context, limits)) return false;
    for (const dependentKey of dependents.keys()) {
      const dependent = state.facts.get(dependentKey);
      if (dependent?.references.some((reference) => isTypeReference(reference) &&
          !reference.unresolvedNamespace && sameTarget(reference.target, selected))) {
        typeKeys.push(key);
        break;
      }
    }
  }
  const routineTypeDetails = new Map<string, RoutineTypeDetailPositions>();
  for (const typeKey of typeKeys) {
    const type = state.facts.get(typeKey);
    if (type === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    const priorType = mutableFactTarget(type);
    const priorTypeKey = selectorKey(priorType);
    const typeDependents = state.reverseReferences.get(priorTypeKey) ??
      new Map<string, number>();
    const typeEdgeCount =
      state.targetReferenceMultiplicity.get(priorTypeKey) ?? 0;
    if (!prechargeCollectionWork(
      state,
      typeDependents.size * 2 + typeEdgeCount,
      typeEdgeCount,
      context,
      limits
    )) {
      return false;
    }
    for (const [dependentKey] of typeDependents) {
      const dependent = state.facts.get(dependentKey);
      if (dependent === undefined) continue;
      if (
        (dependent.kind === "function" || dependent.kind === "procedure") &&
        !routineTypeDetails.has(dependentKey)
      ) {
        const details = collectRoutineTypeDetailPositions(
          state,
          dependent,
          context,
          limits
        );
        if (details === undefined) return false;
        routineTypeDetails.set(dependentKey, details);
      }
      if ((routineTypeDetails.get(dependentKey)
        ?.get(priorTypeKey)?.length ?? 0) > 0) {
        derivedFrontier.push(mutableFactTarget(dependent));
      }
    }
  }
  for (let cursor = 0; cursor < derivedFrontier.length; cursor += 1) {
    const target = derivedFrontier[cursor];
    if (target === undefined) continue;
    const targetKey = selectorKey(target);
    if (derivedSelectors.has(targetKey)) continue;
    if (!prechargeCollectionWork(state, 1, 0, context, limits)) return false;
    derivedSelectors.add(targetKey);
    const selectorDependents = state.reverseReferences.get(targetKey) ??
      new Map<string, number>();
    const selectorEdgeCount =
      state.targetReferenceMultiplicity.get(targetKey) ?? 0;
    if (!prechargeCollectionWork(
      state,
      selectorDependents.size * 2 + selectorEdgeCount,
      selectorEdgeCount,
      context,
      limits
    )) {
      return false;
    }
    for (const [dependentKey] of selectorDependents) {
      affected.add(dependentKey);
      const dependent = state.facts.get(dependentKey);
      if (dependent !== undefined) {
        const dependentTarget = mutableFactTarget(dependent);
        if (state.reverseReferences.has(selectorKey(dependentTarget))) {
          derivedFrontier.push(dependentTarget);
        }
      }
    }
  }
  recordCollectionCopy(derivedFrontier.length + derivedSelectors.size);
  if (!prechargeCollectionCopy(
    state,
    affected.size + derivedSelectors.size * 2,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  if (!prechargeStagedRekeyWork(
    state,
    affected,
    (target) => sameTarget(target, priorSchema) ||
      target.namespace[0] === priorName ||
      derivedSelectors.has(selectorKey(target)),
    (detail) => detail.resolution === "exact" &&
      detail.schema === priorName,
    1 + typeKeys.length + derivedSelectors.size,
    context,
    limits
  )) {
    return false;
  }
  if (!prechargeCollectionCopy(
    state,
    affected.size,
    true,
    0,
    context,
    limits
  )) {
    return false;
  }
  const staged = new Map<string, MutableFact>();
  const stagedKeys = [...affected].sort(compareCodePoints);
  recordCollectionCopy(stagedKeys.length);
  for (const key of stagedKeys) {
    const fact = state.facts.get(key);
    if (fact === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    staged.set(key, cloneFact(fact));
  }
  const spelling: TypeIdentitySpelling = {
    schema: canonicalSourceIdentifier(operation.renameTo)
  };
  const identityQueue: Array<{ prior: FactParent; next: FactParent }> = [];
  const queued = new Set<string>();
  const enqueue = (before: FactParent, after: FactParent): void => {
    const key = `${selectorKey(before)}\u0000${selectorKey(after)}`;
    if (selectorKey(before) === selectorKey(after) || queued.has(key)) return;
    queued.add(key);
    identityQueue.push({ prior: before, next: after });
  };
  for (const typeKey of typeKeys) {
    const originalType = state.facts.get(typeKey);
    const stagedType = staged.get(typeKey);
    if (originalType === undefined || stagedType === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    const priorType = mutableFactTarget(originalType);
    const nextType: FactParent = {
      ...priorType,
      namespace: [nextName, ...priorType.namespace.slice(1)]
    };
    stagedType.identity.namespace = [...nextType.namespace];
    const priorTypeKey = selectorKey(priorType);
    const typeDependents = state.reverseReferences.get(priorTypeKey) ??
      new Map<string, number>();
    if (!prechargeCollectionWork(
      state,
      typeDependents.size +
        (state.targetReferenceMultiplicity.get(priorTypeKey) ?? 0),
      state.targetReferenceMultiplicity.get(priorTypeKey) ?? 0,
      context,
      limits
    )) {
      return false;
    }
    for (const [dependentKey] of typeDependents) {
      const original = state.facts.get(dependentKey);
      const dependent = staged.get(dependentKey);
      if (original === undefined || dependent === undefined) {
        return failTypeRekeyUnknown(state, context, limits);
      }
      const before = mutableFactTarget(dependent);
      if (
        !rewriteColumnTypeIdentity(dependent, priorType, spelling) ||
        !rewriteRoutineTypeIdentity(
          dependent,
          spelling,
          routineTypeDetails.get(dependentKey)?.get(priorTypeKey) ?? []
        )
      ) {
        return failTypeRekeyUnknown(state, context, limits);
      }
      if (relationRowTypeKinds.includes(priorType.kind)) {
        rewriteRelationRowResultIdentity(dependent, priorType, spelling);
      }
      dependent.references = dependent.references.map((reference) => ({
        ...reference,
        target: reference.runtimeName ? reference.target : rewriteTarget(reference.target, priorType, nextType)
      }));
      if (dependent.identity.parent !== undefined) {
        dependent.identity.parent = rewriteTarget(
          dependent.identity.parent,
          priorType,
          nextType
        );
      }
      rewriteTypeDependencyDetails(dependent, priorType, nextType);
      refreshDerivedIdentity(dependent);
      enqueue(before, mutableFactTarget(dependent));
    }
  }
  for (let cursor = 0; cursor < identityQueue.length; cursor += 1) {
    const identity = identityQueue[cursor];
    if (identity === undefined) continue;
    const identityTargetKey = selectorKey(identity.prior);
    const identityDependents = state.reverseReferences.get(identityTargetKey) ??
      new Map<string, number>();
    const identityEdgeCount =
      state.targetReferenceMultiplicity.get(identityTargetKey) ?? 0;
    if (!prechargeCollectionWork(
      state,
      identityDependents.size + identityEdgeCount,
      identityEdgeCount,
      context,
      limits
    )) {
      return false;
    }
    for (const [dependentKey] of identityDependents) {
      const dependent = staged.get(dependentKey);
      if (dependent === undefined) {
        return failTypeRekeyUnknown(state, context, limits);
      }
      const before = mutableFactTarget(dependent);
      dependent.references = dependent.references.map((reference) => ({
        ...reference,
        target: rewriteTarget(
          reference.target,
          identity.prior,
          identity.next
        )
      }));
      if (dependent.identity.parent !== undefined) {
        dependent.identity.parent = rewriteTarget(
          dependent.identity.parent,
          identity.prior,
          identity.next
        );
      }
      refreshDerivedIdentity(dependent);
      enqueue(before, mutableFactTarget(dependent));
    }
  }
  recordCollectionCopy(staged.size + identityQueue.length + queued.size);
  for (const [key, fact] of staged) {
    if (key === factKey(schema)) {
      fact.identity.name = nextName;
      fact.dialectDetail = explicitRenameDetail(operation, priorSchema);
      withEvidence(fact, context.evidence, limits);
    }
    if (fact.identity.namespace[0] === priorName) {
      fact.identity.namespace[0] = nextName;
    }
    if (fact.identity.parent !== undefined) {
      fact.identity.parent = schemaTargetRewrite(
        fact.identity.parent,
        priorSchema,
        nextSchema,
        priorName,
        nextName
      );
    }
    fact.references = fact.references.map((reference) => ({
      ...reference,
      target: schemaTargetRewrite(
        reference.target,
        priorSchema,
        nextSchema,
        priorName,
        nextName
      )
    }));
    if (fact.attributes.tableSchema === priorName) {
      fact.attributes.tableSchema = nextName;
    }
    if (fact.attributes.schema === priorName) {
      fact.attributes.schema = nextName;
    }
    if (fact.kind === "type") {
      fact.attributes.definitionHash = acceptedEnumDefinitionHash(fact);
    }
    refreshDerivedIdentity(fact);
  }
  if (!prechargeCollectionCopy(
    state,
    staged.size * 2,
    false,
    0,
    context,
    limits
  )) {
    return false;
  }
  recordCollectionCopy(staged.size * 2);
  if (typeRekeyCollision(state, staged, context, limits)) return true;
  if (!prechargeCollectionCopy(
    state,
    staged.size,
    true,
    0,
    context,
    limits
  )) {
    return false;
  }
  const removalOrder = [...staged.keys()].sort(compareCodePoints);
  recordCollectionCopy(removalOrder.length);
  const relocatedIndexes: Array<{ before: MutableFact; after: MutableFact }> = [];
  for (const key of removalOrder) {
    const original = state.facts.get(key);
    if (original === undefined) {
      return failTypeRekeyUnknown(state, context, limits);
    }
    const replacement = staged.get(key);
    if (original.kind === "index" && replacement !== undefined &&
        original.identity.namespace[0] !== replacement.identity.namespace[0]) {
      relocatedIndexes.push({ before: original, after: replacement });
    }
    unindexFact(state, original);
    state.facts.delete(key);
  }
  if (!prechargeCollectionCopy(
    state,
    staged.size,
    true,
    0,
    context,
    limits
  )) {
    return false;
  }
  const insertionOrder = [...staged.values()].sort((left, right) =>
    compareCodePoints(factKey(left), factKey(right))
  );
  recordCollectionCopy(insertionOrder.length);
  for (const fact of insertionOrder) {
    state.facts.set(factKey(fact), fact);
    indexFact(state, fact);
  }
  for (const { before, after } of relocatedIndexes) {
    recordIndexTransition(state, before, "drop", operation, context, limits);
    recordIndexTransition(state, after, "create", operation, context, limits);
  }
  return true;
}

const CASCADE_FACT_KINDS = new Set([
  "column",
  "constraint",
  "default_privilege",
  "function",
  "grant",
  "index",
  "materialized_view",
  "ownership",
  "policy",
  "relation_frontier",
  "routine_frontier",
  "table",
  "trigger",
  "type",
  "view"
]);

interface TypeDependencyAdmission {
  recordCandidateUnits: number;
}

function failTypeDependencyAdmission(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits,
  scope: "statement" | "reduction",
  subjects: readonly CoverageSubject[]
): false {
  if (scope === "reduction") {
    state.truncated = true;
    degrade(state, COVERAGE_SUBJECTS, "failed");
  } else {
    degrade(state, subjects, "failed");
  }
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_TYPE_DEPENDENCY_BUDGET_EXCEEDED",
      "error",
      "PostgreSQL type dependency work exceeds a fixed reduction bound.",
      context.location
    )
  );
  return false;
}

function admitTypeDependencyWork(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits,
  subjects: readonly CoverageSubject[]
): boolean {
  if (state.work.typeDependencyUnits >=
    MAX_POSTGRES_TYPE_DEPENDENCY_UNITS_PER_REDUCTION) {
    return failTypeDependencyAdmission(
      state,
      context,
      limits,
      "reduction",
      subjects
    );
  }
  state.work.typeDependencyUnits += 1;
  return true;
}

function admitTypeDependencyRecordCandidate(
  state: MutableState,
  admission: TypeDependencyAdmission,
  context: OperationContext,
  limits: ValidatedLimits,
  subjects: readonly CoverageSubject[]
): boolean {
  if (!admitTypeDependencyWork(state, context, limits, subjects)) return false;
  admission.recordCandidateUnits += 1;
  if (admission.recordCandidateUnits >
    MAX_POSTGRES_TYPE_DEPENDENCY_UNITS_PER_OPERATION) {
    return failTypeDependencyAdmission(
      state,
      context,
      limits,
      "statement",
      subjects
    );
  }
  return true;
}

function failCascadeAdmission(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits
): false {
  state.truncated = true;
  degrade(state, COVERAGE_SUBJECTS, "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_TYPE_CASCADE_BUDGET_EXCEEDED",
      "error",
      "PostgreSQL type cascade work exceeds a fixed reduction bound.",
      context.location
    )
  );
  return false;
}

function admitCascadeTransition(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (!admitTypeDependencyWork(
    state,
    context,
    limits,
    ["source_intent.type_dependencies", "source_intent.types"]
  )) {
    return false;
  }
  if (state.work.cascadeTransitions >=
    MAX_POSTGRES_TYPE_CASCADE_TRANSITIONS_PER_REDUCTION) {
    return failCascadeAdmission(state, context, limits);
  }
  state.work.cascadeTransitions += 1;
  return true;
}

function admitCascadeIdentity(
  state: MutableState,
  identity: string,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const admitted = admitCascadeIdentitySet(state.cascadeIdentities, identity);
  if (admitted === "exhausted") {
    return failCascadeAdmission(state, context, limits);
  }
  incrementTestMetric(
    admitted === "admitted"
      ? "cascadeIdentityAdmitted"
      : "cascadeIdentityDuplicates"
  );
  return true;
}

function admitCascadeIdentitySet(
  identities: Set<string>,
  identity: string
): "admitted" | "duplicate" | "exhausted" {
  if (identities.has(identity)) return "duplicate";
  if (identities.size >= MAX_POSTGRES_TYPE_CASCADE_IDENTITIES_PER_REDUCTION) {
    return "exhausted";
  }
  identities.add(identity);
  return "admitted";
}

if (internalReducerTestHook !== undefined) {
  internalReducerTestHook.exerciseTypeDetailAdmission = (
    priorDependencyUnits,
    detailCount
  ) => {
    if (
      !Number.isSafeInteger(priorDependencyUnits) ||
      !Number.isSafeInteger(detailCount) ||
      priorDependencyUnits < 0 || detailCount < 0 || detailCount > 1_024
    ) {
      throw new Error("Invalid internal type-detail admission probe.");
    }
    const ledger: CollectionWorkLedger = {
      typeDependencyUnits: priorDependencyUnits,
      cascadeTransitions: 0
    };
    const result = chargeCollectionLedger(
      ledger,
      typeDetailDiscoveryWork(detailCount),
      0
    );
    return {
      admitted: result === "admitted",
      allocations: result === "admitted" && detailCount > 0 ? 1 : 0,
      dependencyUnits: ledger.typeDependencyUnits
    };
  };
  internalReducerTestHook.exerciseCollectionAdmission = (
    priorDependencyUnits,
    entryCount,
    sorted,
    edgeEncounters,
    attempts
  ) => {
    if (
      !Number.isSafeInteger(priorDependencyUnits) ||
      !Number.isSafeInteger(entryCount) ||
      !Number.isSafeInteger(edgeEncounters) ||
      !Number.isSafeInteger(attempts) ||
      priorDependencyUnits < 0 || entryCount < 0 || edgeEncounters < 0 ||
      attempts < 0 || attempts > 2
    ) {
      throw new Error("Invalid internal collection-admission probe.");
    }
    const ledger: CollectionWorkLedger = {
      typeDependencyUnits: priorDependencyUnits,
      cascadeTransitions: 0
    };
    let admitted = 0;
    let rejected = 0;
    let copies = 0;
    const dependencyUnits = entryCount + edgeEncounters +
      (sorted ? codePointSortWork(entryCount) : 0);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = chargeCollectionLedger(
        ledger,
        dependencyUnits,
        edgeEncounters
      );
      if (result === "admitted") {
        admitted += 1;
        copies += entryCount;
      } else {
        rejected += 1;
      }
    }
    return {
      admitted,
      rejected,
      copies,
      dependencyUnits: ledger.typeDependencyUnits,
      cascadeTransitions: ledger.cascadeTransitions
    };
  };
  internalReducerTestHook.exerciseCascadeIdentityAdmission =
    (uniqueAttempts) => {
      if (
        !Number.isSafeInteger(uniqueAttempts) ||
        uniqueAttempts < 0 || uniqueAttempts > 10_001
      ) {
        throw new Error("Invalid internal cascade-admission probe.");
      }
      const identities = new Set<string>();
      let admitted = 0;
      let enqueued = 0;
      let encounters = 0;
      let duplicateEncounters = 0;
      let exhausted = false;
      const encounter = (identity: string): void => {
        encounters += 1;
        const result = admitCascadeIdentitySet(identities, identity);
        if (result === "admitted") {
          admitted += 1;
          enqueued += 1;
        } else if (result === "duplicate") {
          duplicateEncounters += 1;
        } else {
          exhausted = true;
        }
      };
      for (let index = 0; index < uniqueAttempts; index += 1) {
        encounter(`generated-cascade-identity-${index}`);
      }
      if (uniqueAttempts > 0) encounter("generated-cascade-identity-0");
      return {
        admitted,
        duplicateEncounters,
        enqueued,
        exhausted,
        encounters,
        retained: identities.size
      };
    };
}

function applyTypeDropGroup(
  state: MutableState,
  operations: readonly PostgresTypeSourceOperation[],
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const admission: TypeDependencyAdmission = { recordCandidateUnits: 0 };
  const subjects: readonly CoverageSubject[] = [
    "source_intent.type_dependencies",
    "source_intent.types"
  ];
  const targets = new Map<string, MutableFact>();
  for (const operation of operations) {
    if (
      !admitTypeDependencyRecordCandidate(
        state,
        admission,
        context,
        limits,
        subjects
      ) ||
      !admitCascadeTransition(state, context, limits)
    ) {
      return false;
    }
    const selected = typeFactForQualified(
      state,
      operation.object,
      context,
      limits
    );
    if (selected === undefined) continue;
    if (selected.fact === undefined) {
      if (operation.condition === "if_exists") continue;
      degrade(state, [
        "source_intent.enum_labels",
        "source_intent.types"
      ], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_MISSING_IDENTITY",
          "error",
          "A type drop targets an identity not proven by accepted source state.",
          context.location
        )
      );
      return false;
    }
    const key = factKey(selected.fact);
    targets.set(key, selected.fact);
  }
  const cascade = operations.some((operation) => operation.cascade === true);
  if (targets.size > 0 && state.unresolvedTypeDependencies.size > 0) {
    state.truncated = true;
    degrade(state, COVERAGE_SUBJECTS, "failed");
    addDiagnostic(
      state,
      limits,
      diagnostic(
        cascade
          ? "POSTGRES_SOURCE_TYPE_CASCADE_INCOMPLETE"
          : "POSTGRES_SOURCE_TYPE_DEPENDENCY_INCOMPLETE",
        "error",
        "A PostgreSQL type drop has an unresolved dependency blast radius.",
        context.location
      )
    );
    return false;
  }
  if (!cascade) {
    if (!prechargeCollectionCopy(
      state,
      targets.size,
      true,
      0,
      context,
      limits,
      subjects
    )) {
      return false;
    }
    const restrictedTargets = [...targets].sort(([left], [right]) =>
      compareCodePoints(left, right));
    recordCollectionCopy(restrictedTargets.length);
    for (const [, target] of restrictedTargets) {
      const targetKey = selectorKeyForFact(target);
      const indexedDependents = state.reverseReferences.get(targetKey) ??
        new Map<string, number>();
      if (!prechargeCollectionCopy(
        state,
        indexedDependents.size,
        true,
        state.targetReferenceMultiplicity.get(targetKey) ?? 0,
        context,
        limits,
        subjects
      )) {
        return false;
      }
      const dependents = [...indexedDependents]
        .sort(([left], [right]) => compareCodePoints(left, right));
      recordCollectionCopy(dependents.length);
      for (const [key] of dependents) {
        if (
          !admitTypeDependencyRecordCandidate(
            state,
            admission,
            context,
            limits,
            subjects
          ) ||
          !admitCascadeTransition(state, context, limits)
        ) {
          return false;
        }
        const dependent = state.facts.get(key);
        if (dependent !== undefined &&
          !["grant", "ownership"].includes(dependent.kind)) {
          degrade(state, ["source_intent.types"], "failed");
          addDiagnostic(
            state,
            limits,
            diagnostic(
              "POSTGRES_SOURCE_TYPE_DEPENDENCY_RESTRICTED",
              "error",
              "A type drop is restricted by a proven exact dependency.",
              context.location
            )
          );
          return false;
        }
      }
    }
  }
  const scheduled = new Map<string, MutableFact>();
  const queue: string[] = [];
  const visitedTargets = new Set<string>();
  if (!prechargeCollectionCopy(
    state,
    targets.size,
    true,
    0,
    context,
    limits,
    subjects
  )) {
    return false;
  }
  const initialTargets = [...targets].sort(([left], [right]) =>
    compareCodePoints(left, right));
  recordCollectionCopy(initialTargets.length);
  if (!prechargeCollectionWork(
    state,
    targets.size * 2,
    0,
    context,
    limits,
    subjects
  )) {
    return false;
  }
  for (const [key, target] of initialTargets) {
    if (
      !admitCascadeTransition(state, context, limits) ||
      !admitCascadeIdentity(state, key, context, limits)
    ) {
      return false;
    }
    scheduled.set(key, target);
    queue.push(selectorKeyForFact(target));
  }
  let cursor = 0;
  while (cursor < queue.length) {
    const target = queue[cursor];
    cursor += 1;
    if (!admitTypeDependencyWork(state, context, limits, subjects)) {
      return false;
    }
    if (target === undefined || visitedTargets.has(target)) continue;
    if (!prechargeCollectionWork(state, 1, 0, context, limits, subjects)) {
      return false;
    }
    visitedTargets.add(target);
    const indexedDependents = state.reverseReferences.get(target) ??
      new Map<string, number>();
    if (!prechargeCollectionCopy(
      state,
      indexedDependents.size,
      true,
      state.targetReferenceMultiplicity.get(target) ?? 0,
      context,
      limits,
      subjects
    )) {
      return false;
    }
    const dependents = [...indexedDependents]
      .sort(([left], [right]) => compareCodePoints(left, right));
    recordCollectionCopy(dependents.length);
    for (const [dependentKey] of dependents) {
      if (
        !admitTypeDependencyRecordCandidate(
          state,
          admission,
          context,
          limits,
          subjects
        ) ||
        !admitCascadeTransition(state, context, limits)
      ) {
        return false;
      }
      const dependent = state.facts.get(dependentKey);
      if (dependent === undefined || !CASCADE_FACT_KINDS.has(dependent.kind)) {
        state.truncated = true;
        degrade(state, COVERAGE_SUBJECTS, "failed");
        addDiagnostic(
          state,
          limits,
          diagnostic(
            "POSTGRES_SOURCE_TYPE_CASCADE_INCOMPLETE",
            "error",
            "A PostgreSQL type cascade has an unmodeled dependency class.",
            context.location
          )
        );
        return false;
      }
      if (!cascade && !["grant", "ownership"].includes(dependent.kind)) {
        continue;
      }
      if (!admitCascadeTransition(state, context, limits)) {
        return false;
      }
      if (scheduled.has(dependentKey)) {
        continue;
      }
      if (!admitCascadeIdentity(
        state,
        dependentKey,
        context,
        limits
      )) {
        return false;
      }
      if (!prechargeCollectionWork(
        state,
        2,
        0,
        context,
        limits,
        subjects
      )) {
        return false;
      }
      scheduled.set(dependentKey, dependent);
      queue.push(selectorKeyForFact(dependent));
    }
  }
  if (!prechargeCollectionCopy(
    state,
    scheduled.size,
    true,
    0,
    context,
    limits,
    subjects
  )) {
    return false;
  }
  const deletionOrder = [...scheduled].sort(([left], [right]) =>
    compareCodePoints(right, left));
  recordCollectionCopy(deletionOrder.length);
  for (const [key] of deletionOrder) {
    const indexedReferences = state.forwardReferences.get(key) ??
      new Map<string, number>();
    const referenceMultiplicity =
      state.factReferenceMultiplicity.get(key) ?? 0;
    if (!prechargeCollectionWork(
      state,
      indexedReferences.size + referenceMultiplicity,
      referenceMultiplicity,
      context,
      limits,
      subjects
    )) {
      return false;
    }
    if (!admitCascadeTransition(state, context, limits)) {
      return false;
    }
  }
  for (const [key, fact] of deletionOrder) {
    if (state.facts.has(key)) {
      deleteFact(state, fact);
    }
  }
  return true;
}

function applyType(
  state: MutableState,
  operation: PostgresTypeSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (operation.action === "drop") {
    return applyTypeDropGroup(state, [operation], context, limits);
  }
  const selected = typeFactForQualified(
    state,
    operation.object,
    context,
    limits
  );
  if (selected === undefined) return true;
  const existing = selected.fact;
  if (operation.action === "create") {
    const labels = operation.labels ?? [];
    const lineage = existing === undefined
      ? sha256(`${ENUM_DEFINITION_IDENTITY_DOMAIN}\u0000${canonicalDatabaseJson({
          ordinal: state.operationCount,
          serial: state.lineageSerial++,
          statementFingerprint: operation.statementFingerprint
        })}`)
      : enumLineage(existing) ?? selectorKeyForFact(existing);
    if (!chargeLineageAttempts(
      state,
      lineage,
      labels.length,
      context,
      limits
    )) {
      return true;
    }
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.types",
      context,
      limits
    )) {
      if (existing !== undefined && operation.condition !== "if_not_exists") {
        degrade(state, ["source_intent.enum_labels"], "failed");
      }
      return true;
    }
    if (new Set(labels.map((label) => label.hash)).size !== labels.length) {
      degrade(state, [
        "source_intent.enum_labels",
        "source_intent.types"
      ], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_ENUM_LABEL_CONFLICT",
          "error",
          "A PostgreSQL enum definition contains duplicate accepted labels.",
          context.location
        )
      );
      return true;
    }
    if (!prechargeRetainedEnumWork(state, labels, context, limits)) {
      return false;
    }
    degrade(state, ["source_intent.ownership"]);
    const fact: MutableFact = {
      kind: "type",
      identity: {
        namespace: [selected.resolved.schema],
        name: selected.resolved.name
      },
      attributes: {
        creationOrdinal: state.operationCount,
        definitionIdentity: lineage,
        labelCount: labels.length,
        labels: labels.map((label) => ({
          decodedByteLength: label.decodedByteLength,
          hash: label.hash,
          order: label.order
        })),
        ownerKnown: false,
        subtype: "enum"
      },
      references: [],
      evidence: [context.evidence]
    };
    fact.attributes.definitionHash = acceptedEnumDefinitionHash(fact);
    return putFact(state, limits, fact);
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.types",
    context,
    limits
  )) {
    if (["add_value", "rename_value"].includes(operation.action)) {
      degrade(state, ["source_intent.enum_labels"], "failed");
    }
    return true;
  }
  if (operation.action === "add_value" && operation.label !== undefined) {
    const lineage = enumLineage(existing) ?? selectorKeyForFact(existing);
    if (!chargeLineageAttempts(state, lineage, 1, context, limits)) {
      return true;
    }
    const membership = state.enumLabelMembership.get(factKey(existing)) ??
      new Map();
    if (membership.has(operation.label.hash)) {
      if (operation.condition !== "if_not_exists") {
        degrade(state, ["source_intent.enum_labels"], "failed");
        addDiagnostic(
          state,
          limits,
          diagnostic(
            "POSTGRES_SOURCE_ENUM_LABEL_CONFLICT",
            "error",
            "A PostgreSQL enum transition conflicts with an accepted label.",
            context.location
          )
        );
      }
      return true;
    }
    if (membership.size >= MAX_POSTGRES_ENUM_LABELS_PER_TYPE) {
      degrade(state, ["source_intent.enum_labels"], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_ENUM_LABEL_COUNT_EXCEEDED",
          "error",
          "PostgreSQL enum accepted state exceeds the modeled label limit.",
          context.location
        )
      );
      return true;
    }
    let insertion = membership.size;
    if (operation.placement !== undefined) {
      const neighbor = membership.get(operation.placement.neighbor.hash);
      if (neighbor === undefined) {
        degrade(state, ["source_intent.enum_labels"], "failed");
        addDiagnostic(
          state,
          limits,
          diagnostic(
            "POSTGRES_SOURCE_ENUM_LABEL_MISSING",
            "error",
            "A PostgreSQL enum placement target is not accepted state.",
            context.location
          )
        );
        return true;
      }
      insertion = operation.placement.relation === "before"
        ? neighbor
        : neighbor + 1;
    }
    if (!prechargeFactEnumWork(state, existing, context, limits, {
      append: operation.label
    })) {
      return false;
    }
    const labels = retainedEnumLabelValues(existing);
    if (labels === undefined) {
      state.truncated = true;
      return false;
    }
    labels.splice(insertion, 0, operation.label);
    setEnumLabels(state, existing, labels);
    withEvidence(existing, context.evidence, limits);
    return true;
  }
  if (
    operation.action === "rename_value" &&
    operation.oldLabel !== undefined &&
    operation.newLabel !== undefined
  ) {
    const membership = state.enumLabelMembership.get(factKey(existing)) ??
      new Map();
    const oldIndex = membership.get(operation.oldLabel.hash);
    if (oldIndex === undefined || membership.has(operation.newLabel.hash)) {
      degrade(state, ["source_intent.enum_labels"], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_ENUM_LABEL_CONFLICT",
          "error",
          "A PostgreSQL enum rename does not match accepted label state.",
          context.location
        )
      );
      return true;
    }
    if (!prechargeFactEnumWork(state, existing, context, limits, {
      replacement: { index: oldIndex, label: operation.newLabel }
    })) {
      return false;
    }
    const labels = retainedEnumLabelValues(existing);
    if (labels === undefined) {
      state.truncated = true;
      return false;
    }
    const next = labels.map((label, index) => index === oldIndex
      ? {
          decodedByteLength: operation.newLabel?.decodedByteLength ?? 0,
          hash: operation.newLabel?.hash ?? ""
        }
      : {
          decodedByteLength: label.decodedByteLength,
          hash: label.hash
        });
    setEnumLabels(state, existing, next);
    withEvidence(existing, context.evidence, limits);
    return true;
  }
  if (operation.action === "rename" && operation.renameTo !== undefined) {
    return rewriteIndexedTypeIdentity(
      state,
      existing,
      typeTarget(selected.resolved.schema, operation.renameTo.value),
      operation,
      context,
      limits
    );
  }
  if (operation.action === "set_schema" && operation.schema !== undefined) {
    if (findExactTopLevel(
      state,
      "schema",
      [],
      operation.schema.value
    ) === undefined) {
      degrade(state, ["source_intent.types"], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_MISSING_IDENTITY",
          "error",
          "A type schema transition targets an unproven schema identity.",
          context.location
        )
      );
      return true;
    }
    return rewriteIndexedTypeIdentity(
      state,
      existing,
      typeTarget(operation.schema.value, selected.resolved.name),
      operation,
      context,
      limits
    );
  }
  return true;
}

interface SchemaDropPlan {
  readonly deletionOrder: readonly (readonly [string, MutableFact])[];
}

function failSchemaCascadeUnknown(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits
): undefined {
  state.truncated = true;
  degrade(state, COVERAGE_SUBJECTS, "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_TYPE_CASCADE_INCOMPLETE",
      "error",
      "A PostgreSQL schema cascade has an unresolved dependency blast radius.",
      context.location
    )
  );
  return undefined;
}

function rejectRestrictedSchemaDrop(
  state: MutableState,
  context: OperationContext,
  limits: ValidatedLimits
): undefined {
  degrade(state, ["source_intent.schemas"], "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_SCHEMA_NOT_EMPTY",
      "error",
      "A schema drop targets proven contained objects without CASCADE.",
      context.location
    )
  );
  return undefined;
}

function schemaCascadeRemovalWork(
  state: MutableState,
  key: string,
  fact: MutableFact
): number {
  const logicalReferences = state.factReferenceMultiplicity.get(key) ?? 0;
  const forwardEntries = state.forwardReferences.get(key)?.size ?? 0;
  const containmentEntries =
    state.factSchemaContainmentMultiplicity.get(key) ?? 0;
  const enumEntries = fact.kind === "type"
    ? state.enumLabelMembership.get(key)?.size ?? 0
    : 0;
  return 2 + forwardEntries + logicalReferences * 3 +
    containmentEntries + enumEntries +
    Number(state.unresolvedTypeDependencies.has(key));
}

function isExplicitSchemaContainedFact(
  fact: MutableFact,
  schemaNameValue: string
): boolean {
  return fact.identity.namespace[0] === schemaNameValue;
}

function isImplicitSchemaDefaultPrivilege(
  fact: MutableFact,
  schemaNameValue: string
): boolean {
  if (
    fact.kind !== "default_privilege" ||
    fact.identity.namespace.length !== 0 ||
    fact.attributes.schema !== schemaNameValue
  ) {
    return false;
  }
  const forRole = fact.attributes.forRole;
  const targetKind = fact.attributes.targetKind;
  const grantee = fact.attributes.grantee;
  if (
    (typeof forRole !== "string" && forRole !== null) ||
    typeof targetKind !== "string" ||
    typeof grantee !== "string"
  ) {
    return false;
  }
  return fact.identity.name === canonicalDatabaseJson([
    forRole,
    schemaNameValue,
    targetKind,
    grantee
  ]);
}

function columnDropDependents(
  state: MutableState,
  column: MutableFact,
  scheduled: (fact: MutableFact) => boolean,
  context: OperationContext,
  limits: ValidatedLimits,
  subjects: readonly CoverageSubject[]
): { readonly known: Set<MutableFact>; readonly uncertain: Set<MutableFact> } | undefined {
  const known = new Set<MutableFact>();
  const uncertain = new Set<MutableFact>();
  const owner = column.kind === "column" ? column.identity.parent : undefined;
  const schema = owner?.namespace[0];
  if (owner === undefined || schema === undefined) return { known, uncertain };
  const ownerFact = findExactTopLevel(state, owner.kind, owner.namespace, owner.name, owner.signature);
  if (ownerFact !== undefined && scheduled(ownerFact)) return { known, uncertain };
  const columnDependents = state.reverseReferences.get(columnSelectorKey(schema, owner.name, column.identity.name));
  const tableDependents = state.reverseReferences.get(selectorKey(owner));
  if (!prechargeCollectionCopy(state, (columnDependents?.size ?? 0) + (tableDependents?.size ?? 0),
      false, 0, context, limits, subjects)) return undefined;
  for (const key of columnDependents?.keys() ?? []) {
    const dependent = state.facts.get(key);
    if (dependent === undefined || scheduled(dependent)) continue;
    if (dependent.attributes.columnDependencies === "partial") uncertain.add(dependent);
    else known.add(dependent);
  }
  for (const key of tableDependents?.keys() ?? []) {
    const dependent = state.facts.get(key);
    if (dependent === undefined || scheduled(dependent) || known.has(dependent)) continue;
    if (dependent.kind === "view" || dependent.kind === "materialized_view") {
      uncertain.add(dependent);
      continue;
    }
    if (dependent.identity.parent === undefined || !sameTarget(dependent.identity.parent, owner)) continue;
    if (["constraint", "index", "trigger"].includes(dependent.kind) &&
        Array.isArray(dependent.attributes.columns) && dependent.attributes.columns.includes(column.identity.name) &&
        (dependent.kind !== "constraint" || dependent.attributes.columnDependencies !== "partial")) {
      known.add(dependent);
    } else if (dependent.attributes.columnDependencies === "partial" ||
        (dependent.kind === "column" && dependent.attributes.generatedExpressionHash !== undefined)) {
      uncertain.add(dependent);
    }
  }
  return { known, uncertain };
}

function reportUncertainRelationDrop(
  state: MutableState,
  subjects: readonly CoverageSubject[],
  context: OperationContext,
  limits: ValidatedLimits
): void {
  degrade(state, subjects);
  addDiagnostic(state, limits, diagnostic(
    "POSTGRES_SOURCE_RELATION_DROP_DEPENDENCY_UNCERTAIN",
    "error",
    "The relation drop has an external dependency whose namespace or column binding could not be determined.",
    context.location
  ));
}

function planSchemaDrop(
  state: MutableState,
  schema: MutableFact | undefined,
  schemaNameValue: string,
  cascade: boolean,
  context: OperationContext,
  limits: ValidatedLimits
): SchemaDropPlan | undefined {
  const testHook = reducerTestHook();
  const primedDependencyUnits = testHook?.primeSchemaDropDependencyUnits;
  if (
    primedDependencyUnits !== undefined &&
    Number.isSafeInteger(primedDependencyUnits) &&
    primedDependencyUnits >= state.work.typeDependencyUnits &&
    primedDependencyUnits <= MAX_POSTGRES_TYPE_DEPENDENCY_UNITS_PER_REDUCTION
  ) {
    state.work.typeDependencyUnits = primedDependencyUnits;
    delete testHook?.primeSchemaDropDependencyUnits;
  }
  const subjects: readonly CoverageSubject[] = [
    "source_intent.schemas",
    "source_intent.type_dependencies",
    "source_intent.types"
  ];
  const indexedContainment = state.schemaContainment.get(schemaNameValue) ??
    new Set<string>();
  if (!prechargeCollectionCopy(
    state,
    indexedContainment.size,
    true,
    0,
    context,
    limits,
    subjects
  )) {
    return undefined;
  }
  const containmentKeys = [...indexedContainment].sort(compareCodePoints);
  recordCollectionCopy(containmentKeys.length);
  incrementTestMetric("schemaCascadePlanCopies", containmentKeys.length);
  const schemaKey = schema === undefined ? undefined : factKey(schema);
  if (!prechargeCollectionWork(
    state,
    containmentKeys.length,
    0,
    context,
    limits,
    subjects
  )) {
    return undefined;
  }
  let explicitContained = 0;
  let implicitDefaultPrivileges = 0;
  for (const key of containmentKeys) {
    const fact = state.facts.get(key);
    if (fact === undefined) {
      return failSchemaCascadeUnknown(state, context, limits);
    }
    if (
      key !== schemaKey &&
      isExplicitSchemaContainedFact(fact, schemaNameValue)
    ) {
      explicitContained += 1;
    } else if (isImplicitSchemaDefaultPrivilege(fact, schemaNameValue)) {
      implicitDefaultPrivileges += 1;
    }
  }
  if (!cascade && explicitContained > 0) {
    return rejectRestrictedSchemaDrop(state, context, limits);
  }
  if (
    cascade &&
    (state.typeSchemaIdentities.get(schemaNameValue)?.size ?? 0) > 0 &&
    state.unresolvedTypeDependencies.size > 0
  ) {
    return failSchemaCascadeUnknown(state, context, limits);
  }
  const maximumSeeds = 1 + implicitDefaultPrivileges +
    (cascade ? explicitContained : 0);
  if (!prechargeCollectionWork(
    state,
    containmentKeys.length + maximumSeeds * 2 +
      codePointSortWork(maximumSeeds),
    0,
    context,
    limits,
    subjects
  )) {
    return undefined;
  }
  const seedKeys = new Set<string>(schemaKey === undefined ? [] : [schemaKey]);
  for (const key of containmentKeys) {
    const fact = state.facts.get(key);
    if (fact === undefined) {
      return failSchemaCascadeUnknown(state, context, limits);
    }
    if (
      (cascade && isExplicitSchemaContainedFact(fact, schemaNameValue)) ||
      isImplicitSchemaDefaultPrivilege(fact, schemaNameValue)
    ) {
      seedKeys.add(key);
    }
  }
  const orderedSeeds = [...seedKeys].sort(compareCodePoints);
  recordCollectionCopy(seedKeys.size + orderedSeeds.length);
  incrementTestMetric(
    "schemaCascadePlanCopies",
    seedKeys.size + orderedSeeds.length
  );
  const scheduled = new Map<string, MutableFact>();
  const frontier: MutableFact[] = [];
  const uncertain = new Set<MutableFact>();
  const schedule = (key: string, fact: MutableFact): boolean => {
    if (scheduled.has(key)) {
      incrementTestMetric("schemaCascadeDuplicateEncounters");
      return true;
    }
    if (!prechargeCollectionWork(
      state,
      schemaCascadeRemovalWork(state, key, fact) + 2,
      1,
      context,
      limits,
      subjects
    )) {
      return false;
    }
    if (!admitCascadeIdentity(state, key, context, limits)) return false;
    scheduled.set(key, fact);
    frontier.push(fact);
    return true;
  };
  for (const key of orderedSeeds) {
    const fact = state.facts.get(key);
    if (fact === undefined) {
      return failSchemaCascadeUnknown(state, context, limits);
    }
    if (!schedule(key, fact)) return undefined;
  }
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    const current = frontier[cursor];
    if (current === undefined) continue;
    const target = selectorKeyForFact(current);
    const indexedDependents = state.reverseReferences.get(target) ??
      new Map<string, number>();
    if (!prechargeCollectionCopy(
      state,
      indexedDependents.size,
      true,
      state.targetReferenceMultiplicity.get(target) ?? 0,
      context,
      limits,
      subjects
    )) {
      return undefined;
    }
    const dependents = [...indexedDependents]
      .sort(([left], [right]) => compareCodePoints(left, right));
    recordCollectionCopy(dependents.length);
    incrementTestMetric("schemaCascadePlanCopies", dependents.length);
    for (const [dependentKey] of dependents) {
      if (!admitCascadeTransition(state, context, limits)) return undefined;
      const dependent = state.facts.get(dependentKey);
      if (dependent === undefined) {
        return failSchemaCascadeUnknown(state, context, limits);
      }
      const references = dependent.references.filter((reference) => selectorKey(reference.target) === target);
      if (references.length > 0 && references.every((reference) => reference.runtimeName || reference.unresolvedNamespace)) {
        if (references.some((reference) => !reference.runtimeName && reference.unresolvedNamespace)) uncertain.add(dependent);
        continue;
      }
      if (
        !cascade &&
        !["grant", "ownership"].includes(dependent.kind)
      ) {
        return rejectRestrictedSchemaDrop(state, context, limits);
      }
      if (!schedule(dependentKey, dependent)) return undefined;
    }
    if (current.kind === "column") {
      const dependents = columnDropDependents(state, current, fact => scheduled.has(factKey(fact)), context, limits, subjects);
      if (dependents === undefined) return undefined;
      for (const known of dependents.known) if (!schedule(factKey(known), known)) return undefined;
      for (const unresolved of dependents.uncertain) uncertain.add(unresolved);
    }
  }
  if ([...uncertain].some(fact => !scheduled.has(factKey(fact)))) {
    reportUncertainRelationDrop(state, subjects, context, limits);
    return undefined;
  }
  if (!prechargeCollectionCopy(
    state,
    scheduled.size,
    true,
    0,
    context,
    limits,
    subjects
  )) {
    return undefined;
  }
  const deletionOrder = [...scheduled].sort(([left], [right]) =>
    compareCodePoints(right, left));
  recordCollectionCopy(deletionOrder.length);
  incrementTestMetric("schemaCascadePlanCopies", deletionOrder.length);
  return { deletionOrder };
}

function applySchema(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "schema" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const name = schemaName(operation.object);
  if (name === undefined) {
    degrade(state, ["source_intent.schemas"]);
    return true;
  }
  const existing = findExactTopLevel(state, "schema", [], name);
  if (operation.action === "create") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.schemas",
      context,
      limits
    )) {
      return true;
    }
    if (operation.owner === undefined) {
      degrade(state, ["source_intent.ownership"]);
    }
    return putFact(state, limits, {
      kind: "schema",
      identity: { namespace: [], name },
      attributes: {
        creationOrdinal: state.operationCount,
        ownerKnown: operation.owner !== undefined,
        ...(operation.owner === undefined
          ? {}
          : { owner: operation.owner.value })
      },
      references: [],
      evidence: [context.evidence]
    });
  }
  if (operation.action === "drop") {
    const conditionalManagedDrop = operation.condition === "if_exists" &&
      operation.cascade === true && managedSupabaseRelations.has(name);
    if (!conditionalManagedDrop && !conditionAllowsExisting(
      state, operation, existing, "source_intent.schemas", context, limits
    )) return true;
    const plan = planSchemaDrop(
      state,
      existing,
      name,
      operation.cascade === true,
      context,
      limits
    );
    if (plan === undefined) {
      return !state.truncated;
    }
    for (const [key, fact] of plan.deletionOrder) {
      if (!state.facts.has(key)) continue;
      deleteFact(state, fact);
      if (fact.kind === "index") recordIndexTransition(state, fact, "drop", operation, context, limits);
    }
    recordSourceCatalogTransitions(state, operation, context, false, limits);
    recordRemovedManagedRelations(state, name, operation, context, limits);
    if (operation.cascade) {
      degrade(state, COVERAGE_SUBJECTS.filter((subject) =>
        subject !== "source_intent.schemas"
      ));
    }
    return true;
  }
  if (operation.action === "rename" && operation.renameTo !== undefined &&
      conditionAllowsExisting(state, operation, existing, "source_intent.schemas", context, limits)) {
    const renamed = rewriteIndexedSchemaIdentity(
      state,
      existing,
      operation,
      context,
      limits
    );
    if (renamed && findExactTopLevel(state, "schema", [], name) === undefined) {
      recordSourceCatalogTransitions(state, { ...operation, action: "drop" }, context, false, limits);
      recordRemovedManagedRelations(state, name, operation, context, limits);
    }
    return renamed;
  }
  return true;
}

const relationNamespaceKinds = new Set(["table", "index", "view", "materialized_view", "sequence"]);
const foreignKeyNamespaceKinds = [...relationNamespaceKinds, "relation_frontier"];

function findRelationNamespaceConflict(
  state: MutableState,
  schema: string,
  names: ReadonlySet<string>,
  allowed?: (fact: MutableFact) => boolean
): MutableFact | undefined {
  for (const fact of state.facts.values()) {
    if (names.has(fact.identity.name) && relationNamespaceKinds.has(fact.kind) &&
        fact.identity.namespace.length === 1 && fact.identity.namespace[0] === schema &&
        !allowed?.(fact)) return fact;
  }
  return undefined;
}

function redactedRelationConflict(
  state: MutableState,
  target: ResolvedName,
  allowed: (fact: MutableFact) => boolean
): MutableFact | undefined {
  return isRedactedPostgresRelation(target.name)
    ? findRelationNamespaceConflict(state, target.schema, new Set([target.name]), allowed)
    : undefined;
}

function unquoteCanonicalTypeIdentifier(part: string): string {
  return part.startsWith('"') ? part.slice(1, -1).replace(/""/gu, '"') : part;
}

function matchesQualifiedRowType(text: string, target: FactParent): boolean {
  const parsed = splitQualifiedTypeText(text);
  return parsed !== undefined &&
    unquoteCanonicalTypeIdentifier(parsed.schema) === target.namespace[0] &&
    unquoteCanonicalTypeIdentifier(parsed.name) === target.name;
}

function knownRoutineResultType(
  state: MutableState,
  result: string,
  context: OperationContext
): string | undefined {
  const set = result.startsWith("setof ");
  const type = set ? result.slice("setof ".length) : result;
  const prefix = set ? "setof " : "";
  const parts = splitQualifiedTypeText(type);
  const builtin = builtinRoutineIdentity(type);
  if (builtin?.length === 1 && builtin[0] !== undefined) {
    const name = builtin[0].replace(/\[\]$/u, "");
    const shadowsBuiltin = parts === undefined && [...state.facts.values()].some((fact) =>
      (fact.kind === "type" || relationRowTypeKinds.includes(fact.kind)) &&
      fact.identity.namespace[0] !== "pg_catalog" && (fact.identity.name === name || fact.identity.name === type));
    if (parts !== undefined || (!context.routineTypeLookupUncertain && !shadowsBuiltin)) return prefix + builtin[0];
  }
  if (parts === undefined) return undefined;
  const schema = unquoteCanonicalTypeIdentifier(parts.schema);
  const name = unquoteCanonicalTypeIdentifier(parts.name);
  const selectors = ["type", ...relationRowTypeKinds].filter((kind) =>
    findExactTopLevel(state, kind, [schema], name) !== undefined);
  return selectors.length === 1
    ? prefix + selectorKey({ kind: selectors[0]!, namespace: [schema], name }) + (parts.suffix ? "[]" : "")
    : undefined;
}

function unqualifiedTriggerResult(result: DatabaseJsonValue | undefined): boolean {
  return typeof result === "string" && /^(?:trigger|"trigger")$/u.test(result);
}

function routineDeclaresBuiltinTrigger(state: MutableState, result: string | undefined): boolean {
  if (result === undefined) return false;
  if (/^(?:pg_catalog|"pg_catalog")\.(?:trigger|"trigger")$/u.test(result)) return true;
  const path = state.localSearchPath ?? state.sessionSearchPath;
  const temporary = state.temporaryTypes?.get(temporaryTriggerKey);
  // A sequence participates in relation lookup but has no composite row type.
  return unqualifiedTriggerResult(result) && path !== "unknown" &&
    ((!state.temporaryTypesUnresolved && (temporary === undefined || temporary.kind === "sequence")) ||
      path === "catalog_before_temporary");
}

function rewriteRelationRowResultIdentity(
  fact: MutableFact,
  prior: FactParent,
  spelling: TypeIdentitySpelling
): void {
  const result = fact.attributes.returnIdentity;
  if (typeof result !== "string" || !fact.references.some((reference) =>
    reference.relation === "result_type" && !reference.unresolvedNamespace && sameTarget(reference.target, prior)
  )) return;
  const prefix = result.startsWith("setof ") ? "setof " : "";
  const type = result.slice(prefix.length);
  if (!matchesQualifiedRowType(type, prior)) return;
  const rewritten = rewriteQualifiedTypeText(type, spelling);
  if (rewritten !== undefined) fact.attributes.returnIdentity = prefix + rewritten;
}

function rewriteRelationRowTypeDependents(
  state: MutableState,
  prior: FactParent,
  next: FactParent,
  spelling: TypeIdentitySpelling,
  relocations: Map<string, FactParent>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const dependents = state.reverseReferences.get(selectorKey(prior));
  if (dependents === undefined) return true;
  const staged = new Map<string, MutableFact>();
  const changes = new Map<string, FactParent>();
  if (!prechargeCollectionCopy(state, dependents.size, false, 0, context, limits)) return false;
  for (const key of dependents.keys()) {
    const fact = state.facts.get(key);
    if (fact === undefined) continue;
    const references = fact.references.filter((reference) =>
      isTypeReference(reference) && !reference.unresolvedNamespace && sameTarget(reference.target, prior));
    if (references.length === 0) continue;
    const copy = cloneFact(fact);
    if (!rewriteColumnTypeIdentity(copy, prior, spelling)) return failTypeRekeyUnknown(state, context, limits);
    if (references.some((reference) => reference.relation === "argument_type")) {
      const parts = splitCanonicalIdentityArguments(copy.identity.signature ?? "");
      const positions = parts?.flatMap((part, position) => matchesQualifiedRowType(part, prior) ? [position] : []) ?? [];
      if (positions.length === 0 || !rewriteRoutineTypeIdentity(copy, spelling, positions)) {
        return failTypeRekeyUnknown(state, context, limits);
      }
    }
    rewriteRelationRowResultIdentity(copy, prior, spelling);
    rewriteTypeDependencyDetails(copy, prior, next);
    const before = mutableFactTarget(fact);
    const after = mutableFactTarget(copy);
    if (!sameTarget(before, after)) changes.set(selectorKey(before), after);
    staged.set(key, copy);
  }
  if (typeRekeyCollision(state, staged, context, limits)) return false;
  for (const [key, after] of changes) relocations.set(key, after);
  for (const [key, fact] of staged) state.facts.set(key, fact);
  return true;
}

function moveSourceRelation(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "table" | "view" }>,
  relation: MutableFact,
  prior: ResolvedName,
  schema: string,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (schema === prior.schema) return true;
  const subject = operation.family === "table" ? "source_intent.tables" : "source_intent.views";
  const kind = operation.family === "table" ? "table" : operation.materialized ? "materialized_view" : "view";
  if (relation.kind !== kind || findExactTopLevel(state, "schema", [], schema) === undefined) {
    degrade(state, [subject], "failed");
    addDiagnostic(state, limits, diagnostic(
      "POSTGRES_SOURCE_RELATION_SCHEMA_MOVE_UNRESOLVED",
      "warning",
      "The relation schema move has no proven local relation and destination schema.",
      context.location
    ));
    return false;
  }

  const priorIdentity = objectParent(kind, prior);
  const children = [...state.facts.values()].filter((fact) =>
    fact.identity.parent !== undefined && sameTarget(fact.identity.parent, priorIdentity));
  const relations = [relation, ...children.filter((fact) => relationNamespaceKinds.has(fact.kind))];
  const conflict = findRelationNamespaceConflict(state, schema, new Set(relations.map((fact) => fact.identity.name)));
  if (conflict !== undefined) {
    conditionAllowsCreate(state, operation, conflict, subject, context, limits);
    return false;
  }

  const relocations = new Map<string, FactParent>();
  const nextIdentity = { ...priorIdentity, namespace: [schema] };
  if (!rewriteRelationRowTypeDependents(state, priorIdentity, nextIdentity, {
    schema: canonicalSourceIdentifier(operation.schema ?? { value: schema, quoted: true })
  }, relocations, context, limits)) return false;
  for (const fact of relations) {
    if (fact.kind === "index") recordIndexTransition(state, fact, "drop", operation, context, limits);
    const before = objectParent(fact.kind, { schema: prior.schema, name: fact.identity.name });
    relocations.set(selectorKey(before), { ...before, namespace: [schema] });
    fact.dialectDetail = explicitRenameDetail(operation, before);
  }
  for (const fact of [relation, ...children]) {
    fact.identity.namespace = [schema];
    if (fact.attributes.tableSchema === prior.schema) fact.attributes.tableSchema = schema;
    if (fact.kind !== "grant" && fact.kind !== "ownership") withEvidence(fact, context.evidence, limits);
  }
  rewriteRelocatedReferences(state, relocations);
  for (const fact of relations) {
    if (fact.kind === "index") recordIndexTransition(state, fact, "create", operation, context, limits);
  }
  rekey(state);
  recordSourceCatalogTransitions(state, operation, context, false, limits);
  return true;
}

type RelationDrop = Extract<PostgresSourceOperation, { family: "table" | "view" }> & {
  readonly action: "drop";
};

function isRelationDrop(operation: PostgresSourceOperation): operation is RelationDrop {
  return (operation.family === "table" || operation.family === "view") &&
    operation.action === "drop";
}

function isConditionalRelationFact(fact: MutableFact): boolean {
  return fact.kind.endsWith("_frontier") ||
    fact.attributes.sourceCondition === "procedural_conditional" ||
    fact.attributes.existenceConfidence === "may" || fact.attributes.existenceConfidence === "unknown";
}

function applyRelationDropGroup(
  state: MutableState,
  operations: readonly RelationDrop[],
  context: OperationContext,
  limits: ValidatedLimits
): boolean | "restricted" {
  const relations = ["table", "view", "materialized_view", "sequence", "index", "foreign_table", "partitioned_table"];
  const roots = new Set<MutableFact>();
  for (const operation of operations) {
    const subject = operation.family === "table" ? "source_intent.tables" : "source_intent.views";
    const resolved = resolveQualified(state, operation.object, subject, context, limits);
    if (resolved === undefined) return false;
    const kind = operation.family === "table" ? "table" :
      operation.materialized ? "materialized_view" : "view";
    const matching = [...state.facts.values()].filter((fact) =>
      fact.identity.name === resolved.name && relations.includes(fact.kind));
    const local = matching.filter((fact) => fact.identity.namespace[0] === resolved.schema);
    const searchPath = state.localSearchPath ?? state.sessionSearchPath;
    const uncertainNamespace = operation.object.parts.length === 1 &&
      (unqualifiedSourcePathUnresolved(searchPath) || (searchPath !== "public" && matching.length !== local.length));
    if (uncertainNamespace || local.length > 1 || local.some((fact) => fact.kind !== kind)) {
      degrade(state, [subject]);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_RELATION_DROP_TARGET_UNRESOLVED",
        "error",
        "The complete relation drop target list could not be bound to accepted source identities.",
        context.location
      ));
      return false;
    }
    const managedReason = kind === "table" ? managedSupabaseRelationReason(resolved) : undefined;
    const frontier = managedReason === undefined ? undefined :
      findExactTopLevel(state, "relation_frontier", [resolved.schema], resolved.name);
    const managed = frontier?.attributes.frontierReason === managedReason ? frontier : undefined;
    const existing = local[0] ?? managed;
    if (!conditionAllowsExisting(state, operation, existing, subject, context, limits)) {
      if (operation.condition !== "if_exists") return false;
      continue;
    }
    roots.add(existing);
    if (managed !== undefined) roots.add(managed);
  }
  if (roots.size === 0) return true;

  const cascade = operations[0]?.cascade === true;
  const subjects = ["source_intent.tables", "source_intent.views"] as const;
  const owned = new Map<string, MutableFact[]>();
  if (!prechargeCollectionCopy(state, state.facts.size, false, 0, context, limits, subjects)) return false;
  for (const fact of state.facts.values()) {
    if (fact.identity.parent === undefined) continue;
    const key = selectorKey(fact.identity.parent);
    const children = owned.get(key) ?? [];
    children.push(fact);
    owned.set(key, children);
  }
  const dropping = new Set(roots);
  const pending = [...roots];
  const external = new Set<MutableFact>();
  const uncertain = new Set<MutableFact>();
  const include = (fact: MutableFact): void => {
    if (dropping.has(fact)) return;
    dropping.add(fact);
    pending.push(fact);
  };
  for (const target of pending) {
    const targetKey = selectorKeyForFact(target);
    const children = owned.get(targetKey) ?? [];
    const reverse = state.reverseReferences.get(targetKey);
    if (!prechargeCollectionCopy(state, children.length + (reverse?.size ?? 0), false,
        reverse?.size ?? 0, context, limits, subjects)) return false;
    for (const child of children) include(child);
    for (const key of reverse?.keys() ?? []) {
      const dependent = state.facts.get(key);
      if (!dependent || dropping.has(dependent)) continue;
      const references = dependent.references.filter((reference) =>
        !reference.runtimeName && selectorKey(reference.target) === targetKey);
      if (references.some((reference) => !reference.unresolvedNamespace) &&
          !isConditionalRelationFact(target) && !isConditionalRelationFact(dependent)) {
        if (cascade) include(dependent);
        else external.add(dependent);
      } else if (references.length > 0) {
        uncertain.add(dependent);
      }
    }
    if (target.kind !== "column") continue;
    const dependents = columnDropDependents(state, target, fact => dropping.has(fact), context, limits, subjects);
    if (dependents === undefined) return false;
    for (const known of dependents.known) include(known);
    for (const unresolved of dependents.uncertain) uncertain.add(unresolved);
  }
  if ([...external].some((fact) => !dropping.has(fact))) {
    const table = operations[0]?.family === "table";
    degrade(state, [table ? "source_intent.tables" : "source_intent.views"], "failed");
    addDiagnostic(state, limits, diagnostic(
      table ? "POSTGRES_SOURCE_TABLE_DEPENDENCY_RESTRICTED" : "POSTGRES_SOURCE_VIEW_DEPENDENCY_RESTRICTED",
      "error",
      "A relation drop is restricted by a proven modeled dependency outside the statement group.",
      context.location
    ));
    return "restricted";
  }
  if ([...uncertain].some((fact) => !dropping.has(fact))) {
    reportUncertainRelationDrop(state, subjects, context, limits);
    return false;
  }
  for (const fact of dropping) {
    deleteFact(state, fact);
    const schema = fact.identity.namespace[0];
    const first = operations[0];
    if (roots.has(fact) || first === undefined || schema === undefined) continue;
    const name = { value: fact.identity.name, quoted: true };
    const object: PostgresSourceQualifiedName = { parts: [{ value: schema, quoted: true }, name] };
    const implicitDrop = {
      formatVersion: first.formatVersion,
      ordinal: first.ordinal,
      condition: first.condition,
      statementFingerprint: first.statementFingerprint,
      action: "drop" as const
    };
    if (fact.kind === "view" || fact.kind === "materialized_view") {
      recordSourceCatalogTransitions(state, {
        ...implicitDrop, family: "view", materialized: fact.kind === "materialized_view", object
      }, context, false, limits);
      continue;
    }
    if (fact.kind === "function" &&
        (fact.attributes.routineKind === "function" || fact.attributes.routineKind === "procedure") &&
        fact.identity.signature !== undefined) {
      recordSourceCatalogTransitions(state, {
        ...implicitDrop, family: "function", object,
        routineKind: fact.attributes.routineKind, identityArguments: fact.identity.signature
      }, context, false, limits);
      continue;
    }
    const parent = fact.identity.parent;
    if (parent === undefined || parent.namespace[0] === undefined) continue;
    const table: PostgresSourceQualifiedName = {
      parts: [{ value: parent.namespace[0], quoted: true }, { value: parent.name, quoted: true }]
    };
    if (fact.kind === "index") {
      recordIndexTransition(state, fact, "drop", first, context, limits);
    } else if (fact.kind === "column") {
      recordSourceCatalogTransitions(state, { ...implicitDrop, family: "column", table, column: name }, context, false, limits);
    } else if (fact.kind === "trigger" || fact.kind === "policy") {
      recordSourceCatalogTransitions(state, { ...implicitDrop, family: fact.kind, table, object: name }, context, false, limits);
    }
  }
  if (cascade) {
    degrade(state, [
      "source_intent.constraints",
      "source_intent.indexes",
      "source_intent.views",
      "source_intent.functions",
      "source_intent.triggers",
      "source_intent.object_privileges"
    ]);
  }
  return true;
}

function applyTable(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "table" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const resolved = resolveQualified(
    state,
    operation.object,
    "source_intent.tables",
    context,
    limits
  );
  if (resolved === undefined) {
    return true;
  }
  const existing = findSimple(
    state,
    "table",
    [resolved.schema],
    resolved.name
  );
  if (operation.action === "create") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing ?? redactedRelationConflict(state, resolved, fact => fact.kind === "table"),
      "source_intent.tables",
      context,
      limits
    )) {
      return true;
    }
    if (operation.redactedColumnDefinitions) {
      degrade(state, ["source_intent.columns", "source_intent.constraints"]);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_COLUMN_DEFINITIONS_REDACTED",
        "warning",
        "The table was retained with incomplete column and constraint coverage.",
        context.location
      ));
    }
    if (operation.sourceCondition === "procedural_conditional") {
      degrade(state, ["source_intent.tables", "source_intent.columns", "source_intent.constraints"]);
    }
    degrade(state, ["source_intent.ownership"]);
    return putFact(state, limits, {
      kind: "table",
      identity: { namespace: [resolved.schema], name: resolved.name },
      attributes: {
        creationOrdinal: state.operationCount,
        existenceCondition: operation.condition,
        existenceConfidence: context.evidence.confidence,
        forceRowLevelSecurity: false,
        ownerKnown: false,
        ...(operation.sourceCondition === undefined ? {} : { sourceCondition: operation.sourceCondition }),
        ...(operation.redactedColumnDefinitions ? { redactedColumnDefinitions: true } : {}),
        rowLevelSecurity: false
      },
      references: [],
      evidence: [context.evidence]
    });
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.tables",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "set_schema" && operation.schema !== undefined) {
    return moveSourceRelation(state, operation, existing, resolved, operation.schema.value, context, limits);
  }
  if (operation.action === "rename" && operation.renameTo !== undefined) {
    const destination = { schema: resolved.schema, name: operation.renameTo.value };
    const conflict = redactedRelationConflict(state, destination, fact => fact === existing);
    if (conflict !== undefined) {
      conditionAllowsCreate(state, operation, conflict, "source_intent.tables", context, limits);
      return false;
    }
    const prior = objectParent("table", resolved);
    const next = {
      ...prior,
      name: operation.renameTo.value
    };
    const relocations = new Map([[selectorKey(prior), next]]);
    if (!rewriteRelationRowTypeDependents(state, prior, next, {
      name: canonicalSourceIdentifier(operation.renameTo)
    }, relocations, context, limits)) return false;
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, context.evidence, limits);
    rewriteRelocatedReferences(state, relocations);
    for (const fact of state.facts.values()) {
      if (
        fact.attributes.tableSchema === resolved.schema &&
        fact.attributes.tableName === resolved.name
      ) {
        fact.attributes.tableName = operation.renameTo.value;
      }
    }
    rekey(state);
    return true;
  }
  return true;
}

function childFact(
  kind: string,
  name: string,
  table: ResolvedName,
  attributes: Record<string, DatabaseJsonValue>,
  evidence: Evidence,
  parentKind = "table"
): MutableFact {
  const parent = objectParent(parentKind, table);
  return {
    kind,
    identity: {
      namespace: [table.schema],
      name,
      parent
    },
    attributes: {
      ...attributes,
      tableName: table.name,
      tableSchema: table.schema
    },
    references: [{ relation: "applies_to", target: parent }],
    evidence: [evidence]
  };
}

function applyColumn(
  state: MutableState,
  operation: PostgresColumnSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const table = resolveQualified(
    state,
    operation.table,
    "source_intent.columns",
    context,
    limits
  );
  if (table === undefined) {
    return true;
  }
  const parent = findSimple(state, "table", [table.schema], table.name);
  if (parent === undefined) {
    if (operation.condition === "if_not_exists") {
      degrade(state, ["source_intent.columns"]);
      return true;
    }
    degrade(state, ["source_intent.columns"], "failed");
    recordMechanicalReason(
      state,
      "PG_SOURCE_COLUMN_PARENT_TABLE_ABSENT", context.location
    );
    return false;
  }
  const existing = [...state.facts.values()].find((fact) =>
    fact.kind === "column" &&
    fact.identity.parent?.kind === "table" &&
    fact.identity.parent.namespace[0] === table.schema &&
    fact.identity.parent.name === table.name &&
    fact.identity.name === operation.column.value
  );
  if (operation.action === "add") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.columns",
      context,
      limits
    )) {
      return true;
    }
    const ordinal = [...state.facts.values()].filter((fact) =>
      fact.kind === "column" &&
      fact.identity.parent?.namespace[0] === table.schema &&
      fact.identity.parent?.name === table.name
    ).length + 1;
    const fact = childFact(
      "column",
      operation.column.value,
      table,
      {
        dataType: operation.dataType ?? "unknown",
        nullable: operation.nullable ?? true,
        ordinal,
        ...(operation.defaultExpressionHash === undefined
          ? {}
          : {
              defaultExpressionHash:
                operation.defaultExpressionHash
            }),
        ...(operation.generatedExpressionHash === undefined
          ? {}
          : {
              generatedExpressionHash:
                operation.generatedExpressionHash
            }),
        ...(operation.identity === undefined
          ? {}
          : { identity: operation.identity })
      },
      context.evidence
    );
    const typeDependencies = resolveTypeDependencies(
      state,
      operation.typeDependency === undefined
        ? []
        : [{
            selector: operation.typeDependency,
            relation: "column_type"
          }],
      fact,
      context,
      limits
    );
    if (typeDependencies === undefined) return false;
    fact.references.push(...typeDependencies.references);
    fact.attributes.typeDependencies = typeDependencies.details;
    const stored = putFact(state, limits, fact);
    if (stored && operation.inlineColumnAddIndex !== undefined) {
      context.appliedInlineColumnAdds?.add(operation.inlineColumnAddIndex);
    }
    return stored;
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.columns",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    const tableTarget = objectParent("table", table);
    const dependents = new Set([...state.facts.values()].filter((fact) => {
      const localColumns =
        fact.attributes.tableSchema === table.schema &&
        fact.attributes.tableName === table.name &&
        fact.attributes.ownerColumnBindingUnresolved !== true &&
        [fact.attributes.columns, fact.attributes.includedColumns].some(columns =>
          Array.isArray(columns) && columns.includes(operation.column.value));
      const referencedColumns =
        fact.attributes.referencedColumnBindingUnresolved !== true &&
        fact.attributes.referencedTableBindingUnresolved !== true &&
        Array.isArray(fact.attributes.referencedColumns) &&
        fact.attributes.referencedColumns.includes(operation.column.value) &&
        fact.references.some((reference) =>
          reference.relation === "references" &&
          sameTarget(reference.target, tableTarget)
        );
      return localColumns || referencedColumns;
    }));
    for (const dependent of dependents) {
      if (dependent.kind !== "constraint" || dependent.attributes.constraintKind !== "primary_key") continue;
      for (const foreignKey of foreignKeysUsingPrimaryKey(state, table, dependent.identity.name)) {
        dependents.add(foreignKey);
      }
    }
    const hasExternalDependents = [...dependents].some((fact) =>
      fact.attributes.tableSchema !== table.schema || fact.attributes.tableName !== table.name
    );
    if (hasExternalDependents && !operation.cascade) {
      degrade(state, ["source_intent.columns"], "failed");
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_COLUMN_DEPENDENCY_RESTRICTED",
          "error",
          "A column drop is restricted by a proven modeled dependency.",
          context.location
        )
      );
      if (state.transaction !== undefined && context.location !== undefined) state.transactionAborted = context.location;
      return false;
    }
    deleteFact(state, existing);
    for (const dependent of dependents) {
      deleteFact(state, dependent);
      const [schema] = dependent.identity.namespace;
      if (dependent.kind === "index" && schema !== undefined) {
        recordSourceCatalogTransitions(state, {
          ...operation,
          family: "index",
          action: "drop",
          object: { parts: [{ value: schema, quoted: true }, { value: dependent.identity.name, quoted: true }] }
        }, context, false, limits);
      }
    }
    if (operation.cascade) {
      degrade(state, ["source_intent.constraints", "source_intent.indexes"]);
    }
    return true;
  }
  if (operation.action === "rename" && operation.renameTo !== undefined) {
    const prior = {
      kind: "column",
      namespace: [table.schema],
      name: existing.identity.name
    };
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, context.evidence, limits);
    const tableTarget = objectParent("table", table);
    for (const fact of state.facts.values()) {
      const localColumns =
        fact.attributes.tableSchema === table.schema &&
        fact.attributes.tableName === table.name;
      const referencesTable = fact.references.some((reference) =>
        reference.relation === "references" &&
        sameTarget(reference.target, tableTarget)
      );
      for (const attribute of ["columns", "includedColumns", "referencedColumns"] as const) {
        if (
          (attribute !== "referencedColumns" && !localColumns) ||
          (attribute === "referencedColumns" && !referencesTable)
        ) {
          continue;
        }
        const value = fact.attributes[attribute];
        if (Array.isArray(value)) {
          fact.attributes[attribute] = value.map((entry) =>
            entry === operation.column.value
              ? operation.renameTo?.value ?? entry
              : entry
          ) as DatabaseJsonValue;
        }
      }
    }
    rekey(state);
    return true;
  }
  if (operation.action === "alter") {
    const candidate = cloneFact(existing);
    if (operation.dataType !== undefined) {
      candidate.attributes.dataType = operation.dataType;
      const typeDependencies = resolveTypeDependencies(
        state,
        operation.typeDependency === undefined
          ? []
          : [{
              selector: operation.typeDependency,
            relation: "column_type"
          }],
        candidate,
        context,
        limits
      );
      if (typeDependencies === undefined) return false;
      candidate.attributes.typeDependencies = typeDependencies.details;
      candidate.references = [
        ...candidate.references.filter((reference) =>
          !isTypeReference(reference)
        ),
        ...typeDependencies.references
      ];
    }
    if (operation.nullable !== undefined) {
      candidate.attributes.nullable = operation.nullable;
    }
    if (operation.defaultExpressionHash !== undefined) {
      if (operation.defaultExpressionHash === "") {
        delete candidate.attributes.defaultExpressionHash;
      } else {
        candidate.attributes.defaultExpressionHash =
          operation.defaultExpressionHash;
      }
    }
    if (operation.generatedExpressionHash !== undefined) {
      candidate.attributes.generatedExpressionHash =
        operation.generatedExpressionHash;
    }
    if (operation.identity !== undefined) {
      if (operation.identity === "none") {
        delete candidate.attributes.identity;
      } else {
        candidate.attributes.identity = operation.identity;
      }
    }
    withEvidence(candidate, context.evidence, limits);
    unindexFact(state, existing);
    state.facts.set(factKey(existing), candidate);
    indexFact(state, candidate);
  }
  return true;
}

function constraintName(
  operation: PostgresConstraintSourceOperation, position: number
): string {
  return operation.constraint?.value ??
    `anonymous-${sha256(canonicalDatabaseJson({
      columns: operation.columns?.map((column) => column.value) ?? [],
      kind: operation.constraintKind ?? "unknown",
      statementFingerprint: operation.statementFingerprint,
      // Separate same-column checks, including identical repeated clauses, within a statement.
      ...(operation.constraintKind === "check" ? { position, expression: operation.definitionHash ?? null } : {})
    })).slice(0, 24)}`;
}

function postgresGeneratedConstraintName(table: string, columnPart: string | undefined, suffix: string): string {
  const tableBytes = Buffer.from(table);
  const columnBytes = Buffer.from(columnPart ?? "");
  const available = MAX_POSTGRES_IDENTIFIER_SEMANTIC_BYTES - suffix.length - (columnPart === undefined ? 1 : 2);
  let tableLength = tableBytes.length;
  let columnLength = columnBytes.length;
  while (tableLength + columnLength > available) {
    if (tableLength > columnLength) tableLength -= 1;
    else columnLength -= 1;
  }
  const clip = (bytes: Buffer, length: number): string => {
    while (length < bytes.length && ((bytes[length] ?? 0) & 0xC0) === 0x80) length -= 1;
    return bytes.subarray(0, length).toString("utf8");
  };
  const prefix = clip(tableBytes, tableLength);
  return columnPart === undefined
    ? `${prefix}_${suffix}`
    : `${prefix}_${clip(columnBytes, columnLength)}_${suffix}`;
}

function sourceGeneratedConstraintName(
  state: MutableState,
  operation: PostgresConstraintSourceOperation,
  table: ResolvedName,
  parent: MutableFact
): { name: string; confidence: "confirmed" | "may" } | undefined {
  const columns = operation.columns?.map((column) => column.value) ?? [];
  const kind = operation.constraintKind;
  const primary = kind === "primary_key";
  const foreign = kind === "foreign_key" && columns.length > 0;
  const check = kind === "check" && (operation.generatedCheckColumn !== undefined ||
    (!operation.partialColumnDependencies && columns.length <= 1));
  const columnPart = foreign ? columns.join("_") : check ? operation.generatedCheckColumn?.value ?? columns[0] : undefined;
  if (operation.constraint !== undefined || parent.kind !== "table" ||
      (!primary && !foreign && !check) ||
      ![table.name, ...columns].every(isAdmittedPostgresIdentifier) ||
      (operation.generatedCheckColumn !== undefined &&
        !isAdmittedPostgresIdentifier(operation.generatedCheckColumn.value))) return undefined;
  const suffix = primary ? "pkey" : foreign ? "fkey" : "check";
  const occupied = new Set<string>();
  const nameCoverage: CoverageSubject[] = ["source_intent.constraints", "source_intent.types"];
  if (primary) nameCoverage.push("source_intent.tables", "source_intent.indexes", "source_intent.views");
  let complete = parent.attributes.existenceConfidence === "confirmed" &&
    nameCoverage.every((subject) => state.coverage.get(subject) === "supported");
  for (const fact of state.facts.values()) {
    if (fact.identity.namespace[0] !== table.schema) continue;
    if (fact.kind === "constraint") {
      if (!fact.identity.name.startsWith("anonymous-")) {
        occupied.add(fact.identity.name);
      } else if (typeof fact.attributes.generatedConstraintName === "string") {
        occupied.add(fact.attributes.generatedConstraintName);
        if (fact.attributes.constraintKind === kind && fact.attributes.generatedNameConfidence !== "confirmed") complete = false;
      } else if (fact.attributes.constraintKind === kind) {
        complete = false;
      }
    } else if (primary && (relationRowTypeKinds.includes(fact.kind) || fact.kind === "index" || fact.kind === "sequence")) {
      occupied.add(fact.identity.name);
    }
  }
  for (let attempt = 0; attempt <= occupied.size; attempt += 1) {
    const name = postgresGeneratedConstraintName(table.name, columnPart, attempt === 0 ? suffix : suffix + attempt);
    if (isSecretLikePostgresIdentifier(name)) return undefined;
    if (!occupied.has(name)) return { name, confidence: complete ? "confirmed" : "may" };
    if (!complete) return undefined;
  }
  return undefined;
}

function foreignKeyNamespaceUnresolved(
  state: MutableState,
  requested: PostgresSourceQualifiedName,
  resolved: ResolvedName
): boolean {
  if (requested.parts.length !== 1) return false;
  const temporary = state.temporaryTypes;
  return state.temporaryTypesUnresolved === true ||
    (temporary?.has(sha256(resolved.name)) ?? false) ||
    (isRedactedPostgresRelation(resolved.name) && (temporary?.size ?? 0) > 0) ||
    sourceNamespaceUncertain(state, requested, resolved, foreignKeyNamespaceKinds);
}

function hasDeclaredForeignKeyColumns(
  state: MutableState,
  table: ResolvedName,
  names: readonly string[]
): boolean {
  const parent = objectParent("table", table);
  return names.length > 0 && names.every(name => state.facts.has(factKey({
    kind: "column",
    identity: { namespace: [table.schema], name, parent }
  })));
}

function mightSupportExplicitForeignKey(
  fact: MutableFact,
  table: ResolvedName,
  referencedColumns: readonly string[]
): boolean {
  if (fact.attributes.tableSchema !== table.schema || fact.attributes.tableName !== table.name) return false;
  const uniqueConstraint = fact.kind === "constraint" && fact.attributes.constraintKind === "unique";
  const uniqueIndex = fact.kind === "index" && fact.attributes.unique === true &&
    typeof fact.attributes.predicateHash !== "string";
  if (!uniqueConstraint && !uniqueIndex) return false;
  const columns = fact.attributes.columns;
  if (!Array.isArray(columns) || columns.length === 0 || fact.attributes.columnDependencies === "partial") return true;
  if (uniqueConstraint && columns.length !== referencedColumns.length) return false;
  // Standalone index columns can include payload columns. A complete list only
  // rules out an index when it lacks a requested column.
  return referencedColumns.every(column => columns.includes(column));
}

function primaryKeyAtDeclaration(
  state: MutableState,
  table: ResolvedName,
  explicitColumns?: readonly string[]
): { readonly name: string; readonly columns: readonly string[] } | undefined {
  if (explicitColumns !== undefined && (
    state.coverage.get("source_intent.constraints") !== "supported" ||
    state.coverage.get("source_intent.indexes") !== "supported"
  )) return undefined;
  let primary: MutableFact | undefined;
  for (const fact of state.facts.values()) {
    if (explicitColumns !== undefined && mightSupportExplicitForeignKey(fact, table, explicitColumns)) return undefined;
    if (fact.kind !== "constraint" || fact.attributes.constraintKind !== "primary_key" ||
        fact.identity.parent?.kind !== "table" || fact.identity.parent.namespace[0] !== table.schema ||
        fact.identity.parent.name !== table.name) continue;
    if (primary !== undefined) return undefined;
    primary = fact;
  }
  const columns = primary?.attributes.columns;
  return primary !== undefined && primary.attributes.deferrablePrimaryKey !== true &&
    primary.evidence.some(evidence => evidence.confidence === "confirmed") &&
    Array.isArray(columns) && columns.length > 0 && columns.every(column => typeof column === "string") &&
    (explicitColumns === undefined ||
      (columns.length === explicitColumns.length && columns.every(column => explicitColumns.includes(column))))
    ? { name: primary.identity.name, columns } : undefined;
}

function foreignKeysUsingPrimaryKey(state: MutableState, table: ResolvedName, name: string): MutableFact[] {
  const references = state.reverseReferences.get(selectorKey(objectParent("table", table)));
  if (references === undefined) return [];
  const dependents: MutableFact[] = [];
  for (const key of references.keys()) {
    const fact = state.facts.get(key);
    if (fact?.kind === "constraint" && fact.attributes.supportingPrimaryKey === name) dependents.push(fact);
  }
  return dependents;
}

function applyConstraint(
  state: MutableState,
  operation: PostgresConstraintSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (operation.inlineColumnAddIndex !== undefined &&
      !context.appliedInlineColumnAdds?.has(operation.inlineColumnAddIndex)) return true;
  const table = resolveQualified(
    state,
    operation.table,
    "source_intent.constraints",
    context,
    limits
  );
  if (table === undefined) {
    return true;
  }
  if (operation.action === "add" && operation.constraintKind === "foreign_key" &&
      foreignKeyNamespaceUnresolved(state, operation.table, table)) {
    degrade(state, ["source_intent.constraints"]);
    recordMechanicalReason(state, "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED", context.location);
    addDiagnostic(state, limits, diagnostic("POSTGRES_SOURCE_FOREIGN_KEY_OWNER_NAMESPACE", "warning",
      "The source search path does not identify the table that owns this foreign key.", context.location));
    return true;
  }
  const parent = uniqueExactRelationParent(state, table) ?? managedSupabaseRelation(state, table, context, limits);
  if (parent === undefined) {
    if (operation.condition === "if_not_exists") {
      degrade(state, ["source_intent.constraints"]);
      return true;
    }
    degrade(state, ["source_intent.constraints"], "failed");
    recordMechanicalReason(
      state,
      "PG_SOURCE_CONSTRAINT_PARENT_TABLE_ABSENT", context.location
    );
    return false;
  }
  if (parent.kind === "relation_frontier") {
    degrade(state, ["source_intent.constraints"]);
  }
  if (operation.sourceCondition === "procedural_conditional") {
    degrade(state, ["source_intent.constraints"]);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_PROCEDURAL_CONDITIONAL_PARTIAL",
        "warning",
        "A named static constraint was retained as conditional source evidence.",
        context.location
      )
    );
  }
  const name = constraintName(operation, context.operationIndex ?? 0);
  const owned = [...state.facts.values()].filter((fact) =>
    fact.kind === "constraint" &&
    fact.identity.parent?.namespace[0] === table.schema &&
    fact.identity.parent?.name === table.name
  );
  let existing = owned.find((fact) => fact.identity.name === name);
  if (existing === undefined && operation.constraint !== undefined) {
    const candidates = owned.filter((fact) => fact.attributes.generatedConstraintName === name);
    const [candidate] = candidates;
    if (candidates.length === 1 && candidate?.attributes.generatedNameConfidence === "confirmed" &&
        state.coverage.get("source_intent.constraints") === "supported" &&
        !sourceNamespaceUncertain(state, operation.table, table, relationRowTypeKinds)) {
      existing = candidate;
    } else if (operation.action !== "add" && candidates.length > 0) {
      if (candidates.length === 1 && candidate !== undefined) {
        candidate.attributes.generatedNameReviewRequired = true;
        candidate.attributes.generatedNamePendingAction = operation.action;
        withEvidence(candidate, {
          ...context.evidence,
          kind: "inferred",
          confidence: "may",
          detail: "The generated PostgreSQL name is a candidate for this transition."
        }, limits);
      }
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_GENERATED_CONSTRAINT_NAME_UNVERIFIED",
        "warning",
        "A generated constraint name matches a declaration candidate with incomplete catalog evidence.",
        context.location
      ));
    }
  }
  if (operation.action === "add") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.constraints",
      context,
      limits
    )) {
      return true;
    }
    const ownerColumns = operation.columns?.map(column => column.value) ?? [];
    const generated = sourceGeneratedConstraintName(state, operation, table, parent);
    const fact = childFact(
      "constraint",
      name,
      table,
      {
        columns: ownerColumns,
        ...(operation.includedColumns === undefined ? {} :
          { includedColumns: operation.includedColumns.map(column => column.value) }),
        constraintKind: operation.constraintKind ?? "unknown",
        ...(generated === undefined ? {} : {
          generatedConstraintName: generated.name,
          generatedNameConfidence: generated.confidence
        }),
        ...(operation.deferrablePrimaryKey ? { deferrablePrimaryKey: true } : {}),
        ...(operation.partialColumnDependencies ? { columnDependencies: "partial" } : {}),
        referencedColumns:
          operation.referencedColumns?.map((column) => column.value) ?? [],
        ...(operation.onDelete === undefined
          ? {}
          : { onDelete: operation.onDelete }),
        ...(operation.onUpdate === undefined
          ? {}
          : { onUpdate: operation.onUpdate }),
        ...(operation.sourceCondition === undefined
          ? {}
          : {
              existenceConfidence: "may",
              sourceCondition: operation.sourceCondition
            }),
        validated: operation.validated ?? false,
        ...(operation.definitionHash === undefined
          ? {}
          : { definitionHash: operation.definitionHash })
      },
      context.evidence,
      parent.kind
    );
    const foreignKey = operation.constraintKind === "foreign_key";
    const ownerColumnsKnown = !foreignKey || (parent.kind === "table" &&
      hasDeclaredForeignKeyColumns(state, table, ownerColumns));
    if (!ownerColumnsKnown) {
      fact.attributes.ownerColumnBindingUnresolved = true;
      degrade(state, ["source_intent.constraints"]);
      recordMechanicalReason(state, "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED", context.location);
      addDiagnostic(state, limits, diagnostic("POSTGRES_SOURCE_FOREIGN_KEY_OWNER_COLUMNS", "warning",
        "The foreign key names owner columns whose declarations are unproved at this statement.", context.location));
    }
    if (operation.referencedTable !== undefined) {
      const referenced = resolveQualified(
        state,
        operation.referencedTable,
        "source_intent.constraints",
        context,
        limits
      );
      if (referenced === undefined ||
          foreignKeyNamespaceUnresolved(state, operation.referencedTable, referenced)) {
        degrade(state, ["source_intent.constraints"]);
        recordMechanicalReason(state, "PG_SOURCE_CONSTRAINT_NAMESPACE_UNRESOLVED", context.location);
        addDiagnostic(state, limits, diagnostic("POSTGRES_SOURCE_FOREIGN_KEY_TARGET_NAMESPACE", "warning",
          "The source search path does not identify the table referenced by this foreign key.", context.location));
        return putFact(state, limits, fact);
      }
      const referencedParent = uniqueExactRelationParent(state, referenced) ??
        managedSupabaseRelation(state, referenced, context, limits) ??
        (operation.referencedTable.parts.length === 2
          ? referencedTableFrontier(state, referenced, context, limits) : undefined);
      if (referencedParent?.kind !== "table") {
        fact.attributes.referencedTableBindingUnresolved = true;
        degrade(state, ["source_intent.constraints"]);
        recordMechanicalReason(state, "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED", context.location);
        addDiagnostic(state, limits, diagnostic("POSTGRES_SOURCE_FOREIGN_KEY_TARGET_BINDING", "warning",
          "The referenced table has no proven catalog declaration at this statement.", context.location));
      } else {
        const explicitColumns = operation.referencedColumns?.map(column => column.value);
        const primary = primaryKeyAtDeclaration(state, referenced, explicitColumns);
        const targetColumns = explicitColumns ?? primary?.columns;
        if (targetColumns !== undefined && targetColumns.length === ownerColumns.length &&
            hasDeclaredForeignKeyColumns(state, referenced, targetColumns)) {
          fact.attributes.referencedColumns = [...targetColumns];
          if (primary !== undefined) fact.attributes.supportingPrimaryKey = primary.name;
        } else {
          fact.attributes.referencedColumnBindingUnresolved = true;
          degrade(state, ["source_intent.constraints"]);
          recordMechanicalReason(state, "PG_SOURCE_CONSTRAINT_CATALOG_BINDING_UNRESOLVED", context.location);
          addDiagnostic(state, limits, diagnostic("POSTGRES_SOURCE_FOREIGN_KEY_TARGET_COLUMNS", "warning",
            "The referenced column list or implicit primary key is unproved at this statement.", context.location));
        }
      }
      fact.references.push({
        relation: "references",
        target: referencedParent === undefined
          ? objectParent("table", referenced)
          : objectParent(referencedParent.kind, referenced)
      });
    }
    return putFact(state, limits, fact);
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.constraints",
    context,
    limits
  )) {
    return true;
  }
  const dependents = existing.attributes.constraintKind === "primary_key" &&
    (operation.action === "drop" || operation.action === "rename")
    ? foreignKeysUsingPrimaryKey(state, table, existing.identity.name) : [];
  if (operation.action === "drop") {
    if (dependents.length > 0 && !operation.cascade) {
      degrade(state, ["source_intent.constraints"], "failed");
      addDiagnostic(state, limits, diagnostic("POSTGRES_SOURCE_CONSTRAINT_DEPENDENCY_RESTRICTED", "error",
        "A primary key drop is restricted by a foreign key bound to it.", context.location));
      if (state.transaction !== undefined && context.location !== undefined) state.transactionAborted = context.location;
      return false;
    }
    for (const dependent of dependents) deleteFact(state, dependent);
    deleteFact(state, existing);
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const destination = operation.renameTo.value;
    const conflict = owned.find((fact) => fact !== existing &&
      (fact.identity.name === destination || (fact.attributes.generatedConstraintName === destination &&
        fact.attributes.generatedNameConfidence === "confirmed")));
    if (conflict !== undefined) {
      conditionAllowsCreate(state, operation, conflict, "source_intent.constraints", context, limits);
      return false;
    }
    const prior = {
      kind: "constraint",
      namespace: [table.schema],
      name
    };
    existing.identity.name = destination;
    delete existing.attributes.generatedConstraintName;
    delete existing.attributes.generatedNameConfidence;
    for (const dependent of dependents) dependent.attributes.supportingPrimaryKey = destination;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, context.evidence, limits);
    rekey(state);
  } else if (operation.action === "validate") {
    existing.attributes.validated = true;
    withEvidence(existing, context.evidence, limits);
  } else if (operation.action === "alter") {
    if (operation.validated !== undefined) {
      existing.attributes.validated = operation.validated;
    }
    withEvidence(existing, context.evidence, limits);
  }
  return true;
}

function resolveIndexName(
  state: MutableState,
  operation: PostgresIndexSourceOperation,
  table: ResolvedName | undefined,
  context: OperationContext,
  limits: ValidatedLimits
): ResolvedName | undefined {
  if (operation.object.parts.length === 1 && table !== undefined) {
    return {
      schema: table.schema,
      name: operation.object.parts[0]?.value ?? ""
    };
  }
  return resolveQualified(
    state,
    operation.object,
    "source_intent.indexes",
    context,
    limits
  );
}

function applyIndex(
  state: MutableState,
  operation: PostgresIndexSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const table = operation.table === undefined
    ? undefined
    : resolveQualified(
        state,
        operation.table,
        "source_intent.indexes",
        context,
        limits
      );
  const resolved = resolveIndexName(
    state,
    operation,
    table,
    context,
    limits
  );
  if (resolved === undefined) {
    return true;
  }
  const existing = findSimple(
    state,
    "index",
    [resolved.schema],
    resolved.name
  );
  if (operation.action === "create") {
    const conflict = redactedRelationConflict(state, resolved, fact => fact.kind === "index");
    if (conflict !== undefined) {
      conditionAllowsCreate(state, operation, conflict, "source_intent.indexes", context, limits);
      return operation.condition === "if_not_exists";
    }
    const parent = table === undefined
      ? undefined
      : findExactTopLevel(state, "table", [table.schema], table.name) ??
        findExactTopLevel(state, "materialized_view", [table.schema], table.name) ??
        findExactTopLevel(state, "relation_frontier", [table.schema], table.name) ??
        findExactTopLevel(state, "materialized_view_frontier", [table.schema], table.name) ??
        managedSupabaseRelation(state, table, context, limits);
    if (table === undefined || parent === undefined) {
      degrade(state, ["source_intent.indexes"], "failed");
      recordMechanicalReason(
        state,
        "PG_SOURCE_INDEX_PARENT_TABLE_ABSENT", context.location
      );
      return false;
    }
    if (parent.kind.endsWith("_frontier")) degrade(state, ["source_intent.indexes"]);
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.indexes",
      context,
      limits
    )) {
      return true;
    }
    const names = [...new Set(operation.columns?.map((column) => column.value) ?? [])];
    const parentIdentity = objectParent(parent.kind, table);
    const columns = names.filter((name) => state.facts.has(factKey({
      kind: "column", identity: { name, namespace: [table.schema], parent: parentIdentity }
    })));
    const partialColumnDependencies = operation.partialColumnDependencies === true || columns.length !== names.length;
    if (partialColumnDependencies) degrade(state, ["source_intent.indexes"]);
    return putFact(state, limits, {
      kind: "index",
      identity: {
        namespace: [resolved.schema],
        name: resolved.name,
        parent: parentIdentity
      },
      attributes: {
        definitionHash: operation.definitionHash ?? operation.statementFingerprint,
        method: operation.method ?? "btree",
        predicateHash: operation.predicateHash ?? null,
        columns,
        ...(partialColumnDependencies ? { columnDependencies: "partial" } : {}),
        tableName: table.name,
        tableSchema: table.schema,
        unique: operation.unique ?? false
      },
      references: [{
        relation: "applies_to",
        target: parentIdentity
      }],
      evidence: [relationParentEvidence(parent, context.evidence)]
    });
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.indexes",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    deleteFact(state, existing);
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const target = { schema: resolved.schema, name: operation.renameTo.value };
    const conflict = redactedRelationConflict(state, target, fact => fact === existing);
    if (conflict !== undefined) {
      conditionAllowsCreate(state, operation, conflict, "source_intent.indexes", context, limits);
      return false;
    }
    const prior = {
      kind: "index",
      namespace: [resolved.schema],
      name: resolved.name
    };
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, context.evidence, limits);
    rewriteReferences(state, prior, { ...prior, name: target.name });
    rekey(state);
  } else if (operation.action === "alter") {
    if (operation.definitionHash !== undefined) {
      existing.attributes.definitionHash = operation.definitionHash;
    }
    withEvidence(existing, context.evidence, limits);
  }
  return true;
}

function applyView(
  state: MutableState,
  operation: PostgresViewSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const resolved = resolveQualified(
    state,
    operation.object,
    "source_intent.views",
    context,
    limits
  );
  if (resolved === undefined) {
    return true;
  }
  const kind = operation.materialized ? "materialized_view" : "view";
  const existing = findSimple(
    state,
    kind,
    [resolved.schema],
    resolved.name
  );
  const dependencyReferences = (): FactReference[] => {
    if (operation.dependencyState === "partial") degrade(state, ["source_intent.views"]);
    const references: FactReference[] = [];
    for (const dependency of operation.dependencies ?? []) {
      const parts = dependency.parts.map((part) => part.value);
      const kinds = ["materialized_view", "table", "view"];
      const [name] = parts.slice(-1);
      if (name === undefined) continue;
      const unqualified = parts.length === 1;
      const candidates = unqualified
        ? [...state.facts.values()].filter((fact) =>
            kinds.includes(fact.kind) && fact.identity.name === name)
        : kinds.flatMap((candidate) => {
            const target = findSimple(state, candidate, [parts[0]!], name);
            return target === undefined ? [] : [target];
          });
      if (!unqualified && candidates.length !== 1) {
        degrade(state, ["source_intent.views"]);
        continue;
      }
      for (const target of candidates) {
        references.push({
          ...(unqualified ? { unresolvedNamespace: true as const } : {}),
          relation: "depends_on",
          target: { kind: target.kind, namespace: [...target.identity.namespace], name }
        });
      }
    }
    return references;
  };
  if (operation.action === "create" ||
    operation.action === "create_or_replace") {
    const conflict = redactedRelationConflict(state, resolved, fact => fact.kind === kind);
    if (conflict !== undefined) {
      conditionAllowsCreate(state, operation, conflict, "source_intent.views", context, limits);
      return false;
    }
    if (
      operation.action === "create" &&
      !conditionAllowsCreate(
        state,
        operation,
        existing,
        "source_intent.views",
        context,
        limits
      )
    ) {
      return true;
    }
    if (existing === undefined) {
      degrade(state, ["source_intent.ownership"]);
      return putFact(state, limits, {
        kind,
        identity: { namespace: [resolved.schema], name: resolved.name },
        attributes: {
          checkOption: operation.checkOption ?? "none",
          creationOrdinal: state.operationCount,
          dependencyState: operation.dependencyState ?? "partial",
          definitionHash:
            operation.definitionHash ?? operation.statementFingerprint,
          ownerKnown: false,
          securityBarrier: operation.securityBarrier ?? false,
          securityInvoker: operation.securityInvoker ?? false
        },
        references: dependencyReferences(),
        evidence: [context.evidence]
      });
    }
    existing.attributes.definitionHash =
      operation.definitionHash ?? operation.statementFingerprint;
    existing.attributes.dependencyState =
      operation.dependencyState ?? "partial";
    replaceFactReferences(state, existing, dependencyReferences());
    if (operation.securityBarrier !== undefined) {
      existing.attributes.securityBarrier = operation.securityBarrier;
    }
    if (operation.securityInvoker !== undefined) {
      existing.attributes.securityInvoker = operation.securityInvoker;
    }
    if (operation.checkOption !== undefined) {
      existing.attributes.checkOption = operation.checkOption;
    }
    withEvidence(existing, context.evidence, limits);
    return true;
  }
  if (operation.action === "refresh") {
    degrade(state, ["source_intent.views"], "unsupported");
    return true;
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.views",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "set_schema" && operation.schema !== undefined) {
    return moveSourceRelation(state, operation, existing, resolved, operation.schema.value, context, limits);
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const target = { schema: resolved.schema, name: operation.renameTo.value };
    const conflict = redactedRelationConflict(state, target, fact => fact === existing);
    if (conflict !== undefined) {
      conditionAllowsCreate(state, operation, conflict, "source_intent.views", context, limits);
      return false;
    }
    const prior = {
      kind,
      namespace: [resolved.schema],
      name: resolved.name
    };
    const next = { ...prior, name: operation.renameTo.value };
    const relocations = new Map([[selectorKey(prior), next]]);
    if (!rewriteRelationRowTypeDependents(state, prior, next, {
      name: canonicalSourceIdentifier(operation.renameTo)
    }, relocations, context, limits)) return false;
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, context.evidence, limits);
    rewriteRelocatedReferences(state, relocations);
    rekey(state);
  } else if (operation.action === "alter") {
    if (operation.securityBarrier !== undefined) {
      existing.attributes.securityBarrier = operation.securityBarrier;
    }
    if (operation.securityInvoker !== undefined) {
      existing.attributes.securityInvoker = operation.securityInvoker;
    }
    if (operation.checkOption !== undefined) {
      existing.attributes.checkOption = operation.checkOption;
    }
    withEvidence(existing, context.evidence, limits);
  }
  return true;
}

function functionSignature(
  operation: PostgresFunctionSourceOperation
): string {
  return operation.identityArguments ??
    `sha256:${operation.signatureHash ?? sha256("")}`;
}

function mayShareRoutineIdentity(
  signature: readonly (string | undefined)[] | undefined,
  other: readonly (string | undefined)[] | undefined
): boolean {
  return signature === undefined || other === undefined ||
    (signature.length === other.length && signature.every((argument, index) =>
      argument === undefined || other[index] === undefined || argument === other[index]
    ));
}

function routineCallContract(attributes: Readonly<Record<string, DatabaseJsonValue>>): string {
  return typeof attributes.callableArgumentsHash === "string" && typeof attributes.routineKind === "string"
    ? `${attributes.routineKind}:${attributes.callableArgumentsHash}`
    : "";
}

function routineDefinitionFingerprint(fact: Pick<PostgresSourceIntentFact, "identity" | "attributes">): string {
  const definition = ["definitionHash", "bodyHash", "securityDefiner", "language", "searchPathState", "searchPath",
    "configurationHash", "returnIdentity", "callableArgumentsHash"].map(key => fact.attributes[key] ?? null);
  return sha256(canonicalDatabaseJson([fact.identity.namespace, fact.identity.name, ...definition]));
}

function relocateRoutine(
  state: MutableState,
  routine: MutableFact,
  prior: FactParent,
  next: FactParent,
  operation: PostgresFunctionSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): void {
  const dependents = [...(state.reverseReferences.get(selectorKey(prior))?.keys() ?? [])];
  const priorContract = routineCallContract(routine.attributes);
  routine.identity.name = next.name;
  routine.identity.namespace = [...next.namespace];
  routine.dialectDetail = explicitRenameDetail(operation, prior);
  withEvidence(routine, context.evidence, limits);
  for (const key of dependents) {
    const fact = state.facts.get(key);
    if (fact === undefined) continue;
    if (fact.identity.parent !== undefined) {
      fact.identity.parent = rewriteTarget(fact.identity.parent, prior, next);
    }
    fact.references = fact.references.map((reference) => {
      if (!sameTarget(reference.target, prior)) return reference;
      // The names in a string routine body are resolved when it executes.
      if (fact.kind === "function" && reference.relation === "executes") {
        degrade(state, ["source_intent.functions"]);
        return {
          ...reference,
          priorRoutineCallContract: reference.priorRoutineCallContract ?? priorContract
        };
      }
      return { ...reference, target: next };
    });
    refreshDerivedIdentity(fact);
  }
  rekey(state);
}

function applyFunction(
  state: MutableState,
  operation: PostgresFunctionSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const resolved = resolveQualified(
    state,
    operation.object,
    "source_intent.functions",
    context,
    limits
  );
  if (resolved === undefined) {
    return true;
  }
  const signature = functionSignature(operation);
  const existing = findSimple(
    state,
    "function",
    [resolved.schema],
    resolved.name,
    signature
  );
  if (operation.bodyCopiedFrom !== undefined) {
    const copy = operation.bodyCopiedFrom;
    const name = resolveQualified(state, copy.name, "source_intent.functions", context, limits);
    const facts = [...state.facts.values()];
    const possibleRoutines = (schema: string, routine: string, identity: string) => {
      const builtin = builtinRoutineIdentity(identity);
      return facts.filter(fact => fact.kind === "function" && fact.identity.namespace[0] === schema &&
        fact.identity.name === routine && mayShareRoutineIdentity(builtin,
          fact.identity.signature === undefined ? undefined : builtinRoutineIdentity(fact.identity.signature)));
    };
    const candidates = name ? possibleRoutines(name.schema, name.name, copy.identityArguments) : [];
    const source = candidates.length === 1 && candidates[0]?.identity.signature === copy.identityArguments
      ? candidates[0] : undefined;
    const collision = possibleRoutines(resolved.schema, resolved.name, signature).length > 0;
    const lookupMayBeShadowed = copy.unqualifiedHelpers && facts.some(fact =>
      fact.identity.namespace[0] !== "pg_catalog" && (
        (fact.kind === "type" && ["regprocedure", "text"].includes(fact.identity.name)) ||
        (fact.kind === "function" && ["md5", "quote_literal", "replace"].includes(fact.identity.name)) ||
        (["table", "view", "materialized_view", "foreign_table", "sequence"].includes(fact.kind) &&
          fact.identity.name === "pg_proc")
      ));
    if (!name || !source || collision || context.routineTypeLookupUncertain || lookupMayBeShadowed ||
        !findSimple(state, "schema", [], resolved.schema) || source.attributes.language !== "plpgsql" ||
        typeof source.attributes.bodyHash !== "string" || typeof source.attributes.definitionHash !== "string" ||
        typeof source.attributes.creationOrdinal !== "number") {
      degrade(state, ["source_intent.functions"]);
      return false;
    }
    const evidence: Evidence = {
      ...context.evidence,
      kind: "inferred",
      confidence: "may",
      detail: "A literal routine declaration uses quoted source text from an earlier PostgreSQL definition."
    };
    const { bodyCopiedFrom: _copy, ...declaration } = operation;
    if (!applyFunction(state, declaration, { ...context, evidence }, limits)) return false;
    const created = findSimple(state, "function", [resolved.schema], resolved.name, signature);
    if (created === undefined) return false;
    replaceFactReferences(state, created, [...created.references, {
      relation: "references",
      target: { kind: "function", namespace: [name.schema], name: name.name, signature: copy.identityArguments },
      siteEvidence: [evidence],
      copiedRoutineSource: {
        creationOrdinal: source.attributes.creationOrdinal,
        definitionFingerprint: routineDefinitionFingerprint(source)
      }
    }]);
    recordSourceCatalogTransitions(state, operation, { ...context, evidence }, false, limits);
    return true;
  }
  if (operation.copiedDefinitionFrom !== undefined) {
    const originalName = resolveQualified(state, operation.copiedDefinitionFrom, "source_intent.functions", context, limits);
    const builtinSignature = builtinRoutineIdentity(signature);
    const possibleBuiltinNames = new Set(builtinSignature?.flatMap(name => name ? [name.replace(/\[\]$/u, "")] : []));
    const aliasesMayBeShadowed = [...state.facts.values()].some(fact => fact.kind === "type" &&
      fact.identity.namespace[0] !== "pg_catalog" && possibleBuiltinNames.has(fact.identity.name));
    const matchesSignature = (fact: MutableFact): boolean => {
      if (fact.identity.signature === signature) return true;
      if (builtinSignature === undefined || fact.identity.signature === undefined) return false;
      const candidate = builtinRoutineIdentity(fact.identity.signature);
      return candidate !== undefined && builtinSignature.length === candidate.length &&
        builtinSignature.every((name, index) => name !== undefined && name === candidate[index]);
    };
    const routinesAt = (namespace: string, name: string) => [...state.facts.values()].filter(fact =>
      fact.kind === "function" && fact.identity.namespace[0] === namespace && fact.identity.name === name && matchesSignature(fact));
    const originals = originalName ? routinesAt(originalName.schema, originalName.name) : [];
    const original = originals.length === 1 ? originals[0] : undefined;
    const helperMayBeShadowed = operation.unqualifiedCopyHelpers && [...state.facts.values()].some(fact =>
      fact.identity.namespace[0] !== "pg_catalog" &&
      (fact.kind === "function" && ["pg_get_functiondef", "replace"].includes(fact.identity.name) ||
       fact.kind === "type" && fact.identity.name === "regprocedure"));
    if (!original || !originalName || original.identity.signature === undefined || existing ||
        context.routineHeaderQuotingUncertain || context.routineTypeLookupUncertain || aliasesMayBeShadowed ||
        !findSimple(state, "schema", [], resolved.schema) ||
        routinesAt(resolved.schema, resolved.name).length !== 0 || helperMayBeShadowed ||
        original.attributes.routineKind !== operation.routineKind ||
        typeof original.attributes.creationOrdinal !== "number" || typeof original.attributes.definitionHash !== "string") {
      degrade(state, ["source_intent.functions"]);
      return false;
    }
    const evidence: Evidence = {
      ...context.evidence,
      kind: "inferred",
      confidence: "may",
      detail: "A literal replacement of the PostgreSQL definition header proposes this routine identity."
    };
    const { copiedDefinitionFrom: _copied, unqualifiedCopyHelpers: _helpers, ...creation } = operation;
    const { language, securityDefiner, returnIdentity, argumentNames, requiredArgumentNames,
      minPositionalArguments, maxPositionalArguments } = original.attributes;
    const identifiers = (names: DatabaseJsonValue | undefined) => Array.isArray(names)
      ? names.filter((name): name is string => typeof name === "string").map(value => ({ value, quoted: false }))
      : undefined;
    const names = identifiers(argumentNames);
    const requiredNames = identifiers(requiredArgumentNames);
    const declaration: PostgresFunctionSourceOperation = {
      ...creation,
      identityArguments: original.identity.signature,
      signatureHash: sha256(original.identity.signature),
      ...(typeof language === "string" ? { language: { value: language, quoted: false } } : {}),
      ...(typeof securityDefiner === "boolean" ? { securityMode: securityDefiner ? "definer" : "invoker" } : {}),
      ...(typeof returnIdentity === "string" ? { returnIdentity } : {}),
      ...(names ? { argumentNames: names } : {}),
      ...(requiredNames ? { requiredArgumentNames: requiredNames } : {}),
      ...(typeof minPositionalArguments === "number" && typeof maxPositionalArguments === "number"
        ? { positionalArity: { min: minPositionalArguments, max: maxPositionalArguments } }
        : {})
    };
    if (!applyFunction(state, declaration, { ...context, evidence }, limits)) return false;
    const created = findSimple(state, "function", [resolved.schema], resolved.name, original.identity.signature);
    if (created === undefined) return false;
    // Keep the relation tied to the source definition that the migration read.
    // A later routine with the same name/signature need not be that definition.
    replaceFactReferences(state, created, [{
      relation: "references",
      target: { kind: "function", namespace: [originalName.schema], name: originalName.name, signature: original.identity.signature },
      siteEvidence: [evidence],
      copiedRoutineSource: {
        creationOrdinal: original.attributes.creationOrdinal,
        definitionFingerprint: routineDefinitionFingerprint(original)
      }
    }]);
    recordSourceCatalogTransitions(state, declaration, { ...context, evidence }, false, limits);
    return true;
  }

  const dependencyReferences = (): FactReference[] => {
    if (operation.dependencyState === "partial") {
      degrade(state, ["source_intent.functions"]);
    }
    const references: FactReference[] = [];
    for (const dependency of operation.dependencies ?? []) {
      const targetName = resolveQualified(
        state,
        dependency.target,
        "source_intent.functions",
        context,
        limits
      );
      if (targetName === undefined) continue;
      const allowedKinds = dependency.relation === "executes"
        ? ["function", "procedure"]
        : dependency.relation === "refreshes"
          ? ["materialized_view"]
          : ["materialized_view", "table", "view"];
      const candidates = [...state.facts.values()].filter((fact) =>
        allowedKinds.includes(fact.kind) &&
        fact.identity.namespace[0] === targetName.schema &&
        fact.identity.name === targetName.name
      );
      const positions = dependency.callSites;
      const positionalMatches = candidates.filter(fact =>
        typeof fact.attributes.minPositionalArguments !== "number" || typeof fact.attributes.maxPositionalArguments !== "number" ||
        positions?.some(site => site.argumentCount >= Number(fact.attributes.minPositionalArguments) &&
          site.argumentCount <= Number(fact.attributes.maxPositionalArguments)));
      let target = candidates[0];
      if (candidates.length === 0) {
        degrade(state, ["source_intent.functions"]);
        const frontierKind = dependency.relation === "executes"
          ? "routine_frontier"
          : dependency.relation === "refreshes"
            ? "materialized_view_frontier"
            : "relation_frontier";
        target = findSimple(
          state,
          frontierKind,
          [targetName.schema],
          targetName.name
        );
        if (target === undefined) {
          const frontier: MutableFact = {
            kind: frontierKind,
            identity: {
              namespace: [targetName.schema],
              name: targetName.name
            },
            attributes: {
              creationOrdinal: state.operationCount,
              existenceConfidence: "may",
              frontierReason: "referenced_object_not_in_source_baseline"
            },
            references: [],
            evidence: [context.evidence]
          };
          if (!putFact(state, limits, frontier)) continue;
          target = frontier;
        }
      } else if (candidates.length !== 1) {
        if (dependency.relation !== "executes" || !positions?.length || positionalMatches.length !== 1) {
          degrade(state, ["source_intent.functions"]);
          continue;
        }
        target = positionalMatches[0];
      }
      if (target === undefined) continue;
      const min = target.attributes.minPositionalArguments;
      const max = target.attributes.maxPositionalArguments;
      const location = context.evidence.location;
      const sites = dependency.callSites;
      const sourceCall = dependency.relation === "executes" && target.kind === "function" &&
        ["sql", "plpgsql"].includes(operation.language?.value ?? "") &&
        context.evidence.kind === "extracted" && typeof min === "number" && typeof max === "number" &&
        sites?.length && sites.every(site => site.argumentCount >= min && site.argumentCount <= max) && location !== undefined;
      const physical = dependency.target.parts.length === 2 && !target.kind.endsWith("_frontier");
      const evidenceSites = sourceCall ? sites : dependency.referenceSites;
      references.push({
        runtimeName: true,
        ...(evidenceSites?.length && location ? { siteEvidence: evidenceSites.map(site => ({
          ...context.evidence, kind: sourceCall ? "resolved" as const : "extracted" as const, confidence: physical && (sourceCall || dependency.relation !== "executes") ? "confirmed" as const : "may" as const,
          extractorId: POSTGRES_SOURCE_INTENT_REDUCER_ID, extractorVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
          detail: sourceCall ? "Qualified static routine call matches the source declaration and positional argument count." :
            "Static routine body names this dependency at the recorded source position.",
          location: { path: location.path, startLine: location.startLine + site.lineOffset,
            startColumn: site.column + (site.lineOffset === 0 ? location.startColumn - 1 : 0) }
        })) } : {}),
        relation: dependency.relation,
        target: {
          kind: target.kind,
          namespace: [...target.identity.namespace],
          name: target.identity.name,
          ...(target.identity.signature === undefined
            ? {}
            : { signature: target.identity.signature })
        }
      });
    }
    return references;
  };
  if (operation.action === "create" ||
    operation.action === "create_or_replace") {
    if (
      operation.action === "create" &&
      !conditionAllowsCreate(
        state,
        operation,
        existing,
        "source_intent.functions",
        context,
        limits
      )
    ) {
      return true;
    }
    const priorResult = existing?.attributes.returnIdentity;
    const returnsBuiltinTrigger = routineDeclaresBuiltinTrigger(state, operation.returnIdentity);
    if (operation.action === "create_or_replace" && existing?.attributes.returnsBuiltinTrigger === true &&
        operation.returnIdentity !== undefined && !returnsBuiltinTrigger &&
        unqualifiedTriggerResult(operation.returnIdentity)) {
      degrade(state, ["source_intent.functions"]);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_ROUTINE_RETURN_REPLACEMENT_UNRESOLVED",
        "warning",
        "An unqualified trigger return type cannot be bound to the accepted routine result under the current search path.",
        context.location
      ));
      return false;
    }
    if (operation.action === "create_or_replace" && typeof priorResult === "string" &&
        operation.returnIdentity !== undefined && priorResult !== operation.returnIdentity) {
      const before = knownRoutineResultType(state, priorResult, context);
      const after = knownRoutineResultType(state, operation.returnIdentity, context);
      if (before !== undefined && after !== undefined && before !== after) {
        degrade(state, ["source_intent.functions"], "failed");
        addDiagnostic(state, limits, diagnostic(
          "POSTGRES_SOURCE_ROUTINE_RETURN_REPLACEMENT_INVALID",
          "error",
          "A routine replacement changes the accepted return type or set-returning contract.",
          context.location
        ));
        return false;
      }
    }
    const dependencyOwner = existing ?? {
      kind: "function",
      identity: {
        namespace: [resolved.schema],
        name: resolved.name,
        signature
      },
      attributes: {},
      references: [],
      evidence: [context.evidence]
    } satisfies MutableFact;
    const typeDependencies = resolveTypeDependencies(
      state,
      (operation.typeDependencies ?? []).map((dependency) => ({
        selector: dependency.selector,
        relation: dependency.role === "argument"
          ? "argument_type" as const
          : "result_type" as const,
        position: dependency.position
      })),
      dependencyOwner,
      context,
      limits
    );
    if (typeDependencies === undefined) return false;
    if (existing === undefined) {
      degrade(state, ["source_intent.ownership"]);
      const modifiedRoutineDefaults = [...state.facts.values()].filter((fact) =>
        fact.kind === "default_privilege" &&
        ["function", "procedure", "routine"].includes(
          String(fact.attributes.targetKind)
        ) &&
        (
          fact.attributes.schema === null ||
          fact.attributes.schema === resolved.schema
        )
      );
      const defaultExecuteState = modifiedRoutineDefaults.length === 0
        ? "public_execute"
        : "creator_unresolved";
      const created = putFact(state, limits, {
        kind: "function",
        identity: {
          namespace: [resolved.schema],
          name: resolved.name,
          signature
        },
        attributes: {
          bodyHash: operation.bodyHash ?? null,
          bodyReferenceState:
            operation.bodyReferenceState ?? "unresolved",
          dependencyState: operation.dependencyState ?? "partial",
          configurationHash: operation.configurationHash ?? null,
          creationOrdinal: state.operationCount,
          definitionHash:
            operation.definitionHash ?? operation.statementFingerprint,
          defaultExecuteState,
          ownerKnown: false,
          language: operation.language?.value ?? null,
          ...(operation.positionalArity ? { minPositionalArguments: operation.positionalArity.min, maxPositionalArguments: operation.positionalArity.max } : {}),
          argumentNames:
            operation.argumentNames?.map((item) => item.value) ?? [],
          ...(operation.requiredArgumentNames === undefined ? {} : { requiredArgumentNames: operation.requiredArgumentNames.map(item => item.value) }),
          returnIdentity: operation.returnIdentity ?? null,
          ...(returnsBuiltinTrigger ? { returnsBuiltinTrigger: true } : {}),
          routineKind: operation.routineKind,
          ...(operation.callableArgumentsHash === undefined ? {} : { callableArgumentsHash: operation.callableArgumentsHash }),
          searchPath: operation.searchPath?.map((item) => item.value) ?? [],
          searchPathState: operation.searchPathState ?? "not_set",
          typeDependencies: typeDependencies.details,
          securityDefiner: operation.securityMode === "definer"
        },
        references: [
          ...dependencyReferences(),
          ...typeDependencies.references
        ],
        evidence: [context.evidence]
      });
      if (!created) {
        return false;
      }
      if (defaultExecuteState === "creator_unresolved") {
        degrade(state, [
          "source_intent.default_privileges",
          "source_intent.object_privileges"
        ]);
        return true;
      }
      const target = objectParent("function", resolved, signature);
      const grantName = canonicalDatabaseJson([
        target.kind,
        target.namespace,
        target.name,
        target.signature ?? null,
        "public"
      ]);
      return putFact(state, limits, {
        kind: "grant",
        identity: {
          namespace: [...target.namespace],
          name: grantName,
          parent: target
        },
        attributes: {
          grantee: "public",
          grantOption: false,
          origin: "postgres_default",
          privileges: ["EXECUTE"],
          targetKind: "function"
        },
        references: [{ relation: "grants_on", target }],
        evidence: [context.evidence]
      });
    }
    existing.attributes.argumentNames = operation.argumentNames?.map(item => item.value) ?? [];
    if (operation.callableArgumentsHash === undefined) delete existing.attributes.callableArgumentsHash;
    else existing.attributes.callableArgumentsHash = operation.callableArgumentsHash;
    if (operation.requiredArgumentNames) {
      existing.attributes.requiredArgumentNames = operation.requiredArgumentNames.map(item => item.value);
    } else {
      delete existing.attributes.requiredArgumentNames;
    }
    if (operation.positionalArity) {
      existing.attributes.minPositionalArguments = operation.positionalArity.min;
      existing.attributes.maxPositionalArguments = operation.positionalArity.max;
    } else {
      delete existing.attributes.minPositionalArguments;
      delete existing.attributes.maxPositionalArguments;
    }
    existing.attributes.definitionHash =
      operation.definitionHash ?? operation.statementFingerprint;
    if (operation.returnIdentity !== undefined) {
      existing.attributes.returnIdentity = operation.returnIdentity;
      if (returnsBuiltinTrigger) existing.attributes.returnsBuiltinTrigger = true;
      else delete existing.attributes.returnsBuiltinTrigger;
    }
    if (operation.bodyHash !== undefined) {
      existing.attributes.bodyHash = operation.bodyHash;
    }
    if (operation.bodyReferenceState !== undefined) {
      existing.attributes.bodyReferenceState = operation.bodyReferenceState;
    }
    if (operation.dependencyState !== undefined) {
      existing.attributes.dependencyState = operation.dependencyState;
    }
    const retainedBodyReferences = operation.dependencyState === undefined
      ? existing.references.filter((reference) => !isTypeReference(reference))
      : dependencyReferences();
    existing.attributes.typeDependencies = typeDependencies.details;
    replaceFactReferences(state, existing, [
      ...retainedBodyReferences,
      ...typeDependencies.references
    ]);
    if (operation.language !== undefined) {
      existing.attributes.language = operation.language.value;
    }
    if (operation.securityMode !== undefined) {
      existing.attributes.securityDefiner =
        operation.securityMode === "definer";
    }
    if (operation.searchPathState !== undefined) {
      existing.attributes.searchPathState = operation.searchPathState;
      existing.attributes.searchPath =
        operation.searchPath?.map((item) => item.value) ?? [];
      existing.attributes.configurationHash =
        operation.configurationHash ?? null;
    }
    withEvidence(existing, context.evidence, limits);
    return true;
  }
  if (operation.action === "set_schema" && operation.schema !== undefined) {
    const schema = operation.schema.value;
    const builtinSignature = builtinRoutineIdentity(signature);
    const conflicts = [...state.facts.values()].some((fact) =>
      fact.kind === "function" && fact.identity.name === resolved.name &&
      fact !== existing && fact.identity.namespace[0] === schema &&
      mayShareRoutineIdentity(
        builtinSignature,
        fact.identity.signature === undefined ? undefined : builtinRoutineIdentity(fact.identity.signature)
      )
    );
    if (operation.object.parts.length !== 2 || existing === undefined ||
        existing.attributes.routineKind !== operation.routineKind ||
        findExactTopLevel(state, "schema", [], schema) === undefined ||
        conflicts) {
      degrade(state, ["source_intent.functions"], "failed");
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_ROUTINE_SCHEMA_MOVE_UNRESOLVED",
        "warning",
        "A routine schema move could not be matched to an accepted source identity and free destination.",
        context.location
      ));
      return false;
    }
    if (schema === resolved.schema) return true;
    const prior = objectParent("function", resolved, signature);
    const next = objectParent("function", { schema, name: resolved.name }, signature);
    relocateRoutine(state, existing, prior, next, operation, context, limits);
    recordSourceCatalogTransitions(state, operation, context, false, limits);
    return true;
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.functions",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    const target = objectParent("function", resolved, signature);
    const dependents = [...(state.reverseReferences.get(selectorKey(target))?.keys() ?? [])]
      .map((key) => state.facts.get(key)).filter((fact) => fact !== undefined);
    const triggers = dependents.filter((fact) => fact.kind === "trigger" && fact.references.some((reference) =>
      reference.relation === "executes" && !reference.runtimeName && sameTarget(reference.target, target)));
    if (triggers.length > 0 && (!operation.cascade ||
        triggers.some((trigger) => trigger.identity.parent?.kind === "relation_frontier" || isConditionalRelationFact(trigger)))) {
      const proven = triggers.some((trigger) => trigger.identity.parent?.kind !== "relation_frontier" &&
        !isConditionalRelationFact(trigger));
      if (!operation.cascade && proven && state.transaction !== undefined) state.transactionAborted = context.location;
      degrade(state, ["source_intent.functions", "source_intent.triggers"]);
      addDiagnostic(state, limits, diagnostic(
        !operation.cascade && proven ? "POSTGRES_SOURCE_ROUTINE_DROP_RESTRICTED" : "POSTGRES_SOURCE_ROUTINE_DROP_DEPENDENCY_UNCERTAIN",
        "error",
        !operation.cascade && proven
          ? "An accepted trigger depends on this routine, which cannot be dropped under RESTRICT."
          : "The routine drop has an unproven trigger dependency.",
        context.location
      ));
      return false;
    }
    for (const dependent of dependents) {
      if ((dependent.kind === "grant" || dependent.kind === "ownership") &&
          dependent.identity.parent !== undefined &&
          sameTarget(dependent.identity.parent, target)) {
        deleteFact(state, dependent);
      }
    }
    for (const trigger of triggers) {
      deleteFact(state, trigger);
      const parent = trigger.identity.parent;
      if (parent?.namespace[0] === undefined) continue;
      recordSourceCatalogTransitions(state, {
        family: "trigger", action: "drop", condition: operation.condition, formatVersion: operation.formatVersion,
        ordinal: operation.ordinal, statementFingerprint: operation.statementFingerprint,
        object: { value: trigger.identity.name, quoted: true },
        table: { parts: [{ value: parent.namespace[0], quoted: true }, { value: parent.name, quoted: true }] }
      }, context, false, limits);
    }
    deleteFact(state, existing);
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const prior = objectParent("function", resolved, signature);
    const next = { ...prior, name: operation.renameTo.value };
    relocateRoutine(state, existing, prior, next, operation, context, limits);
  } else if (operation.action === "alter") {
    if (operation.securityMode !== undefined) {
      existing.attributes.securityDefiner =
        operation.securityMode === "definer";
    }
    if (operation.searchPathState !== undefined) {
      existing.attributes.searchPathState = operation.searchPathState;
      existing.attributes.searchPath =
        operation.searchPath?.map((item) => item.value) ?? [];
      existing.attributes.configurationHash =
        operation.configurationHash ?? null;
    }
    withEvidence(existing, context.evidence, limits);
  }
  return true;
}

function triggerFact(
  state: MutableState,
  table: ResolvedName,
  name: string
): MutableFact | undefined {
  return [...state.facts.values()].find((fact) =>
    fact.kind === "trigger" &&
    fact.identity.parent?.namespace[0] === table.schema &&
    fact.identity.parent.name === table.name &&
    fact.identity.name === name
  );
}

function applyTrigger(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "trigger" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const table = resolveQualified(
    state,
    operation.table,
    "source_intent.triggers",
    context,
    limits
  );
  if (table === undefined) {
    return true;
  }
  if (sourceNamespaceUncertain(state, operation.table, table, relationRowTypeKinds)) {
    degrade(state, ["source_intent.triggers"]);
    addDiagnostic(state, limits, diagnostic(
      "POSTGRES_SOURCE_TRIGGER_NAMESPACE_UNRESOLVED",
      "warning",
      "The unqualified trigger relation has no proven source search-path binding.",
      context.location
    ));
    return false;
  }
  const candidates = relationRowTypeKinds.flatMap((kind) => {
    const relation = findExactTopLevel(state, kind, [table.schema], table.name);
    return relation === undefined ? [] : [relation];
  });
  const parent = candidates.length === 1 ? candidates[0] :
    candidates.length === 0 ? uniqueExactRelationParent(state, table) : undefined;
  if (parent === undefined) {
    if (candidates.length === 0 && operation.action === "set_user_enabled" &&
        operation.condition === "if_exists") return true;
    degrade(state, ["source_intent.triggers"], "failed");
    recordMechanicalReason(
      state,
      "PG_SOURCE_TRIGGER_PARENT_TABLE_ABSENT", context.location
    );
    return false;
  }
  if (parent.kind === "relation_frontier") {
    degrade(state, ["source_intent.triggers"]);
  }
  if (operation.action === "set_user_enabled") {
    if (parent.kind === "partitioned_table" && !operation.only) {
      degrade(state, ["source_intent.triggers"]);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_TRIGGER_CLONES_UNRESOLVED",
        "warning",
        "The source catalog cannot identify all cloned triggers in the target table partitions.",
        context.location
      ));
    }
    // The reducer tracks explicit triggers directly and models internal constraint
    // triggers through their owning constraints.
    for (const trigger of state.facts.values()) {
      if (trigger.kind === "trigger" && trigger.identity.parent?.namespace[0] === table.schema &&
          trigger.identity.parent.name === table.name) {
        trigger.attributes.enabled = operation.enabled;
        withEvidence(trigger, context.evidence, limits);
      }
    }
    return true;
  }
  const existing = triggerFact(state, table, operation.object.value);
  if (operation.action === "create") {
    const view = parent.kind === "view";
    const instead = operation.timing === "instead_of";
    const row = operation.granularity === "row";
    const truncate = operation.events?.includes("truncate");
    const knownManagedTable = parent.kind === "relation_frontier" &&
      typeof parent.attributes.frontierReason === "string" &&
      parent.attributes.frontierReason === managedSupabaseRelationReason(table);
    if (parent.kind === "materialized_view" || (row && truncate) || (!row && operation.whenUsesRowVariables) ||
        (operation.usesTransitionRelations && (view || operation.timing !== "after" ||
          operation.updateColumns !== undefined || operation.events?.length !== 1)) ||
        (instead && (!row || truncate || operation.updateColumns !== undefined || operation.partialColumnDependencies)) ||
        ((parent.kind !== "relation_frontier" || knownManagedTable) && (view ? instead !== row || truncate : instead))) {
      degrade(state, ["source_intent.triggers"]);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_TRIGGER_RELATION_SHAPE_INVALID",
        "error",
        "The trigger timing, event, or firing level is incompatible with the accepted relation kind.",
        context.location
      ));
      return false;
    }
    if (!operation.replace && !conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.triggers",
      context,
      limits
    )) {
      return true;
    }
    const fact = childFact(
      "trigger",
      operation.object.value,
      table,
      {
        definitionHash:
          operation.definitionHash ?? operation.statementFingerprint,
        enabled: operation.enabled ?? "origin",
        events: operation.events ?? [],
        granularity: operation.granularity ?? "statement",
        ...(operation.updateColumns === undefined ? {} : { columns: operation.updateColumns.map((column) => column.value) }),
        ...(operation.partialColumnDependencies ? { columnDependencies: "partial" } : {}),
        timing: operation.timing ?? "after"
      },
      context.evidence,
      parent.kind
    );
    if (operation.routine !== undefined) {
      const routine = resolveQualified(
        state,
        operation.routine,
        "source_intent.triggers",
        context,
        limits
      );
      if (routine !== undefined) {
        if (sourceNamespaceUncertain(state, operation.routine, routine, ["function"])) {
          degrade(state, ["source_intent.triggers"]);
          addDiagnostic(state, limits, diagnostic(
            "POSTGRES_SOURCE_TRIGGER_NAMESPACE_UNRESOLVED",
            "warning",
            "The unqualified trigger handler has no proven source search-path binding.",
            context.location
          ));
          return false;
        }
        const routines = [...state.facts.values()].filter((item) =>
          item.kind === "function" &&
          item.identity.namespace[0] === routine.schema &&
          item.identity.name === routine.name
        );
        const triggerFunctions = routines.filter((item) =>
          item.attributes.routineKind === "function" && item.identity.signature === "" &&
          item.attributes.returnsBuiltinTrigger === true);
        const selected = triggerFunctions.length === 1 ? triggerFunctions[0] : undefined;
        if (selected !== undefined) {
          fact.references.push({
            relation: "executes",
            target: {
              kind: "function",
              namespace: [routine.schema],
              name: routine.name,
              signature: ""
            }
          });
        } else if (routines.some((item) => item.identity.signature === "" &&
          item.attributes.routineKind === "function" && unqualifiedTriggerResult(item.attributes.returnIdentity))) {
          degrade(state, ["source_intent.triggers"]);
          addDiagnostic(state, limits, diagnostic(
            "POSTGRES_SOURCE_TRIGGER_ROUTINE_RETURN_UNRESOLVED",
            "warning",
            "The routine return name cannot be bound to the system trigger type under the source search path.",
            context.location
          ));
          return false;
        } else if (routines.length > 0 && !routines.some((item) =>
          item.identity.signature === "" && item.attributes.returnIdentity === null)) {
          degrade(state, ["source_intent.triggers"]);
          addDiagnostic(state, limits, diagnostic(
            "POSTGRES_SOURCE_TRIGGER_ROUTINE_INCOMPATIBLE",
            "error",
            "The accepted routine declarations do not prove a zero-argument function returning trigger.",
            context.location
          ));
          return false;
        } else {
          degrade(state, ["source_intent.triggers"]);
        }
      }
    }
    return putFact(state, limits, fact);
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.triggers",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    deleteFact(state, existing);
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const prior = {
      kind: "trigger",
      namespace: [table.schema],
      name: operation.object.value
    };
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, context.evidence, limits);
    rekey(state);
  } else if (
    operation.action === "enable" ||
    operation.action === "disable"
  ) {
    existing.attributes.enabled =
      operation.enabled ?? (operation.action === "enable"
        ? "origin"
        : "disabled");
    withEvidence(existing, context.evidence, limits);
  } else if (operation.action === "alter") {
    if (operation.enabled !== undefined) {
      existing.attributes.enabled = operation.enabled;
    }
    withEvidence(existing, context.evidence, limits);
  }
  return true;
}

function applyExtension(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "extension" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const existing = [...state.facts.values()].find((fact) =>
    fact.kind === "extension" &&
    fact.identity.name === operation.object.value
  );
  if (operation.action === "create") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.extensions",
      context,
      limits
    )) {
      return true;
    }
    const schema = operation.schema?.parts.at(-1)?.value;
    if (schema === undefined) {
      degrade(state, ["source_intent.extensions"]);
    }
    degrade(state, ["source_intent.ownership"]);
    return putFact(state, limits, {
      kind: "extension",
      identity: {
        namespace: schema === undefined ? [] : [schema],
        name: operation.object.value
      },
      attributes: {
        definitionHash:
          operation.definitionHash ?? operation.statementFingerprint,
        ownerKnown: false,
        versionHash: operation.versionHash ?? null
      },
      references: [],
      evidence: [context.evidence]
    });
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.extensions",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    deleteFact(state, existing);
  } else if (operation.action === "update") {
    existing.attributes.versionHash = operation.versionHash ?? null;
    withEvidence(existing, context.evidence, limits);
  } else if (operation.action === "alter") {
    const schema = operation.schema?.parts.at(-1)?.value;
    if (schema === undefined) {
      degrade(state, ["source_intent.extensions"]);
    } else {
      existing.identity.namespace = [schema];
      withEvidence(existing, context.evidence, limits);
      rekey(state);
    }
  }
  return true;
}

function applyRole(
  state: MutableState,
  operation: PostgresRoleSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const existing = findSimple(state, "role", [], operation.object.value);
  if (operation.action === "create") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.roles",
      context,
      limits
    )) {
      return true;
    }
    return putFact(state, limits, {
      kind: "role",
      identity: { namespace: [], name: operation.object.value },
      attributes: {
        bypassRls: operation.bypassRls ?? null,
        inherit: operation.inherit ?? null,
        login: operation.login ?? null,
        superuser: operation.superuser ?? null
      },
      references: [],
      evidence: [context.evidence]
    });
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.roles",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    deleteFact(state, existing);
    for (const fact of [...state.facts.values()]) {
      const serialized = canonicalDatabaseJson(
        fact.attributes as unknown as DatabaseJsonValue
      );
      if (
        serialized.includes(JSON.stringify(operation.object.value)) &&
        ["role_membership", "grant", "ownership"].includes(fact.kind)
      ) {
        deleteFact(state, fact);
      }
    }
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const prior = operation.object.value;
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, {
      kind: "role",
      namespace: [],
      name: prior
    });
    withEvidence(existing, context.evidence, limits);
    for (const fact of state.facts.values()) {
      for (const attribute of [
        "grantee",
        "member",
        "owner",
        "role",
        "forRole"
      ]) {
        if (fact.attributes[attribute] === prior) {
          fact.attributes[attribute] = operation.renameTo.value;
        }
      }
      refreshDerivedIdentity(fact);
    }
    rekey(state);
  } else if (operation.action === "alter") {
    for (const attribute of [
      "bypassRls",
      "inherit",
      "login",
      "superuser"
    ] as const) {
      const value = operation[attribute];
      if (value !== undefined) {
        existing.attributes[attribute] = value;
      }
    }
    withEvidence(existing, context.evidence, limits);
  }
  return true;
}

function applyMembership(
  state: MutableState,
  operation: PostgresRoleMembershipSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  for (const role of operation.roles) {
    for (const member of operation.members) {
      const name = canonicalDatabaseJson([role.value, member.value]);
      const existing = findSimple(state, "role_membership", [], name);
      if (operation.action === "revoke") {
        if (existing !== undefined) {
          deleteFact(state, existing);
        } else {
          degrade(state, ["source_intent.role_memberships"]);
        }
        continue;
      }
      if (existing === undefined) {
        if (!putFact(state, limits, {
          kind: "role_membership",
          identity: { namespace: [], name },
          attributes: {
            adminOption: operation.adminOption ?? false,
            inheritOption: operation.inheritOption ?? null,
            member: member.value,
            role: role.value,
            setOption: operation.setOption ?? null
          },
          references: [],
          evidence: [context.evidence]
        })) {
          return false;
        }
      } else {
        existing.attributes.adminOption =
          operation.adminOption ?? existing.attributes.adminOption ?? false;
        if (operation.inheritOption !== undefined) {
          existing.attributes.inheritOption = operation.inheritOption;
        }
        if (operation.setOption !== undefined) {
          existing.attributes.setOption = operation.setOption;
        }
        withEvidence(existing, context.evidence, limits);
      }
    }
  }
  return true;
}

function targetKindToFactKind(kind: string): string {
  switch (kind) {
    case "function":
    case "procedure":
    case "routine":
      return "function";
    default:
      return kind;
  }
}

function resolveGrantTargets(
  state: MutableState,
  operation: PostgresGrantSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): readonly FactParent[] | undefined {
  const kind = targetKindToFactKind(operation.targetKind);
  const tableGrantKinds = ["table", "view", "materialized_view", "foreign_table", "partitioned_table"];
  const accepts = (fact: MutableFact): boolean => kind === "table"
    ? tableGrantKinds.includes(fact.kind)
    : fact.kind === kind;
  const rejectsGrant = (code: string, message: string): undefined => {
    degrade(state, ["source_intent.object_privileges"]);
    addDiagnostic(state, limits, diagnostic(code, "error", message, context.location));
    return undefined;
  };
  const invalidRelationPrivileges = (): undefined => rejectsGrant(
    "POSTGRES_SOURCE_RELATION_GRANT_PRIVILEGE_INVALID",
    "The privilege list is incompatible with the relation target."
  );
  if (kind === "table") {
    const allowed = [...privilegeSet("table", ["ALL"]), "MAINTAIN"];
    if (operation.privileges.some((privilege) =>
      privilege !== "ALL" && !allowed.includes(privilege) &&
      !(privilege === "USAGE" && operation.allInSchemas === undefined)
    )) return invalidRelationPrivileges();
  }
  if (operation.targetKind === "type") {
    const result: FactParent[] = [];
    let unresolved = false;
    for (const target of operation.targets) {
      const selected = typeFactForQualified(state, target, context, limits);
      if (selected?.fact === undefined) {
        unresolved = true;
        degrade(state, [
          "source_intent.object_privileges",
          "source_intent.types"
        ]);
        continue;
      }
      result.push({
        kind: "type",
        namespace: [...selected.fact.identity.namespace],
        name: selected.fact.identity.name
      });
    }
    return unresolved ? [] : result;
  }
  if (operation.allInSchemas !== undefined) {
    const schemas = new Set(operation.allInSchemas.map((schema) =>
      schema.parts.at(-1)?.value
    ).filter((value): value is string => value !== undefined));
    if (
      operation.allInSchemas.some((schema) =>
        schema.parts.length !== 1
      )
    ) {
      degrade(state, ["source_intent.object_privileges"]);
    }
    const facts = [...state.facts.values()];
    const matching = facts
      .filter((fact) =>
        accepts(fact) && schemas.has(fact.identity.namespace[0] ?? "")
      );
    if (kind === "table") {
      const knownSchemas = new Set(facts.flatMap((fact) =>
        fact.kind === "schema" ? [fact.identity.name] :
          accepts(fact) && fact.identity.namespace[0] !== undefined ? [fact.identity.namespace[0]] : []
      ));
      if ([...schemas].some((schema) => !knownSchemas.has(schema))) {
        return rejectsGrant(
          "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED",
          "The complete schema list of the grant could not be bound to accepted source state."
        );
      }
      const relationNames = new Set<string>();
      for (const fact of matching) {
        const identity = canonicalDatabaseJson([fact.identity.namespace, fact.identity.name]);
        if (relationNames.has(identity)) {
          return rejectsGrant(
            "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED",
            "Conflicting source relations prevent binding the complete grant target list."
          );
        }
        relationNames.add(identity);
      }
      if (facts.some((fact) => ["index", "sequence"].includes(fact.kind) &&
          relationNames.has(canonicalDatabaseJson([fact.identity.namespace, fact.identity.name])))) {
        return rejectsGrant(
          "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED",
          "Conflicting source relations prevent binding the complete grant target list."
        );
      }
    }
    return matching.map((fact) => ({
        kind: fact.kind,
        namespace: fact.identity.namespace,
        name: fact.identity.name,
        ...(fact.identity.signature === undefined
          ? {}
          : { signature: fact.identity.signature })
      }));
  }
  const result: FactParent[] = [];
  const frontiers = new Map<string, MutableFact>();
  for (const [targetIndex, target] of operation.targets.entries()) {
    const resolved = operation.targetKind === "schema"
      ? target.parts.length === 1
        ? { schema: "", name: target.parts[0]?.value ?? "" }
        : undefined
      : resolveQualified(
          state,
          target,
          "source_intent.object_privileges",
          context,
          limits
        );
    if (resolved === undefined) {
      if (kind === "table") return undefined;
      continue;
    }
    const namespace = operation.targetKind === "schema"
      ? []
      : [resolved.schema];
    const frontierKind = kind === "table"
      ? "relation_frontier"
      : kind === "function"
        ? "routine_frontier"
        : undefined;
    const matchesIdentity = (fact: MutableFact): boolean =>
      fact.identity.name === resolved.name &&
      (
        operation.targetIdentityArguments?.[targetIndex] === undefined ||
        fact.identity.signature ===
          operation.targetIdentityArguments[targetIndex]
      ) &&
      canonicalDatabaseJson(fact.identity.namespace) ===
        canonicalDatabaseJson(namespace);
    const matching = [...state.facts.values()].filter((fact) =>
      (accepts(fact) || fact.kind === frontierKind ||
        (kind === "table" && ["index", "sequence"].includes(fact.kind))) &&
      matchesIdentity(fact)
    );
    // An unresolved historical target does not shadow a concrete relation at
    // the time of this grant, and its earlier privileges keep their own identity.
    const knownRelations = kind === "table"
      ? matching.filter((fact) => fact.kind !== frontierKind)
      : [];
    if (kind === "table" && sourceNamespaceUncertain(
      state, target, resolved, [...tableGrantKinds, "sequence", "index"]
    )) {
      return rejectsGrant(
        "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED",
        "An unqualified grant target has no proven PostgreSQL search-path binding."
      );
    }
    if (knownRelations.length > 1 || knownRelations.some((fact) => fact.kind === "index")) {
      return rejectsGrant(
        "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED",
        "A named grant target is incompatible or ambiguous in accepted source state."
      );
    }
    if (kind === "table" && target.parts.length === 2 && knownRelations.length === 0) {
      const wasDropped = (category: string, schema: string, name: string): boolean => {
        const previous = state.sourceCatalogTransitions.get(sourceCatalogTransitionIdentity(category, schema, name));
        return previous?.action === "drop" && !previous.ambiguous;
      };
      if ((!findExactTopLevel(state, "schema", [], resolved.schema) &&
          wasDropped("schema", "public", resolved.schema)) ||
          ["table", "view", "materialized_view"].some((category) =>
            wasDropped(category, resolved.schema, resolved.name))) {
        return rejectsGrant(
          "POSTGRES_SOURCE_RELATION_GRANT_TARGET_UNRESOLVED",
          "A named grant target has a prior accepted removal and no current source identity."
        );
      }
    }
    if (knownRelations.some((fact) => accepts(fact)) && operation.privileges.includes("USAGE")) {
      return invalidRelationPrivileges();
    }
    const candidates = knownRelations.length > 0 ? knownRelations : matching;
    if (candidates.length === 1) {
      const candidate = candidates[0] as MutableFact;
      result.push({
        kind: candidate.kind,
        namespace: candidate.identity.namespace,
        name: candidate.identity.name,
        ...(candidate.identity.signature === undefined
          ? {}
          : { signature: candidate.identity.signature })
      });
    } else if (candidates.length === 0 && frontierKind !== undefined) {
      const signature = operation.targetIdentityArguments?.[targetIndex];
      const frontier: MutableFact = {
        kind: frontierKind,
        identity: {
          namespace,
          name: resolved.name,
          ...(signature === undefined ? {} : { signature })
        },
        attributes: {
          creationOrdinal: state.operationCount,
          existenceConfidence: "may",
          frontierReason: "privilege_target_not_in_source_baseline"
        },
        references: [],
        evidence: [context.evidence]
      };
      frontiers.set(factKey(frontier), frontier);
      degrade(state, ["source_intent.object_privileges"]);
    } else {
      degrade(state, ["source_intent.object_privileges"]);
    }
  }
  for (const frontier of frontiers.values()) {
    if (!putFact(state, limits, frontier)) return undefined;
    result.push({
      kind: frontier.kind,
      namespace: frontier.identity.namespace,
      name: frontier.identity.name,
      ...(frontier.identity.signature === undefined ? {} : { signature: frontier.identity.signature })
    });
  }
  return result;
}

function privilegeSet(
  targetKind: string,
  privileges: readonly string[]
): readonly string[] {
  if (!privileges.includes("ALL")) {
    return [...new Set(privileges)].sort(compareCodePoints);
  }
  const values = targetKind === "table"
    ? [
        "DELETE",
        "INSERT",
        "REFERENCES",
        "SELECT",
        "TRIGGER",
        "TRUNCATE",
        "UPDATE"
      ]
    : targetKind === "function"
      ? ["EXECUTE"]
      : targetKind === "type"
        ? ["USAGE"]
      : targetKind === "schema"
        ? ["CREATE", "USAGE"]
        : targetKind === "sequence"
          ? ["SELECT", "UPDATE", "USAGE"]
          : privileges;
  return [...new Set(values)].sort(compareCodePoints);
}

interface TypeGrantPlan {
  readonly existing?: MutableFact;
  readonly grantee: string;
  readonly name: string;
  readonly next: readonly string[];
  readonly target: FactParent;
}

function exactGrantFact(
  state: MutableState,
  target: FactParent,
  name: string
): MutableFact | undefined {
  return state.facts.get(factKey({
    kind: "grant",
    identity: {
      namespace: [...target.namespace],
      name,
      parent: target
    }
  }));
}

function applyTypeGrant(
  state: MutableState,
  operation: PostgresGrantSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const admission: TypeDependencyAdmission = { recordCandidateUnits: 0 };
  const subjects: readonly CoverageSubject[] = [
    "source_intent.object_privileges",
    "source_intent.type_dependencies",
    "source_intent.types"
  ];
  const targets: FactParent[] = [];
  let unresolved = false;
  for (const requested of operation.targets) {
    if (!admitTypeDependencyRecordCandidate(
      state,
      admission,
      context,
      limits,
      subjects
    )) {
      return false;
    }
    if (requested.parts.length !== 2) {
      unresolved = true;
      degrade(state, [
        "source_intent.object_privileges",
        "source_intent.types"
      ]);
      continue;
    }
    if (!admitTypeDependencyRecordCandidate(
      state,
      admission,
      context,
      limits,
      subjects
    )) {
      return false;
    }
    const schema = requested.parts[0]?.value;
    const name = requested.parts[1]?.value;
    const selected = schema === undefined || name === undefined
      ? undefined
      : typeFactForTarget(state, typeTarget(schema, name));
    if (selected === undefined) {
      unresolved = true;
      degrade(state, [
        "source_intent.object_privileges",
        "source_intent.types"
      ]);
      continue;
    }
    targets.push({
      kind: "type",
      namespace: [...selected.identity.namespace],
      name: selected.identity.name
    });
  }
  if (unresolved) {
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_TYPE_DEPENDENCY_UNRESOLVED",
        "warning",
        "A direct TYPE grant target could not be resolved to one accepted exact type identity.",
        context.location
      )
    );
    return true;
  }

  const plans: TypeGrantPlan[] = [];
  const pendingByTarget = new Map<string, Set<string>>();
  const changed = privilegeSet("type", operation.privileges);
  for (const target of targets) {
    const targetKey = selectorKey(target);
    for (const grantee of operation.grantees) {
      if (!admitTypeDependencyWork(state, context, limits, subjects)) {
        return false;
      }
      const name = canonicalDatabaseJson([
        target.kind,
        target.namespace,
        target.name,
        target.signature ?? null,
        grantee.value
      ]);
      if (!admitTypeDependencyWork(state, context, limits, subjects)) {
        return false;
      }
      const existing = exactGrantFact(state, target, name);
      const prior = existing === undefined
        ? []
        : Array.isArray(existing.attributes.privileges)
          ? existing.attributes.privileges.filter(
              (value): value is string => typeof value === "string"
            )
          : [];
      const next = operation.action === "grant"
        ? [...new Set([...prior, ...changed])].sort(compareCodePoints)
        : prior.filter((privilege) => !changed.includes(privilege))
          .sort(compareCodePoints);
      if (operation.action === "grant" && existing === undefined) {
        const pending = pendingByTarget.get(targetKey) ?? new Set<string>();
        if (!pending.has(name)) {
          if (!admitTypeDependencyWork(state, context, limits, subjects)) {
            return false;
          }
          if (
            (state.targetReferenceMultiplicity.get(targetKey) ?? 0) +
              pending.size >=
            MAX_POSTGRES_TYPE_DEPENDENCY_EDGES_PER_TYPE) {
            return failTypeDependencyAdmission(
              state,
              context,
              limits,
              "statement",
              subjects
            );
          }
          pending.add(name);
          pendingByTarget.set(targetKey, pending);
        }
      } else if (
        operation.action === "revoke" &&
        existing !== undefined &&
        next.length === 0 &&
        !admitTypeDependencyWork(state, context, limits, subjects)
      ) {
        return false;
      }
      plans.push({
        ...(existing === undefined ? {} : { existing }),
        grantee: grantee.value,
        name,
        next,
        target
      });
    }
  }

  for (const plan of plans) {
    if (plan.next.length === 0) {
      if (plan.existing !== undefined) {
        deleteFact(state, plan.existing);
      }
      continue;
    }
    if (plan.existing === undefined) {
      if (!putFact(state, limits, {
        kind: "grant",
        identity: {
          namespace: [...plan.target.namespace],
          name: plan.name,
          parent: plan.target
        },
        attributes: {
          grantee: plan.grantee,
          grantOption: operation.grantOption ?? false,
          privileges: [...plan.next],
          targetKind: "type"
        },
        references: [{ relation: "grants_on", target: plan.target }],
        evidence: [context.evidence]
      })) {
        return false;
      }
      continue;
    }
    plan.existing.attributes.privileges = [...plan.next];
    plan.existing.attributes.grantOption =
      operation.grantOption ??
      plan.existing.attributes.grantOption ??
      false;
    withEvidence(plan.existing, context.evidence, limits);
  }
  return true;
}

function applyGrant(
  state: MutableState,
  operation: PostgresGrantSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (operation.targetKind === "type") {
    return applyTypeGrant(state, operation, context, limits);
  }
  const targets = resolveGrantTargets(state, operation, context, limits);
  if (targets === undefined) return false;
  for (const target of targets) {
    const changed = operation.targetKind === "table" && target.kind === "sequence"
      ? privilegeSet("sequence", operation.privileges)
        .filter((privilege) => privilegeSet("sequence", ["ALL"]).includes(privilege))
      : privilegeSet(operation.targetKind, operation.privileges);
    if (changed.length === 0) continue;
    for (const grantee of operation.grantees) {
      const name = canonicalDatabaseJson([
        target.kind,
        target.namespace,
        target.name,
        target.signature ?? null,
        grantee.value
      ]);
      const existing = findSimple(
        state,
        "grant",
        target.namespace,
        name
      );
      const prior = existing === undefined
        ? []
        : Array.isArray(existing.attributes.privileges)
          ? existing.attributes.privileges.filter(
              (value): value is string => typeof value === "string"
            )
          : [];
      const next = operation.action === "grant"
        ? [...new Set([...prior, ...changed])].sort(compareCodePoints)
        : prior.filter((privilege) => !changed.includes(privilege))
          .sort(compareCodePoints);
      const priorRevoked = existing === undefined
        ? []
        : Array.isArray(existing.attributes.revokedPrivileges)
          ? existing.attributes.revokedPrivileges.filter(
              (value): value is string => typeof value === "string"
            )
          : [];
      const revoked = operation.action === "grant"
        ? priorRevoked.filter((privilege) => !changed.includes(privilege))
          .sort(compareCodePoints)
        : [...new Set([...priorRevoked, ...changed])].sort(compareCodePoints);
      if (next.length === 0 && revoked.length === 0) {
        if (existing !== undefined) deleteFact(state, existing);
        continue;
      }
      if (existing === undefined) {
        if (!putFact(state, limits, {
          kind: "grant",
          identity: {
            namespace: [...target.namespace],
            name,
            parent: target
          },
          attributes: {
            grantee: grantee.value,
            grantOption: operation.grantOption ?? false,
            privileges: next,
            revokedPrivileges: revoked,
            targetKind: operation.targetKind
          },
          references: [{ relation: "grants_on", target }],
          evidence: [context.evidence]
        })) {
          return false;
        }
      } else {
        existing.attributes.privileges = next;
        existing.attributes.revokedPrivileges = revoked;
        existing.attributes.grantOption =
          operation.grantOption ?? existing.attributes.grantOption ?? false;
        withEvidence(existing, context.evidence, limits);
      }
    }
  }
  return true;
}

function applyDefaultPrivilege(
  state: MutableState,
  operation: PostgresDefaultPrivilegeSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (operation.forRoles.length === 0) {
    degrade(state, ["source_intent.default_privileges"]);
  }
  const roleScopes = operation.forRoles.length === 0
    ? [undefined]
    : operation.forRoles;
  const schemaScopes = operation.schemas.length === 0
    ? [undefined]
    : operation.schemas;
  for (const role of roleScopes) {
    for (const schema of schemaScopes) {
      const schemaNameValue = schema?.parts.at(-1)?.value;
      if (schema !== undefined && schema.parts.length !== 1) {
        degrade(state, ["source_intent.default_privileges"]);
        continue;
      }
      for (const grantee of operation.grantees) {
        const name = canonicalDatabaseJson([
          role?.value ?? null,
          schemaNameValue ?? null,
          operation.targetKind,
          grantee.value
        ]);
        const existing = findSimple(state, "default_privilege", [], name);
        const changed = privilegeSet(
          targetKindToFactKind(operation.targetKind),
          operation.privileges
        );
        const prior = existing === undefined
          ? []
          : Array.isArray(existing.attributes.privileges)
            ? existing.attributes.privileges.filter(
                (value): value is string => typeof value === "string"
              )
            : [];
        const priorRevoked = existing === undefined
          ? []
          : Array.isArray(existing.attributes.revokedPrivileges)
            ? existing.attributes.revokedPrivileges.filter(
                (value): value is string => typeof value === "string"
              )
            : [];
        const next = operation.action === "grant"
          ? [...new Set([...prior, ...changed])].sort(compareCodePoints)
          : prior.filter((value) => !changed.includes(value))
            .sort(compareCodePoints);
        const nextRevoked = operation.action === "revoke"
          ? [...new Set([...priorRevoked, ...changed])].sort(compareCodePoints)
          : priorRevoked.filter((value) => !changed.includes(value))
            .sort(compareCodePoints);
        if (next.length === 0 && nextRevoked.length === 0) {
          if (existing !== undefined) {
            deleteFact(state, existing);
          }
          continue;
        }
        if (existing === undefined) {
          if (!putFact(state, limits, {
            kind: "default_privilege",
            identity: { namespace: [], name },
            attributes: {
              changeOrdinal: state.operationCount,
              forRole: role?.value ?? null,
              grantee: grantee.value,
              grantOption: operation.grantOption ?? false,
              privileges: next,
              revokedPrivileges: nextRevoked,
              schema: schemaNameValue ?? null,
              targetKind: operation.targetKind
            },
            references: [],
            evidence: [context.evidence]
          })) {
            return false;
          }
        } else {
          existing.attributes.changeOrdinal = state.operationCount;
          existing.attributes.privileges = next;
          existing.attributes.revokedPrivileges = nextRevoked;
          existing.attributes.grantOption =
            operation.grantOption ??
            existing.attributes.grantOption ??
            false;
          withEvidence(existing, context.evidence, limits);
        }
      }
    }
  }
  return true;
}

function applyOwnership(
  state: MutableState,
  operation: PostgresOwnershipSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const kind = targetKindToFactKind(operation.targetKind);
  const resolved = operation.targetKind === "schema"
    ? operation.target.parts.length === 1
      ? { schema: "", name: operation.target.parts[0]?.value ?? "" }
      : undefined
    : resolveQualified(
        state,
        operation.target,
        "source_intent.ownership",
        context,
        limits
      );
  if (resolved === undefined) {
    degrade(state, ["source_intent.ownership"]);
    return true;
  }
  const namespace = operation.targetKind === "schema"
    ? []
    : [resolved.schema];
  const target = findSimple(
    state,
    kind,
    namespace,
    resolved.name,
    operation.identityArguments
  );
  if (target === undefined) {
    degrade(state, ["source_intent.ownership"], "failed");
    addDiagnostic(state, limits, diagnostic(
      "POSTGRES_SOURCE_OWNERSHIP_TARGET_UNPROVEN", "warning",
      "Ownership target is absent from accepted state. Check dynamic or conditional definitions and overloads.",
      context.location
    ));
    recordMechanicalReason(
      state,
      "PG_SOURCE_OWNERSHIP_TARGET_ABSENT", context.location
    );
    return false;
  }
  for (const fact of [...state.facts.values()]) {
    if (
      fact.kind === "ownership" &&
      fact.references.some((reference) =>
        reference.target.kind === kind &&
        reference.target.name === resolved.name &&
        reference.target.signature === target.identity.signature &&
        canonicalDatabaseJson(reference.target.namespace) ===
          canonicalDatabaseJson(namespace)
      )
    ) {
      deleteFact(state, fact);
    }
  }
  target.attributes.owner = operation.owner.value;
  target.attributes.ownerKnown = true;
  withEvidence(target, context.evidence, limits);
  const ownerTarget: FactParent = {
    kind,
    namespace,
    name: resolved.name,
    ...(target.identity.signature === undefined
      ? {}
      : { signature: target.identity.signature })
  };
  const name = canonicalDatabaseJson([
    kind,
    namespace,
    resolved.name,
    target.identity.signature ?? null,
    operation.owner.value
  ]);
  return putFact(state, limits, {
    kind: "ownership",
    identity: {
      namespace,
      name,
      parent: ownerTarget
    },
    attributes: {
      owner: operation.owner.value,
      targetKind: kind
    },
    references: [{ relation: "references", target: ownerTarget }],
    evidence: [context.evidence]
  });
}

function applyRls(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "rls" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const table = resolveQualified(
    state,
    operation.table,
    "source_intent.rls",
    context,
    limits
  );
  if (table === undefined) {
    return true;
  }
  const existing = uniqueExactRelationParent(state, table) ??
    managedSupabaseRelation(state, table, context, limits);
  if (existing === undefined) {
    degrade(state, ["source_intent.rls"], "failed");
    recordMechanicalReason(state, "PG_SOURCE_RLS_TABLE_ABSENT", context.location);
    return false;
  }
  if (existing.kind === "relation_frontier") {
    // Retain the relation evidence and the incomplete security coverage.
    // A frontier is not evidence of the table's effective RLS state.
    degrade(state, ["source_intent.rls"]);
    return true;
  }
  if (operation.action === "enable") {
    existing.attributes.rowLevelSecurity = true;
  } else if (operation.action === "disable") {
    existing.attributes.rowLevelSecurity = false;
  } else if (operation.action === "force") {
    existing.attributes.forceRowLevelSecurity = true;
  } else {
    existing.attributes.forceRowLevelSecurity = false;
  }
  withEvidence(existing, context.evidence, limits);
  return true;
}

function policyFact(
  state: MutableState,
  table: ResolvedName,
  name: string
): MutableFact | undefined {
  return [...state.facts.values()].find((fact) =>
    fact.kind === "policy" &&
    fact.identity.parent?.namespace[0] === table.schema &&
    fact.identity.parent.name === table.name &&
    fact.identity.name === name
  );
}

function applyPolicy(
  state: MutableState,
  operation: PostgresPolicySourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  const table = resolveQualified(
    state,
    operation.table,
    "source_intent.policies",
    context,
    limits
  );
  if (table === undefined) {
    return true;
  }
  const parent = uniqueExactRelationParent(state, table) ??
    managedSupabaseRelation(state, table, context, limits);
  if (parent === undefined) {
    if (operation.sourceCondition !== undefined) {
      degrade(state, ["source_intent.policies"]);
      return true;
    }
    degrade(state, ["source_intent.policies"], "failed");
    recordMechanicalReason(state, "PG_SOURCE_POLICY_TABLE_ABSENT", context.location);
    return false;
  }
  if (parent.kind === "relation_frontier") degrade(state, ["source_intent.policies"]);
  const existing = policyFact(state, table, operation.object.value);
  const sourceCondition = operation.sourceCondition ?? existing?.attributes.sourceCondition;
  const evidence: Evidence = sourceCondition === "procedural_conditional" || sourceCondition === "procedural_catalog_assertion"
    ? { ...context.evidence, kind: "inferred", confidence: "may", detail: "Policy identity depends on a procedural source condition." }
    : context.evidence;
  if (operation.action === "assert_exists") {
    degrade(state, ["source_intent.policies"]);
    if (existing !== undefined) {
      withEvidence(existing, evidence, limits);
      return true;
    }
    return putFact(state, limits, childFact("policy", operation.object.value, table, {
      ...(operation.command === undefined ? {} : { command: operation.command }),
      existenceConfidence: "may",
      sourceCondition: "procedural_catalog_assertion"
    }, relationParentEvidence(parent, evidence), parent.kind));
  }
  if (operation.action === "create") {
    if (!conditionAllowsCreate(
      state,
      operation,
      existing,
      "source_intent.policies",
      context,
      limits
    )) {
      return true;
    }
    return putFact(
      state,
      limits,
      childFact(
        "policy",
        operation.object.value,
        table,
        {
          checkExpressionHash: operation.checkExpressionHash ?? null,
          checkExpressionClass:
            operation.checkExpressionClass ?? "absent",
          command: operation.command ?? "all",
          creationOrdinal: state.operationCount,
          definitionHash:
            operation.definitionHash ?? operation.statementFingerprint,
          permissive: operation.permissive ?? true,
          ...(sourceCondition === "procedural_conditional" ? { sourceCondition, existenceConfidence: "may" } : {}),
          roles: operation.roles?.map((role) => role.value) ?? ["public"],
          usingExpressionHash: operation.usingExpressionHash ?? null,
          usingExpressionClass:
            operation.usingExpressionClass ?? "absent"
        },
        relationParentEvidence(parent, evidence),
        parent.kind
      )
    );
  }
  if (!conditionAllowsExisting(
    state,
    operation,
    existing,
    "source_intent.policies",
    context,
    limits
  )) {
    return true;
  }
  if (operation.action === "drop") {
    deleteFact(state, existing);
  } else if (
    operation.action === "rename" &&
    operation.renameTo !== undefined
  ) {
    const prior = {
      kind: "policy",
      namespace: [table.schema],
      name: operation.object.value
    };
    existing.identity.name = operation.renameTo.value;
    existing.dialectDetail = explicitRenameDetail(operation, prior);
    withEvidence(existing, evidence, limits);
    rekey(state);
  } else if (operation.action === "alter") {
    if (operation.command !== undefined) {
      existing.attributes.command = operation.command;
    }
    if (operation.permissive !== undefined) {
      existing.attributes.permissive = operation.permissive;
    }
    if (operation.roles !== undefined) {
      existing.attributes.roles = operation.roles.map((role) => role.value);
    }
    if (operation.usingExpressionHash !== undefined) {
      existing.attributes.usingExpressionHash =
        operation.usingExpressionHash;
    }
    if (operation.usingExpressionClass !== undefined) {
      existing.attributes.usingExpressionClass =
        operation.usingExpressionClass;
    }
    if (operation.checkExpressionHash !== undefined) {
      existing.attributes.checkExpressionHash =
        operation.checkExpressionHash;
    }
    if (operation.checkExpressionClass !== undefined) {
      existing.attributes.checkExpressionClass =
        operation.checkExpressionClass;
    }
    withEvidence(existing, evidence, limits);
  }
  return true;
}

function applyTransaction(
  state: MutableState,
  operation: Extract<PostgresSourceOperation, { family: "transaction" }>,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  if (operation.action === "begin") {
    if (state.transaction !== undefined) {
      degrade(state, COVERAGE_SUBJECTS);
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_NESTED_TRANSACTION_UNSUPPORTED",
          "warning",
          "Nested transaction control is outside the static reducer subset.",
          context.location
        )
      );
      return true;
    }
    if (context.knownCommit) {
      state.transaction = "commit_only";
      return true;
    }
    const saved = checkpoint(state, limits, context);
    if (saved === undefined) {
      return false;
    }
    state.transaction = saved;
    return true;
  }
  if (state.transaction === undefined) {
    degrade(state, COVERAGE_SUBJECTS);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_TRANSACTION_AMBIGUOUS",
        "warning",
        "Transaction completion has no proven matching begin transition.",
        context.location
      )
    );
    return true;
  }
  if (operation.action === "savepoint" || operation.action === "rollback_to" || operation.action === "release") {
    const name = operation.savepoint?.value;
    if (name === undefined || state.transaction === "commit_only") {
      state.truncated = true;
      degrade(state, COVERAGE_SUBJECTS, "failed");
      return false;
    }
    const savepoints = state.savepoints ?? (state.savepoints = []);
    if (operation.action === "savepoint") {
      const saved = checkpoint(state, limits, context);
      if (saved === undefined) return false;
      savepoints.push({ name, checkpoint: saved });
      return true;
    }
    let position = savepoints.length - 1;
    while (position >= 0 && savepoints[position]?.name !== name) position -= 1;
    const savepoint = savepoints[position];
    if (savepoint === undefined) {
      state.transactionAborted = context.location;
      degrade(state, ["source_intent.migration_history"]);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_SAVEPOINT_UNRESOLVED",
        "warning",
        "The named savepoint has no prior accepted definition within the transaction.",
        context.location
      ));
      return false;
    }
    if (operation.action === "release") {
      savepoints.splice(position);
      return true;
    }
    restoreCheckpoint(state, savepoint.checkpoint);
    const reopened = checkpoint(state, limits, context);
    if (reopened === undefined) return false;
    savepoints.splice(position, savepoints.length - position, { name, checkpoint: reopened });
    delete state.transactionAborted;
    return true;
  }
  if (operation.action === "rollback" || state.transactionAborted) {
    // A commit-only transaction may only be opened with a certified terminator
    // in this migration. Fail closed if the parser contract ever changes.
    if (state.transaction === "commit_only") {
      state.truncated = true;
      degrade(state, COVERAGE_SUBJECTS, "failed");
      return false;
    }
    const abortedAt = state.transactionAborted;
    const cause = abortedAt === undefined ? undefined : state.diagnostics.slice(state.transaction.diagnosticCount)
      .find((entry) => entry.severity === "error" && entry.location?.path === abortedAt.path &&
        entry.location?.startLine === abortedAt.startLine && entry.location?.startColumn === abortedAt.startColumn);
    restoreCheckpoint(state, state.transaction);
    if (abortedAt) {
      if (cause !== undefined) addDiagnostic(state, limits, cause);
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_ABORTED_TRANSACTION_ROLLED_BACK",
        "warning",
        "Accepted source shows a failed statement that prevented this transaction from committing.",
        abortedAt
      ));
    }
  }
  if (operation.action === "commit" && state.transactionAborted === undefined) {
    for (const [name, temporary] of state.temporaryTypes ?? []) {
      if (temporary.dropOnCommit) state.temporaryTypes?.delete(name);
    }
  }
  delete state.transaction;
  delete state.localSearchPath;
  delete state.transactionAborted;
  delete state.savepoints;
  return true;
}

function applyOperation(
  state: MutableState,
  operation: PostgresSourceOperation,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  state.operationCount += 1;
  if (state.operationCount > limits.maxOperations) {
    state.truncated = true;
    degrade(state, COVERAGE_SUBJECTS, "failed");
    return false;
  }
  switch (operation.family) {
    case "schema":
      return applySchema(state, operation, context, limits);
    case "table":
      return applyTable(state, operation, context, limits);
    case "column":
      return applyColumn(state, operation, context, limits);
    case "constraint":
      return applyConstraint(state, operation, context, limits);
    case "index":
      return applyIndex(state, operation, context, limits);
    case "view":
      return applyView(state, operation, context, limits);
    case "function":
      return applyFunction(state, operation, context, limits);
    case "trigger":
      return applyTrigger(state, operation, context, limits);
    case "extension":
      return applyExtension(state, operation, context, limits);
    case "role":
      return applyRole(state, operation, context, limits);
    case "role_membership":
      return applyMembership(state, operation, context, limits);
    case "type":
      return applyType(state, operation, context, limits);
    case "ownership":
      return applyOwnership(state, operation, context, limits);
    case "grant":
      return applyGrant(state, operation, context, limits);
    case "default_privilege":
      return applyDefaultPrivilege(state, operation, context, limits);
    case "rls":
      return applyRls(state, operation, context, limits);
    case "policy":
      return applyPolicy(state, operation, context, limits);
    case "transaction":
      return applyTransaction(state, operation, context, limits);
  }
}

function issueSubjects(
  category: string | undefined
): readonly CoverageSubject[] {
  switch (category) {
    case "extension":
      return ["source_intent.extensions", "source_intent.ownership"];
    case "privilege":
      return [
        "source_intent.default_privileges",
        "source_intent.object_privileges",
        "source_intent.ownership",
        "source_intent.role_memberships",
        "source_intent.roles"
      ];
    case "rls":
      return ["source_intent.policies", "source_intent.rls"];
    case "transaction":
      return COVERAGE_SUBJECTS;
    case "dml":
      // Data statements do not declare schema transitions. Their side effects
      // have not been analyzed, so the migration history remains partial.
      return ["source_intent.migration_history"];
    case "type":
      return [
        "source_intent.columns",
        "source_intent.enum_labels",
        "source_intent.functions",
        "source_intent.object_privileges",
        "source_intent.type_dependencies",
        "source_intent.types"
      ];
    case "ddl":
      return [
        "source_intent.columns",
        "source_intent.constraints",
        "source_intent.enum_labels",
        "source_intent.extensions",
        "source_intent.functions",
        "source_intent.indexes",
        "source_intent.ownership",
        "source_intent.policies",
        "source_intent.roles",
        "source_intent.schemas",
        "source_intent.tables",
        "source_intent.triggers",
        "source_intent.type_dependencies",
        "source_intent.types",
        "source_intent.views"
      ];
    default:
      return COVERAGE_SUBJECTS;
  }
}

function hintedIssueSubjects(
  issue: PostgresSourceOperationIssue
): readonly CoverageSubject[] | undefined {
  if (issue.subjectHints === undefined || issue.subjectHints.length === 0) {
    return undefined;
  }
  const subjects = new Set<CoverageSubject>();
  for (const hint of issue.subjectHints) {
    if (hint === "object_privileges") {
      subjects.add("source_intent.object_privileges");
    } else if (hint === "ownership") {
      subjects.add("source_intent.ownership");
    } else {
      subjects.add("source_intent.types");
    }
  }
  return [...subjects];
}

function initializeState(
  input: SupabaseSourceIntentReductionInput,
  prior: PostgresSourceIntentSnapshot | undefined
): MutableState {
  if (prior !== undefined) {
    const facts = new Map<string, MutableFact>();
    for (const persisted of prior.facts) {
      const parent = persisted.identity.parentKey === undefined
        ? undefined
        : persisted.references.find((reference) =>
            parentKey(reference.target) === persisted.identity.parentKey
          )?.target;
      const namespace = parent !== undefined && (persisted.kind === "trigger" || persisted.kind === "policy") &&
        [...parent.namespace, parent.name].every((part, index) => persisted.identity.namespace[index] === part) &&
        persisted.identity.namespace.length === parent.namespace.length + 1
        ? parent.namespace
        : persisted.identity.namespace;
      const mutable: MutableFact = {
        kind: persisted.kind,
        identity: {
          namespace: [...namespace],
          name: persisted.identity.name,
          ...(persisted.identity.signature === undefined
            ? {}
            : { signature: persisted.identity.signature }),
          ...(parent === undefined ? {} : { parent })
        },
        attributes: structuredClone(persisted.attributes),
        references: [...structuredClone(persisted.references)],
        evidence: persisted.evidence.map(cloneEvidence),
        ...(persisted.dialectDetail === undefined
          ? {}
          : { dialectDetail: structuredClone(persisted.dialectDetail) })
      };
      facts.set(factKey(mutable), mutable);
    }
    const state: MutableState = {
      facts,
      forwardReferences: new Map(),
      reverseReferences: new Map(),
      targetReferenceMultiplicity: new Map(),
      factReferenceMultiplicity: new Map(),
      factSchemaContainmentMultiplicity: new Map(),
      retainedReferenceMultiplicity: 0,
      checkpointReferenceCopyMultiplicity: 0,
      typeIdentities: new Map(),
      typeSchemaIdentities: new Map(),
      schemaContainment: new Map(),
      schemaContainmentEntries: 0,
      enumLabelMembership: new Map(),
      retainedEnumSlots: 0,
      retainedEnumBytes: 0,
      unresolvedTypeDependencies: new Set(),
      coverage: new Map(
        prior.coverage.map((item) => [
          item.subject as CoverageSubject,
          item.status
        ])
      ),
      diagnostics: [...structuredClone(prior.diagnostics)],
      sourceCatalogTransitions: new Map(
        prior.sourceCatalogTransitions.map((transition) => [
          transition.identity,
          structuredClone(transition)
        ])
      ),
      mechanicalSites: [],
      mechanicalReasonCounts: new Map(),
      operationCount: prior.operationCount,
      truncated: false,
      work: {
        checkpointCopyUnits: 0,
        enumLabelOperands: 0,
        enumLabelDecodedBytes: 0,
        typeTransitions: 0,
        typeDependencyUnits: 0,
        cascadeTransitions: 0
      },
      cascadeIdentities: new Set(),
      lineageAttempts: new Map(),
      lineageSerial: prior.operationCount,
      ...(prior.sessionSearchPath === undefined ? {} : { sessionSearchPath: prior.sessionSearchPath }),
      ...(prior.temporaryTypes === undefined ? {} : { temporaryTypes: new Map(prior.temporaryTypes) }),
      ...(prior.temporaryTypesUnresolved ? { temporaryTypesUnresolved: true as const } : {})
    };
    rebuildIndexes(state);
    return state;
  }
  const evidence = baselineEvidence(input);
  const schema: MutableFact = {
    kind: "schema",
    identity: { namespace: [], name: "public" },
    attributes: {
      baselineVersion: POSTGRES_SOURCE_BASELINE_VERSION,
      creationOrdinal: 0,
      ownerKnown: false
    },
    references: [],
    evidence: [evidence]
  };
  const state: MutableState = {
    facts: new Map([[factKey(schema), schema]]),
    forwardReferences: new Map(),
    reverseReferences: new Map(),
    targetReferenceMultiplicity: new Map(),
    factReferenceMultiplicity: new Map(),
    factSchemaContainmentMultiplicity: new Map(),
    retainedReferenceMultiplicity: 0,
    checkpointReferenceCopyMultiplicity: 0,
    typeIdentities: new Map(),
    typeSchemaIdentities: new Map(),
    schemaContainment: new Map(),
    schemaContainmentEntries: 0,
    enumLabelMembership: new Map(),
    retainedEnumSlots: 0,
    retainedEnumBytes: 0,
    unresolvedTypeDependencies: new Set(),
    coverage: new Map(
      COVERAGE_SUBJECTS.map((subject) => [
        subject,
        subject === "source_intent.migration_history" ||
          subject === "source_intent.ownership"
          ? "partial"
          : "supported"
      ])
    ),
    diagnostics: [],
    sourceCatalogTransitions: new Map(),
    mechanicalSites: [],
    mechanicalReasonCounts: new Map(),
    operationCount: 0,
    truncated: false,
    work: {
      checkpointCopyUnits: 0,
      enumLabelOperands: 0,
      enumLabelDecodedBytes: 0,
      typeTransitions: 0,
      typeDependencyUnits: 0,
      cascadeTransitions: 0
    },
    cascadeIdentities: new Set(),
    lineageAttempts: new Map(),
    lineageSerial: 0
  };
  rebuildIndexes(state);
  return state;
}

function migrationIdentities(
  project: SupabaseProjectDiscovery
): readonly PostgresSourceMigrationIdentity[] {
  return project.migrations.map((migration) => ({
    ordinal: migration.ordinal,
    version: migration.version,
    path: migration.path,
    contentHash: migration.contentHash,
    ...(migration.historicalRevision === undefined ? {} : { historicalRevision: migration.historicalRevision })
  }));
}

export function migrationSetIdentityHash(
  rootPath: string,
  identities: readonly PostgresSourceMigrationIdentity[]
): string {
  return sha256(canonicalDatabaseJson({
    domain: "impact-atlas.supabase-migration-set.v1",
    rootPath,
    migrations: identities.map((identity) => [
      identity.ordinal,
      identity.version,
      identity.path,
      identity.contentHash,
      ...(identity.historicalRevision === undefined ? [] : [identity.historicalRevision])
    ])
  }));
}

function snapshotIdentityHash(
  snapshot: PostgresSourceIntentSnapshot
): string {
  const { snapshotId: _snapshotId, ...content } = snapshot;
  return snapshotIdentityHashFromContent(content);
}

function snapshotIdentityHashFromContent(
  snapshot: Omit<PostgresSourceIntentSnapshot, "snapshotId">
): string {
  const semanticEvidence = (item: Evidence) => ({
    kind: item.kind,
    confidence: item.confidence,
    extractorId: item.extractorId,
    extractorVersion: item.extractorVersion,
    revision: item.revision,
    profile: item.profile,
    provenance: item.provenance,
    stale: item.stale,
    ...(item.location === undefined ? {} : { location: item.location }),
    ...(item.detail === undefined ? {} : { detail: item.detail })
  });
  const semanticSnapshot = {
    ...snapshot,
    sourceCatalogTransitions: snapshot.sourceCatalogTransitions.map(
      (transition) => ({
        ...transition,
        evidence: transition.evidence.map(semanticEvidence)
      })
    ),
    facts: snapshot.facts.map((fact) => ({
      ...fact,
      references: fact.references.map(ref => ref.siteEvidence
        ? { ...ref, siteEvidence: ref.siteEvidence.map(semanticEvidence) } : ref),
      evidence: fact.evidence.map(semanticEvidence)
    }))
  };
  return sha256(canonicalDatabaseJson({
    domain: "impact-atlas.postgres-source-intent-snapshot.v2",
    snapshot: semanticSnapshot
  } as unknown as DatabaseJsonValue));
}

function validateProjectIdentity(
  input: SupabaseSourceIntentReductionInput,
  prior: PostgresSourceIntentSnapshot | undefined
): string | undefined {
  if (
    input.context.kind !== "workspace" ||
    input.context.profiles.length === 0 ||
    input.project.driftStatus !== "not_checked" ||
    input.project.migrationSetHash !== migrationSetIdentityHash(
      input.project.rootPath,
      migrationIdentities(input.project)
    ) ||
    input.project.migrations.some((migration, index) =>
      migration.ordinal !== index + 1 ||
      migration.analysis === undefined ||
      migration.analysis.path !== migration.path ||
      migration.analysis.contentHash !== migration.contentHash
    )
  ) {
    return "Required source-intent identity is absent or inconsistent.";
  }
  if (input.project.issues.some((entry) => entry.severity === "error")) {
    return "Supabase discovery did not establish one safe ordered migration identity.";
  }
  for (const migration of input.project.migrations) {
    const analysis = migration.analysis;
    if (analysis === undefined) {
      return "A migration lacks its admitted parser identity.";
    }
    for (const statement of analysis.statements) {
      if (
        statement.evidence.revision !== input.context.revision ||
        !input.context.profiles.includes(statement.evidence.profile) ||
        statement.evidence.location?.path !== migration.path
      ) {
        return "Migration evidence does not match the requested workspace context.";
      }
    }
  }
  if (prior !== undefined) {
    if (
      !trustedSnapshots.has(prior as object) ||
      prior.formatVersion !== 2 ||
      prior.reducerId !== POSTGRES_SOURCE_INTENT_REDUCER_ID ||
      prior.reducerVersion !== POSTGRES_SOURCE_INTENT_REDUCER_VERSION ||
      prior.baselineVersion !== POSTGRES_SOURCE_BASELINE_VERSION ||
      prior.adapterId !== supabaseDatabaseAdapter.identity.adapterId ||
      prior.contextBindingHash !== stableContextHash(input.context) ||
      prior.projectRootPath !== input.project.rootPath ||
      prior.configProjectionHash !== configProjectionHash(input.project) ||
      prior.migrationSetHash !== migrationSetIdentityHash(
        prior.projectRootPath,
        prior.migrationIdentities
      ) ||
      prior.snapshotId !== snapshotIdentityHash(prior) ||
      prior.migrationIdentities.length > input.project.migrations.length
    ) {
      return "Incremental source-intent snapshot identity is stale or untrusted.";
    }
    const current = migrationIdentities(input.project);
    if (prior.migrationIdentities.some((identity, index) =>
      canonicalDatabaseJson(identity as unknown as DatabaseJsonValue) !==
      canonicalDatabaseJson(
        current[index] as unknown as DatabaseJsonValue
      )
    )) {
      return "Incremental source-intent migration prefix is stale.";
    }
  }
  return undefined;
}

/**
 * Validates the immutable reducer-to-analyzer handoff without reopening or
 * reparsing migration SQL. Only snapshots created by this reducer instance
 * are admitted; cloned, stale, or mismatched projections fail closed.
 */
export function validatePostgresSourceIntentAnalysisHandoff(
  project: SupabaseProjectDiscovery,
  snapshot: PostgresSourceIntentSnapshot,
  catalog: DatabaseCatalog
): boolean {
  return postgresSourceIntentAnalysisHandoffIssue(
    project,
    snapshot,
    catalog
  ) === undefined;
}

export type PostgresSourceIntentHandoffIssue =
  | "snapshot_untrusted"
  | "snapshot_format_mismatch"
  | "snapshot_identity_mismatch"
  | "reducer_version_mismatch"
  | "config_projection_mismatch"
  | "migration_set_mismatch"
  | "project_root_mismatch"
  | "context_binding_mismatch"
  | "catalog_layer_mismatch"
  | "catalog_context_mismatch"
  | "coverage_mismatch"
  | "catalog_rebuild_failed"
  | "catalog_rebuild_mismatch";

/** Returns a sanitized machine-readable handoff rejection reason. */
export function postgresSourceIntentAnalysisHandoffIssue(
  project: SupabaseProjectDiscovery,
  snapshot: PostgresSourceIntentSnapshot,
  catalog: DatabaseCatalog
): PostgresSourceIntentHandoffIssue | undefined {
  try {
    if (!trustedSnapshots.has(snapshot as object)) return "snapshot_untrusted";
    if (snapshot.formatVersion !== 2) return "snapshot_format_mismatch";
    if (snapshot.snapshotId !== snapshotIdentityHash(snapshot)) {
      return "snapshot_identity_mismatch";
    }
    if (snapshot.reducerVersion !== POSTGRES_SOURCE_INTENT_REDUCER_VERSION) {
      return "reducer_version_mismatch";
    }
    if (snapshot.configProjectionHash !== configProjectionHash(project)) {
      return "config_projection_mismatch";
    }
    if (snapshot.migrationSetHash !== project.migrationSetHash) {
      return "migration_set_mismatch";
    }
    if (snapshot.projectRootPath !== project.rootPath) {
      return "project_root_mismatch";
    }
    if (catalog.context.kind !== "workspace") {
      return "catalog_context_mismatch";
    }
    if (snapshot.contextBindingHash !== stableContextHash(catalog.context)) {
      return "context_binding_mismatch";
    }
    if (catalog.layer !== "source_intent") return "catalog_layer_mismatch";
    const sourceIdentity = sourceCatalogIdentity(project);
    if (catalog.sourceScopeId !== sourceIdentity.sourceScopeId) return "catalog_rebuild_mismatch";
    if (canonicalDatabaseJson(
      catalog.coverage as unknown as DatabaseJsonValue
    ) !== canonicalDatabaseJson(
      snapshot.coverage as unknown as DatabaseJsonValue
    )) return "coverage_mismatch";
    const rebuilt = createDatabaseCatalog({
      layer: "source_intent",
      ...sourceIdentity,
      context: catalog.context,
      adapter: supabaseDatabaseAdapter.identity,
      ...(project.config?.databaseMajorVersion === undefined
        ? {}
        : {
            engine: {
              version: String(project.config.databaseMajorVersion)
            }
          }),
      capabilities: supabaseDatabaseAdapter.capabilities,
      coverage: snapshot.coverage,
      diagnostics: snapshot.diagnostics,
      objects: catalogObjects(snapshot.facts),
      generatedAt: catalog.generatedAt
    });
    return rebuilt.id === catalog.id && rebuilt.contentId === catalog.contentId
      ? undefined
      : "catalog_rebuild_mismatch";
  } catch {
    return "catalog_rebuild_failed";
  }
}

function admittedMigrationInput(
  inputs: readonly PostgresMigrationWorkspaceInput[],
  migration: SupabaseMigrationDescriptor
): PostgresMigrationWorkspaceInput | undefined {
  const candidates = inputs.filter((input) => input.path === migration.path);
  return candidates.length === 1 &&
    candidates[0]?.state === "present" &&
    candidates[0].contentHash === migration.contentHash &&
    candidates[0].historicalRevision === migration.historicalRevision
    ? candidates[0]
    : undefined;
}

function parserEvidenceFor(
  migration: SupabaseMigrationDescriptor,
  statementOrdinal: number,
  operation: PostgresSourceOperation
): Evidence | undefined {
  const statement = migration.analysis?.statements[statementOrdinal];
  if (
    statement === undefined ||
    statement.fingerprint !== operation.statementFingerprint
  ) {
    return undefined;
  }
  const evidence = operationEvidence(statement.evidence, operation);
  return migration.historicalRevision === undefined ? evidence : {
    ...evidence,
    detail: `${evidence.detail} Historical schema baseline pinned to Git revision ${migration.historicalRevision}.`
  };
}

function statementOperationsInCatalogOrder(
  source: string,
  operations: readonly PostgresSourceOperation[]
): readonly PostgresSourceOperation[] {
  const isForeignKey = (operation: PostgresSourceOperation) =>
    operation.family === "constraint" && operation.action === "add" &&
    operation.constraintKind === "foreign_key";
  const isColumnAdd = (operation: PostgresSourceOperation) =>
    operation.family === "column" && operation.action === "add";
  const firstForeignKey = operations.findIndex(isForeignKey);
  if (firstForeignKey < 0 || operations.length < 2) return operations;
  const executable = postgresSqlLexicalView(source, false).normalized.trim();
  if (/^ALTER\s+TABLE\b/u.test(executable)) {
    // PostgreSQL's DROP pass precedes column adds and constraints, and its
    // index-backed constraints precede foreign keys.
    const alterPass = (operation: PostgresSourceOperation): number | undefined => {
      if (operation.family !== "column" && operation.family !== "constraint") return undefined;
      if (operation.action === "drop") return 0;
      if (operation.action !== "add") return undefined;
      if (operation.family === "column") return 1;
      return isForeignKey(operation) ? 3 : 2;
    };
    const ranked = operations.map(operation => ({ operation, pass: alterPass(operation) }));
    if (ranked.some(entry => entry.pass === undefined)) return operations;
    return ranked.sort((left, right) => left.pass! - right.pass!).map(entry => entry.operation);
  }
  if (!/^CREATE\s+(?:UNLOGGED\s+)?TABLE\b/u.test(executable)) return operations;
  if (!operations.every((operation, index) => isColumnAdd(operation) ||
      (operation.family === "constraint" && operation.action === "add") ||
      (index === 0 && operation.family === "table" && operation.action === "create"))) return operations;
  // PostgreSQL creates columns and primary keys before it installs foreign keys
  // in the same CREATE TABLE statement. Separate statements keep source order.
  return [...operations.filter(operation => !isForeignKey(operation)), ...operations.filter(isForeignKey)];
}

function skipsConditionalCreateGroup(
  state: MutableState,
  operations: readonly PostgresSourceOperation[]
): boolean {
  const first = operations[0];
  if (
    first?.family !== "table" ||
    first.action !== "create" ||
    first.condition !== "if_not_exists"
  ) {
    return false;
  }
  const parts = first.object.parts.map((part) => part.value);
  const resolved = parts.length === 2
    ? { schema: parts[0] as string, name: parts[1] as string }
    : parts.length === 1 &&
        findSimple(state, "schema", [], "public") !== undefined
      ? { schema: "public", name: parts[0] as string }
      : undefined;
  return resolved !== undefined &&
    findSimple(state, "table", [resolved.schema], resolved.name) !== undefined;
}

function createdTableForGroup(
  state: MutableState,
  operation: PostgresSourceOperation | undefined
): boolean {
  if (operation?.family !== "table" || operation.action !== "create") {
    return true;
  }
  const parts = operation.object.parts.map((part) => part.value);
  const resolved = parts.length === 2
    ? { schema: parts[0] as string, name: parts[1] as string }
    : parts.length === 1
      ? { schema: "public", name: parts[0] as string }
      : undefined;
  return resolved !== undefined &&
    findExactTopLevel(state, "table", [resolved.schema], resolved.name)?.attributes.creationOrdinal === state.operationCount;
}

function conditionalCreateGroupContext(
  state: MutableState,
  operation: PostgresSourceOperation | undefined,
  context: OperationContext
): OperationContext {
  if (
    operation?.family !== "table" ||
    operation.action !== "create" ||
    operation.condition !== "if_not_exists" ||
    (operation.sourceCondition !== "procedural_conditional" &&
      state.coverage.get("source_intent.tables") === "supported")
  ) {
    return context;
  }
  return {
    ...context,
    evidence: {
      ...context.evidence,
      kind: "inferred",
      confidence: "may",
      detail:
        "Conditional PostgreSQL create retained as possible source intent; execution or prior existence is incomplete."
    }
  };
}

function parserPriorWork(
  state: MutableState,
  typeOperations: number
): PostgresSourceOperationWork {
  return {
    enumLabelOperands: state.work.enumLabelOperands,
    enumLabelDecodedBytes: state.work.enumLabelDecodedBytes,
    typeOperations
  };
}

function chargeParserWork(
  state: MutableState,
  work: PostgresSourceOperationWork
): void {
  state.work.enumLabelOperands += work.enumLabelOperands;
  state.work.enumLabelDecodedBytes += work.enumLabelDecodedBytes;
}

function reducerTypeTransitionUnits(
  operation: PostgresSourceOperation
): number {
  if (operation.family === "type") return 1;
  return operation.family === "grant" && operation.targetKind === "type"
    ? operation.targets.length
    : 0;
}

function admitReducerTypeTransitions(
  state: MutableState,
  units: number,
  context: OperationContext,
  limits: ValidatedLimits
): boolean {
  state.work.typeTransitions += units;
  if (state.work.typeTransitions <=
    MAX_POSTGRES_TYPE_OPERATIONS_PER_MIGRATION) {
    return true;
  }
  state.truncated = true;
  degrade(state, COVERAGE_SUBJECTS, "failed");
  addDiagnostic(
    state,
    limits,
    diagnostic(
      "POSTGRES_SOURCE_TYPE_OPERATION_BUDGET_EXCEEDED",
      "error",
      "PostgreSQL reducer type transition work exceeds a fixed reduction bound.",
      context.location
    )
  );
  return false;
}

function terminalParserIssue(
  issue: PostgresSourceOperationIssue
): boolean {
  return issue.scope === "migration";
}

function terminalBoundDiagnostic(
  state: MutableState
): DatabaseDiagnostic | undefined {
  return state.terminalDiagnostic;
}

function snapshotHasTypeAwareState(
  snapshot: PostgresSourceIntentSnapshot
): boolean {
  return snapshot.facts.some((fact) =>
    fact.kind === "type" ||
    fact.attributes.targetKind === "type" ||
    (Array.isArray(fact.attributes.typeDependencies) &&
      fact.attributes.typeDependencies.length > 0) ||
    fact.references.some((reference) => reference.target.kind === "type")
  ) || snapshot.diagnostics.some((entry) =>
    entry.code.startsWith("POSTGRES_SOURCE_ENUM_") ||
    entry.code.startsWith("POSTGRES_SOURCE_TYPE_")
  );
}

function parseResultIsTypeAware(
  parsed: ReturnType<typeof parsePostgresSourceOperation>
): boolean {
  if (
    parsed.work.enumLabelOperands > 0 ||
    parsed.work.enumLabelDecodedBytes > 0 ||
    parsed.work.typeOperations > 0
  ) {
    return true;
  }
  return parsed.status === "parsed" && parsed.operations.some((operation) =>
    operation.family === "type" ||
    (operation.family === "grant" && operation.targetKind === "type") ||
    (operation.family === "column" && operation.typeDependency !== undefined) ||
    (operation.family === "function" &&
      (operation.typeDependencies?.length ?? 0) > 0)
  );
}

function sourceContainsTypeAwareStatement(
  source: string,
  migration: SupabaseMigrationDescriptor,
  limits: ValidatedLimits
): boolean {
  const maximumStatements =
    migration.analysis?.statements.length === undefined
      ? 1
      : Math.max(1, migration.analysis.statements.length + 1);
  const scan = scanPostgresSqlStatements(
    source,
    migration.path,
    maximumStatements
  );
  return scan.statements.some((statement, ordinal) =>
    parseResultIsTypeAware(parsePostgresSourceOperation(statement.source, {
      ordinal,
      maxBytes: limits.maxMigrationBytes,
      priorWork: {
        enumLabelOperands: 0,
        enumLabelDecodedBytes: 0,
        typeOperations: 0
      }
    }))
  );
}

function processMigration(
  state: MutableState,
  migration: SupabaseMigrationDescriptor,
  input: PostgresMigrationWorkspaceInput,
  root: string,
  limits: ValidatedLimits,
  incrementalReuse: boolean
): "ok" | "stale" | "limit" | "incremental_type" {
  const read = readPostgresMigration(
    input,
    root,
    limits.maxMigrationBytes
  );
  if (!("text" in read)) {
    return "stale";
  }
  const maximumStatements =
    migration.analysis?.statements.length === undefined
      ? 1
      : Math.max(1, migration.analysis.statements.length + 1);
  const scan = scanPostgresSqlStatements(
    read.text,
    migration.path,
    maximumStatements
  );
  if (
    scan.metaCommands.length > 0 ||
    scan.metaCommandsTruncated ||
    scan.issues.some((entry) => entry.kind === "statement_limit")
  ) {
    degrade(state, COVERAGE_SUBJECTS);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_UNSUPPORTED_INPUT",
        "warning",
        "A migration contains unsupported client commands or exceeds statement bounds.",
        { path: migration.path, startLine: 1, startColumn: 1 }
      )
    );
  }
  // Whole scanned top-level statements only. Even a rollback mentioned in a
  // comment or literal conservatively disables this optimization.
  const mayRequireRollback = /\b(?:rollback|abort|savepoint)\b/iu.test(read.text) ||
    scan.statements.some(({ source }) => {
      if (!/\b(?:drop|release)\b/iu.test(source)) return false;
      const executable = postgresSqlLexicalView(source, false).normalized.trim();
      return /^(?:DROP\s+(?:(?:MATERIALIZED\s+)?VIEW|TABLE|FUNCTION|PROCEDURE)|RELEASE)\b/u.test(executable) ||
        (/^ALTER\s+TABLE\b/u.test(executable) && /\bDROP\s+(?:CONSTRAINT|COLUMN)\b/u.test(executable));
    });
  const lastPlainCommit = mayRequireRollback ? -1 :
    scan.statements.reduce((last, entry, index) =>
      /^\s*commit(?:\s+(?:work|transaction))?\s*;?\s*$/iu.test(entry.source) ? index : last, -1);
  let parserTypeOperations = 0;
  let routineHeaderQuotingUncertain = false;
  let routineTypeLookupUncertain = false;
  for (
    let statementOrdinal = 0;
    statementOrdinal < scan.statements.length;
    statementOrdinal += 1
  ) {
    const scanned = scan.statements[statementOrdinal];
    if (scanned === undefined) {
      continue;
    }
    let temporaryLifecycle = false;
    if (!state.transactionAborted) {
      const temporary = parsePostgresTemporaryTypeChange(scanned.source, !!state.temporaryTypes?.size);
      if (temporary === "unknown") state.temporaryTypesUnresolved = true;
      else if (temporary) temporaryLifecycle = recordTemporaryTypeChange(state, temporary, limits.maxObjects);
    }
    if (!state.transactionAborted && (/\b(?:quote_all_identifiers|search_path|set_config)\b/iu.test(scanned.source) ||
        /\bset\s+(?:(?:local|session)\s+)?schema\b/iu.test(scanned.source))) {
      const executable = postgresSqlLexicalView(scanned.source, false).normalized.trim();
      const setting = /^(?:SET\s+(?:(?:LOCAL|SESSION)\s+)?|RESET\s+)(SEARCH_PATH|QUOTE_ALL_IDENTIFIERS|<IDENT>)(?=\s|[;=]|$)/u
        .exec(executable)?.[1];
      const setSchema = /^SET\s+(?:(?:LOCAL|SESSION)\s+)?SCHEMA\s/u.test(executable);
      const dynamic = /\bSET_CONFIG\s*\(/u.test(executable) ||
        (/\bset_config\b/iu.test(scanned.source) && /<IDENT>\s*\(/u.test(executable) &&
          !/^CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b/u.test(executable));
      const searchPathChange = setSchema || setting === "SEARCH_PATH" ||
        (setting === "<IDENT>" && /"search_path"/iu.test(scanned.source));
      const firstDynamicKey = /\bset_config\s*\(\s*'([a-z_.]+)'\s*,/iu.exec(scanned.source)?.[1];
      const dynamicSearchPathChange = dynamic && (firstDynamicKey === undefined || firstDynamicKey.toLowerCase() === "search_path");
      if (searchPathChange || dynamicSearchPathChange) {
        const literalConfig = dynamicSearchPathChange
          ? /^\s*SELECT\s+(?:pg_catalog|"pg_catalog")\s*\.\s*(?:set_config|"set_config")\s*\(\s*'search_path'\s*,\s*'([^']*)'\s*,\s*(true|false)\s*\)\s*;?\s*$/iu.exec(scanned.source)
          : undefined;
        const local = (searchPathChange && /^SET\s+LOCAL\s/u.test(executable)) ||
          literalConfig?.[2]?.toLowerCase() === "true";
        const reset = searchPathChange && (/^RESET\s/u.test(executable) || /(?:=|\bTO)\s*DEFAULT\s*;?$/u.test(executable));
        const publicOnly = /^(?:SET\s+(?:(?:LOCAL|SESSION)\s+)?SEARCH_PATH\s*(?:=|TO)\s*PUBLIC)\s*;?$/u.test(executable) ||
          (setSchema && /'public'\s*;?\s*$/u.test(scanned.source));
        const literalSetting = searchPathChange ? /^\s*SET\s+(?:(?:LOCAL|SESSION)\s+)?(?:(?:search_path|"search_path")\s*(?:=|TO\b)\s*|SCHEMA\s+)([^;]+?)\s*;?\s*$/iu
          .exec(scanned.source)?.[1] : undefined;
        const unquotedSetting = searchPathChange
          ? /^SET\s+(?:(?:LOCAL|SESSION)\s+)?SEARCH_PATH\s*(?:=|TO\b)\s*([A-Z_][A-Z_\d$]*(?:\s*,\s*[A-Z_][A-Z_\d$]*)*)\s*;?$/u.exec(executable)?.[1]
          : undefined;
        const searchPath: SourceSearchPath = reset ? "default" : publicOnly ? "public" :
          literalSourceSearchPath(unquotedSetting ?? literalSetting ?? literalConfig?.[1]);
        if (local) {
          if (state.transaction !== undefined) state.localSearchPath = searchPath;
        } else {
          delete state.localSearchPath;
          if (searchPath === "default") delete state.sessionSearchPath;
          else state.sessionSearchPath = searchPath;
        }
      }
      routineTypeLookupUncertain ||= dynamicSearchPathChange || searchPathChange;
      routineHeaderQuotingUncertain ||= dynamic ||
        (setting === "<IDENT>" && /"quote_all_identifiers"/iu.test(scanned.source)) ||
        (setting === "QUOTE_ALL_IDENTIFIERS" &&
          !/^SET\s+(?:SESSION\s+)?QUOTE_ALL_IDENTIFIERS\s*(?:=|TO)\s*(?:OFF|FALSE|0)\s*;?$/u.test(executable));
    }
    const parsed = parsePostgresSourceOperation(scanned.source, {
      ordinal: statementOrdinal,
      maxBytes: limits.maxMigrationBytes,
      priorWork: parserPriorWork(state, parserTypeOperations)
    });
    if (incrementalReuse && parseResultIsTypeAware(parsed)) {
      return "incremental_type";
    }
    chargeParserWork(state, parsed.work);
    parserTypeOperations += parsed.work.typeOperations;
    if (parsed.status === "parsed" && (temporaryLifecycle ||
        (state.transactionAborted && !parsed.operations.some((operation) => operation.family === "transaction" &&
          ["commit", "rollback", "rollback_to"].includes(operation.action))))) {
      state.operationCount += parsed.operations.length;
      if (state.operationCount > limits.maxOperations) {
        state.truncated = true;
        degrade(state, COVERAGE_SUBJECTS, "failed");
        return "limit";
      }
      continue;
    }
    if (parsed.status === "issue") {
      const category =
        migration.analysis?.statements[statementOrdinal]?.category;
      const terminal = terminalParserIssue(parsed.issue);
      const localBound = [
        "enum_label_resource_bound_exceeded",
        "identifier_resource_bound_exceeded",
        "type_operation_budget_exceeded"
      ].includes(parsed.issue.code);
      const status: CoverageStatus =
        terminal || localBound ||
          parsed.issue.code === "enum_label_count_exceeded"
          ? "failed"
          : [
              "enum_label_standard_profile_bound_unsupported",
              "identifier_truncation_semantics_unsupported"
            ].includes(parsed.issue.code)
            ? "unsupported"
            : "partial";
      const subjects: readonly CoverageSubject[] =
        hintedIssueSubjects(parsed.issue) ??
        (parsed.issue.code.startsWith("enum_label_")
          ? ["source_intent.enum_labels", "source_intent.types"]
          : parsed.work.typeOperations > 0
            ? [
                "source_intent.enum_labels",
                "source_intent.type_dependencies",
                "source_intent.types"
              ]
            : issueSubjects(category));
      if (terminal) {
        state.truncated = true;
        degrade(state, COVERAGE_SUBJECTS, "failed");
      } else {
        degrade(state, subjects, status);
      }
      addDiagnostic(
        state,
        limits,
        diagnostic(
          `POSTGRES_SOURCE_${parsed.issue.code.toUpperCase()}`,
          terminal || localBound ? "error" : "warning",
          parsed.issue.message,
          scanned.location
        )
      );
      if (terminal) {
        return "limit";
      }
      continue;
    }
    if (parsed.operations.length === 0) continue;
    if (parsed.incompleteProceduralCoverage) {
      degrade(state, issueSubjects(migration.analysis?.statements[statementOrdinal]?.category));
      addDiagnostic(state, limits, diagnostic(
        "POSTGRES_SOURCE_UNSUPPORTED_DYNAMIC_SQL",
        "warning",
        "The procedural branch retains policy declarations with partial source coverage.",
        scanned.location
      ));
    }
    if (skipsConditionalCreateGroup(state, parsed.operations)) {
      state.operationCount += parsed.operations.length;
      if (state.operationCount > limits.maxOperations) {
        state.truncated = true;
        degrade(state, COVERAGE_SUBJECTS, "failed");
        return "limit";
      }
      continue;
    }
    const relationDrops = parsed.operations.filter(isRelationDrop);
    const relationDropGroup = relationDrops.length === parsed.operations.length;
    const needsCheckpoint = !relationDropGroup && (parsed.operations.length > 1 ||
      parsed.operations.some((operation) =>
        operation.family === "type" && operation.action === "drop"
      ));
    const insertGroup = needsCheckpoint && canJournalInsertGroup(parsed.operations)
      ? new Map<string, MutableFact | undefined>() : undefined;
    if (insertGroup !== undefined) state.insertGroup = insertGroup;
    const groupCheckpoint = needsCheckpoint && insertGroup === undefined
      ? checkpoint(state, limits)
      : undefined;
    if (needsCheckpoint && insertGroup === undefined && groupCheckpoint === undefined) {
      return "limit";
    }
    const coverageCheckpoint = new Map(state.coverage);
    const diagnosticCheckpoint = state.diagnostics.length;
    let applied = true;
    const typeDrops = parsed.operations.every((operation) =>
      operation.family === "type" && operation.action === "drop"
    );
    if (relationDropGroup) {
      const operation = relationDrops[0]!;
      const evidence = parserEvidenceFor(migration, statementOrdinal, operation);
      if (evidence === undefined) return "stale";
      state.operationCount += relationDrops.length;
      if (state.operationCount > limits.maxOperations) {
        state.truncated = true;
        degrade(state, COVERAGE_SUBJECTS, "failed");
        return "limit";
      }
      const outcome = applyRelationDropGroup(state, relationDrops, {
        evidence, location: scanned.location,
        ...(routineTypeLookupUncertain ? { routineTypeLookupUncertain: true as const } : {})
      }, limits);
      if (outcome === "restricted" && state.transaction !== undefined) state.transactionAborted = scanned.location;
      applied = outcome === true;
    } else if (typeDrops) {
      const operation = parsed.operations[0] as PostgresTypeSourceOperation;
      const evidence = parserEvidenceFor(
        migration,
        statementOrdinal,
        operation
      );
      if (evidence === undefined) {
        return "stale";
      }
      state.operationCount += parsed.operations.length;
      if (state.operationCount > limits.maxOperations) {
        state.truncated = true;
        degrade(state, COVERAGE_SUBJECTS, "failed");
        return "limit";
      }
      if (!admitReducerTypeTransitions(
        state,
        parsed.operations.length,
        { evidence, location: scanned.location },
        limits
      )) {
        return "limit";
      }
      applied = applyTypeDropGroup(
        state,
        parsed.operations as readonly PostgresTypeSourceOperation[],
        { evidence, location: scanned.location },
        limits
      );
    } else {
      let tableGroupApplies = true;
      const catalogOperations = statementOperationsInCatalogOrder(scanned.source, parsed.operations);
      const hasInlineColumnAdds = catalogOperations.some(operation =>
        operation.family === "column" && operation.inlineColumnAddIndex !== undefined);
      const appliedInlineColumnAdds = hasInlineColumnAdds ? new Set<number>() : undefined;
      for (const [operationIndex, parsedOperation] of catalogOperations.entries()) {
        if (operationIndex > 0 && !tableGroupApplies) {
          break;
        }
        const operation = operationIndex > 0 &&
          parsed.operations[0]?.family === "table" &&
          parsed.operations[0].action === "create"
          ? { ...parsedOperation, condition: "always" as const }
          : parsedOperation;
        const evidence = parserEvidenceFor(
          migration,
          statementOrdinal,
          operation
        );
        if (evidence === undefined) {
          return "stale";
        }
        const operationContext = conditionalCreateGroupContext(
          state,
          parsed.operations[0],
          { evidence, location: scanned.location, operationIndex,
            ...(appliedInlineColumnAdds === undefined ? {} : { appliedInlineColumnAdds }),
            ...(routineHeaderQuotingUncertain ? { routineHeaderQuotingUncertain: true as const } : {}),
            ...(routineTypeLookupUncertain || unqualifiedSourcePathUnresolved(state.localSearchPath ?? state.sessionSearchPath)
              ? { routineTypeLookupUncertain: true as const } : {}) }
        );
        if (!admitReducerTypeTransitions(
          state,
          reducerTypeTransitionUnits(operation),
          operationContext,
          limits
        )) {
          applied = false;
          break;
        }
        applied = applyOperation(
          state,
          operation,
          operation.family === "transaction" && operation.action === "begin" && statementOrdinal < lastPlainCommit
            ? { ...operationContext, knownCommit: true } : operationContext,
          limits
        );
        if (!applied || state.truncated) {
          break;
        }
        if (operationIndex === 0) {
          tableGroupApplies = createdTableForGroup(state, parsedOperation);
        }
      }
      delete state.insertGroup;
      if (applied && !tableGroupApplies) continue;
    }
    if (!applied && !state.truncated) {
      const localDiagnostics = state.diagnostics.slice(diagnosticCheckpoint);
      const failureCoverage = new Map(state.coverage);
      if (insertGroup !== undefined) restoreInsertGroup(state, insertGroup);
      if (groupCheckpoint !== undefined) {
        restoreCheckpoint(state, groupCheckpoint);
      }
      state.coverage = coverageCheckpoint;
      state.diagnostics.length = diagnosticCheckpoint;
      for (const [subject, status] of failureCoverage) {
        const priorStatus = state.coverage.get(subject) ?? "supported";
        if (rank(status) > rank(priorStatus)) {
          state.coverage.set(subject, status);
        }
      }
      for (const localDiagnostic of localDiagnostics) {
        addDiagnostic(state, limits, localDiagnostic);
      }
      addDiagnostic(
        state,
        limits,
        diagnostic(
          "POSTGRES_SOURCE_ATOMIC_TRANSITION_REJECTED",
          "error",
          "A semantic statement group was rejected atomically.",
          scanned.location
        )
      );
    }
    if (state.truncated) {
      return "limit";
    }
    for (const operation of parsed.operations) {
      // Schema moves record their transitions only after they apply.
      if (operation.family === "schema" && operation.action === "drop") continue;
      if ((operation.family === "table" || operation.family === "view") && operation.action === "set_schema") continue;
      if (operation.family === "function" && (operation.action === "set_schema" ||
          operation.copiedDefinitionFrom !== undefined || operation.bodyCopiedFrom !== undefined)) continue;
      const evidence = parserEvidenceFor(
        migration,
        statementOrdinal,
        operation
      );
      if (evidence === undefined) return "stale";
      recordSourceCatalogTransitions(
        state,
        operation,
        conditionalCreateGroupContext(
          state,
          parsed.operations[0],
          { evidence, location: scanned.location }
        ),
        !applied,
        limits
      );
    }
  }
  if (state.transaction === "commit_only") return "stale";
  return "ok";
}

function normalizeFact(fact: MutableFact): PostgresSourceIntentFact {
  const relationScoped =
    (fact.kind === "policy" || fact.kind === "trigger") &&
    fact.identity.parent !== undefined &&
    ([...relationRowTypeKinds, "relation_frontier"].includes(fact.identity.parent.kind))
      ? [
          ...fact.identity.parent.namespace,
          fact.identity.parent.name
        ]
      : [...fact.identity.namespace];
  const identity: DatabaseObjectIdentity = {
    namespace: relationScoped,
    name: fact.identity.name,
    ...(fact.identity.signature === undefined
      ? {}
      : { signature: fact.identity.signature }),
    ...(fact.identity.parent === undefined
      ? {}
      : { parentKey: parentKey(fact.identity.parent) })
  };
  return {
    kind: fact.kind,
    identity,
    attributes: structuredClone(fact.attributes),
    references: structuredClone(fact.references),
    evidence: fact.evidence.map(cloneEvidence),
    ...(fact.dialectDetail === undefined
      ? {}
      : { dialectDetail: structuredClone(fact.dialectDetail) })
  };
}

function resultCoverage(
  state: MutableState
): readonly DatabaseCoverage[] {
  return COVERAGE_SUBJECTS.map((subject) => {
    const status = state.coverage.get(subject) ?? "partial";
    return {
      subject,
      status,
      extractorId: POSTGRES_SOURCE_INTENT_REDUCER_ID,
      extractorVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
      detail: status === "supported"
        ? "All admitted transitions affecting this capability were reduced."
        : "One or more transitions or required identities remain incomplete."
    };
  });
}

function catalogObjects(
  facts: readonly PostgresSourceIntentFact[]
): readonly DatabaseCatalogObjectInput[] {
  const tables = new Set<string>();
  const frontiers = new Set<string>();
  const columns = new Set<string>();
  const routines = new Map<string, PostgresSourceIntentFact[]>();
  for (const fact of facts) {
    if (fact.kind === "function") {
      const key = JSON.stringify([fact.identity.namespace, fact.identity.name]);
      const group = routines.get(key) ?? [];
      group.push(fact);
      routines.set(key, group);
    }
    if (fact.kind === "table" || fact.kind === "relation_frontier") {
      (fact.kind === "table" ? tables : frontiers).add(selectorKey({ ...fact.identity, kind: "table" }));
    }
    if (fact.kind === "column" && fact.identity.parentKey !== undefined) {
      columns.add(JSON.stringify([fact.identity.namespace[0], fact.identity.parentKey, fact.identity.name]));
    }
  }
  return facts.map((fact) => catalogObject(fact, tables, frontiers, routines, columns));
}

function catalogObject(
  fact: PostgresSourceIntentFact,
  tables: ReadonlySet<string>,
  frontiers: ReadonlySet<string>,
  routines: ReadonlyMap<string, readonly PostgresSourceIntentFact[]>,
  knownColumns: ReadonlySet<string>
): DatabaseCatalogObjectInput {
  const foreignKey = fact.kind === "constraint" && fact.attributes.constraintKind === "foreign_key";
  const distinct = new Map<string, DatabaseObjectReferenceInput>();
  let foreignKeyTable: FactParent | undefined;
  for (const reference of fact.references) {
    if (reference.unresolvedNamespace) continue;
    let target = reference.target;
    const overloads = routines.get(JSON.stringify([target.namespace, target.name])) ?? [];
    const selected = overloads.find(other => other.identity.signature === target.signature);
    if (reference.copiedRoutineSource &&
        (selected?.attributes.creationOrdinal !== reference.copiedRoutineSource.creationOrdinal ||
          routineDefinitionFingerprint(selected) !== reference.copiedRoutineSource.definitionFingerprint)) continue;
    const disjoint = selected && overloads.every(other => other === selected ||
      Number(other.attributes.maxPositionalArguments) < Number(selected.attributes.minPositionalArguments) ||
      Number(other.attributes.minPositionalArguments) > Number(selected.attributes.maxPositionalArguments));
    let evidence = reference.siteEvidence === undefined ? fact.evidence : reference.relation !== "executes" || overloads.length <= 1 || disjoint
      ? reference.siteEvidence
      : reference.siteEvidence.map(item => ({ ...item, kind: "inferred" as const, confidence: "may" as const,
          detail: "The final source catalog contains multiple overloads for this routine name." }));
    if (reference.priorRoutineCallContract !== undefined && selected !== undefined &&
        (reference.priorRoutineCallContract === "" ||
          reference.priorRoutineCallContract !== routineCallContract(selected.attributes))) {
      target = { ...target, kind: "unresolved_routine_call" };
      evidence = evidence.map((item) => ({
        ...item,
        kind: "inferred",
        confidence: "unknown",
        detail: "The routine recreated at this name has a different callable signature contract."
      }));
    }
    if (foreignKey &&
        reference.relation === "references" && ["table", "relation_frontier"].includes(target.kind)) {
      const concrete = { ...target, kind: "table" };
      const key = selectorKey(concrete);
      if (tables.has(key) && fact.attributes.referencedTableBindingUnresolved !== true) {
        target = concrete;
        if (fact.attributes.referencedColumnBindingUnresolved !== true) foreignKeyTable = concrete;
      } else if (frontiers.has(key)) {
        target = { ...target, kind: "relation_frontier" };
        evidence = fact.evidence.map((item) => ({
          ...item, kind: "inferred", confidence: "may",
          detail: "The foreign key names this relation, whose defining migration is unavailable."
        }));
      } else if (fact.attributes.referencedTableBindingUnresolved === true) {
        continue;
      }
    }
    const projected = { relation: reference.relation, target: selectorForFact(target), evidence };
    distinct.set(canonicalDatabaseJson({
      relation: projected.relation,
      target: projected.target
    } as unknown as DatabaseJsonValue), projected);
  }
  const references = [...distinct.values()];
  const { parentKey: tableKey } = fact.identity;
  const { tableSchema, columns, includedColumns, referencedColumns } = fact.attributes;
  const exactColumnConstraint = fact.kind === "constraint" &&
    ["check", "primary_key", "unique"].includes(String(fact.attributes.constraintKind)) &&
    fact.attributes.columnDependencies !== "partial";
  const projectedColumns = new Set<string>();
  const appendColumnReferences = (names: DatabaseJsonValue | undefined, schema: string, key: string): void => {
    if (!Array.isArray(names)) return;
    for (const name of names) {
      if (typeof name !== "string") continue;
      const selector = JSON.stringify([schema, key, name]);
      if (projectedColumns.has(selector) || (fact.kind !== "index" && !knownColumns.has(selector))) continue;
      projectedColumns.add(selector);
      references.push({
        relation: "references",
        target: {
          family: "postgresql", dialect: "postgresql", kind: "column",
          identity: { namespace: [schema], name, parentKey: key }
        },
        evidence: fact.evidence
      });
    }
  };
  if ((fact.kind === "index" || fact.kind === "trigger" || exactColumnConstraint ||
      (foreignKey && fact.attributes.ownerColumnBindingUnresolved !== true)) &&
      tableKey !== undefined && typeof tableSchema === "string") {
    appendColumnReferences(columns, tableSchema, tableKey);
    appendColumnReferences(includedColumns, tableSchema, tableKey);
  }
  const targetSchema = foreignKeyTable?.namespace[0];
  if (foreignKeyTable !== undefined && targetSchema !== undefined) {
    const referencedTableKey = parentKey(foreignKeyTable);
    appendColumnReferences(referencedColumns, targetSchema, referencedTableKey);
    if (typeof fact.attributes.supportingPrimaryKey === "string") {
      references.push({
        relation: "depends_on",
        target: {
          family: "postgresql", dialect: "postgresql", kind: "constraint",
          identity: {
            namespace: [targetSchema], name: fact.attributes.supportingPrimaryKey, parentKey: referencedTableKey
          }
        },
        evidence: fact.evidence
      });
    }
  }
  return {
    kind: fact.kind,
    identity: fact.identity,
    attributes: fact.attributes,
    references,
    evidence: fact.evidence,
    ...(fact.dialectDetail === undefined
      ? {}
      : { dialectDetail: fact.dialectDetail })
  };
}

function createSnapshot(
  input: SupabaseSourceIntentReductionInput,
  state: MutableState,
  coverage: readonly DatabaseCoverage[],
  diagnostics: readonly DatabaseDiagnostic[],
  facts: readonly PostgresSourceIntentFact[],
  configHash: string
): PostgresSourceIntentSnapshot {
  const sourceCatalogTransitions = [...state.sourceCatalogTransitions.values()]
    .map((transition) => structuredClone(transition))
    .sort((left, right) => compareCodePoints(left.identity, right.identity));
  const content = {
    formatVersion: 2,
    reducerId: POSTGRES_SOURCE_INTENT_REDUCER_ID,
    reducerVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
    baselineVersion: POSTGRES_SOURCE_BASELINE_VERSION,
    adapterId: supabaseDatabaseAdapter.identity.adapterId,
    contextBindingHash: stableContextHash(input.context),
    projectRootPath: input.project.rootPath,
    migrationIdentities: migrationIdentities(input.project),
    migrationSetHash: input.project.migrationSetHash,
    configProjectionHash: configHash,
    driftStatus: "not_checked",
    sourceCatalogTransitions,
    facts,
    coverage,
    diagnostics,
    operationCount: state.operationCount,
    ...(state.sessionSearchPath === undefined ? {} : { sessionSearchPath: state.sessionSearchPath }),
    ...(state.temporaryTypes?.size ? { temporaryTypes: [...state.temporaryTypes.entries()].sort(([left], [right]) =>
      left.localeCompare(right)) } : {}),
    ...(state.temporaryTypesUnresolved ? { temporaryTypesUnresolved: true as const } : {})
  } satisfies Omit<PostgresSourceIntentSnapshot, "snapshotId">;
  const snapshot = freezeDatabaseValue(structuredClone({
    ...content,
    snapshotId: snapshotIdentityHashFromContent(content)
  } satisfies PostgresSourceIntentSnapshot));
  trustedSnapshots.add(snapshot);
  return snapshot;
}

function sortedDiagnostics(
  diagnostics: readonly DatabaseDiagnostic[]
): readonly DatabaseDiagnostic[] {
  return [...diagnostics].sort((left, right) =>
    compareCodePoints(left.code, right.code) ||
    compareCodePoints(left.location?.path ?? "", right.location?.path ?? "") ||
    (left.location?.startLine ?? 0) - (right.location?.startLine ?? 0) ||
    (left.location?.startColumn ?? 0) - (right.location?.startColumn ?? 0) ||
    compareCodePoints(left.message, right.message)
  );
}

export function reduceSupabaseSourceIntent(
  input: SupabaseSourceIntentReductionInput
): PostgresSourceIntentReductionResult {
  const limits = validateLimits(input.limits);
  if (limits === undefined) {
    return failureResult(
      "POSTGRES_SOURCE_INVALID_LIMIT",
      "Source-intent reducer limits are invalid."
    );
  }
  if (
    !Number.isFinite(Date.parse(input.generatedAt)) ||
    input.context.profiles.length === 0
  ) {
    return failureResult(
      "POSTGRES_SOURCE_INVALID_CONTEXT",
      "Source-intent generation context is invalid."
    );
  }
  const prior = input.priorSnapshot;
  const identityFailure = validateProjectIdentity(input, prior);
  if (identityFailure !== undefined) {
    return failureResult(
      "POSTGRES_SOURCE_IDENTITY_MISMATCH",
      identityFailure
    );
  }
  if (prior !== undefined && snapshotHasTypeAwareState(prior)) {
    return failureResult(
      "POSTGRES_SOURCE_TYPE_INCREMENTAL_RECOMPUTE_REQUIRED",
      "Type-aware source intent requires a full bounded recomputation."
    );
  }
  const state = initializeState(input, prior);
  for (const projectIssue of input.project.issues) {
    if (
      projectIssue.code !== "non_forward_migration_artifact" ||
      state.diagnostics.some((item) =>
        item.code === "POSTGRES_SOURCE_NON_FORWARD_MIGRATION_ARTIFACT_EXCLUDED" &&
        item.location?.path === projectIssue.path
      )
    ) {
      continue;
    }
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_NON_FORWARD_MIGRATION_ARTIFACT_EXCLUDED",
        "warning",
        "A non-forward migration artifact was excluded from canonical source history.",
        { path: projectIssue.path, startLine: 1, startColumn: 1 }
      )
    );
  }
  const prefixLength = prior?.migrationIdentities.length ?? 0;
  for (let index = 0; index < input.project.migrations.length; index += 1) {
    const migration = input.project.migrations[index];
    if (migration === undefined) {
      continue;
    }
    const admitted = admittedMigrationInput(
      input.workspaceInputs,
      migration
    );
    if (admitted === undefined) {
      return failureResult(
        "POSTGRES_SOURCE_INPUT_STALE",
        "An admitted migration input is absent, duplicated, deleted, or stale."
      );
    }
    if (index < prefixLength) {
      const verified = readPostgresMigration(
        admitted,
        input.root,
        limits.maxMigrationBytes
      );
      if (!("text" in verified)) {
        return failureResult(
          "POSTGRES_SOURCE_INPUT_STALE",
          "An incremental migration prefix no longer matches the workspace snapshot."
        );
      }
      if (sourceContainsTypeAwareStatement(
        verified.text,
        migration,
        limits
      )) {
        return failureResult(
          "POSTGRES_SOURCE_TYPE_INCREMENTAL_RECOMPUTE_REQUIRED",
          "Type-aware source intent requires a full bounded recomputation."
        );
      }
      continue;
    }
    const processed = processMigration(
      state,
      migration,
      admitted,
      input.root,
      limits,
      prior !== undefined
    );
    if (processed === "stale") {
      return failureResult(
        "POSTGRES_SOURCE_INPUT_STALE",
        "Migration content or parser identity changed during reduction."
      );
    }
    if (processed === "limit") {
      const bounded = terminalBoundDiagnostic(state);
      return failureResult(
        bounded?.code ?? "POSTGRES_SOURCE_LIMIT_EXHAUSTED",
        bounded?.message ??
          "Source-intent reduction exhausted a configured resource bound.",
        "failed",
        true
      );
    }
    if (processed === "incremental_type") {
      return failureResult(
        "POSTGRES_SOURCE_TYPE_INCREMENTAL_RECOMPUTE_REQUIRED",
        "Type-aware source intent requires a full bounded recomputation."
      );
    }
  }
  if (state.transaction !== undefined) {
    if (state.transaction !== "commit_only") restoreCheckpoint(state, state.transaction);
    degrade(state, COVERAGE_SUBJECTS);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_OPEN_TRANSACTION",
        "warning",
        "The ordered source sequence ends with an unresolved transaction."
      )
    );
    delete state.transaction;
    delete state.transactionAborted;
    delete state.savepoints;
  }
  if (input.project.config === undefined) {
    degrade(state, ["source_intent.configuration"]);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "SUPABASE_CONFIG_MISSING",
        "warning",
        "A deterministic Supabase migration catalog was admitted without config.toml.",
        {
          path: `${input.project.rootPath}/config.toml`,
          startLine: 1,
          startColumn: 1
        }
      )
    );
  }
  if ((input.project.config?.declarativeSchemaPathCount ?? 0) !== 0) {
    degrade(state, COVERAGE_SUBJECTS);
    addDiagnostic(
      state,
      limits,
      diagnostic(
        "POSTGRES_SOURCE_DECLARATIVE_SCHEMA_UNPROCESSED",
        "warning",
        "Configured declarative schema paths are not part of this reducer input."
      )
    );
  }
  if (state.truncated) {
    return failureResult(
      "POSTGRES_SOURCE_LIMIT_EXHAUSTED",
      "Source-intent reduction exhausted a configured resource bound.",
      "failed",
      true
    );
  }
  if ([...state.facts.values()].some((fact) =>
    fact.evidenceLimitExceeded === true
  )) {
    return failureResult(
      "POSTGRES_SOURCE_EVIDENCE_LIMIT",
      "Source-intent evidence exceeds the configured per-object limit.",
      "failed",
      true
    );
  }

  const coverage = resultCoverage(state);
  const diagnostics = sortedDiagnostics(state.diagnostics);
  const relationDiagnostics = mechanicalRelationDiagnostics(state);
  const configHash = configProjectionHash(input.project);
  const facts = [...state.facts.values()]
    .map(normalizeFact)
    .sort((left, right) =>
      compareCodePoints(
        canonicalDatabaseJson({
          identity: left.identity as unknown as DatabaseJsonValue,
          kind: left.kind
        }),
        canonicalDatabaseJson({
          identity: right.identity as unknown as DatabaseJsonValue,
          kind: right.kind
        })
      )
    );
  const snapshot = createSnapshot(
    input,
    state,
    coverage,
    diagnostics,
    facts,
    configHash
  );
  const serializedBytes = Buffer.byteLength(
    canonicalDatabaseJson(snapshot as unknown as DatabaseJsonValue),
    "utf8"
  );
  if (serializedBytes > limits.maxSerializedBytes) {
    return failureResult(
      "POSTGRES_SOURCE_SERIALIZED_LIMIT",
      "Source-intent snapshot exceeds the configured serialized byte limit.",
      "failed",
      true
    );
  }

  let catalog: DatabaseCatalog;
  const adapter = input.project.dialect === "postgresql" ? postgresqlDatabaseAdapter : supabaseDatabaseAdapter;
  try {
    catalog = createDatabaseCatalog({
      layer: "source_intent",
      ...sourceCatalogIdentity(input.project),
      context: input.context,
      adapter: adapter.identity,
      ...(input.project.config?.databaseMajorVersion === undefined
        ? {}
        : {
            engine: {
              version: String(
                input.project.config.databaseMajorVersion
              )
            }
          }),
      capabilities: adapter.capabilities,
      coverage,
      diagnostics,
      objects: catalogObjects(facts),
      generatedAt: input.generatedAt
    });
  } catch {
    return failureResult(
      "POSTGRES_SOURCE_PUBLICATION_REJECTED",
      "Canonical source-intent publication validation rejected the result."
    );
  }
  const complete = coverage.every((item) => item.status === "supported") &&
    diagnostics.every((item) => item.severity !== "error");
  return freezeDatabaseValue({
    complete,
    truncated: false,
    catalog,
    snapshot,
    coverage,
    diagnostics,
    mechanicalSites: state.mechanicalSites,
    relationDiagnostics
  });
}
