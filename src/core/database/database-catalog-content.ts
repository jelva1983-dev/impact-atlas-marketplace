import type {
  DatabaseAdapterIdentity,
  DatabaseCatalogObject,
  DatabaseEngineIdentity
} from "./database-ir.js";
import type { DatabaseJsonValue } from "./canonical-database-json.js";

function engineContent(
  engine: DatabaseEngineIdentity | undefined
): DatabaseJsonValue {
  return engine === undefined
    ? null
    : {
      edition: engine.edition ?? null,
      runtimeFingerprint: engine.runtimeFingerprint ?? null,
      version: engine.version
    };
}

export function databaseCatalogContent(
  adapter: DatabaseAdapterIdentity,
  engine: DatabaseEngineIdentity | undefined,
  objects: readonly DatabaseCatalogObject[]
): DatabaseJsonValue {
  return {
    dialect: adapter.dialect,
    engine: engineContent(engine),
    family: adapter.family,
    objects: objects.map((object) => ({
      attributes: object.attributes,
      dialectDetail: object.dialectDetail ?? null,
      identityKey: object.identityKey,
      references: object.references.map((reference) => ({
        relation: reference.relation,
        targetKey: reference.targetKey
      }))
    }))
  };
}

export { engineContent as databaseEngineContent };
