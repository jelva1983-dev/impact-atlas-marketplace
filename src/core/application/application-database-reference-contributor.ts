import { recordSite } from "./relation-sites.js";
import type {
  ApplicationDatabaseReferenceAnalysis,
  UnboundApplicationDatabaseReferenceAnalysis
} from "../database/application-database-reference.js";
import type {
  AnalysisProfile,
  Evidence,
  ProjectGraph,
  RelationDiagnosticAggregate,
  RelationDiagnosticFacets,
  RelationDiagnosticPrimaryReason
} from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import { stableId } from "../infrastructure/hash.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import type { DatabaseGraphObject } from "./database-graph-contributor.js";
import { moduleKey } from "./graph-keys.js";

export interface ApplicationDatabaseReferenceContribution {
  readonly linkedReferences: number;
  readonly unresolvedReferences: number;
  readonly relationDiagnostics: readonly RelationDiagnosticAggregate[];
  readonly truncated: boolean;
}

export const SUPABASE_APPLICATION_DATABASE_DIAGNOSTIC_PRODUCER_VERSION = "3";

export function applicationDatabaseIdentityDiagnosticReason(
  identityMatches: boolean
): RelationDiagnosticPrimaryReason | undefined {
  return identityMatches
    ? undefined
    : "SUPABASE_ANALYSIS_IDENTITY_MISMATCH";
}

export function applicationDatabaseReferenceDiagnosticReason(input: {
  readonly profilePresent: boolean;
  readonly targetCount: number;
  readonly allTargetsPresent: boolean;
  readonly confidence: "confirmed" | "may" | "unknown";
  readonly terminalState?:
    ApplicationDatabaseReferenceAnalysis["references"][number]["terminalState"];
}): RelationDiagnosticPrimaryReason | undefined {
  return !input.profilePresent
    ? "SUPABASE_PROFILE_ABSENT"
    : input.terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED"
      ? "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED"
      : input.terminalState === "STATIC_UNRESOLVED"
        ? "SUPABASE_STATIC_TARGET_UNRESOLVED"
        : input.terminalState === "EXCLUDED_WITH_REASON"
          ? "SUPABASE_REFERENCE_CONFIDENCE_UNKNOWN"
    : input.targetCount === 0
      ? "SUPABASE_TARGET_SET_EMPTY"
      : !input.allTargetsPresent
        ? "SUPABASE_CATALOG_TARGET_ABSENT"
        : input.confidence === "unknown"
          ? "SUPABASE_REFERENCE_CONFIDENCE_UNKNOWN"
          : input.confidence === "may"
            ? "SUPABASE_REFERENCE_CONFIDENCE_MAY"
            : undefined;
}

function diagnosticFacets(
  primaryReason: RelationDiagnosticPrimaryReason
): RelationDiagnosticFacets {
  return Object.freeze({
    referenceFamily: "database_reference",
    originClass: "workspace_input",
    languageFileFamily: "typescript_javascript",
    supportedBoundaryClass:
      primaryReason === "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED"
        ? "declared_unsupported"
        : "declared_partial",
    resolutionOutcome:
      primaryReason === "SUPABASE_PROFILE_ABSENT"
        ? "source_absent"
        : primaryReason === "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED"
          ? "unresolved"
        : primaryReason === "SUPABASE_TARGET_SET_EMPTY" ||
            primaryReason === "SUPABASE_CATALOG_TARGET_ABSENT" ||
            primaryReason === "SUPABASE_STATIC_TARGET_UNRESOLVED"
          ? "target_absent"
          : "unresolved",
    completenessImpact: "blocks_complete",
    safeLocationClass: "call_site",
    boundsState: "within_bounds"
  });
}

function evidence(
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile,
  reference: ApplicationDatabaseReferenceAnalysis["references"][number],
  boundToCatalog = true
): readonly Evidence[] {
  return [{
    kind: !boundToCatalog ? "extracted" : reference.confidence === "confirmed" ? "resolved" : "ambiguous",
    confidence: boundToCatalog ? reference.confidence : "confirmed",
    extractorId: "application-database-reference-contributor",
    extractorVersion: "0.1.0",
    revision: workspace.identity.revision,
    profile: profile.id,
    provenance: "static_source",
    sourceTruthClass: "SOURCE_APPLICATION_REFERENCE",
    validFrom: workspace.identity.generatedAt,
    stale: false,
    location: reference.location,
    detail: boundToCatalog
      ? "Bounded application source reference to an immutable database catalog object."
      : "The static query site has no proven database catalog association."
  }];
}

