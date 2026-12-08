import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  windowsNativeEmbeddedBuildIdentity,
  type WindowsNativeEmbeddedBuildIdentity
} from "./windows-native-build-identity.js";
import {
  validateWindowsNativeAddon,
  WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT,
  type WindowsNativePrivateStorageAddon
} from "./windows-native-private-storage.js";

const MAXIMUM_NATIVE_ARTIFACT_BYTES = 16 * 1024 * 1024;
const PE_X64_MACHINE = 0x8664;
const loaderRequire = createRequire(import.meta.url);

export type WindowsNativeLoaderReason =
  | "unsupported_runtime"
  | "unstaged_build"
  | "invalid_build_identity"
  | "missing_asset"
  | "unsafe_asset"
  | "integrity_mismatch"
  | "wrong_architecture"
  | "invalid_addon";

export class WindowsNativeLoaderError extends Error {
  readonly code = "unsupported_platform_security" as const;
  readonly reason: WindowsNativeLoaderReason;

  constructor(reason: WindowsNativeLoaderReason) {
    super("Windows private storage is unsupported on this runtime.");
    this.name = "WindowsNativeLoaderError";
    this.reason = reason;
  }
}

interface WindowsNativeRuntimeFacts {
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly nodeVersion: string;
  readonly nodeApiVersion: string | undefined;
}

function actualRuntimeFacts(): WindowsNativeRuntimeFacts {
  return Object.freeze({
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.version,
    nodeApiVersion: process.versions.napi
  });
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function samePath(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function objectIdentity(metadata: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}): string {
  return [
    metadata.dev,
    metadata.ino,
    metadata.size,
    metadata.mtimeNs,
    metadata.ctimeNs
  ].join(":");
}

function assertRuntime(facts: WindowsNativeRuntimeFacts): void {
  const nodeApi = Number(facts.nodeApiVersion);
  if (
    facts.platform !== "win32" ||
    facts.architecture !== "x64" ||
    !/^v24\./u.test(facts.nodeVersion) ||
    !Number.isInteger(nodeApi) ||
    nodeApi < 10
  ) {
    throw new WindowsNativeLoaderError("unsupported_runtime");
  }
}

function assertBuildIdentity(
  identity: WindowsNativeEmbeddedBuildIdentity
): asserts identity is WindowsNativeEmbeddedBuildIdentity & {
  readonly staged: true;
  readonly artifactSha256: string;
  readonly artifactSize: number;
} {
  if (!identity.staged) {
    throw new WindowsNativeLoaderError("unstaged_build");
  }
  if (
    identity.artifactName !== WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT ||
    identity.platform !== "win32" ||
    identity.architecture !== "x64" ||
    identity.nodeVersion !== "24.18.0" ||
    identity.nodeApiVersion !== 10 ||
    typeof identity.artifactSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(identity.artifactSha256) ||
    typeof identity.artifactSize !== "number" ||
    !Number.isSafeInteger(identity.artifactSize) ||
    identity.artifactSize <= 0 ||
    identity.artifactSize > MAXIMUM_NATIVE_ARTIFACT_BYTES
  ) {
    throw new WindowsNativeLoaderError("invalid_build_identity");
  }
}

function assertPeX64(bytes: Buffer): void {
  if (bytes.byteLength < 256 || bytes.readUInt16LE(0) !== 0x5a4d) {
    throw new WindowsNativeLoaderError("wrong_architecture");
  }
  const peOffset = bytes.readUInt32LE(0x3c);
  if (
    peOffset > bytes.byteLength - 6 ||
    bytes.readUInt32LE(peOffset) !== 0x0000_4550 ||
    bytes.readUInt16LE(peOffset + 4) !== PE_X64_MACHINE
  ) {
    throw new WindowsNativeLoaderError("wrong_architecture");
  }
}

async function readVerifiedArtifact(
  runtimeDirectory: string,
  identity: WindowsNativeEmbeddedBuildIdentity & {
    readonly staged: true;
    readonly artifactSha256: string;
    readonly artifactSize: number;
  }
): Promise<{ readonly artifactPath: string; readonly bytes: Buffer }> {
  const nativeDirectory = path.join(runtimeDirectory, "native");
  const architectureDirectory = path.join(nativeDirectory, "win32-x64");
  const artifactPath = path.join(
    architectureDirectory,
    WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT
  );

  try {
    for (const directory of [
      runtimeDirectory,
      nativeDirectory,
      architectureDirectory
    ]) {
      const metadata = await lstat(directory, { bigint: true });
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new WindowsNativeLoaderError("unsafe_asset");
      }
    }
    const runtimeCanonical = await realpath(runtimeDirectory);
    const architectureCanonical = await realpath(architectureDirectory);
    if (!isWithin(runtimeCanonical, architectureCanonical)) {
      throw new WindowsNativeLoaderError("unsafe_asset");
    }

    const before = await lstat(artifactPath, { bigint: true });
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1n ||
      before.size !== BigInt(identity.artifactSize)
    ) {
      throw new WindowsNativeLoaderError("unsafe_asset");
    }
    const canonicalArtifact = await realpath(artifactPath);
    if (
      !isWithin(architectureCanonical, canonicalArtifact) ||
      !samePath(canonicalArtifact, path.resolve(artifactPath))
    ) {
      throw new WindowsNativeLoaderError("unsafe_asset");
    }

    const handle = await open(
      artifactPath,
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    let bytes: Buffer;
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        objectIdentity(opened) !== objectIdentity(before)
      ) {
        throw new WindowsNativeLoaderError("unsafe_asset");
      }
      bytes = await handle.readFile();
      const afterRead = await handle.stat({ bigint: true });
      if (objectIdentity(opened) !== objectIdentity(afterRead)) {
        throw new WindowsNativeLoaderError("unsafe_asset");
      }
    } finally {
      await handle.close();
    }

    const after = await lstat(artifactPath, { bigint: true });
    if (objectIdentity(before) !== objectIdentity(after)) {
      bytes.fill(0);
      throw new WindowsNativeLoaderError("unsafe_asset");
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== identity.artifactSha256) {
      bytes.fill(0);
      throw new WindowsNativeLoaderError("integrity_mismatch");
    }
    assertPeX64(bytes);
    return { artifactPath, bytes };
  } catch (error) {
    if (error instanceof WindowsNativeLoaderError) {
      throw error;
    }
    throw new WindowsNativeLoaderError("missing_asset");
  }
}

