import { stableId } from "../../../core/infrastructure/hash.js";
import type {
  PostgresCatalog,
  PostgresCatalogObject,
  PostgresColumn,
  PostgresGrant,
  PostgresTable
} from "./postgres-catalog.js";
import { postgresObjectQualifiedName } from "./postgres-catalog.js";

export type PostgresChangeType = "added" | "removed" | "modified";

export type PostgresChangeRisk =
  | "breaking"
  | "destructive"
  | "privilege_sensitive";

export interface PostgresSchemaChange {
  readonly id: string;
  readonly objectId: string;
  readonly objectKind: PostgresCatalogObject["kind"];
  readonly objectName: string;
  readonly changeType: PostgresChangeType;
  readonly path: string;
  readonly summary: string;
  readonly risks: readonly PostgresChangeRisk[];
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface PostgresSchemaDiff {
  readonly fromCatalogId: string;
  readonly toCatalogId: string;
  readonly changes: readonly PostgresSchemaChange[];
  readonly destructive: boolean;
  readonly privilegeSensitive: boolean;
  readonly breaking: boolean;
}

interface ChangeInput {
  readonly object: PostgresCatalogObject;
  readonly changeType: PostgresChangeType;
  readonly path: string;
  readonly summary: string;
  readonly risks?: readonly PostgresChangeRisk[];
  readonly before?: unknown;
  readonly after?: unknown;
}

function sortedUniqueRisks(
  risks: readonly PostgresChangeRisk[]
): readonly PostgresChangeRisk[] {
  const rank: Record<PostgresChangeRisk, number> = {
    destructive: 0,
    privilege_sensitive: 1,
    breaking: 2
  };
  return [...new Set(risks)].sort((left, right) => rank[left] - rank[right]);
}

function createChange(input: ChangeInput): PostgresSchemaChange {
  const risks = sortedUniqueRisks(input.risks ?? []);
  const identity = [
    input.object.id,
    input.changeType,
    input.path,
    input.summary,
    JSON.stringify(input.before ?? null),
    JSON.stringify(input.after ?? null)
  ].join("\u0000");
  return {
    id: stableId("pgchange", identity),
    objectId: input.object.id,
    objectKind: input.object.kind,
    objectName: postgresObjectQualifiedName(input.object),
    changeType: input.changeType,
    path: input.path,
    summary: input.summary,
    risks,
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input.after === undefined ? {} : { after: input.after })
  };
}

function objectRemovalRisks(
  object: PostgresCatalogObject
): readonly PostgresChangeRisk[] {
  if (object.kind === "grant") {
    return ["privilege_sensitive", "breaking"];
  }
  if (object.kind === "policy") {
    return ["destructive", "privilege_sensitive", "breaking"];
  }
  return ["destructive", "breaking"];
}

function objectAdditionRisks(
  object: PostgresCatalogObject
): readonly PostgresChangeRisk[] {
  switch (object.kind) {
    case "grant":
    case "policy":
      return ["privilege_sensitive"];
    case "function":
      return object.securityDefiner ? ["privilege_sensitive"] : [];
    default:
      return [];
  }
}

function addedObject(object: PostgresCatalogObject): PostgresSchemaChange {
  return createChange({
    object,
    changeType: "added",
    path: "",
    summary: `Added ${object.kind} ${postgresObjectQualifiedName(object)}.`,
    risks: objectAdditionRisks(object),
    after: object
  });
}

function removedObject(object: PostgresCatalogObject): PostgresSchemaChange {
  return createChange({
    object,
    changeType: "removed",
    path: "",
    summary: `Removed ${object.kind} ${postgresObjectQualifiedName(object)}.`,
    risks: objectRemovalRisks(object),
    before: object
  });
}

function fieldChange(
  object: PostgresCatalogObject,
  path: string,
  before: unknown,
  after: unknown,
  summary: string,
  risks: readonly PostgresChangeRisk[] = []
): PostgresSchemaChange | undefined {
  if (JSON.stringify(before) === JSON.stringify(after)) {
    return undefined;
  }
  return createChange({
    object,
    changeType: "modified",
    path,
    summary,
    risks,
    before,
    after
  });
}

