import { stableId } from "../infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  createDatabaseCatalog,
  type DatabaseCatalog,
  type DatabaseCatalogObjectInput,
  type DatabaseJsonValue,
  type DatabaseReplayDiagnostic,
  type DatabaseReplayDiagnosticCode,
  type DatabaseReplayManifest,
  type DatabaseReplayPreflightReceipt
} from "../database/index.js";
import type {
  DatabaseReplayCatalogPublicationPolicy,
  DatabaseReplayCleanupEnvelope,
  DatabaseReplayProviderEnvelope
} from "./ports/database-replay-provider.js";

const CONTROL = /[\u0000-\u001F\u007F]/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const SUSPICIOUS_KEY =
  /^(?:body|connectionString|definition|env|environment|error|errorMessage|expression|log|message|predicate|query|queryText|raw|raw_?sql|source|sql|stack|stderr|stdout|text)$/iu;
const SUSPICIOUS_VALUE =
  /(?:ATLAS_SECRET_CANARY|-----BEGIN [A-Z0-9 ]+-----|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}|(?:api[_-]?key|credential|password|secret|token)\s*[:=]\s*\S+|[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@|(?:SELECT\s+[\s\S]{1,2048}?\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|FUNCTION|PROCEDURE)|ALTER\s+TABLE|DROP\s+TABLE|GRANT\s+[\s\S]{1,1024}?\s+ON)\b)/iu;
const CANONICAL_ISO =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MAX_PROVIDER_DIAGNOSTICS = 64;
const MAX_SNAPSHOT_OBJECTS = 50_000;
const MAX_OBJECT_REFERENCES = 2_000;
const MAX_TOTAL_REFERENCES = 200_000;
const MAX_PROVIDER_NODES = 1_000_000;
const MAX_PROVIDER_DEPTH = 64;
const MAX_PROVIDER_STRING_UNITS = 64 * 1024 * 1024;

const DIAGNOSTIC_CODES = new Set<DatabaseReplayDiagnosticCode>([
  "REPLAY_AUTHORIZATION_REQUIRED", "REPLAY_MANIFEST_INVALID",
  "REPLAY_RUNTIME_UNAVAILABLE", "REPLAY_RUNTIME_IDENTITY_MISMATCH",
  "REPLAY_ISOLATION_UNVERIFIED", "REPLAY_INPUT_CHANGED",
  "REPLAY_PREFLIGHT_REJECTED", "REPLAY_RESOURCE_LIMIT_EXCEEDED",
  "REPLAY_STARTUP_FAILED", "REPLAY_MIGRATION_FAILED",
  "REPLAY_CATALOG_FAILED", "REPLAY_NONDETERMINISTIC",
  "REPLAY_CLEANUP_FAILED", "REPLAY_CANCELLED", "REPLAY_INTERNAL_FAILURE"
]);

export interface ValidatedReplayAttempt {
  readonly diagnostics: readonly DatabaseReplayDiagnostic[];
  readonly engineFingerprint: string;
  readonly providerFingerprint: string;
  readonly sandboxFingerprint: string;
  readonly resourceSetFingerprint: string;
  readonly consensusFingerprint: string;
  readonly normalizedCatalog: DatabaseCatalog;
}

export class ReplayEnvelopeValidationError extends Error {
  constructor(readonly code: DatabaseReplayDiagnosticCode) {
    super(code);
  }
}

function exactObject(
  value: unknown,
  fields: readonly string[]
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !fields.includes(key))) {
    throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
  }
  return record;
}

function boundedText(value: unknown, maximum = 2_048): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximum ||
    value !== value.trim() ||
    CONTROL.test(value)
  ) {
    throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
  }
  return value;
}

