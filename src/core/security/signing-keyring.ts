import { Buffer } from "node:buffer";
import { inspect, TextDecoder } from "node:util";

export const SIGNING_KEYRING_FORMAT =
  "impact-atlas-continuation-keyring-v1" as const;
export const SIGNING_KEY_SECRET_BYTES = 32;
export const SIGNING_KEYRING_MAX_BYTES = 4_096;
export const SIGNING_KEY_MAX_RETIRED_IDS = 4;

const KEY_ID = /^ik_[A-Za-z0-9_-]{32}$/u;
const CANONICAL_SECRET = /^[A-Za-z0-9_-]{43}$/u;
const TIMESTAMP_LIMIT = 64;

export type SigningKeyLifecycleErrorCode =
  | "KEYRING_ALREADY_EXISTS"
  | "KEYRING_BUSY"
  | "KEYRING_CORRUPT"
  | "KEYRING_IO_FAILURE"
  | "KEYRING_MISSING"
  | "SIGNING_KEY_ID_MISMATCH"
  | "UNSAFE_KEYRING_PATH"
  | "UNSAFE_KEYRING_PERMISSIONS"
  | "UNSUPPORTED_KEYRING_FORMAT"
  | "UNSUPPORTED_PLATFORM_SECURITY";

const ERROR_MESSAGES: Readonly<
  Record<SigningKeyLifecycleErrorCode, string>
> = Object.freeze({
  KEYRING_ALREADY_EXISTS: "The signing keyring already exists.",
  KEYRING_BUSY: "The signing keyring writer is busy.",
  KEYRING_CORRUPT: "The signing keyring is corrupt.",
  KEYRING_IO_FAILURE: "The signing keyring operation failed.",
  KEYRING_MISSING: "The signing keyring is missing.",
  SIGNING_KEY_ID_MISMATCH: "The active signing key ID did not match.",
  UNSAFE_KEYRING_PATH: "The signing keyring path is unsafe.",
  UNSAFE_KEYRING_PERMISSIONS:
    "The signing keyring permissions are not private.",
  UNSUPPORTED_KEYRING_FORMAT: "The signing keyring format is unsupported.",
  UNSUPPORTED_PLATFORM_SECURITY:
    "Private signing-key storage is unsupported on this platform."
});

export class SigningKeyLifecycleError extends Error {
  readonly code: SigningKeyLifecycleErrorCode;

  constructor(code: SigningKeyLifecycleErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "SigningKeyLifecycleError";
    this.code = code;
  }
}

export interface SigningKeyringMetadata {
  readonly format: typeof SIGNING_KEYRING_FORMAT;
  readonly activeKeyId: string;
  readonly createdAt: string;
  readonly retiredKeyIds: readonly string[];
  readonly lastRotatedAt?: string;
}

interface StoredActiveSigningKey {
  readonly keyId: string;
  readonly secret: string;
  readonly createdAt: string;
}

interface StoredSigningKeyring {
  readonly format: typeof SIGNING_KEYRING_FORMAT;
  readonly active: StoredActiveSigningKey;
  readonly retiredKeyIds: readonly string[];
  readonly lastRotatedAt?: string;
}

function fail(code: SigningKeyLifecycleErrorCode): never {
  throw new SigningKeyLifecycleError(code);
}

function plainRecord(
  value: unknown,
  code: SigningKeyLifecycleErrorCode
): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    return fail(code);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const descriptor of Object.values(descriptors)) {
    if (
      descriptor.get !== undefined ||
      descriptor.set !== undefined ||
      descriptor.enumerable !== true
    ) {
      return fail(code);
    }
  }
  return value as Record<string, unknown>;
}

function exactFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  code: SigningKeyLifecycleErrorCode
): void {
  const keys = Object.keys(value);
  if (
    keys.length !== fields.length ||
    keys.some((key) => !fields.includes(key))
  ) {
    fail(code);
  }
}

function canonicalTimestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > TIMESTAMP_LIMIT
  ) {
    return fail("KEYRING_CORRUPT");
  }
  const parsed = new Date(value);
  if (
    Number.isNaN(parsed.valueOf()) ||
    parsed.toISOString() !== value
  ) {
    return fail("KEYRING_CORRUPT");
  }
  return value;
}

export function validateSigningKeyId(value: unknown): string {
  if (typeof value !== "string" || !KEY_ID.test(value)) {
    return fail("KEYRING_CORRUPT");
  }
  return value;
}

function decodeSecret(value: unknown): Buffer {
  if (typeof value !== "string" || !CANONICAL_SECRET.test(value)) {
    return fail("KEYRING_CORRUPT");
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength !== SIGNING_KEY_SECRET_BYTES ||
    decoded.toString("base64url") !== value
  ) {
    decoded.fill(0);
    return fail("KEYRING_CORRUPT");
  }
  return decoded;
}

