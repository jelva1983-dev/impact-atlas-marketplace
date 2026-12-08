import {
  CALIBRATION_LIMITS,
  CALIBRATION_SCHEMA_VERSION,
  LEGACY_CALIBRATION_SCHEMA_VERSION,
  calibrationSemanticRecordBytes,
  decodeCalibrationStorageRecord,
  encodeCalibrationStorageRecord,
  type CalibrationIdentity,
  type WorkspaceCalibration
} from "../../core/calibration/index.js";
import { sha256 } from "../../core/infrastructure/hash.js";

export interface PreparedCalibrationRecord {
  readonly calibration: WorkspaceCalibration;
  readonly recordJson: string;
  readonly recordHash: string;
  readonly recordBytes: number;
  readonly storageBytes: number;
  readonly receiptJson: string;
  readonly receiptHash: string;
  readonly receiptBytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertIdentity(
  value: unknown,
  expected?: CalibrationIdentity
): asserts value is CalibrationIdentity {
  if (
    !isRecord(value) ||
    typeof value.projectId !== "string" || value.projectId.trim() === "" ||
    typeof value.worktreeId !== "string" || value.worktreeId.trim() === "" ||
    typeof value.profileId !== "string" || value.profileId.trim() === "" ||
    (value.schemaVersion !== CALIBRATION_SCHEMA_VERSION &&
      value.schemaVersion !== LEGACY_CALIBRATION_SCHEMA_VERSION)
  ) {
    throw new TypeError("Calibration identity is invalid.");
  }
  if (
    expected !== undefined &&
    (value.projectId !== expected.projectId ||
      value.worktreeId !== expected.worktreeId ||
      value.profileId !== expected.profileId ||
      value.schemaVersion !== expected.schemaVersion)
  ) {
    throw new TypeError("Calibration identity does not match its persistence key.");
  }
}

function assertCalibration(value: unknown): asserts value is WorkspaceCalibration {
  if (!isRecord(value)) throw new TypeError("Calibration record is invalid.");
  assertIdentity(value.identity);
  if (
    typeof value.lifecycleState !== "string" ||
    !isRecord(value.policyVersions) ||
    !Array.isArray(value.technologies) ||
    !Array.isArray(value.capabilities) ||
    !Array.isArray(value.modules) ||
    !Array.isArray(value.membershipEvidence) ||
    !Array.isArray(value.memberships) ||
    (value.eligibility !== undefined && !Array.isArray(value.eligibility)) ||
    (value.eligibilityCounts !== undefined && !isRecord(value.eligibilityCounts)) ||
    (value.moduleQuality !== undefined && !isRecord(value.moduleQuality)) ||
    !isRecord(value.membershipCounts) ||
    !Array.isArray(value.seeds) ||
    !Array.isArray(value.profileRecommendations) ||
    !Array.isArray(value.scopedCompleteness) ||
    !Array.isArray(value.goldenPaths) ||
    !Array.isArray(value.testMappings) ||
    !Array.isArray(value.drift) ||
    !isRecord(value.validationReceipt) ||
    (value.evidenceDigest !== undefined && (typeof value.evidenceDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.evidenceDigest))) ||
    (value.semanticDigest !== undefined && (typeof value.semanticDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.semanticDigest))) ||
    typeof value.truncated !== "boolean"
  ) {
    throw new TypeError("Calibration record shape is invalid.");
  }
  const receipt = value.validationReceipt;
  if (
    !Number.isSafeInteger(receipt.validationSequence) ||
    typeof receipt.validationSequence !== "number" ||
    receipt.validationSequence < 1 ||
    typeof receipt.receiptId !== "string" ||
    typeof receipt.generation !== "string"
  ) {
    throw new TypeError("Calibration validation receipt is invalid.");
  }
  assertIdentity(receipt.calibrationIdentity, value.identity);
  const bounds: readonly (readonly [readonly unknown[], number])[] = [
    [value.technologies, CALIBRATION_LIMITS.technologies],
    [value.capabilities, CALIBRATION_LIMITS.capabilities],
    [value.modules, CALIBRATION_LIMITS.modules],
    [value.membershipEvidence, CALIBRATION_LIMITS.membershipEvidence],
    [value.memberships, CALIBRATION_LIMITS.memberships],
    ...(Array.isArray(value.eligibility)
      ? [[value.eligibility, CALIBRATION_LIMITS.eligibilityProjection] as const]
      : []),
    [value.seeds, CALIBRATION_LIMITS.seeds],
    [value.profileRecommendations, CALIBRATION_LIMITS.profileRecommendations],
    [value.scopedCompleteness, CALIBRATION_LIMITS.scopedCompleteness],
    [value.goldenPaths, CALIBRATION_LIMITS.goldenPaths],
    [value.testMappings, CALIBRATION_LIMITS.testMappings],
    [value.drift, CALIBRATION_LIMITS.driftObservations]
  ];
  if (bounds.some(([items, maximum]) => items.length > maximum)) {
    throw new TypeError("Calibration record exceeds a collection bound.");
  }
}

export function prepareCalibrationRecord(
  calibration: WorkspaceCalibration
): PreparedCalibrationRecord {
  assertCalibration(calibration);
  if (calibration.identity.schemaVersion !== CALIBRATION_SCHEMA_VERSION) {
    throw new TypeError("The calibration writer only publishes the current semantic schema.");
  }
  const recordBytes = calibrationSemanticRecordBytes(calibration);
  const recordJson = encodeCalibrationStorageRecord(calibration);
  const receiptJson = JSON.stringify(calibration.validationReceipt);
  const storageBytes = Buffer.byteLength(recordJson, "utf8");
  const receiptBytes = Buffer.byteLength(receiptJson, "utf8");
  if (
    recordBytes > CALIBRATION_LIMITS.recordBytes ||
    storageBytes > CALIBRATION_LIMITS.recordBytes
  ) {
    throw new TypeError("Calibration record exceeds its byte bound.");
  }
  if (receiptBytes > CALIBRATION_LIMITS.receiptBytes) {
    throw new TypeError("Calibration receipt exceeds its byte bound.");
  }
  return Object.freeze({
    calibration,
    recordJson,
    recordHash: sha256(recordJson),
    recordBytes,
    storageBytes,
    receiptJson,
    receiptHash: sha256(receiptJson),
    receiptBytes
  });
}

export function decodeCalibrationRecord(
  recordJson: string,
  recordHash: string,
  expectedIdentity: CalibrationIdentity
): WorkspaceCalibration {
  if (
    Buffer.byteLength(recordJson, "utf8") > CALIBRATION_LIMITS.recordBytes ||
    sha256(recordJson) !== recordHash
  ) {
    throw new TypeError("Stored calibration record failed its bounded hash contract.");
  }
  const parsed = decodeCalibrationStorageRecord(recordJson);
  assertCalibration(parsed);
  assertIdentity(parsed.identity, expectedIdentity);
  return parsed;
}
