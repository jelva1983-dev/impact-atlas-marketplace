export const POSTGRES_SOURCE_OPERATION_FORMAT_VERSION = 4 as const;

export interface PostgresSourceIdentifier {
  /**
   * PostgreSQL-folded value for an unquoted identifier, or the exact decoded
   * value for a quoted identifier.
   */
  readonly value: string;
  readonly quoted: boolean;
}

export interface PostgresSourceQualifiedName {
  readonly parts: readonly [
    PostgresSourceIdentifier,
    ...PostgresSourceIdentifier[]
  ];
}

export interface PostgresSourceEnumLabelOperand {
  /**
   * Full SHA-256 digest over the decoded label with the enum-label domain.
   * The decoded label and its source lexeme are never retained.
   */
  readonly hash: string;
  readonly decodedByteLength: number;
}

export interface PostgresSourceOrderedEnumLabel
  extends PostgresSourceEnumLabelOperand {
  readonly order: number;
}

export interface PostgresSourceTypeDependencySelector {
  /**
   * Only a two-component schema/type name is resolved. Unqualified or
   * otherwise ambiguous names remain explicit and are never search-path
   * guessed.
   */
  readonly resolution: "resolved" | "unresolved";
  readonly name: PostgresSourceQualifiedName;
  readonly arrayDimensions: number;
}

export interface PostgresSourceRoutineTypeDependency {
  readonly role: "argument" | "result";
  readonly position: number;
  readonly selector: PostgresSourceTypeDependencySelector;
}

export interface PostgresSourceOperationWork {
  /** Attempted enum-label operands, including rejected operands. */
  readonly enumLabelOperands: number;
  /** Decoded UTF-8 label bytes charged before semantic admission. */
  readonly enumLabelDecodedBytes: number;
  /** Type operations or grouped type targets attempted by this statement. */
  readonly typeOperations: number;
}

export type PostgresSourceOperationCondition =
  | "always"
  | "if_exists"
  | "if_not_exists";

interface PostgresSourceOperationBase {
  readonly formatVersion: typeof POSTGRES_SOURCE_OPERATION_FORMAT_VERSION;
  readonly statementFingerprint: string;
  readonly ordinal: number;
  readonly condition: PostgresSourceOperationCondition;
  readonly cascade?: boolean;
}

export interface PostgresSchemaSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "schema";
  readonly action: "create" | "alter" | "drop" | "rename";
  readonly object: PostgresSourceQualifiedName;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly owner?: PostgresSourceIdentifier;
  readonly definitionHash?: string;
}

export interface PostgresTableSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "table";
  readonly action: "create" | "alter" | "drop" | "rename" | "set_schema";
  readonly object: PostgresSourceQualifiedName;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly schema?: PostgresSourceIdentifier;
  readonly definitionHash?: string;
  readonly redactedColumnDefinitions?: true;
  readonly sourceCondition?: "procedural_conditional";
}

export interface PostgresColumnSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "column";
  readonly action: "add" | "alter" | "drop" | "rename";
  readonly table: PostgresSourceQualifiedName;
  readonly column: PostgresSourceIdentifier;
  readonly inlineColumnAddIndex?: number;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly dataType?: string;
  readonly typeDependency?: PostgresSourceTypeDependencySelector;
  readonly nullable?: boolean;
  readonly defaultExpressionHash?: string;
  readonly generatedExpressionHash?: string;
  readonly identity?: "always" | "by_default" | "none";
  readonly definitionHash?: string;
}

export interface PostgresConstraintSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "constraint";
  readonly action: "add" | "alter" | "drop" | "rename" | "validate";
  readonly table: PostgresSourceQualifiedName;
  readonly constraint?: PostgresSourceIdentifier;
  readonly inlineColumnAddIndex?: number;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly constraintKind?:
    | "check"
    | "foreign_key"
    | "primary_key"
    | "unique";
  readonly columns?: readonly PostgresSourceIdentifier[];
  readonly partialColumnDependencies?: true;
  readonly generatedCheckColumn?: PostgresSourceIdentifier;
  readonly includedColumns?: readonly PostgresSourceIdentifier[];
  readonly deferrablePrimaryKey?: true;
  readonly referencedTable?: PostgresSourceQualifiedName;
  readonly referencedColumns?: readonly PostgresSourceIdentifier[];
  readonly onDelete?:
    | "cascade"
    | "no_action"
    | "restrict"
    | "set_default"
    | "set_null";
  readonly onUpdate?:
    | "cascade"
    | "no_action"
    | "restrict"
    | "set_default"
    | "set_null";
  /**
   * The statement is explicit static DDL retained from inside a procedural
   * condition. Its identity is source evidence, but its deployed existence is
   * not promoted to unconditional truth.
   */
  readonly sourceCondition?: "procedural_conditional";
  readonly validated?: boolean;
  readonly definitionHash?: string;
}

