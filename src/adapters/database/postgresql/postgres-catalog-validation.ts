import type {
  PostgresCatalogInput,
  PostgresCatalogObjectInput,
  PostgresColumn,
  PostgresGrantTarget
} from "./postgres-catalog.js";

const MAX_OBJECTS = 10_000;
const MAX_NESTED_ITEMS = 200_000;
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_TEXT_LENGTH = 8_192;
const MAX_IDENTIFIER_LENGTH = 512;
const CONTROL = /[\u0000-\u001F\u007F]/u;
const COLUMN_IDENTITIES = new Set(["always", "by_default"]);
const FUNCTION_VOLATILITIES = new Set(["immutable", "stable", "volatile"]);
const GRANT_TARGET_KINDS = new Set([
  "database", "function", "schema", "sequence", "table", "view"
]);
const POLICY_COMMANDS = new Set([
  "all", "delete", "insert", "select", "update"
]);
const POSTGRES_PRIVILEGES = new Set([
  "CONNECT", "CREATE", "DELETE", "EXECUTE", "INSERT", "REFERENCES", "SELECT",
  "TEMPORARY", "TRIGGER", "TRUNCATE", "UPDATE", "USAGE"
]);
const TRIGGER_EVENTS = new Set(["delete", "insert", "truncate", "update"]);
const TRIGGER_STATES = new Set(["always", "disabled", "origin", "replica"]);
const TRIGGER_TIMINGS = new Set(["after", "before", "instead_of"]);

const allowedFields: Record<PostgresCatalogObjectInput["kind"], readonly string[]> = {
  table: [
    "kind", "schema", "name", "owner", "rowLevelSecurity",
    "forceRowLevelSecurity", "columns", "primaryKey"
  ],
  view: [
    "kind", "schema", "name", "owner", "materialized", "definitionHash",
    "securityBarrier"
  ],
  function: [
    "kind", "schema", "name", "identityArguments", "owner", "resultType",
    "language", "volatility", "securityDefiner", "bodyHash"
  ],
  trigger: [
    "kind", "schema", "tableName", "name", "timing", "events",
    "functionSchema", "functionName", "functionIdentityArguments", "enabled",
    "conditionHash"
  ],
  policy: [
    "kind", "schema", "tableName", "name", "command", "permissive", "roles",
    "usingExpressionHash", "checkExpressionHash"
  ],
  grant: [
    "kind", "target", "grantee", "grantor", "privileges", "grantable"
  ],
  extension: ["kind", "name", "schema", "version"]
};

interface Budget {
  items: number;
  textBytes: number;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function onlyFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string
): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) {
    throw new TypeError(`${label} contains an unsupported field.`);
  }
}

function text(
  value: unknown,
  label: string,
  budget: Budget,
  maximum = MAX_TEXT_LENGTH
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > maximum ||
    CONTROL.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  budget.textBytes += new TextEncoder().encode(value).byteLength;
  if (budget.textBytes > MAX_TEXT_BYTES) {
    throw new RangeError("PostgreSQL catalog text budget exceeded.");
  }
}

