import path from "node:path";

import ts from "typescript";
import { declarationPackages } from "./typescript-declaration-catalog.js";

import type { ImportFact } from "./typescript-extractor.js";
import { createNpmPackageVersionReader } from "./typescript-npm-package-version.js";
import type {
  GitWorkspaceSnapshot,
  WorkspaceInput
} from "../workspace/git-workspace.js";

export interface TypeScriptModuleResolution {
  readonly workspacePath?: string;
  readonly emittedSourcePath?: string;
  readonly external: boolean;
  readonly configPath?: string;
  readonly packageVersion?: string;
}

export interface TypeScriptProjectResolver {
  resolve(
    moduleSpecifier: string,
    containingInput: WorkspaceInput,
    commonJs?: true,
    requireBase?: string,
    versionedPackage?: string,
    dynamicImport?: boolean
  ): TypeScriptModuleResolution;
  resolveImport(fact: ImportFact, containingInput: WorkspaceInput): TypeScriptModuleResolution;
  allowsRuntimeLibrary(containingInput: WorkspaceInput, family: "ecmascript" | "web"): boolean;
}

export function isJsonModulePath(filePath: string): boolean {
  return /\.json$/iu.test(filePath);
}

interface ParsedProjectConfig {
  readonly path: string;
  readonly absolutePath: string;
  readonly directory: string;
  readonly options: ts.CompilerOptions;
  readonly fileNames: ReadonlySet<string>;
}

function canonicalAbsolute(value: string): string {
  const normalized = path.normalize(path.resolve(value));
  return ts.sys.useCaseSensitiveFileNames
    ? normalized
    : normalized.toLowerCase();
}

function workspaceRelative(
  root: string,
  absolutePath: string,
  inputPaths: ReadonlySet<string>
): string | undefined {
  const relative = path.relative(root, absolutePath).split(path.sep).join("/");
  if (
    relative === ".." ||
    relative.startsWith("../") ||
    path.isAbsolute(relative) ||
    !inputPaths.has(relative)
  ) {
    return undefined;
  }
  return relative;
}

function isUnder(directory: string, absolutePath: string): boolean {
  const relative = path.relative(directory, absolutePath);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function configRank(
  config: ParsedProjectConfig,
  containingFile: string
): readonly [number, number, string] {
  const relative = path.relative(config.directory, containingFile);
  const distance = relative.split(path.sep).length;
  return [
    distance,
    path.basename(config.path).toLowerCase() === "tsconfig.json" ? 0 : 1,
    config.path
  ];
}

function compareRank(
  left: readonly [number, number, string],
  right: readonly [number, number, string]
): number {
  return left[0] - right[0] || left[1] - right[1] ||
    (left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0);
}

function matchesPathPattern(
  moduleSpecifier: string,
  pattern: string
): boolean {
  const wildcard = pattern.indexOf("*");
  if (wildcard < 0) return moduleSpecifier === pattern;
  return moduleSpecifier.startsWith(pattern.slice(0, wildcard)) &&
    moduleSpecifier.endsWith(pattern.slice(wildcard + 1));
}

function isConfiguredWorkspaceSpecifier(
  moduleSpecifier: string,
  options: ts.CompilerOptions
): boolean {
  return Object.keys(options.paths ?? {}).some((pattern) =>
    matchesPathPattern(moduleSpecifier, pattern)
  );
}

function parseProjectConfigs(
  workspace: GitWorkspaceSnapshot
): readonly ParsedProjectConfig[] {
  const configInputs = workspace.inputs
    .filter((input) =>
      input.state === "present" &&
      /^(?:tsconfig|jsconfig)(?:\.[^/\\]+)?\.json$/i.test(path.basename(input.path))
    )
    .sort((left, right) => left.path.localeCompare(right.path));
  const host: ts.ParseConfigFileHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined
  };
  const parsed: ParsedProjectConfig[] = [];
  for (const input of configInputs) {
    const result = ts.getParsedCommandLineOfConfigFile(
      input.absolutePath,
      {},
      host
    );
    if (result === undefined) continue;
    parsed.push({
      path: input.path,
      absolutePath: input.absolutePath,
      directory: path.dirname(input.absolutePath),
      options: result.options,
      fileNames: new Set(result.fileNames.map(canonicalAbsolute))
    });
  }
  return parsed;
}

