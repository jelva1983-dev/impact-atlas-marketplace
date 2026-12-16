import { validateSites } from "../../core/application/relation-sites.js";
import type {
  DependencyEdge,
  GraphEntity,
  SnapshotId
} from "../../core/domain/index.js";
import type { AtlasIndex } from "../../core/application/atlas-engine.js";
import type { CalibrationStatusSummary } from "../../core/calibration/index.js";
import {
  RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY,
  validatePersistedRelationDiagnostics
} from "../../core/application/relation-diagnostic-accumulator.js";
import type {
  FinalizedRelationDiagnostics,
  RelationDiagnosticAvailability
} from "../../core/domain/index.js";
import {
  ARGUMENT_PREDECESSOR_TAXONOMY_VERSION,
  LEGACY_RELATION_DIAGNOSTIC_TAXONOMY_VERSION,
  POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION,
  POSTGRES_PREDECESSOR_TAXONOMY_VERSION
} from "../../core/domain/relation-diagnostics.js";

export interface StoredIndexMetadata {
  readonly scope: AtlasIndex["scope"];
  readonly completeness: AtlasIndex["completeness"];
  readonly profiles: AtlasIndex["profiles"];
  readonly workspace: AtlasIndex["workspace"];
  readonly statistics: AtlasIndex["statistics"];
  readonly calibrationSummary?: CalibrationStatusSummary;
  readonly relationSites?: NonNullable<AtlasIndex["relationSites"]>;
  readonly relationDiagnostics?: FinalizedRelationDiagnostics;
  readonly relationDiagnosticAvailability: RelationDiagnosticAvailability;
}

export type SqliteRow = Record<string, unknown>;

interface CursorPayload {
  readonly snapshotId: string;
  readonly kind: "entity" | "edge";
  readonly ordinal: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function profilesKey(profiles: readonly string[]): string {
  return JSON.stringify([...profiles].sort());
}

export function rowText(row: SqliteRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`SQLite row field ${key} is invalid.`);
  }
  return value;
}

export function rowInteger(row: SqliteRow, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`SQLite row field ${key} is invalid.`);
  }
  return value;
}

export function encodeJson(value: unknown): string {
  return JSON.stringify(value);
}

export interface PreparedRelationDiagnosticPublication {
  readonly state: "available" | "diagnostics_disabled";
  readonly diagnostics?: FinalizedRelationDiagnostics;
}

export function validateRelationDiagnosticPublication(
  index: AtlasIndex
): PreparedRelationDiagnosticPublication {
  const diagnostics = index.relationDiagnostics;
  const availability: unknown = index.relationDiagnosticAvailability;
  const invalid = (): never => {
    throw new Error("Supplied relation diagnostic availability is invalid.");
  };

  if (diagnostics === undefined) {
    if (
      !isRecord(availability) ||
      Object.keys(availability).length !== 5 ||
      availability.state !== RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.state ||
      availability.schemaVersion !==
        RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.schemaVersion ||
      availability.taxonomyVersion !==
        RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.taxonomyVersion ||
      availability.producerSetVersion !==
        RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.producerSetVersion ||
      availability.boundsVersion !==
        RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.boundsVersion
    ) {
      return invalid();
    }
    return { state: "diagnostics_disabled" };
  }

  if (
    !isRecord(availability) ||
    Object.keys(availability).length !== 2 ||
    availability.state !== "available" ||
    !isRecord(availability.summary)
  ) {
    return invalid();
  }
  const binding = {
    projectId: index.scope.projectId,
    worktreeId: index.scope.worktreeId,
    profiles: index.scope.profiles,
    generationId: index.graph.snapshotId
  };
  const prepared = validatePersistedRelationDiagnostics(
    diagnostics.summary,
    binding
  );
  const preparedAvailability = validatePersistedRelationDiagnostics(
    availability.summary,
    binding
  );
  if (
    prepared.canonicalJson !== diagnostics.canonicalJson ||
    prepared.aggregateDigest !== diagnostics.aggregateDigest ||
    prepared.byteCount !== diagnostics.byteCount ||
    prepared.summary.totalAttempts !== index.scope.unknownRelations ||
    preparedAvailability.canonicalJson !== prepared.canonicalJson ||
    preparedAvailability.aggregateDigest !== prepared.aggregateDigest ||
    preparedAvailability.byteCount !== prepared.byteCount
  ) {
    return invalid();
  }
  return { state: "available", diagnostics: prepared };
}

