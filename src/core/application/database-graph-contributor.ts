import { recordSite } from "./relation-sites.js";
import {
  canonicalDatabaseJson,
  type DatabaseCatalog,
  type DatabaseCatalogObject,
  type DatabaseJsonValue
} from "../database/index.js";
import type {
  GraphEntity,
  ProjectGraph,
  RelationDiagnosticAggregate,
  RelationDiagnosticPrimaryReason,
  RelationKind
} from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import { sha256, stableId } from "../infrastructure/hash.js";

export interface DatabaseGraphContribution {
  readonly unknownRelations: number;
  readonly relationDiagnostics: readonly RelationDiagnosticAggregate[];
  readonly objects: readonly DatabaseGraphObject[];
}

export const DATABASE_SEMANTIC_IDENTITY_VERSION = "1";
export const DATABASE_CATALOG_GRAPH_VERSION = "6";
export const DATABASE_CATALOG_GRAPH_DIAGNOSTIC_PRODUCER_VERSION = "3";
export const DATABASE_CATALOG_GRAPH_SNAPSHOT_KEY =
  `database-catalog-graph:${DATABASE_CATALOG_GRAPH_VERSION}`;

const MAX_DATABASE_GRAPH_ATTRIBUTE_BYTES = 64 * 1024;

export function currentDatabaseCatalogGraph(graph: ProjectGraph): boolean {
  return currentDatabaseCatalogEntities(graph.entities);
}

export function currentDatabaseCatalogEntities(entities: readonly GraphEntity[]): boolean {
  return entities.every(entity =>
    entity.kind !== "database_object" ||
    typeof entity.attributes.catalogId !== "string" ||
    (entity.attributes.databaseCatalogGraphVersion === DATABASE_CATALOG_GRAPH_VERSION &&
      entity.attributes.databaseSemanticIdentityVersion === DATABASE_SEMANTIC_IDENTITY_VERSION)
  );
}

export interface DatabaseGraphObject {
  readonly catalog: DatabaseCatalog;
  readonly object: DatabaseCatalogObject;
  readonly entity: GraphEntity;
}

const relationKinds: Readonly<Record<string, RelationKind>> = {
  applies_to: "applies_to",
  argument_type: "references",
  column_type: "references",
  executes: "executes",
  grants_on: "grants_on",
  depends_on: "reads",
  reads: "reads",
  refreshes: "refreshes",
  references: "references",
  result_type: "references",
  writes: "writes"
};

export function databaseReferenceDiagnosticReason(
  targetPresent: boolean,
  relationSupported: boolean
): RelationDiagnosticPrimaryReason | undefined {
  return !targetPresent && !relationSupported
    ? "DB_REFERENCE_TARGET_AND_RELATION_UNSUPPORTED"
    : !targetPresent
      ? "DB_REFERENCE_TARGET_ABSENT"
      : !relationSupported
        ? "DB_REFERENCE_RELATION_UNSUPPORTED"
        : undefined;
}

function entityKey(catalog: DatabaseCatalog, identityKey: string): string {
  return [
    "database",
    catalog.layer,
    logicalDatabaseKey(catalog),
    identityKey
  ].join("|");
}

function logicalDatabaseKey(catalog: DatabaseCatalog): string {
  const context = catalog.context;
  const semanticContext: DatabaseJsonValue = context.kind === "workspace"
    ? {
        kind: context.kind,
        projectId: context.projectId,
        worktreeId: context.worktreeId,
        ...(catalog.sourceScopeId === undefined ? {} : { sourceScopeId: catalog.sourceScopeId })
      }
    : context.kind === "replay"
      ? {
          kind: context.kind,
          providerFingerprint: context.providerFingerprint,
          engineFingerprint: context.engineFingerprint,
          workspace: {
            projectId: context.workspace.projectId,
            worktreeId: context.workspace.worktreeId
          }
        }
      : context.kind === "environment"
        ? {
            kind: context.kind,
            environmentId: context.environmentId,
            endpointFingerprint: context.endpointFingerprint,
            databaseNameFingerprint: context.databaseNameFingerprint,
            roleFingerprint: context.roleFingerprint ?? null
          }
        : {
            kind: context.kind,
            environment: {
              environmentId: context.environment.environmentId,
              endpointFingerprint: context.environment.endpointFingerprint,
              databaseNameFingerprint:
                context.environment.databaseNameFingerprint,
              roleFingerprint: context.environment.roleFingerprint ?? null
            },
            sourceId: context.sourceId
          };
  return stableId(
    "logical-database",
    canonicalDatabaseJson({
      identityVersion: DATABASE_SEMANTIC_IDENTITY_VERSION,
      context: semanticContext
    })
  );
}

