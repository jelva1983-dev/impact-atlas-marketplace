#!/usr/bin/env node

import { createHash } from "node:crypto";
import { impactAtlasVersion } from "../version.js";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { sitePage } from "../core/application/relation-sites.js";
import { functionPage } from "../core/application/function-page.js";
import { inputCoverage } from "../core/application/input-coverage.js";
import { withTestTraces } from "../core/application/test-observations.js";
import { diagnoseFiles, diagnoseLocators, summarizeImpact } from "../core/application/change-workflow.js";
import { readImpactBaseline } from "../core/application/change-impact-comparison.js";
import { reviewCommits } from "../adapters/review/commit-review.js";
import { releaseReadiness } from "../core/application/release-readiness.js";
import {
  inspectAtlasStateLocation,
  inspectExplicitAtlasStatePath,
  prepareAtlasStateLocation,
  prepareExplicitAtlasStatePath,
  resolveAtlasStateLocation,
  SqliteAtlasStore
} from "../adapters/sqlite/index.js";
import { runJsonlDaemon } from "../adapters/daemon/jsonl-daemon.js";
import { suggestImpactSymbol, withSymbolSearch } from "../adapters/needle3/impact-symbol.js";
import {
  createBuiltInDatabaseAdapterRegistry,
  isCompatibleBuiltInGeneration,
  isReusableBuiltInGeneration,
  prepareBuiltInSourceIntent
} from "../adapters/database/index.js";
import {
  LocalAtlasDaemon,
  discoverGitWorkspace,
  explainQuery,
  impactQuery,
  pathQuery,
  projectApplicationDatabaseReferenceDiagnostics,
  withoutIndexPerformance
} from "../core/index.js";
import { parseRelationDiagnosticMode } from
  "../core/application/relation-diagnostic-mode.js";

interface CliArguments {
  readonly command: string;
  readonly root: string;
  readonly profiles: readonly string[];
  readonly maxDepth: number;
  readonly explicitTraversalBounds: boolean;
  readonly maxResults: number;
  readonly maxNodes: number;
  readonly maxPaths: number;
  readonly direction: "forward" | "reverse";
  readonly full: boolean;
  readonly pageFilters: {path?:string; reason?:string; callerId?:string};
  readonly cursor?: string;
  readonly files: boolean;
  readonly siteInspection?: "sites" | "deep";
  readonly inspectFiles: readonly string[];
  readonly inspectSiteOffset?: number;
  readonly summary: boolean;
  readonly miniMap: boolean | "auto";
  readonly mapCursor?: string;
  readonly signature: boolean;
  readonly excerpt: boolean;
  readonly plannedFiles: string[];
  readonly baselineGeneration?: string;
  readonly changed: boolean;
  readonly traceSteps: boolean;
  readonly requirements?: string[];
  readonly needleScope?: string;
  readonly statePath?: string;
  readonly positional: readonly string[];
}

function sameWorkspaceState(
  left: ReturnType<typeof discoverGitWorkspace>,
  right: ReturnType<typeof discoverGitWorkspace>
): boolean {
  return left.identity.projectId === right.identity.projectId &&
    left.identity.worktreeId === right.identity.worktreeId &&
    left.identity.root === right.identity.root &&
    left.identity.revision === right.identity.revision &&
    left.identity.overlayId === right.identity.overlayId &&
    left.identity.stagedOverlayId === right.identity.stagedOverlayId &&
    left.identity.unstagedOverlayId === right.identity.unstagedOverlayId;
}

function valueAfter(
  argv: readonly string[],
  index: number,
  option: string
): string {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new Error(`${option} requires a value.`);
  }
  return value;
}