export function createTypeScriptProjectResolver(
  workspace: GitWorkspaceSnapshot,
  sourceInputs: readonly WorkspaceInput[]
): TypeScriptProjectResolver {
  const root = workspace.identity.root;
  const inputPaths = new Set(sourceInputs.map((input) => input.path));
  const configs = parseProjectConfigs(workspace);
  const defaults: ParsedProjectConfig = {
    path: "<compiler-defaults>",
    absolutePath: root,
    directory: root,
    options: {
      allowJs: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext
    },
    fileNames: new Set()
  };
  const lockedVersion = createNpmPackageVersionReader(workspace);
  const resolutionCaches = new Map<string, ts.ModuleResolutionCache>();
  const configByContainingPath = new Map<string, ParsedProjectConfig>();
  const staticModes = new Map<string, ts.ResolutionMode>();
  const inputsByName = new Map(sourceInputs.map(input => [canonicalAbsolute(input.absolutePath), input]));
  const emittedSources = new Map<string, string | undefined>();

  function sourceForOutput(output: string): string | undefined {
    const key = canonicalAbsolute(output);
    if (emittedSources.has(key)) return emittedSources.get(key);
    const sources = new Set<string>();
    for (const config of configs) {
      const {outDir, rootDir, noEmit, emitDeclarationOnly, outFile} = config.options;
      if (!outDir || !rootDir || noEmit || emitDeclarationOnly || outFile || !isUnder(outDir, output)) continue;
      const stem = path.relative(outDir, output).replace(/\.[cm]?jsx?$/u, "");
      for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]) {
        const file = path.resolve(rootDir, stem + ext);
        const name = canonicalAbsolute(file);
        if (!config.fileNames.has(name) || /\.d\.[cm]?ts$/u.test(file)) continue;
        const normalized = file.split(path.sep).join("/");
        const outputs = ts.getOutputFileNames({
          options: config.options, fileNames: [normalized], errors: []
        }, normalized, !ts.sys.useCaseSensitiveFileNames);
        if (outputs.some(p => canonicalAbsolute(p) === key)) sources.add(name);
      }
    }
    const source = sources.size === 1 ? inputsByName.get([...sources][0]!)?.path : undefined;
    emittedSources.set(key, source);
    return source;
  }

  function configFor(containingInput: WorkspaceInput): ParsedProjectConfig {
    const cached = configByContainingPath.get(containingInput.path);
    if (cached !== undefined) return cached;
    const containing = canonicalAbsolute(containingInput.absolutePath);
    const candidates = configs.filter((config) =>
      isUnder(config.directory, containingInput.absolutePath)
    );
    const included = configs.filter((config) =>
      config.fileNames.has(containing)
    );
    const selected = (included.length > 0 ? included : candidates)
      .sort((left, right) => Number(isUnder(right.directory, containingInput.absolutePath)) -
        Number(isUnder(left.directory, containingInput.absolutePath)) || compareRank(
        configRank(left, containingInput.absolutePath),
        configRank(right, containingInput.absolutePath)
      ))[0] ?? defaults;
    configByContainingPath.set(containingInput.path, selected);
    return selected;
  }

  const resolver: TypeScriptProjectResolver = {
    allowsRuntimeLibrary(containingInput, family) {
      const options = configFor(containingInput).options;
      return !options.noLib && (family === "ecmascript" || options.lib === undefined ||
        options.lib.some((name) => /^lib\.(?:dom|webworker)(?:\.|$)/iu.test(name)));
    },
    resolveImport(fact, containingInput) {
      return resolver.resolve(fact.moduleSpecifier, containingInput, fact.commonJs || fact.importEquals,
        fact.requireBase, undefined, fact.dynamic);
    },
    resolve(moduleSpecifier, containingInput, commonJs, requireBase, versionedPackage, dynamicImport) {
      if (requireBase !== undefined) {
        const absolutePath = path.resolve(path.dirname(containingInput.absolutePath), requireBase);
        const anchor = workspaceRelative(root, absolutePath, inputPaths);
        if (anchor === undefined) return {external: false};
        containingInput = {...containingInput, path: anchor, absolutePath};
      }
      const config = configFor(containingInput);
      // A literal Node require can load JSON independently of TypeScript's
      // resolveJsonModule setting for ESM imports.
      const jsonRequire = commonJs === true && isJsonModulePath(moduleSpecifier);
      const options = jsonRequire ? { ...config.options, resolveJsonModule: true } : config.options;
      const cacheKey = jsonRequire ? config.absolutePath + "\0json-require" : config.absolutePath;
      let cache = resolutionCaches.get(cacheKey);
      if (cache === undefined) {
        cache = ts.createModuleResolutionCache(
          config.directory,
          (fileName) => canonicalAbsolute(fileName),
          options
        );
        resolutionCaches.set(cacheKey, cache);
      }
      if (!staticModes.has(containingInput.path)) {
        staticModes.set(containingInput.path, ts.getImpliedNodeFormatForFile(
          containingInput.absolutePath, cache.getPackageJsonInfoCache(), ts.sys, config.options
        ));
      }
      const mode = commonJs ? ts.ModuleKind.CommonJS : dynamicImport ? ts.ModuleKind.ESNext : staticModes.get(containingInput.path);
      const resolved = ts.resolveModuleName(
        moduleSpecifier,
        containingInput.absolutePath,
        options,
        ts.sys,
        cache,
        undefined,
        mode
      ).resolvedModule;
      const resolvedPath = resolved === undefined
        ? undefined
        : workspaceRelative(root, resolved.resolvedFileName, inputPaths);
      if (resolvedPath !== undefined) {
        return {
          workspacePath: resolvedPath,
          external: false,
          configPath: config.path
        };
      }
      // Keep a declared build output separate from an indexed module. The
      // artifact on disk may be missing or older than its current source.
      if (!commonJs && /^\.\.?\//u.test(moduleSpecifier) && /\.[cm]?jsx?$/u.test(moduleSpecifier)) {
        const output = path.resolve(path.dirname(containingInput.absolutePath), moduleSpecifier);
        const emittedSourcePath = isUnder(root, output) ? sourceForOutput(output) : undefined;
        if (emittedSourcePath !== undefined) return {external: false, emittedSourcePath, configPath: config.path};
      }
      const configuredWorkspaceSpecifier = isConfiguredWorkspaceSpecifier(
        moduleSpecifier,
        config.options
      );
      const external = !moduleSpecifier.startsWith(".") &&
        !configuredWorkspaceSpecifier &&
        (resolved?.isExternalLibraryImport === true || moduleSpecifier.startsWith("node:") || resolved === undefined);
      // Package contracts describe the source dependency recorded by the lock.
      // Ignored installation contents must not change the graph for that source.
      const packageVersion = external && versionedPackage
        ? lockedVersion(declarationPackages.get(versionedPackage)?.owner ?? versionedPackage,
            containingInput.path, declarationPackages.has(versionedPackage)) : undefined;
      return {
        external,
        configPath: config.path,
        ...(packageVersion === undefined ? {} : { packageVersion })
      };
    }
  };
  return resolver;
}