function objectName(
  namespace: readonly string[],
  name: string,
  signature: string | undefined
): string {
  const qualified = [...namespace, name].join(".");
  return signature === undefined ? qualified : `${qualified}(${signature})`;
}

function routineArgumentCount(signature: string | undefined): number | undefined {
  if (signature === undefined) return undefined;
  if (signature === "") return 0;
  let depth = 0;
  let count = 1;
  for (const character of signature) {
    if (character === "(" || character === "[") depth += 1;
    else if (character === ")" || character === "]") depth -= 1;
    else if (character === "," && depth === 0) count += 1;
  }
  return count;
}

function sourceCatalogAttributes(
  catalog: DatabaseCatalog,
  object: DatabaseCatalogObject
): Readonly<Record<string, string | number | boolean>> {
  if (catalog.layer !== "source_intent") return {};
  const projected = canonicalDatabaseJson(
    object.attributes as unknown as DatabaseJsonValue
  );
  const sourcePaths = [...new Set(object.evidence.flatMap((item) =>
    item.location?.path === undefined ? [] : [item.location.path]
  ))].sort();
  const diagnosticCodes = [...new Set(catalog.diagnostics.map((item) =>
    item.code
  ))].sort();
  const configCoverage = catalog.coverage.find((item) =>
    item.subject === "source_intent.configuration"
  );
  const configMissing = diagnosticCodes.includes("SUPABASE_CONFIG_MISSING");
  const complete = catalog.coverage.every((item) =>
    item.status === "supported"
  ) && catalog.diagnostics.every((item) => item.severity !== "error");
  const projectedBytes = Buffer.byteLength(projected, "utf8");
  const attributes: Record<string, string | number | boolean> = {
    sourceTruthClass: "SOURCE_MIGRATION",
    sourceCatalogCompleteness: complete ? "complete" : "partial",
    sourceConfigState: configMissing
      ? "missing"
      : configCoverage?.status === "supported"
        ? "present"
        : "unknown",
    sourceDiagnosticCodes: canonicalDatabaseJson(diagnosticCodes),
    sourcePathCount: sourcePaths.length,
    databaseAttributeBytes: projectedBytes
  };
  if (sourcePaths.length === 1) {
    attributes.sourcePath = sourcePaths[0] as string;
  } else if (sourcePaths.length > 1) {
    attributes.sourcePathsDigest = sha256(canonicalDatabaseJson(sourcePaths));
  }
  if (projectedBytes <= MAX_DATABASE_GRAPH_ATTRIBUTE_BYTES) {
    attributes.databaseAttributes = projected;
  } else {
    attributes.databaseAttributesDigest = sha256(projected);
    attributes.databaseAttributesTruncated = true;
  }
  return Object.freeze(attributes);
}