export function decodeMetadata(
  value: string,
  snapshotId: SnapshotId
): StoredIndexMetadata {
  const parsed: unknown = JSON.parse(value);
  if (
    !isRecord(parsed) ||
    (
      parsed.metadataVersion !== undefined &&
      parsed.metadataVersion !== 2
    ) ||
    !isRecord(parsed.scope) ||
    (
      parsed.scope.analysisContextId !== undefined &&
      typeof parsed.scope.analysisContextId !== "string"
    ) ||
    !isRecord(parsed.completeness) ||
    !Array.isArray(parsed.profiles) ||
    !isRecord(parsed.workspace) ||
    !isRecord(parsed.statistics)
  ) {
    throw new Error("Stored generation metadata is invalid.");
  }
  const scope = parsed.scope as unknown as StoredIndexMetadata["scope"];
  const relationDiagnostics = parsed.relationDiagnostics === undefined
    ? undefined
    : validatePersistedRelationDiagnostics(parsed.relationDiagnostics, {
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      profiles: scope.profiles,
      generationId: snapshotId
    }, { allowLegacyTaxonomy: true });
  const disabled = parsed.relationDiagnosticAvailability;
  if (relationDiagnostics !== undefined && disabled !== undefined) {
    throw new Error("Stored relation diagnostic availability is invalid.");
  }
  let disabledAvailability: Extract<RelationDiagnosticAvailability, { state: "diagnostics_disabled" }> |
    undefined;
  if (disabled !== undefined) {
    if (!isRecord(disabled)) {
      throw new Error("Stored relation diagnostic availability is invalid.");
    }
    const taxonomyVersion = disabled.taxonomyVersion;
    const producerSetVersion = disabled.producerSetVersion;
    const current = taxonomyVersion === RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.taxonomyVersion &&
      producerSetVersion === RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.producerSetVersion;
    const historical = producerSetVersion === POSTGRES_PREDECESSOR_PRODUCER_SET_VERSION &&
      (taxonomyVersion === POSTGRES_PREDECESSOR_TAXONOMY_VERSION ||
        taxonomyVersion === ARGUMENT_PREDECESSOR_TAXONOMY_VERSION ||
        taxonomyVersion === LEGACY_RELATION_DIAGNOSTIC_TAXONOMY_VERSION);
    if (
      Object.keys(disabled).length !== 5 ||
      disabled.state !== RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.state ||
      disabled.schemaVersion !==
        RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.schemaVersion ||
      (!current && !historical) ||
      disabled.boundsVersion !==
        RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY.boundsVersion
    ) {
      throw new Error("Stored relation diagnostic availability is invalid.");
    }
    disabledAvailability = { ...RELATION_DIAGNOSTIC_DISABLED_AVAILABILITY,
      taxonomyVersion, producerSetVersion };
  }
  if (
    relationDiagnostics !== undefined &&
    relationDiagnostics.summary.totalAttempts !== scope.unknownRelations
  ) {
    throw new Error("Stored relation diagnostics do not reconcile to scope.");
  }
  return {
    scope,
    completeness:
      parsed.completeness as unknown as StoredIndexMetadata["completeness"],
    profiles: parsed.profiles as unknown as StoredIndexMetadata["profiles"],
    workspace: parsed.workspace as unknown as StoredIndexMetadata["workspace"],
    statistics:
      parsed.statistics as unknown as StoredIndexMetadata["statistics"],
    ...(relationDiagnostics !== undefined
      ? {
          relationDiagnostics,
          ...(parsed.relationSites === undefined ? {} : {relationSites: validateSites(parsed.relationSites,
            relationDiagnostics.summary.primaryReasonTotals, new Set((parsed.workspace as unknown as AtlasIndex["workspace"]).inputs.map(i => i.path))) }),
          relationDiagnosticAvailability: {
            state: "available" as const,
            summary: relationDiagnostics.summary
          }
        }
      : disabledAvailability !== undefined
        ? { relationDiagnosticAvailability: disabledAvailability }
        : {
            relationDiagnosticAvailability: {
              state: "diagnostics_not_available_legacy" as const
            }
          }),
    ...(isRecord(parsed.calibrationSummary)
      ? {
          calibrationSummary:
            parsed.calibrationSummary as unknown as CalibrationStatusSummary
        }
      : {})
  };
}

export function decodeEntity(value: string): GraphEntity {
  const parsed: unknown = JSON.parse(value);
  if (
    !isRecord(parsed) ||
    typeof parsed.id !== "string" ||
    typeof parsed.lineageId !== "string" ||
    typeof parsed.snapshotId !== "string" ||
    typeof parsed.kind !== "string" ||
    typeof parsed.name !== "string" ||
    !isRecord(parsed.attributes)
  ) {
    throw new Error("Stored graph entity is invalid.");
  }
  return parsed as unknown as GraphEntity;
}

export function decodeEdge(value: string): DependencyEdge {
  const parsed: unknown = JSON.parse(value);
  if (
    !isRecord(parsed) ||
    typeof parsed.id !== "string" ||
    typeof parsed.source !== "string" ||
    typeof parsed.target !== "string" ||
    typeof parsed.relation !== "string" ||
    parsed.directed !== true ||
    !Array.isArray(parsed.evidence)
  ) {
    throw new Error("Stored graph edge is invalid.");
  }
  return parsed as unknown as DependencyEdge;
}

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursor(
  cursor: string,
  snapshotId: SnapshotId,
  kind: CursorPayload["kind"]
): number {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8")
    );
    if (
      !isRecord(parsed) ||
      parsed.snapshotId !== snapshotId ||
      parsed.kind !== kind ||
      typeof parsed.ordinal !== "number" ||
      !Number.isSafeInteger(parsed.ordinal) ||
      parsed.ordinal < 0
    ) {
      throw new Error("mismatch");
    }
    return parsed.ordinal;
  } catch {
    throw new Error("Pagination cursor is invalid.");
  }
}
