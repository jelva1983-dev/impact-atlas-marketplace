import { describe, expect, it } from "vitest";

import {
  evaluateQueryRelativeCompleteness,
  resolveReportCapabilities
} from "../../src/core/report/report-capabilities.js";
import {
  REPORT_CAPABILITY_POLICY_VERSION,
  type CapabilityResult,
  type ReportCapability,
  type ReportSubjectKind,
  type ResultCoverage
} from "../../src/core/report/report-domain.js";

const basePolicy = {
  reportKind: "impact" as const,
  selectedProfiles: ["node:test"],
  requestedCapabilities: [] as readonly ReportCapability[],
  policyVersion: REPORT_CAPABILITY_POLICY_VERSION
};

function required(subjectKind: ReportSubjectKind): readonly ReportCapability[] {
  return resolveReportCapabilities({ ...basePolicy, subjectKind })
    .requiredCapabilities;
}

function complete(capabilityId: ReportCapability): CapabilityResult {
  return {
    capabilityId,
    support: "supported",
    coverage: "complete",
    reasonCode: "ANALYSIS_COMPLETE",
    evidenceIds: [`e:${capabilityId}`],
    fresh: true,
    unresolvedCount: 0,
    skippedUnknown: false,
    truncated: false
  };
}

describe("query-relative capability policy", () => {
  it("keeps TypeScript-only requests free of database/runtime requirements", () => {
    expect(required("typescript_file")).toEqual([
      "identity.generation", "typescript.file"
    ]);
    expect(required("typescript_symbol")).toEqual([
      "identity.generation",
      "typescript.file",
      "typescript.module",
      "typescript.symbol"
    ]);
    expect(required("typescript_file").some((value) =>
      value.startsWith("database.") ||
      value === "replay.schema" ||
      value === "live.introspection" ||
      value === "runtime.observation"
    )).toBe(false);
  });

  it("requires the full relevant relation-security fact set", () => {
    const capabilities = required("database_relation");
    expect(capabilities).toEqual(expect.arrayContaining([
      "database.configuration",
      "database.migration_history",
      "database.dependencies",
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
    ]));
  });

  it("adds separate view and routine/RPC security capabilities", () => {
    expect(required("database_view")).toContain("security.view");
    expect(required("database_routine")).toEqual(expect.arrayContaining([
      "security.routine", "security.routine_execute"
    ]));
  });

  it("requires application, framework call-path, action, route, and test facts", () => {
    expect(required("supabase_call")).toContain("application.supabase_call");
    expect(required("nextjs_route")).toEqual(expect.arrayContaining([
      "framework.nextjs_route",
      "framework.entry_call_path",
      "application.supabase_call"
    ]));
    expect(required("nextjs_server_action")).toEqual(expect.arrayContaining([
      "framework.nextjs_server_action",
      "framework.entry_call_path"
    ]));
    expect(required("direct_test")).toContain("test.direct_relevance");
  });

  it("keeps unsupported optional requests visible without making them required", () => {
    const resolved = resolveReportCapabilities({
      ...basePolicy,
      subjectKind: "typescript_file",
      requestedCapabilities: ["live.introspection"]
    });
    expect(resolved.requestedCapabilities).toEqual(["live.introspection"]);
    expect(resolved.requiredCapabilities).not.toContain("live.introspection");
  });

  it("does not let caller input remove policy requirements", () => {
    const resolved = resolveReportCapabilities({
      ...basePolicy,
      subjectKind: "database_relation",
      requestedCapabilities: ["typescript.file"]
    });
    expect(resolved.requiredCapabilities).toContain("security.policies");
    expect(resolved.requiredCapabilities).not.toEqual(
      resolved.requestedCapabilities
    );
  });

  it("requires replay/live/observed only when explicitly requested", () => {
    for (const subjectKind of [
      "migration", "database_relation", "database_view", "database_routine"
    ] as const) {
      expect(required(subjectKind)).not.toEqual(expect.arrayContaining([
        "replay.schema", "live.introspection", "runtime.observation"
      ]));
    }
    const requested = resolveReportCapabilities({
      ...basePolicy,
      subjectKind: "migration",
      requestedCapabilities: [
        "replay.schema", "live.introspection", "runtime.observation"
      ]
    }).requestedCapabilities;
    expect(requested).toEqual([
      "live.introspection", "replay.schema", "runtime.observation"
    ]);
  });
});

describe("query-relative completeness", () => {
  it("is complete only when every required capability is supported, complete, and fresh", () => {
    const requiredCapabilities = required("typescript_file");
    expect(evaluateQueryRelativeCompleteness({
      requiredCapabilities,
      capabilityMatrix: requiredCapabilities.map(complete),
      generationFresh: true
    })).toEqual({
      state: "complete",
      requiredCapabilities,
      reasons: []
    });
  });

  it.each([
    ["partial", "RESULT_PARTIAL"],
    ["unknown", "RESULT_UNKNOWN"],
    ["skipped", "RESULT_SKIPPED_UNKNOWN"],
    ["failed", "RESULT_FAILED"],
    ["stale", "RESULT_STALE"],
    ["truncated", "RESULT_TRUNCATED"]
  ] as const)("fails closed for required %s coverage", (
    coverage: ResultCoverage,
    reason
  ) => {
    const capabilityId = "typescript.file" as const;
    expect(evaluateQueryRelativeCompleteness({
      requiredCapabilities: [capabilityId],
      capabilityMatrix: [{ ...complete(capabilityId), coverage }],
      generationFresh: true
    }).reasons[0]?.code).toBe(reason);
  });

  it.each([
    ["partial", "CAPABILITY_PARTIAL"],
    ["unsupported", "CAPABILITY_UNSUPPORTED"],
    ["not_applicable", "CAPABILITY_UNSUPPORTED"],
    ["failed", "CAPABILITY_FAILED"]
  ] as const)("fails closed for required %s support", (support, reason) => {
    const capabilityId = "typescript.file" as const;
    expect(evaluateQueryRelativeCompleteness({
      requiredCapabilities: [capabilityId],
      capabilityMatrix: [{ ...complete(capabilityId), support }],
      generationFresh: true
    }).reasons[0]?.code).toBe(reason);
  });

  it("reports missing, unresolved, skipped-unknown, stale, and truncated facts deterministically", () => {
    const matrix: CapabilityResult[] = [{
      ...complete("typescript.file"),
      unresolvedCount: 1,
      evidenceIds: ["e:z", "e:a", "e:z"]
    }];
    const first = evaluateQueryRelativeCompleteness({
      requiredCapabilities: ["typescript.symbol", "typescript.file"],
      capabilityMatrix: matrix,
      generationFresh: false
    });
    const second = evaluateQueryRelativeCompleteness({
      requiredCapabilities: ["typescript.file", "typescript.symbol"],
      capabilityMatrix: matrix,
      generationFresh: false
    });
    expect(first).toEqual(second);
    expect(first.state).toBe("incomplete");
    expect(first.reasons.map((value) => value.code)).toEqual([
      "GENERATION_STALE",
      "GENERATION_STALE",
      "REQUIRED_EVIDENCE_MISSING",
      "RESULT_UNKNOWN"
    ]);
  });

  it("does not confuse ordinary future pagination with truncation", () => {
    const capabilityId = "typescript.file" as const;
    const result = evaluateQueryRelativeCompleteness({
      requiredCapabilities: [capabilityId],
      capabilityMatrix: [complete(capabilityId)],
      generationFresh: true
    });
    expect(result.state).toBe("complete");
    expect(result.reasons).not.toContainEqual(
      expect.objectContaining({ code: "RESULT_TRUNCATED" })
    );
  });
});