function array(
  value: unknown,
  label: string,
  budget: Budget
): asserts value is readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array.`);
  }
  budget.items += value.length;
  if (budget.items > MAX_NESTED_ITEMS) {
    throw new RangeError("PostgreSQL catalog item budget exceeded.");
  }
}

function identifier(value: unknown, label: string, budget: Budget): void {
  text(value, label, budget, MAX_IDENTIFIER_LENGTH);
}

function boolean(value: unknown, label: string): void {
  if (typeof value !== "boolean") {
    throw new TypeError(`${label} is invalid.`);
  }
}

function enumeration(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string
): void {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
}

function validateColumn(value: unknown, budget: Budget): void {
  const column = record(value, "PostgreSQL column");
  onlyFields(column, [
    "name", "ordinal", "dataType", "nullable", "defaultExpressionHash",
    "generatedExpressionHash", "identity"
  ], "PostgreSQL column");
  identifier(column.name, "PostgreSQL column name", budget);
  text(column.dataType, "PostgreSQL column data type", budget);
  if (!Number.isSafeInteger(column.ordinal) || (column.ordinal as number) < 1) {
    throw new TypeError("PostgreSQL column ordinal is invalid.");
  }
  if (typeof column.nullable !== "boolean") {
    throw new TypeError("PostgreSQL column nullable flag is invalid.");
  }
  if (column.identity !== undefined) {
    enumeration(
      column.identity,
      COLUMN_IDENTITIES,
      "PostgreSQL column identity"
    );
  }
  for (const field of ["defaultExpressionHash", "generatedExpressionHash"] as const) {
    if (column[field] !== undefined) {
      text(column[field], `PostgreSQL column ${field}`, budget);
    }
  }
}

function validateTarget(value: unknown, budget: Budget): void {
  const target = record(value, "PostgreSQL grant target");
  onlyFields(
    target,
    ["kind", "schema", "name", "identityArguments"],
    "PostgreSQL grant target"
  );
  identifier(target.kind, "PostgreSQL grant target kind", budget);
  enumeration(
    target.kind,
    GRANT_TARGET_KINDS,
    "PostgreSQL grant target kind"
  );
  identifier(target.name, "PostgreSQL grant target name", budget);
  if (target.schema !== undefined) {
    identifier(target.schema, "PostgreSQL grant target schema", budget);
  }
  if (target.identityArguments !== undefined) {
    text(target.identityArguments, "PostgreSQL grant signature", budget);
  }
}

function validateTextArray(
  value: unknown,
  label: string,
  budget: Budget
): void {
  array(value, label, budget);
  for (const entry of value) {
    identifier(entry, label, budget);
  }
}

function validateObject(
  value: PostgresCatalogObjectInput,
  budget: Budget
): void {
  const object = record(value, "PostgreSQL catalog object");
  const kind = object.kind;
  if (typeof kind !== "string" || !(kind in allowedFields)) {
    throw new TypeError("PostgreSQL catalog object kind is invalid.");
  }
  onlyFields(object, allowedFields[kind as PostgresCatalogObjectInput["kind"]],
    "PostgreSQL catalog object");
  for (const field of [
    "schema", "name", "owner", "tableName", "functionSchema", "functionName",
    "grantee", "grantor", "version", "language", "resultType", "volatility",
    "timing", "enabled", "command"
  ]) {
    if (object[field] !== undefined) {
      identifier(object[field], `PostgreSQL ${field}`, budget);
    }
  }
  for (const field of [
    "identityArguments", "functionIdentityArguments", "definitionHash",
    "bodyHash", "conditionHash", "usingExpressionHash", "checkExpressionHash"
  ]) {
    if (object[field] !== undefined) {
      text(object[field], `PostgreSQL ${field}`, budget);
    }
  }
  for (const field of ["columns", "primaryKey", "events", "roles", "privileges"]) {
    if (object[field] !== undefined) {
      array(object[field], `PostgreSQL ${field}`, budget);
    }
  }
  if (kind === "table") {
    const names = new Set<string>();
    const ordinals = new Set<number>();
    for (const column of object.columns as readonly PostgresColumn[]) {
      validateColumn(column, budget);
      if (names.has(column.name) || ordinals.has(column.ordinal)) {
        throw new TypeError("PostgreSQL table has duplicate column identity.");
      }
      names.add(column.name);
      ordinals.add(column.ordinal);
    }
    validateTextArray(object.primaryKey, "PostgreSQL primary key", budget);
  }
  for (const field of ["events", "roles", "privileges"]) {
    if (object[field] !== undefined) {
      validateTextArray(object[field], `PostgreSQL ${field}`, budget);
    }
  }
  switch (kind) {
    case "table":
      boolean(
        object.rowLevelSecurity,
        "PostgreSQL row-level security flag"
      );
      boolean(
        object.forceRowLevelSecurity,
        "PostgreSQL forced row-level security flag"
      );
      break;
    case "view":
      boolean(object.materialized, "PostgreSQL materialized-view flag");
      boolean(object.securityBarrier, "PostgreSQL security-barrier flag");
      break;
    case "function":
      enumeration(
        object.volatility,
        FUNCTION_VOLATILITIES,
        "PostgreSQL function volatility"
      );
      boolean(object.securityDefiner, "PostgreSQL security-definer flag");
      break;
    case "trigger":
      enumeration(
        object.timing,
        TRIGGER_TIMINGS,
        "PostgreSQL trigger timing"
      );
      enumeration(
        object.enabled,
        TRIGGER_STATES,
        "PostgreSQL trigger state"
      );
      if (Array.isArray(object.events)) {
        for (const event of object.events) {
          enumeration(event, TRIGGER_EVENTS, "PostgreSQL trigger event");
        }
      }
      break;
    case "policy":
      enumeration(
        object.command,
        POLICY_COMMANDS,
        "PostgreSQL policy command"
      );
      boolean(object.permissive, "PostgreSQL policy permissive flag");
      break;
    case "grant":
      boolean(object.grantable, "PostgreSQL grantable flag");
      if (Array.isArray(object.privileges)) {
        for (const privilege of object.privileges) {
          enumeration(
            privilege,
            POSTGRES_PRIVILEGES,
            "PostgreSQL privilege"
          );
        }
      }
      break;
    case "extension":
      break;
  }
  if (kind === "grant") {
    validateTarget(object.target as PostgresGrantTarget, budget);
  }
}

export function validatePostgresCatalogInput(
  input: PostgresCatalogInput
): void {
  const top = record(input, "PostgreSQL catalog");
  onlyFields(
    top,
    ["provenance", "serverVersion", "databaseNameFingerprint", "objects"],
    "PostgreSQL catalog"
  );
  const budget: Budget = { items: 0, textBytes: 0 };
  text(input.serverVersion, "PostgreSQL server version", budget, 128);
  if (![
    "source_intent",
    "replayed_schema",
    "live_introspection"
  ].includes(input.provenance)) {
    throw new TypeError("PostgreSQL catalog provenance is invalid.");
  }
  if (input.databaseNameFingerprint !== undefined) {
    text(
      input.databaseNameFingerprint,
      "PostgreSQL database fingerprint",
      budget,
      512
    );
    if (!/^sha256[-:][A-Za-z0-9_-]{4,}$/u.test(
      input.databaseNameFingerprint
    )) {
      throw new TypeError("PostgreSQL database fingerprint is invalid.");
    }
  }
  array(input.objects, "PostgreSQL catalog objects", budget);
  if (input.objects.length > MAX_OBJECTS) {
    throw new RangeError(`PostgreSQL catalog exceeds ${MAX_OBJECTS} objects.`);
  }
  for (const object of input.objects) {
    validateObject(object, budget);
  }
}