function rejectSuspicious(value: unknown): void {
  const pending: Array<{
    readonly value: unknown;
    readonly key?: string;
    readonly depth: number;
  }> = [{ value, depth: 1 }];
  let nodes = 0;
  let stringUnits = 0;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      continue;
    }
    nodes += 1;
    if (
      nodes > MAX_PROVIDER_NODES ||
      current.depth > MAX_PROVIDER_DEPTH ||
      (current.key !== undefined && SUSPICIOUS_KEY.test(current.key))
    ) {
      throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
    }
    if (typeof current.value === "string") {
      stringUnits += current.value.length;
      if (
        stringUnits > MAX_PROVIDER_STRING_UNITS ||
        SUSPICIOUS_VALUE.test(current.value)
      ) {
        throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
      }
    } else if (Array.isArray(current.value)) {
      if (pending.length + current.value.length > MAX_PROVIDER_NODES) {
        throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
      }
      current.value.forEach((entry) => pending.push({
        value: entry,
        depth: current.depth + 1
      }));
    } else if (typeof current.value === "object" && current.value !== null) {
      const entries = Object.entries(current.value);
      if (pending.length + entries.length > MAX_PROVIDER_NODES) {
        throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
      }
      entries.forEach(([key, entry]) => {
        stringUnits += key.length;
        if (stringUnits > MAX_PROVIDER_STRING_UNITS) {
          throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
        }
        pending.push({ value: entry, key, depth: current.depth + 1 });
      });
    }
  }
}

function validateDiagnostics(
  value: unknown
): readonly DatabaseReplayDiagnostic[] {
  if (!Array.isArray(value) || value.length > MAX_PROVIDER_DIAGNOSTICS) {
    throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
  }
  return value.map((entry) => {
    const record = exactObject(entry, ["code", "severity", "subject"]);
    if (
      typeof record.code !== "string" ||
      !DIAGNOSTIC_CODES.has(record.code as DatabaseReplayDiagnosticCode) ||
      (record.severity !== "warning" && record.severity !== "error") ||
      (record.subject !== undefined &&
        !["manifest", "runtime", "input", "migration", "catalog", "cleanup"]
          .includes(String(record.subject)))
    ) {
      throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
    }
    const subject = record.subject as
    DatabaseReplayDiagnostic["subject"] | undefined;
    return {
      code: record.code as DatabaseReplayDiagnosticCode,
      severity: record.severity,
      ...(subject === undefined ? {} : { subject })
    };
  });
}

function preflightSnapshotBounds(envelope: DatabaseReplayProviderEnvelope): void {
  const top = exactObject(envelope, [
    "formatVersion", "attemptId", "attestation", "snapshot", "diagnostics"
  ]);
  const snapshot = exactObject(top.snapshot, ["formatVersion", "payload"]);
  if (snapshot.formatVersion !== 1 || snapshot.payload === undefined) {
    throw new ReplayEnvelopeValidationError("REPLAY_CATALOG_FAILED");
  }
}

function sameCanonical(left: unknown, right: unknown): boolean {
  return canonicalDatabaseJson(left as DatabaseJsonValue) ===
    canonicalDatabaseJson(right as DatabaseJsonValue);
}

function replayEvidence(
  manifest: DatabaseReplayManifest,
  generatedAt: string
) {
  return manifest.workspace.profiles.map((profile) => ({
    kind: "extracted" as const,
    confidence: "confirmed" as const,
    extractorId: manifest.operation.operationId,
    extractorVersion: manifest.operation.operationVersion,
    revision: manifest.workspace.revision,
    profile,
    provenance: "replayed_schema" as const,
    validFrom: generatedAt,
    stale: false
  }));
}

function snapshotObjects(
  envelope: DatabaseReplayProviderEnvelope,
  manifest: DatabaseReplayManifest,
  policy: DatabaseReplayCatalogPublicationPolicy
): readonly DatabaseCatalogObjectInput[] {
  const snapshot = exactObject(envelope.snapshot, ["formatVersion", "payload"]);
  let projected: unknown;
  try {
    projected = policy.project(snapshot.payload as DatabaseJsonValue);
  } catch {
    throw new ReplayEnvelopeValidationError("REPLAY_CATALOG_FAILED");
  }
  if (
    snapshot.formatVersion !== 1 ||
    !Array.isArray(projected) ||
    projected.length > MAX_SNAPSHOT_OBJECTS
  ) {
    throw new ReplayEnvelopeValidationError("REPLAY_CATALOG_FAILED");
  }
  rejectSuspicious(projected);
  const evidence = replayEvidence(manifest, policy.generatedAt);
  let totalReferences = 0;
  return projected.map((entry) => {
    const object = exactObject(entry, [
      "kind", "identity", "attributes", "references"
    ]);
    if (
      !Array.isArray(object.references) ||
      object.references.length > MAX_OBJECT_REFERENCES
    ) {
      throw new ReplayEnvelopeValidationError("REPLAY_CATALOG_FAILED");
    }
    totalReferences += object.references.length;
    if (totalReferences > MAX_TOTAL_REFERENCES) {
      throw new ReplayEnvelopeValidationError("REPLAY_CATALOG_FAILED");
    }
    const references = object.references.map((reference) => {
      const normalized = exactObject(reference, ["relation", "target"]);
      return {
        relation: boundedText(normalized.relation, 512),
        target: normalized.target as DatabaseCatalogObjectInput[
          "references"
        ][number]["target"],
        evidence
      };
    });
    return {
      kind: boundedText(object.kind, 512),
      identity: object.identity as DatabaseCatalogObjectInput["identity"],
      attributes: object.attributes as DatabaseCatalogObjectInput["attributes"],
      references,
      evidence
    };
  });
}

