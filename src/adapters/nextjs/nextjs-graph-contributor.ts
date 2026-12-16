import { recordSite } from "../../core/application/relation-sites.js";
import type {
  AnalysisProfile,
  DependencyEdge,
  EntityId,
  Evidence,
  GraphEntity,
  RelationDiagnosticAggregate,
  RelationDiagnosticFacets,
  RelationDiagnosticPrimaryReason
} from "../../core/domain/index.js";
import type { InMemoryGraphBuilder } from "../../core/graph/in-memory-graph.js";
import type { GitWorkspaceSnapshot } from
  "../../core/workspace/git-workspace.js";
import {
  fileKey,
  moduleKey,
  symbolKey,
  testKey
} from "../../core/application/graph-keys.js";
import { SOURCE_FILE_READ_TEST_CONDITION } from "../../core/application/typescript-test-contributor.js";
import {
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
  type NextjsDirectTestLink,
  type NextjsRouteActionTestResult
} from "./nextjs-route-action-test-linkage-types.js";

export interface NextjsGraphContribution {
  readonly entryEntities: ReadonlyMap<string, GraphEntity>;
  readonly linkedSupabasePaths: number;
  readonly linkedTests: number;
  readonly unresolvedLinks: number;
  readonly relationDiagnostics: readonly RelationDiagnosticAggregate[];
  readonly truncated: boolean;
}

export const NEXTJS_ROUTE_ACTION_TEST_DIAGNOSTIC_PRODUCER_VERSION = "2";

export function nextResultIdentityDiagnosticReason(
  identityMatches: boolean
): RelationDiagnosticPrimaryReason | undefined {
  return identityMatches ? undefined : "NEXT_RESULT_IDENTITY_MISMATCH";
}

export function nextRouteDiagnosticReason(
  sourcePresent: boolean,
  profilePresent: boolean
): RelationDiagnosticPrimaryReason | undefined {
  return !sourcePresent
    ? "NEXT_ROUTE_SOURCE_ABSENT"
    : !profilePresent
      ? "NEXT_ROUTE_PROFILE_ABSENT"
      : undefined;
}

export function nextActionDiagnosticReason(
  sourcePresent: boolean,
  profilePresent: boolean
): RelationDiagnosticPrimaryReason | undefined {
  return !sourcePresent
    ? "NEXT_ACTION_SOURCE_ABSENT"
    : !profilePresent
      ? "NEXT_ACTION_PROFILE_ABSENT"
      : undefined;
}

export function nextSupabaseDiagnosticReason(input: {
  readonly entryPresent: boolean;
  readonly profilePresent: boolean;
  readonly queryPresent: boolean;
  readonly confidenceConfirmed: boolean;
}): RelationDiagnosticPrimaryReason | undefined {
  return !input.entryPresent
    ? "NEXT_SUPABASE_ENTRY_ABSENT"
    : !input.profilePresent
      ? "NEXT_SUPABASE_PROFILE_ABSENT"
      : !input.queryPresent
        ? "NEXT_SUPABASE_QUERY_ABSENT"
        : !input.confidenceConfirmed
          ? "NEXT_SUPABASE_CONFIDENCE_NOT_CONFIRMED"
          : undefined;
}

export function nextTestDiagnosticReason(input: {
  readonly entryPresent: boolean;
  readonly testPresent: boolean;
  readonly profilePresent: boolean;
}): RelationDiagnosticPrimaryReason | undefined {
  return !input.entryPresent
    ? "NEXT_TEST_ENTRY_ABSENT"
    : !input.testPresent
      ? "NEXT_TEST_ENTITY_ABSENT"
      : !input.profilePresent
        ? "NEXT_TEST_PROFILE_ABSENT"
        : undefined;
}

