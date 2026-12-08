import { describe, expect, it } from "vitest";

import {
  canonicalReportJson,
  domainSeparatedReportHash,
  finalizeInternalReport,
  immutableCanonicalReportData,
  normalizeSemanticCollection,
  reportPageHash,
  semanticReportHash
} from "../../src/core/report/canonical-report-json.js";
import {
  projectLegacyAxes,
  sourceKindForDatabaseLayer
} from "../../src/core/report/legacy-report-mapping.js";
import {
  CAPABILITY_SUPPORT_STATES,
  REPORT_CERTAINTIES,
  REPORT_KINDS,
  REPORT_SCHEMA_VERSION,
  REPORT_SOURCE_KINDS,
  RESULT_COVERAGE_STATES
} from "../../src/core/report/report-domain.js";
import type {
  InternalReportV01,
  ReportFact
} from "../../src/core/report/report-domain.js";

describe("internal report-v0.1 domain and legacy axes", () => {
  it("keeps every vocabulary fixed and bounded", () => {
    expect(REPORT_SCHEMA_VERSION).toBe("0.1");
    expect(REPORT_KINDS).toEqual(["status", "impact", "explain", "path"]);
    expect(REPORT_SOURCE_KINDS).toEqual([
      "static", "replayed", "live", "observed"
    ]);
    expect(REPORT_CERTAINTIES).toEqual(["confirmed", "may", "unknown"]);
    expect(CAPABILITY_SUPPORT_STATES).toEqual([
      "supported", "partial", "unsupported", "not_applicable", "failed"
    ]);
    expect(RESULT_COVERAGE_STATES).toEqual([
      "complete", "partial", "unknown", "skipped", "failed", "stale",
      "truncated"
    ]);
    expect(JSON.stringify({
      report: REPORT_SCHEMA_VERSION,
      source: REPORT_SOURCE_KINDS
    })).not.toMatch(
      /safe_to_exclude|safe_to_scope|production protected|no risk/i
    );
  });

  it.each([
    ["source_intent", "static"],
    ["replayed", "replayed"],
    ["live", "live"],
    ["observed", "observed"]
  ] as const)("maps database layer %s to %s", (layer, expected) => {
    expect(sourceKindForDatabaseLayer(layer)).toBe(expected);
  });

  it.each([
    ["static_source", "static"],
    ["replayed_schema", "replayed"],
    ["live_introspection", "live"],
    ["runtime_observation", "observed"]
  ] as const)("maps legacy provenance %s without reinterpretation", (
    provenance,
    sourceKind
  ) => {
    for (const certainty of ["confirmed", "may", "unknown"] as const) {
      expect(projectLegacyAxes({
        provenance,
        confidence: certainty
      })).toEqual({ resolved: true, sourceKind, certainty });
    }
  });

  it("marks the legacy observed confidence transition", () => {
    for (const provenance of [
      "static_source",
      "replayed_schema",
      "live_introspection",
      "runtime_observation"
    ] as const) {
      expect(projectLegacyAxes({
        provenance,
        confidence: "observed"
      })).toEqual({
        resolved: true,
        sourceKind: "observed",
        certainty: "confirmed",
        legacyConfidence: "observed"
      });
    }
  });

  it("binds inference to a proven layer or makes it unresolved", () => {
    expect(projectLegacyAxes({
      provenance: "inference",
      confidence: "may",
      underlyingSourceKind: "replayed"
    })).toEqual({
      resolved: true,
      sourceKind: "replayed",
      certainty: "may"
    });
    expect(projectLegacyAxes({
      provenance: "inference",
      confidence: "confirmed"
    })).toEqual({
      resolved: false,
      certainty: "unknown",
      reasonCode: "SOURCE_KIND_UNRESOLVED"
    });
    expect(projectLegacyAxes({
      provenance: "inference",
      confidence: "observed",
      underlyingSourceKind: "static"
    })).toEqual({
      resolved: true,
      sourceKind: "observed",
      certainty: "confirmed",
      legacyConfidence: "observed"
    });
    expect(projectLegacyAxes({
      provenance: "inference",
      confidence: "observed"
    })).toEqual({
      resolved: false,
      certainty: "unknown",
      reasonCode: "SOURCE_KIND_UNRESOLVED"
    });
  });

  it("rejects malformed values and does not mutate stored input", () => {
    const input = {
      provenance: "static_source",
      confidence: "confirmed"
    } as const;
    const before = structuredClone(input);
    projectLegacyAxes(input);
    expect(input).toEqual(before);
    expect(() => projectLegacyAxes({
      provenance: "new_source" as never,
      confidence: "confirmed"
    })).toThrow(/provenance/);
    expect(() => projectLegacyAxes({
      provenance: "static_source",
      confidence: "certain" as never
    })).toThrow(/confidence/);
  });
});

