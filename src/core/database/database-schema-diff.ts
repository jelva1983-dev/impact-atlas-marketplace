import { stableId } from "../infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  compareCodePoints
} from "./canonical-database-json.js";
import type {
  DatabaseCatalog,
  DatabaseCatalogObject
} from "./database-ir.js";
import {
  boundedObjectEvidence,
  catalogVisibilityReasons,
  compactCatalogSnapshot,
  compactObjectReference
} from "./database-schema-diff-safety.js";
import { finalizeDatabaseSchemaDiff } from "./database-schema-diff-result.js";
import {
  resolveDatabaseSchemaDiffOptions
} from "./database-schema-diff-options.js";
import { changedDatabaseObjectPaths } from "./database-schema-diff-structure.js";
import type {
  DatabaseChangeAssessment,
  DatabaseDialectClassifierInput,
  DatabaseDiffReason,
  DatabaseObjectAddedChange,
  DatabaseObjectModifiedChange,
  DatabaseObjectRemovedChange,
  DatabaseSchemaChange,
  DatabaseSchemaDiff,
  DatabaseSchemaDiffOptions,
  TrustedDatabaseDialectClassifier
} from "./database-schema-diff-types.js";

export type * from "./database-schema-diff-types.js";

function reason(
  code: string,
  message: string,
  classifierId?: string
): DatabaseDiffReason {
  return {
    code,
    message,
    ...(classifierId === undefined ? {} : { classifierId })
  };
}

function defaultAssessment(
  changeType: "add" | "remove" | "modify",
  visibilityConfirmed: boolean
): DatabaseChangeAssessment {
  if (!visibilityConfirmed) {
    return {
      compatibilityImpact: "unknown",
      dataLossRisk: "unknown",
      securityDirection: "unknown",
      operationalRisk: "unknown",
      reversibility: "unknown",
      confidence: "unknown",
      reasons: [reason(
        "CATALOG_VISIBILITY_INCOMPLETE",
        "The object absence cannot be confirmed with incomplete catalog visibility."
      )]
    };
  }
  if (changeType === "add") {
    return {
      compatibilityImpact: "compatible",
      dataLossRisk: "none",
      securityDirection: "none",
      operationalRisk: "low",
      reversibility: "reversible",
      confidence: "confirmed",
      reasons: [reason("OBJECT_ADDED", "A new catalog object is present.")]
    };
  }
  if (changeType === "remove") {
    return {
      compatibilityImpact: "breaking",
      dataLossRisk: "possible",
      securityDirection: "unknown",
      operationalRisk: "high",
      reversibility: "conditional",
      confidence: "confirmed",
      reasons: [reason("OBJECT_REMOVED", "A catalog object is no longer present.")]
    };
  }
  return {
    compatibilityImpact: "potentially_breaking",
    dataLossRisk: "unknown",
    securityDirection: "unknown",
    operationalRisk: "medium",
    reversibility: "conditional",
    confidence: "confirmed",
    reasons: [reason("OBJECT_MODIFIED", "Catalog object semantics changed.")]
  };
}

function validateAssessment(
  assessment: DatabaseChangeAssessment,
  classifierId: string
): DatabaseChangeAssessment {
  if (assessment.reasons.length === 0) {
    throw new TypeError(`Dialect classifier ${classifierId} must provide reasons.`);
  }
  return {
    ...assessment,
    reasons: assessment.reasons.map((entry) => ({
      code: entry.code,
      message: entry.message,
      classifierId
    }))
  };
}

function assessmentFor(
  input: DatabaseDialectClassifierInput,
  visibilityConfirmed: boolean,
  classifier: TrustedDatabaseDialectClassifier | undefined
): DatabaseChangeAssessment {
  const fallback = defaultAssessment(input.changeType, visibilityConfirmed);
  if (!visibilityConfirmed || classifier === undefined) {
    return fallback;
  }
  const classified = classifier.classify(input);
  return classified === undefined
    ? fallback
    : validateAssessment(classified, classifier.classifierId);
}

function changeId(
  objectId: string,
  changeType: string,
  changedPaths: readonly string[]
): string {
  return stableId("dbchange", canonicalDatabaseJson({
    changeType,
    changedPaths,
    objectId
  }));
}

function evidenceReasons(
  assessment: DatabaseChangeAssessment,
  truncated: boolean
): readonly DatabaseDiffReason[] {
  return truncated
    ? [
      ...assessment.reasons,
      reason(
        "CHANGE_EVIDENCE_TRUNCATED",
        "Change evidence exceeded the configured item limit."
      )
    ]
    : assessment.reasons;
}

