import { describe, expect, it } from "vitest";

import {
  mergePublicReportProjectionContributions,
  projectPublicReportSource
} from "../../src/core/application/public-report-source.js";
import { createDatabaseCatalog } from
  "../../src/core/database/database-ir.js";
import type { StaticSourceSecurityResult } from
  "../../src/core/database/static-source-security.js";
import {
  databaseCatalogReportContribution,
  staticSecurityReportContribution,
  supabaseApplicationReportContribution
} from "../../src/adapters/database/public-report-source-mapping.js";
import type { SupabaseApplicationLinkageResult } from
  "../../src/adapters/database/postgresql/supabase-js-application-linkage-types.js";
import { nextjsReportContribution } from
  "../../src/adapters/nextjs/public-report-source-mapping.js";
import type { NextjsRouteActionTestResult } from
  "../../src/adapters/nextjs/nextjs-route-action-test-linkage-types.js";

const generationId = "snapshot:aaaaaaaaaaaaaaaaaaaaaaaa";
const profiles = ["node:test"];
const workspace = {
  kind: "workspace" as const,
  projectId: "project:aaaaaaaaaaaaaaaaaaaaaaaa",
  revision: "74d17969018ef51cd1af58798d5af8366f9dc290",
  worktreeId: "worktree:aaaaaaaaaaaaaaaaaaaaaaaa",
  overlayId: "overlay:aaaaaaaaaaaaaaaaaaaaaaaa",
  profiles
};
const binding = { generationId, profiles };