function parseArguments(argv: readonly string[]): CliArguments {
  const command = argv[0] ?? "help";
  let root = process.cwd();
  let profiles: readonly string[] = ["node:development"];
  let maxDepth: number | undefined;
  let maxResults = 500;
  let maxNodes: number | undefined;
  const pageFilters: {path?:string; reason?:string; callerId?:string} = {};
  let cursor: string | undefined;
  let files = false;
  let summary = false;
  let miniMap: boolean | "auto" = false;
  let mapCursor: string | undefined;
  let signature = false;
  let excerpt = false;
  const plannedFiles: string[] = [];
  let baselineGeneration: string | undefined;
  let changed = false;
  let traceSteps = false;
  let maxPaths = 100;
  let direction: "forward" | "reverse" = "reverse";
  let full = false;
  let requirements: string[] | undefined;
  let needleScope: string | undefined;
  let statePath: string | undefined;
  const positional: string[] = [];

  let siteInspection: "sites" | "deep" | undefined;
  const inspectFiles: string[] = [];
  let inspectSiteOffset: number | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--root") {
      root = valueAfter(argv, index, "--root");
      index += 1;
    } else if (argument === "--needle-scope" && command === "impact") {
      needleScope = valueAfter(argv, index, argument);
      index += 1;
    } else if (argument === "--trace-steps" && command === "diagnose") {
      traceSteps = true;
    } else if (argument === "--files" && command === "diagnose") {
      files = true;
    } else if (argument === "--inspect" && command === "diagnose") {
      const value = valueAfter(argv,index++,argument);
      if (value !== "sites" && value !== "deep") throw new Error("--inspect accepts sites or deep.");
      siteInspection = value;
    } else if (argument === "--inspect-file" && command === "diagnose") {
      if (inspectFiles.length >= 8) throw new Error("At most eight inspection files are supported.");
      inspectFiles.push(valueAfter(argv,index++,argument));
    } else if (argument === "--inspect-site-offset" && command === "diagnose") {
      inspectSiteOffset = Number(valueAfter(argv,index++,argument));
      if (!Number.isSafeInteger(inspectSiteOffset) || inspectSiteOffset < 0)
        throw new Error("--inspect-site-offset accepts a nonnegative integer.");
    } else if (argument === "--summary" && command === "diagnose") {
      summary = true;
    } else if (argument === "--mini-map" && command === "diagnose") {
      if (miniMap === "auto") throw new Error("Choose --auto-map or --mini-map.");
      summary = miniMap = true;
    } else if (argument === "--auto-map" && command === "diagnose") {
      if (argv.includes("--mini-map")) throw new Error("Choose --auto-map or --mini-map.");
      summary = true;
      miniMap = "auto";
    } else if (argument === "--map-cursor" && command === "diagnose") {
      summary = true;
      if (!miniMap) miniMap = true;
      mapCursor = valueAfter(argv,index++,argument);
    } else if (argument === "--signature" && command === "diagnose") {
      signature = true;
    } else if (argument === "--excerpt" && command === "diagnose") {
      excerpt = true;
    } else if (argument === "--planned-file" && command === "diagnose") {
      if (plannedFiles.length >= 1000) throw new Error("At most 1000 planned files are supported.");
      plannedFiles.push(valueAfter(argv, index++, argument));
    } else if (argument === "--baseline-generation" && command === "diagnose") {
      baselineGeneration = valueAfter(argv, index++, argument);
    } else if (argument === "--changed" && command === "diagnose") {
      changed = true;
    } else if (argument === "--file" && ["sites","functions"].includes(command)) {
      pageFilters.path = valueAfter(argv,index++,argument);
    } else if (argument === "--reason" && command === "sites") {
      pageFilters.reason = valueAfter(argv,index++,argument);
    } else if (argument === "--caller" && command === "sites") {
      pageFilters.callerId = valueAfter(argv,index++,argument);
    } else if (argument === "--cursor" && command === "diagnose") {
      cursor = valueAfter(argv,index++,argument);
    } else if (argument === "--require" && command === "release") {
      requirements=valueAfter(argv,index++,argument).split(",");
    } else if (argument === "--profiles") {
      profiles = valueAfter(argv, index, "--profiles")
        .split(",")
        .filter((item) => item.length > 0);
      index += 1;
    } else if (argument === "--max-depth") {
      maxDepth = Number(valueAfter(argv, index, "--max-depth"));
      index += 1;
    } else if (argument === "--max-results") {
      maxResults = Number(valueAfter(argv, index, "--max-results"));
      index += 1;
    } else if (argument === "--max-nodes") {
      maxNodes = Number(valueAfter(argv, index, "--max-nodes"));
      index += 1;
    } else if (argument === "--max-paths") {
      maxPaths = Number(valueAfter(argv, index, "--max-paths"));
      index += 1;
    } else if (argument === "--direction") {
      const value = valueAfter(argv, index, "--direction");
      if (value !== "forward" && value !== "reverse") {
        throw new Error('--direction must be "forward" or "reverse".');
      }
      direction = value;
      index += 1;
    } else if (argument === "--state") {
      statePath = valueAfter(argv, index, "--state");
      index += 1;
    } else if (argument === "--full") {
      full = true;
    } else if (argument?.startsWith("--")) {
      throw new Error(`Unknown option "${argument}".`);
    } else if (argument !== undefined) {
      positional.push(argument);
    }
  }
  return {
    command,
    files, summary, changed, traceSteps, signature, excerpt, plannedFiles,
    miniMap, ...(mapCursor !== undefined ? {mapCursor} : {}),
    ...(baselineGeneration === undefined ? {} : { baselineGeneration }),
    inspectFiles,
    ...(siteInspection === undefined ? {} : {siteInspection}),
    ...(inspectSiteOffset === undefined ? {} : {inspectSiteOffset}),
    pageFilters,
    ...(cursor === undefined ? {} : {cursor}),
    ...(needleScope === undefined ? {} : { needleScope }),
    ...(requirements === undefined ? {} : {requirements}),
    root,
    profiles,
    explicitTraversalBounds: maxDepth !== undefined || maxNodes !== undefined,
    maxDepth: maxDepth ?? (command === "diagnose" ? 7 : 5),
    maxResults,
    maxNodes: maxNodes ?? (command === "diagnose" ? 150 : 500),
    maxPaths,
    direction,
    full,
    ...(statePath === undefined ? {} : { statePath }),
    positional
  };
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function help(): void {
  process.stdout.write(`Impact Atlas Phase 3

Usage:
  atlas doctor
  atlas index [--root <dir>] [--profiles <profile,...>] [--full]
  atlas daemon [--root <dir>] [--state <file>]
  atlas sites <snapshotId> [offset] [--reason <code>] [--file <path>] [--caller <entityId>] [--root <dir>]
  atlas functions <snapshotId> [offset] [--file <path>] [--root <dir>]
  atlas status [--root <dir>] [--profiles <profile,...>]
  atlas calibration [--root <dir>] [--profiles <single-profile>]
  atlas impact <path-or-entity> [...] [--direction forward|reverse] [--max-depth <n>] [--max-nodes <n>] [--max-paths <n>] [--max-results <n>]
  atlas diagnose "<symbol, route URL, file:line, stack trace or description>" [up to 3 more locators] [--max-depth <n>] [--max-nodes <n>] [--direction forward|reverse] [--trace-steps] [--summary|--files] [--changed|--baseline-generation <id>] [--cursor <cursor>] [--root <dir>]
    Summary options: [--signature] [--excerpt] [--planned-file <relative-path> ...] [--mini-map | --auto-map] [--map-cursor <cursor>]
  atlas review <base-commit-id> <head-commit-id> [--root <dir>]
  atlas release <environment> <deployment> <signed-evidence.json> [ordered-stage ...] [--root <dir>]
  atlas explain <path-or-entity> [--max-results <n>]
  atlas impact "<English description>" --needle-scope <relative-directory-or-file>
  atlas path <from> <to> [--max-depth <n>] [--max-results <n>]

The default database is stored under the application-owned Atlas state home.
Use an absolute --state <file> only as an explicit operator override.
Queries read the latest immutable generation for the selected worktree/profile.
`);
}

