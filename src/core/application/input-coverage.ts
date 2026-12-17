import path from "node:path";
import type { AnalysisScope, RelationDiagnosticAvailability } from "../domain/index.js";

// Reducer failures concern the modeled migration history. Do not equate
// these with SQL grammar errors, or expose unbounded diagnostic text.
export function migrationIssue(message: string) {
  const code = /^(POSTGRES_SOURCE_[A-Z_]{1,64}):/u.exec(message)?.[1];
  return code;
}

function fileRole(file: string): string {
  const ext = path.posix.extname(file).toLowerCase();
  if (/\.(?:[cm]?[jt]sx?|sql|py|ps1|sh|java|kt|kts|gradle|css|html|wasm|go|rs|c|cc|cpp|h|hpp|cs|swift|rb|php)$/.test(ext)) return "code_or_build";
  if (/\.(?:json|xml|toml|ya?ml|properties|ini)$/.test(ext)) return "structured_data_or_configuration";
  if (/\.(?:png|webp|svg|ttf|bcmap|pfb|ico|jpg|woff2?)$/.test(ext)) return "asset";
  if (/\.(?:log|jsonl|ndjson)$/.test(ext)) return "log_or_records";
  return "other";
}

export function inputCategory(pathValue:string, reason:string) {
  if (reason.startsWith("Excluded by the generic dependency-store")) return "dependency";
  if (reason.startsWith("Excluded by the default build-output")) return "build_output";
  if (reason.startsWith("Migration partially")) return "migration_partial";
  if (reason.startsWith("Migration scanned")) return "migration_scanned";
  if (reason.startsWith("Indexed standalone")) return "sql_partial";
  if (reason.startsWith("Archived source")) return "archive";
  if (reason.startsWith("Static ")) return "static_partial";
  if (pathValue.endsWith(".sql")) return "other_sql";
  if (pathValue.startsWith("docs/")) return "documentation";
  if (pathValue.startsWith("public/")) return "public";
  return fileRole(pathValue);
}

export function relationBreakdown(scope:AnalysisScope, available?:RelationDiagnosticAvailability) {
  if (available?.state !== "available") return;
  const {primaryReasonTotals,totalAttempts}=available.summary;
  if (totalAttempts!==scope.unknownRelations ||
      primaryReasonTotals.reduce((sum,r)=>sum+r.count,0)!==totalAttempts) return;
  const sorted=[...primaryReasonTotals].sort((a,b)=>b.count-a.count || a.primaryReason.localeCompare(b.primaryReason));
  return {totalAttempts, reasons:sorted.slice(0,40).map(r=>({code:r.primaryReason,count:r.count})),
    otherAttempts:sorted.slice(40).reduce((sum,r)=>sum+r.count,0)};
}

export function localGaps(scope:AnalysisScope, target:string, affected:readonly string[],
  sites?:import("./relation-sites.js").RelationSites, callerId?:string) {
  const relevant=new Set([target,...affected]);
  type Gap = {path:string;reason:string;line?:number;column?:number;callerId?:string;
    block?:string;candidateIds?:readonly string[]};
  // Keep the focus visible even when the workspace has thousands of gaps.
  const groups: Gap[][] = [[],[],[],[]];
  let matches=0, callerMatches=0;
  const record=(path:string,reason:string,line?:number,column?:number,owner?:string,
    block?:string,ids?:readonly string[])=>{
    if (!relevant.has(path)) return;
    const focused=!!callerId && callerId===owner;
    matches++;
    if (focused) callerMatches++;
    const bucket=groups[focused ? 0 : path===target ? 1 : !owner ? 2 : 3]!;
    if (bucket.length < 8) bucket.push({path,reason,...(line ? {line} : {}),
      ...(column ? {column} : {}),...(owner ? {callerId:owner} : {}),...(block ? {block} : {}),
      ...(ids?.length ? {candidateIds:ids.slice(0,8)} : {})});
  };
  for (const f of scope.parseFailures) record(f.path,f.hint ?? f.code ?? f.extractorId,f.line);
  for (const s of scope.skippedInputs) if (s.impact==="unknown_impact") record(s.path,inputCategory(s.path,s.reason));
  if (sites) for (const [,reason,path,line,column,owner,block,ids] of sites.rows)
    record(path,reason,line,column,owner,block,ids);
  const gaps=groups.flat().slice(0,8);
  return {callerMatches, basis:"target_and_reported_paths" as const, matches,gaps,omitted:matches-gaps.length,
    workspaceUnknown:scope.unknownRelations,workspaceTruncated:scope.truncated};
}

