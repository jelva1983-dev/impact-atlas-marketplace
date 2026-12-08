import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  loadWindowsNativePrivateStorageFromTrustedTestStage,
  WindowsNativeLoaderError
} from "../../src/adapters/state/windows-native-loader.js";
import type { WindowsNativeEmbeddedBuildIdentity } from "../../src/adapters/state/windows-native-build-identity.js";

const configuredStage = process.env.IMPACT_ATLAS_NATIVE_TEST_STAGE;
const nativeDescribe = configuredStage === undefined ? describe.skip : describe;
const temporaryRoots: string[] = [];

function temporary(label: string): string {
  const target = path.join(
    tmpdir(),
    `${label}${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  mkdirSync(target, { recursive: false });
  temporaryRoots.push(target);
  return target;
}

function copyStage(): string {
  if (configuredStage === undefined) {
    throw new Error("Native test stage is unavailable.");
  }
  const destination = temporary("impact-atlas-native-stage-");
  cpSync(configuredStage, destination, {
    recursive: true,
    force: false,
    errorOnExist: true
  });
  return destination;
}

async function stagedIdentity(
  stage = configuredStage
): Promise<WindowsNativeEmbeddedBuildIdentity> {
  if (stage === undefined) {
    throw new Error("Native test stage is unavailable.");
  }
  const identityPath = path.join(
    stage,
    "adapters",
    "state",
    "windows-native-build-identity.js"
  );
  const module = (await import(
    `${pathToFileURL(identityPath).href}?test=${Math.random()}`
  )) as {
    readonly windowsNativeEmbeddedBuildIdentity: WindowsNativeEmbeddedBuildIdentity;
  };
  return module.windowsNativeEmbeddedBuildIdentity;
}

function artifactPath(stage: string): string {
  return path.join(
    stage,
    "adapters",
    "state",
    "native",
    "win32-x64",
    "impact_atlas_windows_private_storage.node"
  );
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function expectBoundedLoaderError(error: unknown): boolean {
  expect(error).toBeInstanceOf(WindowsNativeLoaderError);
  const loaderError = error as WindowsNativeLoaderError;
  expect(loaderError.code).toBe("unsupported_platform_security");
  expect(loaderError.message).toBe(
    "Windows private storage is unsupported on this runtime."
  );
  expect(JSON.stringify(loaderError)).not.toMatch(/[A-Z]:\\|S-1-/u);
  return true;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

nativeDescribe("Windows Native Foundation A integration", () => {
  it("loads only the fixed staged artifact and exports the read-only contract", async () => {
    if (configuredStage === undefined) return;
    const loaderPath = path.join(
      configuredStage,
      "adapters",
      "state",
      "windows-native-loader.js"
    );
    const loader = (await import(pathToFileURL(loaderPath).href)) as {
      loadWindowsNativePrivateStorage(): Promise<{
        probeSupport(stateHome: string): Promise<unknown>;
        pinStore(stateHome: string): Promise<unknown>;
      }>;
    };
    const addon = await loader.loadWindowsNativePrivateStorage();
    expect(Object.keys(addon)).toEqual(["probeSupport", "pinStore"]);
  });

  it("pins one stable non-secret SID hash and creates no state", async () => {
    if (configuredStage === undefined) return;
    const identity = await stagedIdentity();
    const addon = await loadWindowsNativePrivateStorageFromTrustedTestStage(
      configuredStage,
      identity
    );
    const container = temporary("impact-atlas-native-probe-");
    const stateHome = path.join(container, "missing-state-home");
    expect(existsSync(stateHome)).toBe(false);
    expect(readdirSync(container)).toEqual([]);
    const first = await addon.probeSupport(stateHome);
    const second = await addon.probeSupport(stateHome);
    expect(first).toMatchObject({
      supported: true,
      reason: "supported",
      platform: "win32",
      architecture: "x64",
      nodeApiVersion: 10,
      requiredApis: true,
      volumeType: "local_fixed",
      filesystem: "ntfs",
      persistentAcls: true,
      nearestExistingAncestor: "verified"
    });
    expect(first.sidIdentityHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(second.sidIdentityHash).toBe(first.sidIdentityHash);
    expect(existsSync(stateHome)).toBe(false);
    expect(readdirSync(container)).toEqual([]);
  });

  it("releases native lifetime state across concurrent read-only probes", async () => {
    if (configuredStage === undefined) return;
    const addon = await loadWindowsNativePrivateStorageFromTrustedTestStage(
      configuredStage,
      await stagedIdentity()
    );
    const container = temporary("impact-atlas-native-lifetime-");
    const stateHome = path.join(container, "missing-state-home");
    const receipts = await Promise.all(
      Array.from({ length: 64 }, async () => addon.probeSupport(stateHome))
    );
    expect(new Set(receipts.map((receipt) => receipt.reason))).toEqual(
      new Set(["supported"])
    );
    expect(
      new Set(receipts.map((receipt) => receipt.sidIdentityHash)).size
    ).toBe(1);
    expect(existsSync(stateHome)).toBe(false);
    expect(readdirSync(container)).toEqual([]);
  });

  it("rejects malformed and alternate namespace state homes without echo", async () => {
    if (configuredStage === undefined) return;
    const addon = await loadWindowsNativePrivateStorageFromTrustedTestStage(
      configuredStage,
      await stagedIdentity()
    );
    const invalid = [
      "relative\\state",
      "\\\\server\\share\\state",
      "\\\\?\\C:\\state",
      "\\\\.\\C:\\state",
      "\\??\\C:\\state",
      "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\state",
      "C:\\state:stream",
      "C:\\state\\..\\other",
      "C:/state",
      "C:\\state\\",
      "C:\\CON\\state",
      "C:\\bad\0state"
    ];
    for (const candidate of invalid) {
      const receipt = await addon.probeSupport(candidate);
      expect(receipt).toMatchObject({
        supported: false,
        reason: "invalid_state_home",
        sidIdentityHash: null
      });
      expect(JSON.stringify(receipt)).not.toContain(candidate);
      expect(JSON.stringify(receipt)).not.toMatch(/S-1-|win32_[0-9]+/u);
    }
  });

  it("fails closed for wrong runtime facts before touching an asset", async () => {
    if (configuredStage === undefined) return;
    const identity = await stagedIdentity();
    const missing = path.join(temporary("impact-atlas-native-missing-"), "absent");
    for (const facts of [
      {
        platform: "linux" as NodeJS.Platform,
        architecture: "x64",
        nodeVersion: "v24.18.0",
        nodeApiVersion: "10"
      },
      {
        platform: "win32" as NodeJS.Platform,
        architecture: "arm64",
        nodeVersion: "v24.18.0",
        nodeApiVersion: "10"
      },
      {
        platform: "win32" as NodeJS.Platform,
        architecture: "x64",
        nodeVersion: "v22.22.2",
        nodeApiVersion: "10"
      },
      {
        platform: "win32" as NodeJS.Platform,
        architecture: "x64",
        nodeVersion: "v24.18.0",
        nodeApiVersion: "9"
      }
    ]) {
      await expect(
        loadWindowsNativePrivateStorageFromTrustedTestStage(
          missing,
          identity,
          facts
        )
      ).rejects.toSatisfy(expectBoundedLoaderError);
    }
  });

  it("rejects missing, tampered, wrong-hash, wrong-arch, and hard-linked assets", async () => {
    if (configuredStage === undefined) return;
    const identity = await stagedIdentity();

    const missing = copyStage();
    rmSync(artifactPath(missing), { force: false });
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(missing, identity)
    ).rejects.toSatisfy(expectBoundedLoaderError);

    const tampered = copyStage();
    const tamperedBytes = readFileSync(artifactPath(tampered));
    tamperedBytes.writeUInt8(
      tamperedBytes.readUInt8(tamperedBytes.length - 1) ^ 0xff,
      tamperedBytes.length - 1
    );
    writeFileSync(artifactPath(tampered), tamperedBytes);
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(tampered, identity)
    ).rejects.toSatisfy(expectBoundedLoaderError);

    const wrongHash = copyStage();
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(wrongHash, {
        ...identity,
        artifactSha256: "0".repeat(64)
      })
    ).rejects.toSatisfy(expectBoundedLoaderError);

    const wrongArchitecture = copyStage();
    const wrongArchitectureBytes = readFileSync(artifactPath(wrongArchitecture));
    const peOffset = wrongArchitectureBytes.readUInt32LE(0x3c);
    wrongArchitectureBytes.writeUInt16LE(0xaa64, peOffset + 4);
    writeFileSync(artifactPath(wrongArchitecture), wrongArchitectureBytes);
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(
        wrongArchitecture,
        {
          ...identity,
          artifactSha256: sha256(wrongArchitectureBytes)
        }
      )
    ).rejects.toSatisfy(expectBoundedLoaderError);

    const linked = copyStage();
    linkSync(artifactPath(linked), `${artifactPath(linked)}.linked`);
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(linked, identity)
    ).rejects.toSatisfy(expectBoundedLoaderError);
  });

  it("rejects reparse ancestors and ignores cwd, environment, misplaced assets, and manifest authorization", async () => {
    if (configuredStage === undefined) return;
    const identity = await stagedIdentity();
    const reparse = temporary("impact-atlas-native-reparse-");
    const runtimeDirectory = path.join(reparse, "adapters", "state");
    mkdirSync(runtimeDirectory, { recursive: true });
    symlinkSync(
      path.join(configuredStage, "adapters", "state", "native"),
      path.join(runtimeDirectory, "native"),
      "junction"
    );
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(reparse, identity)
    ).rejects.toSatisfy(expectBoundedLoaderError);

    const manifestCannotAuthorize = copyStage();
    const changed = readFileSync(artifactPath(manifestCannotAuthorize));
    changed.writeUInt8(
      changed.readUInt8(changed.length - 2) ^ 0xff,
      changed.length - 2
    );
    writeFileSync(artifactPath(manifestCannotAuthorize), changed);
    const manifestPath = path.join(
      path.dirname(artifactPath(manifestCannotAuthorize)),
      "impact_atlas_windows_private_storage.provenance.json"
    );
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      artifact: { sha256: string };
    };
    manifest.artifact.sha256 = sha256(changed);
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    await expect(
      loadWindowsNativePrivateStorageFromTrustedTestStage(
        manifestCannotAuthorize,
        identity
      )
    ).rejects.toSatisfy(expectBoundedLoaderError);

    const misplaced = temporary("impact-atlas-native-misplaced-");
    cpSync(artifactPath(configuredStage), path.join(misplaced, path.basename(artifactPath(configuredStage))));
    const priorCwd = process.cwd();
    const priorOverride = process.env.IMPACT_ATLAS_NATIVE_PATH;
    process.chdir(misplaced);
    process.env.IMPACT_ATLAS_NATIVE_PATH = artifactPath(configuredStage);
    try {
      await expect(
        loadWindowsNativePrivateStorageFromTrustedTestStage(
          path.join(misplaced, "fixed-stage"),
          identity
        )
      ).rejects.toSatisfy(expectBoundedLoaderError);
    } finally {
      process.chdir(priorCwd);
      if (priorOverride === undefined) {
        delete process.env.IMPACT_ATLAS_NATIVE_PATH;
      } else {
        process.env.IMPACT_ATLAS_NATIVE_PATH = priorOverride;
      }
    }
  });
});
