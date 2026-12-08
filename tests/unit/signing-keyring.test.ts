import { Buffer } from "node:buffer";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import {
  createSigningKeyring,
  decodeSigningKeyring,
  encodeSigningKeyring,
  OpaqueSigningKey,
  parseSigningKeyringValue,
  SIGNING_KEYRING_FORMAT,
  SIGNING_KEYRING_MAX_BYTES,
  SigningKeyLifecycleError
} from "../../src/core/security/signing-keyring.js";

const KEY_A = `ik_${"A".repeat(32)}`;
const KEY_B = `ik_${"B".repeat(32)}`;
const CREATED = "2026-07-31T10:00:00.000Z";
const ROTATED = "2026-07-31T11:00:00.000Z";

function secret(seed = 7): Buffer {
  return Buffer.alloc(32, seed);
}

function stored(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    format: SIGNING_KEYRING_FORMAT,
    active: {
      keyId: KEY_A,
      secret: secret().toString("base64url"),
      createdAt: CREATED
    },
    retiredKeyIds: [],
    ...overrides
  };
}

function errorCode(action: () => unknown): string | undefined {
  try {
    action();
    return undefined;
  } catch (error) {
    return error instanceof SigningKeyLifecycleError
      ? error.code
      : undefined;
  }
}

describe("strict signing keyring contract", () => {
  it("round-trips the one exact canonical format", () => {
    const keyring = createSigningKeyring({
      activeKeyId: KEY_A,
      secret: secret(),
      createdAt: CREATED
    });
    const encoded = encodeSigningKeyring(keyring);
    const loaded = decodeSigningKeyring(encoded);

    expect(JSON.parse(encoded.toString("utf8"))).toEqual(stored());
    expect(loaded.metadata).toEqual({
      format: SIGNING_KEYRING_FORMAT,
      activeKeyId: KEY_A,
      createdAt: CREATED,
      retiredKeyIds: []
    });
    expect(
      loaded.key.withSecretBytes((temporary) => Buffer.from(temporary))
    ).toEqual(secret());

    encoded.fill(0);
    loaded.key.dispose();
    keyring.key.dispose();
  });

  it("rejects unknown versions separately from corrupt content", () => {
    const unknown = Buffer.from(
      JSON.stringify(stored({ format: "future-keyring-v2" }))
    );
    expect(errorCode(() => decodeSigningKeyring(unknown))).toBe(
      "UNSUPPORTED_KEYRING_FORMAT"
    );
  });

  it("rejects unknown fields, retired secrets, and noncanonical bytes", () => {
    const cases = [
      stored({ extra: true }),
      stored({
        active: {
          keyId: KEY_A,
          secret: secret().toString("base64url"),
          createdAt: CREATED,
          extra: true
        }
      }),
      stored({
        retiredKeyIds: [
          { keyId: KEY_B, secret: secret(8).toString("base64url") }
        ]
      })
    ];
    for (const value of cases) {
      expect(
        errorCode(() =>
          decodeSigningKeyring(Buffer.from(JSON.stringify(value)))
        )
      ).toBe("KEYRING_CORRUPT");
    }
    expect(
      errorCode(() =>
        decodeSigningKeyring(
          Buffer.from(`${JSON.stringify(stored())}\n`, "utf8")
        )
      )
    ).toBe("KEYRING_CORRUPT");
    expect(
      errorCode(() =>
        decodeSigningKeyring(
          Buffer.from(` ${JSON.stringify(stored())}`, "utf8")
        )
      )
    ).toBe("KEYRING_CORRUPT");
  });

  it("requires exactly 32 bytes in canonical base64url storage", () => {
    for (const size of [0, 31, 33]) {
      expect(
        errorCode(() =>
          createSigningKeyring({
            activeKeyId: KEY_A,
            secret: Buffer.alloc(size),
            createdAt: CREATED
          })
        )
      ).toBe("KEYRING_CORRUPT");
    }
    const malformed = stored({
      active: {
        keyId: KEY_A,
        secret: Buffer.alloc(31).toString("base64url"),
        createdAt: CREATED
      }
    });
    expect(
      errorCode(() =>
        decodeSigningKeyring(Buffer.from(JSON.stringify(malformed)))
      )
    ).toBe("KEYRING_CORRUPT");
  });

  it("rejects invalid IDs, timestamps, duplicates, and active tombstones", () => {
    const invalidValues = [
      stored({
        active: {
          keyId: "timestamp-20260731",
          secret: secret().toString("base64url"),
          createdAt: CREATED
        }
      }),
      stored({
        active: {
          keyId: KEY_A,
          secret: secret().toString("base64url"),
          createdAt: "2026-07-31"
        }
      }),
      stored({ retiredKeyIds: [KEY_B, KEY_B] }),
      stored({ retiredKeyIds: [KEY_A] }),
      stored({
        retiredKeyIds: [
          KEY_B,
          `ik_${"C".repeat(32)}`,
          `ik_${"D".repeat(32)}`,
          `ik_${"E".repeat(32)}`,
          `ik_${"F".repeat(32)}`
        ]
      }),
      stored({ lastRotatedAt: ROTATED })
    ];
    for (const value of invalidValues) {
      expect(
        errorCode(() =>
          decodeSigningKeyring(Buffer.from(JSON.stringify(value)))
        )
      ).toBe("KEYRING_CORRUPT");
    }
  });

  it("accepts at most four unique non-secret tombstones", () => {
    const retiredKeyIds = ["B", "C", "D", "E"].map(
      (letter) => `ik_${letter.repeat(32)}`
    );
    const value = stored({
      retiredKeyIds,
      lastRotatedAt: ROTATED
    });
    const loaded = decodeSigningKeyring(
      Buffer.from(JSON.stringify(value))
    );
    expect(loaded.metadata.retiredKeyIds).toEqual(retiredKeyIds);
    expect(loaded.metadata.lastRotatedAt).toBe(ROTATED);
    loaded.key.dispose();
  });

  it("rejects oversized, empty, malformed UTF-8, and trailing content", () => {
    expect(
      errorCode(() =>
        decodeSigningKeyring(
          Buffer.alloc(SIGNING_KEYRING_MAX_BYTES + 1, 65)
        )
      )
    ).toBe("KEYRING_CORRUPT");
    expect(errorCode(() => decodeSigningKeyring(Buffer.alloc(0)))).toBe(
      "KEYRING_CORRUPT"
    );
    expect(
      errorCode(() =>
        decodeSigningKeyring(Buffer.from([0xc3, 0x28]))
      )
    ).toBe("KEYRING_CORRUPT");
  });

  it("rejects prototypes, accessors, and non-plain values", () => {
    const nullPrototype = Object.assign(Object.create(null), stored());
    expect(errorCode(() => parseSigningKeyringValue(nullPrototype))).toBe(
      "KEYRING_CORRUPT"
    );

    const accessor = stored();
    Object.defineProperty(accessor, "retiredKeyIds", {
      enumerable: true,
      get: () => []
    });
    expect(errorCode(() => parseSigningKeyringValue(accessor))).toBe(
      "KEYRING_CORRUPT"
    );
    expect(errorCode(() => parseSigningKeyringValue([]))).toBe(
      "KEYRING_CORRUPT"
    );
  });
});

