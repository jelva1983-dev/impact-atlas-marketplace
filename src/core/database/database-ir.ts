import type {
  Evidence,
  ExtractorStatus,
  SourceLocation
} from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import { normalizeDatabaseCatalogContext } from "./database-context.js";
import { canonicalDatabaseEvidence } from "./database-evidence-order.js";
import { validateDatabaseCatalogMetadata } from "./database-catalog-validation.js";
import { normalizeDatabaseEngine } from "./database-engine.js";
import {
  databaseCatalogContent,
  databaseEngineContent
} from "./database-catalog-content.js";
import { validateDatabaseCatalogLimits } from "./database-catalog-limits.js";

export type DatabaseFamilyId = string;
export type DatabaseDialectId = string;
export type DatabaseAdapterId = string;
export type DatabaseCapabilityId = string;
export type DatabaseObjectKind = string;
export type DatabaseReferenceKind = string;

export type DatabaseCatalogLayer =
  | "source_intent"
  | "replayed"
  | "live"
  | "observed";

export type DatabaseCapabilityStatus =
  | "supported"
  | "partial"
  | "unsupported"
  | "not_applicable"
  | "failed";

export interface DatabaseAdapterIdentity {
  readonly adapterId: DatabaseAdapterId;
  readonly adapterVersion: string;
  readonly family: DatabaseFamilyId;
  readonly dialect: DatabaseDialectId;
  readonly flavor?: string;
}

export interface DatabaseEngineIdentity {
  readonly version: string;
  readonly edition?: string;
  readonly runtimeFingerprint?: string;
}

export interface DatabaseCapability {
  readonly capabilityId: DatabaseCapabilityId;
  readonly status: DatabaseCapabilityStatus;
  readonly reason?: string;
}

export interface DatabaseCoverage {
  readonly subject: string;
  readonly status: ExtractorStatus;
  readonly extractorId: string;
  readonly extractorVersion: string;
  readonly detail?: string;
}

export type DatabaseDiagnosticSeverity = "info" | "warning" | "error";

export interface DatabaseDiagnostic {
  readonly code: string;
  readonly severity: DatabaseDiagnosticSeverity;
  readonly message: string;
  readonly adapterId: DatabaseAdapterId;
  readonly location?: SourceLocation;
}

export interface DatabaseWorkspaceContext {
  readonly kind: "workspace";
  readonly projectId: string;
  readonly revision: string;
  readonly worktreeId: string;
  readonly overlayId: string;
  readonly profiles: readonly string[];
}

export interface DatabaseReplayContext {
  readonly kind: "replay";
  readonly formatVersion: 1;
  readonly replayId: string;
  readonly disposable: true;
  readonly manifestId: string;
  readonly providerFingerprint: string;
  readonly engineFingerprint: string;
  readonly verification: "two_clean_runs";
  readonly cleanup: "verified";
  readonly workspace: DatabaseWorkspaceContext;
}

export interface DatabaseEnvironmentContext {
  readonly kind: "environment";
  readonly environmentId: string;
  readonly endpointFingerprint: string;
  readonly databaseNameFingerprint: string;
  readonly authorization: "explicit_read_only";
  readonly roleFingerprint?: string;
}

export interface DatabaseObservedContext {
  readonly kind: "observation";
  readonly environment: DatabaseEnvironmentContext;
  readonly sourceId: string;
  readonly windowStart: string;
  readonly windowEnd: string;
}

export type DatabaseCatalogContext =
  | DatabaseWorkspaceContext
  | DatabaseReplayContext
  | DatabaseEnvironmentContext
  | DatabaseObservedContext;

export interface DatabaseObjectIdentity {
  readonly namespace: readonly string[];
  readonly name: string;
  readonly signature?: string;
  readonly parentKey?: string;
}

export interface DatabaseObjectSelector {
  readonly family: DatabaseFamilyId;
  readonly dialect: DatabaseDialectId;
  readonly kind: DatabaseObjectKind;
  readonly identity: DatabaseObjectIdentity;
}