export function contributeDatabaseCatalogs(
  builder: InMemoryGraphBuilder,
  catalogs: readonly DatabaseCatalog[]
): DatabaseGraphContribution {
  let unknownRelations = 0;
  const diagnosticCounts = new Map<RelationDiagnosticPrimaryReason, number>();
  const recordUnknown = (
    primaryReason: RelationDiagnosticPrimaryReason
  ): void => {
    unknownRelations += 1;
    diagnosticCounts.set(
      primaryReason,
      (diagnosticCounts.get(primaryReason) ?? 0) + 1
    );
  };
  const contributedObjects: DatabaseGraphObject[] = [];

  for (const catalog of catalogs) {
    const entities = new Map<string, GraphEntity>();
    for (const object of catalog.objects) {
      const entity = builder.addEntity({
        key: entityKey(catalog, object.identityKey),
        lineageKey: [
          "database",
          logicalDatabaseKey(catalog),
          catalog.adapter.family,
          catalog.adapter.dialect,
          object.identityKey
        ].join("|"),
        kind: "database_object",
        name: objectName(
          object.identity.namespace,
          object.identity.name,
          object.identity.signature
        ),
        attributes: {
          adapterId: catalog.adapter.adapterId,
          catalogId: catalog.id,
          ...(catalog.sourceScopeId === undefined ? {} : { sourceScopeId: catalog.sourceScopeId }),
          contentId: catalog.contentId,
          dialect: catalog.adapter.dialect,
          family: catalog.adapter.family,
          layer: catalog.layer,
          objectKind: object.kind,
          catalogTruthClass: catalog.layer === "source_intent"
            ? "CURRENT_SOURCE_CATALOG_OBJECT"
            : `${catalog.layer.toUpperCase()}_DATABASE_CATALOG_OBJECT`,
          deployedTruthClaimed: catalog.layer === "live" || catalog.layer === "observed",
          ...(
            object.kind === "function" || object.kind === "procedure"
              ? { argumentCount: routineArgumentCount(object.identity.signature) ?? 0 }
              : {}
          ),
          databaseCatalogGraphVersion: DATABASE_CATALOG_GRAPH_VERSION,
          databaseSemanticIdentityVersion:
            DATABASE_SEMANTIC_IDENTITY_VERSION,
          ...sourceCatalogAttributes(catalog, object)
        }
      });
      entities.set(object.identityKey, entity);
      contributedObjects.push({ catalog, object, entity });
    }

    for (const object of catalog.objects) {
      const source = entities.get(object.identityKey);
      if (source === undefined) {
        continue;
      }
      for (const reference of object.references) {
        const target = entities.get(reference.targetKey);
        const relation = reference.relation === "depends_on" && object.kind === "constraint" &&
          reference.target.kind === "constraint"
          ? "references"
          : relationKinds[reference.relation];
        const diagnosticReason = databaseReferenceDiagnosticReason(
          target !== undefined,
          relation !== undefined
        );
        if (diagnosticReason !== undefined) {
          recordUnknown(diagnosticReason);
          recordSite(builder, "database_catalog_graph", diagnosticReason, reference.evidence.find(e => e.location)?.location ?? object.evidence.find(e => e.location)?.location, source.id);
          continue;
        }
        const admittedTarget = target!;
        const admittedRelation = relation!;
        builder.addEdge({
          source: source.id,
          target: admittedTarget.id,
          relation: admittedRelation,
          evidence: reference.evidence
        });
      }
    }
  }

  return {
    unknownRelations,
    relationDiagnostics: Object.freeze(
      [...diagnosticCounts]
        .map(([primaryReason, count]) => Object.freeze({
          primaryReason,
          count,
          facets: Object.freeze({
            referenceFamily: "database_reference" as const,
            originClass: "unknown_origin" as const,
            languageFileFamily: "sql" as const,
            supportedBoundaryClass:
              primaryReason === "DB_REFERENCE_TARGET_ABSENT"
                ? "declared_partial" as const
                : "declared_unsupported" as const,
            resolutionOutcome:
              primaryReason === "DB_REFERENCE_TARGET_ABSENT"
                ? "target_absent" as const
                : "unresolved" as const,
            completenessImpact: "blocks_complete" as const,
            safeLocationClass: "database_object" as const,
            boundsState: "within_bounds" as const
          })
        }))
        .sort((left, right) =>
          left.primaryReason < right.primaryReason
            ? -1
            : left.primaryReason > right.primaryReason
              ? 1
              : 0
        )
    ),
    objects: Object.freeze(contributedObjects.map((item) =>
      Object.freeze(item)
    ))
  };
}
