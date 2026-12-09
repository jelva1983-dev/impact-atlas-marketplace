import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const instance = randomUUID();
const releasePattern = /^[a-f0-9]{64}$/u;

export function atlasRuntimeIdentity(entry = import.meta.url) {
  const file = fileURLToPath(entry);
  const server = path.dirname(file);
  const release = path.dirname(server);
  const releases = path.dirname(release);
  const loadedRelease = path.basename(releases) === "releases" && path.basename(server) === "server" &&
    path.basename(file) === "stdio-server.mjs" && releasePattern.test(path.basename(release)) ? path.basename(release) : null;
  const pointer = loadedRelease && path.join(path.dirname(releases), "release.json");
  return () => {
    let installedRelease: string | null = null;
    if (pointer) {
      try {
        const value: unknown = JSON.parse(readFileSync(pointer, "utf8"));
        if (typeof value === "string" && releasePattern.test(value)) installedRelease = value;
      } catch {
        // A missing or unreadable local pointer cannot establish installed release identity.
      }
    }
    return {
      instance,
      loadedRelease,
      installedRelease,
      state: installedRelease === null || loadedRelease === null ? "unknown" as const :
        loadedRelease === installedRelease ? "current" as const : "restart_required" as const
    };
  };
}
