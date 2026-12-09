import path from "node:path";

import type {
  Evidence,
  GraphEntity
} from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import type { WorkspaceInput } from "../workspace/git-workspace.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import { testKey } from "./graph-keys.js";

export const SOURCE_FILE_READ_TEST_CONDITION = "source-file-read";

export function isTestPath(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/").toLowerCase();
  return (
    /(?:^|\/)(?:test|tests|__tests__)\//u.test(normalized) ||
    /\.(?:spec|test)\.[cm]?[jt]sx?$/u.test(normalized)
  );
}

export function configuredTestPaths(workspace: GitWorkspaceSnapshot): ReadonlySet<string> {
  const present = new Set(workspace.inputs.filter(input => input.state === "present").map(input => input.path));
  const paths = new Set<string>();
  for (const input of workspace.inputs) {
    if (input.state !== "present" || path.posix.basename(input.path) !== "package.json") continue;
    const read = readBoundedWorkspaceUtf8(input, workspace.identity.root, 256 * 1024);
    if (!("text" in read)) continue;
    let scripts: unknown;
    try { scripts = JSON.parse(read.text)?.scripts; }
    catch { continue; }
    if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) continue;
    for (const [name, command] of Object.entries(scripts)) {
      if (!/^test(?::[\w-]+)*$/u.test(name) || typeof command !== "string") continue;
      const match = /^(?:node|tsx|ts-node)(?:\s+--test)?\s+((?:\.\/)?[\w./-]+\.[cm]?[jt]sx?)$/u.exec(command.trim());
      if (!match || match[1]!.startsWith("/") || match[1]!.split("/").includes("..")) continue;
      const target = path.posix.join(path.posix.dirname(input.path), match[1]!);
      if (present.has(target)) paths.add(target);
    }
  }
  return paths;
}

export function createJestGlobalMatcher(
  workspace: GitWorkspaceSnapshot
): (filePath: string, explicit: boolean) => "configured" | "explicit" | undefined {
  const noMatch = () => undefined;
  const config = workspace.inputs.find((input) =>
    input.state === "present" && input.path === "jest.config.json"
  ) ?? workspace.inputs.find(input => input.state === "present" && input.path === "package.json");
  if (config === undefined) return noMatch;
  const manifest = config.path === "package.json";
  if (manifest && workspace.inputs.some(input => input.state === "present" &&
    /^jest\.config\.[cm]?[jt]s$/u.test(input.path))) return noMatch;
  const read = readBoundedWorkspaceUtf8(config, workspace.identity.root, 128 * 1024);
  if (!("text" in read)) return noMatch;
  try {
    const parsed = JSON.parse(read.text);
    const value = manifest ? parsed?.jest : parsed;
    if (!value || typeof value !== "object" || Array.isArray(value) || value.injectGlobals === false ||
        value.projects !== undefined || (manifest && (value.preset !== undefined ||
          (value.injectGlobals !== undefined && value.injectGlobals !== true))) ||
        value.runner !== undefined || value.testRunner !== undefined ||
        (value.rootDir !== undefined && value.rootDir !== ".")) return noMatch;
    // Compile only literal suffixes. Never evaluate arbitrary repository regexps.
    let suffixes: string[] | undefined;
    if (value.testRegex !== undefined) {
      const regexes: unknown = typeof value.testRegex === "string" ? [value.testRegex] : value.testRegex;
      if (value.testMatch !== undefined || value.preset !== undefined || !Array.isArray(regexes) ||
          !regexes.length || regexes.length > 32 || !regexes.every(pattern =>
            typeof pattern === "string" && pattern.length <= 128 && /^(?:\\\.[\w-]+)+\$$/u.test(pattern)))
        return noMatch;
      suffixes = regexes.map((pattern: string) => pattern.slice(0, -1).replaceAll("\\.", "."));
    }
    const roots: unknown = value.roots ?? ["<rootDir>"];
    const patterns: unknown = value.testMatch ?? [
      "**/__tests__/**/*.?([mc])[jt]s?(x)", "**/?(*.)+(spec|test).?([mc])[jt]s?(x)"
    ];
    const ignored: unknown = value.testPathIgnorePatterns ?? ["/node_modules/"];
    if (!Array.isArray(roots) || roots.length > 32 ||
        !roots.every((item) => typeof item === "string" && item.length <= 512 &&
          /^(?:<rootDir>(?:\/|$)|\.\/)?(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*$/u.test(item) &&
          !item.split("/").includes("..") && item !== "") ||
        !Array.isArray(patterns) || patterns.length > 32 ||
        !patterns.every((item) => typeof item === "string" && item.length <= 512 &&
          !item.startsWith("!") && !item.includes("<rootDir>")) ||
        !Array.isArray(ignored) || ignored.length > 128 ||
        !ignored.every((item) => typeof item === "string" && item.length <= 512 &&
          /^(?:<rootDir>)?(?:[A-Za-z0-9_./-]|\\\.)+$/u.test(item))) return noMatch;
    const ignores = ignored.map((item: string) =>
      new RegExp(item.replace(/^<rootDir>/u, "^"), "u")
    );
    const rootPaths = roots.map((item: string) =>
      path.posix.normalize(item.replace(/^<rootDir>(?:\/|$)/u, "")).replace(/\/$/u, "")
    );
    return (filePath, explicit) => {
      if (!rootPaths.some(root => root === "." || filePath.startsWith(`${root}/`)) ||
          ignores.some(pattern => pattern.test(`/${filePath}`))) return undefined;
      if (suffixes ? suffixes.some(suffix => filePath.endsWith(suffix))
        : patterns.some(pattern => path.posix.matchesGlob(filePath, pattern))) return "configured";
      if (explicit && value.globals === undefined &&
          (value.injectGlobals === undefined || value.injectGlobals === true)) return "explicit";
      return undefined;
    };
  } catch {
    return noMatch;
  }
}

export function addTypeScriptTestEntity(
  builder: InMemoryGraphBuilder,
  projectId: string,
  input: WorkspaceInput,
  file: GraphEntity,
  evidence: readonly Evidence[],
  configured = false
): GraphEntity | undefined {
  if (!configured && !isTestPath(input.path)) {
    return undefined;
  }
  const test = builder.addEntity({
    key: testKey(projectId, input.path),
    kind: "test",
    name: input.path,
    attributes: {
      path: input.path,
      language: "typescript-javascript"
    }
  });
  builder.addEdge({
    source: file.id,
    target: test.id,
    relation: "contains",
    evidence
  });
  return test;
}

export function addTestedImport(
  builder: InMemoryGraphBuilder,
  test: GraphEntity | undefined,
  target: GraphEntity,
  evidence: readonly Evidence[],
  condition: string | undefined
): void {
  if (test === undefined) {
    return;
  }
  builder.addEdge({
    source: test.id,
    target: target.id,
    relation: "tests",
    evidence,
    ...(condition === undefined ? {} : { condition })
  });
}
