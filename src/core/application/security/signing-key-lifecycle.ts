import { Buffer } from "node:buffer";

import {
  createSigningKeyring,
  decodeSigningKeyring,
  encodeSigningKeyring,
  SIGNING_KEY_MAX_RETIRED_IDS,
  SIGNING_KEY_SECRET_BYTES,
  SigningKeyLifecycleError,
  type LoadedSigningKeyring,
  type SigningKeyringMetadata
} from "../../security/signing-keyring.js";

export type SigningKeyPlatformSecurity =
  | "owner_private"
  | "unsupported";

export type SigningKeyStatus =
  | {
      readonly state: "missing";
      readonly platformSecurity: "owner_private";
    }
  | {
      readonly state: "present";
      readonly platformSecurity: "owner_private";
      readonly metadata: SigningKeyringMetadata;
    }
  | {
      readonly state: "unsupported_platform_security";
      readonly platformSecurity: "unsupported";
    }
  | {
      readonly state:
        | "unsafe_permissions"
        | "unsafe_path"
        | "corrupt"
        | "unsupported_format";
      readonly platformSecurity: SigningKeyPlatformSecurity;
    };

export type SigningKeyLoadResult =
  | {
      readonly state: "present";
      readonly metadata: SigningKeyringMetadata;
      readonly keyring: LoadedSigningKeyring;
    }
  | {
      readonly state: Exclude<SigningKeyStatus["state"], "present">;
      readonly status: Exclude<SigningKeyStatus, { readonly state: "present" }>;
    };

export type SigningKeyCreateResult =
  | {
      readonly state: "created";
      readonly metadata: SigningKeyringMetadata;
    }
  | {
      readonly state: "already_exists";
      readonly metadata: SigningKeyringMetadata;
    }
  | {
      readonly state:
        | "unsupported_platform_security"
        | "unsafe_permissions"
        | "unsafe_path"
        | "corrupt"
        | "unsupported_format";
    };

export type SigningKeyRotateResult =
  | {
      readonly state: "rotated";
      readonly metadata: SigningKeyringMetadata;
    }
  | {
      readonly state:
        | "missing"
        | "expected_key_id_mismatch"
        | "unsupported_platform_security"
        | "unsafe_permissions"
        | "unsafe_path"
        | "corrupt"
        | "unsupported_format";
    };

export type SigningKeyStorageRead =
  | { readonly state: "missing" }
  | { readonly state: "present"; readonly bytes: Uint8Array };

export interface SigningKeyStorage {
  readonly platformSecurity: SigningKeyPlatformSecurity;
  readReadOnly(): Promise<SigningKeyStorageRead>;
  withWriterLock<T>(operation: () => Promise<T>): Promise<T>;
  installExclusive(bytes: Uint8Array): Promise<"installed" | "exists">;
  replaceAtomically(bytes: Uint8Array): Promise<void>;
}

export interface SigningKeyEntropy {
  randomBytes(size: number): Uint8Array;
}

export interface SigningKeyClock {
  now(): string;
}

function nonSecretMetadata(
  metadata: SigningKeyringMetadata
): SigningKeyringMetadata {
  return Object.freeze({
    format: metadata.format,
    activeKeyId: metadata.activeKeyId,
    createdAt: metadata.createdAt,
    retiredKeyIds: Object.freeze([...metadata.retiredKeyIds]),
    ...(metadata.lastRotatedAt === undefined
      ? {}
      : { lastRotatedAt: metadata.lastRotatedAt })
  });
}

function statusFromError(
  error: unknown,
  platformSecurity: SigningKeyPlatformSecurity
): SigningKeyStatus | undefined {
  if (!(error instanceof SigningKeyLifecycleError)) {
    return undefined;
  }
  switch (error.code) {
    case "UNSAFE_KEYRING_PERMISSIONS":
      return { state: "unsafe_permissions", platformSecurity };
    case "UNSAFE_KEYRING_PATH":
      return { state: "unsafe_path", platformSecurity };
    case "KEYRING_CORRUPT":
      return { state: "corrupt", platformSecurity };
    case "UNSUPPORTED_KEYRING_FORMAT":
      return { state: "unsupported_format", platformSecurity };
    case "UNSUPPORTED_PLATFORM_SECURITY":
      return {
        state: "unsupported_platform_security",
        platformSecurity: "unsupported"
      };
    default:
      return undefined;
  }
}