async function loadFromFixedRuntimeDirectory(
  runtimeDirectory: string,
  identity: WindowsNativeEmbeddedBuildIdentity,
  facts: WindowsNativeRuntimeFacts
): Promise<WindowsNativePrivateStorageAddon> {
  assertRuntime(facts);
  assertBuildIdentity(identity);
  const verified = await readVerifiedArtifact(runtimeDirectory, identity);
  try {
    const loaded: unknown = loaderRequire(verified.artifactPath);
    return validateWindowsNativeAddon(loaded);
  } catch {
    throw new WindowsNativeLoaderError("invalid_addon");
  } finally {
    verified.bytes.fill(0);
  }
}

export async function loadWindowsNativePrivateStorage(): Promise<WindowsNativePrivateStorageAddon> {
  const runtimeDirectory = path.dirname(fileURLToPath(import.meta.url));
  return loadFromFixedRuntimeDirectory(
    runtimeDirectory,
    windowsNativeEmbeddedBuildIdentity,
    actualRuntimeFacts()
  );
}

export async function loadWindowsNativePrivateStorageFromTrustedTestStage(
  stageRoot: string,
  identity: WindowsNativeEmbeddedBuildIdentity,
  facts: WindowsNativeRuntimeFacts = actualRuntimeFacts()
): Promise<WindowsNativePrivateStorageAddon> {
  if (!path.isAbsolute(stageRoot) || stageRoot.includes("\0")) {
    throw new WindowsNativeLoaderError("unsafe_asset");
  }
  const fixedRuntimeDirectory = path.join(stageRoot, "adapters", "state");
  return loadFromFixedRuntimeDirectory(
    fixedRuntimeDirectory,
    identity,
    facts
  );
}