export interface DatabaseObjectReferenceInput {
  readonly relation: DatabaseReferenceKind;
  readonly target: DatabaseObjectSelector;
  readonly evidence: readonly Evidence[];
}

export interface DatabaseObjectReference {
  readonly id: string;
  readonly relation: DatabaseReferenceKind;
  readonly targetKey: string;
  readonly target: DatabaseObjectSelector;
  readonly evidence: readonly Evidence[];
}

export interface DatabaseCatalogObjectInput {
  readonly kind: DatabaseObjectKind;
  readonly identity: DatabaseObjectIdentity;
  readonly attributes: Readonly<Record<string, DatabaseJsonValue>>;
  readonly references: readonly DatabaseObjectReferenceInput[];
  readonly evidence: readonly Evidence[];
  readonly dialectDetail?: DatabaseJsonValue;
}

export interface DatabaseCatalogObject {
  readonly id: string;
  readonly identityKey: string;
  readonly kind: DatabaseObjectKind;
  readonly identity: DatabaseObjectIdentity;
  readonly attributes: Readonly<Record<string, DatabaseJsonValue>>;
  readonly references: readonly DatabaseObjectReference[];
  readonly evidence: readonly Evidence[];
  readonly dialectDetail?: DatabaseJsonValue;
}

interface DatabaseCatalogInputBase {
  readonly sourceScopeId?: string;
  readonly adapter: DatabaseAdapterIdentity;
  readonly engine?: DatabaseEngineIdentity;
  readonly capabilities: readonly DatabaseCapability[];
  readonly coverage: readonly DatabaseCoverage[];
  readonly diagnostics: readonly DatabaseDiagnostic[];
  readonly objects: readonly DatabaseCatalogObjectInput[];
  readonly generatedAt: string;
}

export type DatabaseCatalogInput = DatabaseCatalogInputBase & (
  | {
    readonly layer: "source_intent";
    readonly context: DatabaseWorkspaceContext;
  }
  | {
    readonly layer: "replayed";
    readonly context: DatabaseReplayContext;
  }
  | {
    readonly layer: "live";
    readonly context: DatabaseEnvironmentContext;
  }
  | {
    readonly layer: "observed";
    readonly context: DatabaseObservedContext;
  }
);

export interface DatabaseCatalog {
  readonly formatVersion: 1;
  readonly id: string;
  readonly contentId: string;
  readonly layer: DatabaseCatalogLayer;
  readonly sourceScopeId?: string;
  readonly context: DatabaseCatalogContext;
  readonly adapter: DatabaseAdapterIdentity;
  readonly engine?: DatabaseEngineIdentity;
  readonly capabilities: readonly DatabaseCapability[];
  readonly coverage: readonly DatabaseCoverage[];
  readonly diagnostics: readonly DatabaseDiagnostic[];
  readonly objects: readonly DatabaseCatalogObject[];
  readonly generatedAt: string;
}

function requireText(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new TypeError(`${label} must not be empty.`);
  }
}

function normalizeIdentity(
  identity: DatabaseObjectIdentity
): DatabaseObjectIdentity {
  requireText(identity.name, "Database object name");
  identity.namespace.forEach((entry) =>
    requireText(entry, "Database namespace component")
  );
  return {
    namespace: [...identity.namespace],
    name: identity.name,
    ...(identity.signature === undefined
      ? {}
      : { signature: identity.signature }),
    ...(identity.parentKey === undefined
      ? {}
      : { parentKey: identity.parentKey })
  };
}

export function databaseObjectIdentityKey(
  selector: DatabaseObjectSelector
): string {
  return canonicalDatabaseJson({
    dialect: selector.dialect,
    family: selector.family,
    identity: {
      name: selector.identity.name,
      namespace: [...selector.identity.namespace],
      ...(selector.identity.parentKey === undefined
        ? {}
        : { parentKey: selector.identity.parentKey }),
      ...(selector.identity.signature === undefined
        ? {}
        : { signature: selector.identity.signature })
    },
    kind: selector.kind
  });
}

