import type { WorkspaceInput } from "../workspace/git-workspace.js";
import type { TypeScriptFileFacts } from "./typescript-extractor.js";
import type { TypeScriptProjectResolver } from "./typescript-project-resolver.js";

export function createTypeScriptModuleSideEffects(
  inputs: ReadonlyMap<string, WorkspaceInput>,
  facts: readonly TypeScriptFileFacts[],
  modules: TypeScriptProjectResolver
) {
  interface ModuleGraph {
    importers: Map<string, Set<string>>;
    dependencies: Map<string, Set<string>>;
    staticDependencies: Map<string, Set<string>>;
  }
  let graph: ModuleGraph | undefined;
  const append = (edges: Map<string, Set<string>>, from: string, to: string) => {
    let adjacent = edges.get(from);
    if (!adjacent) edges.set(from, adjacent = new Set());
    adjacent.add(to);
  };
  function dependencyGraph(): ModuleGraph {
    if (!graph) {
      const importers = new Map<string, Set<string>>();
      const dependencies = new Map<string, Set<string>>();
      const staticDependencies = new Map<string, Set<string>>();
      for (const file of facts) {
        const importer = inputs.get(file.path);
        if (!importer || file.parseFailures.length) continue;
        const add = (dependency: string | undefined, loadBeforeEvaluation: boolean) => {
          if (!dependency) return;
          append(importers, dependency, file.path);
          append(dependencies, file.path, dependency);
          if (loadBeforeEvaluation) append(staticDependencies, file.path, dependency);
        };
        for (const fact of file.imports) {
          if (!fact.typeOnly) add(modules.resolveImport(fact, importer).workspacePath, !fact.dynamic && !fact.commonJs);
        }
        for (const fact of file.exports) {
          if (!fact.typeOnly && fact.moduleSpecifier) add(modules.resolve(fact.moduleSpecifier, importer).workspacePath, true);
        }
      }
      graph = {importers, dependencies, staticDependencies};
    }
    return graph;
  }
  function affectedPaths(changed: readonly string[]): Set<string> {
    const affected = new Set(changed);
    if (!affected.size) return affected;
    const { importers, dependencies } = dependencyGraph();
    for (const dependency of affected) {
      for (const importer of importers.get(dependency) ?? []) affected.add(importer);
    }
    // Sibling dependencies can observe the same change under a shared entry.
    for (const importer of affected) {
      for (const dependency of dependencies.get(importer) ?? []) affected.add(dependency);
    }
    return affected;
  }
  const cycles = new Map<string, boolean>();
  function isInStaticCycle(path: string): boolean {
    const known = cycles.get(path);
    if (known !== undefined) return known;
    const { staticDependencies } = dependencyGraph();
    const reachable = new Set(staticDependencies.get(path));
    for (const dependency of reachable) {
      if (dependency === path) {
        cycles.set(path, true);
        return true;
      }
      for (const next of staticDependencies.get(dependency) ?? []) reachable.add(next);
    }
    cycles.set(path, false);
    return false;
  }
  return { affectedPaths, isInStaticCycle };
}