describe("adapter-owned public report source mappings", () => {
  it("projects admitted database, security, Supabase, Next.js, and test facts without source prose", () => {
    const catalog = createDatabaseCatalog({
      layer: "source_intent",
      context: workspace,
      adapter: {
        adapterId: "supabase-postgresql",
        adapterVersion: "0.1.0",
        family: "postgresql",
        dialect: "postgresql",
        flavor: "supabase"
      },
      capabilities: [{
        capabilityId: "catalog.objects",
        status: "supported"
      }, {
        capabilityId: "migration.parse",
        status: "supported"
      }],
      coverage: [{
        subject: "source_intent.schemas",
        status: "supported",
        extractorId: "postgres-migration-parser",
        extractorVersion: "0.1.0"
      }],
      diagnostics: [],
      objects: [{
        kind: "relation",
        identity: { namespace: ["public"], name: "accounts" },
        attributes: {},
        references: [],
        evidence: [{
          kind: "extracted",
          confidence: "confirmed",
          extractorId: "postgres-migration-parser",
          extractorVersion: "0.1.0",
          revision: workspace.revision,
          profile: "node:test",
          provenance: "static_source",
          validFrom: "2026-07-30T09:00:00.000Z",
          stale: false,
          location: {
            path: "supabase/migrations/001_secret_accounts.sql",
            startLine: 1,
            startColumn: 1
          },
          detail: "CREATE TABLE accounts(secret text)"
        }]
      }],
      generatedAt: "2026-07-30T09:00:00.000Z"
    });

    const security = {
      formatVersion: 1,
      analysisId: "security:aaaaaaaaaaaaaaaaaaaaaaaa",
      analysisHash: "a".repeat(64),
      generatedAt: "2026-07-30T09:00:00.000Z",
      sourceKind: "source_intent",
      limitation:
        "Static source intent only; not deployed state, reachability, data visibility, exploitability, replay, live grants, or production safety.",
      identity: {
        workspace,
        databaseTargetId: "target:aaaaaaaaaaaaaaaaaaaaaaaa",
        configProjectionHash: "b".repeat(64),
        migrationSetHash: "c".repeat(64),
        sourceSnapshotId: "source:aaaaaaaaaaaaaaaaaaaaaaaa",
        adapter: catalog.adapter,
        engineVersion: null,
        analyzerId: "postgres-source-security-analyzer",
        analyzerVersion: "0.1.0"
      },
      capabilitySupport: [],
      upstreamCoverage: [],
      analysisCoverage: [{
        capabilityId: "row_level_security",
        status: "supported",
        reasonCode: "ANALYSIS_COMPLETE"
      }],
      findings: [{
        findingId: "finding:aaaaaaaaaaaaaaaaaaaaaaaa",
        code: "RLS_CONTROL",
        category: "access_control",
        severity: "warning",
        status: "conditional",
        reasonCode: "POLICY_VISIBILITY",
        affectedObjectId: catalog.objects[0]?.id ??
          "dbobject:aaaaaaaaaaaaaaaaaaaaaaaa",
        control: "raw policy predicate must remain quarantined",
        requiredCapabilities: ["row_level_security"],
        evidence: [{
          factId: "fact:aaaaaaaaaaaaaaaaaaaaaaaa",
          sourceRef: "source:bbbbbbbbbbbbbbbbbbbbbbbb"
        }],
        uncertainty: "repository prose must remain quarantined",
        sourceIntentOnly: true
      }],
      diagnostics: [],
      summary: {
        confirmedConcernCount: 0,
        conditionalConcernCount: 1,
        unresolvedControlCount: 0,
        defaultDenyCount: 0,
        notAnalyzedCapabilities: [],
        conclusion: "withheld",
        conclusionReason: "not public"
      },
      truncated: false,
      analyzedWork: 5
    } as StaticSourceSecurityResult;

    const supabase = {
      formatVersion: 1,
      analysisId: "supabaseapp:aaaaaaaaaaaaaaaaaaaaaaaa",
      analysisHash: "d".repeat(64),
      generatedAt: "2026-07-30T09:00:00.000Z",
      sourceKind: "source_intent",
      limitation:
        "Static application source intent only; not runtime authentication, deployed credentials, request execution, RLS authorization, reachability, or production access.",
      identity: {
        workspace,
        catalogId: catalog.id,
        catalogContentId: catalog.contentId,
        securityAnalysisId: security.analysisId,
        extractorId: "supabase-js-application-linkage",
        extractorVersion: "0.1.0"
      },
      coverage: [{
        capabilityId: "final_application_linkage_summary",
        status: "supported",
        reasonCode: "ANALYSIS_COMPLETE"
      }],
      clients: [],
      databaseReferences: [],
      calls: [{
        callId: "call:aaaaaaaaaaaaaaaaaaaaaaaa",
        clientId: "client:aaaaaaaaaaaaaaaaaaaaaaaa",
        moduleId: "module:aaaaaaaaaaaaaaaaaaaaaaaa",
        path: "src/private/secret-client.ts",
        profileId: "node:test",
        apiName: "from",
        operation: "read",
        readBack: false,
        authEvidence: "session_capable",
        derivedContext: "server_session_capable",
        location: {
          path: "src/private/secret-client.ts",
          startLine: 10,
          startColumn: 2
        },
        target: {
          objectId: catalog.objects[0]?.id,
          candidateObjectIds: [catalog.objects[0]?.id ??
            "dbobject:aaaaaaaaaaaaaaaaaaaaaaaa"],
          objectKind: "relation",
          confidence: "confirmed"
        },
        dependencyObjectIds: [],
        controls: {
          securityAnalysisId: security.analysisId,
          capabilityIds: ["row_level_security"],
          findingIds: ["finding:aaaaaaaaaaaaaaaaaaaaaaaa"],
          complete: true
        },
        sourceIntentOnly: true
      }],
      diagnostics: [],
      truncated: false,
      analyzedWork: 6,
      conclusion: "linked"
    } as SupabaseApplicationLinkageResult;

    const nextjs = {
      formatVersion: 1,
      analysisId: "nextjs:aaaaaaaaaaaaaaaaaaaaaaaa",
      analysisHash: "e".repeat(64),
      generatedAt: "2026-07-30T09:00:00.000Z",
      sourceKind: "source_intent",
      limitation:
        "Static internal route, Server Action, Supabase-path, and test-relevance evidence only; not deployment, reachability, invocation, authentication, authorization, behavioral coverage, or test sufficiency.",
      identity: {
        workspace,
        typescriptGraphSnapshotId: generationId,
        supabaseApplicationAnalysisId: supabase.analysisId,
        extractorId: "nextjs-route-action-test-linkage",
        extractorVersion: "0.1.0"
      },
      coverage: [
        "route_files_templates_methods_runtime",
        "server_action_directives_exports_consumers",
        "entry_point_call_paths",
        "entry_point_supabase_linkage",
        "test_file_classification",
        "direct_test_subject_linkage",
        "literal_http_route_test_linkage"
      ].map((capabilityId) => ({
        capabilityId,
        status: "supported",
        reasonCode: "ANALYSIS_COMPLETE"
      })),
      projects: [],
      routeMethods: [{
        entryId: "route:aaaaaaaaaaaaaaaaaaaaaaaa",
        projectId: "nextproject:aaaaaaaaaaaaaaaaaaaaaaaa",
        appRoot: "app",
        path: "app/api/private/route.ts",
        internalTemplate: "/api/private",
        method: "GET",
        runtime: "nodejs",
        symbolName: "GET",
        symbolPath: "app/api/private/route.ts#GET",
        profileIds: profiles,
        location: {
          path: "app/api/private/route.ts",
          startLine: 1,
          startColumn: 1
        },
        sourceIntentOnly: true
      }],
      serverActions: [],
      entrySupabaseLinks: [{
        linkId: "entrylink:aaaaaaaaaaaaaaaaaaaaaaaa",
        entryId: "route:aaaaaaaaaaaaaaaaaaaaaaaa",
        supabaseCallId: "call:aaaaaaaaaaaaaaaaaaaaaaaa",
        profileId: "node:test",
        callPathEntityIds: ["symbol:aaaaaaaaaaaaaaaaaaaaaaaa"],
        callPathDepth: 1,
        confidence: "confirmed",
        targetObjectId: catalog.objects[0]?.id,
        dependencyObjectIds: [],
        securityControlIds: ["finding:aaaaaaaaaaaaaaaaaaaaaaaa"]
      }],
      directTestLinks: [{
        linkId: "testlink:aaaaaaaaaaaaaaaaaaaaaaaa",
        testPath: "tests/private/secret-route.test.ts",
        entryId: "route:aaaaaaaaaaaaaaaaaaaaaaaa",
        kind: "direct_import",
        confidence: "confirmed"
      }],
      diagnostics: [],
      truncated: false,
      analyzedWork: 7,
      conclusion: "linked"
    } as NextjsRouteActionTestResult;

    const contribution = mergePublicReportProjectionContributions([
      databaseCatalogReportContribution(catalog, binding),
      staticSecurityReportContribution(security, binding),
      supabaseApplicationReportContribution(supabase, binding),
      nextjsReportContribution(nextjs, binding)
    ]);
    const projection = projectPublicReportSource({
      identity: {
        generationId,
        projectId: workspace.projectId,
        canonicalRootHash: "f".repeat(64),
        revision: workspace.revision,
        worktreeId: workspace.worktreeId,
        overlayId: workspace.overlayId,
        stagedOverlayId: "overlay:stagedaaaaaaaaaaaaaaaaaa",
        unstagedOverlayId: "overlay:unstagedaaaaaaaaaaaaaaaa",
        profiles,
        analysisContextId: "source-only-v1",
        generatedAt: "2026-07-30T09:00:00.000Z",
        publishedAt: "2026-07-30T09:00:01.000Z",
        analysisIds: contribution.analysisIds,
        catalogIds: contribution.catalogIds
      },
      capabilityMatrix: contribution.capabilityMatrix,
      facts: contribution.facts,
      evidenceReferences: contribution.evidenceReferences,
      diagnostics: contribution.diagnostics,
      producerVersions: contribution.producerVersions,
      analyzedWork: contribution.analyzedWork
    });

    expect(projection.facts.map((value) => value.factKind)).toEqual(
      expect.arrayContaining([
        "database_object",
        "security_finding",
        "supabase_call",
        "nextjs_route",
        "test_relevance"
      ])
    );
    expect(projection.capabilityMatrix.map((value) => value.capabilityId))
      .toEqual(expect.arrayContaining([
        "database.object",
        "security.row_level_security",
        "application.supabase_call",
        "framework.nextjs_route",
        "framework.entry_call_path",
        "test.direct_relevance"
      ]));
    const serialized = JSON.stringify(projection);
    expect(serialized).not.toContain("CREATE TABLE");
    expect(serialized).not.toContain("raw policy predicate");
    expect(serialized).not.toContain("secret-client");
    expect(serialized).not.toContain("secret-route");
    expect(serialized).not.toContain("session_capable");
    expect(serialized).not.toContain("/api/private");
  });
});
