import {
  REPORT_CAPABILITIES,
  REPORT_CAPABILITY_POLICY_VERSION,
  REPORT_KINDS,
  REPORT_SUBJECT_KINDS,
  type CapabilityResult,
  type CompletenessReasonCode,
  type QueryRelativeCompleteness,
  type ReportCapability,
  type ReportKind,
  type ReportSubjectKind
} from "./report-domain.js";

const CAPABILITY_SET = new Set<ReportCapability>(REPORT_CAPABILITIES);
const REPORT_KIND_SET = new Set<ReportKind>(REPORT_KINDS);
const SUBJECT_KIND_SET = new Set<ReportSubjectKind>(REPORT_SUBJECT_KINDS);
const MAX_CAPABILITIES = 128;
const MAX_PROFILES = 64;
const MAX_EVIDENCE_PER_REASON = 4;

export interface CapabilityPolicyInput {
  readonly reportKind: ReportKind;
  readonly subjectKind: ReportSubjectKind;
  readonly selectedProfiles: readonly string[];
  readonly requestedCapabilities: readonly ReportCapability[];
  readonly policyVersion: typeof REPORT_CAPABILITY_POLICY_VERSION;
}

export interface ResolvedCapabilityPolicy {
  readonly policyVersion: typeof REPORT_CAPABILITY_POLICY_VERSION;
  readonly selectedProfiles: readonly string[];
  readonly requestedCapabilities: readonly ReportCapability[];
  readonly requiredCapabilities: readonly ReportCapability[];
}

const TYPESCRIPT_REQUIREMENTS: Readonly<
  Partial<Record<ReportSubjectKind, readonly ReportCapability[]>>
> = {
  typescript_file: ["typescript.file"],
  typescript_module: ["typescript.file", "typescript.module"],
  typescript_symbol: [
    "typescript.file",
    "typescript.module",
    "typescript.symbol"
  ]
};

const DATABASE_BASE: readonly ReportCapability[] = [
  "database.source_intent",
  "database.migration_history",
  "database.object",
  "database.dependencies"
];

const RELATION_SECURITY: readonly ReportCapability[] = [
  ...DATABASE_BASE,
  "database.configuration",
  "security.exposed_schemas",
  "security.schema_privileges",
  "security.object_privileges",
  "security.role_membership",
  "security.role_attributes",
  "security.ownership",
  "security.row_level_security",
  "security.policies",
  "security.default_privileges",
  "application.supabase_call"
];

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizedCapabilities(
  values: readonly ReportCapability[]
): readonly ReportCapability[] {
  if (values.length > MAX_CAPABILITIES) {
    throw new RangeError("Capability input exceeds the item bound.");
  }
  for (const value of values) {
    if (!CAPABILITY_SET.has(value)) {
      throw new TypeError("Capability input contains an unknown value.");
    }
  }
  return Object.freeze([...new Set(values)].sort(compareCodePoints));
}

function validateProfiles(profiles: readonly string[]): void {
  if (profiles.length === 0 || profiles.length > MAX_PROFILES) {
    throw new RangeError("Selected profiles exceed the supported item bound.");
  }
  for (const profile of profiles) {
    if (
      typeof profile !== "string" ||
      profile.length === 0 ||
      Buffer.byteLength(profile, "utf8") > 256
    ) {
      throw new TypeError("Selected profile is invalid.");
    }
  }
}

function normalizeProfiles(profiles: readonly string[]): readonly string[] {
  validateProfiles(profiles);
  return Object.freeze([...new Set(profiles)].sort(compareCodePoints));
}

function subjectRequirements(
  kind: ReportSubjectKind
): readonly ReportCapability[] {
  const typescript = TYPESCRIPT_REQUIREMENTS[kind];
  if (typescript !== undefined) {
    return typescript;
  }
  switch (kind) {
    case "repository":
      return [];
    case "migration":
      return DATABASE_BASE;
    case "database_relation":
      return RELATION_SECURITY;
    case "database_view":
      return [...RELATION_SECURITY, "security.view"];
    case "database_routine":
      return [
        ...RELATION_SECURITY,
        "security.routine",
        "security.routine_execute"
      ];
    case "supabase_call":
      return [
        "typescript.file",
        "typescript.symbol",
        ...DATABASE_BASE,
        "application.supabase_call"
      ];
    case "nextjs_route":
      return [
        "typescript.file",
        "typescript.symbol",
        "framework.nextjs_route",
        "framework.entry_call_path",
        "application.supabase_call"
      ];
    case "nextjs_server_action":
      return [
        "typescript.file",
        "typescript.symbol",
        "framework.nextjs_server_action",
        "framework.entry_call_path",
        "application.supabase_call"
      ];
    case "direct_test":
      return ["typescript.file", "test.direct_relevance"];
  }
  throw new TypeError("Report subject kind is unsupported.");
}