function normalizeEvidence(evidence: readonly Evidence[]): readonly Evidence[] {
  return [...evidence].sort((left, right) =>
    compareCodePoints(
      canonicalDatabaseEvidence(left),
      canonicalDatabaseEvidence(right)
    )
  );
}

function normalizeSelector(
  selector: DatabaseObjectSelector
): DatabaseObjectSelector {
  requireText(selector.family, "Database family");
  requireText(selector.dialect, "Database dialect");
  requireText(selector.kind, "Database object kind");
  return {
    family: selector.family,
    dialect: selector.dialect,
    kind: selector.kind,
    identity: normalizeIdentity(selector.identity)
  };
}

function normalizeReference(
  sourceKey: string,
  reference: DatabaseObjectReferenceInput
): DatabaseObjectReference {
  requireText(reference.relation, "Database reference relation");
  if (reference.evidence.length === 0) {
    throw new TypeError("Database object references require evidence.");
  }
  const target = normalizeSelector(reference.target);
  const targetKey = databaseObjectIdentityKey(target);
  return {
    id: stableId(
      "dbref",
      canonicalDatabaseJson({
        relation: reference.relation,
        sourceKey,
        targetKey
      })
    ),
    relation: reference.relation,
    targetKey,
    target,
    evidence: normalizeEvidence(reference.evidence)
  };
}

function normalizeObject(
  adapter: DatabaseAdapterIdentity,
  object: DatabaseCatalogObjectInput
): DatabaseCatalogObject {
  requireText(object.kind, "Database object kind");
  if (object.evidence.length === 0) {
    throw new TypeError("Database catalog objects require evidence.");
  }
  const identity = normalizeIdentity(object.identity);
  const selector = {
    family: adapter.family,
    dialect: adapter.dialect,
    kind: object.kind,
    identity
  };
  const identityKey = databaseObjectIdentityKey(selector);
  const references = object.references
    .map((reference) => normalizeReference(identityKey, reference))
    .sort((left, right) =>
      compareCodePoints(left.id, right.id)
    );
  rejectDuplicateKeys(references, (reference) => reference.id, "object reference");
  const normalized: DatabaseCatalogObject = {
    id: stableId("dbobject", identityKey),
    identityKey,
    kind: object.kind,
    identity,
    attributes: object.attributes,
    references,
    evidence: normalizeEvidence(object.evidence),
    ...(object.dialectDetail === undefined
      ? {}
      : { dialectDetail: object.dialectDetail })
  };
  canonicalDatabaseJson(normalized.attributes);
  if (normalized.dialectDetail !== undefined) {
    canonicalDatabaseJson(normalized.dialectDetail);
  }
  return normalized;
}

function capabilityKey(capability: DatabaseCapability): string {
  return capability.capabilityId;
}

function normalizeCapabilities(
  capabilities: readonly DatabaseCapability[]
): readonly DatabaseCapability[] {
  const normalized = capabilities.map((capability) => {
    requireText(capability.capabilityId, "Database capability ID");
    if (
      capability.status !== "supported" &&
      (capability.reason === undefined || capability.reason.trim().length === 0)
    ) {
      throw new TypeError(
        `Capability ${capability.capabilityId} requires a reason for status ${capability.status}.`
      );
    }
    return {
      capabilityId: capability.capabilityId,
      status: capability.status,
      ...(capability.reason === undefined ? {} : { reason: capability.reason })
    };
  }).sort((left, right) =>
    compareCodePoints(capabilityKey(left), capabilityKey(right))
  );
  rejectDuplicateKeys(normalized, capabilityKey, "capability");
  return normalized;
}

function rejectDuplicateKeys<T>(
  values: readonly T[],
  key: (value: T) => string,
  label: string
): void {
  for (let index = 1; index < values.length; index += 1) {
    if (key(values[index] as T) === key(values[index - 1] as T)) {
      throw new TypeError(`Duplicate database ${label}: ${key(values[index] as T)}.`);
    }
  }
}

