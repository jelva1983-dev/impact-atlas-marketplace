import type { AtlasIndex } from "../../core/application/atlas-engine.js";
import {
  PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES,
  validatePublicReportSource,
  type PublicReportSourceV1
} from "../../core/application/public-report-source.js";
import { normalizeAnalysisContextId } from
  "../../core/application/analysis-context.js";
import { canonicalReportJson } from "../../core/report/canonical-report-json.js";
import { REPORT_PROJECTION_VERSION } from "../../core/report/report-domain.js";
import { sha256 } from "../../core/infrastructure/hash.js";
import {
  profilesKey,
  rowInteger,
  rowText,
  type SqliteRow
} from "./sqlite-codec.js";

export const SUPPORTED_REPORT_PROJECTION_VERSION = REPORT_PROJECTION_VERSION;
export const MAX_LISTED_REPORT_PROJECTION_VERSIONS = 16;
const MAX_PARENT_METADATA_BYTES = 8 * 1024 * 1024;
const PROJECTION_VERSION = /^[a-z][a-z0-9-]{0,63}$/u;

export interface PreparedReportProjection {
  readonly projection: PublicReportSourceV1;
  readonly version: typeof REPORT_PROJECTION_VERSION;
  readonly hash: string;
  readonly json: string;
  readonly byteCount: number;
  readonly createdAt: string;
}

export interface PersistedProjectionParent {
  readonly generationId: string;
  readonly projectId: string;
  readonly canonicalRootHash: string;
  readonly revision: string;
  readonly worktreeId: string;
  readonly overlayId: string;
  readonly stagedOverlayId: string;
  readonly unstagedOverlayId: string;
  readonly profiles: readonly string[];
  readonly analysisContextId: string;
  readonly generatedAt: string;
  readonly publishedAt: string;
  readonly projectionVersion: string;
  readonly projectionHash: string;
  readonly analysisIds: readonly string[];
  readonly catalogIds: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(
  value: unknown,
  maximum: number
): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length > maximum ||
    value.some((item) => typeof item !== "string")
  ) {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  return value;
}

function stringField(
  value: Record<string, unknown>,
  key: string
): string {
  const selected = value[key];
  if (typeof selected !== "string") {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  return selected;
}

function assertCanonicalTimestamp(value: string): void {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError("Report projection timestamp is invalid.");
  }
}

function expectedIdentity(
  index: AtlasIndex,
  projection: PublicReportSourceV1
): PersistedProjectionParent {
  return {
    generationId: index.graph.snapshotId,
    projectId: index.scope.projectId,
    canonicalRootHash: sha256(index.workspace.identity.root),
    revision: index.scope.revision,
    worktreeId: index.scope.worktreeId,
    overlayId: index.scope.overlayId,
    stagedOverlayId: index.scope.stagedOverlayId,
    unstagedOverlayId: index.scope.unstagedOverlayId,
    profiles: [...index.scope.profiles].sort(),
    analysisContextId: normalizeAnalysisContextId(
      index.scope.analysisContextId
    ),
    generatedAt: index.scope.generatedAt,
    publishedAt: projection.identity.publishedAt,
    projectionVersion: projection.projectionVersion,
    projectionHash: projection.projectionHash,
    analysisIds: projection.identity.analysisIds,
    catalogIds: projection.identity.catalogIds
  };
}

function assertIdentityMatches(
  projection: PublicReportSourceV1,
  expected: PersistedProjectionParent
): void {
  const actual = projection.identity;
  const matches =
    actual.generationId === expected.generationId &&
    actual.projectId === expected.projectId &&
    actual.canonicalRootHash === expected.canonicalRootHash &&
    actual.revision === expected.revision &&
    actual.worktreeId === expected.worktreeId &&
    actual.overlayId === expected.overlayId &&
    actual.stagedOverlayId === expected.stagedOverlayId &&
    actual.unstagedOverlayId === expected.unstagedOverlayId &&
    profilesKey(actual.profiles) === profilesKey(expected.profiles) &&
    actual.analysisContextId === expected.analysisContextId &&
    actual.generatedAt === expected.generatedAt &&
    actual.publishedAt === expected.publishedAt &&
    projection.projectionVersion === expected.projectionVersion &&
    projection.projectionHash === expected.projectionHash &&
    profilesKey(actual.analysisIds) === profilesKey(expected.analysisIds) &&
    profilesKey(actual.catalogIds) === profilesKey(expected.catalogIds);
  if (!matches) {
    throw new TypeError("Report projection generation identity mismatch.");
  }
  if (Date.parse(actual.publishedAt) < Date.parse(actual.generatedAt)) {
    throw new TypeError("Report projection publication time is invalid.");
  }
}

export function prepareReportProjection(
  value: PublicReportSourceV1,
  index: AtlasIndex
): PreparedReportProjection {
  const projection = validatePublicReportSource(value);
  assertCanonicalTimestamp(projection.identity.publishedAt);
  assertIdentityMatches(
    projection,
    expectedIdentity(index, projection)
  );
  const json = canonicalReportJson(projection);
  const byteCount = Buffer.byteLength(json, "utf8");
  if (
    byteCount !== projection.byteCount ||
    byteCount > PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES
  ) {
    throw new TypeError("Report projection serialized byte count mismatch.");
  }
  return Object.freeze({
    projection,
    version: REPORT_PROJECTION_VERSION,
    hash: projection.projectionHash,
    json,
    byteCount,
    createdAt: projection.identity.publishedAt
  });
}