export function resolveReportCapabilities(
  input: CapabilityPolicyInput
): ResolvedCapabilityPolicy {
  if (input.policyVersion !== REPORT_CAPABILITY_POLICY_VERSION) {
    throw new TypeError("Capability policy version is unsupported.");
  }
  if (!REPORT_KIND_SET.has(input.reportKind)) {
    throw new TypeError("Report kind is unsupported.");
  }
  if (!SUBJECT_KIND_SET.has(input.subjectKind)) {
    throw new TypeError("Report subject kind is unsupported.");
  }
  const selectedProfiles = normalizeProfiles(input.selectedProfiles);
  const requestedCapabilities = normalizedCapabilities(
    input.requestedCapabilities
  );
  const required = new Set<ReportCapability>(["identity.generation"]);
  if (input.reportKind !== "status") {
    for (const capability of subjectRequirements(input.subjectKind)) {
      required.add(capability);
    }
  }
  return Object.freeze({
    policyVersion: REPORT_CAPABILITY_POLICY_VERSION,
    selectedProfiles,
    requestedCapabilities,
    requiredCapabilities: Object.freeze(
      [...required].sort(compareCodePoints)
    )
  });
}

function reasonCodesFor(
  result: CapabilityResult
): readonly CompletenessReasonCode[] {
  const reasons = new Set<CompletenessReasonCode>();
  if (result.support === "failed") {
    reasons.add("CAPABILITY_FAILED");
  }
  if (result.support === "partial") {
    reasons.add("CAPABILITY_PARTIAL");
  }
  if (
    result.support === "unsupported" ||
    result.support === "not_applicable"
  ) {
    reasons.add("CAPABILITY_UNSUPPORTED");
  }
  if (!result.fresh) {
    reasons.add("EVIDENCE_STALE");
  }
  if (result.truncated || result.coverage === "truncated") {
    reasons.add("RESULT_TRUNCATED");
  }
  if (result.coverage === "failed") {
    reasons.add("RESULT_FAILED");
  }
  if (result.coverage === "stale") {
    reasons.add("RESULT_STALE");
  }
  if (result.coverage === "partial") {
    reasons.add("RESULT_PARTIAL");
  }
  if (result.coverage === "unknown" || result.unresolvedCount > 0) {
    reasons.add("RESULT_UNKNOWN");
  }
  if (result.coverage === "skipped" || result.skippedUnknown) {
    reasons.add("RESULT_SKIPPED_UNKNOWN");
  }
  return [...reasons].sort(compareCodePoints);
}

export interface QueryCompletenessInput {
  readonly requiredCapabilities: readonly ReportCapability[];
  readonly capabilityMatrix: readonly CapabilityResult[];
  readonly generationFresh: boolean;
}

export function evaluateQueryRelativeCompleteness(
  input: QueryCompletenessInput
): QueryRelativeCompleteness {
  const requiredCapabilities = normalizedCapabilities(
    input.requiredCapabilities
  );
  const matrix = new Map<ReportCapability, CapabilityResult>();
  for (const result of input.capabilityMatrix) {
    if (!CAPABILITY_SET.has(result.capabilityId)) {
      throw new TypeError("Capability matrix contains an unknown capability.");
    }
    if (matrix.has(result.capabilityId)) {
      throw new TypeError("Capability matrix contains a duplicate capability.");
    }
    matrix.set(result.capabilityId, result);
  }
  const reasons: {
    code: CompletenessReasonCode;
    capabilityId: ReportCapability;
    evidenceIds: readonly string[];
  }[] = [];
  for (const capabilityId of requiredCapabilities) {
    const result = matrix.get(capabilityId);
    if (result === undefined) {
      reasons.push({
        code: "REQUIRED_EVIDENCE_MISSING",
        capabilityId,
        evidenceIds: []
      });
      continue;
    }
    for (const reason of reasonCodesFor(result)) {
      reasons.push({
        code: reason,
        capabilityId,
        evidenceIds: Object.freeze(
          [...new Set(result.evidenceIds)]
            .sort(compareCodePoints)
            .slice(0, MAX_EVIDENCE_PER_REASON)
        )
      });
    }
  }
  if (!input.generationFresh) {
    for (const capabilityId of requiredCapabilities) {
      reasons.push({
        code: "GENERATION_STALE",
        capabilityId,
        evidenceIds: []
      });
    }
  }
  reasons.sort((left, right) =>
    compareCodePoints(left.code, right.code) ||
    compareCodePoints(left.capabilityId, right.capabilityId) ||
    compareCodePoints(
      left.evidenceIds.join("\u0000"),
      right.evidenceIds.join("\u0000")
    )
  );
  return Object.freeze({
    state: reasons.length === 0 ? "complete" : "incomplete",
    requiredCapabilities,
    reasons: Object.freeze(reasons.map((reason) => Object.freeze(reason)))
  });
}