export interface PostgresIndexSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "index";
  readonly action: "create" | "alter" | "drop" | "rename" | "reindex";
  readonly object: PostgresSourceQualifiedName;
  readonly table?: PostgresSourceQualifiedName;
  readonly columns?: readonly PostgresSourceIdentifier[];
  readonly partialColumnDependencies?: true;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly unique?: boolean;
  readonly method?: string;
  readonly definitionHash?: string;
  readonly predicateHash?: string;
}

export interface PostgresViewSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "view";
  readonly action:
    | "create"
    | "create_or_replace"
    | "alter"
    | "drop"
    | "rename"
    | "set_schema"
    | "refresh";
  readonly object: PostgresSourceQualifiedName;
  readonly materialized: boolean;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly schema?: PostgresSourceIdentifier;
  readonly owner?: PostgresSourceIdentifier;
  readonly securityBarrier?: boolean;
  readonly securityInvoker?: boolean;
  readonly dependencyState?: "complete" | "none" | "partial";
  readonly dependencies?: readonly PostgresSourceQualifiedName[];
  readonly checkOption?: "cascaded" | "local" | "none";
  readonly definitionHash?: string;
}

export interface RoutineCallSite {
  readonly lineOffset: number;
  readonly column: number;
  readonly argumentCount: number;
}

export interface PostgresFunctionSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "function";
  readonly action:
    | "create"
    | "create_or_replace"
    | "alter"
    | "drop"
    | "rename"
    | "set_schema";
  readonly object: PostgresSourceQualifiedName;
  readonly routineKind: "function" | "procedure";
  readonly copiedDefinitionFrom?: PostgresSourceQualifiedName;
  readonly unqualifiedCopyHelpers?: true;
  readonly bodyCopiedFrom?: {
    readonly name: PostgresSourceQualifiedName;
    readonly identityArguments: string;
    readonly unqualifiedHelpers: boolean;
  };
  readonly renameTo?: PostgresSourceIdentifier;
  readonly schema?: PostgresSourceIdentifier;
  readonly identityArguments?: string;
  readonly callableArgumentsHash?: string;
  readonly argumentNames?: readonly PostgresSourceIdentifier[];
  readonly positionalArity?: { readonly min: number; readonly max: number };
  readonly requiredArgumentNames?: readonly PostgresSourceIdentifier[];
  readonly returnIdentity?: string;
  readonly typeDependencies?: readonly PostgresSourceRoutineTypeDependency[];
  readonly signatureHash?: string;
  readonly definitionHash?: string;
  readonly bodyHash?: string;
  readonly owner?: PostgresSourceIdentifier;
  readonly securityMode?: "definer" | "invoker";
  readonly language?: PostgresSourceIdentifier;
  readonly bodyReferenceState?:
    | "dynamic"
    | "no_references"
    | "qualified"
    | "unresolved"
    | "unsupported";
  readonly dependencyState?: "complete" | "none" | "partial";
  readonly dependencies?: readonly {
    readonly referenceSites?: readonly Pick<RoutineCallSite, "lineOffset" | "column">[];
    readonly callSites?: readonly RoutineCallSite[];
    readonly relation: "executes" | "reads" | "refreshes" | "writes";
    readonly target: PostgresSourceQualifiedName;
  }[];
  readonly searchPathState?:
    | "explicit"
    | "explicit_unknown"
    | "reset";
  readonly searchPath?: readonly PostgresSourceIdentifier[];
  readonly configurationHash?: string;
}

