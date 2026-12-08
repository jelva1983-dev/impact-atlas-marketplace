import type {
  EvidenceProvenance,
  RelationConfidence
} from "../domain/evidence.js";
import type { DatabaseCatalogLayer } from "../database/database-ir.js";
import type {
  ReportCertainty,
  ReportSourceKind
} from "./report-domain.js";

export interface LegacyAxisInput {
  readonly provenance: EvidenceProvenance;
  readonly confidence: RelationConfidence;
  readonly underlyingSourceKind?: ReportSourceKind;
}

export type LegacyAxisProjection =
  | {
    readonly resolved: true;
    readonly sourceKind: ReportSourceKind;
    readonly certainty: ReportCertainty;
    readonly legacyConfidence?: "observed";
  }
  | {
    readonly resolved: false;
    readonly certainty: "unknown";
    readonly reasonCode: "SOURCE_KIND_UNRESOLVED";
  };

const PROVENANCE_SOURCE: Readonly<
  Partial<Record<EvidenceProvenance, ReportSourceKind>>
> = {
  static_source: "static",
  replayed_schema: "replayed",
  live_introspection: "live",
  runtime_observation: "observed"
};

const LAYER_SOURCE: Readonly<Record<DatabaseCatalogLayer, ReportSourceKind>> = {
  source_intent: "static",
  replayed: "replayed",
  live: "live",
  observed: "observed"
};

export function sourceKindForDatabaseLayer(
  layer: DatabaseCatalogLayer
): ReportSourceKind {
  const result = LAYER_SOURCE[layer];
  if (result === undefined) {
    throw new TypeError("Unknown database catalog layer.");
  }
  return result;
}

export function projectLegacyAxes(
  input: LegacyAxisInput
): LegacyAxisProjection {
  if (
    input.confidence !== "confirmed" &&
    input.confidence !== "may" &&
    input.confidence !== "observed" &&
    input.confidence !== "unknown"
  ) {
    throw new TypeError("Unknown legacy confidence.");
  }
  if (input.provenance === "inference") {
    if (input.underlyingSourceKind === undefined) {
      return {
        resolved: false,
        certainty: "unknown",
        reasonCode: "SOURCE_KIND_UNRESOLVED"
      };
    }
    if (input.confidence === "observed") {
      return {
        resolved: true,
        sourceKind: "observed",
        certainty: "confirmed",
        legacyConfidence: "observed"
      };
    }
    return {
      resolved: true,
      sourceKind: input.underlyingSourceKind,
      certainty: input.confidence
    };
  }
  const sourceKind = PROVENANCE_SOURCE[input.provenance];
  if (sourceKind === undefined) {
    throw new TypeError("Unknown legacy evidence provenance.");
  }
  if (input.confidence === "observed") {
    return {
      resolved: true,
      sourceKind: "observed",
      certainty: "confirmed",
      legacyConfidence: "observed"
    };
  }
  return {
    resolved: true,
    sourceKind,
    certainty: input.confidence
  };
}
