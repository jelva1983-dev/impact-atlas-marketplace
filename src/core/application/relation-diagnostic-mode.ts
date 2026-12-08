export const RELATION_DIAGNOSTIC_MODE_ENVIRONMENT_KEY =
  "IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE";

export type RelationDiagnosticMode = "enabled" | "diagnostics_disabled";

export function areRelationDiagnosticsCompatible(
  index: Pick<AtlasIndex, "relationDiagnosticAvailability" | "relationDiagnostics">,
  mode: RelationDiagnosticMode
): boolean {
  const availability = index.relationDiagnosticAvailability;
  const diagnostics = index.relationDiagnostics;
  const version = mode === "enabled"
    ? availability?.state === "available" ? diagnostics?.summary : undefined
    : availability?.state === "diagnostics_disabled" && diagnostics === undefined
      ? availability : undefined;
  return version?.schemaVersion === RELATION_DIAGNOSTIC_SCHEMA_VERSION &&
    version.taxonomyVersion === RELATION_DIAGNOSTIC_TAXONOMY_VERSION &&
    version.producerSetVersion === RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION &&
    version.boundsVersion === RELATION_DIAGNOSTIC_BOUNDS_VERSION;
}

export function parseRelationDiagnosticMode(
  value: string | undefined
): RelationDiagnosticMode {
  if (value === undefined || value === "" || value === "enabled") {
    return "enabled";
  }
  if (value === "diagnostics_disabled") {
    return "diagnostics_disabled";
  }
  throw new Error(
    `${RELATION_DIAGNOSTIC_MODE_ENVIRONMENT_KEY} must be ` +
    '"enabled" or "diagnostics_disabled".'
  );
}
import {
  RELATION_DIAGNOSTIC_BOUNDS_VERSION,
  RELATION_DIAGNOSTIC_PRODUCER_SET_VERSION,
  RELATION_DIAGNOSTIC_SCHEMA_VERSION,
  RELATION_DIAGNOSTIC_TAXONOMY_VERSION
} from "../domain/relation-diagnostics.js";
import type { AtlasIndex } from "./atlas-engine.js";
