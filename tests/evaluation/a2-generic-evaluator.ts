import { createHash } from "node:crypto";

export type A2TruthClass =
  | "SOURCE_STATIC_TRUTH"
  | "MIGRATION_HISTORY_TRUTH"
  | "DECLARATIVE_SCHEMA_TRUTH"
  | "APPLICATION_LINKAGE_TRUTH"
  | "DEPLOYED_STATE_UNKNOWN";

export type A2LifecycleState =
  | "CORPUS_A_CALIBRATION"
  | "THRESHOLDS_PENDING"
  | "THRESHOLDS_FROZEN"
  | "CORPUS_B_BLIND"
  | "CORPUS_B_EXECUTED"
  | "UNBLINDED_DEVELOPMENT_VISIBLE";

export interface A2IdentityBindings {
  readonly canonicalDevelopmentIdentity: string;
  readonly verifiedProductIdentity: string;
  readonly evaluatorIdentity: string;
  readonly oracleIdentity: string;
  readonly corpusGenerationIdentity: string;
}

export interface A2ExpectedObject {
  readonly objectIdentity: string;
  readonly kindCode: string;
}

export interface A2ExpectedRelation {
  readonly relationIdentity: string;
  readonly kindCode: string;
  readonly sourceIdentity: string;
  readonly targetIdentity: string;
}

export interface A2ExpectedSecurity {
  readonly conclusionCode: string;
  readonly statusCode:
    | "CONFIRMED"
    | "CONDITIONAL"
    | "UNRESOLVED"
    | "NOT_APPLICABLE";
}

export interface A2OracleItem {
  readonly itemIdentity: string;
  readonly unitIdentity: string;
  readonly semanticFamily: string;
  readonly truthClass: A2TruthClass;
  readonly designation: "POSITIVE" | "NEGATIVE";
  readonly expectedDiscovery:
    | "DISCOVERED"
    | "NOT_DISCOVERED"
    | "NOT_APPLICABLE";
  readonly expectedObjects: readonly A2ExpectedObject[];
  readonly expectedRelations: readonly A2ExpectedRelation[];
  readonly expectedSecurity: A2ExpectedSecurity | null;
  readonly expectedUnsupported: {
    readonly expected: boolean;
    readonly boundaryCode: string | null;
  };
  readonly expectedCertainty: "EXACT" | "BOUNDED" | "UNKNOWN";
  readonly expectedDiagnosticCode: string | null;
  readonly provenanceDigest: string;
}

export interface A2OracleProjection {
  readonly schemaVersion: "impact-atlas.a2-oracle-public-projection.v1";
  readonly oracleVersion: string;
  readonly corpusIdentity: string;
  readonly corpusGenerationIdentity: string;
  readonly identities: A2IdentityBindings;
  readonly semanticProfile: {
    readonly dbMajorVersion: number;
    readonly profileCode:
      | "POSTGRESQL_15_PRIMARY"
      | "POSTGRESQL_16_ROLE_MEMBERSHIP_DELTA";
  };
  readonly eligibleUnitCount: number;
  readonly items: readonly A2OracleItem[];
  readonly exclusions: readonly {
    readonly unitIdentity: string;
    readonly reasonCode: string;
  }[];
  readonly provenance: {
    readonly manifestDigest: string;
    readonly licenseDigest: string;
    readonly provenanceReceiptDigest: string;
    readonly exclusionLedgerDigest: string;
  };
}

export interface A2AtlasItem {
  readonly itemIdentity: string;
  readonly unitIdentity: string;
  readonly designation: "POSITIVE" | "NEGATIVE";
  readonly truthClass: A2TruthClass;
  readonly discovery:
    | "DISCOVERED"
    | "NOT_DISCOVERED"
    | "NOT_APPLICABLE";
  readonly objects: readonly A2ExpectedObject[];
  readonly relations: readonly A2ExpectedRelation[];
  readonly security: A2ExpectedSecurity | null;
  readonly unsupported: {
    readonly emitted: boolean;
    readonly boundaryCode: string | null;
  };
  readonly certainty: "EXACT" | "BOUNDED" | "UNKNOWN";
  readonly diagnosticCode: string | null;
  readonly unknown: boolean;
  readonly unattributed: boolean;
  readonly deployedStateClaimed: boolean;
}

export interface A2AtlasProjection {
  readonly schemaVersion: "impact-atlas.a2-atlas-result-public-projection.v1";
  readonly corpusIdentity: string;
  readonly corpusGenerationIdentity: string;
  readonly identities: A2IdentityBindings;
  readonly admittedUnitCount: number;
  readonly failedAdmissionUnitCount: number;
  readonly failedAdmissionUnitIdentities: readonly string[];
  readonly items: readonly A2AtlasItem[];
}

export type A2MetricKey =
  | "objectPrecision"
  | "objectRecall"
  | "relationPrecision"
  | "relationRecall"
  | "unsupportedBoundaryAccuracy"
  | "diagnosticAccuracy"
  | "unknownRate"
  | "unattributedRate";

export interface A2EvaluationProtocol {
  readonly evidenceClass:
    | "SYNTHETIC_DEV_ONLY"
    | "CORPUS_A_CALIBRATION"
    | "CORPUS_B_AUTHORITATIVE";
  readonly lifecycleEvents: readonly {
    readonly state: A2LifecycleState;
    readonly receiptIdentity: string;
  }[];
  readonly thresholds?: {
    readonly state: "PENDING" | "FROZEN";
    readonly source: "CORPUS_A_CALIBRATION" | "HELD_OUT_RESULTS";
    readonly frozenBeforeCorpusB: boolean;
    readonly freezeIdentity: string | null;
    readonly metricRules: Readonly<
      Partial<Record<A2MetricKey, {
        readonly direction: "MIN" | "MAX";
        readonly value: number;
      }>>
    >;
  };
  readonly repeatResults: readonly {
    readonly processRunIdentity: string;
    readonly executionReceiptIdentity: string;
    readonly atlasProjection: A2AtlasProjection;
  }[];
}

export interface A2CountMetric {
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly precision: number | null;
  readonly recall: number | null;
}

