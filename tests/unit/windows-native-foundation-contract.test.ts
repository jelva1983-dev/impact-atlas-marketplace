import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  validateWindowsNativeSupportReceipt,
  WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT,
  windowsNativeSupportReasons
} from "../../src/adapters/state/windows-native-private-storage.js";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

function text(relative: string): string {
  return readFileSync(path.join(repositoryRoot, relative), "utf8");
}

describe("Windows Native Foundation A build contract", () => {
  it("pins only exact node-gyp 13.0.1 with official locked integrity", () => {
    const packageJson = JSON.parse(text("package.json")) as {
      readonly scripts: Readonly<Record<string, string>>;
      readonly dependencies: Readonly<Record<string, string>>;
      readonly devDependencies: Readonly<Record<string, string>>;
      readonly exports: Readonly<Record<string, string>>;
    };
    const lock = JSON.parse(text("package-lock.json")) as {
      readonly packages: Readonly<
        Record<
          string,
          {
            readonly version?: string;
            readonly resolved?: string;
            readonly integrity?: string;
            readonly hasInstallScript?: boolean;
          }
        >
      >;
    };
    expect(packageJson.devDependencies.nodeGyp).toBeUndefined();
    expect(packageJson.devDependencies["node-gyp"]).toBe("13.0.1");
    expect(packageJson.dependencies["node-gyp"]).toBeUndefined();
    expect(Object.keys(packageJson.scripts)).not.toContain("install");
    expect(Object.keys(packageJson.scripts)).not.toContain("preinstall");
    expect(Object.keys(packageJson.scripts)).not.toContain("postinstall");
    expect(packageJson.exports).toEqual({
      ".": "./dist/core/index.js",
      "./mcp-contracts": "./dist/adapters/mcp/tool-contracts.js",
      "./mcp": "./dist/adapters/mcp/index.js",
      "./database": "./dist/adapters/database/index.js",
      "./sqlite": "./dist/adapters/sqlite/index.js"
    });

    const nodeGyp = lock.packages["node_modules/node-gyp"];
    expect(nodeGyp).toMatchObject({
      version: "13.0.1",
      resolved: "https://registry.npmjs.org/node-gyp/-/node-gyp-13.0.1.tgz",
      integrity:
        "sha512-piOr0S10qy5THB+q5BdqkoOx65XL/tjTMUAit3vciPNp+snTOBnGunWH1Rz7XZUxf2T9uFrfT/Ty4+aC3yPeyg=="
    });
    expect(nodeGyp?.hasInstallScript).not.toBe(true);
    for (const entry of Object.values(lock.packages)) {
      if (entry.resolved !== undefined) {
        expect(entry.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//u);
        expect(entry.integrity).toMatch(/^sha512-/u);
      }
    }
  });

  it("uses one allowlisted raw Node-API C++17 Release target", () => {
    const binding = text("native/windows-private-storage/binding.gyp");
    expect(binding).toContain(
      '"target_name": "impact_atlas_windows_private_storage"'
    );
    expect(binding).toContain('"NAPI_VERSION=10"');
    expect(binding).toContain('"LanguageStandard": "stdcpp17"');
    expect(binding).toContain('"-std:c++20"');
    expect(binding).toContain('"WarningLevel": "4"');
    expect(binding).toContain('"WarnAsError": "true"');
    expect(binding).toContain('"/guard:cf"');
    expect(binding).toContain('"/DYNAMICBASE"');
    expect(binding).toContain('"/NXCOMPAT"');
    expect(binding).toContain('"/HIGHENTROPYVA"');
    expect(binding).not.toMatch(/[?*]\.(?:cc|cpp|cxx)/u);
    expect(binding).toContain('"src/ancestor_policy.cc"');
    expect(binding).toContain('"src/pin_store.cc"');
    expect(binding).toContain(
      '"target_name": "impact_atlas_windows_security_policy_harness"'
    );
    expect(binding).toContain(
      '"target_name": "impact_atlas_windows_store_harness"'
    );
    expect(binding).toContain(
      '"target_name": "impact_atlas_windows_handle_inheritance_harness"'
    );
    expect(binding).toContain('"IMPACT_ATLAS_TEST_STORE_HARNESS=1"');
  });

  it("exports only probeSupport and pinStore without native write authority", () => {
    const addon = text("native/windows-private-storage/src/addon.cc");
    const native = [
      addon,
      text("native/windows-private-storage/src/support_probe.cc"),
      text("native/windows-private-storage/src/pin_store.cc"),
      text("native/windows-private-storage/src/ancestor_policy.cc")
    ].join("\n");
    expect(
      addon.match(/napi_set_named_property\(env, exports/gu)
    ).toHaveLength(2);
    expect(addon).toContain('"probeSupport"');
    expect(addon).toContain('"pinStore"');
    expect(native).not.toMatch(
      /\b(?:CreateDirectoryW|WriteFile|DeleteFileW|RemoveDirectoryW|MoveFile|SetFileInformationByHandle|SetSecurityInfo|SetNamedSecurityInfoW|CreateProcessW|ShellExecuteW)\b/u
    );
    expect(native).not.toMatch(
      /\b(?:readKeyring|acquireWriter|installKeyring|replaceKeyring)\b/u
    );
  });

  it("pins the exact reviewed read-only ancestor handle and security policy", () => {
    const pinStore = text("native/windows-private-storage/src/pin_store.cc");
    const supportProbe = text(
      "native/windows-private-storage/src/support_probe.cc"
    );
    const handlePolicy = text(
      "native/windows-private-storage/src/handle_inheritance_policy.h"
    );
    const policy = text(
      "native/windows-private-storage/src/ancestor_policy.cc"
    );
    expect(pinStore).toContain(
      "path.c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL"
    );
    expect(pinStore).toContain(
      "FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE"
    );
    expect(pinStore).toContain("OPEN_EXISTING");
    expect(pinStore).toContain(
      "FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT"
    );
    expect(pinStore).toContain("bInheritHandle = FALSE");
    expect(pinStore).toContain("HANDLE_FLAG_INHERIT");
    expect(supportProbe).toContain(
      "security_attributes.nLength = sizeof(SECURITY_ATTRIBUTES)"
    );
    expect(supportProbe).toContain(
      "security_attributes.lpSecurityDescriptor = nullptr"
    );
    expect(supportProbe).toContain(
      "security_attributes.bInheritHandle = FALSE"
    );
    expect(supportProbe).toContain("&security_attributes, OPEN_EXISTING");
    expect(supportProbe).toContain("VerifyNonInheritableHandle(local.get())");
    expect(handlePolicy).toContain("GetHandleInformation(handle, &flags)");
    expect(handlePolicy).toContain("HANDLE_FLAG_INHERIT");
    expect(`${supportProbe}\n${handlePolicy}`).not.toContain(
      "SetHandleInformation"
    );
    expect(policy).toContain(
      "OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION"
    );
    expect(policy).not.toContain("SACL_SECURITY_INFORMATION");
    expect(policy).not.toContain("SetSecurityInfo");
    expect(policy).toContain("kMutationRights");
    expect(policy).toContain("kOtherPrincipalRights");
    expect(policy).toContain('L"::$DATA"');
    expect(policy).toContain('L":$I30:$INDEX_ALLOCATION"');
  });

  it("has explicit offline-only build and fixed staging contracts", () => {
    const build = text("scripts/build-windows-native.mjs");
    const prepare = text("scripts/prepare-windows-native-node-kit.mjs");
    expect(build).toContain('"rebuild"');
    expect(build).toContain('"--release"');
    expect(build).toContain('`--nodedir=${nodeDirectory}`');
    expect(build).toContain('nodeGypPackage.version !== "13.0.1"');
    expect(build).toContain(`const ARTIFACT_NAME = "${WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT}"`);
    expect(build).toContain("SOURCE_ALLOWLIST");
    expect(build).toContain(
      'contract: "impact-atlas.windows-native-foundation-b.v1"'
    );
    expect(build).not.toMatch(/https?:\/\//u);
    expect(prepare).not.toMatch(/https?:\/\//u);
    expect(`${build}\n${prepare}`).not.toMatch(
      /\b(?:fetch|request|download|Invoke-WebRequest|curl|wget)\b/u
    );
    const stagingFile = "build/windows-native-foundation-b/receipt.json";
    const ignored = execFileSync(
      "git",
      ["check-ignore", "--no-index", "--", stagingFile],
      { cwd: repositoryRoot, encoding: "utf8" },
    );
    expect(ignored.trim()).toBe(stagingFile);
  });
});

describe("Windows native support receipt contract", () => {
  it("accepts only the fixed non-secret supported receipt", () => {
    const receipt = validateWindowsNativeSupportReceipt({
      contractVersion: 1,
      supported: true,
      reason: "supported",
      platform: "win32",
      architecture: "x64",
      nodeApiVersion: 10,
      requiredApis: true,
      volumeType: "local_fixed",
      filesystem: "ntfs",
      persistentAcls: true,
      nearestExistingAncestor: "verified",
      sidIdentityHash: "a".repeat(64)
    });
    expect(receipt).toEqual({
      contractVersion: 1,
      supported: true,
      reason: "supported",
      platform: "win32",
      architecture: "x64",
      nodeApiVersion: 10,
      requiredApis: true,
      volumeType: "local_fixed",
      filesystem: "ntfs",
      persistentAcls: true,
      nearestExistingAncestor: "verified",
      sidIdentityHash: "a".repeat(64)
    });
    expect(Object.isFrozen(receipt)).toBe(true);
  });

  it("rejects inconsistent, raw, or unknown receipt fields", () => {
    const base = {
      contractVersion: 1,
      supported: false,
      reason: "invalid_state_home",
      platform: "win32",
      architecture: "x64",
      nodeApiVersion: 10,
      requiredApis: true,
      volumeType: "unavailable",
      filesystem: "unavailable",
      persistentAcls: false,
      nearestExistingAncestor: "unavailable",
      sidIdentityHash: null
    } as const;
    expect(validateWindowsNativeSupportReceipt(base)).toEqual(base);
    expect(() =>
      validateWindowsNativeSupportReceipt({
        ...base,
        supported: true
      })
    ).toThrow(/inconsistent/u);
    expect(() =>
      validateWindowsNativeSupportReceipt({
        ...base,
        sidIdentityHash: "S-1-5-21-raw"
      })
    ).toThrow(/invalid/u);
    expect(() =>
      validateWindowsNativeSupportReceipt({
        ...base,
        reason: "win32_5_access_denied"
      })
    ).toThrow(/invalid/u);
    expect(windowsNativeSupportReasons).not.toContain(
      "unsupported_platform_security" as never
    );
  });
});
