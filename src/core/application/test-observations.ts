import type { DependencyEdge, EntityId, Evidence, ProjectGraph, SourceLocation } from "../domain/index.js";
import { MEMBER_CALL_REFERENCE, EXTERNAL_MEMBER_REFERENCE } from "../domain/evidence.js";
import { stableId } from "../infrastructure/hash.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { getGraphEntityQueryIndex } from "./graph-query-index.js";
import ts from "typescript";
import { extractProfileConstraint } from "../extraction/profile-condition.js";
import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";

export interface TestTrace {
  readonly generation: string;
  readonly profile: string;
  readonly testPath: string;
  readonly runId: string;
  readonly calls: readonly {readonly site: SourceLocation; readonly target: SourceLocation;
    readonly owner?: SourceLocation | undefined}[];
}

export function spanKey(l: SourceLocation) {
  return JSON.stringify([l.path, l.startLine, l.startColumn, l.endLine, l.endColumn]);
}

function nodeSpan(n: ts.Node): SourceLocation {
  const sf = n.getSourceFile();
  const a = sf.getLineAndCharacterOfPosition(n.getStart(sf)), b = sf.getLineAndCharacterOfPosition(n.end);
  return {path:sf.fileName,startLine:a.line+1,startColumn:a.character+1,endLine:b.line+1,endColumn:b.character+1};
}

// Only a direct lexical body can supply a missing site anchor. Never cross
// a nested callback, class, parameter initializer, or profile boundary.
export function lexicalTraceOwner(
  call: ts.CallExpression, targets: ReadonlyMap<string, EntityId | null>
): SourceLocation | undefined {
  if (extractProfileConstraint(call, undefined, true)) return undefined;
  for (let child: ts.Node = call, parent = child.parent; parent; child = parent, parent = parent.parent) {
    if (ts.isClassLike(parent) || ts.isModuleDeclaration(parent)) return undefined;
    if (!ts.isFunctionLike(parent)) continue;
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) ||
        ts.isFunctionExpression(parent) || ts.isArrowFunction(parent)) && parent.body === child) {
      const direct = nodeSpan(parent);
      const outer = parent.parent;
      if ((ts.isVariableDeclaration(outer) || ts.isPropertyAssignment(outer)) && outer.initializer === parent) {
        const wrapper = nodeSpan(outer);
        if (targets.has(spanKey(wrapper))) {
          if (targets.has(spanKey(direct)) && targets.get(spanKey(direct)) !== targets.get(spanKey(wrapper)))
            return undefined;
          return targets.get(spanKey(wrapper)) ? wrapper : undefined;
        }
      }
      return targets.get(spanKey(direct)) ? direct : undefined;
    }
    return undefined;
  }
  return undefined;
}

// Never derive an owner or executable target from a name, a line number,
// another observation or file-level coverage.
export function traceAnchors(index: AtlasIndex, profile: string, files?: ReadonlySet<string>) {
  const {entityById} = getGraphEntityQueryIndex(index.graph);
  const sites = new Map<string, EntityId | null>();
  const targets = new Map<string, EntityId | null>();
  const add = (map: typeof sites, key: string, id: EntityId) => {
    map.set(key, map.has(key) && map.get(key) !== id ? null : id);
  };
  for (const edge of index.graph.edges) {
    const declaration = edge.relation === "contains";
    if (!declaration && !["calls","may_call","references"].includes(edge.relation)) continue;
    const owner = entityById.get(declaration ? edge.target : edge.source);
    if (!owner || (files && !files.has(String(owner.attributes.path))) ||
        owner.attributes.typeMember || owner.attributes.nonCallable ||
        (declaration && (owner.kind !== "symbol" ||
          !["method","function"].includes(String(owner.attributes.declarationKind))))) continue;
    for (const e of edge.evidence) {
      const l = e.location;
      if (e.stale || e.profile !== profile || e.confidence === "unknown" || e.provenance === "runtime_observation" ||
          !l?.endLine || !l.endColumn || l.path !== owner.attributes.path ||
          (edge.relation === "references" && e.detail !== MEMBER_CALL_REFERENCE && e.detail !== EXTERNAL_MEMBER_REFERENCE))
        continue;
      add(declaration ? targets : sites, spanKey(l), owner.id);
    }
  }
  return { sites, targets };
}

const anchors = new WeakMap<ProjectGraph, Map<string, ReturnType<typeof traceAnchors>>>();
function bindings(index: AtlasIndex, profile: string) {
  let profiles = anchors.get(index.graph);
  if (!profiles) anchors.set(index.graph, profiles = new Map());
  let result = profiles.get(profile);
  if (!result) profiles.set(profile, result = traceAnchors(index, profile));
  return result;
}