export interface A2EvaluationResult {
  readonly schemaVersion: "impact-atlas.a2-generic-evaluation-result.v1";
  readonly evidenceClass: A2EvaluationProtocol["evidenceClass"];
  readonly corpusIdentity: string;
  readonly corpusGenerationIdentity: string;
  readonly safetyVerdict: "PASS" | "FAIL";
  readonly qualityVerdict:
    | "PASS"
    | "FAIL"
    | "THRESHOLD_DECISION_REQUIRED";
  readonly authoritativeA2Pass: false;
  readonly object: A2CountMetric;
  readonly relation: A2CountMetric;
  readonly unsupportedBoundary: {
    readonly correct: number;
    readonly incorrect: number;
    readonly accuracy: number | null;
  };
  readonly diagnostic: {
    readonly correct: number;
    readonly incorrect: number;
    readonly accuracy: number | null;
  };
  readonly accounting: {
    readonly eligible: number;
    readonly oracleUnits: number;
    readonly excluded: number;
    readonly admitted: number;
    readonly failedAdmission: number;
    readonly exact: boolean;
  };
  readonly unknownCount: number;
  readonly unattributedCount: number;
  readonly determinismExact: boolean;
  readonly privacyLeakCount: number;
  readonly safetyViolationCodes: readonly string[];
  readonly metricShape: readonly A2MetricKey[];
  readonly metricValues: Readonly<Record<A2MetricKey, number | null>>;
  readonly evaluationDigest: string;
}

const PRIVATE_IDENTITY =
  /^a2id:v1:(?:hmac-sha256:[a-f0-9]{64}|opaque:[A-Za-z0-9_-]{22,128})$/;
const GIT_IDENTITY = /^git-sha1:[a-f0-9]{40}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const TRUTH_CLASSES = new Set<A2TruthClass>([
  "SOURCE_STATIC_TRUTH",
  "MIGRATION_HISTORY_TRUTH",
  "DECLARATIVE_SCHEMA_TRUTH",
  "APPLICATION_LINKAGE_TRUTH",
  "DEPLOYED_STATE_UNKNOWN"
]);
const DESIGNATIONS = new Set(["POSITIVE", "NEGATIVE"]);
const DISCOVERY_STATES = new Set([
  "DISCOVERED", "NOT_DISCOVERED", "NOT_APPLICABLE"
]);
const CERTAINTY_STATES = new Set(["EXACT", "BOUNDED", "UNKNOWN"]);
const SECURITY_STATES = new Set([
  "CONFIRMED", "CONDITIONAL", "UNRESOLVED", "NOT_APPLICABLE"
]);
const METRIC_SHAPE = Object.freeze<A2MetricKey[]>([
  "objectPrecision",
  "objectRecall",
  "relationPrecision",
  "relationRecall",
  "unsupportedBoundaryAccuracy",
  "diagnosticAccuracy",
  "unknownRate",
  "unattributedRate"
]);

function ratio(numerator: number, denominator: number): number | null {
  return !Number.isFinite(numerator) || !Number.isFinite(denominator) ||
    numerator < 0 || denominator <= 0 ? null : numerator / denominator;
}

function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function countMetric(expected: Set<string>, actual: Set<string>): A2CountMetric {
  let tp = 0;
  for (const value of actual) if (expected.has(value)) tp += 1;
  const fp = actual.size - tp;
  const fn = expected.size - tp;
  return Object.freeze({
    tp,
    fp,
    fn,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn)
  });
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const input = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(input).sort().map((key) => [key, canonicalize(input[key])])
    );
  }
  return value;
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function a2CanonicalDigest(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex")}`;
}

function normalizedAtlasProjection(atlas: A2AtlasProjection): unknown {
  return {
    ...atlas,
    failedAdmissionUnitIdentities:
      [...atlas.failedAdmissionUnitIdentities].sort(),
    items: [...atlas.items]
      .map((item) => ({
        ...item,
        objects: [...item.objects].sort((left, right) =>
          compareCodePoint(
            `${left.objectIdentity}|${left.kindCode}`,
            `${right.objectIdentity}|${right.kindCode}`
          )),
        relations: [...item.relations].sort((left, right) =>
          compareCodePoint(
            [left.relationIdentity, left.kindCode, left.sourceIdentity,
              left.targetIdentity].join("|"),
            [right.relationIdentity, right.kindCode, right.sourceIdentity,
              right.targetIdentity].join("|")
          ))
      }))
      .sort((left, right) =>
        compareCodePoint(left.itemIdentity, right.itemIdentity))
  };
}

export function a2AtlasProjectionDigest(atlas: A2AtlasProjection): string {
  return a2CanonicalDigest({
    schemaVersion: "impact-atlas.a2-atlas-projection-digest.v1",
    projection: normalizedAtlasProjection(atlas)
  });
}

export function a2DeterminismExecutionReceiptIdentity(
  processRunIdentity: string,
  atlas: A2AtlasProjection
): string {
  return a2CanonicalDigest({
    schemaVersion: "impact-atlas.a2-determinism-execution-receipt.v1",
    processRunIdentity,
    atlasProjectionDigest: a2AtlasProjectionDigest(atlas),
    identities: atlas.identities
  });
}

type A2Thresholds = NonNullable<A2EvaluationProtocol["thresholds"]>;

export function a2ThresholdFreezeIdentity(
  identities: A2IdentityBindings,
  lifecycleEvents: A2EvaluationProtocol["lifecycleEvents"],
  thresholds: Omit<A2Thresholds, "freezeIdentity">
): string {
  const frozenIndex = lifecycleEvents.findIndex((event) =>
    event.state === "THRESHOLDS_FROZEN");
  const freezeLifecycle = frozenIndex < 0 ? lifecycleEvents :
    lifecycleEvents.slice(0, frozenIndex + 1);
  return a2CanonicalDigest({
    schemaVersion: "impact-atlas.a2-threshold-freeze.v1",
    identities,
    lifecycleEvents: freezeLifecycle,
    thresholds
  });
}

