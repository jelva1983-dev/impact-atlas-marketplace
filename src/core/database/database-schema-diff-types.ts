import type {
  Evidence,
  RelationConfidence
} from "../domain/index.js";
import type {
  DatabaseCatalogLayer,
  DatabaseCatalogObject
} from "./database-ir.js";

export type DatabaseDiffComparison =
  | "comparable"
  | "incomplete"
  | "incomparable";

export type DatabaseCompatibilityImpact =
  | "compatible"
  | "potentially_breaking"
  | "breaking"
  | "unknown";

export type DatabaseDataLossRisk =
  | "none"
  | "possible"
  | "likely"
  | "unknown";

export type DatabaseSecurityDirection =
  | "strengthen"
  | "weaken"
  | "mixed"
  | "none"
  | "unknown";

export type DatabaseOperationalRisk =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "unknown";

export type DatabaseReversibility =
  | "reversible"
  | "conditional"
  | "irreversible"
  | "unknown";

export interface DatabaseDiffReason {
  readonly code: string;
  readonly message: string;
  readonly classifierId?: string;
}

export interface DatabaseChangeAssessment {
  readonly compatibilityImpact: DatabaseCompatibilityImpact;
  readonly dataLossRisk: DatabaseDataLossRisk;
  readonly securityDirection: DatabaseSecurityDirection;
  readonly operationalRisk: DatabaseOperationalRisk;
  readonly reversibility: DatabaseReversibility;
  readonly confidence: RelationConfidence;
  readonly reasons: readonly DatabaseDiffReason[];
}

interface DatabaseSchemaChangeBase extends DatabaseChangeAssessment {
  readonly id: string;
  readonly objectId: string;
  readonly objectKind: string;
  readonly identityId: string;
  readonly evidence: readonly Evidence[];
  readonly evidenceTruncated: boolean;
}

export interface DatabaseObjectChangeReference {
  readonly objectId: string;
  readonly objectKind: string;
  readonly identityId: string;
}

export interface DatabaseObjectAddedChange
  extends DatabaseSchemaChangeBase {
  readonly changeType: "add";
  readonly after: DatabaseObjectChangeReference;
}

export interface DatabaseObjectRemovedChange
  extends DatabaseSchemaChangeBase {
  readonly changeType: "remove";
  readonly before: DatabaseObjectChangeReference;
}

export interface DatabaseObjectModifiedChange
  extends DatabaseSchemaChangeBase {
  readonly changeType: "modify";
  readonly before: DatabaseObjectChangeReference;
  readonly after: DatabaseObjectChangeReference;
  readonly changedPaths: readonly string[];
  readonly fieldPathsTruncated: boolean;
}

export type DatabaseSchemaChange =
  | DatabaseObjectAddedChange
  | DatabaseObjectRemovedChange
  | DatabaseObjectModifiedChange;

export interface DatabaseCatalogSnapshotReference {
  readonly catalogId: string;
  readonly contentId: string;
  readonly layer: DatabaseCatalogLayer;
  readonly contextKind: string;
  readonly contextId: string;
  readonly adapterFamily: string;
  readonly adapterDialect: string;
  readonly adapterFlavor?: string;
}

export interface DatabaseDiffLimits {
  readonly maxObjects: number;
  readonly maxChanges: number;
  readonly maxFieldPaths: number;
  readonly maxValueDepth: number;
  readonly maxValueNodes: number;
  readonly maxEvidencePerChange: number;
  readonly maxMetadataItems: number;
  readonly maxOutputBytes: number;
  readonly objectsConsidered: number;
  readonly changesReturned: number;
  readonly truncated: boolean;
  readonly outputBytes: number;
}

export interface DatabaseSchemaDiff {
  readonly from: DatabaseCatalogSnapshotReference;
  readonly to: DatabaseCatalogSnapshotReference;
  readonly comparison: DatabaseDiffComparison;
  readonly changes: readonly DatabaseSchemaChange[];
  readonly reasons: readonly DatabaseDiffReason[];
  readonly limits: DatabaseDiffLimits;
}

export interface DatabaseDialectClassifierInput {
  readonly changeType: "add" | "remove" | "modify";
  readonly before?: DatabaseCatalogObject;
  readonly after?: DatabaseCatalogObject;
  readonly changedPaths: readonly string[];
}

export interface TrustedDatabaseDialectClassifier {
  readonly trust: "built_in";
  readonly classifierId: string;
  readonly classifierVersion: string;
  readonly family: string;
  readonly dialect: string;
  classify(
    input: DatabaseDialectClassifierInput
  ): DatabaseChangeAssessment | undefined;
}

export interface DatabaseSchemaDiffOptions {
  readonly maxObjects?: number;
  readonly maxChanges?: number;
  readonly maxFieldPaths?: number;
  readonly maxValueDepth?: number;
  readonly maxValueNodes?: number;
  readonly maxEvidencePerChange?: number;
  readonly maxMetadataItems?: number;
  readonly maxOutputBytes?: number;
  readonly classifier?: TrustedDatabaseDialectClassifier;
}