function validateStoredSigningKeyring(value: unknown): {
  readonly stored: StoredSigningKeyring;
  readonly secret: Buffer;
} {
  const record = plainRecord(value, "KEYRING_CORRUPT");
  const rootFields = Object.hasOwn(record, "lastRotatedAt")
    ? ["format", "active", "retiredKeyIds", "lastRotatedAt"]
    : ["format", "active", "retiredKeyIds"];
  exactFields(record, rootFields, "KEYRING_CORRUPT");
  if (record.format !== SIGNING_KEYRING_FORMAT) {
    fail("UNSUPPORTED_KEYRING_FORMAT");
  }

  const active = plainRecord(record.active, "KEYRING_CORRUPT");
  exactFields(
    active,
    ["keyId", "secret", "createdAt"],
    "KEYRING_CORRUPT"
  );
  const keyId = validateSigningKeyId(active.keyId);
  const createdAt = canonicalTimestamp(active.createdAt);
  const secret = decodeSecret(active.secret);

  try {
    if (
      !Array.isArray(record.retiredKeyIds) ||
      Object.getPrototypeOf(record.retiredKeyIds) !== Array.prototype ||
      record.retiredKeyIds.length > SIGNING_KEY_MAX_RETIRED_IDS
    ) {
      fail("KEYRING_CORRUPT");
    }
    const retiredDescriptors = Object.getOwnPropertyDescriptors(
      record.retiredKeyIds
    );
    for (const [name, descriptor] of Object.entries(retiredDescriptors)) {
      if (
        (name !== "length" && descriptor.enumerable !== true) ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        fail("KEYRING_CORRUPT");
      }
    }
    const retiredKeyIds = record.retiredKeyIds.map(validateSigningKeyId);
    if (
      new Set(retiredKeyIds).size !== retiredKeyIds.length ||
      retiredKeyIds.includes(keyId)
    ) {
      fail("KEYRING_CORRUPT");
    }
    const lastRotatedAt = Object.hasOwn(record, "lastRotatedAt")
      ? canonicalTimestamp(record.lastRotatedAt)
      : undefined;
    if (
      lastRotatedAt !== undefined &&
      (lastRotatedAt < createdAt || retiredKeyIds.length === 0)
    ) {
      fail("KEYRING_CORRUPT");
    }
    return {
      stored: {
        format: SIGNING_KEYRING_FORMAT,
        active: {
          keyId,
          secret: active.secret as string,
          createdAt
        },
        retiredKeyIds,
        ...(lastRotatedAt === undefined ? {} : { lastRotatedAt })
      },
      secret
    };
  } catch (error) {
    secret.fill(0);
    throw error;
  }
}

export class OpaqueSigningKey {
  readonly activeKeyId: string;
  #secret: Buffer;
  #disposed = false;