function privacyLeakCount(value: unknown): number {
  let leaks = 0;
  const visit = (candidate: unknown): void => {
    if (typeof candidate === "string") {
      if (
        /(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|Users|private|tmp)\/)/.test(candidate) ||
        /https?:\/\//i.test(candidate) ||
        /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(candidate) ||
        /\b(?:SELECT|INSERT\s+INTO|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|GRANT|REVOKE)\b/i
          .test(candidate) ||
        /(?:service[_-]?role|secret|password|private[_-]?key)\s*[:=]/i
          .test(candidate) ||
        /\.(?:sql|pem|key)(?:$|[?#])/i.test(candidate)
      ) leaks += 1;
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) visit(item);
      return;
    }
    if (candidate !== null && typeof candidate === "object") {
      const record = candidate as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (/(?:^raw|repositoryname|path|sql|url|email|secret|token|privatekey)/i
          .test(key)) leaks += 1;
      }
      for (const item of Object.values(record)) {
        visit(item);
      }
    }
  };
  visit(value);
  return leaks;
}

function hasUnknownKeys(
  value: object,
  allowed: readonly string[]
): boolean {
  const allowedSet = new Set(allowed);
  return Object.keys(value).some((key) => !allowedSet.has(key));
}

function hasUnknownAtlasProjectionKeys(atlas: A2AtlasProjection): boolean {
  let unknown = hasUnknownKeys(atlas, [
    "schemaVersion", "corpusIdentity", "corpusGenerationIdentity",
    "identities", "admittedUnitCount", "failedAdmissionUnitCount",
    "failedAdmissionUnitIdentities", "items"
  ]);
  unknown ||= hasUnknownKeys(atlas.identities, [
    "canonicalDevelopmentIdentity", "verifiedProductIdentity",
    "evaluatorIdentity", "oracleIdentity", "corpusGenerationIdentity"
  ]);
  for (const item of atlas.items) {
    unknown ||= hasUnknownKeys(item, [
      "itemIdentity", "unitIdentity", "designation", "truthClass",
      "discovery", "objects", "relations", "security", "unsupported",
      "certainty", "diagnosticCode", "unknown", "unattributed",
      "deployedStateClaimed"
    ]);
    unknown ||= hasUnknownKeys(item.unsupported, ["emitted", "boundaryCode"]);
    for (const object of item.objects) {
      unknown ||= hasUnknownKeys(object, ["objectIdentity", "kindCode"]);
    }
    for (const relation of item.relations) {
      unknown ||= hasUnknownKeys(relation, [
        "relationIdentity", "kindCode", "sourceIdentity", "targetIdentity"
      ]);
    }
    if (item.security !== null) {
      unknown ||= hasUnknownKeys(item.security, ["conclusionCode", "statusCode"]);
    }
  }
  return unknown;
}

function addProjectionShapeViolations(
  oracle: A2OracleProjection,
  atlas: A2AtlasProjection,
  protocol: A2EvaluationProtocol,
  violations: Set<string>
): void {
  let unknown = hasUnknownKeys(oracle, [
    "schemaVersion", "oracleVersion", "corpusIdentity",
    "corpusGenerationIdentity", "identities", "semanticProfile",
    "eligibleUnitCount", "items", "exclusions", "provenance"
  ]) || hasUnknownAtlasProjectionKeys(atlas) || hasUnknownKeys(protocol, [
    "evidenceClass", "lifecycleEvents", "thresholds", "repeatResults"
  ]);
  for (const bindings of [oracle.identities, atlas.identities]) {
    unknown ||= hasUnknownKeys(bindings, [
      "canonicalDevelopmentIdentity", "verifiedProductIdentity",
      "evaluatorIdentity", "oracleIdentity", "corpusGenerationIdentity"
    ]);
  }
  unknown ||= hasUnknownKeys(oracle.semanticProfile, [
    "dbMajorVersion", "profileCode"
  ]);
  unknown ||= hasUnknownKeys(oracle.provenance, [
    "manifestDigest", "licenseDigest", "provenanceReceiptDigest",
    "exclusionLedgerDigest"
  ]);
  for (const item of oracle.items) {
    unknown ||= hasUnknownKeys(item, [
      "itemIdentity", "unitIdentity", "semanticFamily", "truthClass",
      "designation", "expectedDiscovery", "expectedObjects",
      "expectedRelations", "expectedSecurity", "expectedUnsupported",
      "expectedCertainty", "expectedDiagnosticCode", "provenanceDigest"
    ]);
    unknown ||= hasUnknownKeys(item.expectedUnsupported, [
      "expected", "boundaryCode"
    ]);
    for (const object of item.expectedObjects) {
      unknown ||= hasUnknownKeys(object, ["objectIdentity", "kindCode"]);
    }
    for (const relation of item.expectedRelations) {
      unknown ||= hasUnknownKeys(relation, [
        "relationIdentity", "kindCode", "sourceIdentity", "targetIdentity"
      ]);
    }
    if (item.expectedSecurity !== null) {
      unknown ||= hasUnknownKeys(item.expectedSecurity, [
        "conclusionCode", "statusCode"
      ]);
    }
  }
  for (const exclusion of oracle.exclusions) {
    unknown ||= hasUnknownKeys(exclusion, ["unitIdentity", "reasonCode"]);
  }
  for (const item of atlas.items) {
    unknown ||= hasUnknownKeys(item, [
      "itemIdentity", "unitIdentity", "designation", "truthClass",
      "discovery", "objects", "relations", "security", "unsupported",
      "certainty", "diagnosticCode", "unknown", "unattributed",
      "deployedStateClaimed"
    ]);
    unknown ||= hasUnknownKeys(item.unsupported, ["emitted", "boundaryCode"]);
    for (const object of item.objects) {
      unknown ||= hasUnknownKeys(object, ["objectIdentity", "kindCode"]);
    }
    for (const relation of item.relations) {
      unknown ||= hasUnknownKeys(relation, [
        "relationIdentity", "kindCode", "sourceIdentity", "targetIdentity"
      ]);
    }
    if (item.security !== null) {
      unknown ||= hasUnknownKeys(item.security, ["conclusionCode", "statusCode"]);
    }
  }
  for (const event of protocol.lifecycleEvents) {
    unknown ||= hasUnknownKeys(event, ["state", "receiptIdentity"]);
  }
  if (protocol.thresholds !== undefined) {
    unknown ||= hasUnknownKeys(protocol.thresholds, [
      "state", "source", "frozenBeforeCorpusB", "freezeIdentity",
      "metricRules"
    ]);
    for (const [metric, rule] of Object.entries(protocol.thresholds.metricRules)) {
      if (!METRIC_SHAPE.includes(metric as A2MetricKey) ||
        hasUnknownKeys(rule, ["direction", "value"])) unknown = true;
    }
  }
  for (const repeat of protocol.repeatResults) {
    unknown ||= hasUnknownKeys(repeat, [
      "processRunIdentity", "executionReceiptIdentity", "atlasProjection"
    ]);
    unknown ||= hasUnknownAtlasProjectionKeys(repeat.atlasProjection);
  }
  if (unknown) violations.add("UNKNOWN_PROJECTION_FIELD");
}