function diagnosticFacets(
  primaryReason: RelationDiagnosticPrimaryReason
): RelationDiagnosticFacets {
  const testReason = primaryReason.startsWith("NEXT_TEST_");
  return Object.freeze({
    referenceFamily: "framework_link",
    originClass: "workspace_input",
    languageFileFamily: "typescript_javascript",
    supportedBoundaryClass: "declared_partial",
    resolutionOutcome:
      primaryReason.endsWith("SOURCE_ABSENT") ||
        primaryReason.endsWith("ENTRY_ABSENT") ||
        primaryReason.endsWith("PROFILE_ABSENT")
        ? "source_absent"
        : primaryReason === "NEXT_SUPABASE_QUERY_ABSENT" ||
            primaryReason === "NEXT_TEST_ENTITY_ABSENT"
          ? "target_absent"
          : "unresolved",
    completenessImpact: "blocks_complete",
    safeLocationClass: testReason ? "call_site" : "framework_entry",
    boundsState: "within_bounds"
  });
}

function evidence(
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile,
  confidence: Evidence["confidence"],
  location: Evidence["location"],
  detail: string
): readonly Evidence[] {
  return [{
    kind: confidence === "confirmed" ? "resolved" : "inferred",
    confidence,
    extractorId: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
    extractorVersion: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
    revision: workspace.identity.revision,
    profile: profile.id,
    provenance: "static_source",
    validFrom: workspace.identity.generatedAt,
    stale: false,
    ...(location === undefined ? {} : { location }),
    detail
  }];
}

function testConfidence(
  link: NextjsDirectTestLink
): Evidence["confidence"] {
  return link.confidence;
}

