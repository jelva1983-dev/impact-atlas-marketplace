import path from "node:path";
import type { AnalysisScope } from "../domain/index.js";

function fileRole(file: string): string {
  const ext = path.posix.extname(file).toLowerCase();
  if (/\.(?:[cm]?[jt]sx?|sql|py|ps1|sh|java|kt|kts|gradle|css|html|wasm|go|rs|c|cc|cpp|h|hpp|cs|swift|rb|php)$/.test(ext)) return "code_or_build";
  if (/\.(?:json|xml|toml|ya?ml|properties|ini)$/.test(ext)) return "structured_data_or_configuration";
  if (/\.(?:png|webp|svg|ttf|bcmap|pfb|ico|jpg|woff2?)$/.test(ext)) return "asset";
  if (/\.(?:log|jsonl|ndjson)$/.test(ext)) return "log_or_records";
  return "other";
}

export function inputCoverage(scope: AnalysisScope) {
  const byCause = { no_extractor: 0, build_or_cache: 0, other: 0 };
  const groups = new Map<string, { cause: keyof typeof byCause; area: string; role: string;
    format: string; reason: string; count: number; example: string }>();
  for (const item of scope.skippedInputs) {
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
  const examples = new Map<string,{extractorId:string; path:string}>();
  for (const item of scope.parseFailures) {
    failures.set(item.extractorId, (failures.get(item.extractorId) ?? 0) + 1);
    if (!examples.has(item.extractorId) && examples.size < 8)
      examples.set(item.extractorId,{extractorId:item.extractorId,path:item.path});
  }
  const rank = (g: {cause: string; role: string}) => g.cause === "build_or_cache" ? 3 :
    g.role === "code_or_build" ? 0 : g.role === "structured_data_or_configuration" ? 1 : 2;
  const sorted = [...groups.values()].sort((a,b) => rank(a) - rank(b) || b.count - a.count ||
    a.format.localeCompare(b.format) || a.area.localeCompare(b.area) || a.reason.localeCompare(b.reason));
  return {
    byCause, skipped: scope.skippedInputs.length, failures: scope.parseFailures.length,
    failureExamples:[...examples.values()],
    failedPaths: new Set(scope.parseFailures.map(x => x.path)).size,
    byExtractor: Object.fromEntries(failures), groups: sorted.slice(0, 24),
    otherGroups: Math.max(0, sorted.length - 24), otherInputs: sorted.slice(24).reduce((sum, g) => sum + g.count, 0)
  };
}
