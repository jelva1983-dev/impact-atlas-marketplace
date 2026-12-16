import { recordSite } from "../../../core/application/relation-sites.js";
import { GENERATED_TYPES_DIAGNOSTIC_PRODUCER } from "../../../core/domain/relation-diagnostics.js";
import { standaloneRoutineReferences, standaloneRoutineVersion } from "./standalone-routine-references.js";
import {
  analyzeNextjsRouteActionTestLinkage,
  contributeNextjsRouteActionTestLinkage,
  NEXTJS_ROUTE_ACTION_TEST_DIAGNOSTIC_PRODUCER_VERSION,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
  type NextjsLinkageSource
} from "../../nextjs/index.js";
import { discoverNextProjects } from "../../nextjs/nextjs-source-model.js";
import ts from "typescript";
import {
  analysisContextIdForDatabaseCatalogs,
  type AtlasGraphExtension,
  type IndexPerformancePhase,
  type IndexPerformancePhaseName
} from "../../../core/index.js";
import type {
  RefreshFailureObserver
} from "../../../core/application/refresh-failure-observer.js";
import { createTypeScriptProjectResolver } from
  "../../../core/extraction/typescript-project-resolver.js";
import type { TypeScriptExternalCallTarget } from "../../../core/extraction/typescript-extractor.js";
import {
  contributeApplicationDatabaseReferences,
  SUPABASE_APPLICATION_DATABASE_DIAGNOSTIC_PRODUCER_VERSION
} from "../../../core/application/application-database-reference-contributor.js";
import type { DatabaseCatalog } from "../../../core/database/index.js";
import type {
  AnalysisProfile,
  ExtractorCoverage,
  ParseFailure,
  RelationDiagnosticAggregate
} from "../../../core/domain/index.js";
import { parseProfiles } from "../../../core/domain/profile.js";
import { sha256 } from "../../../core/infrastructure/hash.js";
import { admitPostgresBaseline, historicalPostgresBaselineId, readHistoricalPostgresBaseline } from
  "./postgres-migration-source.js";
import { contributeNodePostgresMigrationLinks, discoverNodePostgresMigrations, NODE_POSTGRES_MIGRATION_LINK_VERSION } from "./node-postgres-migrations.js";
import { connectionCatalogsForQueries } from "./postgres-connection-catalogs.js";
import { prepareNodeHttpExtension } from "../../../core/application/node-http-contributor.js";
import {
  MAX_LARGE_JAVASCRIPT_FILE_BYTES, readBoundedTypeScriptSource, readBoundedWorkspaceUtf8
} from "../../../core/workspace/bounded-workspace-file.js";
import type {
  GitWorkspaceSnapshot,
  WorkspaceInput
} from "../../../core/workspace/git-workspace.js";
import {
  analyzeSupabaseJsApplicationLinkage,
  isSupabaseColumnContractAdmitted,
  projectSupabaseApplicationDatabaseReferences
} from "./supabase-js-application-linkage.js";
import {
  SUPABASE_JS_APPLICATION_LINKAGE_ID,
  SUPABASE_JS_APPLICATION_LINKAGE_VERSION,
  type SupabaseApplicationModuleResolution,
  type SupabaseApplicationLinkageResult,
  type SupabaseApplicationSource
} from "./supabase-js-application-linkage-types.js";
import {
  contributeSupabaseApplicationPaths,
  SUPABASE_APPLICATION_PATH_COMPOSITION_VERSION
} from "./supabase-application-path-contributor.js";
import {
  POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
  POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
  POSTGRES_SOURCE_INTENT_REDUCER_ID,
  POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
  reduceSupabaseSourceIntent,
  type PostgresSourceIntentReductionResult
} from "./postgres-source-intent-reducer.js";
import {
  analyzeSupabaseSourceSecurity
} from "./supabase-source-security-analyzer.js";
import {
  analyzeSupabaseGeneratedDatabaseTypes,
  contributeSupabaseGeneratedDatabaseTypes,
  supabaseGeneratedDatabaseTypeCoverage,
  SUPABASE_GENERATED_DATABASE_TYPES_ID,
  SUPABASE_GENERATED_DATABASE_TYPES_VERSION
} from "./supabase-generated-database-types.js";
import {
  analyzePostgresSourceCatalogReconciliation,
  buildSourceCatalogReconciliationReceipts,
  contributePostgresSourceCatalogReconciliation,
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION
} from "./postgres-source-catalog-reconciliation.js";
import {
  discoverSupabaseProjects
} from "./supabase-project-discovery.js";
import type {
  SupabaseProjectDiscoveryResult
} from "./supabase-project-types.js";