describe("opaque signing secret", () => {
  it("keeps bytes non-enumerable and redacts string, JSON, and inspection", () => {
    const canary = secret(41);
    const encodedCanary = canary.toString("base64url");
    const key = new OpaqueSigningKey(KEY_A, canary);

    expect(Object.keys(key)).toEqual(["activeKeyId"]);
    expect(String(key)).toBe("[OpaqueSigningKey redacted]");
    expect(inspect(key)).toBe("[OpaqueSigningKey redacted]");
    expect(JSON.stringify(key)).toBe(
      JSON.stringify("[OpaqueSigningKey redacted]")
    );
    expect(inspect(key)).not.toContain(encodedCanary);
    expect(JSON.stringify(key)).not.toContain(encodedCanary);
    key.dispose();
  });

  it("uses a defensive temporary copy and wipes it after callback use", () => {
    const original = secret(19);
    const key = new OpaqueSigningKey(KEY_A, original);
    let observed: Uint8Array | undefined;
    key.withSecretBytes((temporary) => {
      observed = temporary;
      temporary[0] = 255;
      expect(original[0]).toBe(19);
    });
    expect(observed).toBeDefined();
    expect([...observed ?? []].every((value) => value === 0)).toBe(true);
    expect(
      key.withSecretBytes((temporary) => temporary[0])
    ).toBe(19);
    key.dispose();
  });

  it("zeroes its retained bytes on disposal and fails closed afterward", () => {
    const key = new OpaqueSigningKey(KEY_A, secret());
    key.dispose();
    key.dispose();
    expect(key.disposed).toBe(true);
    expect(errorCode(() => key.withSecretBytes(() => undefined))).toBe(
      "KEYRING_CORRUPT"
    );
  });
});
