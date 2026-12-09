import type { AtlasIndex } from "./atlas-engine.js";
import { getGraphEntityQueryIndex } from "./graph-query-index.js";
import { normalizeWorkspaceRelativePath } from "../workspace/bounded-workspace-file.js";

type TestOutcome = "passed" | "failed" | "skipped";

export interface ChangeTestResults {
  readonly generation: string;
  readonly files: readonly { readonly path: string; readonly outcome: TestOutcome }[];
}

export const MAX_CHANGE_TEST_RESULTS = 128;

export function bindChangeTestResults(index: AtlasIndex, results: ChangeTestResults | undefined) {
  if (!results) return undefined;
  if (results.generation !== index.graph.snapshotId) throw new RangeError("Test results belong to a different generation.");
  if (results.files.length > MAX_CHANGE_TEST_RESULTS) throw new RangeError("Too many test results.");
  const { entitiesByPath } = getGraphEntityQueryIndex(index.graph);
  const bound = new Map<string, TestOutcome>();
  for (const result of results.files) {
    const path = normalizeWorkspaceRelativePath(result.path);
    if (!path || bound.has(path) || !entitiesByPath.get(path)?.some(entity => entity.kind === "test")) {
      throw new RangeError("Each test result must name a distinct indexed test file.");
    }
    bound.set(path, result.outcome);
  }
  return bound;
}

export function changeTestVerification(
  rows: readonly { path: string; isTest: boolean }[],
  reported: ReadonlyMap<string, TestOutcome> | undefined
) {
  const counts = { selected: 0, passed: 0, failed: 0, skipped: 0, not_reported: 0 };
  const examples = new Map<Exclude<TestOutcome, "passed"> | "not_reported", string>();
  for (const row of rows) {
    if (!row.isTest) continue;
    counts.selected++;
    const outcome = reported?.get(row.path) ?? "not_reported";
    counts[outcome]++;
    if (outcome !== "passed" && !examples.has(outcome)) examples.set(outcome, row.path);
  }
  return {
    provenance: reported?.size ? "client_reported" as const : "no_results_reported" as const,
    counts,
    outsideSelectedImpact: (reported?.size ?? 0) - counts.passed - counts.failed - counts.skipped,
    next: [...examples.entries()].map(([outcome, path]) => ({ path, outcome }))
  };
}