const MAX_APPLICATION_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_APPLICATION_SOURCE_SET_BYTES = 128 * 1024 * 1024;

const REDUCER_LIMITS = Object.freeze({
  maxOperations: 100_000,
  maxObjects: 50_000,
  maxEvidencePerObject: 256,
  maxDiagnostics: 10_000,
  maxSerializedBytes: 64 * 1024 * 1024
});

function exactDiagnosticTotal(
  aggregates: readonly RelationDiagnosticAggregate[]
): number {
  let total = 0;
  for (const aggregate of aggregates) {
    if (
      !Number.isSafeInteger(aggregate.count) ||
      aggregate.count < 0 ||
      total > Number.MAX_SAFE_INTEGER - aggregate.count
    ) {
      throw new RangeError(
        "PostgreSQL source-intent diagnostic count exceeds safe integer bounds."
      );
    }
    total += aggregate.count;
  }
  return total;
}

export interface BuiltInSourceIntentPreparation {
  readonly analysisContextId: string;
  readonly postgresBaselineId?: string;
  readonly catalogs: readonly DatabaseCatalog[];
  readonly discovery: SupabaseProjectDiscoveryResult;
  readonly reductions: readonly PostgresSourceIntentReductionResult[];
  readonly graphExtensions: readonly AtlasGraphExtension[];
  readonly performance: readonly IndexPerformancePhase[];
}

function performancePhase(
  phase: IndexPerformancePhaseName,
  durationMs: number,
  counts: Readonly<Record<string, number>> = {}
): IndexPerformancePhase {
  return Object.freeze({
    phase,
    durationMs: Math.max(0, Math.round(durationMs * 1_000) / 1_000),
    counts: Object.freeze({ ...counts })
  });
}

function isApplicationSource(input: WorkspaceInput): boolean {
  return input.state === "present" &&
    /(?:\.[cm]?[jt]sx?|package(?:-lock)?\.json)$/iu.test(input.path);
}