export function contributeApplicationDatabaseReferences(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  databaseObjects: readonly DatabaseGraphObject[],
  analyses: readonly (ApplicationDatabaseReferenceAnalysis | UnboundApplicationDatabaseReferenceAnalysis)[],
  typescriptGraph?: ProjectGraph
): ApplicationDatabaseReferenceContribution {
  const profileById = new Map<string, AnalysisProfile>(profiles.map((profile) => [
    profile.id,
    profile
  ]));
  const objectById = new Map(databaseObjects.map((entry) => [
    `${entry.catalog.id}\u0000${entry.object.id}`,
    entry
  ]));
  const symbolByOwnerId = new Map<string, ProjectGraph["entities"][number] | null>();
  for (const entity of typescriptGraph?.entities ?? []) {
    if (
      entity.kind !== "symbol" ||
      typeof entity.attributes.path !== "string"
    ) {
      continue;
    }
    const key = stableId("supabase-symbol", `${entity.attributes.path}\u0000${entity.name}`);
    // Repeated names in nested scopes cannot identify a unique owner.
    const prior = symbolByOwnerId.get(key);
    symbolByOwnerId.set(key, prior === undefined || prior?.id === entity.id ? entity : null);
  }
  let linkedReferences = 0;
  let unresolvedReferences = 0;
  const diagnosticCounts = new Map<RelationDiagnosticPrimaryReason, number>();
  const recordUnknown = (
    primaryReason: RelationDiagnosticPrimaryReason,
    count = 1
  ): void => {
    if (
      !Number.isSafeInteger(count) || count < 0 ||
      unresolvedReferences > Number.MAX_SAFE_INTEGER - count
    ) {
      throw new RangeError(
        "Application database unresolved count exceeds safe integer bounds."
      );
    }
    if (count === 0) return;
    unresolvedReferences += count;
    const current = diagnosticCounts.get(primaryReason) ?? 0;
    if (current > Number.MAX_SAFE_INTEGER - count) {
      throw new RangeError(
        "Application database diagnostic count exceeds safe integer bounds."
      );
    }
    diagnosticCounts.set(primaryReason, current + count);
  };
  let truncated = analyses.some((analysis) => analysis.truncated);
  for (const analysis of analyses) {
    const identityReason = applicationDatabaseIdentityDiagnosticReason(!(
      analysis.workspace.projectId !== workspace.identity.projectId ||
      analysis.workspace.revision !== workspace.identity.revision ||
      analysis.workspace.worktreeId !== workspace.identity.worktreeId ||
      analysis.workspace.overlayId !== workspace.identity.overlayId
    ));
    if (identityReason !== undefined) {
      recordUnknown(
        identityReason,
        analysis.references.length
      );
      continue;
    }
    for (const reference of analysis.references) {
      const profile = profileById.get(reference.profileId);
      const targetIds = [
        ...(reference.targetObjectId === undefined
          ? []
          : [reference.targetObjectId]),
        ...reference.dependencyObjectIds
      ].filter((value, index, values) => values.indexOf(value) === index);
      const targets = targetIds.map((objectId) =>
        objectById.get(`${analysis.catalogId}\u0000${objectId}`)
      );
      const diagnosticReason = applicationDatabaseReferenceDiagnosticReason({
        profilePresent: profile !== undefined,
        targetCount: targets.length,
        allTargetsPresent: targets.every((target) => target !== undefined),
        confidence: reference.confidence,
        terminalState: reference.terminalState
      });
      if (profile === undefined) {
        if (diagnosticReason !== undefined) {
          recordUnknown(diagnosticReason);
          recordSite(builder, "supabase_application_database", diagnosticReason, reference.location);
        }
        continue;
      }
      const admittedProfile = profile;
      const query = builder.addEntity({
        key: [
          workspace.identity.projectId,
          "query",
          reference.callId,
          reference.profileId
        ].join(":"),
        kind: "query",
        name:
          `${reference.path}:${reference.location.startLine}:` +
          reference.apiClass,
        attributes: {
          analysisId: analysis.analysisId,
          apiClass: reference.apiClass,
          ...(analysis.catalogId === undefined
            ? { catalogAssociation: "unproven" }
            : { catalogId: analysis.catalogId }),
          contextClass: reference.contextClass,
          path: reference.path,
          profileId: reference.profileId,
          securityControlCount: reference.securityControlIds.length,
          sourceAnalysisId: analysis.sourceAnalysisId,
          sourceTruthClass: "SOURCE_APPLICATION_REFERENCE",
          status: reference.terminalState,
          terminalState: reference.terminalState,
          targetKind: reference.targetKind,
          ...(reference.targetSchema === undefined
            ? {}
            : { targetSchema: reference.targetSchema }),
          ...(reference.targetName === undefined
            ? {}
            : { targetName: reference.targetName }),
          ...(reference.observedArgumentCount === undefined
            ? {}
            : { observedArgumentCount: reference.observedArgumentCount }),
          ...(reference.argumentShape === undefined
            ? {}
            : { argumentShape: reference.argumentShape }),
          ...(reference.argumentNames === undefined
            ? {}
            : { argumentNames: JSON.stringify(reference.argumentNames) }),
          ...(reference.argumentValueKinds === undefined
            ? {}
            : { argumentValueKinds: JSON.stringify(reference.argumentValueKinds) }),
          ...(reference.fieldNames === undefined
            ? {}
            : { fieldNames: JSON.stringify(reference.fieldNames) }),
          operation: reference.operation,
          ...(reference.exclusionReason === undefined
            ? {}
            : { exclusionReason: reference.exclusionReason }),
          ...(reference.callerWitness === undefined ? {} : {
            callerWitnessPath: reference.callerWitness.path,
            callerWitnessLine: reference.callerWitness.startLine
          }),
          targetCount: targets.length
        }
      });
      const symbol = reference.ownerSymbolId === undefined
        ? undefined
        : symbolByOwnerId.get(reference.ownerSymbolId);
      const scopedSymbol = symbol?.attributes.path === reference.path
        ? symbol
        : undefined;
      const source = scopedSymbol ?? builder.findEntityByKey(
        moduleKey(workspace.identity.projectId, reference.path)
      );
      if (diagnosticReason !== undefined) {
        recordUnknown(diagnosticReason);
        // Keep the unresolved attempt. Only pass IDs admitted in this catalog
        // and graph. The source of a contains edge can also be a module.
        const candidates = targets.flatMap(t => t ? [t.entity.id] : []);
        const owner = scopedSymbol ? "symbol" : source ? "module" : "unattributed";
        const detail = candidates.length > 8 ? "partial_candidates" :
          candidates.length ? "catalog_candidates" : "no_catalog_candidate";
        recordSite(builder, "supabase_application_database", diagnosticReason, reference.location,
          source?.id, owner + "_" + detail, candidates);
      }
      if (source !== undefined) {
        builder.addEdge({
          source: source.id,
          target: query.id,
          relation: "contains",
          evidence: evidence(workspace, admittedProfile, reference, analysis.catalogId !== undefined)
        });
      }
      for (const [index, target] of targets.entries()) {
        if (target === undefined) continue;
        builder.addEdge({
          source: query.id,
          target: target.entity.id,
          relation: index === 0 ? reference.operation : "reads",
          ...(reference.callerWitness === undefined ? {} : {
            condition: "Default client branch witnessed at " +
              reference.callerWitness.path + ":" + reference.callerWitness.startLine
          }),
          evidence: evidence(workspace, admittedProfile, reference)
        });
      }
      if (
        reference.terminalState === "LINKED" &&
        diagnosticReason === undefined
      ) {
        linkedReferences += 1;
      }
    }
  }
  return {
    linkedReferences,
    unresolvedReferences,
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
    truncated
  };
}