function createAdded(
  object: DatabaseCatalogObject,
  bothVisible: boolean,
  maximumEvidence: number,
  classifier: TrustedDatabaseDialectClassifier | undefined
): DatabaseObjectAddedChange {
  const input = { changeType: "add" as const, after: object, changedPaths: [] };
  const assessment = assessmentFor(input, bothVisible, classifier);
  const objectEvidence = boundedObjectEvidence([object], maximumEvidence);
  const reference = compactObjectReference(object);
  return {
    id: changeId(object.id, "add", []),
    objectId: object.id,
    objectKind: reference.objectKind,
    identityId: reference.identityId,
    evidence: objectEvidence.evidence,
    evidenceTruncated: objectEvidence.truncated,
    changeType: "add",
    after: reference,
    ...assessment,
    reasons: evidenceReasons(assessment, objectEvidence.truncated)
  };
}

function createRemoved(
  object: DatabaseCatalogObject,
  bothVisible: boolean,
  maximumEvidence: number,
  classifier: TrustedDatabaseDialectClassifier | undefined
): DatabaseObjectRemovedChange {
  const input = {
    changeType: "remove" as const,
    before: object,
    changedPaths: []
  };
  const assessment = assessmentFor(input, bothVisible, classifier);
  const objectEvidence = boundedObjectEvidence([object], maximumEvidence);
  const reference = compactObjectReference(object);
  return {
    id: changeId(object.id, "remove", []),
    objectId: object.id,
    objectKind: reference.objectKind,
    identityId: reference.identityId,
    evidence: objectEvidence.evidence,
    evidenceTruncated: objectEvidence.truncated,
    changeType: "remove",
    before: reference,
    ...assessment,
    reasons: evidenceReasons(assessment, objectEvidence.truncated)
  };
}

function createModified(
  before: DatabaseCatalogObject,
  after: DatabaseCatalogObject,
  maximumPaths: number,
  maximumDepth: number,
  maximumNodes: number,
  bothVisible: boolean,
  maximumEvidence: number,
  classifier: TrustedDatabaseDialectClassifier | undefined
): DatabaseObjectModifiedChange | undefined {
  const pathResult = changedDatabaseObjectPaths(
    before,
    after,
    maximumPaths,
    maximumDepth,
    maximumNodes
  );
  const paths = pathResult.paths;
  if (paths.length === 0) {
    return undefined;
  }
  const input = {
    changeType: "modify" as const,
    before,
    after,
    changedPaths: paths
  };
  const assessment = assessmentFor(input, bothVisible, classifier);
  const objectEvidence = boundedObjectEvidence(
    [before, after],
    maximumEvidence
  );
  const beforeReference = compactObjectReference(before);
  const afterReference = compactObjectReference(after);
  return {
    id: changeId(after.id, "modify", paths),
    objectId: after.id,
    objectKind: afterReference.objectKind,
    identityId: afterReference.identityId,
    evidence: objectEvidence.evidence,
    evidenceTruncated: objectEvidence.truncated,
    changeType: "modify",
    before: beforeReference,
    after: afterReference,
    changedPaths: paths,
    fieldPathsTruncated: pathResult.truncated,
    ...assessment,
    reasons: evidenceReasons(assessment, objectEvidence.truncated)
  };
}

function compatibleClassifier(
  before: DatabaseCatalog,
  classifier: TrustedDatabaseDialectClassifier | undefined
): TrustedDatabaseDialectClassifier | undefined {
  if (classifier === undefined) {
    return undefined;
  }
  if (
    classifier.trust !== "built_in" ||
    classifier.family !== before.adapter.family ||
    classifier.dialect !== before.adapter.dialect
  ) {
    throw new TypeError("Dialect classifier is not trusted or compatible.");
  }
  return classifier;
}

