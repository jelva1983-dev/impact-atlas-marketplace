import type { Evidence } from "../../../core/domain/index.js";
import {
  canonicalDatabaseJson,
  createDatabaseCatalog,
  databaseObjectIdentityKey,
  type DatabaseAdapter,
  type DatabaseCatalog,
  type DatabaseCatalogInput,
  type DatabaseEngineIdentity,
  type DatabaseCatalogObjectInput,
  type DatabaseObjectReferenceInput,
  type DatabaseObjectSelector
} from "../../../core/database/index.js";
import { postgresqlDatabaseAdapter } from "./postgresql-database-adapter.js";
import { supabaseDatabaseAdapter } from "./supabase-database-adapter.js";
import type {
  PostgresCatalog,
  PostgresCatalogObject,
  PostgresGrantTarget
} from "./postgres-catalog.js";

type ContextualCatalogInput =
  | Pick<Extract<
    DatabaseCatalogInput,
    { readonly layer: "source_intent" }
  >, "layer" | "context">
  | Pick<Extract<
    DatabaseCatalogInput,
    { readonly layer: "replayed" }
  >, "layer" | "context">
  | Pick<Extract<
    DatabaseCatalogInput,
    { readonly layer: "live" }
  >, "layer" | "context">;

export type PostgresCatalogMappingInput = ContextualCatalogInput & {
  readonly catalog: PostgresCatalog;
  readonly evidence: readonly Evidence[];
  readonly generatedAt: string;
  readonly adapter?: DatabaseAdapter;
  readonly engine?: DatabaseEngineIdentity;
};

const provenanceByLayer = {
  source_intent: {
    catalog: "source_intent",
    evidence: "static_source"
  },
  replayed: {
    catalog: "replayed_schema",
    evidence: "replayed_schema"
  },
  live: {
    catalog: "live_introspection",
    evidence: "live_introspection"
  }
} as const;

function validateMappingProvenance(
  input: PostgresCatalogMappingInput
): void {
  const expected = provenanceByLayer[input.layer];
  if (input.catalog.provenance !== expected.catalog) {
    throw new TypeError(
      `PostgreSQL ${input.layer} mapping requires ${expected.catalog} catalog provenance.`
    );
  }
  for (const item of input.evidence) {
    if (item.provenance !== expected.evidence || item.stale) {
      throw new TypeError(
        `PostgreSQL ${input.layer} mapping requires current ${expected.evidence} evidence.`
      );
    }
    const generatedAt = Date.parse(input.generatedAt);
    const validFrom = Date.parse(item.validFrom);
    const validTo = item.validTo === undefined
      ? undefined
      : Date.parse(item.validTo);
    if (
      !Number.isFinite(generatedAt) ||
      !Number.isFinite(validFrom) ||
      validFrom > generatedAt ||
      (validTo !== undefined && (
        !Number.isFinite(validTo) || validTo < generatedAt
      ))
    ) {
      throw new TypeError(
        "PostgreSQL catalog evidence is not valid at catalog generation time."
      );
    }
  }
  const workspace = input.context.kind === "workspace"
    ? input.context
    : input.context.kind === "replay"
      ? input.context.workspace
      : undefined;
  if (workspace !== undefined && input.evidence.some((item) =>
    item.revision !== workspace.revision ||
    !workspace.profiles.includes(item.profile)
  )) {
    throw new TypeError(
      "PostgreSQL catalog evidence belongs to a different workspace scope."
    );
  }
  if (
    input.context.kind === "environment" &&
    input.catalog.databaseNameFingerprint !==
      input.context.databaseNameFingerprint
  ) {
    throw new TypeError(
      "PostgreSQL live catalog belongs to a different database environment."
    );
  }
}

function selector(
  kind: string,
  schema: string | undefined,
  name: string,
  signature?: string
): DatabaseObjectSelector {
  return {
    family: "postgresql",
    dialect: "postgresql",
    kind,
    identity: {
      namespace: schema === undefined ? [] : [schema],
      name,
      ...(signature === undefined ? {} : { signature })
    }
  };
}

function reference(
  relation: string,
  target: DatabaseObjectSelector,
  evidence: readonly Evidence[]
): DatabaseObjectReferenceInput {
  return { relation, target, evidence };
}

function grantTarget(target: PostgresGrantTarget): DatabaseObjectSelector {
  return selector(
    target.kind,
    target.schema,
    target.name,
    target.identityArguments
  );
}

function parentIdentity(target: DatabaseObjectSelector): string {
  return databaseObjectIdentityKey(target);
}

