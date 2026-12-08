export type EvidenceKind =
  | "extracted"
  | "resolved"
  | "observed"
  | "inferred"
  | "ambiguous";

export type RelationConfidence =
  | "confirmed"
  | "may"
  | "observed"
  | "unknown";

export type EvidenceProvenance =
  | "static_source"
  | "replayed_schema"
  | "live_introspection"
  | "runtime_observation"
  | "inference";

export type SourceTruthClass =
  | "SOURCE_MIGRATION"
  | "SOURCE_GENERATED_TYPE"
  | "SOURCE_APPLICATION_REFERENCE"
  | "SOURCE_CONFIG"
  | "SOURCE_STATIC_DERIVATION";

export interface SourceLocation {
  readonly path: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine?: number;
  readonly endColumn?: number;
}

export const MEMBER_CALL_REFERENCE = "The receiver type declares this member. Runtime dispatch is analyzed separately.";
export const EXTERNAL_MEMBER_REFERENCE = "The source names this member on an imported receiver type. Its declaration and implementation are unverified.";

export interface Evidence {
  readonly kind: EvidenceKind;
  readonly confidence: RelationConfidence;
  readonly extractorId: string;
  readonly extractorVersion: string;
  readonly revision: string;
  readonly sourceRevision?: string;
  readonly sourceContentHash?: string;
  readonly profile: string;
  readonly provenance: EvidenceProvenance;
  readonly sourceTruthClass?: SourceTruthClass;
  readonly validFrom: string;
  readonly validTo?: string;
  readonly stale: boolean;
  readonly location?: SourceLocation;
  readonly detail?: string;
}
