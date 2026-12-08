import ts from "typescript";

import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "../../core/database/canonical-database-json.js";
import type { AnalysisProfile, GraphEntity } from "../../core/domain/index.js";
import { sha256, stableId } from "../../core/infrastructure/hash.js";
import {
  discoverNextProjects,
  discoverTestFrameworkRoots,
  normalizedSourcePath,
  parseModules,
  resolveExport,
  resolveImportedFunction,
  routeCandidates,
  type FunctionModel,
  type ModuleModel
} from "./nextjs-source-model.js";
import {
  NEXTJS_LINKAGE_CAPABILITIES,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
  type NextjsCoverageStatus,
  type NextjsDirectTestLink,
  type NextjsEntrySupabaseLink,
  type NextjsHttpMethod,
  type NextjsLinkageCapability,
  type NextjsLinkageDiagnostic,
  type NextjsLinkageCoverage,
  type NextjsProjectFact,
  type NextjsRouteActionTestInput,
  type NextjsRouteActionTestLimits,
  type NextjsRouteActionTestResult,
  type NextjsRouteMethodFact,
  type NextjsServerActionFact
} from "./nextjs-route-action-test-linkage-types.js";

export type {
  NextjsRouteActionTestInput,
  NextjsRouteActionTestLimits,
  NextjsRouteActionTestResult,
  NextjsLinkageSource
} from "./nextjs-route-action-test-linkage-types.js";

const METHODS = [
  "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"
] as const;
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__)\/|(?:\.spec|\.test)\.[cm]?[jt]sx?$/iu;
const STATUS_RANK: Record<NextjsCoverageStatus, number> = {
  supported: 0,
  partial: 1,
  unsupported: 2,
  failed: 3
};

interface ResolvedLimits {
  readonly maxSources: number;
  readonly maxSourceBytes: number;
  readonly maxProjects: number;
  readonly maxAppRoots: number;
  readonly maxRouteFiles: number;
  readonly maxRouteMethods: number;
  readonly maxRouteSegments: number;
  readonly maxTemplateBytes: number;
  readonly maxActions: number;
  readonly maxAliasDepth: number;
  readonly maxCallPathDepth: number;
  readonly maxCallPathBranches: number;
  readonly maxTests: number;
  readonly maxLiteralRequests: number;
  readonly maxLinks: number;
  readonly maxDiagnostics: number;
  readonly maxAggregateWork: number;
  readonly maxSerializedBytes: number;
}

interface CoverageState {
  status: NextjsCoverageStatus;
  reasonCode: string;
}

interface EntryModel {
  readonly fact: NextjsRouteMethodFact | NextjsServerActionFact;
  readonly model: FunctionModel;
}

interface State {
  readonly input: NextjsRouteActionTestInput;
  readonly limits: ResolvedLimits;
  sources: NextjsRouteActionTestInput["sources"];
  readonly coverage: Map<NextjsLinkageCapability, CoverageState>;
  readonly diagnostics: NextjsLinkageDiagnostic[];
  work: number;
  truncated: boolean;
}

const DEFAULT_LIMITS: ResolvedLimits = {
  maxSources: 100_000,
  maxSourceBytes: 128 * 1024 * 1024,
  maxProjects: 32,
  maxAppRoots: 64,
  maxRouteFiles: 2_048,
  maxRouteMethods: 8_192,
  maxRouteSegments: 64,
  maxTemplateBytes: 2_048,
  maxActions: 8_192,
  maxAliasDepth: 16,
  maxCallPathDepth: 12,
  maxCallPathBranches: 32_768,
  maxTests: 8_192,
  maxLiteralRequests: 16_384,
  maxLinks: 65_536,
  maxDiagnostics: 1_024,
  maxAggregateWork: 2_000_000,
  maxSerializedBytes: 8 * 1024 * 1024
};

const HARD_LIMITS: ResolvedLimits = {
  maxSources: 1_000_000,
  maxSourceBytes: 1024 * 1024 * 1024,
  maxProjects: 256,
  maxAppRoots: 512,
  maxRouteFiles: 50_000,
  maxRouteMethods: 200_000,
  maxRouteSegments: 256,
  maxTemplateBytes: 8_192,
  maxActions: 200_000,
  maxAliasDepth: 64,
  maxCallPathDepth: 64,
  maxCallPathBranches: 1_000_000,
  maxTests: 100_000,
  maxLiteralRequests: 500_000,
  maxLinks: 1_000_000,
  maxDiagnostics: 16_384,
  maxAggregateWork: 20_000_000,
  maxSerializedBytes: 64 * 1024 * 1024
};

function resolveLimits(
  requested: NextjsRouteActionTestLimits | undefined
): ResolvedLimits {
  const result = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(result) as (keyof ResolvedLimits)[]) {
    const value = requested?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1 || value > HARD_LIMITS[key]) {
      throw new RangeError(`Invalid Next.js linkage limit ${key}.`);
    }
    result[key] = value;
  }
  return result;
}

function validateInput(input: NextjsRouteActionTestInput): void {
  const expected = input.supabaseApplication?.identity.workspace;
  for (const key of [
    "projectId", "revision", "worktreeId", "overlayId"
  ] as const) {
    if (expected !== undefined && input.workspace[key] !== expected[key]) {
      throw new TypeError(
        "Next.js linkage input does not match the Supabase analysis workspace."
      );
    }
  }
  const requestedProfiles = [...input.profiles.map((profile) => profile.id)]
    .sort(compareCodePoints);
  const workspaceProfiles = [...input.workspace.profiles].sort(compareCodePoints);
  if (
    requestedProfiles.length === 0 ||
    JSON.stringify(requestedProfiles) !== JSON.stringify(workspaceProfiles)
  ) {
    throw new TypeError(
      "Next.js linkage profiles do not match the workspace context."
    );
  }
  const sourcePaths = new Set<string>();
  for (const source of input.sources) {
    const normalized = normalizedSourcePath(source.path);
    if (
      normalized === undefined ||
      sourcePaths.has(normalized) ||
      !/^[0-9a-f]{64}$/u.test(source.contentHash) ||
      sha256(source.content) !== source.contentHash
    ) {
      throw new TypeError(
        "Next.js linkage sources require unique safe paths and exact content hashes."
      );
    }
    sourcePaths.add(normalized);
  }
}