export function inputCoverage(scope: AnalysisScope, available?:RelationDiagnosticAvailability) {
  const stages: Record<string,number>={};
  const problems=new Set<string>();
  const diagnostics=relationBreakdown(scope,available);
  const samples=new Map<string,{extractorId:string;path:string;code?:string;line?:number;hint?:string;candidatePath?:string;candidateLine?:number}>();
  for (const f of scope.parseFailures) {
    // Preserve each producer in the raw receipt. Only merge identical parser
    // reports from the two TS passes for the issue counter.
    const producer=/^(typescript-ast|typescript-application-query-discovery)$/u.test(f.extractorId)
      ? "typescript" : f.extractorId;
    problems.add(JSON.stringify([f.path,producer,f.message,producer==="typescript"?0:f.line]));
    const key=f.hint??f.code??f.extractorId;
    if(!samples.has(key)&&samples.size<12) samples.set(key,{
      extractorId:f.extractorId,path:f.path,...(f.code?{code:f.code}:{}),
      ...(f.candidatePath?{candidatePath:f.candidatePath,candidateLine:f.candidateLine!}:{}),
      ...(f.line?{line:f.line}:{}),...(f.hint?{hint:f.hint}:{})});
  }

  const byCause = { no_extractor: 0, build_or_cache: 0, other: 0 };
  const groups = new Map<string, { cause: keyof typeof byCause; area: string; role: string;
    format: string; reason: string; count: number; example: string }>();
  for (const item of scope.skippedInputs) {
    const stage=inputCategory(item.path,item.reason);
    stages[stage]=(stages[stage]??0)+1;
    const cause = item.reason.startsWith("No active extractor claimed") ? "no_extractor" :
      item.reason.startsWith("Excluded by the default build-output") ? "build_or_cache" : "other";
    byCause[cause]++;
    const area = item.path.includes("/") ? item.path.split("/", 1)[0]! : ".";
    const format = path.posix.extname(item.path).toLowerCase().slice(1, 25) || "(none)";
    const role = fileRole(item.path);
    const key = JSON.stringify([area, role, format, item.reason]);
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { area, cause, role, format, reason: item.reason, count: 1, example: item.path });
  }
  const failures = new Map<string, number>();
  const migrationIssues = new Map<string, Set<string>>();
  const migrationCounts = new Map<string,number>();
  const examples = new Map<string,{extractorId:string; path:string}>();
  const migrationReview: {path:string;line:number;code:string;hint:string;candidatePath?:string;candidateLine?:number}[]=[];
  for (const item of scope.parseFailures) {
    const code = item.path.endsWith(".sql") && migrationIssue(item.message);
    if (code) {
      if (item.line) migrationReview.push({path:item.path,line:item.line,code,
        hint:item.hint ?? "inspect_migration",
        ...(item.candidatePath ? {candidatePath:item.candidatePath} : {}),
        ...(item.candidateLine ? {candidateLine:item.candidateLine} : {})});
      const paths = migrationIssues.get(code) ?? new Set<string>();
      paths.add(item.path);
      migrationIssues.set(code, paths);
      migrationCounts.set(code, (migrationCounts.get(code) ?? 0) + 1);
    }
    failures.set(item.extractorId, (failures.get(item.extractorId) ?? 0) + 1);
    if (!examples.has(item.extractorId) && examples.size < 8)
      examples.set(item.extractorId,{extractorId:item.extractorId,path:item.path});
  }
  const rank = (g: {cause: string; role: string}) => g.cause === "build_or_cache" ? 3 :
    g.role === "code_or_build" ? 0 : g.role === "structured_data_or_configuration" ? 1 : 2;
  const sorted = [...groups.values()].sort((a,b) => rank(a) - rank(b) || b.count - a.count ||
    a.format.localeCompare(b.format) || a.area.localeCompare(b.area) || a.reason.localeCompare(b.reason));
  return {
    ...(migrationReview.length ? {migrationReview:migrationReview.slice(0,32),
      additionalMigrationLocations:Math.max(0,migrationReview.length-32)} : {}),
    stages, distinctReports:problems.size, diagnosticExamples:[...samples.values()],
    ...(diagnostics ? {relations:diagnostics} : {}),
    byCause, skipped: scope.skippedInputs.length, failures: scope.parseFailures.length,
    failureExamples:[...examples.values()],
    ...(migrationIssues.size ? {
      migrationIssues: [...migrationIssues].sort(([a],[b])=>a.localeCompare(b)).slice(0,8)
        .map(([code, paths])=>({code, count:migrationCounts.get(code)!, files:paths.size})),
      otherMigrationCodes: Math.max(0,migrationIssues.size-8)
    } : {}),
    failedPaths: new Set(scope.parseFailures.map(x => x.path)).size,
    byExtractor: Object.fromEntries(failures), groups: sorted.slice(0, 24),
    otherGroups: Math.max(0, sorted.length - 24), otherInputs: sorted.slice(24).reduce((sum, g) => sum + g.count, 0)
  };
}
