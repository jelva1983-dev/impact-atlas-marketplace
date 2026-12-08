import { stableId } from "../../../core/infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue
} from "../../../core/database/canonical-database-json.js";
import {
  validatePostgresCatalogInput
} from "./postgres-catalog-validation.js";

export type PostgresCatalogProvenance =
  | "source_intent"
  | "replayed_schema"
  | "live_introspection";

export type PostgresCatalogObjectKind =
  | "table"
  | "view"
  | "function"
  | "trigger"
  | "policy"
  | "grant"
  | "extension";

export type PostgresPrivilege =
  | "CONNECT"
  | "CREATE"
  | "DELETE"
  | "EXECUTE"
  | "INSERT"
  | "REFERENCES"
  | "SELECT"
  | "TEMPORARY"
  | "TRIGGER"
  | "TRUNCATE"
  | "UPDATE"
  | "USAGE";

interface PostgresObjectBase {
  readonly id: string;
  readonly kind: PostgresCatalogObjectKind;
}

export interface PostgresColumn {
  readonly name: string;
  readonly ordinal: number;
  readonly dataType: string;
  readonly nullable: boolean;
  readonly defaultExpressionHash?: string;
  readonly generatedExpressionHash?: string;
  readonly identity?: "always" | "by_default";
}

export interface PostgresTable extends PostgresObjectBase {
  readonly kind: "table";
  readonly schema: string;
  readonly name: string;
  readonly owner: string;
  readonly rowLevelSecurity: boolean;
  readonly forceRowLevelSecurity: boolean;
  readonly columns: readonly PostgresColumn[];
  readonly primaryKey: readonly string[];
}

export interface PostgresView extends PostgresObjectBase {
  readonly kind: "view";
  readonly schema: string;
  readonly name: string;
  readonly owner: string;
  readonly materialized: boolean;
  readonly definitionHash: string;
  readonly securityBarrier: boolean;
}

export interface PostgresFunction extends PostgresObjectBase {
  readonly kind: "function";
  readonly schema: string;
  readonly name: string;
  readonly identityArguments: string;
  readonly owner: string;
  readonly resultType: string;
  readonly language: string;
  readonly volatility: "immutable" | "stable" | "volatile";
  readonly securityDefiner: boolean;
  readonly bodyHash: string;
}

export interface PostgresTrigger extends PostgresObjectBase {
  readonly kind: "trigger";
  readonly schema: string;
  readonly tableName: string;
  readonly name: string;
  readonly timing: "before" | "after" | "instead_of";
  readonly events: readonly ("delete" | "insert" | "truncate" | "update")[];
  readonly functionSchema: string;
  readonly functionName: string;
  readonly functionIdentityArguments: string;
  readonly enabled: "always" | "disabled" | "origin" | "replica";
  readonly conditionHash?: string;
}

export interface PostgresPolicy extends PostgresObjectBase {
  readonly kind: "policy";
  readonly schema: string;
  readonly tableName: string;
  readonly name: string;
  readonly command: "all" | "delete" | "insert" | "select" | "update";
  readonly permissive: boolean;
  readonly roles: readonly string[];
  readonly usingExpressionHash?: string;
  readonly checkExpressionHash?: string;
}

export interface PostgresGrantTarget {
  readonly kind: "database" | "function" | "schema" | "sequence" | "table" | "view";
  readonly schema?: string;
  readonly name: string;
  readonly identityArguments?: string;
}

export interface PostgresGrant extends PostgresObjectBase {
  readonly kind: "grant";
  readonly target: PostgresGrantTarget;
  readonly grantee: string;
  readonly grantor: string;
  readonly privileges: readonly PostgresPrivilege[];
  readonly grantable: boolean;
}

export interface PostgresExtension extends PostgresObjectBase {
  readonly kind: "extension";
  readonly name: string;
  readonly schema: string;
  readonly version: string;
}

export type PostgresCatalogObject =
  | PostgresTable
  | PostgresView
  | PostgresFunction
  | PostgresTrigger
  | PostgresPolicy
  | PostgresGrant
  | PostgresExtension;

type WithoutId<T> = Omit<T, "id">;

export type PostgresCatalogObjectInput =
  | WithoutId<PostgresTable>
  | WithoutId<PostgresView>
  | WithoutId<PostgresFunction>
  | WithoutId<PostgresTrigger>
  | WithoutId<PostgresPolicy>
  | WithoutId<PostgresGrant>
  | WithoutId<PostgresExtension>;

export interface PostgresCatalogInput {
  readonly provenance: PostgresCatalogProvenance;
  readonly serverVersion: string;
  readonly databaseNameFingerprint?: string;
  readonly objects: readonly PostgresCatalogObjectInput[];
}

export interface PostgresCatalog {
  readonly formatVersion: 1;
  readonly id: string;
  readonly provenance: PostgresCatalogProvenance;
  readonly serverVersion: string;
  readonly databaseNameFingerprint?: string;
  readonly objects: readonly PostgresCatalogObject[];
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort(compareCodePoints);
}

function objectIdentity(object: PostgresCatalogObjectInput): string {
  switch (object.kind) {
    case "table":
    case "view":
      return canonicalDatabaseJson([
        object.kind, object.schema, object.name
      ]);
    case "function":
      return canonicalDatabaseJson([
        "function", object.schema, object.name, object.identityArguments
      ]);
    case "trigger":
    case "policy":
      return canonicalDatabaseJson([
        object.kind, object.schema, object.tableName, object.name
      ]);
    case "grant": {
      return canonicalDatabaseJson([
        "grant",
        object.target.kind,
        object.target.schema ?? null,
        object.target.name,
        object.target.identityArguments ?? null,
        object.grantee,
        object.grantor
      ]);
    }
    case "extension":
      return canonicalDatabaseJson(["extension", object.name]);
  }
}