export function validateReplayPublicationPolicy(
  policy: DatabaseReplayCatalogPublicationPolicy,
  manifest: DatabaseReplayManifest
): void {
  if (
    !sameCanonical(policy.adapter, manifest.adapter) ||
    policy.operation.operationId !== manifest.operation.operationId ||
    policy.operation.operationVersion !== manifest.operation.operationVersion
  ) {
    throw new ReplayEnvelopeValidationError("REPLAY_MANIFEST_INVALID");
  }
  const preflightPolicy = exactObject(policy.preflightPolicy, [
    "policyId", "policyVersion"
  ]);
  boundedText(preflightPolicy.policyId, 512);
  boundedText(preflightPolicy.policyVersion, 512);
  if (
    !CANONICAL_ISO.test(policy.generatedAt) ||
    Number.isNaN(Date.parse(policy.generatedAt)) ||
    new Date(policy.generatedAt).toISOString() !== policy.generatedAt ||
    typeof policy.project !== "function"
  ) {
    throw new ReplayEnvelopeValidationError("REPLAY_MANIFEST_INVALID");
  }
}

function consensusProjection(catalog: DatabaseCatalog): DatabaseJsonValue {
  return {
    adapter: catalog.adapter as unknown as DatabaseJsonValue,
    capabilities: catalog.capabilities as unknown as DatabaseJsonValue,
    coverage: catalog.coverage as unknown as DatabaseJsonValue,
    diagnostics: catalog.diagnostics as unknown as DatabaseJsonValue,
    engine: catalog.engine as unknown as DatabaseJsonValue,
    objects: catalog.objects.map((object) => ({
      attributes: object.attributes,
      identity: object.identity as unknown as DatabaseJsonValue,
      kind: object.kind,
      references: object.references.map((reference) => ({
        relation: reference.relation,
        target: reference.target as unknown as DatabaseJsonValue
      }))
    }))
  };
}

export function validateReplayAttemptEnvelope(
  envelope: DatabaseReplayProviderEnvelope,
  attemptId: string,
  manifest: DatabaseReplayManifest,
  preflight: DatabaseReplayPreflightReceipt,
  policy: DatabaseReplayCatalogPublicationPolicy
): ValidatedReplayAttempt {
  validateReplayPublicationPolicy(policy, manifest);
  preflightSnapshotBounds(envelope);
  rejectSuspicious(envelope);
  exactObject(envelope, [
    "formatVersion", "attemptId", "attestation", "snapshot", "diagnostics"
  ]);
  if (envelope.formatVersion !== 1 || envelope.attemptId !== attemptId) {
    throw new ReplayEnvelopeValidationError("REPLAY_INTERNAL_FAILURE");
  }
  const attestation = exactObject(envelope.attestation, [
    "manifestId", "preflightId", "providerId", "providerVersion", "immutableReference",
    "sha256Digest", "engine", "engineFingerprint", "providerFingerprint",
    "sandboxFingerprint", "resourceSetFingerprint", "isolation", "initialState"
  ]);
  if (attestation.preflightId !== preflight.receiptId) {
    throw new ReplayEnvelopeValidationError("REPLAY_PREFLIGHT_REJECTED");
  }
  if (
    attestation.manifestId !== manifest.manifestId ||
    attestation.providerId !== manifest.provider.providerId ||
    attestation.providerVersion !== manifest.provider.providerVersion ||
    attestation.immutableReference !== manifest.runtime.immutableReference ||
    attestation.sha256Digest !== manifest.runtime.sha256Digest ||
    !sameCanonical(attestation.engine, manifest.engine)
  ) {
    throw new ReplayEnvelopeValidationError(
      "REPLAY_RUNTIME_IDENTITY_MISMATCH"
    );
  }
  if (
    typeof attestation.sha256Digest !== "string" ||
    !SHA256.test(attestation.sha256Digest) ||
    attestation.isolation !== "verified" ||
    attestation.initialState !== "clean"
  ) {
    throw new ReplayEnvelopeValidationError("REPLAY_ISOLATION_UNVERIFIED");
  }
  const engineFingerprint = boundedText(attestation.engineFingerprint, 512);
  const providerFingerprint = boundedText(attestation.providerFingerprint, 512);
  const sandboxFingerprint = boundedText(attestation.sandboxFingerprint, 512);
  const resourceSetFingerprint = boundedText(
    attestation.resourceSetFingerprint,
    512
  );
  const objects = snapshotObjects(envelope, manifest, policy);
  const normalizedCatalog = createDatabaseCatalog({
    layer: "source_intent",
    context: manifest.workspace,
    adapter: manifest.adapter,
    engine: {
      version: manifest.engine.version,
      runtimeFingerprint: engineFingerprint
    },
    capabilities: policy.capabilities,
    coverage: policy.coverage,
    diagnostics: policy.diagnostics,
    objects,
    generatedAt: policy.generatedAt
  });
  const diagnostics = validateDiagnostics(envelope.diagnostics);
  if (diagnostics.some((entry) => entry.severity === "error")) {
    throw new ReplayEnvelopeValidationError("REPLAY_CATALOG_FAILED");
  }
  return {
    diagnostics,
    engineFingerprint,
    providerFingerprint,
    sandboxFingerprint,
    resourceSetFingerprint,
    consensusFingerprint: stableId(
      "dbreplayconsensus",
      canonicalDatabaseJson(consensusProjection(normalizedCatalog))
    ),
    normalizedCatalog
  };
}

