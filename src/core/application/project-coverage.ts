import path from "node:path";
import type { AnalysisScope, ExtractorStatus, SnapshotId } from "../domain/index.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import { isTestPath } from "./typescript-test-contributor.js";

const manifestKinds = new Map([
  ["package.json", "node"], ["tsconfig.json", "typescript"], ["deno.json", "deno"],
  ["build.gradle", "gradle"], ["build.gradle.kts", "gradle"], ["settings.gradle", "gradle"],
  ["settings.gradle.kts", "gradle"], ["pom.xml", "maven"], ["pyproject.toml", "python"],
  ["go.mod", "go"], ["Cargo.toml", "rust"], ["Gemfile", "ruby"], ["composer.json", "php"],
  ["vercel.json", "vercel"], ["Dockerfile", "container"], ["docker-compose.yml", "container"],
  ["compose.yaml", "container"], ["AndroidManifest.xml", "android"]
]);
const languageByExtension = new Map(Object.entries({
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".kt": "kotlin", ".kts": "kotlin", ".java": "java", ".sql": "sql", ".py": "python",
  ".go": "go", ".rs": "rust", ".cs": "csharp", ".swift": "swift", ".dart": "dart",
  ".rb": "ruby", ".php": "php", ".c": "c", ".cpp": "cpp", ".cc": "cpp", ".wasm": "wasm"
}));
const maxGroups = 12;

export function projectCoverage(workspace: GitWorkspaceSnapshot, index?: {
  snapshotId: SnapshotId; scope: AnalysisScope; indexedFiles: number;
}) {
  const languages = new Map<string, number>();
  const manifests = new Map<string, Set<string>>();
  let presentInputs = 0;
  let testCandidates = 0;
  for (const input of workspace.inputs) {
    if (input.state !== "present") continue;
    presentInputs++;
    const language = languageByExtension.get(path.posix.extname(input.path).toLowerCase());
    if (language) {
      languages.set(language, (languages.get(language) ?? 0) + 1);
      if (isTestPath(input.path) || input.path.includes("/src/androidTest/")) testCandidates++;
    }
    const marker = manifestKinds.get(path.posix.basename(input.path)) ??
      (input.path.endsWith("supabase/config.toml") ? "supabase" : undefined);
    if (!marker) continue;
    const root = path.posix.dirname(input.path);
    const kinds = manifests.get(root) ?? new Set<string>();
    kinds.add(marker);
    manifests.set(root, kinds);
  }
  const analyzerCounts = new Map<string, Record<ExtractorStatus, number>>();
  for (const extractor of index?.scope.extractors ?? []) {
    const counts = analyzerCounts.get(extractor.extractorId) ?? { supported: 0, partial: 0, unsupported: 0, failed: 0 };
    counts[extractor.status]++;
    analyzerCounts.set(extractor.extractorId, counts);
  }
  const orderedLanguages = [...languages].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const orderedRoots = [...manifests].sort((a, b) => a[0].split("/").length - b[0].split("/").length ||
    a[0].localeCompare(b[0]));
  const orderedAnalyzers = [...analyzerCounts].sort((a, b) => a[0].localeCompare(b[0]));
  const omitted = { languages: Math.max(0, languages.size - maxGroups),
    manifestRoots: Math.max(0, manifests.size - maxGroups), analyzers: Math.max(0, analyzerCounts.size - maxGroups) };
  return {
    workspace: { presentInputs, excludedBeforeAnalysis: workspace.excludedInputs.length,
      languages: orderedLanguages.slice(0, maxGroups).map(([name, files]) => ({ name, files })),
      manifestRoots: orderedRoots.slice(0, maxGroups).map(([root, kinds]) => ({ root, kinds: [...kinds].sort() })),
      testCandidates },
    index: index ? {
      generation: index.snapshotId, revision: index.scope.revision, overlay: index.scope.overlayId,
      freshness: index.scope.overlayFreshness, indexedFiles: index.indexedFiles,
      profiles: index.scope.profiles,
      intentionalExclusions: index.scope.skippedInputs.filter(item => item.impact === "safe_exclusion").length,
      unknownImpactInputs: index.scope.skippedInputs.filter(item => item.impact === "unknown_impact").length,
      failedPaths: new Set(index.scope.parseFailures.map(item => item.path)).size,
      analyzers: orderedAnalyzers.slice(0, maxGroups).map(([id, status]) => ({ id, ...status })),
    } : null,
    omitted
  };
}
