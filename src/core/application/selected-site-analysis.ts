import ts from "typescript";
import type { AtlasIndex } from "./atlas-engine.js";
import type { AnalysisProfile, DependencyEdge, GraphEntity, SourceLocation } from "../domain/index.js";
import { getDirectionalGraphEdgeIndex, getGraphEntityQueryIndex } from "./graph-query-index.js";
import { spanKey } from "./test-observations.js";
import { readBoundedTypeScriptSource, readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import type { WorkspaceInput } from "../workspace/git-workspace.js";
import {
  extractTypeScriptWorkspaceFile, isTypeScriptJavaScriptPath, type CallFact, type TypeScriptFileFacts
} from "../extraction/typescript-extractor.js";
import { createTypeScriptProjectResolver } from "../extraction/typescript-project-resolver.js";
import { createTypeScriptModuleSideEffects } from "../extraction/typescript-module-side-effects.js";
import { createTypeScriptProjectCallResolver, type ProjectCallTarget } from "../extraction/typescript-project-call-resolver.js";
import { kotlinPathCandidates } from "./kotlin-http-value-flow.js";

export type SiteInspectionMode = "sites" | "deep";
const maxFiles = 12;
const maxBytes = 4 * 1024 * 1024;
const maxFileBytes = 1024 * 1024;
const maxSites = 96;
const maxCandidates = 8;

export interface SiteTarget {
  readonly id?: string;
  readonly name: string;
  readonly path?: string;
  readonly evidence: "confirmed" | "may" | "observed" | "signature" | "scoped_candidate";
}

export interface SiteResult {
  readonly path: string;
  readonly line: number | null;
  readonly column?: number;
  readonly profile?: string;
  readonly kind: "call" | "reference" | "database" | "http" | "input";
  readonly reason: string;
  readonly diagnosticCode?: number;
  readonly extractorId?: string;
  readonly targets?: readonly SiteTarget[];
  readonly valueOrigins?: readonly { readonly address: string; readonly path: string; readonly line: number }[];
}

function inRange(location: SourceLocation, ranges?: readonly SourceLocation[]): boolean {
  return ranges === undefined || ranges.some(range => range.path === location.path &&
    (location.startLine > range.startLine ||
      location.startLine === range.startLine && location.startColumn >= range.startColumn) &&
    (location.startLine < (range.endLine ?? range.startLine) ||
      location.startLine === (range.endLine ?? range.startLine) &&
      location.startColumn < (range.endColumn ?? Number.MAX_SAFE_INTEGER)));
}

function applies(call: CallFact, profile: AnalysisProfile): boolean {
  const c = call.profileConstraint;
  return (!c?.targets || c.targets.includes(profile.target)) && (!c?.modes || c.modes.includes(profile.mode));
}

function candidate(
  target: ProjectCallTarget,
  byPath: ReadonlyMap<string, readonly GraphEntity[]>
): SiteTarget | undefined {
  if (target.kind !== "symbol") return target.kind === "wasm" ? undefined :
    { name: target.packageName, evidence: "scoped_candidate" };
  const matches = byPath.get(target.path)?.filter(entity => entity.kind === "symbol" && entity.name === target.name);
  if (matches?.length !== 1) return undefined;
  return { id: matches[0]!.id, name: target.name, path: target.path, evidence: "scoped_candidate" };
}

/** Recheck this generation's files and retain query-time findings apart from the graph. */
export function inspectSelectedSites(
  index: AtlasIndex,
  seeds: readonly GraphEntity[],
  impactFiles: readonly { readonly path: string; readonly verifyFirst: boolean }[],
  mode: SiteInspectionMode,
  additionalFiles: readonly string[] = [],
  siteOffset = 0
) {
  const { graph, workspace } = index;
  const { entitiesByPath, entityById } = getGraphEntityQueryIndex(graph);
  const incoming = getDirectionalGraphEdgeIndex(graph,"reverse");
  const outgoing = getDirectionalGraphEdgeIndex(graph,"forward");
  const profiles = index.profiles;
  const inputs = new Map(workspace.inputs.filter(input => input.state === "present").map(input => [input.path,input]));
  const wanted = new Set<string>();
  const ranges = new Map<string, SourceLocation[]>();
  const whole = new Set<string>();
  const missingSeedRanges = new Set<string>();
  for (const seed of seeds) {
    const path = seed.attributes.path;
    if (typeof path !== "string") continue;
    wanted.add(path);
    if (seed.kind === "file" || seed.kind === "module") {
      whole.add(path);
      continue;
    }
    const declarations = (incoming.get(seed.id) ?? []).filter(edge => edge.relation === "contains")
      .flatMap(edge => edge.evidence.flatMap(item => item.location?.path === path && item.location.endLine
        ? [item.location] : []));
    if (declarations.length) ranges.set(path,[...ranges.get(path) ?? [],...declarations]);
    else missingSeedRanges.add(path);
  }
  for (const path of additionalFiles) {
    if (!inputs.has(path) || !entitiesByPath.has(path)) throw new RangeError("Inspection files must be indexed exact workspace paths.");
    wanted.add(path);
    whole.add(path);
  }
  for (const file of [...impactFiles].sort((a,b) => Number(b.verifyFirst) - Number(a.verifyFirst)))
    wanted.add(file.path);
  const requested = [...wanted];
  const selected = requested.slice(0,maxFiles);
  const selectedPaths = new Set(selected);
  const failures = new Map<string, Set<string>>();
  for (const failure of index.scope.parseFailures) {
    if (!selectedPaths.has(failure.path)) continue;
    const extractors = failures.get(failure.path) ?? new Set<string>();
    extractors.add(failure.extractorId);
    failures.set(failure.path, extractors);
  }
  const exclusions = new Map(index.scope.skippedInputs.filter(item =>
    item.impact === "unknown_impact" && selectedPaths.has(item.path)).map(item => [item.path,item.reason]));
  const examined = new Set<string>();
  const opened = new Set<string>();
  const facts = new Map<string, TypeScriptFileFacts>();
  const admittedInputs = new Map<string, WorkspaceInput>();
  const missingFiles = new Map<string,string>();
  const compilerIssues = new Map<string, SiteResult[]>();
  const unresolvedImports = new Map<string, SiteResult[]>();
  const kotlinSources: {path:string; text:string}[] = [];
  const results: SiteResult[] = [];
  let bytes = 0;
  let attempts = 0;
  let scanned = 0;
  const onPage = () => scanned >= siteOffset && results.length < maxSites;
  const add = (site: SiteResult) => {
    if (onPage()) results.push(site);
    scanned++;
  };
  const modules = mode === "deep" ? createTypeScriptProjectResolver(workspace,[...inputs.values()]) : undefined;
  function load(path: string) {
    if (examined.has(path)) return;
    const input = inputs.get(path);
    if (!input) {
      missingFiles.set(path,"not_a_present_index_input");
      return;
    }
    examined.add(path);
    const kotlin = mode === "deep" && path.endsWith(".kt");
    if (!kotlin && !isTypeScriptJavaScriptPath(path)) return;
    const allowance = Math.min(maxFileBytes,maxBytes-bytes);
    if (allowance <= 0) {
      missingFiles.set(path,"source_budget");
      return;
    }
    const source = kotlin ? readBoundedWorkspaceUtf8(input,workspace.identity.root,allowance)
      : readBoundedTypeScriptSource(input,workspace.identity.root,allowance);
    if (!("text" in source)) {
      missingFiles.set(path,source.code === "input_too_large" ? "source_budget" : source.code);
      return;
    }
    opened.add(path);
    bytes += source.buffer.byteLength;
    if (kotlin) {
      kotlinSources.push({ path, text:source.text });
      return;
    }
    // The extractor independently checks the indexed hash before using bytes.
    let extracted: TypeScriptFileFacts;
    try { extracted = extractTypeScriptWorkspaceFile(input,workspace.identity.root); }
    catch { missingFiles.set(path,"source_changed_or_unreadable"); return; }
    if (extracted.parseFailures.length) {
      missingFiles.set(path,"parse_failure");
      if (selectedPaths.has(path)) {
        const parsed = ts.createSourceFile(path, source.text, ts.ScriptTarget.Latest);
        const diagnostics = (parsed as ts.SourceFile & {parseDiagnostics: readonly ts.DiagnosticWithLocation[]}).parseDiagnostics;
        compilerIssues.set(path, diagnostics.slice(0, 32).map(item => {
          const at = parsed.getLineAndCharacterOfPosition(item.start);
          return {path, line:at.line + 1, column:at.character + 1, kind:"input", reason:"typescript_syntax_error",
            diagnosticCode:item.code};
        }));
      }
      return;
    }
    facts.set(path,extracted);
    admittedInputs.set(path,input);
  }
  selected.forEach(load);
  const uncheckedDependencies = new Set<string>();
  if (modules) {
    // Reserve room for dependency context even when the file report is large.
    for (const [path,file] of facts) {
      for (const imported of file.imports) {
        const dep = modules.resolveImport(imported,admittedInputs.get(path)!);
        const destination = dep.workspacePath ?? dep.emittedSourcePath;
        if (!destination && !dep.external && selectedPaths.has(path)) {
          const issue = {path, line:imported.location.startLine, column:imported.location.startColumn,
            kind:"input" as const, reason:"workspace_import_not_resolved_by_compiler"};
          const entries = unresolvedImports.get(path) ?? [];
          entries.push(issue);
          unresolvedImports.set(path, entries);
        }
        if (!destination || !isTypeScriptJavaScriptPath(destination) || examined.has(destination)) continue;
        if (examined.size >= maxFiles + 12 || bytes >= maxBytes) uncheckedDependencies.add(destination);
        else load(destination);
      }
    }
  }
  const sideEffects = modules && createTypeScriptModuleSideEffects(admittedInputs,[...facts.values()],modules);
  const resolvers = new Map<boolean, ReturnType<typeof createTypeScriptProjectCallResolver>>();
  function resolver(profile: AnalysisProfile) {
    if (!modules || !sideEffects) return undefined;
    const node = profile.target === "node";
    let active = resolvers.get(node);
    if (!active) {
      const riskyInputs = new Set(facts.keys());
      active = createTypeScriptProjectCallResolver(workspace.identity.root,admittedInputs,[...facts.values()],
        modules,node,sideEffects.affectedPaths,riskyInputs,riskyInputs);
      resolvers.set(node,active);
    }
    return active;
  }
  function graphTargets(edges: readonly DependencyEdge[], profile: string, location: SourceLocation) {
    const unique = new Map<string,SiteTarget>();
    for (const edge of edges) {
      const target = entityById.get(edge.target);
      if (!target) continue;
      const evidence = edge.evidence.find(item => item.profile === profile && !item.stale &&
        item.location && spanKey(item.location) === spanKey(location));
      if (!evidence || evidence.confidence === "unknown") continue;
      const certainty = edge.relation === "references" ? "signature" : evidence.confidence;
      const path = target.attributes.path;
      unique.set(target.id + ":" + certainty, {
        name: target.name, id: target.id, evidence:certainty,
        ...(typeof path === "string" ? {path} : {})
      });
    }
    return [...unique.values()];
  }
  for (const result of kotlinPathCandidates(kotlinSources)) {
    if (missingSeedRanges.has(result.path) && !whole.has(result.path) && !ranges.has(result.path)) continue;
    if (!inRange({path:result.path,startLine:result.line,startColumn:result.column},
      whole.has(result.path) ? undefined : ranges.get(result.path))) continue;
    add({ path:result.path,line:result.line,column:result.column,kind:"http",reason:"address_candidates_without_transport_proof",
      valueOrigins:result.addresses });
  }
  for (const path of selected) {
    const compiler = compilerIssues.get(path) ?? [];
    for (const issue of compiler) add(issue);
    const readIssue = missingFiles.get(path);
    if (readIssue && readIssue !== "parse_failure") add({path,line:null,kind:"input",reason:readIssue});
    for (const extractorId of failures.get(path) ?? []) {
      if (compiler.length > 0 && ["typescript-ast","typescript-application-query-discovery"].includes(extractorId)) continue;
      add({path,line:null,kind:"input",reason:"atlas_extractor_reported_issue",extractorId});
    }
    if (readIssue === "parse_failure" && !compiler.length && !failures.has(path))
      add({path,line:null,kind:"input",reason:"atlas_extractor_reported_issue"});
    for (const issue of unresolvedImports.get(path) ?? []) add(issue);
    if (missingSeedRanges.has(path) && !whole.has(path)) {
      add({path,line:null,kind:"input",reason:"symbol_source_range_unavailable"});
      if (!ranges.has(path)) continue;
    }
    const rangesForFile = whole.has(path) ? undefined : ranges.get(path);
    const entities = entitiesByPath.get(path) ?? [];
    const siteEdges = new Map<string,DependencyEdge[]>();
    for (const entity of entities) {
      for (const edge of outgoing.get(entity.id) ?? []) {
        if (!["calls","may_call","references","observed_call","executes"].includes(edge.relation)) continue;
        for (const v of edge.evidence) {
          if (v.stale || v.location?.path !== path) continue;
          const key = v.profile + "\0" + spanKey(v.location);
          const bucket = siteEdges.get(key);
          if (bucket) bucket.push(edge);
          else siteEdges.set(key,[edge]);
        }
      }
      const a = entity.attributes;
      const isHttp = a.entryKind === "android_http_site";
      if (entity.kind !== "query" && !isHttp) continue;
      const location = (incoming.get(entity.id) ?? []).find(edge => edge.relation === "contains")
        ?.evidence.find(item => !item.stale && item.location?.path === path)?.location;
      if (!location || !inRange(location,rangesForFile)) continue;
      let reason: string | undefined;
      if (isHttp && a.status !== "linked") reason = typeof a.reason === "string" ? a.reason : "http_target_open";
      if (entity.kind === "query") {
        if (typeof a.exclusionReason === "string") reason = a.exclusionReason;
        else if (a.terminalState === "STATIC_UNRESOLVED") reason = "catalog_target_unresolved";
        else if (a.terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED") reason = "dynamic_database_target";
        else if (a.analysisStatus === "unsupported" && a.status === "static") reason = "catalog_binding_or_adapter_unavailable";
        else if (a.status === "dynamic") reason = "dynamic_sql";
        else if (a.terminalState === "LINKED" && outgoing.get(entity.id)?.some(edge =>
          edge.evidence.some(item => item.confidence === "may"))) reason = "database_candidate_requires_confirmation";
      }
      if (reason) add({path,line:location.startLine,column:location.startColumn,kind:isHttp ? "http" : "database",reason,
        ...(typeof a.profileId === "string" ? {profile:a.profileId} : {})});
    }
    const exclusion = exclusions.get(path);
    if (exclusion && exclusion !== readIssue) add({path,line:null,kind:"input",reason:exclusion});
    const file = facts.get(path);
    if (!file) continue;
    const sites = new Map<string,{call:CallFact; unsupported:boolean}>();
    for (const [calls,unsupported] of [[file.calls,false],[file.unmodeledMemberCalls ?? [],true]] as const) {
      for (const call of calls) {
        if (!inRange(call.location,rangesForFile)) continue;
        const key = (call.relation ?? "calls") + spanKey(call.location);
        if (!sites.has(key)) sites.set(key,{call,unsupported});
      }
    }
    for (const {call,unsupported} of sites.values()) {
      for (const profile of profiles) {
        if (!applies(call,profile)) continue;
        const key = profile.id + "\0" + spanKey(call.location);
        const targets = graphTargets(siteEdges.get(key) ?? [],profile.id,call.location);
        const executable = targets.filter(t => t.evidence === "confirmed" || t.evidence === "may");
        const kind = call.relation === "references" ? "reference" : "call";
        if (executable.length === 1 && executable[0]?.evidence === "confirmed" ||
          kind === "reference" && targets.some(t => t.evidence === "signature")) continue;
        let reason = executable.length > 1 ? "several_indexed_targets" :
          executable.length === 1 ? "indexed_candidate_only" :
          targets.some(t => t.evidence === "observed") ? "observed_only" :
          targets.some(t => t.evidence === "signature") ? "signature_without_implementation" :
          unsupported ? "unsupported_call_form" : "target_unproven";
        if (!targets.length && mode === "deep" && onPage()) {
          attempts++;
          const resolved = resolver(profile)?.resolve(call,false,undefined,false,block => { reason = block; });
          for (const item of resolved?.targets ?? []) {
            const found = candidate(item,entitiesByPath);
            if (found) targets.push(found);
          }
          if (targets.length) reason = "candidate_from_scoped_analysis";
        }
        add({ path,line:call.location.startLine,column:call.location.startColumn,profile:profile.id,kind,reason,
          ...(targets.length ? {targets:targets.slice(0,maxCandidates)} : {}) });
      }
    }
  }
  const after = siteOffset + results.length;
  return {
    mode, generation: graph.snapshotId, filesExamined: [...examined], sourceFilesOpened: [...opened],
    unopenedImpactFiles: requested.length-selected.length, unopenedDependencyFiles: uncheckedDependencies.size,
    checks: attempts, siteOffset, nextSiteOffset: scanned > after ? after : null,
    withheldSites: Math.max(0,scanned-after), sites: results,
    scope: "selected_indexed_files" as const,
    closedWorld: false
  };
}