export function assertPreparedProjectionMatches(
  prepared: PreparedReportProjection,
  index: AtlasIndex
): void {
  assertIdentityMatches(
    prepared.projection,
    expectedIdentity(index, prepared.projection)
  );
  if (
    prepared.version !== REPORT_PROJECTION_VERSION ||
    prepared.hash !== prepared.projection.projectionHash ||
    prepared.byteCount !== prepared.projection.byteCount ||
    prepared.json !== canonicalReportJson(prepared.projection) ||
    Buffer.byteLength(prepared.json, "utf8") !== prepared.byteCount
  ) {
    throw new TypeError("Report projection publication payload is invalid.");
  }
}

export function projectionParentFromGenerationRow(
  row: SqliteRow
): PersistedProjectionParent {
  const metadataJson = rowText(row, "metadata_json");
  if (Buffer.byteLength(metadataJson, "utf8") > MAX_PARENT_METADATA_BYTES) {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataJson) as unknown;
  } catch {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  if (!isRecord(parsed) || !isRecord(parsed.scope) ||
      !isRecord(parsed.workspace) || !isRecord(parsed.workspace.identity)) {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  const scope = parsed.scope;
  const workspaceIdentity = parsed.workspace.identity;
  if (!isRecord(parsed.reportProjection)) {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  const reportProjection = parsed.reportProjection;
  const profiles = stringArray(scope.profiles, 64);
  const analysisContextId = normalizeAnalysisContextId(
    scope.analysisContextId === undefined
      ? undefined
      : stringField(scope, "analysisContextId")
  );
  const parent: PersistedProjectionParent = {
    generationId: rowText(row, "snapshot_id"),
    projectId: rowText(row, "project_id"),
    canonicalRootHash: sha256(stringField(workspaceIdentity, "root")),
    revision: rowText(row, "revision"),
    worktreeId: rowText(row, "worktree_id"),
    overlayId: rowText(row, "overlay_id"),
    stagedOverlayId: stringField(scope, "stagedOverlayId"),
    unstagedOverlayId: stringField(scope, "unstagedOverlayId"),
    profiles: [...profiles].sort(),
    analysisContextId,
    generatedAt: stringField(scope, "generatedAt"),
    publishedAt: rowText(row, "published_at"),
    projectionVersion: stringField(reportProjection, "projectionVersion"),
    projectionHash: stringField(reportProjection, "projectionHash"),
    analysisIds: Object.freeze([
      ...stringArray(reportProjection.analysisIds, 64)
    ].sort()),
    catalogIds: Object.freeze([
      ...stringArray(reportProjection.catalogIds, 64)
    ].sort())
  };
  assertCanonicalTimestamp(parent.generatedAt);
  assertCanonicalTimestamp(parent.publishedAt);
  if (
    stringField(scope, "projectId") !== parent.projectId ||
    stringField(scope, "revision") !== parent.revision ||
    stringField(scope, "worktreeId") !== parent.worktreeId ||
    stringField(scope, "overlayId") !== parent.overlayId ||
    profilesKey(parent.profiles) !== rowText(row, "profiles_key") ||
    analysisContextId !== rowText(row, "analysis_context_id")
  ) {
    throw new TypeError("Stored projection parent identity is invalid.");
  }
  return Object.freeze(parent);
}

export function isBoundedReportProjectionVersion(
  value: string
): boolean {
  return PROJECTION_VERSION.test(value);
}

export function decodePersistedReportProjection(
  row: SqliteRow,
  parent: PersistedProjectionParent
): PublicReportSourceV1 {
  const version = rowText(row, "projection_version");
  if (version !== REPORT_PROJECTION_VERSION) {
    throw new TypeError("Stored report projection version is unsupported.");
  }
  const byteCount = rowInteger(row, "byte_count");
  const json = rowText(row, "projection_json");
  if (
    byteCount < 0 ||
    byteCount > PUBLIC_REPORT_SOURCE_HARD_SERIALIZED_BYTES ||
    Buffer.byteLength(json, "utf8") !== byteCount
  ) {
    throw new TypeError("Stored report projection byte count is invalid.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    throw new TypeError("Stored report projection JSON is invalid.");
  }
  const projection = validatePublicReportSource(parsed);
  if (
    projection.projectionVersion !== version ||
    projection.projectionHash !== rowText(row, "projection_hash") ||
    projection.byteCount !== byteCount ||
    canonicalReportJson(projection) !== json ||
    rowText(row, "created_at") !== parent.publishedAt ||
    projection.identity.publishedAt !== rowText(row, "created_at")
  ) {
    throw new TypeError("Stored report projection is inconsistent.");
  }
  assertIdentityMatches(projection, parent);
  return projection;
}