function degrade(
  state: State,
  capabilities: readonly NextjsLinkageCapability[],
  status: NextjsCoverageStatus,
  reasonCode: string
): void {
  for (const capability of capabilities) {
    const current = state.coverage.get(capability);
    if (current === undefined || STATUS_RANK[status] > STATUS_RANK[current.status]) {
      state.coverage.set(capability, { status, reasonCode });
    }
  }
}

function diagnostic(
  state: State,
  capabilityId: NextjsLinkageCapability,
  code: string,
  reasonCode: string,
  severity: NextjsLinkageDiagnostic["severity"],
  subjectId?: string
): void {
  if (state.diagnostics.length >= state.limits.maxDiagnostics) {
    state.truncated = true;
    degrade(
      state,
      NEXTJS_LINKAGE_CAPABILITIES,
      "failed",
      "DIAGNOSTIC_BOUND_EXHAUSTED"
    );
    return;
  }
  const entry = {
    code,
    reasonCode,
    severity,
    capabilityId,
    ...(subjectId === undefined ? {} : { subjectId })
  };
  if (!state.diagnostics.some((item) =>
    canonicalDatabaseJson(item as unknown as DatabaseJsonValue) ===
      canonicalDatabaseJson(entry as unknown as DatabaseJsonValue)
  )) {
    state.diagnostics.push(entry);
  }
}

function consume(
  state: State,
  amount: number,
  capabilities: readonly NextjsLinkageCapability[]
): boolean {
  if (state.work + amount > state.limits.maxAggregateWork) {
    state.truncated = true;
    degrade(state, capabilities, "failed", "AGGREGATE_WORK_BOUND_EXHAUSTED");
    return false;
  }
  state.work += amount;
  return true;
}

function profilesForRuntime(
  profiles: readonly AnalysisProfile[],
  runtime: NextjsRouteMethodFact["runtime"]
): readonly string[] {
  return profiles.filter((profile) =>
    profile.target !== "browser" &&
    (
      runtime === "unknown" ||
      profile.target === (runtime === "edge" ? "edge" : "node")
    )
  ).map((profile) => profile.id).sort(compareCodePoints);
}

function entryId(
  kind: "route" | "action",
  model: FunctionModel,
  discriminator: string
): string {
  return stableId(
    `nextjs-${kind}-entry`,
    `${model.path}\u0000${model.name}\u0000${discriminator}\u0000` +
      `${model.location.startLine}:${model.location.startColumn}`
  );
}

function extractRouteMethods(
  state: State,
  projects: readonly NextjsProjectFact[],
  modules: ReadonlyMap<string, ModuleModel>
): readonly EntryModel[] {
  const entries: EntryModel[] = [];
  const rootCount = projects.reduce(
    (total, project) => total + project.appRoots.length,
    0
  );
  if (!consume(
    state,
    modules.size * rootCount,
    ["route_files_templates_methods_runtime"]
  )) return entries;
  const candidates = routeCandidates(
    projects,
    modules,
    state.limits.maxRouteSegments,
    state.limits.maxTemplateBytes
  );
  if (candidates.length > state.limits.maxRouteFiles) {
    state.truncated = true;
    degrade(
      state,
      ["route_files_templates_methods_runtime", "final_nextjs_test_summary"],
      "failed",
      "ROUTE_FILE_BOUND_EXHAUSTED"
    );
  }
  for (const candidate of candidates.slice(0, state.limits.maxRouteFiles)) {
    if (!consume(state, 1, ["route_files_templates_methods_runtime"])) break;
    if (candidate.issue !== undefined || candidate.template === undefined) {
      degrade(
        state,
        ["route_files_templates_methods_runtime"],
        "partial",
        candidate.issue ?? "INVALID_ROUTE_TEMPLATE"
      );
      diagnostic(
        state,
        "route_files_templates_methods_runtime",
        "NEXTJS_ROUTE_TEMPLATE_UNRESOLVED",
        candidate.issue ?? "INVALID_ROUTE_TEMPLATE",
        "warning",
        stableId("nextjs-route-subject", candidate.module.source.path)
      );
      continue;
    }
    if (candidate.project.packageVersionStatus !== "known") continue;
    if (candidate.project.routeConfigStatus === "unknown_config_present") {
      degrade(
        state,
        ["route_files_templates_methods_runtime"],
        "partial",
        "ROUTE_AFFECTING_CONFIG_NOT_EXECUTED"
      );
    }
    for (const method of METHODS) {
      if (candidate.module.exports.get(method) === undefined) continue;
      const resolved = resolveExport(
        modules,
        candidate.module.source.path,
        method,
        state.limits.maxAliasDepth
      );
      if (resolved === undefined) {
        degrade(
          state,
          ["route_files_templates_methods_runtime"],
          "partial",
          "ROUTE_METHOD_EXPORT_UNRESOLVED"
        );
        diagnostic(
          state,
          "route_files_templates_methods_runtime",
          "NEXTJS_ROUTE_METHOD_UNRESOLVED",
          "ROUTE_METHOD_EXPORT_UNRESOLVED",
          "warning",
          stableId(
            "nextjs-route-method-subject",
            `${candidate.module.source.path}\u0000${method}`
          )
        );
        continue;
      }
      if (resolved.model.mutated) {
        degrade(
          state,
          ["route_files_templates_methods_runtime"],
          "partial",
          "ROUTE_METHOD_MUTATED"
        );
        diagnostic(
          state,
          "route_files_templates_methods_runtime",
          "NEXTJS_ROUTE_METHOD_UNRESOLVED",
          "ROUTE_METHOD_MUTATED",
          "warning",
          stableId(
            "nextjs-route-method-subject",
            `${candidate.module.source.path}\u0000${method}`
          )
        );
        continue;
      }
      if (entries.length >= state.limits.maxRouteMethods) {
        state.truncated = true;
        degrade(
          state,
          ["route_files_templates_methods_runtime"],
          "failed",
          "ROUTE_METHOD_BOUND_EXHAUSTED"
        );
        return entries;
      }
      const runtime = candidate.module.runtime;
      const fact: NextjsRouteMethodFact = {
        entryId: entryId("route", resolved.model, `${method}:${candidate.template}`),
        projectId: candidate.project.projectId,
        appRoot: candidate.appRoot,
        path: candidate.module.source.path,
        internalTemplate: candidate.template,
        method,
        runtime,
        symbolName: resolved.model.name,
        symbolPath: resolved.model.path,
        profileIds: profilesForRuntime(state.input.profiles, runtime),
        location: resolved.model.location,
        sourceIntentOnly: true
      };
      entries.push({ fact, model: resolved.model });
    }
  }
  return entries;
}