function normalizeColumn(column: PostgresColumn): PostgresColumn {
  const normalized: PostgresColumn = {
    name: column.name,
    ordinal: column.ordinal,
    dataType: column.dataType,
    nullable: column.nullable
  };
  return {
    ...normalized,
    ...(column.defaultExpressionHash === undefined
      ? {}
      : { defaultExpressionHash: column.defaultExpressionHash }),
    ...(column.generatedExpressionHash === undefined
      ? {}
      : { generatedExpressionHash: column.generatedExpressionHash }),
    ...(column.identity === undefined ? {} : { identity: column.identity })
  };
}

function normalizeTarget(target: PostgresGrantTarget): PostgresGrantTarget {
  return {
    kind: target.kind,
    name: target.name,
    ...(target.schema === undefined ? {} : { schema: target.schema }),
    ...(target.identityArguments === undefined
      ? {}
      : { identityArguments: target.identityArguments })
  };
}

function normalizeObject(
  object: PostgresCatalogObjectInput
): PostgresCatalogObject {
  const id = stableId("pg", objectIdentity(object));
  switch (object.kind) {
    case "table":
      return {
        id,
        kind: "table",
        schema: object.schema,
        name: object.name,
        owner: object.owner,
        rowLevelSecurity: object.rowLevelSecurity,
        forceRowLevelSecurity: object.forceRowLevelSecurity,
        columns: [...object.columns]
          .map(normalizeColumn)
          .sort((left, right) =>
            left.ordinal - right.ordinal ||
            compareCodePoints(left.name, right.name)
          ),
        primaryKey: [...object.primaryKey]
      };
    case "view":
      return {
        id,
        kind: "view",
        schema: object.schema,
        name: object.name,
        owner: object.owner,
        materialized: object.materialized,
        definitionHash: object.definitionHash,
        securityBarrier: object.securityBarrier
      };
    case "function":
      return {
        id,
        kind: "function",
        schema: object.schema,
        name: object.name,
        identityArguments: object.identityArguments,
        owner: object.owner,
        resultType: object.resultType,
        language: object.language,
        volatility: object.volatility,
        securityDefiner: object.securityDefiner,
        bodyHash: object.bodyHash
      };
    case "trigger":
      return {
        id,
        kind: "trigger",
        schema: object.schema,
        tableName: object.tableName,
        name: object.name,
        timing: object.timing,
        events: sortedUnique(object.events) as PostgresTrigger["events"],
        functionSchema: object.functionSchema,
        functionName: object.functionName,
        functionIdentityArguments: object.functionIdentityArguments,
        enabled: object.enabled,
        ...(object.conditionHash === undefined
          ? {}
          : { conditionHash: object.conditionHash })
      };
    case "policy":
      return {
        id,
        kind: "policy",
        schema: object.schema,
        tableName: object.tableName,
        name: object.name,
        command: object.command,
        permissive: object.permissive,
        roles: sortedUnique(object.roles),
        ...(object.usingExpressionHash === undefined
          ? {}
          : { usingExpressionHash: object.usingExpressionHash }),
        ...(object.checkExpressionHash === undefined
          ? {}
          : { checkExpressionHash: object.checkExpressionHash })
      };
    case "grant":
      return {
        id,
        kind: "grant",
        target: normalizeTarget(object.target),
        grantee: object.grantee,
        grantor: object.grantor,
        privileges: sortedUnique(object.privileges) as readonly PostgresPrivilege[],
        grantable: object.grantable
      };
    case "extension":
      return {
        id,
        kind: "extension",
        name: object.name,
        schema: object.schema,
        version: object.version
      };
  }
}

function serializeCatalog(
  input: PostgresCatalogInput,
  objects: readonly PostgresCatalogObject[]
): string {
  return canonicalDatabaseJson({
    formatVersion: 1,
    provenance: input.provenance,
    serverVersion: input.serverVersion,
    databaseNameFingerprint: input.databaseNameFingerprint ?? null,
    objects: objects as never
  });
}

export function createPostgresCatalog(
  input: PostgresCatalogInput
): PostgresCatalog {
  validatePostgresCatalogInput(input);
  const objects = input.objects
    .map(normalizeObject)
    .sort((left, right) => compareCodePoints(left.id, right.id));
  const duplicate = objects.find(
    (object, index) => index > 0 && object.id === objects[index - 1]?.id
  );
  if (duplicate !== undefined) {
    throw new Error(`Duplicate PostgreSQL catalog object: ${duplicate.id}`);
  }

  return freezeDatabaseValue(structuredClone({
    formatVersion: 1,
    id: stableId("pgcatalog", serializeCatalog(input, objects)),
    provenance: input.provenance,
    serverVersion: input.serverVersion,
    ...(input.databaseNameFingerprint === undefined
      ? {}
      : { databaseNameFingerprint: input.databaseNameFingerprint }),
    objects
  }));
}

export function postgresObjectQualifiedName(
  object: PostgresCatalogObject
): string {
  switch (object.kind) {
    case "table":
    case "view":
      return `${object.schema}.${object.name}`;
    case "function":
      return `${object.schema}.${object.name}(${object.identityArguments})`;
    case "trigger":
    case "policy":
      return `${object.schema}.${object.tableName}.${object.name}`;
    case "grant":
      return [
        object.target.schema,
        object.target.name,
        object.target.identityArguments
      ].filter((part) => part !== undefined).join(".");
    case "extension":
      return object.name;
  }
}