  constructor(activeKeyId: string, secret: Uint8Array) {
    this.activeKeyId = validateSigningKeyId(activeKeyId);
    if (secret.byteLength !== SIGNING_KEY_SECRET_BYTES) {
      fail("KEYRING_CORRUPT");
    }
    this.#secret = Buffer.from(secret);
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  withSecretBytes<T>(callback: (temporary: Uint8Array) => T): T {
    if (this.#disposed) {
      fail("KEYRING_CORRUPT");
    }
    const temporary = Buffer.from(this.#secret);
    try {
      return callback(temporary);
    } finally {
      temporary.fill(0);
    }
  }

  dispose(): void {
    if (!this.#disposed) {
      this.#secret.fill(0);
      this.#disposed = true;
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  toString(): string {
    return "[OpaqueSigningKey redacted]";
  }

  toJSON(): string {
    return "[OpaqueSigningKey redacted]";
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export interface LoadedSigningKeyring {
  readonly metadata: SigningKeyringMetadata;
  readonly key: OpaqueSigningKey;
}

function canonicalStoredBytes(stored: StoredSigningKeyring): Buffer {
  return Buffer.from(JSON.stringify(stored), "utf8");
}

function loadedFromValidated(
  stored: StoredSigningKeyring,
  secret: Buffer
): LoadedSigningKeyring {
  try {
    const metadata: SigningKeyringMetadata = Object.freeze({
      format: SIGNING_KEYRING_FORMAT,
      activeKeyId: stored.active.keyId,
      createdAt: stored.active.createdAt,
      retiredKeyIds: Object.freeze([...stored.retiredKeyIds]),
      ...(stored.lastRotatedAt === undefined
        ? {}
        : { lastRotatedAt: stored.lastRotatedAt })
    });
    return Object.freeze({
      metadata,
      key: new OpaqueSigningKey(stored.active.keyId, secret)
    });
  } finally {
    secret.fill(0);
  }
}

export function parseSigningKeyringValue(
  value: unknown
): LoadedSigningKeyring {
  const validated = validateStoredSigningKeyring(value);
  return loadedFromValidated(validated.stored, validated.secret);
}

export function decodeSigningKeyring(
  bytes: Uint8Array
): LoadedSigningKeyring {
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > SIGNING_KEYRING_MAX_BYTES
  ) {
    fail("KEYRING_CORRUPT");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("KEYRING_CORRUPT");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("KEYRING_CORRUPT");
  }
  const validated = validateStoredSigningKeyring(value);
  const canonical = canonicalStoredBytes(validated.stored);
  const original = Buffer.from(bytes);
  const canonicalMatch = original.equals(canonical);
  original.fill(0);
  canonical.fill(0);
  if (!canonicalMatch) {
    validated.secret.fill(0);
    fail("KEYRING_CORRUPT");
  }
  return loadedFromValidated(validated.stored, validated.secret);
}

export interface NewSigningKeyringInput {
  readonly activeKeyId: string;
  readonly secret: Uint8Array;
  readonly createdAt: string;
  readonly retiredKeyIds?: readonly string[];
  readonly lastRotatedAt?: string;
}

export function createSigningKeyring(
  input: NewSigningKeyringInput
): LoadedSigningKeyring {
  const keyId = validateSigningKeyId(input.activeKeyId);
  const createdAt = canonicalTimestamp(input.createdAt);
  const retiredKeyIds = [...(input.retiredKeyIds ?? [])].map(
    validateSigningKeyId
  );
  if (
    retiredKeyIds.length > SIGNING_KEY_MAX_RETIRED_IDS ||
    new Set(retiredKeyIds).size !== retiredKeyIds.length ||
    retiredKeyIds.includes(keyId)
  ) {
    fail("KEYRING_CORRUPT");
  }
  const lastRotatedAt =
    input.lastRotatedAt === undefined
      ? undefined
      : canonicalTimestamp(input.lastRotatedAt);
  if (
    lastRotatedAt !== undefined &&
    (lastRotatedAt < createdAt || retiredKeyIds.length === 0)
  ) {
    fail("KEYRING_CORRUPT");
  }
  return Object.freeze({
    metadata: Object.freeze({
      format: SIGNING_KEYRING_FORMAT,
      activeKeyId: keyId,
      createdAt,
      retiredKeyIds: Object.freeze(retiredKeyIds),
      ...(lastRotatedAt === undefined ? {} : { lastRotatedAt })
    }),
    key: new OpaqueSigningKey(keyId, input.secret)
  });
}

export function encodeSigningKeyring(
  keyring: LoadedSigningKeyring
): Buffer {
  const metadata = keyring.metadata;
  if (
    metadata.format !== SIGNING_KEYRING_FORMAT ||
    keyring.key.activeKeyId !== metadata.activeKeyId
  ) {
    fail("KEYRING_CORRUPT");
  }
  const activeKeyId = validateSigningKeyId(metadata.activeKeyId);
  const createdAt = canonicalTimestamp(metadata.createdAt);
  const retiredKeyIds = metadata.retiredKeyIds.map(validateSigningKeyId);
  if (
    retiredKeyIds.length > SIGNING_KEY_MAX_RETIRED_IDS ||
    new Set(retiredKeyIds).size !== retiredKeyIds.length ||
    retiredKeyIds.includes(activeKeyId)
  ) {
    fail("KEYRING_CORRUPT");
  }
  const lastRotatedAt =
    metadata.lastRotatedAt === undefined
      ? undefined
      : canonicalTimestamp(metadata.lastRotatedAt);
  if (
    lastRotatedAt !== undefined &&
    (lastRotatedAt < createdAt || retiredKeyIds.length === 0)
  ) {
    fail("KEYRING_CORRUPT");
  }
  return keyring.key.withSecretBytes((secret) => {
    if (secret.byteLength !== SIGNING_KEY_SECRET_BYTES) {
      return fail("KEYRING_CORRUPT");
    }
    const encodingCopy = Buffer.from(secret);
    let secretText: string;
    try {
      secretText = encodingCopy.toString("base64url");
    } finally {
      encodingCopy.fill(0);
    }
    const stored: StoredSigningKeyring = {
      format: SIGNING_KEYRING_FORMAT,
      active: {
        keyId: activeKeyId,
        secret: secretText,
        createdAt
      },
      retiredKeyIds,
      ...(lastRotatedAt === undefined ? {} : { lastRotatedAt })
    };
    const bytes = canonicalStoredBytes(stored);
    if (bytes.byteLength > SIGNING_KEYRING_MAX_BYTES) {
      bytes.fill(0);
      return fail("KEYRING_CORRUPT");
    }
    return bytes;
  });
}