function exportNamesFor(
  modules: ReadonlyMap<string, ModuleModel>,
  modulePath: string,
  model: FunctionModel,
  maxDepth: number
): readonly string[] {
  const module = modules.get(modulePath);
  if (module === undefined) return [];
  return [...module.exports.keys()].filter((exportedName) => {
    const resolved = resolveExport(modules, modulePath, exportedName, maxDepth);
    return resolved?.model.path === model.path &&
      resolved.model.name === model.name;
  }).sort(compareCodePoints);
}

function addAction(
  state: State,
  entries: EntryModel[],
  project: NextjsProjectFact,
  model: FunctionModel,
  exportNames: readonly string[],
  directiveScope: "file" | "function"
): void {
  if (!model.async || model.mutated) {
    const reasonCode = model.mutated
      ? "SERVER_ACTION_MUTATED"
      : "SERVER_ACTION_NOT_ASYNC";
    degrade(
      state,
      ["server_action_directives_exports_consumers"],
      "partial",
      reasonCode
    );
    diagnostic(
      state,
      "server_action_directives_exports_consumers",
      "NEXTJS_SERVER_ACTION_REJECTED",
      reasonCode,
      "warning",
      stableId("nextjs-action-subject", `${model.path}\u0000${model.name}`)
    );
    return;
  }
  if (entries.length >= state.limits.maxActions) {
    state.truncated = true;
    degrade(
      state,
      ["server_action_directives_exports_consumers"],
      "failed",
      "SERVER_ACTION_BOUND_EXHAUSTED"
    );
    return;
  }
  const fact: NextjsServerActionFact = {
    entryId: entryId(
      "action",
      model,
      `${directiveScope}:${exportNames.join(",")}`
    ),
    projectId: project.projectId,
    path: model.path,
    symbolName: model.name,
    exportNames,
    directiveScope,
    inline: model.inline,
    profileIds: state.input.profiles
      .filter((profile) => profile.target !== "browser")
      .map((profile) => profile.id)
      .sort(compareCodePoints),
    location: model.location,
    sourceIntentOnly: true
  };
  if (!entries.some((entry) => entry.fact.entryId === fact.entryId)) {
    entries.push({ fact, model });
  }
}

function extractServerActions(
  state: State,
  projects: readonly NextjsProjectFact[],
  modules: ReadonlyMap<string, ModuleModel>
): readonly EntryModel[] {
  const entries: EntryModel[] = [];
  const candidates = new Map<string, {
    readonly project: NextjsProjectFact;
    readonly model: FunctionModel;
    readonly directiveScope: "file" | "function";
    readonly exportNames: Set<string>;
  }>();
  const remember = (
    project: NextjsProjectFact,
    model: FunctionModel,
    directiveScope: "file" | "function",
    exportNames: readonly string[]
  ): void => {
    const key =
      `${project.projectId}\u0000${model.path}\u0000${model.name}\u0000` +
      `${model.location.startLine}:${model.location.startColumn}`;
    const existing = candidates.get(key);
    if (existing !== undefined) {
      exportNames.forEach((name) => existing.exportNames.add(name));
      return;
    }
    candidates.set(key, {
      project,
      model,
      directiveScope,
      exportNames: new Set(exportNames)
    });
  };
  const projectsByDepth = [...projects].sort(
    (left, right) => right.root.length - left.root.length
  );
  const owningProject = (modulePath: string): NextjsProjectFact | undefined =>
    projectsByDepth.find((candidate) =>
        candidate.root === "" ||
        modulePath.startsWith(`${candidate.root}/`)
      );
  if (!consume(
    state,
    modules.size * projects.length,
    ["server_action_directives_exports_consumers"]
  )) return entries;
  const modulesByProject = new Map<string, ModuleModel[]>();
  for (const module of modules.values()) {
    const owner = owningProject(module.source.path);
    if (owner === undefined) continue;
    modulesByProject.set(
      owner.projectId,
      [...(modulesByProject.get(owner.projectId) ?? []), module]
    );
  }
  for (const project of projects) {
    if (project.packageVersionStatus !== "known") continue;
    for (const module of modulesByProject.get(project.projectId) ?? []) {
      if (!consume(state, 1, ["server_action_directives_exports_consumers"])) {
        return entries;
      }
      if (module.fileUseClient && module.fileUseServer) {
        degrade(
          state,
          ["server_action_directives_exports_consumers"],
          "partial",
          "CONFLICTING_SERVER_CLIENT_DIRECTIVES"
        );
        diagnostic(
          state,
          "server_action_directives_exports_consumers",
          "NEXTJS_DIRECTIVE_CONFLICT",
          "CONFLICTING_SERVER_CLIENT_DIRECTIVES",
          "error",
          stableId("nextjs-module-subject", module.source.path)
        );
        continue;
      }
      if (module.fileUseServer) {
        for (const exportedName of [...module.exports.keys()].sort(compareCodePoints)) {
          const resolved = resolveExport(
            modules,
            module.source.path,
            exportedName,
            state.limits.maxAliasDepth
          );
          if (resolved === undefined) {
            degrade(
              state,
              ["server_action_directives_exports_consumers"],
              "partial",
              "SERVER_ACTION_EXPORT_UNRESOLVED"
            );
            continue;
          }
          remember(project, resolved.model, "file", [exportedName]);
        }
      }
      for (const model of module.functions.values()) {
        if (!model.functionDirective) continue;
        const exportNames = exportNamesFor(
          modules,
          module.source.path,
          model,
          state.limits.maxAliasDepth
        );
        if (exportNames.length > 0) {
          remember(project, model, "function", exportNames);
        }
      }
      for (const model of module.inlineActions) {
        remember(project, model, "function", []);
      }
    }
  }
  for (const candidate of candidates.values()) {
    if (!candidate.model.inline) {
      for (
        const module of
        modulesByProject.get(candidate.project.projectId) ?? []
      ) {
        if (!consume(
          state,
          1 + module.exports.size,
          ["server_action_directives_exports_consumers"]
        )) return entries;
        for (const exportedName of module.exports.keys()) {
          const resolved = resolveExport(
            modules,
            module.source.path,
            exportedName,
            state.limits.maxAliasDepth
          );
          if (
            resolved?.model.path === candidate.model.path &&
            resolved.model.name === candidate.model.name
          ) {
            candidate.exportNames.add(exportedName);
          }
        }
      }
    }
    addAction(
      state,
      entries,
      candidate.project,
      candidate.model,
      [...candidate.exportNames].sort(compareCodePoints),
      candidate.directiveScope
    );
  }
  return entries;
}