function requiredReference(
  values: readonly string[],
  index: number,
  command: string
): string {
  const value = values[index];
  if (value === undefined) {
    throw new Error(`${command} requires another entity reference.`);
  }
  return value;
}

async function main(): Promise<void> {
  const relationDiagnosticMode = parseRelationDiagnosticMode(
    process.env.IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE
  );
  const args = parseArguments(process.argv.slice(2));
  if (args.command === "help" || args.command === "--help") {
    help();
    return;
  }
  if (args.command === "doctor") {
    print({
      product: "Impact Atlas",
      version: impactAtlasVersion,
      phase: "phase-3-mcp-integration",
      runtime: "node-24-lts",
      engine: "sqlite-immutable-generations",
      workspace: "git",
      extractor: "typescript-ast",
      mcp: "stdio-five-tools",
      codexPlugin: "skills-and-mcp"
    });
    return;
  }

  let workspace = discoverGitWorkspace(args.root);
  const configuredStateHome = process.env.IMPACT_ATLAS_STATE_HOME;
  const stateOptions =
    configuredStateHome === undefined
      ? {}
      : { stateHome: configuredStateHome };
  const writesState =
    args.command === "index" || args.command === "daemon";
  const defaultLocation = resolveAtlasStateLocation(
    workspace.identity,
    stateOptions
  );
  if (args.command === "release") {
    const [environment, deployment, receipt, ...stages] = args.positional;
    if (!environment || !deployment)
      throw new Error("Expected environment and deployment identity.");
    let envelope: unknown;
    let artifact:
      | { sha256: string; recordedAt: string | null; fields: string[] }
      | undefined;
    if (receipt) {
      const fd = openSync(receipt, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size > 150000)
          throw new Error("Expected a bounded signed receipt file.");
        const bytes = readFileSync(fd);
        const data: unknown = JSON.parse(bytes.toString("utf8"));
        if (typeof data === "object" && data !== null && !("payload" in data)) {
          const keys = Object.keys(data).slice(0, 64);
          const stamp = Object.entries(data).find(
            ([k, v]) =>
              ["observed_at", "observedAt", "timestamp"].includes(k) &&
              typeof v === "string" &&
              Number.isFinite(Date.parse(v)),
          )?.[1];
          artifact = {
            sha256: createHash("sha256").update(bytes).digest("hex"),
            recordedAt: typeof stamp === "string" ? stamp : null,
            fields: keys,
          };
          envelope = { payload: bytes.toString("base64url") };
        } else envelope = data;
      } finally {
        closeSync(fd);
      }
    }
    print({
      ...releaseReadiness(
        {
          projectId: workspace.identity.projectId,
          revision: workspace.identity.revision,
          environment,
          deployment,
        },
        envelope,
        process.env.IMPACT_ATLAS_RELEASE_PUBLIC_KEY,
        stages,
        Date.now(),
        undefined,
        process.env.IMPACT_ATLAS_RELEASE_RECEIPT_SHA256,
        args.requirements,
      ),
      artifact,
    });
    return;
  }
  if (args.command === "review") {
    if (args.positional.length !== 2)
      throw new Error("Expected full base and head commit IDs.");
    const location = prepareAtlasStateLocation(
      workspace.identity,
      stateOptions,
    );
    const existing = inspectAtlasStateLocation(
      workspace.identity,
      stateOptions,
    );
    const saved =
      existing && inspectExplicitAtlasStatePath(existing.databasePath);
    const selected = args.statePath
      ? inspectExplicitAtlasStatePath(args.statePath)
      : saved;
    const reader = selected
      ? new SqliteAtlasStore(selected, { readOnly: true })
      : undefined;
    try {
      const current = reader
        ? new LocalAtlasDaemon(reader).readLatestCurrentSnapshot(
            workspace,
            args.profiles,
          )
        : undefined;
      print(
        reviewCommits(
          workspace.identity.root,
          args.positional[0]!,
          args.positional[1]!,
          args.profiles,
          location.stateRoot,
          current &&
            isCompatibleBuiltInGeneration(current, relationDiagnosticMode)
            ? current
            : undefined,
        ),
      );
    } finally {
      reader?.close();
    }
    return;
  }
  const databasePath =
    args.statePath === undefined
      ? writesState
        ? prepareAtlasStateLocation(
            workspace.identity,
            stateOptions
          ).databasePath
        : inspectAtlasStateLocation(
            workspace.identity,
            stateOptions
          )?.databasePath
      : writesState
        ? prepareExplicitAtlasStatePath(args.statePath)
        : inspectExplicitAtlasStatePath(args.statePath);
  if (databasePath === undefined) {
    if (args.command === "status") {
      print({
        indexed: false,
        generationCompatibility: "not_indexed",
        workspace: workspace.identity,
        profiles: args.profiles,
        databasePath:
          args.statePath ?? defaultLocation.databasePath
      });
      return;
    }
    throw new Error(
      "No persisted generation exists for this worktree/profile. Run atlas index first."
    );
  }
  const store = new SqliteAtlasStore(databasePath, {
    readOnly: !writesState
  });
  const daemon = new LocalAtlasDaemon(
    store,
    createBuiltInDatabaseAdapterRegistry(),
    { relationDiagnosticMode }
  );
  try {
    if (args.command === "daemon") {
      await runJsonlDaemon({
        root: args.root,
        databasePath,
        daemon,
        input: process.stdin,
        output: process.stdout
      });
      return;
    }
    if (args.command === "index") {
      let published: Awaited<ReturnType<
        LocalAtlasDaemon["indexAndPublish"]
      >> | undefined;
      if (!args.full) {
        const current = daemon.readLatestCurrentSnapshot(
          workspace,
          args.profiles
        );
        if (
          current !== undefined &&
          isReusableBuiltInGeneration(current, relationDiagnosticMode)
        ) {
          const reused = await daemon.recalibrateCurrentSnapshot(
            workspace,
            args.profiles
          );
          const verifiedWorkspace = discoverGitWorkspace(args.root);
          if (sameWorkspaceState(workspace, verifiedWorkspace)) {
            published = reused;
          } else {
            workspace = verifiedWorkspace;
          }
        }
      }
      if (published === undefined) {
        const preparationStarted = performance.now();
        const prepared = prepareBuiltInSourceIntent(workspace, args.profiles);
        const preparationDurationMs = performance.now() - preparationStarted;
        published = await daemon.indexAndPublish(
          args.root,
          args.profiles,
          args.full ? "full" : "incremental",
          prepared.analysisContextId,
          prepared.catalogs,
          undefined,
          undefined,
          prepared.graphExtensions,
          preparationDurationMs,
          prepared.performance,
          undefined,
          undefined,
          workspace,
          prepared.postgresBaselineId
        );
      }
      print({
        published: published.published,
        snapshotId: published.index.graph.snapshotId,
        scope: published.index.scope,
        inputCoverage: inputCoverage(published.index.scope,published.index.relationDiagnosticAvailability),
        completeness: published.index.completeness,
        statistics: withoutIndexPerformance(published.index.statistics),
        databaseReferenceDiagnostics:
          projectApplicationDatabaseReferenceDiagnostics(
            published.index.relationDiagnosticAvailability
          ),
        calibration: published.index.calibrationSummary,
        calibrationExecution: published.index.calibrationExecution,
        databasePath
      });
      return;
    }

    const persisted = daemon.readLatestCurrent(args.root, args.profiles);
    const observationsActive = persisted?.scope.overlayFreshness === "fresh" &&
      isCompatibleBuiltInGeneration(persisted, relationDiagnosticMode);
    const current = persisted && observationsActive && !["status","calibration","review"].includes(args.command)
      ? withTestTraces(persisted, store.readTestTraces(persisted.graph.snapshotId)) : persisted;
    if (args.command === "status") {
      print(
        current === undefined
          ? {
              indexed: false,
              generationCompatibility: "not_indexed",
              workspace: workspace.identity,
              profiles: args.profiles,
              databasePath
            }
          : {
              indexed: true,
              generationCompatibility: isCompatibleBuiltInGeneration(current, relationDiagnosticMode)
                ? "compatible" : "incompatible",
              snapshotId: current.graph.snapshotId,
              scope: current.scope,
              ...(current.relationSites ? {relationSummary: {located: current.relationSites.rows.length,
                unlocated: current.relationSites.total - current.relationSites.rows.length}} : {}),
              inputCoverage: inputCoverage(current.scope,current.relationDiagnosticAvailability),
              testObservations: observationsActive ? store.testTraceTotals(current.graph.snapshotId) : {runs:0,pairs:0},
              completeness: current.completeness,
              statistics: withoutIndexPerformance(current.statistics),
              databaseReferenceDiagnostics:
                projectApplicationDatabaseReferenceDiagnostics(
                  current.relationDiagnosticAvailability
                ),
              calibration: current.calibrationSummary,
              calibrationExecution: current.calibrationExecution,
              databasePath
            }
      );
      return;
    }
    if (args.command === "calibration") {
      if (args.profiles.length !== 1) {
        throw new Error("atlas calibration requires exactly one selected profile.");
      }
      const calibration = daemon.readCalibration(args.root, args.profiles[0]);
      print(
        calibration === undefined
          ? {
              calibrated: false,
              workspace: workspace.identity,
              profile: args.profiles[0],
              databasePath
            }
          : {
              calibrated: true,
              calibration,
              databasePath
            }
      );
      return;
    }
    if (current === undefined) {
      throw new Error(
        "No persisted generation exists for this worktree/profile. Run atlas index first."
      );
    }
    if (!isCompatibleBuiltInGeneration(current, relationDiagnosticMode)) {
      throw new Error("The stored generation is incompatible with this analyzer. Run atlas index first.");
    }
    if (args.command === "functions" || args.command === "sites") {
      if (current.scope.overlayFreshness !== "fresh") throw new Error("The workspace changed. Run atlas index first.");
      if (args.positional.length > 2) throw new Error("Expected snapshot id and optional offset.");
      const request = {snapshotId: requiredReference(args.positional,0,"atlas " + args.command),
        offset: Number(args.positional[1] ?? 0), ...args.pageFilters};
      print(args.command === "functions" ? functionPage(current, request) :
        sitePage(current.relationSites,current.graph.snapshotId,request));
      return;
    }
    if (args.command === "diagnose") {
      if (current.scope.overlayFreshness !== "fresh") throw new Error("The workspace changed. Run atlas index first.");
      if (args.files && args.summary) throw new Error("Choose --files or --summary.");
      if ((args.siteInspection && !args.files) ||
        ((args.inspectFiles.length || args.inspectSiteOffset !== undefined) && !args.siteInspection))
        throw new Error("Inspection requires --files --inspect sites or --files --inspect deep.");
      if ((args.signature || args.excerpt || args.plannedFiles.length || args.baselineGeneration !== undefined) && !args.summary)
        throw new Error("--signature, --excerpt, --planned-file and --baseline-generation require --summary.");
      if (args.changed && !args.files && !args.summary) throw new Error("--changed requires --files or --summary.");
      if ((args.files || args.summary) && (args.traceSteps || args.direction === "forward")) throw new Error("File impact requires reverse impact.");
      if (args.files && args.positional.length !== 1) throw new Error("--files requires one locator.");
      if (args.summary && args.cursor && args.baselineGeneration === undefined)
        throw new Error("A summary cursor requires --baseline-generation.");
      const depth = args.explicitTraversalBounds ? args.maxDepth : undefined;
      const limit = args.explicitTraversalBounds ? args.maxNodes : undefined;
      const baseline = args.baselineGeneration === undefined ? undefined :
        readImpactBaseline(store, current, args.baselineGeneration,
          index => isCompatibleBuiltInGeneration(index, relationDiagnosticMode));
      print(args.summary
        ? summarizeImpact(current, args.positional, depth, limit, args.changed, {
          intent: args.signature ? "signature" : undefined, includeExcerpt: args.excerpt, miniMap: args.miniMap, mapCursor: args.mapCursor,
          plannedFiles: args.plannedFiles.length ? args.plannedFiles : undefined, verificationCursor: args.cursor },
          baseline === undefined ? undefined : { baseline, current })
        : args.files
          ? diagnoseFiles(current, args.positional[0]!, depth, limit, args.cursor, args.changed,
            args.siteInspection, args.inspectFiles, args.inspectSiteOffset)
          : diagnoseLocators(current, args.positional, args.maxDepth, args.maxNodes, args.cursor, args.direction, args.traceSteps));
      return;
    }
    if (args.command === "impact") {
      const search = args.needleScope === undefined ? undefined : await suggestImpactSymbol(
        current, args.positional, args.needleScope, defaultLocation.stateRoot
      );
      if (search && daemon.readLatestCurrent(args.root, args.profiles)?.graph.snapshotId !== current.graph.snapshotId) {
        throw new Error("The generation changed during symbol lookup. Retry impact.");
      }
      print(
        withSymbolSearch(impactQuery(
          current,
          search ? [search.candidates[0]!.id] : args.positional,
          args.maxDepth,
          args.maxResults,
          args.direction,
          args.maxNodes,
          args.maxPaths
        ), search)
      );
    } else if (args.command === "explain") {
      print(
        explainQuery(
          current,
          requiredReference(args.positional, 0, "atlas explain"),
          args.maxResults
        )
      );
    } else if (args.command === "path") {
      print(
        pathQuery(
          current,
          requiredReference(args.positional, 0, "atlas path"),
          requiredReference(args.positional, 1, "atlas path"),
          args.maxDepth,
          args.maxResults
        )
      );
    } else {
      throw new Error(`Unknown command "${args.command}".`);
    }
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ error: message }, null, 2)}\n`);
  process.exitCode = 1;
});