export interface PostgresTriggerSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "trigger";
  readonly action:
    | "create"
    | "alter"
    | "drop"
    | "rename"
    | "enable"
    | "disable";
  readonly object: PostgresSourceIdentifier;
  readonly table: PostgresSourceQualifiedName;
  readonly routine?: PostgresSourceQualifiedName;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly replace?: true;
  readonly granularity?: "row" | "statement";
  readonly timing?: "after" | "before" | "instead_of";
  readonly events?: readonly ("delete" | "insert" | "truncate" | "update")[];
  readonly updateColumns?: readonly PostgresSourceIdentifier[];
  readonly partialColumnDependencies?: true;
  readonly usesTransitionRelations?: true;
  readonly whenUsesRowVariables?: true;
  readonly enabled?: "always" | "disabled" | "origin" | "replica";
  readonly definitionHash?: string;
}

export interface PostgresUserTriggerStateSourceOperation extends PostgresSourceOperationBase {
  readonly family: "trigger";
  readonly action: "set_user_enabled";
  readonly table: PostgresSourceQualifiedName;
  readonly enabled: "disabled" | "origin";
  readonly only: boolean;
}

export interface PostgresExtensionSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "extension";
  readonly action: "create" | "alter" | "drop" | "update";
  readonly object: PostgresSourceIdentifier;
  readonly schema?: PostgresSourceQualifiedName;
  readonly versionHash?: string;
  readonly definitionHash?: string;
}

export interface PostgresRoleSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "role";
  readonly action: "create" | "alter" | "drop" | "rename";
  readonly object: PostgresSourceIdentifier;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly login?: boolean;
  readonly superuser?: boolean;
  readonly bypassRls?: boolean;
  readonly inherit?: boolean;
  readonly definitionHash?: string;
}

export interface PostgresRoleMembershipSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "role_membership";
  readonly action: "grant" | "revoke";
  readonly roles: readonly PostgresSourceIdentifier[];
  readonly members: readonly PostgresSourceIdentifier[];
  readonly adminOption?: boolean;
  readonly inheritOption?: boolean;
  readonly setOption?: boolean;
  readonly definitionHash: string;
}

export interface PostgresTypeSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "type";
  readonly action:
    | "create"
    | "add_value"
    | "rename_value"
    | "rename"
    | "set_schema"
    | "drop";
  readonly object: PostgresSourceQualifiedName;
  readonly typeKind: "enum";
  readonly labels?: readonly PostgresSourceOrderedEnumLabel[];
  readonly label?: PostgresSourceEnumLabelOperand;
  readonly placement?: {
    readonly relation: "before" | "after";
    readonly neighbor: PostgresSourceEnumLabelOperand;
  };
  readonly oldLabel?: PostgresSourceEnumLabelOperand;
  readonly newLabel?: PostgresSourceEnumLabelOperand;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly schema?: PostgresSourceIdentifier;
  readonly definitionHash?: string;
}

export interface PostgresOwnershipSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "ownership";
  readonly action: "set";
  readonly targetKind:
    | "database"
    | "function"
    | "index"
    | "procedure"
    | "schema"
    | "sequence"
    | "table"
    | "view";
  readonly target: PostgresSourceQualifiedName;
  readonly identityArguments?: string;
  readonly owner: PostgresSourceIdentifier;
}

export type PostgresGrantTargetKind =
  | "database"
  | "domain"
  | "foreign_data_wrapper"
  | "foreign_server"
  | "function"
  | "language"
  | "large_object"
  | "parameter"
  | "procedure"
  | "routine"
  | "schema"
  | "sequence"
  | "table"
  | "tablespace"
  | "type"
  | "role_membership"
  | "unknown";

export interface PostgresGrantSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "grant";
  readonly action: "grant" | "revoke";
  readonly targetKind: PostgresGrantTargetKind;
  readonly targets: readonly PostgresSourceQualifiedName[];
  readonly targetIdentityArguments?: readonly string[];
  readonly allInSchemas?: readonly PostgresSourceQualifiedName[];
  readonly grantees: readonly PostgresSourceIdentifier[];
  readonly privileges: readonly string[];
  readonly grantOption?: boolean;
  readonly definitionHash: string;
}

export interface PostgresDefaultPrivilegeSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "default_privilege";
  readonly action: "grant" | "revoke";
  readonly targetKind: PostgresGrantTargetKind;
  readonly forRoles: readonly PostgresSourceIdentifier[];
  readonly schemas: readonly PostgresSourceQualifiedName[];
  readonly grantees: readonly PostgresSourceIdentifier[];
  readonly privileges: readonly string[];
  readonly grantOption?: boolean;
  readonly definitionHash: string;
}