export function validateReplayCleanup(
  value: DatabaseReplayCleanupEnvelope,
  manifestId: string,
  attemptId: string,
  validAttemptId: boolean,
  attestation?: ValidatedReplayAttempt
): boolean {
  exactObject(value, [
    "formatVersion", "manifestId", "attemptId", "sandboxFingerprint",
    "resourceSetFingerprint", "status", "quiescence", "remainingResources"
  ]);
  const sandbox = boundedText(value.sandboxFingerprint, 512);
  const resources = boundedText(value.resourceSetFingerprint, 512);
  return validAttemptId &&
    attestation !== undefined &&
    value.formatVersion === 1 &&
    value.manifestId === manifestId &&
    value.attemptId === attemptId &&
    value.status === "verified" &&
    value.quiescence === "verified" &&
    value.remainingResources === 0 &&
    sandbox === attestation.sandboxFingerprint &&
    resources === attestation.resourceSetFingerprint;
}

export function replayIdentity(
  manifest: DatabaseReplayManifest,
  preflight: DatabaseReplayPreflightReceipt,
  attempt: ValidatedReplayAttempt
): string {
  return stableId("dbreplay", canonicalDatabaseJson({
    consensusFingerprint: attempt.consensusFingerprint,
    engineFingerprint: attempt.engineFingerprint,
    manifestId: manifest.manifestId,
    preflightId: preflight.receiptId,
    providerFingerprint: attempt.providerFingerprint
  }));
}

export function finalReplayCatalog(
  manifest: DatabaseReplayManifest,
  policy: DatabaseReplayCatalogPublicationPolicy,
  attempt: ValidatedReplayAttempt,
  replayId: string
): DatabaseCatalog {
  return createDatabaseCatalog({
    layer: "replayed",
    context: {
      kind: "replay",
      formatVersion: 1,
      replayId,
      disposable: true,
      manifestId: manifest.manifestId,
      providerFingerprint: attempt.providerFingerprint,
      engineFingerprint: attempt.engineFingerprint,
      verification: "two_clean_runs",
      cleanup: "verified",
      workspace: manifest.workspace
    },
    adapter: manifest.adapter,
    engine: {
      version: manifest.engine.version,
      runtimeFingerprint: attempt.engineFingerprint
    },
    capabilities: attempt.normalizedCatalog.capabilities,
    coverage: attempt.normalizedCatalog.coverage,
    diagnostics: attempt.normalizedCatalog.diagnostics,
    objects: attempt.normalizedCatalog.objects.map((object) => ({
      kind: object.kind,
      identity: object.identity,
      attributes: object.attributes,
      references: object.references.map((reference) => ({
        relation: reference.relation,
        target: reference.target,
        evidence: reference.evidence
      })),
      evidence: object.evidence,
    })),
    generatedAt: policy.generatedAt
  });
}