function mapObject(
  object: PostgresCatalogObject,
  evidence: readonly Evidence[]
): DatabaseCatalogObjectInput {
  switch (object.kind) {
    case "table":
      return {
        kind: "table",
        identity: { namespace: [object.schema], name: object.name },
        attributes: {
          columns: object.columns.map((column) => ({
            dataType: column.dataType,
            defaultExpressionHash: column.defaultExpressionHash ?? null,
            generatedExpressionHash:
              column.generatedExpressionHash ?? null,
            identity: column.identity ?? null,
            name: column.name,
            nullable: column.nullable,
            ordinal: column.ordinal
          })),
          forceRowLevelSecurity: object.forceRowLevelSecurity,
          owner: object.owner,
          primaryKey: [...object.primaryKey],
          rowLevelSecurity: object.rowLevelSecurity
        },
        references: [],
        evidence
      };
    case "view":
      return {
        kind: object.materialized ? "materialized_view" : "view",
        identity: { namespace: [object.schema], name: object.name },
        attributes: {
          definitionHash: object.definitionHash,
          owner: object.owner,
          securityBarrier: object.securityBarrier
        },
        references: [],
        evidence
      };
    case "function":
      return {
        kind: "function",
        identity: {
          namespace: [object.schema],
          name: object.name,
          signature: object.identityArguments
        },
        attributes: {
          bodyHash: object.bodyHash,
          language: object.language,
          owner: object.owner,
          resultType: object.resultType,
          securityDefiner: object.securityDefiner,
          volatility: object.volatility
        },
        references: [],
        evidence
      };
    case "trigger": {
      const table = selector("table", object.schema, object.tableName);
      const routine = selector(
        "function",
        object.functionSchema,
        object.functionName,
        object.functionIdentityArguments
      );
      return {
        kind: "trigger",
        identity: {
          namespace: [object.schema, object.tableName],
          name: object.name,
          parentKey: parentIdentity(table)
        },
        attributes: {
          conditionHash: object.conditionHash ?? null,
          enabled: object.enabled,
          events: [...object.events],
          timing: object.timing
        },
        references: [
          reference("applies_to", table, evidence),
          reference("executes", routine, evidence)
        ],
        evidence
      };
    }
    case "policy": {
      const table = selector("table", object.schema, object.tableName);
      return {
        kind: "policy",
        identity: {
          namespace: [object.schema, object.tableName],
          name: object.name,
          parentKey: parentIdentity(table)
        },
        attributes: {
          checkExpressionHash: object.checkExpressionHash ?? null,
          command: object.command,
          permissive: object.permissive,
          roles: [...object.roles],
          usingExpressionHash: object.usingExpressionHash ?? null
        },
        references: [reference("applies_to", table, evidence)],
        evidence
      };
    }
    case "grant": {
      const target = grantTarget(object.target);
      return {
        kind: "grant",
        identity: {
          namespace: object.target.schema === undefined
            ? []
            : [object.target.schema],
          name: canonicalDatabaseJson([
            object.target.kind,
            object.target.name,
            object.grantee,
            object.grantor
          ]),
          parentKey: parentIdentity(target)
        },
        attributes: {
          grantable: object.grantable,
          grantee: object.grantee,
          grantor: object.grantor,
          privileges: [...object.privileges]
        },
        references: [reference("grants_on", target, evidence)],
        evidence
      };
    }
    case "extension":
      return {
        kind: "extension",
        identity: { namespace: [object.schema], name: object.name },
        attributes: { version: object.version },
        references: [],
        evidence
      };
  }
}

export function mapPostgresCatalog(
  input: PostgresCatalogMappingInput
): DatabaseCatalog {
  if (input.evidence.length === 0) {
    throw new TypeError("PostgreSQL catalog mapping requires evidence.");
  }
  validateMappingProvenance(input);
  const selectedAdapter = input.adapter ?? postgresqlDatabaseAdapter;
  if (
    selectedAdapter !== postgresqlDatabaseAdapter &&
    selectedAdapter !== supabaseDatabaseAdapter
  ) {
    throw new TypeError(
      "PostgreSQL catalog mapping requires a trusted built-in adapter."
    );
  }
  const adapter = selectedAdapter.identity;
  if (adapter.family !== "postgresql" || adapter.dialect !== "postgresql") {
    throw new TypeError(
      "PostgreSQL catalogs require a PostgreSQL-family adapter."
    );
  }
  const engine = input.engine ?? { version: input.catalog.serverVersion };
  if (engine.version !== input.catalog.serverVersion) {
    throw new TypeError(
      "PostgreSQL catalog engine version does not match the extracted server."
    );
  }
  return createDatabaseCatalog({
    layer: input.layer,
    context: input.context,
    adapter,
    engine,
    capabilities: selectedAdapter.capabilities,
    coverage: [{
      subject: "postgresql.catalog.prototype",
      status: "partial",
      extractorId: "postgresql-catalog-mapper",
      extractorVersion: "0.1.0",
      detail:
        "The prototype omits roles, schemas, indexes, constraints, sequences, types, partitions and default privileges."
    }],
    diagnostics: [{
      code: "POSTGRESQL_CATALOG_PARTIAL",
      severity: "warning",
      message:
        "PostgreSQL catalog coverage is partial; absent object families are not treated as removals.",
      adapterId: adapter.adapterId
    }],
    objects: input.catalog.objects.map((object) =>
      mapObject(object, input.evidence)
    ),
    generatedAt: input.generatedAt
  } as DatabaseCatalogInput);
}