function mutationStateFromStatus(
  status: SigningKeyStatus
):
  | "unsupported_platform_security"
  | "unsafe_permissions"
  | "unsafe_path"
  | "corrupt"
  | "unsupported_format" {
  if (status.state === "missing" || status.state === "present") {
    throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
  }
  return status.state;
}

function generatedKeyId(entropy: SigningKeyEntropy): string {
  const identifierBytes = entropy.randomBytes(24);
  if (identifierBytes.byteLength !== 24) {
    identifierBytes.fill(0);
    throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
  }
  const encodingCopy = Buffer.from(identifierBytes);
  try {
    return `ik_${encodingCopy.toString("base64url")}`;
  } finally {
    encodingCopy.fill(0);
    identifierBytes.fill(0);
  }
}

function generatedUniqueKeyId(
  entropy: SigningKeyEntropy,
  forbidden: ReadonlySet<string>
): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = generatedKeyId(entropy);
    if (!forbidden.has(candidate)) return candidate;
  }
  throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
}

function decodeAndWipe(bytes: Uint8Array): LoadedSigningKeyring {
  try {
    return decodeSigningKeyring(bytes);
  } finally {
    bytes.fill(0);
  }
}

export class SigningKeyLifecycle {
  readonly #storage: SigningKeyStorage;
  readonly #entropy: SigningKeyEntropy;
  readonly #clock: SigningKeyClock;

  constructor(
    storage: SigningKeyStorage,
    entropy: SigningKeyEntropy,
    clock: SigningKeyClock
  ) {
    this.#storage = storage;
    this.#entropy = entropy;
    this.#clock = clock;
  }

  async inspectSigningKeyStatus(): Promise<SigningKeyStatus> {
    if (this.#storage.platformSecurity === "unsupported") {
      return Object.freeze({
        state: "unsupported_platform_security",
        platformSecurity: "unsupported"
      });
    }
    try {
      const stored = await this.#storage.readReadOnly();
      if (stored.state === "missing") {
        return Object.freeze({
          state: "missing",
          platformSecurity: "owner_private"
        });
      }
      const loaded = decodeAndWipe(stored.bytes);
      try {
        return Object.freeze({
          state: "present",
          platformSecurity: "owner_private",
          metadata: nonSecretMetadata(loaded.metadata)
        });
      } finally {
        loaded.key.dispose();
      }
    } catch (error) {
      const status = statusFromError(
        error,
        this.#storage.platformSecurity
      );
      if (status !== undefined) return Object.freeze(status);
      throw error;
    }
  }

  async loadSigningKeyReadOnly(): Promise<SigningKeyLoadResult> {
    if (this.#storage.platformSecurity === "unsupported") {
      const status = Object.freeze({
        state: "unsupported_platform_security" as const,
        platformSecurity: "unsupported" as const
      });
      return Object.freeze({ state: status.state, status });
    }
    try {
      const stored = await this.#storage.readReadOnly();
      if (stored.state === "missing") {
        const status = Object.freeze({
          state: "missing" as const,
          platformSecurity: "owner_private" as const
        });
        return Object.freeze({ state: status.state, status });
      }
      const keyring = decodeAndWipe(stored.bytes);
      return Object.freeze({
        state: "present",
        metadata: nonSecretMetadata(keyring.metadata),
        keyring
      });
    } catch (error) {
      const status = statusFromError(
        error,
        this.#storage.platformSecurity
      );
      if (
        status !== undefined &&
        status.state !== "present" &&
        status.state !== "missing"
      ) {
        return Object.freeze({ state: status.state, status });
      }
      throw error;
    }
  }

