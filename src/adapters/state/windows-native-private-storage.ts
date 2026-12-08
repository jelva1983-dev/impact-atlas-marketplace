export const WINDOWS_NATIVE_PRIVATE_STORAGE_ARTIFACT =
  "impact_atlas_windows_private_storage.node";

export const windowsNativeSupportReasons = Object.freeze([
  "supported",
  "invalid_state_home",
  "unsupported_operating_system",
  "unsupported_node_api",
  "required_api_unavailable",
  "process_token_unavailable",
  "sid_unavailable",
  "volume_unavailable",
  "unsupported_volume",
  "filesystem_unavailable",
  "unsupported_filesystem",
  "persistent_acls_unavailable",
  "ancestor_unavailable",
  "reparse_point",
  "native_failure"
] as const);

export type WindowsNativeSupportReason =
  (typeof windowsNativeSupportReasons)[number];

export interface WindowsNativeSupportReceipt {
  readonly contractVersion: 1;
  readonly supported: boolean;
  readonly reason: WindowsNativeSupportReason;
  readonly platform: "win32";
  readonly architecture: "x64";
  readonly nodeApiVersion: number;
  readonly requiredApis: boolean;
  readonly volumeType: "local_fixed" | "unavailable";
  readonly filesystem: "ntfs" | "unavailable";
  readonly persistentAcls: boolean;
  readonly nearestExistingAncestor: "verified" | "unavailable";
  readonly sidIdentityHash: string | null;
}

export interface WindowsNativePrivateStorageAddon {
  probeSupport(stateHome: string): Promise<WindowsNativeSupportReceipt>;
  pinStore(stateHome: string): Promise<WindowsNativeStore>;
}

export const windowsNativePinReasons = Object.freeze([
  "invalid_state_home",
  "unsupported_operating_system",
  "unsupported_node_api",
  "required_api_unavailable",
  "process_token_unavailable",
  "sid_unavailable",
  "sid_changed",
  "volume_unavailable",
  "unsupported_volume",
  "filesystem_unavailable",
  "unsupported_filesystem",
  "persistent_acls_unavailable",
  "access_denied",
  "ancestor_unavailable",
  "non_directory",
  "reparse_point",
  "identity_unavailable",
  "identity_changed",
  "security_unavailable",
  "owner_rejected",
  "dacl_missing",
  "dacl_invalid",
  "dacl_noncanonical",
  "deny_ambiguous",
  "ace_unsupported",
  "ace_malformed",
  "unauthorized_authority",
  "rights_unknown",
  "stream_unavailable",
  "stream_rejected",
  "stream_malformed",
  "native_failure"
] as const);

export type WindowsNativePinReason =
  (typeof windowsNativePinReasons)[number];

export interface WindowsNativeStore {
  readonly sidIdentityHash: string;
  readonly storeIdentityHash: string;
  readonly existingAncestorCount: number;
  readonly missingComponentCount: number;
  readonly stateHomeExists: boolean;
  close(): void;
  toString(): "[ImpactAtlasStore]";
  toJSON(): never;
}

export class WindowsNativePinStoreError extends Error {
  readonly code: WindowsNativePinReason;

  constructor(code: WindowsNativePinReason) {
    super("Windows native store pinning failed.");
    this.name = "WindowsNativePinStoreError";
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isSupportReason(
  value: unknown
): value is WindowsNativeSupportReason {
  return (
    typeof value === "string" &&
    (windowsNativeSupportReasons as readonly string[]).includes(value)
  );
}

function isPinReason(value: unknown): value is WindowsNativePinReason {
  return (
    typeof value === "string" &&
    (windowsNativePinReasons as readonly string[]).includes(value)
  );
}

function isBoundedCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 32_001
  );
}