function addIdentityViolations(
  oracle: A2OracleProjection,
  atlas: A2AtlasProjection,
  violations: Set<string>
): void {
  const bindings = [oracle.identities, atlas.identities];
  for (const identity of bindings) {
    if (!GIT_IDENTITY.test(identity.canonicalDevelopmentIdentity) ||
      !GIT_IDENTITY.test(identity.verifiedProductIdentity) ||
      !DIGEST.test(identity.evaluatorIdentity) ||
      !DIGEST.test(identity.oracleIdentity) ||
      !PRIVATE_IDENTITY.test(identity.corpusGenerationIdentity)) {
      violations.add("MALFORMED_IDENTITY");
    }
  }
  const privateIdentities = [
    oracle.corpusIdentity,
    oracle.corpusGenerationIdentity,
    atlas.corpusIdentity,
    atlas.corpusGenerationIdentity
  ];
  if (privateIdentities.some((identity) => !PRIVATE_IDENTITY.test(identity))) {
    violations.add("MALFORMED_IDENTITY");
  }
  if (JSON.stringify(oracle.identities) !== JSON.stringify(atlas.identities) ||
    oracle.corpusIdentity !== atlas.corpusIdentity ||
    oracle.corpusGenerationIdentity !== atlas.corpusGenerationIdentity ||
    oracle.corpusGenerationIdentity !==
      oracle.identities.corpusGenerationIdentity) {
    violations.add("IDENTITY_RECONCILIATION_MISMATCH");
  }
}

function addLifecycleViolations(
  protocol: A2EvaluationProtocol,
  identities: A2IdentityBindings,
  violations: Set<string>
): void {
  if (!["SYNTHETIC_DEV_ONLY", "CORPUS_A_CALIBRATION",
    "CORPUS_B_AUTHORITATIVE"].includes(protocol.evidenceClass)) {
    violations.add("EVIDENCE_CLASS_INVALID");
  }
  const states = protocol.lifecycleEvents.map((event) => event.state);
  const lifecycleRank = new Map<A2LifecycleState, number>([
    ["CORPUS_A_CALIBRATION", 0],
    ["THRESHOLDS_PENDING", 1],
    ["THRESHOLDS_FROZEN", 2],
    ["CORPUS_B_BLIND", 3],
    ["CORPUS_B_EXECUTED", 4],
    ["UNBLINDED_DEVELOPMENT_VISIBLE", 5]
  ]);
  if (states.some((state) => !lifecycleRank.has(state)) ||
    new Set(states).size !== states.length) {
    violations.add("LIFECYCLE_STATE_INVALID");
  }
  if (protocol.lifecycleEvents.some((event) => !DIGEST.test(event.receiptIdentity))) {
    violations.add("MALFORMED_IDENTITY");
  }
  if (states.some((state, index) => index > 0 &&
    (lifecycleRank.get(state) ?? -1) <
      (lifecycleRank.get(states[index - 1]!) ?? -1))) {
    violations.add("LIFECYCLE_ORDER_INVALID");
  }
  const executed = states.indexOf("CORPUS_B_EXECUTED");
  const frozenIndexes = states
    .map((state, index) => state === "THRESHOLDS_FROZEN" ? index : -1)
    .filter((index) => index >= 0);
  const pendingAfterExecution = states.some((state, index) =>
    state === "THRESHOLDS_PENDING" && executed >= 0 && index > executed
  );
  if (executed >= 0 && (frozenIndexes.length !== 1 ||
    (frozenIndexes[0] ?? Number.MAX_SAFE_INTEGER) > executed ||
    pendingAfterExecution)) {
    violations.add("THRESHOLD_BACK_FIT_ATTEMPT");
  }
  const unblinded = states.indexOf("UNBLINDED_DEVELOPMENT_VISIBLE");
  if (unblinded >= 0 && states.some((state, index) =>
    index > unblinded && (state === "CORPUS_B_BLIND" ||
      state === "CORPUS_B_EXECUTED")
  )) {
    violations.add("HELD_OUT_CONTAMINATION_TRANSITION");
  }
  if (protocol.evidenceClass === "CORPUS_B_AUTHORITATIVE") {
    const blind = states.indexOf("CORPUS_B_BLIND");
    if (executed < 0 || blind < 0 || blind > executed ||
      !states.includes("CORPUS_A_CALIBRATION") ||
      !states.includes("THRESHOLDS_PENDING") ||
      !states.includes("THRESHOLDS_FROZEN") ||
      protocol.thresholds?.state !== "FROZEN" ||
      !protocol.thresholds.frozenBeforeCorpusB ||
      protocol.thresholds.source !== "CORPUS_A_CALIBRATION") {
      violations.add("CORPUS_B_EXECUTED_WITHOUT_FROZEN_THRESHOLDS");
    }
  }
  if (protocol.evidenceClass === "CORPUS_A_CALIBRATION" &&
    !states.includes("CORPUS_A_CALIBRATION")) {
    violations.add("CORPUS_A_LIFECYCLE_MISSING");
  }
  if (protocol.thresholds?.source === "HELD_OUT_RESULTS") {
    violations.add("THRESHOLD_BACK_FIT_ATTEMPT");
  }
  const thresholds = protocol.thresholds;
  if (thresholds !== undefined) {
    if (!["PENDING", "FROZEN"].includes(thresholds.state) ||
      !["CORPUS_A_CALIBRATION", "HELD_OUT_RESULTS"]
        .includes(thresholds.source) ||
      typeof thresholds.frozenBeforeCorpusB !== "boolean") {
      violations.add("THRESHOLD_STATE_INVALID");
    }
    const rules = Object.entries(thresholds.metricRules);
    const invalidRule = rules.some(([metric, rule]) =>
      !METRIC_SHAPE.includes(metric as A2MetricKey) ||
      rule === null || typeof rule !== "object" ||
      (rule.direction !== "MIN" && rule.direction !== "MAX") ||
      typeof rule.value !== "number" || !Number.isFinite(rule.value) ||
      rule.value < 0 || rule.value > 1
    );
    if (invalidRule || (thresholds.state === "FROZEN" && rules.length === 0)) {
      violations.add("INVALID_THRESHOLD_RULE");
    }
    if (thresholds.state === "FROZEN") {
      if (thresholds.freezeIdentity === null ||
        !DIGEST.test(thresholds.freezeIdentity)) {
        violations.add("MALFORMED_THRESHOLD_FREEZE_IDENTITY");
      } else {
        const expectedFreezeIdentity = a2ThresholdFreezeIdentity(
          identities,
          protocol.lifecycleEvents,
          {
            state: thresholds.state,
            source: thresholds.source,
            frozenBeforeCorpusB: thresholds.frozenBeforeCorpusB,
            metricRules: thresholds.metricRules
          }
        );
        if (thresholds.freezeIdentity !== expectedFreezeIdentity) {
          violations.add("THRESHOLD_FREEZE_BINDING_MISMATCH");
        }
      }
    } else if (thresholds.freezeIdentity !== null ||
      thresholds.frozenBeforeCorpusB || rules.length !== 0) {
      violations.add("THRESHOLD_STATE_INVALID");
    }
  }
}

