import type {
  DatabaseAdapterIdentity,
  DatabaseAdapterRegistry,
  SqlQueryTarget
} from "../database/index.js";
import type {
  ApplicationQueryResolutionBinding
} from "./application-query-linker.js";
import type {
  DatabaseGraphObject
} from "./database-graph-contributor.js";

const MAX_INDEXED_OBJECTS = 200_000;

interface CanonicalIdentifierPart {
  readonly comparison: "exact" | "ascii_case_insensitive";
  readonly value: string;
}

export interface ApplicationQueryDatabaseIndex {
  readonly truncated: boolean;
  find(
    target: SqlQueryTarget,
    binding: ApplicationQueryResolutionBinding,
    inferNamespace?: boolean
  ): DatabaseGraphObject | undefined;
}

function allowedKinds(target: SqlQueryTarget): readonly string[] {
  if (target.targetKind !== undefined && target.targetKind !== "relation") return [target.targetKind];
  return target.operation === "executes"
    ? ["procedure"]
    : ["table", "view", "materialized_view"];
}

function key(
  catalogId: string,
  kind: string,
  parts: readonly CanonicalIdentifierPart[]
): string {
  return JSON.stringify([
    catalogId,
    kind,
    ...parts.map((part) => [part.comparison, part.value])
  ]);
}

function catalogParts(
  object: DatabaseGraphObject,
  registry: DatabaseAdapterRegistry
): readonly CanonicalIdentifierPart[] | undefined {
  try {
    return [
      ...object.object.identity.namespace,
      object.object.identity.name
    ].map((value) => {
      const resolved = registry.resolveApplicationQueryIdentifier(
        object.catalog.adapter.adapterId,
        { value, quoted: true }
      );
      return {
        comparison: resolved.comparison,
        value: resolved.canonicalValue
      };
    });
  } catch {
    return undefined;
  }
}

function adapterKey(identity: DatabaseAdapterIdentity): string {
  return JSON.stringify([
    identity.adapterId,
    identity.adapterVersion,
    identity.family,
    identity.dialect,
    identity.flavor ?? ""
  ]);
}

function targetParts(
  target: SqlQueryTarget,
  binding: ApplicationQueryResolutionBinding,
  object: DatabaseGraphObject,
  registry: DatabaseAdapterRegistry
): readonly CanonicalIdentifierPart[] | undefined {
  try {
    const supplied = target.identifier.parts.map((part) => {
      const resolved = registry.resolveApplicationQueryIdentifier(
        object.catalog.adapter.adapterId,
        part
      );
      return {
        comparison: resolved.comparison,
        value: resolved.canonicalValue
      };
    });
    if (supplied.length > 1) {
      return supplied;
    }
    const namespace = (binding.defaultNamespace ?? []).map((value) => {
      const resolved = registry.resolveApplicationQueryIdentifier(
        object.catalog.adapter.adapterId,
        { value, quoted: true }
      );
      return {
        comparison: resolved.comparison,
        value: resolved.canonicalValue
      };
    });
    return [...namespace, ...supplied];
  } catch {
    return undefined;
  }
}

export function buildApplicationQueryDatabaseIndex(
  objects: readonly DatabaseGraphObject[],
  registry: DatabaseAdapterRegistry | undefined,
  inferNamespaceIn: ReadonlySet<string> = new Set()
): ApplicationQueryDatabaseIndex {
  if (registry === undefined || objects.length > MAX_INDEXED_OBJECTS) {
    return { truncated: objects.length > MAX_INDEXED_OBJECTS, find: () => undefined };
  }
  const indexed = new Map<string, DatabaseGraphObject[]>();
  const indexedUnqualified = new Map<string, DatabaseGraphObject[]>();
  const catalogObject = new Map<string, DatabaseGraphObject>();
  const registeredAdapters = new Set(registry.list().map((adapter) =>
    adapterKey(adapter.identity)
  ));
  for (const object of objects) {
    if (!registeredAdapters.has(adapterKey(object.catalog.adapter))) {
      continue;
    }
    catalogObject.set(object.catalog.id, object);
    const capability = object.catalog.capabilities.find((item) =>
      item.capabilityId === "application_query.static_targets"
    );
    if (
      object.catalog.layer !== "source_intent" ||
      !["supported", "partial"].includes(capability?.status ?? "")
    ) {
      continue;
    }
    const parts = catalogParts(object, registry);
    if (parts === undefined) continue;
    const objectKey = key(object.catalog.id, object.object.kind, parts);
    const matches = indexed.get(objectKey) ?? [];
    matches.push(object);
    indexed.set(objectKey, matches);
    if (inferNamespaceIn.has(object.catalog.id)) {
      const shortKey = key(object.catalog.id, object.object.kind, parts.slice(-1));
      const short = indexedUnqualified.get(shortKey) ?? [];
      short.push(object);
      indexedUnqualified.set(shortKey, short);
    }
  }
  return {
    truncated: false,
    find(target, binding, inferNamespace = false) {
      const representative = catalogObject.get(binding.catalogId);
      if (representative === undefined) return undefined;
      const parts = targetParts(target, binding, representative, registry);
      if (parts === undefined) return undefined;
      const lookup = inferNamespace && target.identifier.parts.length === 1 ? indexedUnqualified : indexed;
      const matches = allowedKinds(target).flatMap((kind) =>
        lookup.get(key(binding.catalogId, kind, parts)) ?? []
      );
      return matches.length === 1 ? matches[0] : undefined;
    }
  };
}