function symbolEntity(
  input: NextjsRouteActionTestInput,
  model: FunctionModel
): GraphEntity | undefined {
  return input.typescriptGraph.entities.find((entity) =>
    entity.kind === "symbol" &&
    entity.name === model.name &&
    entity.attributes.path === model.path
  );
}

function validCallEdge(
  edge: NextjsRouteActionTestInput["typescriptGraph"]["edges"][number],
  profileId: string,
  revision: string
): boolean {
  return edge.relation === "calls" &&
    edge.evidence.some((item) =>
      item.profile === profileId &&
      item.confidence === "confirmed" &&
      item.provenance === "static_source" &&
      item.revision === revision &&
      !item.stale
    );
}

function ownerId(entity: GraphEntity): string | undefined {
  const entityPath = entity.attributes.path;
  return entity.kind === "symbol" && typeof entityPath === "string"
    ? stableId("supabase-symbol", `${entityPath}\u0000${entity.name}`)
    : undefined;
}

function linkEntriesToSupabase(
  state: State,
  entries: readonly EntryModel[]
): readonly NextjsEntrySupabaseLink[] {
  const links: NextjsEntrySupabaseLink[] = [];
  const application = state.input.supabaseApplication;
  if (application === undefined) {
    degrade(state, ["entry_point_supabase_linkage"], "partial", "SUPABASE_ANALYSIS_UNAVAILABLE");
    return links;
  }
  if (!consume(
    state,
    application.calls.length,
    ["entry_point_supabase_linkage"]
  )) return links;
  const callsByOwnerProfile = new Map<
    string,
    Array<(typeof application.calls)[number]>
  >();
  for (const call of application.calls) {
    if (call.ownerSymbolId === undefined ||
        (call.databaseReferenceId === undefined &&
          call.apiName !== "from" && call.apiName !== "rpc")) continue;
    const key = `${call.profileId}\u0000${call.ownerSymbolId}`;
    const bucket = callsByOwnerProfile.get(key);
    if (bucket === undefined) callsByOwnerProfile.set(key, [call]);
    else bucket.push(call);
  }
  const entities = new Map(
    state.input.typescriptGraph.entities.map((entity) => [entity.id, entity])
  );
  const outgoing = new Map<string, Array<(typeof state.input.typescriptGraph.edges)[number]>>();
  for (const edge of state.input.typescriptGraph.edges) {
    if (edge.relation !== "calls") continue;
    const bucket = outgoing.get(edge.source);
    if (bucket === undefined) outgoing.set(edge.source, [edge]);
    else bucket.push(edge);
  }
  for (const entry of entries) {
    for (const profileId of entry.fact.profileIds) {
      const directOwner = stableId(
        "supabase-symbol",
        `${entry.model.path}\u0000${entry.model.name}`
      );
      const start = symbolEntity(state.input, entry.model);
      const queue: Array<{ entity?: GraphEntity; path: readonly string[] }> = [
        start === undefined ? { path: [] } : { entity: start, path: [start.id] }
      ];
      const visited = new Set<string>();
      let branches = 0;
      while (queue.length > 0) {
        if (!consume(state, 1, ["entry_point_call_paths"])) break;
        const current = queue.shift();
        if (current === undefined) break;
        if (current.entity !== undefined) {
          if (visited.has(current.entity.id)) continue;
          visited.add(current.entity.id);
        }
        const currentOwner = current.entity === undefined
          ? directOwner
          : ownerId(current.entity);
        for (const call of callsByOwnerProfile.get(
          `${profileId}\u0000${currentOwner ?? ""}`
        ) ?? []) {
          if (links.length >= state.limits.maxLinks) {
            state.truncated = true;
            degrade(
              state,
              ["entry_point_supabase_linkage"],
              "failed",
              "ENTRY_LINK_BOUND_EXHAUSTED"
            );
            return links;
          }
          const confidence =
            call.target.confidence === "confirmed" && call.controls.complete
              ? "confirmed" as const
              : "may" as const;
          if (confidence !== "confirmed") {
            degrade(
              state,
              ["entry_point_supabase_linkage"],
              "partial",
              "SUPABASE_REFERENCE_INCOMPLETE"
            );
          }
          const semantic = {
            callId: call.callId,
            entryId: entry.fact.entryId,
            path: current.path,
            profileId
          };
          links.push({
            linkId: stableId(
              "nextjs-entry-supabase-link",
              canonicalDatabaseJson(semantic as DatabaseJsonValue)
            ),
            entryId: entry.fact.entryId,
            supabaseCallId: call.callId,
            ...(call.databaseReferenceId === undefined
              ? {}
              : { databaseReferenceId: call.databaseReferenceId }),
            profileId,
            callPathEntityIds: current.path,
            callPathDepth: Math.max(0, current.path.length - 1),
            pathConfidence: current.entity !== undefined || entry.model.inline ? "confirmed" : "may",
            confidence,
            ...(call.target.objectId === undefined
              ? {}
              : { targetObjectId: call.target.objectId }),
            dependencyObjectIds: [...call.dependencyObjectIds]
              .sort(compareCodePoints),
            securityControlIds: [
              ...call.controls.capabilityIds,
              ...call.controls.findingIds
            ].sort(compareCodePoints)
          });
        }
        if (
          current.entity === undefined ||
          current.path.length > state.limits.maxCallPathDepth
        ) continue;
        for (const edge of outgoing.get(current.entity.id) ?? []) {
          branches += 1;
          if (branches > state.limits.maxCallPathBranches) {
            state.truncated = true;
            degrade(
              state,
              ["entry_point_call_paths", "entry_point_supabase_linkage"],
              "failed",
              "CALL_PATH_BRANCH_BOUND_EXHAUSTED"
            );
            break;
          }
          if (!validCallEdge(edge, profileId, state.input.workspace.revision)) {
            degrade(
              state,
              ["entry_point_call_paths"],
              "partial",
              "CALL_PATH_EDGE_NOT_CONFIRMED"
            );
            continue;
          }
          const target = entities.get(edge.target);
          if (target?.kind === "symbol") {
            queue.push({ entity: target, path: [...current.path, target.id] });
          }
        }
      }
      if (start === undefined && !entry.model.inline) {
        degrade(
          state,
          ["entry_point_call_paths"],
          "partial",
          "ENTRY_SYMBOL_NOT_IN_TYPESCRIPT_GRAPH"
        );
      }
    }
  }
  return [...new Map(links.map((link) => [link.linkId, link])).values()]
    .sort((left, right) => compareCodePoints(left.linkId, right.linkId));
}