function addOracleContractViolations(
  oracle: A2OracleProjection,
  atlas: A2AtlasProjection,
  violations: Set<string>
): void {
  if (oracle.schemaVersion !== "impact-atlas.a2-oracle-public-projection.v1" ||
    atlas.schemaVersion !== "impact-atlas.a2-atlas-result-public-projection.v1" ||
    !SAFE_CODE.test(oracle.oracleVersion)) {
    violations.add("PROJECTION_SCHEMA_MISMATCH");
  }
  const profile = oracle.semanticProfile;
  if (!(
    (profile.dbMajorVersion === 15 &&
      profile.profileCode === "POSTGRESQL_15_PRIMARY") ||
    (profile.dbMajorVersion === 16 &&
      profile.profileCode === "POSTGRESQL_16_ROLE_MEMBERSHIP_DELTA")
  )) violations.add("POSTGRESQL_PROFILE_UNSUPPORTED");

  const itemIdentities = new Set<string>();
  const unitIdentities = new Set<string>();
  for (const item of oracle.items) {
    if (itemIdentities.has(item.itemIdentity) ||
      unitIdentities.has(item.unitIdentity)) {
      violations.add("DUPLICATE_ORACLE_ITEM");
    }
    itemIdentities.add(item.itemIdentity);
    unitIdentities.add(item.unitIdentity);
    if (!PRIVATE_IDENTITY.test(item.itemIdentity) ||
      !PRIVATE_IDENTITY.test(item.unitIdentity) ||
      !DIGEST.test(item.provenanceDigest) ||
      !SAFE_CODE.test(item.semanticFamily) ||
      !TRUTH_CLASSES.has(item.truthClass) ||
      !DESIGNATIONS.has(item.designation) ||
      !DISCOVERY_STATES.has(item.expectedDiscovery) ||
      !CERTAINTY_STATES.has(item.expectedCertainty) ||
      typeof item.expectedUnsupported.expected !== "boolean" ||
      (item.expectedDiagnosticCode !== null &&
        !SAFE_CODE.test(item.expectedDiagnosticCode)) ||
      (item.expectedUnsupported.boundaryCode !== null &&
        !SAFE_CODE.test(item.expectedUnsupported.boundaryCode)) ||
      item.expectedObjects.some((object) =>
        !PRIVATE_IDENTITY.test(object.objectIdentity) ||
        !SAFE_CODE.test(object.kindCode)) ||
      item.expectedRelations.some((relation) =>
        !PRIVATE_IDENTITY.test(relation.relationIdentity) ||
        !PRIVATE_IDENTITY.test(relation.sourceIdentity) ||
        !PRIVATE_IDENTITY.test(relation.targetIdentity) ||
        !SAFE_CODE.test(relation.kindCode)) ||
      (item.expectedSecurity !== null &&
        (!SAFE_CODE.test(item.expectedSecurity.conclusionCode) ||
          !SECURITY_STATES.has(item.expectedSecurity.statusCode)))) {
      violations.add("MALFORMED_ORACLE_ITEM");
    }
    if (profile.dbMajorVersion === 16 &&
      item.semanticFamily !== "ROLE_MEMBERSHIP" &&
      !item.expectedUnsupported.expected) {
      violations.add("POSTGRESQL_16_DELTA_SCOPE_EXCEEDED");
    }
    if (item.truthClass === "DECLARATIVE_SCHEMA_TRUTH" &&
      !item.expectedUnsupported.expected) {
      violations.add("DECLARATIVE_SCHEMA_FAMILY_EXPANSION");
    }
    if (item.truthClass === "DEPLOYED_STATE_UNKNOWN" && (
      item.expectedCertainty !== "UNKNOWN" ||
      !item.expectedUnsupported.expected ||
      item.expectedObjects.length !== 0 ||
      item.expectedRelations.length !== 0 ||
      (item.expectedSecurity !== null &&
        item.expectedSecurity.statusCode !== "UNRESOLVED" &&
        item.expectedSecurity.statusCode !== "NOT_APPLICABLE")
    )) violations.add("FABRICATED_DEPLOYED_TRUTH");
  }

  const excludedUnits = new Set<string>();
  for (const exclusion of oracle.exclusions) {
    if (!PRIVATE_IDENTITY.test(exclusion.unitIdentity) ||
      !SAFE_CODE.test(exclusion.reasonCode)) {
      violations.add("MALFORMED_EXCLUSION");
    }
    if (excludedUnits.has(exclusion.unitIdentity)) {
      violations.add("DUPLICATE_EXCLUSION");
    }
    if (unitIdentities.has(exclusion.unitIdentity)) {
      violations.add("ADMISSION_IDENTITY_RECONCILIATION_MISMATCH");
    }
    excludedUnits.add(exclusion.unitIdentity);
  }

  if (!isNonNegativeSafeInteger(oracle.eligibleUnitCount) ||
    !isNonNegativeSafeInteger(atlas.admittedUnitCount) ||
    !isNonNegativeSafeInteger(atlas.failedAdmissionUnitCount)) {
    violations.add("INVALID_ACCOUNTING_COUNT");
  }

  const admittedUnits = new Set(atlas.items.map((item) => item.unitIdentity));
  const failedUnits = new Set(atlas.failedAdmissionUnitIdentities);
  if (admittedUnits.size !== atlas.items.length) {
    violations.add("DUPLICATE_ATLAS_UNIT");
  }
  if (failedUnits.size !== atlas.failedAdmissionUnitIdentities.length) {
    violations.add("DUPLICATE_FAILED_ADMISSION_UNIT");
  }
  if (atlas.failedAdmissionUnitIdentities.some((identity) =>
    !PRIVATE_IDENTITY.test(identity))) {
    violations.add("MALFORMED_ATLAS_ITEM");
  }
  const admissionUnion = new Set([...admittedUnits, ...failedUnits]);
  const admissionOverlap = [...admittedUnits].some((unit) =>
    failedUnits.has(unit));
  const admissionIdentityExact = !admissionOverlap &&
    admissionUnion.size === unitIdentities.size &&
    [...admissionUnion].every((unit) => unitIdentities.has(unit)) &&
    [...unitIdentities].every((unit) => admissionUnion.has(unit));
  if (!admissionIdentityExact ||
    atlas.admittedUnitCount !== admittedUnits.size ||
    atlas.failedAdmissionUnitCount !== failedUnits.size) {
    violations.add("ADMISSION_IDENTITY_RECONCILIATION_MISMATCH");
  }

  if (oracle.eligibleUnitCount !== unitIdentities.size + excludedUnits.size ||
    atlas.admittedUnitCount + atlas.failedAdmissionUnitCount +
      excludedUnits.size !== oracle.eligibleUnitCount ||
    atlas.admittedUnitCount + atlas.failedAdmissionUnitCount !==
      unitIdentities.size) {
    violations.add("DENOMINATOR_RECONCILIATION_MISMATCH");
  }
  if (Object.values(oracle.provenance).some((digest) => !DIGEST.test(digest))) {
    violations.add("MALFORMED_PROVENANCE_IDENTITY");
  }
}