function coverageKey(coverage: DatabaseCoverage): string {
  return [
    coverage.subject,
    coverage.extractorId,
    coverage.extractorVersion
  ].join("\u0000");
}

function diagnosticKey(diagnostic: DatabaseDiagnostic): string {
  return canonicalDatabaseJson({
    adapterId: diagnostic.adapterId,
    code: diagnostic.code,
    location: diagnostic.location?.path ?? null,
    message: diagnostic.message,
    severity: diagnostic.severity
  });
}

function normalizeAdapter(
  adapter: DatabaseAdapterIdentity
): DatabaseAdapterIdentity {
  requireText(adapter.adapterId, "Database adapter ID");
  requireText(adapter.adapterVersion, "Database adapter version");
  requireText(adapter.family, "Database family");
  requireText(adapter.dialect, "Database dialect");
  return {
    adapterId: adapter.adapterId,
    adapterVersion: adapter.adapterVersion,
    family: adapter.family,
    dialect: adapter.dialect,
    ...(adapter.flavor === undefined ? {} : { flavor: adapter.flavor })
  };
}

export function createDatabaseCatalog(
  input: DatabaseCatalogInput
): DatabaseCatalog {
  validateDatabaseCatalogLimits(input);
  validateDatabaseCatalogMetadata(
    input.capabilities,
    input.coverage,
    input.diagnostics,
    input.generatedAt
  );
  const adapter = normalizeAdapter(input.adapter);
  const engine = normalizeDatabaseEngine(input.engine);
  const context = normalizeDatabaseCatalogContext(input.layer, input.context);
  const sourceScopeId = input.sourceScopeId;
  if (sourceScopeId !== undefined && (input.layer !== "source_intent" ||
    typeof sourceScopeId !== "string" || !/^source-scope:[a-f0-9]{64}$/u.test(sourceScopeId))) {
    throw new TypeError("A database source scope must identify a source-intent catalog.");
  }
  if (
    input.layer === "replayed" &&
    context.kind === "replay" &&
    (
      engine?.runtimeFingerprint === undefined ||
      engine.runtimeFingerprint !== context.engineFingerprint
    )
  ) {
    throw new TypeError(
      "Replayed database catalogs require a matching runtime fingerprint."
    );
  }
  const capabilities = normalizeCapabilities(input.capabilities);
  const coverage = [...input.coverage].sort((left, right) =>
    compareCodePoints(coverageKey(left), coverageKey(right))
  );
  const diagnostics = [...input.diagnostics].sort((left, right) =>
    compareCodePoints(diagnosticKey(left), diagnosticKey(right))
  );
  const objects = input.objects
    .map((object) => normalizeObject(adapter, object))
    .sort((left, right) =>
      compareCodePoints(left.identityKey, right.identityKey)
    );
  rejectDuplicateKeys(objects, (object) => object.identityKey, "object identity");
  rejectDuplicateKeys(coverage, coverageKey, "coverage subject");

  const contentId = stableId(
    "dbcontent",
    canonicalDatabaseJson(databaseCatalogContent(adapter, engine, objects))
  );
  const catalogPayload: DatabaseJsonValue = {
    adapter: adapter as unknown as DatabaseJsonValue,
    capabilities: capabilities as unknown as DatabaseJsonValue,
    contentId,
    context: context as unknown as DatabaseJsonValue,
    coverage: coverage as unknown as DatabaseJsonValue,
    diagnostics: diagnostics as unknown as DatabaseJsonValue,
    engine: databaseEngineContent(engine),
    layer: input.layer,
    ...(sourceScopeId === undefined ? {} : { sourceScopeId })
  };
  return freezeDatabaseValue(structuredClone({
    formatVersion: 1,
    id: stableId("dbcatalog", canonicalDatabaseJson(catalogPayload)),
    contentId,
    layer: input.layer,
    ...(sourceScopeId === undefined ? {} : { sourceScopeId }),
    context,
    adapter,
    ...(engine === undefined ? {} : { engine }),
    capabilities,
    coverage,
    diagnostics,
    objects,
    generatedAt: input.generatedAt
  }));
}