function requestMethod(node: ts.Expression | undefined): NextjsHttpMethod | undefined {
  if (node === undefined) return "GET";
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  const property = node.properties.find((entry) =>
    ts.isPropertyAssignment(entry) &&
    (
      (ts.isIdentifier(entry.name) && entry.name.text === "method") ||
      (ts.isStringLiteralLike(entry.name) && entry.name.text === "method")
    )
  );
  if (
    property === undefined ||
    !ts.isPropertyAssignment(property) ||
    !ts.isStringLiteralLike(property.initializer)
  ) return undefined;
  const value = property.initializer.text.toUpperCase();
  return METHODS.includes(value as NextjsHttpMethod)
    ? value as NextjsHttpMethod
    : undefined;
}

function literalRequests(
  module: ModuleModel,
  state: State
): readonly { readonly path: string; readonly method: NextjsHttpMethod }[] {
  const result: Array<{ path: string; method: NextjsHttpMethod }> = [];
  const declaredNames = new Set<string>();
  const collectBindingName = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) declaredNames.add(name.text);
    else {
      for (const element of name.elements) {
        if (!ts.isOmittedExpression(element)) collectBindingName(element.name);
      }
    }
  };
  const collectDeclarations = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name !== undefined
    ) {
      declaredNames.add(node.name.text);
    } else if (
      ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isBindingElement(node)
    ) {
      collectBindingName(node.name);
    } else if (
      ts.isImportClause(node) &&
      node.name !== undefined
    ) {
      declaredNames.add(node.name.text);
    } else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) {
      declaredNames.add(node.name.text);
    }
    ts.forEachChild(node, collectDeclarations);
  };
  collectDeclarations(module.sourceFile);
  const globalMember = (
    expression: ts.Expression,
    name: "fetch" | "Request"
  ): boolean =>
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "globalThis" &&
    expression.name.text === name;
  const visit = (node: ts.Node): void => {
    if (result.length >= state.limits.maxLiteralRequests) {
      state.truncated = true;
      degrade(
        state,
        ["literal_http_route_test_linkage"],
        "failed",
        "LITERAL_REQUEST_BOUND_EXHAUSTED"
      );
      return;
    }
    let arguments_: readonly ts.Expression[] | undefined;
    if (
      ts.isCallExpression(node) &&
      (
        (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "fetch" &&
          !declaredNames.has("fetch")
        ) ||
        globalMember(node.expression, "fetch")
      )
    ) {
      arguments_ = node.arguments;
    } else if (
      ts.isNewExpression(node) &&
      (
        (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "Request" &&
          !declaredNames.has("Request")
        ) ||
        globalMember(node.expression, "Request")
      )
    ) {
      arguments_ = node.arguments;
    }
    const first = arguments_?.[0];
    if (
      first !== undefined &&
      ts.isStringLiteralLike(first) &&
      first.text.startsWith("/") &&
      !first.text.startsWith("//") &&
      !first.text.includes("?") &&
      !first.text.includes("#")
    ) {
      const method = requestMethod(arguments_?.[1]);
      if (method !== undefined) result.push({ path: first.text, method });
      else {
        degrade(
          state,
          ["literal_http_route_test_linkage"],
          "partial",
          "REQUEST_METHOD_UNRESOLVED"
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module.sourceFile);
  return result;
}

function templateMatches(template: string, requestPath: string): boolean {
  const templateParts = template.split("/").filter(Boolean);
  const requestParts = requestPath.split("/").filter(Boolean);
  let requestIndex = 0;
  for (const part of templateParts) {
    if (/^\[\[\.\.\..+\]\]$/u.test(part)) return true;
    if (/^\[\.\.\..+\]$/u.test(part)) {
      return requestIndex < requestParts.length;
    }
    if (requestIndex >= requestParts.length) return false;
    if (!/^\[.+\]$/u.test(part) && part !== requestParts[requestIndex]) {
      return false;
    }
    requestIndex += 1;
  }
  return requestIndex === requestParts.length;
}

function directTestLinks(
  state: State,
  modules: ReadonlyMap<string, ModuleModel>,
  entries: readonly EntryModel[],
  entryLinks: readonly NextjsEntrySupabaseLink[]
): readonly NextjsDirectTestLink[] {
  const classifiedTests = [...modules.values()]
    .filter((module) => TEST_PATH.test(module.source.path));
  const frameworkRoots = discoverTestFrameworkRoots(state.sources);
  if (!frameworkRoots.some((entry) => entry.supported)) {
    degrade(
      state,
      [
        "test_file_classification",
        "direct_test_subject_linkage",
        "literal_http_route_test_linkage"
      ],
      "partial",
      "SUPPORTED_TEST_FRAMEWORK_NOT_PROVEN"
    );
    return [];
  }
  if (classifiedTests.length === 0) return [];
  const frameworkSupportedFor = (testPath: string): boolean =>
    [...frameworkRoots]
      .filter((entry) =>
        entry.root === "" || testPath.startsWith(`${entry.root}/`)
      )
      .sort((left, right) => right.root.length - left.root.length)[0]
      ?.supported === true;
  const links: NextjsDirectTestLink[] = [];
  const entryById = new Map(entries.map((entry) => [
    entry.fact.entryId, entry
  ]));
  const symbolByEntry = new Map(entries.flatMap((entry) => {
    const entity = symbolEntity(state.input, entry.model);
    return entity === undefined ? [] : [[entry.fact.entryId, entity] as const];
  }));
  const entryIdsBySymbolId = new Map<string, string[]>();
  for (const [entryIdValue, entity] of symbolByEntry) {
    entryIdsBySymbolId.set(
      entity.id,
      [...(entryIdsBySymbolId.get(entity.id) ?? []), entryIdValue]
    );
  }
  const entryIdByModel = new Map(entries.map((entry) => [
    `${entry.model.path}\u0000${entry.model.name}`,
    entry.fact.entryId
  ]));
  const pathEntitiesByEntry = new Map<string, Set<string>>();
  for (const link of entryLinks) {
    const values = pathEntitiesByEntry.get(link.entryId) ?? new Set<string>();
    link.callPathEntityIds.forEach((value) => values.add(value));
    pathEntitiesByEntry.set(link.entryId, values);
  }
  const entityById = new Map(
    state.input.typescriptGraph.entities.map((entity) => [entity.id, entity])
  );
  const entryIdsByPathEntityId = new Map<string, string[]>();
  for (const [entryIdValue, entityIds] of pathEntitiesByEntry) {
    const entrySymbolId = symbolByEntry.get(entryIdValue)?.id;
    for (const entityId of entityIds) {
      if (entityId === entrySymbolId) continue;
      entryIdsByPathEntityId.set(
        entityId,
        [...(entryIdsByPathEntityId.get(entityId) ?? []), entryIdValue]
      );
    }
  }
  const callEdgesBySourcePath = new Map<
    string,
    typeof state.input.typescriptGraph.edges
  >();
  if (!consume(
    state,
    state.input.typescriptGraph.edges.length,
    ["direct_test_subject_linkage"]
  )) return [];
  for (const edge of state.input.typescriptGraph.edges) {
    if (edge.relation !== "calls") continue;
    const sourcePath = entityById.get(edge.source)?.attributes.path;
    if (typeof sourcePath !== "string") continue;
    callEdgesBySourcePath.set(
      sourcePath,
      [...(callEdgesBySourcePath.get(sourcePath) ?? []), edge]
    );
  }
  const routeEntriesByMethod = new Map<NextjsHttpMethod, EntryModel[]>();
  for (const entry of entries) {
    if (!("method" in entry.fact)) continue;
    routeEntriesByMethod.set(
      entry.fact.method,
      [...(routeEntriesByMethod.get(entry.fact.method) ?? []), entry]
    );
  }
  const frameworkProvenTests = classifiedTests.filter((module) =>
    frameworkSupportedFor(module.source.path)
  );
  if (frameworkProvenTests.length !== classifiedTests.length) {
    degrade(
      state,
      ["test_file_classification", "final_nextjs_test_summary"],
      "partial",
      "SUPPORTED_TEST_FRAMEWORK_NOT_PROVEN_FOR_TEST"
    );
  }
  const testModules = frameworkProvenTests
    .slice(0, state.limits.maxTests);
  if (frameworkProvenTests.length > state.limits.maxTests) {
    state.truncated = true;
    degrade(
      state,
      ["test_file_classification"],
      "failed",
      "TEST_FILE_BOUND_EXHAUSTED"
    );
  }
  const add = (
    testPath: string,
    entryIdValue: string,
    kind: NextjsDirectTestLink["kind"],
    confidence: NextjsDirectTestLink["confidence"],
    method?: NextjsHttpMethod
  ): void => {
    if (links.length >= state.limits.maxLinks) {
      state.truncated = true;
      degrade(
        state,
        ["direct_test_subject_linkage"],
        "failed",
        "TEST_LINK_BOUND_EXHAUSTED"
      );
      return;
    }
    const semantic = {
      confidence,
      entryId: entryIdValue,
      kind,
      method: method ?? null,
      testPath
    };
    const link = {
      linkId: stableId(
        "nextjs-direct-test-link",
        canonicalDatabaseJson(semantic as DatabaseJsonValue)
      ),
      testPath,
      entryId: entryIdValue,
      kind,
      confidence,
      ...(method === undefined ? {} : { method })
    };
    if (!links.some((entry) => entry.linkId === link.linkId)) links.push(link);
  };
  for (const test of testModules) {
    if (!consume(state, 1, ["test_file_classification"])) break;
    for (const edge of callEdgesBySourcePath.get(test.source.path) ?? []) {
      const candidateEntryIds = new Set([
        ...(entryIdsBySymbolId.get(edge.target) ?? []),
        ...(entryIdsByPathEntityId.get(edge.target) ?? [])
      ]);
      if (!consume(
        state,
        candidateEntryIds.size,
        ["direct_test_subject_linkage"]
      )) break;
      for (const entryIdValue of candidateEntryIds) {
        const entry = entryById.get(entryIdValue);
        const currentConfirmed = entry !== undefined &&
          edge.evidence.some((item) =>
            entry.fact.profileIds.includes(item.profile) &&
            item.confidence === "confirmed" &&
            item.provenance === "static_source" &&
            !item.stale
          );
        if (
          edge.target === symbolByEntry.get(entryIdValue)?.id &&
          currentConfirmed
        ) {
          add(test.source.path, entryIdValue, "direct_invocation", "confirmed");
        } else if (
          currentConfirmed &&
          entryIdsByPathEntityId.get(edge.target)?.includes(entryIdValue)
        ) {
          add(test.source.path, entryIdValue, "path_symbol", "confirmed");
        }
      }
    }
    for (const localName of test.imports.keys()) {
      const resolved = resolveImportedFunction(
        modules,
        test.source.path,
        localName,
        state.limits.maxAliasDepth
      );
      if (resolved === undefined) continue;
      const importedEntity = state.input.typescriptGraph.entities.find(
        (entity) =>
          entity.kind === "symbol" &&
          entity.name === resolved.model.name &&
          entity.attributes.path === resolved.model.path
      );
      const directEntryId = entryIdByModel.get(
        `${resolved.model.path}\u0000${resolved.model.name}`
      );
      const pathEntryIds = importedEntity === undefined
        ? []
        : entryIdsByPathEntityId.get(importedEntity.id) ?? [];
      if (!consume(
        state,
        1 + pathEntryIds.length,
        ["direct_test_subject_linkage"]
      )) break;
      if (directEntryId !== undefined) {
        add(test.source.path, directEntryId, "direct_import", "confirmed");
      } else {
        for (const entryIdValue of pathEntryIds) {
          add(test.source.path, entryIdValue, "path_symbol", "confirmed");
        }
      }
    }
    for (const request of literalRequests(test, state)) {
      const routeEntries = routeEntriesByMethod.get(request.method) ?? [];
      if (!consume(
        state,
        routeEntries.length,
        ["literal_http_route_test_linkage"]
      )) break;
      for (const entry of routeEntries) {
        if (
          "method" in entry.fact &&
          templateMatches(entry.fact.internalTemplate, request.path)
        ) {
          add(
            test.source.path,
            entry.fact.entryId,
            "literal_request",
            "may",
            request.method
          );
        }
      }
    }
  }
  return links.sort((left, right) => compareCodePoints(left.linkId, right.linkId));
}

function coverageResult(state: State): readonly NextjsLinkageCoverage[] {
  return NEXTJS_LINKAGE_CAPABILITIES.map((capabilityId) => {
    const entry = state.coverage.get(capabilityId) as CoverageState;
    return { capabilityId, ...entry };
  });
}

function buildResult(
  state: State,
  projects: readonly NextjsProjectFact[],
  routeMethods: readonly NextjsRouteMethodFact[],
  serverActions: readonly NextjsServerActionFact[],
  entrySupabaseLinks: readonly NextjsEntrySupabaseLink[],
  directTestLinksValue: readonly NextjsDirectTestLink[]
): NextjsRouteActionTestResult {
  const coverage = coverageResult(state);
  const diagnostics = [...state.diagnostics].sort((left, right) =>
    compareCodePoints(
      `${left.capabilityId}\u0000${left.code}\u0000${left.subjectId ?? ""}`,
      `${right.capabilityId}\u0000${right.code}\u0000${right.subjectId ?? ""}`
    )
  );
  const semantic: DatabaseJsonValue = {
    coverage: coverage as unknown as DatabaseJsonValue,
    diagnostics: diagnostics as unknown as DatabaseJsonValue,
    directTestLinks: directTestLinksValue as unknown as DatabaseJsonValue,
    entrySupabaseLinks: entrySupabaseLinks as unknown as DatabaseJsonValue,
    identity: {
      extractorId: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
      extractorVersion: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION,
      ...(state.input.supabaseApplication === undefined ? {} : {
        supabaseApplicationAnalysisId: state.input.supabaseApplication.analysisId
      }),
      typescriptGraphSnapshotId: state.input.typescriptGraph.snapshotId,
      workspace: state.input.workspace as unknown as DatabaseJsonValue
    },
    projects: projects as unknown as DatabaseJsonValue,
    routeMethods: routeMethods as unknown as DatabaseJsonValue,
    serverActions: serverActions as unknown as DatabaseJsonValue,
    truncated: state.truncated,
    work: state.work
  };
  const analysisHash = sha256(canonicalDatabaseJson({
    domain: "impact-atlas.nextjs-route-action-test-linkage.v1",
    semantic
  }));
  const incomplete = state.truncated ||
    coverage.some((entry) => entry.status !== "supported");
  return freezeDatabaseValue({
    formatVersion: 1,
    analysisId: stableId("nextjs-linkage-analysis", analysisHash),
    analysisHash,
    generatedAt: state.input.supabaseApplication === undefined
      ? state.input.generatedAt : state.input.supabaseApplication.generatedAt,
    sourceKind: "source_intent",
    limitation:
      "Static internal route, Server Action, Supabase-path, and test-relevance evidence only; not deployment, reachability, invocation, authentication, authorization, behavioral coverage, or test sufficiency.",
    identity: {
      workspace: state.input.workspace,
      typescriptGraphSnapshotId: state.input.typescriptGraph.snapshotId,
      ...(state.input.supabaseApplication === undefined ? {} : {
        supabaseApplicationAnalysisId: state.input.supabaseApplication.analysisId
      }),
      extractorId: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
      extractorVersion: NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION
    },
    coverage,
    projects,
    routeMethods,
    serverActions,
    entrySupabaseLinks,
    directTestLinks: directTestLinksValue,
    diagnostics,
    truncated: state.truncated,
    analyzedWork: state.work,
    conclusion: incomplete
      ? "withheld"
      : routeMethods.length + serverActions.length === 0
        ? "no_supported_entries"
        : "linked"
  });
}

export function analyzeNextjsRouteActionTestLinkage(
  input: NextjsRouteActionTestInput
): NextjsRouteActionTestResult {
  validateInput(input);
  const limits = resolveLimits(input.limits);
  const state: State = {
    input,
    limits,
    sources: [],
    coverage: new Map(NEXTJS_LINKAGE_CAPABILITIES.map((capability) => [
      capability,
      { status: "supported" as const, reasonCode: "SUPPORTED" }
    ])),
    diagnostics: [],
    work: 0,
    truncated: false
  };
  const sortedSources = [...input.sources].sort((left, right) =>
    compareCodePoints(left.path, right.path)
  );
  let sourceBytes = 0;
  const boundedSources: Array<
    NextjsRouteActionTestInput["sources"][number]
  > = [];
  for (const source of sortedSources.slice(0, limits.maxSources)) {
    const bytes = Buffer.byteLength(source.content, "utf8");
    if (sourceBytes + bytes > limits.maxSourceBytes) break;
    sourceBytes += bytes;
    boundedSources.push(source);
  }
  state.sources = boundedSources;
  if (boundedSources.length !== input.sources.length) {
    state.truncated = true;
    degrade(
      state,
      NEXTJS_LINKAGE_CAPABILITIES,
      "failed",
      "SOURCE_BOUND_EXHAUSTED"
    );
  }
  if (!consume(state, boundedSources.length, NEXTJS_LINKAGE_CAPABILITIES)) {
    state.sources = [];
  }
  const modules = parseModules(state.sources);
  let projects = [...discoverNextProjects(state.sources)];
  if (projects.length > limits.maxProjects) {
    projects = projects.slice(0, limits.maxProjects);
    state.truncated = true;
    degrade(
      state,
      ["package_version", "project_app_roots"],
      "failed",
      "PROJECT_BOUND_EXHAUSTED"
    );
  }
  let appRoots = 0;
  let remainingAppRoots = limits.maxAppRoots;
  const boundedProjects: NextjsProjectFact[] = [];
  for (const project of projects) {
    appRoots += project.appRoots.length;
    const retainedRoots = project.appRoots.slice(0, remainingAppRoots);
    remainingAppRoots -= retainedRoots.length;
    boundedProjects.push(
      retainedRoots.length === project.appRoots.length
        ? project
        : { ...project, appRoots: retainedRoots }
    );
    if (project.packageVersionStatus !== "known") {
      degrade(
        state,
        ["package_version", "final_nextjs_test_summary"],
        project.packageVersionStatus === "unsupported"
          ? "unsupported"
          : "partial",
        `NEXT_PACKAGE_${project.packageVersionStatus.toUpperCase()}`
      );
    }
    if (project.appRoots.length === 0) {
      degrade(
        state,
        ["project_app_roots"],
        "partial",
        "APP_ROUTER_ROOT_NOT_FOUND"
      );
    }
  }
  if (appRoots > limits.maxAppRoots) {
    state.truncated = true;
    degrade(
      state,
      ["project_app_roots"],
      "failed",
      "APP_ROOT_BOUND_EXHAUSTED"
    );
  }
  projects = boundedProjects;
  const routeEntries = extractRouteMethods(state, projects, modules);
  const actionEntries = extractServerActions(state, projects, modules);
  const entries = [...routeEntries, ...actionEntries];
  let entrySupabaseLinks = [
    ...linkEntriesToSupabase(state, entries)
  ];
  let testLinks = [
    ...directTestLinks(state, modules, entries, entrySupabaseLinks)
  ];
  let routeMethods = routeEntries.map((entry) =>
    entry.fact as NextjsRouteMethodFact
  ).sort((left, right) => compareCodePoints(left.entryId, right.entryId));
  let serverActions = actionEntries.map((entry) =>
    entry.fact as NextjsServerActionFact
  ).sort((left, right) => compareCodePoints(left.entryId, right.entryId));
  let result = buildResult(
    state,
    projects,
    routeMethods,
    serverActions,
    entrySupabaseLinks,
    testLinks
  );
  while (
    Buffer.byteLength(
      canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
      "utf8"
    ) > limits.maxSerializedBytes &&
    (
      testLinks.length > 0 ||
      entrySupabaseLinks.length > 0 ||
      serverActions.length > 0 ||
      routeMethods.length > 0 ||
      projects.length > 0
    )
  ) {
    state.truncated = true;
    degrade(
      state,
      NEXTJS_LINKAGE_CAPABILITIES,
      "failed",
      "SERIALIZED_OUTPUT_BOUND_EXHAUSTED"
    );
    if (testLinks.length > 0) testLinks.pop();
    else if (entrySupabaseLinks.length > 0) entrySupabaseLinks.pop();
    else if (serverActions.length > 0) serverActions.pop();
    else if (routeMethods.length > 0) routeMethods.pop();
    else projects.pop();
    result = buildResult(
      state,
      projects,
      routeMethods,
      serverActions,
      entrySupabaseLinks,
      testLinks
    );
  }
  if (
    Buffer.byteLength(
      canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
      "utf8"
    ) > limits.maxSerializedBytes
  ) {
    throw new RangeError(
      "Next.js linkage result exceeds its safe serialized bound."
    );
  }
  return result;
}