  async createSigningKey(): Promise<SigningKeyCreateResult> {
    if (this.#storage.platformSecurity === "unsupported") {
      return Object.freeze({ state: "unsupported_platform_security" });
    }
    return this.#storage.withWriterLock(async () => {
      try {
        const existing = await this.#storage.readReadOnly();
        if (existing.state === "present") {
          const loaded = decodeAndWipe(existing.bytes);
          try {
            return Object.freeze({
              state: "already_exists" as const,
              metadata: nonSecretMetadata(loaded.metadata)
            });
          } finally {
            loaded.key.dispose();
          }
        }

        const secret = this.#entropy.randomBytes(SIGNING_KEY_SECRET_BYTES);
        if (secret.byteLength !== SIGNING_KEY_SECRET_BYTES) {
          secret.fill(0);
          throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
        }
        let created: LoadedSigningKeyring;
        try {
          created = createSigningKeyring({
            activeKeyId: generatedKeyId(this.#entropy),
            secret,
            createdAt: this.#clock.now()
          });
        } finally {
          secret.fill(0);
        }
        let encoded: Uint8Array | undefined;
        try {
          encoded = encodeSigningKeyring(created);
          const installed = await this.#storage.installExclusive(encoded);
          if (installed === "exists") {
            const winner = await this.#storage.readReadOnly();
            if (winner.state === "missing") {
              throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
            }
            const loaded = decodeAndWipe(winner.bytes);
            try {
              return Object.freeze({
                state: "already_exists" as const,
                metadata: nonSecretMetadata(loaded.metadata)
              });
            } finally {
              loaded.key.dispose();
            }
          }
          return Object.freeze({
            state: "created" as const,
            metadata: nonSecretMetadata(created.metadata)
          });
        } finally {
          encoded?.fill(0);
          created.key.dispose();
        }
      } catch (error) {
        const status = statusFromError(
          error,
          this.#storage.platformSecurity
        );
        if (status !== undefined) {
          return Object.freeze({
            state: mutationStateFromStatus(status)
          });
        }
        throw error;
      }
    });
  }

  async rotateSigningKey(
    expectedActiveKeyId: string
  ): Promise<SigningKeyRotateResult> {
    if (!/^ik_[A-Za-z0-9_-]{32}$/u.test(expectedActiveKeyId)) {
      return Object.freeze({ state: "expected_key_id_mismatch" });
    }
    if (this.#storage.platformSecurity === "unsupported") {
      return Object.freeze({ state: "unsupported_platform_security" });
    }
    return this.#storage.withWriterLock(async () => {
      let current: LoadedSigningKeyring | undefined;
      let replacement: LoadedSigningKeyring | undefined;
      let encoded: Uint8Array | undefined;
      try {
        const stored = await this.#storage.readReadOnly();
        if (stored.state === "missing") {
          return Object.freeze({ state: "missing" as const });
        }
        current = decodeAndWipe(stored.bytes);
        if (current.metadata.activeKeyId !== expectedActiveKeyId) {
          return Object.freeze({
            state: "expected_key_id_mismatch" as const
          });
        }

        const secret = this.#entropy.randomBytes(SIGNING_KEY_SECRET_BYTES);
        if (secret.byteLength !== SIGNING_KEY_SECRET_BYTES) {
          secret.fill(0);
          throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
        }
        const rotatedAt = this.#clock.now();
        const retiredKeyIds = [
          current.metadata.activeKeyId,
          ...current.metadata.retiredKeyIds.filter(
            (keyId) => keyId !== current?.metadata.activeKeyId
          )
        ].slice(0, SIGNING_KEY_MAX_RETIRED_IDS);
        try {
          replacement = createSigningKeyring({
            activeKeyId: generatedUniqueKeyId(
              this.#entropy,
              new Set([
                current.metadata.activeKeyId,
                ...current.metadata.retiredKeyIds
              ])
            ),
            secret,
            createdAt: rotatedAt,
            retiredKeyIds,
            lastRotatedAt: rotatedAt
          });
        } finally {
          secret.fill(0);
        }
        encoded = encodeSigningKeyring(replacement);
        await this.#storage.replaceAtomically(encoded);
        return Object.freeze({
          state: "rotated" as const,
          metadata: nonSecretMetadata(replacement.metadata)
        });
      } catch (error) {
        const status = statusFromError(
          error,
          this.#storage.platformSecurity
        );
        if (status !== undefined) {
          return Object.freeze({
            state: mutationStateFromStatus(status)
          });
        }
        throw error;
      } finally {
        encoded?.fill(0);
        replacement?.key.dispose();
        current?.key.dispose();
      }
    });
  }
}