export function diffDatabaseCatalogs(
  before: DatabaseCatalog,
  after: DatabaseCatalog,
  options: DatabaseSchemaDiffOptions = {}
): DatabaseSchemaDiff {
  const {
    maxObjects,
    maxChanges,
    maxFieldPaths,
    maxValueDepth,
    maxValueNodes,
    maxEvidencePerChange,
    maxMetadataItems,
    maxOutputBytes
  } = resolveDatabaseSchemaDiffOptions(options);
  const baseLimits = {
    maxObjects,
    maxChanges,
    maxFieldPaths,
    maxValueDepth,
    maxValueNodes,
    maxEvidencePerChange,
    maxMetadataItems,
    maxOutputBytes,
    objectsConsidered: 0,
    changesReturned: 0,
    truncated: false,
    outputBytes: 0
  };
  const finish = (result: DatabaseSchemaDiff): DatabaseSchemaDiff =>
    finalizeDatabaseSchemaDiff(result, maxOutputBytes);
  if (
    before.adapter.family !== after.adapter.family ||
    before.adapter.dialect !== after.adapter.dialect
  ) {
    return finish({
      from: compactCatalogSnapshot(before),
      to: compactCatalogSnapshot(after),
      comparison: "incomparable",
      changes: [],
      reasons: [reason(
        "DATABASE_DIALECT_INCOMPARABLE",
        `Cannot structurally compare ${before.adapter.family}/${before.adapter.dialect} ` +
        `with ${after.adapter.family}/${after.adapter.dialect}.`
      )],
      limits: baseLimits
    });
  }

  const classifier = compatibleClassifier(before, options.classifier);
  const beforeVisibility =
    catalogVisibilityReasons(before, maxMetadataItems);
  const afterVisibility =
    catalogVisibilityReasons(after, maxMetadataItems);
  const bothVisible =
    beforeVisibility.length === 0 && afterVisibility.length === 0;
  const inputObjectCount = before.objects.length + after.objects.length;
  if (inputObjectCount > maxObjects) {
    return finish({
      from: compactCatalogSnapshot(before),
      to: compactCatalogSnapshot(after),
      comparison: "incomplete",
      changes: [],
      reasons: [
        ...beforeVisibility,
        ...afterVisibility,
        reason(
          "DATABASE_OBJECT_LIMIT_EXCEEDED",
          `Comparison received ${inputObjectCount} object entries; limit is ${maxObjects}.`
        )
      ],
      limits: { ...baseLimits, truncated: true }
    });
  }
  const beforeById = new Map(before.objects.map((object) => [object.id, object]));
  const afterById = new Map(after.objects.map((object) => [object.id, object]));
  const ids = [...new Set([...beforeById.keys(), ...afterById.keys()])]
    .sort((left, right) => compareCodePoints(
      (beforeById.get(left) ?? afterById.get(left))?.identityKey ?? left,
      (beforeById.get(right) ?? afterById.get(right))?.identityKey ?? right
    ));
  if (ids.length > maxObjects) {
    return finish({
      from: compactCatalogSnapshot(before),
      to: compactCatalogSnapshot(after),
      comparison: "incomplete",
      changes: [],
      reasons: [
        ...beforeVisibility,
        ...afterVisibility,
        reason(
          "DATABASE_OBJECT_LIMIT_EXCEEDED",
          `Comparison requires ${ids.length} objects; limit is ${maxObjects}.`
        )
      ],
      limits: { ...baseLimits, truncated: true }
    });
  }

  const changes: DatabaseSchemaChange[] = [];
  let truncated = false;
  let objectsConsidered = 0;
  for (const id of ids) {
    objectsConsidered += 1;
    const oldObject = beforeById.get(id);
    const newObject = afterById.get(id);
    let change: DatabaseSchemaChange | undefined;
    if (oldObject === undefined && newObject !== undefined) {
      change = createAdded(
        newObject,
        bothVisible,
        maxEvidencePerChange,
        classifier
      );
    } else if (oldObject !== undefined && newObject === undefined) {
      change = createRemoved(
        oldObject,
        bothVisible,
        maxEvidencePerChange,
        classifier
      );
    } else if (oldObject !== undefined && newObject !== undefined) {
      change = createModified(
        oldObject,
        newObject,
        maxFieldPaths,
        maxValueDepth,
        maxValueNodes,
        bothVisible,
        maxEvidencePerChange,
        classifier
      );
    }
    if (change !== undefined) {
      if (changes.length >= maxChanges) {
        truncated = true;
        break;
      }
      changes.push(change);
      if (
        change.evidenceTruncated ||
        (change.changeType === "modify" && change.fieldPathsTruncated)
      ) {
        truncated = true;
      }
    }
  }

  const coverageIncomplete =
    beforeVisibility.length > 0 || afterVisibility.length > 0;
  const resultReasons = [
    ...beforeVisibility,
    ...afterVisibility,
    ...(truncated
      ? [reason(
        "DATABASE_DIFF_TRUNCATED",
        "Database diff evidence or changes were truncated by configured bounds."
      )]
      : [])
  ];
  return finish({
    from: compactCatalogSnapshot(before),
    to: compactCatalogSnapshot(after),
    comparison:
      coverageIncomplete || truncated ? "incomplete" : "comparable",
    changes,
    reasons: resultReasons,
    limits: {
      maxObjects,
      maxChanges,
      maxFieldPaths,
      maxValueDepth,
      maxValueNodes,
      maxEvidencePerChange,
      maxMetadataItems,
      maxOutputBytes,
      objectsConsidered,
      changesReturned: changes.length,
      truncated,
      outputBytes: 0
    }
  });
}