function isSupabaseCandidate(source: NextjsLinkageSource): boolean {
  if (/(?:^|\/)package(?:-lock)?\.json$/iu.test(source.path)) {
    return /^(?:package(?:-lock)?\.json|(?:apps|packages)\/[^/]+\/package(?:-lock)?\.json)$/iu
      .test(source.path);
  }
  return /['"]@supabase\/(?:supabase-js|ssr|auth-helpers-nextjs)['"]/u.test(source.content) || (
    /\b(?:supabase|create(?:Browser|Server|Service)?Client)\b/u.test(source.content) &&
    /\.\s*(?:from|rpc)\s*\(\s*['"]/u.test(source.content)
  ) || (
    /^(?:src|app|pages|apps|packages)\//u.test(source.path) &&
    /@supabase|\bsupabase\b|create(?:Browser|Server|Service)?Client|\.rpc\s*\(/u
      .test(source.content)
  );
}

export function readApplicationSources(
  workspace: GitWorkspaceSnapshot
): {
  readonly sources: readonly NextjsLinkageSource[];
  readonly failures: readonly ParseFailure[];
  readonly truncated: boolean;
} {
  const sources: NextjsLinkageSource[] = [];
  const failures: ParseFailure[] = [];
  const deferred: WorkspaceInput[] = [];
  const root = workspace.identity.root;
  let totalBytes = 0;
  let truncated = false;
  const admit = (input: WorkspaceInput, read: ReturnType<typeof readBoundedTypeScriptSource>) => {
    if ("code" in read) {
      failures.push({
        path: input.path,
        extractorId: "built-in-application-source-admission",
        message: `${read.code}: ${read.message}`
      });
      return;
    }
    if (totalBytes + read.buffer.byteLength > MAX_APPLICATION_SOURCE_SET_BYTES) {
      truncated = true;
      failures.push({
        path: input.path,
        extractorId: "built-in-application-source-admission",
        message: "Application source-set byte limit reached."
      });
      return;
    }
    totalBytes += read.buffer.byteLength;
    sources.push({
      path: input.path,
      content: read.text,
      contentHash: sha256(read.text)
    });
  };

  const largeJavaScript = /\.(?:[cm]?js|jsx)$/iu;
  for (const input of workspace.inputs.filter(isApplicationSource)) {
    const isJson = /\.json$/iu.test(input.path);
    if (input.utf16Bom && !isJson) {
      deferred.push(input);
      continue;
    }
    const read = isJson
      ? readBoundedWorkspaceUtf8(input, root, MAX_APPLICATION_SOURCE_BYTES)
      : readBoundedTypeScriptSource(input, root, MAX_APPLICATION_SOURCE_BYTES);
    if ("code" in read && read.code === "input_too_large" && largeJavaScript.test(input.path)) deferred.push(input);
    else admit(input, read);
  }
  // Newly eligible inputs consume the remainder after the original source set.
  for (const input of deferred) {
    const limit = largeJavaScript.test(input.path) ? MAX_LARGE_JAVASCRIPT_FILE_BYTES : MAX_APPLICATION_SOURCE_BYTES;
    admit(input, readBoundedTypeScriptSource(input, root, limit));
  }
  return { sources, failures, truncated };
}

function collectSupabaseSources(
  workspace: GitWorkspaceSnapshot,
  sources: readonly NextjsLinkageSource[]
): {
  readonly sources: readonly SupabaseApplicationSource[];
  readonly moduleResolutions: readonly SupabaseApplicationModuleResolution[];
} {
  const sourceByPath = new Map(sources.map((source) => [source.path, source]));
  const inputByPath = new Map(
    workspace.inputs
      .filter((input) => input.state === "present")
      .map((input) => [input.path, input])
  );
  const resolver = createTypeScriptProjectResolver(
    workspace,
    [...inputByPath.values()]
  );
  const selected = new Map(
    sources.filter(isSupabaseCandidate).map((source) => [source.path, source])
  );
  const queue = [...selected.values()];
  const moduleResolutions = new Map<string, SupabaseApplicationModuleResolution>();
  function* resolvedImports(source: NextjsLinkageSource) {
    if (!/\.(?:[cm]?[jt]sx?)$/iu.test(source.path)) return;
    const input = inputByPath.get(source.path);
    if (!input) return;
    for (const imported of ts.preProcessFile(source.content, true, true).importedFiles) {
      const { workspacePath } = resolver.resolve(imported.fileName, input);
      const target = workspacePath === undefined ? undefined : sourceByPath.get(workspacePath);
      if (target) yield { target, specifier: imported.fileName };
    }
  }
  const remember = (source: NextjsLinkageSource, target: NextjsLinkageSource, specifier: string) => {
    moduleResolutions.set(`${source.path}\u0000${specifier}`, {
      containingPath: source.path, moduleSpecifier: specifier, workspacePath: target.path
    });
  };
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const source = queue[cursor]!;
    for (const { target, specifier } of resolvedImports(source)) {
      remember(source, target, specifier);
      if (!selected.has(target.path)) {
        selected.set(target.path, target);
        queue.push(target);
      }
    }
  }
  const possibleFallbacks = new Set(queue.filter(source => source.content.includes("??") &&
    /\brpc\b/u.test(source.content)).map(source => source.path));
  if (possibleFallbacks.size > 0) {
    // A caller can prove the fallback without importing Supabase itself.
    // Admit direct callers without extending the outgoing closure of their other imports.
    for (const source of sources) {
      if (selected.has(source.path) || !/\bimport\b/u.test(source.content)) continue;
      for (const { target, specifier } of resolvedImports(source)) {
        if (!possibleFallbacks.has(target.path)) continue;
        selected.set(source.path, source);
        remember(source, target, specifier);
      }
    }
  }
  return {
    sources: [...selected.values()].sort((left, right) =>
      left.path.localeCompare(right.path)
    ),
    moduleResolutions: [...moduleResolutions.values()].sort((left, right) =>
      `${left.containingPath}\u0000${left.moduleSpecifier}`.localeCompare(
        `${right.containingPath}\u0000${right.moduleSpecifier}`
      )
    )
  };
}

function coverage(
  id: string,
  version: string,
  subject: string,
  partial: boolean,
  partialDetail = "Bounded static analysis preserved explicit incomplete or withheld receipts."
): ExtractorCoverage {
  return {
    extractorId: id,
    extractorVersion: version,
    subject,
    status: partial ? "partial" : "supported",
    ...(partial
      ? { detail: partialDetail }
      : {})
  };
}

/**
 * Prepares built-in database, Supabase application, and Next.js projections
 * from one already-discovered immutable workspace. No application code or SQL
 * is executed and no database connection is opened.
 */
export function prepareBuiltInSourceIntent(
  workspace: GitWorkspaceSnapshot,
  profileValues: readonly string[] = ["node:development"],
  observer?: RefreshFailureObserver
): BuiltInSourceIntentPreparation {
  observer?.enter("source_intent_preparation", "database_discovery");
  const profiles = parseProfiles(profileValues);
  const discoveryProfile = profiles[0];
  if (discoveryProfile === undefined) {
    throw new TypeError("Built-in source-intent analysis requires a profile.");
  }
  const discoveryStarted = performance.now();
  const baseline = readHistoricalPostgresBaseline(
    workspace.identity.root, process.env.IMPACT_ATLAS_POSTGRES_BASELINE_JSON
  );
  const postgresBaselineId = historicalPostgresBaselineId(baseline);
  const migrationInputs = admitPostgresBaseline(workspace, baseline);
  const discoveryOptions = {
    root: workspace.identity.root,
    revision: workspace.identity.revision,
    profile: discoveryProfile.id,
    validFrom: workspace.identity.generatedAt,
    ...(baseline?.placements === undefined ? {} : { migrationPlacements: baseline.placements }),
    allowDeterministicPartial: true
  };
  const supabaseDiscovery = discoverSupabaseProjects(migrationInputs, discoveryOptions);
  const context = {
    kind: "workspace" as const,
    projectId: workspace.identity.projectId,
    revision: workspace.identity.revision,
    worktreeId: workspace.identity.worktreeId,
    overlayId: workspace.identity.overlayId,
    profiles: profiles.map((profile) => profile.id)
  };
  const sourceReadStarted = performance.now();
  const sourceSet = readApplicationSources(workspace);
  const sourceReadDurationMs = performance.now() - sourceReadStarted;
  const nativeDiscovery = discoverNodePostgresMigrations(migrationInputs, sourceSet.sources, discoveryOptions,
    new Set(supabaseDiscovery.projects.flatMap(project => project.migrations.map(migration => migration.path))));
  const discovery = { ...supabaseDiscovery, projects: [...supabaseDiscovery.projects, ...nativeDiscovery],
    complete: supabaseDiscovery.complete && nativeDiscovery.every(project => project.complete) };
  const discoveryDurationMs = performance.now() - discoveryStarted - sourceReadDurationMs;
  const nodeHttp = prepareNodeHttpExtension(sourceSet.sources);
  const generatedTypes = analyzeSupabaseGeneratedDatabaseTypes(
    sourceSet.sources
  );
  const catalogReconciliation = analyzePostgresSourceCatalogReconciliation(
    sourceSet.sources
  );
  const moduleDiscoveryStarted = performance.now();
  const supabaseSourceSet = collectSupabaseSources(workspace, sourceSet.sources);
  const moduleDiscoveryDurationMs = performance.now() - moduleDiscoveryStarted;
  observer?.complete("source_intent_preparation", {
    processedInputCount: workspace.inputs.length,
    payloadSizeCounters: {
      applicationSourceCount: sourceSet.sources.length,
      applicationSourceFailures: sourceSet.failures.length,
      sourceIntentProjects: discovery.projects.length
    },
    configuredHardBounds: {
      applicationSourceFileBytes: MAX_LARGE_JAVASCRIPT_FILE_BYTES,
      applicationSourceSetBytes: MAX_APPLICATION_SOURCE_SET_BYTES,
      sourceIntentSerializedBytes: REDUCER_LIMITS.maxSerializedBytes
    }
  });
  observer?.enter("source_intent_reduction", "postgresql_migration_parsing_reduction");
  const reductionStarted = performance.now();
  const reductions = discovery.projects.map((project) =>
    reduceSupabaseSourceIntent({
      project,
      workspaceInputs: migrationInputs,
      root: workspace.identity.root,
      context,
      generatedAt: workspace.identity.generatedAt,
      limits: REDUCER_LIMITS
    })
  );
  const reductionDurationMs = performance.now() - reductionStarted;
  observer?.complete("source_intent_reduction", {
    payloadSizeCounters: {
      sourceIntentReductionCount: reductions.length
    }
  });
  const admittedReductions: PostgresSourceIntentReductionResult[] = [];
  const catalogsByRoot = new Map<string, DatabaseCatalog[]>();
  const boundApplications: SupabaseApplicationLinkageResult[] = [];
  const catalogAssociationRequired = supabaseDiscovery.projects.length > 1;
  let unboundApplication: SupabaseApplicationLinkageResult | undefined;
  const externalTypeScriptCalls: TypeScriptExternalCallTarget[] = [];
  observer?.enter("application_linkage", "framework_application_analysis");
  const applicationAnalysisStarted = performance.now();
  for (const [index, project] of discovery.projects.entries()) {
    const reduction = reductions[index];
    if (
      reduction === undefined ||
      reduction.catalog === undefined ||
      reduction.snapshot === undefined ||
      reduction.truncated
    ) {
      continue;
    }
    admittedReductions.push(reduction);
    const catalogsForRoot = catalogsByRoot.get(project.rootPath) ?? [];
    catalogsForRoot.push(reduction.catalog);
    catalogsByRoot.set(project.rootPath, catalogsForRoot);
    if (project.dialect === "postgresql") continue;
    if (unboundApplication !== undefined) continue;
    const securityAnalysis = analyzeSupabaseSourceSecurity({
      project,
      reduction,
      limits: {
        maxAggregateWork: 1_000_000,
        maxSerializedBytes: 64 * 1024 * 1024
      }
    });
    const application = analyzeSupabaseJsApplicationLinkage({
      workspace: context,
      profiles,
      sources: supabaseSourceSet.sources,
      moduleResolutions: supabaseSourceSet.moduleResolutions,
      generatedColumnContracts: generatedTypes.facts
        .filter((fact) => fact.family === "Tables")
        .map((fact) => ({
          schema: fact.schema,
          table: fact.name,
          columns: fact.columns.map((column) => column.name)
         })).filter(isSupabaseColumnContractAdmitted),
      catalog: reduction.catalog,
      securityAnalysis,
      onExternalCallTarget(target) {
        if (externalTypeScriptCalls.length < 100_000) externalTypeScriptCalls.push(target);
      },
      limits: {
        maxFactories: 8_000,
        maxWrappers: 20_000,
        maxWrapperDepth: 32,
        maxClients: 40_000,
        maxAliases: 80_000,
        maxCalls: 100_000,
        maxTargets: 200_000,
        maxDiagnostics: 8_000,
        maxLinks: 1_000_000,
        maxSerializedBytes: 256 * 1024 * 1024,
        maxAggregateWork: 20_000_000
      }
    });
    if (catalogAssociationRequired) unboundApplication = application;
    else boundApplications.push(application);
  }
  const references = unboundApplication === undefined
    ? boundApplications.map((application) => projectSupabaseApplicationDatabaseReferences(application))
    : [projectSupabaseApplicationDatabaseReferences(unboundApplication, false)];
  const applicationAnalysisDurationMs =
    performance.now() - applicationAnalysisStarted;
  observer?.complete("application_linkage", {
    payloadSizeCounters: {
      preparedApplicationProjects: boundApplications.length + (unboundApplication === undefined ? 0 : 1),
      linkedApplicationSourceCount: supabaseSourceSet.sources.length
    }
  });
  const performancePhases = Object.freeze([
    performancePhase("built_in_database_discovery", discoveryDurationMs, {
      projects: discovery.projects.length
    }),
    performancePhase("application_source_read_hash", sourceReadDurationMs, {
      sources: sourceSet.sources.length,
      failures: sourceSet.failures.length
    }),
    performancePhase("framework_module_discovery", moduleDiscoveryDurationMs, {
      sources: supabaseSourceSet.sources.length,
      resolutions: supabaseSourceSet.moduleResolutions.length
    }),
    performancePhase(
      "postgresql_migration_parsing_reduction",
      reductionDurationMs,
      { projects: reductions.length }
    ),
    performancePhase("framework_application_analysis", applicationAnalysisDurationMs, {
      projects: boundApplications.length + (unboundApplication === undefined ? 0 : 1),
      sources: supabaseSourceSet.sources.length
    })
  ]);
  const catalogs = admittedReductions.map((reduction) => reduction.catalog as DatabaseCatalog);
  const analysisContextId = analysisContextIdForDatabaseCatalogs(catalogs);
  const hasStandaloneNext = boundApplications.length === 0 &&
    discoverNextProjects(sourceSet.sources).length > 0;
  const missingCatalogs = reductions.filter((item) => item.catalog === undefined || item.truncated);
  const hasSupabaseProjects = supabaseDiscovery.projects.length > 0;
  const migrationPaths = new Set(discovery.projects.flatMap(project => project.migrations.map(migration => migration.path)));
  const hasStandaloneSql = workspace.inputs.some(input => input.state === "present" &&
    input.path.toLowerCase().endsWith(".sql") && !migrationPaths.has(input.path));
  if (!hasStandaloneSql && !hasStandaloneNext && admittedReductions.length === 0 && missingCatalogs.length === 0) {
    return { analysisContextId, ...(postgresBaselineId === undefined ? {} : { postgresBaselineId }),
      catalogs, discovery, reductions, graphExtensions: nodeHttp ? [nodeHttp] : [], performance: performancePhases };
  }
  const claimedPaths = sourceSet.sources.map((source) => source.path);
  const connectionCatalogs = connectionCatalogsForQueries(sourceSet.sources, catalogsByRoot);
  const extension: AtlasGraphExtension = {
    ...(connectionCatalogs !== undefined ? {applicationQueryConnectionCatalogs:connectionCatalogs} :
      catalogs.length === 1 && nativeDiscovery.length === 1 && supabaseDiscovery.projects.length === 0
      ? { inferredApplicationQueryCatalogId: catalogs[0]!.id } : {}),
    snapshotKeys: [
      `postgres-standalone-routines@${standaloneRoutineVersion}`,
      `node-postgres-migration-link@${NODE_POSTGRES_MIGRATION_LINK_VERSION}`,
      `${POSTGRES_SOURCE_INTENT_REDUCER_ID}@${POSTGRES_SOURCE_INTENT_REDUCER_VERSION}`,
      `${SUPABASE_GENERATED_DATABASE_TYPES_ID}@${SUPABASE_GENERATED_DATABASE_TYPES_VERSION}`,
      `${POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID}@${POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION}`,
      `${SUPABASE_JS_APPLICATION_LINKAGE_ID}@${SUPABASE_JS_APPLICATION_LINKAGE_VERSION}`,
      `supabase-application-path-composition@${SUPABASE_APPLICATION_PATH_COMPOSITION_VERSION}`,
      `${NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID}@${NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION}`
    ],
    claimedPaths,
    externalTypeScriptCalls,
    contribute({ builder, workspace: current, profiles: currentProfiles, databaseObjects }) {
      const linkNativeMigrations = () => contributeNodePostgresMigrationLinks({
        builder, workspace: current, profiles: currentProfiles, databaseObjects
      }, nativeDiscovery);
      const typescriptGraph = builder.build();
      const catalogFailures: ExtractorCoverage[] = missingCatalogs.map((reduction) => ({
        extractorId: POSTGRES_SOURCE_INTENT_REDUCER_ID,
        extractorVersion: POSTGRES_SOURCE_INTENT_REDUCER_VERSION,
        subject: "PostgreSQL source-intent catalog",
        status: "failed",
        detail: reduction.diagnostics.map((item) => item.code).slice(0, 8).join(", ")
      }));
      const contributeNext = () => {
        let nextUnresolved = 0;
        const nextRelationDiagnostics: RelationDiagnosticAggregate[] = [];
        let nextTruncated = false;
        let nextPartial = false;
         const nextApplications = hasStandaloneNext ? [undefined] : boundApplications;
        for (const application of nextApplications) {
          const result = analyzeNextjsRouteActionTestLinkage({
            workspace: context,
            profiles: currentProfiles,
            sources: sourceSet.sources,
            typescriptGraph,
            ...(application === undefined ? { generatedAt: current.identity.generatedAt } : { supabaseApplication: application }),
            limits: {
              maxAggregateWork: 8_000_000,
              maxSerializedBytes: 32 * 1024 * 1024
            }
          });
          const contribution = contributeNextjsRouteActionTestLinkage(
            builder,
            current,
            currentProfiles,
            result
          );
          nextUnresolved += contribution.unresolvedLinks;
          nextRelationDiagnostics.push(...contribution.relationDiagnostics);
          nextTruncated ||= contribution.truncated;
          nextPartial ||= result.conclusion === "withheld" ||
            result.coverage.some((entry) => entry.status !== "supported");
        }
        const nextCoverage = nextApplications.length === 0 ? [] : [coverage(
          NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
          NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
          "Next.js routes, Server Actions, application call paths, and direct test relevance",
          sourceSet.truncated || nextPartial
        )];
        const nextDiagnostics = nextRelationDiagnostics.map((diagnostic) => ({
          producerId: "nextjs_route_action_test" as const,
          producerVersion: NEXTJS_ROUTE_ACTION_TEST_DIAGNOSTIC_PRODUCER_VERSION,
          ...diagnostic
        }));
        return { nextUnresolved, nextCoverage, nextDiagnostics, nextTruncated };
      };
      const incompleteInputs = sourceSet.truncated || missingCatalogs.some((item) => item.truncated);
      const standalone = standaloneRoutineReferences({ builder, workspace: current, profiles: currentProfiles, databaseObjects }, migrationPaths, sourceSet.sources);
      const standaloneCoverage = standalone.partialInputs.length || standalone.truncated || databaseObjects.some(item => item.object.kind === "function")
        ? [coverage("postgres-standalone-routines", standaloneRoutineVersion, "Static SQL declarations, routine calls and source contracts", true)] : [];
      // Catalog evidence may disappear after a subsequent drop or replacement.
      // Keep input admission separate from surviving catalog objects.
      const partialInputs = [...discovery.projects.flatMap(project => project.migrations.map(migration => ({
        path: migration.path, impact: "unknown_impact" as const,
        reason: migration.analysis?.complete
          ? "Migration scanned without surviving catalog evidence. Verify deployment and object history."
          : "Migration partially scanned without surviving catalog evidence. Verify unsupported operations."
      }))), ...standalone.partialInputs.map(path => ({path, impact: "unknown_impact" as const,
        reason: "Indexed standalone SQL declarations; remaining statements and deployment are unverified."}))];
       if (admittedReductions.length === 0) {
        linkNativeMigrations();
        const { nextUnresolved, nextCoverage, nextDiagnostics, nextTruncated } = contributeNext();
        return {
          extractors: [...catalogFailures, ...standaloneCoverage, ...nextCoverage],
          partialInputs,
          parseFailures: sourceSet.failures,
          unknownRelations: nextUnresolved,
          unknownRelationContributions: nextDiagnostics,
          truncated: standalone.truncated || nextTruncated || incompleteInputs
        };
      }
      const applicationContribution = contributeApplicationDatabaseReferences(
        builder,
        current,
        currentProfiles,
         databaseObjects,
        references,
        typescriptGraph
      );
      const generatedTypeContribution = hasSupabaseProjects
        ? contributeSupabaseGeneratedDatabaseTypes(
          builder,
          current,
          currentProfiles[0]?.id ?? discoveryProfile.id,
          databaseObjects,
          generatedTypes,
          sourceSet.sources,
          !catalogAssociationRequired
        )
        : { unresolvedFacts: 0, relationDiagnostics: [], truncated: false };
       if (!catalogAssociationRequired) {
         const reconciliationReceipts = buildSourceCatalogReconciliationReceipts({
           analysis: catalogReconciliation,
           generatedTypes,
           applications: boundApplications,
           databaseObjects,
           sourceCatalogTransitions: admittedReductions.flatMap((reduction) =>
             reduction.snapshot?.sourceCatalogTransitions ?? []
           )
         });
         contributePostgresSourceCatalogReconciliation(
           builder, current, currentProfiles[0]?.id ?? discoveryProfile.id, reconciliationReceipts
         );
       }
       linkNativeMigrations();
       for (const application of boundApplications) {
        contributeSupabaseApplicationPaths(
          builder,
          current,
          currentProfiles,
           application,
          typescriptGraph
        );
      }
      const { nextUnresolved, nextCoverage, nextDiagnostics, nextTruncated } = contributeNext();
       for (const reduction of admittedReductions) for (const site of reduction.mechanicalSites ?? [])
         recordSite(builder, POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID, site.reason, site.location);
       const postgresRelationDiagnostics = admittedReductions.flatMap(
         (reduction) => reduction.relationDiagnostics
      );
      const postgresUnresolved = exactDiagnosticTotal(
        postgresRelationDiagnostics
      );
       const applicationPartial = catalogAssociationRequired || missingCatalogs.length > 0 || sourceSet.truncated ||
         boundApplications.some((application) =>
           application.conclusion === "withheld" ||
           application.coverage.some((entry) => entry.status !== "supported")
        );
      return {
        extractors: [
          ...catalogFailures,
          ...standaloneCoverage,
          ...(hasSupabaseProjects ? [coverage(
            SUPABASE_JS_APPLICATION_LINKAGE_ID,
            SUPABASE_JS_APPLICATION_LINKAGE_VERSION,
            "Supabase JavaScript clients, from/rpc/auth calls, wrappers, and catalog linkage",
             applicationPartial,
             catalogAssociationRequired
               ? "Application calls have no proven association with one of the source catalogs."
               : undefined
          ), supabaseGeneratedDatabaseTypeCoverage(generatedTypes, !catalogAssociationRequired)] : []),
          coverage(
            POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
            POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION,
            "Ordered source-catalog, generated contract, caller arity, and stale-reference reconciliation",
             catalogAssociationRequired || catalogReconciliation.truncated
          ),
          ...nextCoverage
        ],
        partialInputs,
        parseFailures: [
          ...sourceSet.failures,
          ...(hasSupabaseProjects ? generatedTypes.parseFailures : [])
        ],
        unknownRelations:
          postgresUnresolved +
          applicationContribution.unresolvedReferences +
          generatedTypeContribution.unresolvedFacts +
          nextUnresolved,
        unknownRelationContributions: [
          ...postgresRelationDiagnostics.map((diagnostic) => ({
            producerId: POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_ID,
            producerVersion:
              POSTGRES_SOURCE_INTENT_DIAGNOSTIC_PRODUCER_VERSION,
            ...diagnostic
          })),
          ...applicationContribution.relationDiagnostics.map((diagnostic) => ({
            producerId: "supabase_application_database" as const,
            producerVersion:
              SUPABASE_APPLICATION_DATABASE_DIAGNOSTIC_PRODUCER_VERSION,
            ...diagnostic
          })),
          ...generatedTypeContribution.relationDiagnostics.map((diagnostic) => ({
            producerId: GENERATED_TYPES_DIAGNOSTIC_PRODUCER.id,
            producerVersion: GENERATED_TYPES_DIAGNOSTIC_PRODUCER.version,
            ...diagnostic
          })),
          ...nextDiagnostics
        ],
        truncated: standalone.truncated ||
          incompleteInputs ||
          (hasSupabaseProjects && generatedTypes.truncated) ||
          catalogReconciliation.truncated ||
          applicationContribution.truncated ||
          nextTruncated
      };
    }
  };
  return {
    analysisContextId,
    ...(postgresBaselineId === undefined ? {} : { postgresBaselineId }),
    catalogs,
    discovery,
    reductions,
    graphExtensions: nodeHttp ? [extension, nodeHttp] : [extension],
    performance: performancePhases
  };
}