export interface PostgresRlsSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "rls";
  readonly action: "enable" | "disable" | "force" | "no_force";
  readonly table: PostgresSourceQualifiedName;
}

export interface PostgresPolicySourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "policy";
  readonly action: "create" | "alter" | "drop" | "rename" | "assert_exists";
  readonly object: PostgresSourceIdentifier;
  readonly table: PostgresSourceQualifiedName;
  readonly renameTo?: PostgresSourceIdentifier;
  readonly command?: "all" | "delete" | "insert" | "select" | "update";
  readonly permissive?: boolean;
  readonly roles?: readonly PostgresSourceIdentifier[];
  readonly usingExpressionHash?: string;
  readonly checkExpressionHash?: string;
  readonly usingExpressionClass?:
    | "constant_false"
    | "constant_true"
    | "present_unknown";
  readonly checkExpressionClass?:
    | "constant_false"
    | "constant_true"
    | "present_unknown";
  readonly definitionHash?: string;
  readonly predicateHash?: string;
  readonly sourceCondition?: "procedural_conditional" | "procedural_catalog_assertion";
}

export interface PostgresTransactionSourceOperation
  extends PostgresSourceOperationBase {
  readonly family: "transaction";
  readonly action: "begin" | "commit" | "rollback" | "savepoint" | "rollback_to" | "release";
  readonly savepoint?: PostgresSourceIdentifier;
}

export type PostgresSourceOperation =
  | PostgresSchemaSourceOperation
  | PostgresTableSourceOperation
  | PostgresColumnSourceOperation
  | PostgresConstraintSourceOperation
  | PostgresIndexSourceOperation
  | PostgresViewSourceOperation
  | PostgresFunctionSourceOperation
  | PostgresTriggerSourceOperation
  | PostgresUserTriggerStateSourceOperation
  | PostgresExtensionSourceOperation
  | PostgresRoleSourceOperation
  | PostgresRoleMembershipSourceOperation
  | PostgresTypeSourceOperation
  | PostgresOwnershipSourceOperation
  | PostgresGrantSourceOperation
  | PostgresDefaultPrivilegeSourceOperation
  | PostgresRlsSourceOperation
  | PostgresPolicySourceOperation
  | PostgresTransactionSourceOperation;

export type PostgresSourceOperationIssueCode =
  | "empty_statement"
  | "input_too_large"
  | "invalid_limit"
  | "too_many_tokens"
  | "multiple_statements"
  | "unterminated_construct"
  | "invalid_identifier"
  | "enum_label_count_exceeded"
  | "enum_label_standard_profile_bound_unsupported"
  | "enum_label_resource_bound_exceeded"
  | "enum_label_work_exceeded"
  | "identifier_truncation_semantics_unsupported"
  | "identifier_resource_bound_exceeded"
  | "type_operation_budget_exceeded"
  | "unsupported_dynamic_sql"
  | "unsupported_statement"
  | "unsupported_transition"
  | "ambiguous_statement";

export type PostgresSourceOperationIssueSubjectHint =
  | "object_privileges"
  | "ownership"
  | "types";

export interface PostgresSourceOperationIssue {
  readonly code: PostgresSourceOperationIssueCode;
  /** Whether the rejected statement may be skipped or reduction must stop. */
  readonly scope: "statement" | "migration";
  /**
   * A fixed public message. It never contains source-derived text.
   */
  readonly message: string;
  /** Fixed, source-free reducer coverage hints for rejected statements. */
  readonly subjectHints?: readonly PostgresSourceOperationIssueSubjectHint[];
}

export type PostgresSourceOperationParseResult =
  | {
      readonly status: "parsed";
      readonly formatVersion: typeof POSTGRES_SOURCE_OPERATION_FORMAT_VERSION;
      readonly statementFingerprint: string;
      readonly work: PostgresSourceOperationWork;
      readonly operations: readonly PostgresSourceOperation[];
      readonly incompleteProceduralCoverage?: true;
    }
  | {
      readonly status: "issue";
      readonly formatVersion: typeof POSTGRES_SOURCE_OPERATION_FORMAT_VERSION;
      readonly statementFingerprint: string;
      readonly work: PostgresSourceOperationWork;
      readonly issue: PostgresSourceOperationIssue;
    };