function collect(
  changes: PostgresSchemaChange[],
  change: PostgresSchemaChange | undefined
): void {
  if (change !== undefined) {
    changes.push(change);
  }
}

function columnMap(
  columns: readonly PostgresColumn[]
): ReadonlyMap<string, PostgresColumn> {
  return new Map(columns.map((column) => [column.name, column]));
}

function diffColumns(
  before: PostgresTable,
  after: PostgresTable
): PostgresSchemaChange[] {
  const changes: PostgresSchemaChange[] = [];
  const beforeColumns = columnMap(before.columns);
  const afterColumns = columnMap(after.columns);
  const names = sortedKeys(beforeColumns, afterColumns);
  for (const name of names) {
    const oldColumn = beforeColumns.get(name);
    const newColumn = afterColumns.get(name);
    if (oldColumn === undefined && newColumn !== undefined) {
      changes.push(createChange({
        object: after,
        changeType: "added",
        path: `columns.${name}`,
        summary: `Added column ${after.schema}.${after.name}.${name}.`,
        risks: !newColumn.nullable &&
          newColumn.defaultExpressionHash === undefined &&
          newColumn.identity === undefined
          ? ["breaking"]
          : [],
        after: newColumn
      }));
    } else if (oldColumn !== undefined && newColumn === undefined) {
      changes.push(createChange({
        object: before,
        changeType: "removed",
        path: `columns.${name}`,
        summary: `Removed column ${before.schema}.${before.name}.${name}.`,
        risks: ["destructive", "breaking"],
        before: oldColumn
      }));
    } else if (oldColumn !== undefined && newColumn !== undefined) {
      collect(changes, fieldChange(
        after, `columns.${name}.dataType`, oldColumn.dataType,
        newColumn.dataType, `Changed type of column ${after.schema}.${after.name}.${name}.`,
        ["destructive", "breaking"]
      ));
      collect(changes, fieldChange(
        after, `columns.${name}.nullable`, oldColumn.nullable,
        newColumn.nullable, `Changed nullability of column ${after.schema}.${after.name}.${name}.`,
        oldColumn.nullable && !newColumn.nullable ? ["breaking"] : []
      ));
      collect(changes, fieldChange(
        after, `columns.${name}.defaultExpressionHash`,
        oldColumn.defaultExpressionHash, newColumn.defaultExpressionHash,
        `Changed default of column ${after.schema}.${after.name}.${name}.`
      ));
      collect(changes, fieldChange(
        after, `columns.${name}.generatedExpressionHash`,
        oldColumn.generatedExpressionHash, newColumn.generatedExpressionHash,
        `Changed generated expression of column ${after.schema}.${after.name}.${name}.`,
        ["breaking"]
      ));
      collect(changes, fieldChange(
        after, `columns.${name}.identity`, oldColumn.identity, newColumn.identity,
        `Changed identity mode of column ${after.schema}.${after.name}.${name}.`,
        ["breaking"]
      ));
    }
  }
  return changes;
}

function diffTable(
  before: PostgresTable,
  after: PostgresTable
): PostgresSchemaChange[] {
  const changes = diffColumns(before, after);
  collect(changes, fieldChange(
    after, "primaryKey", before.primaryKey, after.primaryKey,
    `Changed primary key of ${after.schema}.${after.name}.`,
    ["destructive", "breaking"]
  ));
  collect(changes, fieldChange(
    after, "owner", before.owner, after.owner,
    `Changed owner of ${after.schema}.${after.name}.`,
    ["privilege_sensitive"]
  ));
  collect(changes, fieldChange(
    after, "rowLevelSecurity", before.rowLevelSecurity, after.rowLevelSecurity,
    `Changed row-level security on ${after.schema}.${after.name}.`,
    ["privilege_sensitive", "breaking"]
  ));
  collect(changes, fieldChange(
    after, "forceRowLevelSecurity", before.forceRowLevelSecurity,
    after.forceRowLevelSecurity,
    `Changed forced row-level security on ${after.schema}.${after.name}.`,
    ["privilege_sensitive", "breaking"]
  ));
  return changes;
}