export function contributeNextjsRouteActionTestLinkage(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  result: NextjsRouteActionTestResult
): NextjsGraphContribution {
  const identity = result.identity.workspace;
  const identityReason = nextResultIdentityDiagnosticReason(!(
    identity.projectId !== workspace.identity.projectId ||
    identity.revision !== workspace.identity.revision ||
    identity.worktreeId !== workspace.identity.worktreeId ||
    identity.overlayId !== workspace.identity.overlayId ||
    result.identity.typescriptGraphSnapshotId !== builder.snapshotId
  ));
  if (identityReason !== undefined) {
    const unresolvedLinks =
      result.routeMethods.length +
      result.serverActions.length +
      result.entrySupabaseLinks.length +
      result.directTestLinks.length;
    return {
      entryEntities: new Map(),
      linkedSupabasePaths: 0,
      linkedTests: 0,
      unresolvedLinks,
      relationDiagnostics: unresolvedLinks === 0
        ? Object.freeze([])
        : Object.freeze([Object.freeze({
          primaryReason: identityReason,
          count: unresolvedLinks,
          facets: diagnosticFacets(identityReason)
        })]),
      truncated: result.truncated
    };
  }
  const profileById = new Map<string, AnalysisProfile>(
    profiles.map((profile) => [profile.id, profile])
  );
  const entries = new Map<string, GraphEntity>();
  const locations = new Map<string, Evidence["location"]>();
  const entryProfiles = new Map<string, readonly string[]>();
  let linkedTests = 0;
  let unresolvedLinks = 0;
  const diagnosticCounts = new Map<RelationDiagnosticPrimaryReason, number>();
  const recordUnknown = (
    primaryReason: RelationDiagnosticPrimaryReason
  ): void => {
    unresolvedLinks += 1;
    diagnosticCounts.set(
      primaryReason,
      (diagnosticCounts.get(primaryReason) ?? 0) + 1
    );
  };

  const fileReadTests = new Map<EntityId, DependencyEdge[]>();
  if (result.routeMethods.length > 0) {
    for (const edge of builder.edgesOfRelation("tests")) {
      if (edge.condition !== SOURCE_FILE_READ_TEST_CONDITION) continue;
      const readers = fileReadTests.get(edge.target) ?? [];
      readers.push(edge);
      fileReadTests.set(edge.target, readers);
    }
  }

  for (const route of result.routeMethods) {
    const entity = builder.addEntity({
      key: `${workspace.identity.projectId}:route:${route.entryId}`,
      kind: "route",
      name: `${route.method} ${route.internalTemplate}`,
      attributes: {
        analysisId: result.analysisId,
        appRoot: route.appRoot,
        entryKind: "nextjs_route_method",
        internalTemplate: route.internalTemplate,
        method: route.method,
        nextProjectId: route.projectId,
        path: route.path,
        runtime: route.runtime,
        sourceIntentOnly: true
      }
    });
    entries.set(route.entryId, entity);
    locations.set(route.entryId, route.location);
    entryProfiles.set(route.entryId, route.profileIds);
    const routeFile = builder.findEntityByKey(fileKey(workspace.identity.projectId, route.path));
    for (const test of routeFile === undefined ? [] : fileReadTests.get(routeFile.id) ?? []) {
      const witnesses = test.evidence.filter((entry) => !entry.stale && route.profileIds.includes(entry.profile));
      if (witnesses.length === 0) continue;
      builder.addEdge({ source: test.source, target: entity.id, relation: "tests",
        condition: "nextjs-test-link:source_file_read",
        evidence: witnesses.map((entry) => ({
          ...entry, confidence: "may", extractorId: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
          extractorVersion: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
          detail: "Test reads this exact route source file. Coverage of the HTTP method is unverified."
        }))
      });
      linkedTests += 1;
    }
    const source = builder.findEntityByKey(
      symbolKey(
        workspace.identity.projectId,
        route.symbolPath,
        route.symbolName
      )
    );
    const profile = route.profileIds
      .map((profileId) => profileById.get(profileId))
      .find((item): item is AnalysisProfile => item !== undefined);
    const diagnosticReason = nextRouteDiagnosticReason(
      source !== undefined,
      profile !== undefined
    );
    if (diagnosticReason !== undefined) {
      recordUnknown(diagnosticReason);
      recordSite(builder, "nextjs_route_action_test", diagnosticReason, route.location, source?.id);
    } else {
      const admittedSource = source!;
      const admittedProfile = profile!;
      builder.addEdge({
        source: admittedSource.id,
        target: entity.id,
        relation: "exposes",
        evidence: evidence(
          workspace,
          admittedProfile,
          "confirmed",
          route.location,
          "Exact Next.js App Router method export to an internal route template."
        )
      });
      builder.addEdge({
        source: entity.id,
        target: admittedSource.id,
        relation: "calls",
        evidence: evidence(
          workspace,
          admittedProfile,
          "confirmed",
          route.location,
          "Next.js App Router dispatch invokes this exact named HTTP handler export."
        )
      });
    }
  }

  for (const action of result.serverActions) {
    const entity = builder.addEntity({
      key: `${workspace.identity.projectId}:api-operation:${action.entryId}`,
      kind: "api_operation",
      name: action.symbolName,
      attributes: {
        analysisId: result.analysisId,
        directiveScope: action.directiveScope,
        entryKind: "nextjs_server_action",
        exported: action.exportNames.length > 0,
        inline: action.inline,
        nextProjectId: action.projectId,
        path: action.path,
        sourceIntentOnly: true
      }
    });
    entries.set(action.entryId, entity);
    locations.set(action.entryId, action.location);
    entryProfiles.set(action.entryId, action.profileIds);
    const source = builder.findEntityByKey(
      symbolKey(
        workspace.identity.projectId,
        action.path,
        action.symbolName
      )
    ) ?? builder.findEntityByKey(
      moduleKey(workspace.identity.projectId, action.path)
    );
    const profile = action.profileIds
      .map((profileId) => profileById.get(profileId))
      .find((item): item is AnalysisProfile => item !== undefined);
    const diagnosticReason = nextActionDiagnosticReason(
      source !== undefined,
      profile !== undefined
    );
    if (diagnosticReason !== undefined) {
      recordUnknown(diagnosticReason);
      recordSite(builder, "nextjs_route_action_test", diagnosticReason, action.location, source?.id);
    } else {
      const admittedSource = source!;
      const admittedProfile = profile!;
      builder.addEdge({
        source: admittedSource.id,
        target: entity.id,
        relation: "exposes",
        evidence: evidence(
          workspace,
          admittedProfile,
          "confirmed",
          action.location,
          "Exact async Server Action directive and source identity."
        )
      });
      builder.addEdge({
        source: entity.id,
        target: admittedSource.id,
        relation: "calls",
        evidence: evidence(
          workspace,
          admittedProfile,
          "confirmed",
          action.location,
          "Next.js Server Action dispatch invokes this exact exported callable."
        )
      });
    }
  }

  let linkedSupabasePaths = 0;
  for (const link of result.entrySupabaseLinks) {
    const entry = entries.get(link.entryId);
    const profile = profileById.get(link.profileId);
    const query = builder.findEntityByKey([
      workspace.identity.projectId,
      "query",
      link.databaseReferenceId ?? link.supabaseCallId,
      link.profileId
    ].join(":"));
    const pathConfidence = link.pathConfidence ?? link.confidence;
    const diagnosticReason = nextSupabaseDiagnosticReason({
      entryPresent: entry !== undefined,
      profilePresent: profile !== undefined,
      queryPresent: query !== undefined,
      confidenceConfirmed: pathConfidence === "confirmed"
    });
    if (diagnosticReason !== undefined) {
      recordUnknown(diagnosticReason);
      recordSite(builder, "nextjs_route_action_test", diagnosticReason, locations.get(link.entryId), entry?.id);
      if (diagnosticReason !== "NEXT_SUPABASE_CONFIDENCE_NOT_CONFIRMED" ||
          pathConfidence !== "may") continue;
    }
    const admittedEntry = entry!;
    const admittedProfile = profile!;
    const admittedQuery = query!;
    builder.addEdge({
      source: admittedEntry.id,
      target: admittedQuery.id,
      relation: pathConfidence === "confirmed" ? "calls" : "may_call",
      evidence: evidence(
        workspace,
        admittedProfile,
        pathConfidence === "confirmed" ? "confirmed" : "may",
        locations.get(link.entryId),
        "Bounded current TypeScript call path from a Next.js entry point to the Supabase query site."
      )
    });
    linkedSupabasePaths += 1;
  }

  for (const link of result.directTestLinks) {
    const entry = entries.get(link.entryId);
    const test = builder.findEntityByKey(
      testKey(workspace.identity.projectId, link.testPath)
    );
    const profile = (entryProfiles.get(link.entryId) ?? [])
      .map((profileId) => profileById.get(profileId))
      .find((item): item is AnalysisProfile => item !== undefined);
    const diagnosticReason = nextTestDiagnosticReason({
      entryPresent: entry !== undefined,
      testPresent: test !== undefined,
      profilePresent: profile !== undefined
    });
    if (diagnosticReason !== undefined) {
      recordUnknown(diagnosticReason);
      recordSite(builder, "nextjs_route_action_test", diagnosticReason, locations.get(link.entryId), entry?.id);
      continue;
    }
    const admittedEntry = entry!;
    const admittedTest = test!;
    const admittedProfile = profile!;
    builder.addEdge({
      source: admittedTest.id,
      target: admittedEntry.id,
      relation: "tests",
      evidence: evidence(
        workspace,
        admittedProfile,
        testConfidence(link),
        undefined,
        link.kind === "literal_request"
          ? "Method-aware literal internal request relevance; not behavioral coverage."
          : "Direct static test-to-entry-point relevance; not test sufficiency."
      ),
      condition: `nextjs-test-link:${link.kind}`
    });
    linkedTests += 1;
  }

  return {
    entryEntities: entries,
    linkedSupabasePaths,
    linkedTests,
    unresolvedLinks,
    relationDiagnostics: Object.freeze(
      [...diagnosticCounts]
        .map(([primaryReason, count]) => Object.freeze({
          primaryReason,
          count,
          facets: diagnosticFacets(primaryReason)
        }))
        .sort((left, right) =>
          left.primaryReason < right.primaryReason
            ? -1
            : left.primaryReason > right.primaryReason
              ? 1
              : 0
        )
    ),
    truncated: result.truncated
  };
}