export function bindTestTrace(index: AtlasIndex, trace: TestTrace) {
  const tests = getGraphEntityQueryIndex(index.graph).entitiesByPath.get(trace.testPath)?.filter(e => e.kind === "test");
  if (index.scope.overlayFreshness !== "fresh" || trace.generation !== index.graph.snapshotId ||
      !index.scope.profiles.includes(trace.profile) || tests?.length !== 1 ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(trace.runId) || trace.calls.length > 256) return undefined;
  const test = tests[0]!;
  if (!trace.calls.length) return {test,calls:[]};
  const {sites, targets} = bindings(index, trace.profile);
  const unique = new Map<string, {source: EntityId; target: EntityId; site: SourceLocation}>();
  for (const pair of trace.calls) {
    const site = spanKey(pair.site);
    // Never override an existing or ambiguous anchor. Admission verifies the
    // exact owner AST span before storing it for subsequent graph projections.
    if (pair.owner && (sites.has(site) || pair.owner.path !== pair.site.path)) return undefined;
    const source = pair.owner ? targets.get(spanKey(pair.owner)) : sites.get(site);
    const target = targets.get(spanKey(pair.target));
    if (!source || !target) return undefined;
    unique.set(JSON.stringify([site,target]), {source, target, site: pair.site});
  }
  return {test, calls: [...unique.values()]};
}

const projections = new WeakMap<ProjectGraph, {key: string; graph: ProjectGraph}>();

// At admission, check bodies and call syntax in hash-verified source. A
// contains edge alone may describe an overload, ambient or abstract method.
// New languages need an equivalent validator before accepting observations.
export function checkTraceSyntax(index: AtlasIndex, trace: TestTrace): boolean {
  const pending = new Map<string,Set<string>>();
  const owners = new Map<string,string>();
  for (const pair of trace.calls) {
    if (!pair.owner) continue;
    const site = spanKey(pair.site), owner = spanKey(pair.owner);
    if (owners.has(site) && owners.get(site) !== owner) return false;
    owners.set(site,owner);
  }
  for (const pair of trace.calls) for (const role of ["site","target"] as const) {
    const loc=pair[role];
    if (!/\.[cm]?[jt]sx?$/iu.test(loc.path) || /\.d\.[cm]?ts$/iu.test(loc.path)) return false;
    let spans=pending.get(loc.path);
    if (!spans) pending.set(loc.path,spans=new Set());
    spans.add(role+spanKey(loc));
  }
  if (pending.size>128) return false;
  let budget=16*1024*1024;
  for (const input of index.workspace.inputs) {
    const spans=pending.get(input.path);
    if (!spans) continue;
    if (input.state!=="present" || budget<=0 || index.scope.parseFailures.some(f=>f.path===input.path)) return false;
    const read=readBoundedTypeScriptSource(input,index.workspace.identity.root,Math.min(2*1024*1024,budget));
    if (!("text" in read)) return false;
    budget-=Buffer.byteLength(read.text);
    const sf=ts.createSourceFile(input.path,read.text,ts.ScriptTarget.Latest,true);
    const work:ts.Node[]=[sf];
    while (work.length && spans.size) {
      const n=work.pop()!;
      const fn=ts.isPropertyAssignment(n)||ts.isVariableDeclaration(n) ? n.initializer : n;
      const executable=fn && (ts.isFunctionDeclaration(fn)||ts.isMethodDeclaration(fn)||
        ts.isFunctionExpression(fn)||ts.isArrowFunction(fn)) && fn.body;
      const role=ts.isCallExpression(n) ? "site" : executable ? "target" : undefined;
      if (role) {
        const key = spanKey(nodeSpan(n));
        if (ts.isCallExpression(n) && owners.has(key)) {
          const owner = lexicalTraceOwner(n, bindings(index,trace.profile).targets);
          if (!owner || spanKey(owner) !== owners.get(key)) return false;
        }
        spans.delete(role+key);
      }
      ts.forEachChild(n,child=>{work.push(child)});
    }
    if (spans.size) return false;
    pending.delete(input.path);
  }
  return pending.size===0;
}

export function withTestTraces(index: AtlasIndex, traces: readonly TestTrace[]): AtlasIndex {
  if (!traces.length || index.scope.overlayFreshness !== "fresh") return index;
  const key = stableId("test-traces", JSON.stringify([index.sourceLinkProjection,traces]));
  const cached = projections.get(index.graph);
  if (cached?.key === key) return {...index, graph:cached.graph, sourceLinkProjection:key};
  const edges: DependencyEdge[] = [];
  for (const trace of traces) {
    const bound = bindTestTrace(index,trace);
    if (!bound) throw new Error("Stored test trace does not match its indexed anchors.");
    for (const {source,target,site} of bound.calls) {
      const evidence: Evidence = {
        kind:"observed", confidence:"observed", provenance:"runtime_observation",
        extractorId:"client-test-trace", extractorVersion:"1", revision:index.scope.revision,
        profile:trace.profile, validFrom:index.scope.generatedAt, stale:false, location:site,
        detail:"Client-reported execution in " + trace.testPath + " (run " + trace.runId +
          "). Atlas checked the source locations. Other executions may select other targets."
      };
      for (const relation of ["observed_call","tests"] as const) {
        const id = stableId("edge",JSON.stringify([trace.generation,trace.profile,trace.runId,
          bound.test.id,source,target,spanKey(site),relation]));
        edges.push({id, source:relation === "tests" ? bound.test.id : source, target, relation,
          directed:true, condition:"client-reported test execution", evidence:[evidence]});
      }
    }
  }
  const graph = Object.freeze({...index.graph, edges:Object.freeze([...index.graph.edges,...edges])});
  projections.set(index.graph,{key,graph});
  return {...index, graph, sourceLinkProjection:key};
}
