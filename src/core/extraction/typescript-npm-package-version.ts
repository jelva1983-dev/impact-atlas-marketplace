import path from "node:path";

import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function* parentDirectories(file: string): Iterable<string> {
  for (let directory = path.posix.dirname(file); directory !== "."; directory = path.posix.dirname(directory)) {
    yield directory;
  }
  yield ".";
}

const requestFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

function matchesLockedRequest(
  manifest: Record<string, unknown> | undefined,
  recorded: Record<string, unknown> | undefined,
  specifier: string
): boolean {
  for (const field of requestFields) {
    const dependencies = jsonObject(manifest?.[field]);
    if (!dependencies || !Object.hasOwn(dependencies, specifier)) continue;
    const requested = dependencies[specifier];
    if (typeof requested !== "string" || /[:/\\#]/u.test(requested) ||
        requested !== jsonObject(recorded?.[field])?.[specifier]) return false;
  }
  return true;
}

function matchesLockedOverrides(manifest: Record<string, unknown> | undefined, specifier: string, version: string): boolean {
  if (manifest?.overrides === undefined) return true;
  const overrides = jsonObject(manifest.overrides);
  if (!overrides) return false;
  const pending = [overrides];
  let visited = 0;
  while (pending.length > 0) {
    for (const [selector, override] of Object.entries(pending.pop()!)) {
      if (++visited > 4096) return false;
      const nested = jsonObject(override);
      if (nested) pending.push(nested);
      if (selector !== specifier && !selector.startsWith(specifier + "@")) continue;
      const replacement = nested ? nested["."] : override;
      if (replacement === undefined || replacement === version) continue;
      if (replacement === "$" + specifier && requestFields.some(field => {
        const request = jsonObject(manifest?.[field])?.[specifier];
        return typeof request === "string" && !/[:/\\#]/u.test(request);
      })) continue;
      return false;
    }
  }
  return true;
}

export function createNpmPackageVersionReader(workspace: GitWorkspaceSnapshot) {
  const alternativeLocks = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
  const metadataNames = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", ...alternativeLocks]);
  const metadata = new Map(workspace.inputs.filter(input => input.state === "present" &&
    metadataNames.has(path.posix.basename(input.path))).map(input => [input.path, input]));
  const knownMetadata = new Set(metadata.keys());
  for (const input of workspace.excludedInputs) {
    if (metadataNames.has(path.posix.basename(input.path))) knownMetadata.add(input.path);
  }
  const parsed = new Map<string, Record<string, unknown> | undefined>();
  function readMetadata(name: string): Record<string, unknown> | undefined {
    if (parsed.has(name)) return parsed.get(name);
    const input = metadata.get(name);
    if (!input) return undefined;
    const content = readBoundedWorkspaceUtf8(input, workspace.identity.root, 16 * 1024 * 1024);
    let value: Record<string, unknown> | undefined;
    if ("buffer" in content) {
      try {
        value = jsonObject(JSON.parse(content.text));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    parsed.set(name, value);
    return value;
  }
  const nestedPackages = new WeakMap<object, Set<string>>();
  return (specifier: string, issuer: string, requireFlat = false): string | undefined => {
    if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/u.test(specifier)) return undefined;
    const directories = [...parentDirectories(issuer)];
    let firstUncovered = 0;
    for (const [index, dir] of directories.entries()) {
      const shrinkwrap = path.posix.join(dir, "npm-shrinkwrap.json");
      const packageLock = path.posix.join(dir, "package-lock.json");
      const lock = knownMetadata.has(shrinkwrap) ? shrinkwrap : packageLock;
      const manifestPath = path.posix.join(dir, "package.json");
      const rootManifest = readMetadata(manifestPath);
      // A present but unreadable manifest can change which package the lock describes.
      if (!rootManifest && knownMetadata.has(manifestPath)) return undefined;
      const packageManager = rootManifest?.packageManager;
      const alternativeLock = alternativeLocks.some(other => knownMetadata.has(path.posix.join(dir, other)));
      if (typeof packageManager === "string") {
        if (!packageManager.startsWith("npm@")) return undefined;
      } else if (packageManager !== undefined || alternativeLock) return undefined;
      if (!knownMetadata.has(lock)) continue;
      const npm = readMetadata(lock);
      const packages = jsonObject(npm?.packages);
      if (!packages || (npm?.lockfileVersion !== 2 && npm?.lockfileVersion !== 3)) return undefined;
      if (requireFlat) {
        let nested = nestedPackages.get(packages);
        if (!nested) {
          nested = new Set<string>();
          for (const key of Object.keys(packages)) {
            const offset = key.lastIndexOf("/node_modules/");
            if (offset >= 0) nested.add(key.slice(offset + "/node_modules/".length));
          }
          nestedPackages.set(packages, nested);
        }
        if (nested.has(specifier)) return undefined;
      }
      // The lockfile keys describe the installation layout. Look up the
      // nearest node_modules entry that the source file would use.
      for (const directory of directories.slice(firstUncovered, index + 1)) {
        const local = path.posix.join(path.posix.relative(dir, directory), "node_modules", specifier);
        if (!Object.hasOwn(packages, local)) continue;
        const entry = jsonObject(packages[local]);
        if (!entry || entry.link === true || (entry.name !== undefined && entry.name !== specifier)) return undefined;
        const version = entry.version;
        if (typeof version !== "string" || !/^[0-9]+[.][0-9]+[.][0-9]+$/u.test(version)) return undefined;
        const filename = specifier.split("/").at(-1);
        const registryArtifact = `https://registry.npmjs.org/${specifier}/-/${filename}-${version}.tgz`;
        // Fork tarballs can advertise the registry package's name and version.
        if (entry.resolved !== registryArtifact ||
            !matchesLockedRequest(rootManifest, jsonObject(packages[""]), specifier) ||
            !matchesLockedOverrides(rootManifest, specifier, version)) return undefined;
        // A nested package.json can set module mode without changing the owning workspace package.
        for (const scope of directories.slice(0, index)) {
          const manifest = readMetadata(path.posix.join(scope, "package.json"));
          const lockedScope = jsonObject(packages[path.posix.relative(dir, scope)]);
          if (!matchesLockedRequest(manifest, lockedScope, specifier)) return undefined;
        }
        return version;
      }
      firstUncovered = index + 1;
    }
    return undefined;
  };
}
