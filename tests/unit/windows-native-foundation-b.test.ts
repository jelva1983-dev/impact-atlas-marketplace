import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";

import { afterEach, describe, expect, it } from "vitest";

import {
  loadWindowsNativePrivateStorageFromTrustedTestStage
} from "../../src/adapters/state/windows-native-loader.js";
import type { WindowsNativeEmbeddedBuildIdentity } from "../../src/adapters/state/windows-native-build-identity.js";
import {
  WindowsNativePinStoreError,
  windowsNativePinReasons,
  type WindowsNativeStore
} from "../../src/adapters/state/windows-native-private-storage.js";

const configuredStage = process.env.IMPACT_ATLAS_NATIVE_TEST_STAGE;
const configuredHarness = process.env.IMPACT_ATLAS_NATIVE_POLICY_HARNESS;
const configuredHandleHarness =
  process.env.IMPACT_ATLAS_NATIVE_HANDLE_HARNESS;
const configuredStoreHarness =
  process.env.IMPACT_ATLAS_NATIVE_STORE_HARNESS;
const nativeDescribe = configuredStage === undefined ? describe.skip : describe;
const harnessDescribe =
  configuredHarness === undefined ? describe.skip : describe;
const handleHarnessDescribe =
  configuredHandleHarness === undefined ? describe.skip : describe;
const storeHarnessDescribe =
  configuredStoreHarness === undefined ? describe.skip : describe;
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

async function stagedIdentity(): Promise<WindowsNativeEmbeddedBuildIdentity> {
  if (configuredStage === undefined) {
    throw new Error("Native test stage is unavailable.");
  }
  const identityUrl = pathToFileURL(
    path.join(
      configuredStage,
      "adapters",
      "state",
      "windows-native-build-identity.js"
    )
  );
  identityUrl.searchParams.set("b", String(Math.random()));
  const module = (await import(identityUrl.href)) as {
    readonly windowsNativeEmbeddedBuildIdentity: WindowsNativeEmbeddedBuildIdentity;
  };
  return module.windowsNativeEmbeddedBuildIdentity;
}

async function addon() {
  if (configuredStage === undefined) {
    throw new Error("Native test stage is unavailable.");
  }
  return loadWindowsNativePrivateStorageFromTrustedTestStage(
    configuredStage,
    await stagedIdentity()
  );
}

function expectBoundedPinError(
  error: unknown,
  expected?: readonly string[]
): boolean {
  expect(error).toBeInstanceOf(WindowsNativePinStoreError);
  const pinError = error as WindowsNativePinStoreError;
  expect(windowsNativePinReasons).toContain(pinError.code);
  if (expected !== undefined) {
    expect(expected).toContain(pinError.code);
  }
  expect(pinError.message).toBe("Windows native store pinning failed.");
  expect(JSON.stringify(pinError)).not.toMatch(/[A-Z]:\\|S-1-|win32_[0-9]+/u);
  return true;
}