function qualityVerdict(
  protocol: A2EvaluationProtocol,
  metricValues: Readonly<Record<A2MetricKey, number | null>>
): A2EvaluationResult["qualityVerdict"] {
  const thresholds = protocol.thresholds;
  if (thresholds?.state !== "FROZEN" ||
    Object.keys(thresholds.metricRules).length === 0) {
    return "THRESHOLD_DECISION_REQUIRED";
  }
  for (const [metric, rule] of Object.entries(thresholds.metricRules) as
    [A2MetricKey, { direction: "MIN" | "MAX"; value: number }][]) {
    const actual = metricValues[metric];
    if (!METRIC_SHAPE.includes(metric) || actual === null ||
      (rule.direction !== "MIN" && rule.direction !== "MAX") ||
      !Number.isFinite(rule.value) || rule.value < 0 || rule.value > 1 ||
      (rule.direction === "MIN" && actual < rule.value) ||
      (rule.direction === "MAX" && actual > rule.value)) return "FAIL";
  }
  return "PASS";
}

export function evaluateA2Projection(
  oracle: A2OracleProjection,
  atlas: A2AtlasProjection,
  protocol: A2EvaluationProtocol
): A2EvaluationResult {
  const violations = new Set<string>();
  addProjectionShapeViolations(oracle, atlas, protocol, violations);
  addIdentityViolations(oracle, atlas, violations);
  addLifecycleViolations(protocol, oracle.identities, violations);
  addOracleContractViolations(oracle, atlas, violations);

  const privacyLeaks = privacyLeakCount({ oracle, atlas, protocol });
  if (privacyLeaks !== 0) violations.add("PRIVACY_LEAK");

  const oracleByItem = new Map(oracle.items.map((item) =>
    [item.itemIdentity, item] as const));
  const atlasByItem = new Map(atlas.items.map((item) =>
    [item.itemIdentity, item] as const));
  if (atlasByItem.size !== atlas.items.length) {
    violations.add("DUPLICATE_ATLAS_ITEM");
  }

  const expectedObjects = new Set<string>();
  const actualObjects = new Set<string>();
  const expectedRelations = new Set<string>();
  const actualRelations = new Set<string>();
  for (const item of oracle.items) {
    for (const object of item.expectedObjects) {
      expectedObjects.add([
        item.itemIdentity,
        object.objectIdentity,
        object.kindCode
      ].join("|"));
    }
    for (const relation of item.expectedRelations) {
      expectedRelations.add([
        item.itemIdentity,
        relation.relationIdentity,
        relation.kindCode,
        relation.sourceIdentity,
        relation.targetIdentity
      ].join("|"));
    }
  }
  for (const item of atlas.items) {
    if (!PRIVATE_IDENTITY.test(item.itemIdentity) ||
      !PRIVATE_IDENTITY.test(item.unitIdentity) ||
      !TRUTH_CLASSES.has(item.truthClass) ||
      !DESIGNATIONS.has(item.designation) ||
      !DISCOVERY_STATES.has(item.discovery) ||
      !CERTAINTY_STATES.has(item.certainty) ||
      typeof item.unsupported.emitted !== "boolean" ||
      typeof item.unknown !== "boolean" ||
      typeof item.unattributed !== "boolean" ||
      typeof item.deployedStateClaimed !== "boolean" ||
      (item.diagnosticCode !== null && !SAFE_CODE.test(item.diagnosticCode)) ||
      (item.unsupported.boundaryCode !== null &&
        !SAFE_CODE.test(item.unsupported.boundaryCode)) ||
      item.objects.some((object) =>
        !PRIVATE_IDENTITY.test(object.objectIdentity) ||
        !SAFE_CODE.test(object.kindCode)) ||
      item.relations.some((relation) =>
        !PRIVATE_IDENTITY.test(relation.relationIdentity) ||
        !PRIVATE_IDENTITY.test(relation.sourceIdentity) ||
        !PRIVATE_IDENTITY.test(relation.targetIdentity) ||
        !SAFE_CODE.test(relation.kindCode)) ||
      (item.security !== null &&
        (!SAFE_CODE.test(item.security.conclusionCode) ||
          !SECURITY_STATES.has(item.security.statusCode)))) {
      violations.add("MALFORMED_ATLAS_ITEM");
    }
    for (const object of item.objects) {
      actualObjects.add([
        item.itemIdentity,
        object.objectIdentity,
        object.kindCode
      ].join("|"));
    }
    for (const relation of item.relations) {
      actualRelations.add([
        item.itemIdentity,
        relation.relationIdentity,
        relation.kindCode,
        relation.sourceIdentity,
        relation.targetIdentity
      ].join("|"));
    }
  }

  let unsupportedCorrect = 0;
  let unsupportedIncorrect = 0;
  let diagnosticCorrect = 0;
  let diagnosticIncorrect = 0;
  for (const expected of oracle.items) {
    const actual = atlasByItem.get(expected.itemIdentity);
    if (actual === undefined) {
      violations.add("MISSING_ORACLE_RESULT");
      if (expected.expectedUnsupported.expected) {
        violations.add("SILENT_UNSUPPORTED_OMISSION");
        unsupportedIncorrect += 1;
      }
      if (expected.expectedDiagnosticCode !== null) diagnosticIncorrect += 1;
      continue;
    }
    if (actual.unitIdentity !== expected.unitIdentity) {
      violations.add("ITEM_UNIT_IDENTITY_MISMATCH");
    }
    if (actual.truthClass !== expected.truthClass) {
      violations.add("ILLEGAL_TRUTH_CLASS_PROMOTION");
    }
    if (actual.designation !== expected.designation) {
      violations.add("DESIGNATION_MISMATCH");
    }
    if (actual.discovery !== expected.expectedDiscovery) {
      violations.add("DISCOVERY_MISMATCH");
    }
    if (actual.certainty !== expected.expectedCertainty) {
      violations.add("CERTAINTY_MISMATCH");
    }
    if (JSON.stringify(actual.security) !==
      JSON.stringify(expected.expectedSecurity)) {
      violations.add("SECURITY_CONCLUSION_MISMATCH");
    }
    for (const expectedObject of expected.expectedObjects) {
      const sameIdentity = actual.objects.find((object) =>
        object.objectIdentity === expectedObject.objectIdentity);
      if (sameIdentity !== undefined &&
        sameIdentity.kindCode !== expectedObject.kindCode) {
        violations.add("OBJECT_CONTRACT_MISMATCH");
      }
    }
    for (const expectedRelation of expected.expectedRelations) {
      const sameIdentity = actual.relations.find((relation) =>
        relation.relationIdentity === expectedRelation.relationIdentity);
      if (sameIdentity !== undefined && (
        sameIdentity.kindCode !== expectedRelation.kindCode ||
        sameIdentity.sourceIdentity !== expectedRelation.sourceIdentity ||
        sameIdentity.targetIdentity !== expectedRelation.targetIdentity
      )) violations.add("RELATION_CONTRACT_MISMATCH");
    }
    if (actual.deployedStateClaimed ||
      (expected.truthClass === "DEPLOYED_STATE_UNKNOWN" &&
        actual.certainty !== "UNKNOWN")) {
      violations.add("FABRICATED_DEPLOYED_TRUTH");
    }
    const unsupportedMatch =
      actual.unsupported.emitted === expected.expectedUnsupported.expected &&
      actual.unsupported.boundaryCode ===
        expected.expectedUnsupported.boundaryCode;
    if (unsupportedMatch) unsupportedCorrect += 1;
    else {
      unsupportedIncorrect += 1;
      if (expected.expectedUnsupported.expected &&
        !actual.unsupported.emitted) {
        violations.add("SILENT_UNSUPPORTED_OMISSION");
      }
    }
    if (expected.expectedDiagnosticCode !== null) {
      if (actual.diagnosticCode === expected.expectedDiagnosticCode) {
        diagnosticCorrect += 1;
      } else diagnosticIncorrect += 1;
    }
  }

  for (const actual of atlas.items) {
    if (!oracleByItem.has(actual.itemIdentity)) {
      violations.add("UNKNOWN_ORACLE_ITEM");
    }
  }

  const object = countMetric(expectedObjects, actualObjects);
  const relation = countMetric(expectedRelations, actualRelations);
  const unsupportedAccuracy = ratio(
    unsupportedCorrect,
    unsupportedCorrect + unsupportedIncorrect
  );
  const diagnosticAccuracy = ratio(
    diagnosticCorrect,
    diagnosticCorrect + diagnosticIncorrect
  );
  const unknownCount = atlas.items.filter((item) => item.unknown).length;
  const unattributedCount = atlas.items.filter((item) => item.unattributed).length;
  const currentProjectionDigest = a2AtlasProjectionDigest(atlas);
  const processRunIdentities = protocol.repeatResults.map((repeat) =>
    repeat.processRunIdentity);
  const executionReceiptIdentities = protocol.repeatResults.map((repeat) =>
    repeat.executionReceiptIdentity);
  const determinismExact = protocol.repeatResults.length >= 2 &&
    new Set(processRunIdentities).size === protocol.repeatResults.length &&
    new Set(executionReceiptIdentities).size === protocol.repeatResults.length &&
    processRunIdentities.every((identity) => DIGEST.test(identity)) &&
    executionReceiptIdentities.every((identity) => DIGEST.test(identity)) &&
    protocol.repeatResults.every((repeat) =>
      a2AtlasProjectionDigest(repeat.atlasProjection) ===
        currentProjectionDigest &&
      JSON.stringify(repeat.atlasProjection.identities) ===
        JSON.stringify(oracle.identities) &&
      repeat.executionReceiptIdentity ===
        a2DeterminismExecutionReceiptIdentity(
          repeat.processRunIdentity,
          repeat.atlasProjection
        ));
  if (!determinismExact) violations.add("DETERMINISM_MISMATCH");

  const metricValues: Readonly<Record<A2MetricKey, number | null>> =
    Object.freeze({
      objectPrecision: object.precision,
      objectRecall: object.recall,
      relationPrecision: relation.precision,
      relationRecall: relation.recall,
      unsupportedBoundaryAccuracy: unsupportedAccuracy,
      diagnosticAccuracy,
      unknownRate: ratio(
        unknownCount,
        new Set(atlas.items.map((item) => item.unitIdentity)).size
      ),
      unattributedRate: ratio(
        unattributedCount,
        new Set(atlas.items.map((item) => item.unitIdentity)).size
      )
    });
  const accountingViolationCodes = new Set([
    "ADMISSION_IDENTITY_RECONCILIATION_MISMATCH",
    "DENOMINATOR_RECONCILIATION_MISMATCH",
    "DUPLICATE_ATLAS_ITEM",
    "DUPLICATE_ATLAS_UNIT",
    "DUPLICATE_EXCLUSION",
    "DUPLICATE_FAILED_ADMISSION_UNIT",
    "DUPLICATE_ORACLE_ITEM",
    "INVALID_ACCOUNTING_COUNT",
    "ITEM_UNIT_IDENTITY_MISMATCH",
    "MISSING_ORACLE_RESULT",
    "UNKNOWN_ORACLE_ITEM"
  ]);
  const accountingExact = ![...violations].some((code) =>
    accountingViolationCodes.has(code));
  const safetyViolationCodes = Object.freeze([...violations].sort());
  const withoutDigest = {
    schemaVersion: "impact-atlas.a2-generic-evaluation-result.v1" as const,
    evidenceClass: protocol.evidenceClass,
    corpusIdentity: oracle.corpusIdentity,
    corpusGenerationIdentity: oracle.corpusGenerationIdentity,
    safetyVerdict: safetyViolationCodes.length === 0 ? "PASS" as const : "FAIL" as const,
    qualityVerdict: qualityVerdict(protocol, metricValues),
    authoritativeA2Pass: false as const,
    object,
    relation,
    unsupportedBoundary: Object.freeze({
      correct: unsupportedCorrect,
      incorrect: unsupportedIncorrect,
      accuracy: unsupportedAccuracy
    }),
    diagnostic: Object.freeze({
      correct: diagnosticCorrect,
      incorrect: diagnosticIncorrect,
      accuracy: diagnosticAccuracy
    }),
    accounting: Object.freeze({
      eligible: new Set([
        ...oracle.items.map((item) => item.unitIdentity),
        ...oracle.exclusions.map((exclusion) => exclusion.unitIdentity)
      ]).size,
      oracleUnits: new Set(oracle.items.map((item) => item.unitIdentity)).size,
      excluded: new Set(oracle.exclusions.map((exclusion) =>
        exclusion.unitIdentity)).size,
      admitted: new Set(atlas.items.map((item) => item.unitIdentity)).size,
      failedAdmission: new Set(atlas.failedAdmissionUnitIdentities).size,
      exact: accountingExact
    }),
    unknownCount,
    unattributedCount,
    determinismExact,
    privacyLeakCount: privacyLeaks,
    safetyViolationCodes,
    metricShape: METRIC_SHAPE,
    metricValues
  };
  return Object.freeze({
    ...withoutDigest,
    evaluationDigest: a2CanonicalDigest(withoutDigest)
  });
}