function diffGrant(
  before: PostgresGrant,
  after: PostgresGrant
): PostgresSchemaChange[] {
  const changes: PostgresSchemaChange[] = [];
  collect(changes, fieldChange(
    after, "privileges", before.privileges, after.privileges,
    `Changed privileges for ${after.grantee} on ${postgresObjectQualifiedName(after)}.`,
    ["privilege_sensitive", "breaking"]
  ));
  collect(changes, fieldChange(
    after, "grantable", before.grantable, after.grantable,
    `Changed grant option for ${after.grantee} on ${postgresObjectQualifiedName(after)}.`,
    ["privilege_sensitive"]
  ));
  return changes;
}

function diffSameObject(
  before: PostgresCatalogObject,
  after: PostgresCatalogObject
): PostgresSchemaChange[] {
  if (before.kind !== after.kind) {
    return [removedObject(before), addedObject(after)];
  }
  if (before.kind === "table" && after.kind === "table") {
    return diffTable(before, after);
  }
  if (before.kind === "grant" && after.kind === "grant") {
    return diffGrant(before, after);
  }
  if (JSON.stringify(before) === JSON.stringify(after)) {
    return [];
  }

  switch (after.kind) {
    case "view":
      return [createChange({
        object: after, changeType: "modified", path: "",
        summary: `Changed view ${postgresObjectQualifiedName(after)}.`,
        risks: ["breaking"], before, after
      })];
    case "function": {
      const privilegeRisk =
        before.kind === "function" &&
        (before.securityDefiner !== after.securityDefiner ||
          before.owner !== after.owner);
      return [createChange({
        object: after, changeType: "modified", path: "",
        summary: `Changed function ${postgresObjectQualifiedName(after)}.`,
        risks: privilegeRisk ? ["privilege_sensitive", "breaking"] : ["breaking"],
        before, after
      })];
    }
    case "trigger":
      return [createChange({
        object: after, changeType: "modified", path: "",
        summary: `Changed trigger ${postgresObjectQualifiedName(after)}.`,
        risks: ["breaking"], before, after
      })];
    case "policy":
      return [createChange({
        object: after, changeType: "modified", path: "",
        summary: `Changed policy ${postgresObjectQualifiedName(after)}.`,
        risks: ["privilege_sensitive", "breaking"], before, after
      })];
    case "extension":
      return [createChange({
        object: after, changeType: "modified", path: "version",
        summary: `Changed extension ${after.name}.`,
        risks: ["breaking"], before, after
      })];
    case "table":
    case "grant":
      return [];
  }
}

function sortedKeys(
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>
): readonly string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .sort((left, right) => left.localeCompare(right));
}

export function diffPostgresCatalogs(
  before: PostgresCatalog,
  after: PostgresCatalog
): PostgresSchemaDiff {
  const beforeObjects = new Map(before.objects.map((object) => [object.id, object]));
  const afterObjects = new Map(after.objects.map((object) => [object.id, object]));
  const changes: PostgresSchemaChange[] = [];

  for (const id of sortedKeys(beforeObjects, afterObjects)) {
    const oldObject = beforeObjects.get(id);
    const newObject = afterObjects.get(id);
    if (oldObject === undefined && newObject !== undefined) {
      changes.push(addedObject(newObject));
    } else if (oldObject !== undefined && newObject === undefined) {
      changes.push(removedObject(oldObject));
    } else if (oldObject !== undefined && newObject !== undefined) {
      changes.push(...diffSameObject(oldObject, newObject));
    }
  }

  changes.sort((left, right) =>
    left.objectId.localeCompare(right.objectId) ||
    left.path.localeCompare(right.path) ||
    left.changeType.localeCompare(right.changeType)
  );
  const risks = new Set(changes.flatMap((change) => change.risks));
  return {
    fromCatalogId: before.id,
    toCatalogId: after.id,
    changes,
    destructive: risks.has("destructive"),
    privilegeSensitive: risks.has("privilege_sensitive"),
    breaking: risks.has("breaking")
  };
}