function verifyStore(store: WindowsNativeStore): void {
  expect(Object.keys(store)).toEqual([]);
  expect(Object.isExtensible(store)).toBe(false);
  expect(store.sidIdentityHash).toMatch(/^[a-f0-9]{64}$/u);
  expect(store.storeIdentityHash).toMatch(/^[a-f0-9]{64}$/u);
  expect(store.existingAncestorCount).toBeGreaterThan(0);
  expect(store.missingComponentCount).toBeGreaterThanOrEqual(0);
  expect(store.stateHomeExists).toBe(store.missingComponentCount === 0);
  expect(String(store)).toBe("[ImpactAtlasStore]");
  expect(inspect(store)).toBe("[ImpactAtlasStore]");
  expect(() => JSON.stringify(store)).toThrow(/not serializable/u);
  expect(() => structuredClone(store)).toThrow();
  const worker = new Worker("", { eval: true });
  expect(() => worker.postMessage(store)).toThrow();
  void worker.terminate();
  store.close();
  expect(() => store.close()).not.toThrow();
  expect(() => store.storeIdentityHash).toThrow(/closed/u);
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

harnessDescribe("Windows Native Foundation B synthetic policy harness", () => {
  it("proves accepted and hostile owner/DACL/ACE/stream fixtures", () => {
    if (configuredHarness === undefined) return;
    const result = JSON.parse(
      execFileSync(configuredHarness, [], {
        encoding: "utf8",
        windowsHide: true
      })
    ) as {
      readonly total: number;
      readonly passed: number;
      readonly failed: readonly string[];
      readonly cases: readonly string[];
    };
    expect(result.total).toBeGreaterThanOrEqual(34);
    expect(result.passed).toBe(result.total);
    expect(result.failed).toEqual([]);
    expect(result.cases).toEqual(
      expect.arrayContaining([
        "owner_current",
        "owner_system",
        "owner_admin",
        "owner_other",
        "owner_unresolved",
        "dacl_absent",
        "dacl_null",
        "dacl_invalid",
        "dacl_noncanonical",
        "deny_ambiguous",
        "other_write",
        "other_generic_write",
        "other_generic_all",
        "unknown_mask",
        "ace_malformed_sid",
        "ace_malformed_size",
        "digest_deterministic",
        "streams_none",
        "streams_canonical",
        "streams_rejected",
        "streams_truncated",
        "streams_changed_digest"
      ])
    );
    expect(
      result.cases.filter((name) => name.startsWith("unsupported_ace_"))
    ).toHaveLength(8);
  });
});

handleHarnessDescribe("Windows native handle-inheritance policy harness", () => {
  it("verifies, rejects, preserves, and closes exact handle fixtures", () => {
    if (configuredHandleHarness === undefined) return;
    const result = JSON.parse(
      execFileSync(configuredHandleHarness, [], {
        encoding: "utf8",
        windowsHide: true
      })
    ) as {
      readonly total: number;
      readonly passed: number;
      readonly failed: readonly string[];
      readonly cases: readonly string[];
    };
    expect(result).toEqual({
      total: 5,
      passed: 5,
      failed: [],
      cases: [
        "non_inheritable_verified",
        "inheritable_rejected",
        "rejection_does_not_repair",
        "invalid_handle_unverifiable",
        "rejected_handle_closed"
      ]
    });
  });
});

storeHarnessDescribe("Windows Native Foundation B synthetic Store harness", () => {
  it("constructs the production opaque Store binding from an in-memory fixture", async () => {
    if (configuredStoreHarness === undefined) return;
    const harness = createRequire(import.meta.url)(configuredStoreHarness) as {
      pinStore(stateHome: string): Promise<WindowsNativeStore>;
    };
    const store = await harness.pinStore("C:\\impact-atlas-synthetic-store");
    expect(store.existingAncestorCount).toBe(3);
    expect(store.missingComponentCount).toBe(2);
    expect(store.stateHomeExists).toBe(false);
    verifyStore(store);
  });

  it("finalizes an unclosed Store without relying on finalization for correctness", () => {
    if (configuredStoreHarness === undefined) return;
    const script = `
      import { createRequire } from "node:module";
      const addon = createRequire(import.meta.url)(process.argv[1]);
      let store = await addon.pinStore("C:\\\\impact-atlas-synthetic-store");
      if (store.storeIdentityHash.length !== 64) process.exit(2);
      store = null;
      for (let index = 0; index < 8; index += 1) global.gc();
      await new Promise((resolve) => setImmediate(resolve));
      console.log("finalizer-safe");
    `;
    expect(
      execFileSync(
        process.execPath,
        [
          "--expose-gc",
          "--input-type=module",
          "-e",
          script,
          configuredStoreHarness
        ],
        { encoding: "utf8", windowsHide: true }
      ).trim()
    ).toBe("finalizer-safe");
  });

  it("creates and closes concurrent synthetic Stores without shared state", async () => {
    if (configuredStoreHarness === undefined) return;
    const harness = createRequire(import.meta.url)(configuredStoreHarness) as {
      pinStore(stateHome: string): Promise<WindowsNativeStore>;
    };
    const stores = await Promise.all(
      Array.from({ length: 32 }, async () =>
        harness.pinStore("C:\\impact-atlas-synthetic-store")
      )
    );
    expect(new Set(stores.map((store) => store.storeIdentityHash))).toEqual(
      new Set(["b".repeat(64)])
    );
    for (const store of stores) {
      store.close();
    }
  });
});

nativeDescribe("Windows Native Foundation B read-only integration", () => {
  it("exports exactly probeSupport and pinStore", async () => {
    const loaded = await addon();
    expect(Object.keys(loaded)).toEqual(["probeSupport", "pinStore"]);
  });

  it("pins a supported host or preserves the accepted bounded host rejection", async () => {
    const loaded = await addon();
    const container = temporary("impact-atlas-native-pin-");
    const stateHome = path.join(container, "missing", "state-home");
    expect(existsSync(stateHome)).toBe(false);
    try {
      const store = await loaded.pinStore(stateHome);
      verifyStore(store);
    } catch (error) {
      expectBoundedPinError(error, [
        "owner_rejected",
        "unauthorized_authority",
        "dacl_noncanonical",
        "deny_ambiguous"
      ]);
    }
    expect(existsSync(stateHome)).toBe(false);
    expect(readdirSync(container)).toEqual([]);
  });

  it("rejects every alternate namespace without path or identity leakage", async () => {
    const loaded = await addon();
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
      await expect(loaded.pinStore(candidate)).rejects.toSatisfy(
        (error: unknown) => expectBoundedPinError(error, ["invalid_state_home"])
      );
    }
  });

  it("rejects a no-follow junction ancestor and creates no suffix", async () => {
    const loaded = await addon();
    const container = temporary("impact-atlas-native-junction-");
    const target = temporary("impact-atlas-native-junction-target-");
    const junction = path.join(container, "junction");
    symlinkSync(target, junction, "junction");
    const stateHome = path.join(junction, "missing-state");
    await expect(loaded.pinStore(stateHome)).rejects.toSatisfy(
      (error: unknown) =>
        expectBoundedPinError(error, [
          "reparse_point",
          "owner_rejected",
          "unauthorized_authority",
          "dacl_noncanonical",
          "deny_ambiguous"
        ])
    );
    expect(existsSync(stateHome)).toBe(false);
  });

  it("keeps concurrent pinning read-only and releases all transient handles", async () => {
    const loaded = await addon();
    const container = temporary("impact-atlas-native-pin-concurrent-");
    const stateHome = path.join(container, "missing-state");
    const settled = await Promise.allSettled(
      Array.from({ length: 32 }, async () => loaded.pinStore(stateHome))
    );
    for (const result of settled) {
      if (result.status === "fulfilled") {
        result.value.close();
      } else {
        expectBoundedPinError(result.reason);
      }
    }
    expect(existsSync(stateHome)).toBe(false);
    expect(readdirSync(container)).toEqual([]);
    rmSync(container, { recursive: true, force: false });
    temporaryRoots.splice(temporaryRoots.indexOf(container), 1);
  });
});