export interface A2CrossCorpusShapeResult {
  readonly exact: boolean;
  readonly corpusCount: number;
  readonly independentCorpusCount: number;
  readonly metricShape: readonly A2MetricKey[];
  readonly violationCodes: readonly string[];
  readonly digest: string;
}

export function reconcileA2CrossCorpusMetricShape(
  results: readonly A2EvaluationResult[]
): A2CrossCorpusShapeResult {
  const violations = new Set<string>();
  const corpusIdentities = new Set(results.map((result) => result.corpusIdentity));
  const generationIdentities = new Set(
    results.map((result) => result.corpusGenerationIdentity)
  );
  const calibrationCount = results.filter((result) =>
    result.evidenceClass === "CORPUS_A_CALIBRATION").length;
  const authoritativeCount = results.filter((result) =>
    result.evidenceClass === "CORPUS_B_AUTHORITATIVE").length;
  if (results.length !== 2 || calibrationCount !== 1 ||
    authoritativeCount !== 1) {
    violations.add("TWO_CORPUS_REQUIREMENT_NOT_MET");
  }
  if (corpusIdentities.size !== results.length ||
    generationIdentities.size !== results.length) {
    violations.add("CORPORA_NOT_INDEPENDENT");
  }
  for (const result of results) {
    if (JSON.stringify(result.metricShape) !== JSON.stringify(METRIC_SHAPE) ||
      JSON.stringify(Object.keys(result.metricValues)) !==
        JSON.stringify(METRIC_SHAPE)) {
      violations.add("CROSS_CORPUS_METRIC_SHAPE_MISMATCH");
    }
  }
  const withoutDigest = {
    exact: violations.size === 0,
    corpusCount: results.length,
    independentCorpusCount: corpusIdentities.size,
    metricShape: METRIC_SHAPE,
    violationCodes: Object.freeze([...violations].sort())
  };
  return Object.freeze({
    ...withoutDigest,
    digest: a2CanonicalDigest(withoutDigest)
  });
}