describe("strict report canonicalization and hashing", () => {
  it("has stable golden canonical bytes and a domain-separated hash", () => {
    const value = { b: [3, -0], a: "é" };
    expect(canonicalReportJson(value)).toBe('{"a":"é","b":[3,0]}');
    expect(domainSeparatedReportHash("golden.v1", value)).toBe(
      "fc0e83f03951b0e6a7c61b78714d852ce4426b62a1340d2e060c41cf4f234da1"
    );
  });

  it("makes source object order equivalent", () => {
    expect(canonicalReportJson({ z: 1, a: { y: 2, b: 3 } })).toBe(
      canonicalReportJson({ a: { b: 3, y: 2 }, z: 1 })
    );
  });

  it("orders and deduplicates only exact semantic records", () => {
    const one = {
      stableId: "fact:1",
      sourceKind: "static",
      certainty: "confirmed",
      profile: "node:test",
      generation: "g1",
      control: "c1",
      evidence: "e1"
    };
    const two = { ...one, stableId: "fact:2", evidence: "e2" };
    const normalized = normalizeSemanticCollection(
      [two, one, structuredClone(one)],
      (value) => [
        "facts-v1",
        value.sourceKind,
        value.certainty,
        value.profile,
        value.generation,
        value.control,
        value.evidence
      ]
    );
    expect(normalized.map((value) => value.stableId)).toEqual([
      "fact:1", "fact:2"
    ]);
    expect(() => normalizeSemanticCollection(
      [one, { ...one, certainty: "may" }],
      (value) => [value.sourceKind, value.certainty]
    )).toThrow(/Conflicting duplicate stable ID/);
  });

  it("enforces UTF-8 field and aggregate byte bounds", () => {
    expect(canonicalReportJson("é", {
      maxFieldBytes: 2,
      maxAggregateBytes: 4,
      maxNodes: 2
    })).toBe('"é"');
    expect(() => canonicalReportJson("é", {
      maxFieldBytes: 1,
      maxAggregateBytes: 4,
      maxNodes: 2
    })).toThrow(/UTF-8/);
    expect(() => canonicalReportJson({ a: "é" }, {
      maxFieldBytes: 2,
      maxAggregateBytes: 5,
      maxNodes: 3
    })).toThrow(/aggregate UTF-8/);
  });

  it.each([
    ["custom prototype", Object.create({ inherited: true })],
    ["function", { value: () => 1 }],
    ["symbol", { value: Symbol("x") }],
    ["BigInt", { value: 1n }],
    ["NaN", { value: Number.NaN }],
    ["infinity", { value: Number.POSITIVE_INFINITY }],
    ["undefined", { value: undefined }]
  ])("rejects %s", (_label, value) => {
    expect(() => canonicalReportJson(value)).toThrow();
  });

  it("rejects cycles, accessors, and symbol keys without invoking them", () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(() => canonicalReportJson(cycle)).toThrow(/cycle/);
    let invoked = false;
    const accessor = Object.defineProperty({}, "secret", {
      enumerable: true,
      get() {
        invoked = true;
        return "no";
      }
    });
    expect(() => canonicalReportJson(accessor)).toThrow(/accessor/);
    expect(invoked).toBe(false);
    expect(() => canonicalReportJson({
      [Symbol("hidden")]: "value"
    })).toThrow(/symbol key/);
    const arrayAccessor: unknown[] = [];
    Object.defineProperty(arrayAccessor, "0", {
      enumerable: true,
      get() {
        invoked = true;
        return "no";
      }
    });
    Object.defineProperty(arrayAccessor, "length", { value: 1 });
    expect(() => canonicalReportJson(arrayAccessor)).toThrow(/accessor/);
    expect(invoked).toBe(false);
  });

  it("separates domains and report/page hash boundaries", () => {
    expect(domainSeparatedReportHash("a", { x: 1 })).not.toBe(
      domainSeparatedReportHash("b", { x: 1 })
    );
    const first = {
      schemaVersion: "0.1",
      freshness: {
        generationFresh: true,
        evidenceFresh: true,
        selectedAsCurrentAtFirstPage: true,
        currentAtPageRead: true
      }
    };
    const later = {
      ...first,
      freshness: { ...first.freshness, currentAtPageRead: false }
    };
    expect(semanticReportHash(first as never)).toBe(
      semanticReportHash(later as never)
    );
    expect(reportPageHash(first)).not.toBe(reportPageHash(later));
    expect(semanticReportHash({
      ...first,
      freshness: { ...first.freshness, generationFresh: false }
    } as never)).not.toBe(semanticReportHash(first as never));
  });

  it("returns deeply immutable plain data", () => {
    const value = immutableCanonicalReportData({
      z: [{ b: true }]
    });
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.z)).toBe(true);
    expect(Object.isFrozen(value.z[0])).toBe(true);
  });

  function reportFact(stableId: string): ReportFact {
    return {
      stableId,
      factKind: "graph_entity",
      subjectId: `subject:${stableId.slice(-24)}`,
      sourceKind: "static",
      certainty: "confirmed",
      profileIds: ["node:test"],
      generationId: "snapshot:aaaaaaaaaaaaaaaaaaaaaaaa",
      capabilityIds: ["typescript.file"],
      controlIds: [],
      relatedIds: [],
      evidenceIds: [],
      reasonCodes: ["ANALYSIS_COMPLETE"]
    };
  }

  function reportInput(
    override: Partial<Omit<InternalReportV01, "semanticReportHash">> = {}
  ): Omit<InternalReportV01, "semanticReportHash"> {
    return {
      schemaVersion: "0.1",
      reportKind: "impact",
      subject: {
        kind: "typescript_file",
        subjectId: "subject:aaaaaaaaaaaaaaaaaaaaaaaa"
      },
      request: {
        requestId: "request:aaaaaaaaaaaaaaaaaaaaaaaa",
        semanticRequestHash: "a".repeat(64),
        policyVersion: "public-report-capabilities-v1",
        selectedBounds: { maxResults: 100 }
      },
      repository: {
        projectId: "project:aaaaaaaaaaaaaaaaaaaaaaaa",
        canonicalRootHash: "b".repeat(64),
        revision: "74d17969018ef51cd1af58798d5af8366f9dc290",
        worktreeId: "worktree:aaaaaaaaaaaaaaaaaaaaaaaa",
        overlayId: "overlay:aaaaaaaaaaaaaaaaaaaaaaaa",
        stagedOverlayId: "overlay:stagedaaaaaaaaaaaaaaaaaa",
        unstagedOverlayId: "overlay:unstagedaaaaaaaaaaaaaaaa",
        profiles: ["node:test"],
        analysisContextId: "source-only-v1"
      },
      generation: {
        indexed: true,
        generationId: "snapshot:aaaaaaaaaaaaaaaaaaaaaaaa",
        generatedAt: "2026-07-30T09:00:00.000Z",
        publishedAt: "2026-07-30T09:00:01.000Z",
        selectedAsCurrentAtFirstPage: true
      },
      sourceKindsRepresented: ["static"],
      requestedCapabilities: ["typescript.file"],
      availableCapabilities: ["typescript.file", "identity.generation"],
      requiredCapabilities: ["identity.generation", "typescript.file"],
      capabilityMatrix: [{
        capabilityId: "typescript.file",
        support: "supported",
        coverage: "complete",
        reasonCode: "ANALYSIS_COMPLETE",
        evidenceIds: [],
        fresh: true,
        unresolvedCount: 0,
        skippedUnknown: false,
        truncated: false
      }],
      capabilitySummary: {
        supported: 0,
        partial: 0,
        unsupported: 0,
        notApplicable: 0,
        failed: 0,
        complete: 0,
        incomplete: 0
      },
      summary: {
        confirmedImpact: 0,
        possibleImpact: 0,
        unresolvedFrontier: 0,
        excludedFromCurrentResult: 0,
        securityControls: 0,
        entryPoints: 0,
        testRelevance: 0,
        validationRecommendations: 0,
        diagnostics: 0,
        evidence: 0
      },
      confirmedImpact: [],
      possibleImpact: [],
      unresolvedFrontier: [],
      excludedFromCurrentResult: [],
      securityControlReferences: [],
      entryPointReferences: [],
      testRelevanceReferences: [],
      validationRecommendations: [],
      diagnostics: [],
      freshness: {
        generationFresh: true,
        evidenceFresh: true,
        selectedAsCurrentAtFirstPage: true,
        currentAtPageRead: true
      },
      truncation: {
        truncated: false,
        reasonCodes: [],
        affectedCapabilities: []
      },
      evidenceReferences: [],
      producerVersions: [{
        producerId: "typescript-extractor",
        version: "0.1.0"
      }],
      ...override
    };
  }

  it("finalizes logical reports with stable collection order and summaries", () => {
    const a = reportFact("fact:aaaaaaaaaaaaaaaaaaaaaaaa");
    const b = reportFact("fact:bbbbbbbbbbbbbbbbbbbbbbbb");
    const first = finalizeInternalReport(reportInput({
      confirmedImpact: [b, a],
      availableCapabilities: ["typescript.file", "identity.generation"]
    }));
    const second = finalizeInternalReport(reportInput({
      confirmedImpact: [a, b],
      availableCapabilities: ["identity.generation", "typescript.file"]
    }));
    expect(first).toEqual(second);
    expect(first.confirmedImpact.map((value) => value.stableId)).toEqual([
      a.stableId, b.stableId
    ]);
    expect(first.summary.confirmedImpact).toBe(2);
    expect(first.capabilitySummary).toEqual({
      supported: 1,
      partial: 0,
      unsupported: 0,
      notApplicable: 0,
      failed: 0,
      complete: 1,
      incomplete: 0
    });
    expect(Object.isFrozen(first.confirmedImpact)).toBe(true);
  });

  it("fails closed on duplicate fact identity across report sections", () => {
    const repeated = reportFact("fact:aaaaaaaaaaaaaaaaaaaaaaaa");
    expect(() => finalizeInternalReport(reportInput({
      confirmedImpact: [repeated],
      possibleImpact: [{ ...repeated, certainty: "may" }]
    }))).toThrow(/stable ID across report sections/);
  });

  it("requires fixed exclusion, test-relevance, and recommendation qualifications", () => {
    const exclusion = {
      ...reportFact("fact:aaaaaaaaaaaaaaaaaaaaaaaa"),
      factKind: "request_exclusion" as const,
      scopeQualification:
        "request_generation_profiles_capabilities_bounds_only" as const
    };
    const test = {
      ...reportFact("fact:bbbbbbbbbbbbbbbbbbbbbbbb"),
      factKind: "test_relevance" as const,
      relevanceOnly: true as const
    };
    const recommendation = {
      ...reportFact("fact:cccccccccccccccccccccccc"),
      factKind: "validation_recommendation" as const,
      recommendationOnly: true as const
    };
    const report = finalizeInternalReport(reportInput({
      excludedFromCurrentResult: [exclusion],
      testRelevanceReferences: [test],
      validationRecommendations: [recommendation]
    }));
    expect(report.excludedFromCurrentResult[0]?.scopeQualification).toBe(
      "request_generation_profiles_capabilities_bounds_only"
    );
    expect(report.testRelevanceReferences[0]?.relevanceOnly).toBe(true);
    expect(report.validationRecommendations[0]?.recommendationOnly).toBe(true);
    expect(() => finalizeInternalReport(reportInput({
      excludedFromCurrentResult: [{
        ...reportFact("fact:dddddddddddddddddddddddd"),
        factKind: "request_exclusion"
      } as never]
    }))).toThrow(/qualification marker/);
  });

  it("keeps volatile page-read freshness outside the logical report hash", () => {
    const current = finalizeInternalReport(reportInput());
    const superseded = finalizeInternalReport(reportInput({
      freshness: {
        ...reportInput().freshness,
        currentAtPageRead: false
      }
    }));
    expect(superseded.semanticReportHash).toBe(current.semanticReportHash);
    expect(reportPageHash(superseded)).not.toBe(reportPageHash(current));
  });
});