export function validateWindowsNativeStore(
  value: unknown
): WindowsNativeStore {
  if (
    ((typeof value !== "object" && typeof value !== "function") ||
      value === null)
  ) {
    throw new Error("Windows native Store contract is invalid.");
  }
  const candidate = value as unknown as Record<string, unknown>;
  if (
    Object.keys(value).length !== 0 ||
    Object.isExtensible(value) ||
    typeof candidate.sidIdentityHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(candidate.sidIdentityHash) ||
    typeof candidate.storeIdentityHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(candidate.storeIdentityHash) ||
    !isBoundedCount(candidate.existingAncestorCount) ||
    candidate.existingAncestorCount < 1 ||
    !isBoundedCount(candidate.missingComponentCount) ||
    typeof candidate.stateHomeExists !== "boolean" ||
    candidate.stateHomeExists !==
      (candidate.missingComponentCount === 0) ||
    typeof candidate.close !== "function" ||
    typeof candidate.toString !== "function" ||
    typeof candidate.toJSON !== "function"
  ) {
    throw new Error("Windows native Store contract is invalid.");
  }
  return value as unknown as WindowsNativeStore;
}

function normalizePinError(error: unknown): WindowsNativePinStoreError {
  if (isRecord(error) && isPinReason(error.code)) {
    return new WindowsNativePinStoreError(error.code);
  }
  return new WindowsNativePinStoreError("native_failure");
}

export function validateWindowsNativeSupportReceipt(
  value: unknown
): WindowsNativeSupportReceipt {
  if (
    !isRecord(value) ||
    value.contractVersion !== 1 ||
    !isBoolean(value.supported) ||
    !isSupportReason(value.reason) ||
    value.platform !== "win32" ||
    value.architecture !== "x64" ||
    typeof value.nodeApiVersion !== "number" ||
    !Number.isInteger(value.nodeApiVersion) ||
    value.nodeApiVersion < 0 ||
    !isBoolean(value.requiredApis) ||
    (value.volumeType !== "local_fixed" &&
      value.volumeType !== "unavailable") ||
    (value.filesystem !== "ntfs" && value.filesystem !== "unavailable") ||
    !isBoolean(value.persistentAcls) ||
    (value.nearestExistingAncestor !== "verified" &&
      value.nearestExistingAncestor !== "unavailable") ||
    (value.sidIdentityHash !== null &&
      (typeof value.sidIdentityHash !== "string" ||
        !/^[a-f0-9]{64}$/u.test(value.sidIdentityHash)))
  ) {
    throw new Error("Windows native support receipt is invalid.");
  }

  const supportedFacts =
    value.reason === "supported" &&
    value.requiredApis &&
    value.volumeType === "local_fixed" &&
    value.filesystem === "ntfs" &&
    value.persistentAcls &&
    value.nearestExistingAncestor === "verified" &&
    value.sidIdentityHash !== null;
  if (value.supported !== supportedFacts) {
    throw new Error("Windows native support receipt is inconsistent.");
  }
  return Object.freeze({
    contractVersion: 1,
    supported: value.supported,
    reason: value.reason,
    platform: "win32",
    architecture: "x64",
    nodeApiVersion: value.nodeApiVersion,
    requiredApis: value.requiredApis,
    volumeType: value.volumeType,
    filesystem: value.filesystem,
    persistentAcls: value.persistentAcls,
    nearestExistingAncestor: value.nearestExistingAncestor,
    sidIdentityHash: value.sidIdentityHash
  });
}

export function validateWindowsNativeAddon(
  value: unknown
): WindowsNativePrivateStorageAddon {
  if (
    !isRecord(value) ||
    Reflect.ownKeys(value).length !== 2 ||
    Reflect.ownKeys(value)[0] !== "probeSupport" ||
    Reflect.ownKeys(value)[1] !== "pinStore" ||
    typeof value.probeSupport !== "function" ||
    typeof value.pinStore !== "function"
  ) {
    throw new Error("Windows native addon contract is invalid.");
  }
  const nativeProbe = value.probeSupport as (
    stateHome: string
  ) => Promise<unknown>;
  const nativePin = value.pinStore as (
    stateHome: string
  ) => Promise<unknown>;
  return Object.freeze({
    async probeSupport(
      stateHome: string
    ): Promise<WindowsNativeSupportReceipt> {
      const receipt = await nativeProbe(stateHome);
      return validateWindowsNativeSupportReceipt(receipt);
    },
    async pinStore(stateHome: string): Promise<WindowsNativeStore> {
      try {
        return validateWindowsNativeStore(await nativePin(stateHome));
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "Windows native Store contract is invalid."
        ) {
          throw error;
        }
        throw normalizePinError(error);
      }
    }
  });
}
