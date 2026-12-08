import { stableId } from "../infrastructure/hash.js";
import { compareCodePoints } from "./canonical-database-json.js";
import { canonicalDatabaseEvidence } from "./database-evidence-order.js";
import type {
  DatabaseCatalog,
  DatabaseCatalogObject
} from "./database-ir.js";
import type {
  DatabaseCatalogSnapshotReference,
  DatabaseDiffReason,
  DatabaseObjectChangeReference
} from "./database-schema-diff-types.js";
import type { Evidence } from "../domain/index.js";

const MAX_LABEL_LENGTH = 256;

function label(value: string): string {
  return value.length <= MAX_LABEL_LENGTH
    ? value
    : `${value.slice(0, MAX_LABEL_LENGTH - 1)}…`;
}

function reason(code: string, message: string): DatabaseDiffReason {
  return { code, message };
}

export function compactCatalogSnapshot(
  catalog: DatabaseCatalog
): DatabaseCatalogSnapshotReference {
  return {
    catalogId: catalog.id,
    contentId: catalog.contentId,
    layer: catalog.layer,
    contextKind: catalog.context.kind,
    contextId: stableId(
      "dbcontext",
      `${catalog.id}\u0000${catalog.layer}\u0000${catalog.context.kind}`
    ),
    adapterFamily: label(catalog.adapter.family),
    adapterDialect: label(catalog.adapter.dialect),
    ...(catalog.adapter.flavor === undefined
      ? {}
      : { adapterFlavor: label(catalog.adapter.flavor) })
  };
}

export function compactObjectReference(
  object: DatabaseCatalogObject
): DatabaseObjectChangeReference {
  return {
    objectId: object.id,
    objectKind: label(object.kind),
    identityId: stableId("dbidentity", object.identityKey)
  };
}

export function catalogVisibilityReasons(
  catalog: DatabaseCatalog,
  maximumItems: number
): readonly DatabaseDiffReason[] {
  const reasons: DatabaseDiffReason[] = [];
  const totalItems =
    catalog.capabilities.length +
    catalog.coverage.length +
    catalog.diagnostics.length;
  if (totalItems > maximumItems) {
    reasons.push(reason(
      "CATALOG_METADATA_LIMIT_EXCEEDED",
      `Catalog metadata has ${totalItems} items; limit is ${maximumItems}.`
    ));
  }
  const capabilities = catalog.capabilities.slice(0, maximumItems);
  const objectCapability = capabilities.find((capability) =>
    capability.capabilityId === "catalog.objects"
  );
  if (objectCapability === undefined) {
    reasons.push(reason(
      "CATALOG_OBJECT_CAPABILITY_MISSING",
      "Catalog does not explicitly declare catalog.objects capability."
    ));
  } else if (objectCapability.status !== "supported") {
    reasons.push(reason(
      "CATALOG_OBJECT_VISIBILITY_INCOMPLETE",
      `Object visibility is ${objectCapability.status}: ${
        objectCapability.reason ?? "no reason supplied"
      }.`
    ));
  }
  const coverageBudget = Math.max(0, maximumItems - capabilities.length);
  const visibleCoverage = catalog.coverage.slice(0, coverageBudget);
  if (catalog.coverage.length === 0) {
    reasons.push(reason(
      "CATALOG_COVERAGE_MISSING",
      "Catalog does not report extraction coverage."
    ));
  }
  for (const coverage of visibleCoverage) {
    if (coverage.status !== "supported") {
      reasons.push(reason(
        "CATALOG_COVERAGE_INCOMPLETE",
        `${label(coverage.subject)} coverage is ${coverage.status}.`
      ));
    }
  }
  const diagnosticBudget = Math.max(
    0,
    coverageBudget - visibleCoverage.length
  );
  for (const diagnostic of catalog.diagnostics.slice(0, diagnosticBudget)) {
    if (diagnostic.severity === "error") {
      reasons.push(reason(
        "CATALOG_DIAGNOSTIC_ERROR",
        `${label(diagnostic.code)}: ${label(diagnostic.message)}`
      ));
    }
  }
  return reasons.sort((left, right) =>
    compareCodePoints(left.code, right.code) ||
    compareCodePoints(left.message, right.message)
  );
}

export function boundedObjectEvidence(
  objects: readonly DatabaseCatalogObject[],
  maximum: number
): {
  readonly evidence: readonly Evidence[];
  readonly truncated: boolean;
} {
  const byKey = new Map<string, Evidence>();
  let observed = 0;
  for (const object of objects) {
    for (const entry of object.evidence) {
      observed += 1;
      if (observed > maximum) {
        return {
          evidence: [...byKey.entries()]
            .sort((left, right) => compareCodePoints(left[0], right[0]))
            .map((item) => item[1]),
          truncated: true
        };
      }
      const key = canonicalDatabaseEvidence(entry);
      byKey.set(key, entry);
    }
  }
  const entries = [...byKey.entries()]
    .sort((left, right) => compareCodePoints(left[0], right[0]));
  return {
    evidence: entries.map((entry) => entry[1]),
    truncated: false
  };
}
