import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync
} from "node:fs";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  FilesystemSigningKeyStorage,
  PosixPrivateFileSecurity,
  resolveSigningKeyLocation,
  type PrivateFileSecurity,
  type SigningKeyFilesystemHooks
} from "../../src/adapters/state/signing-key-filesystem.js";
import {
  SigningKeyLifecycle,
  type SigningKeyClock,
  type SigningKeyEntropy,
  type SigningKeyStorage,
  type SigningKeyStorageRead
} from "../../src/core/application/security/signing-key-lifecycle.js";
import {
  SIGNING_KEYRING_MAX_BYTES,
  SigningKeyLifecycleError
} from "../../src/core/security/signing-keyring.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function temporary(prefix: string): string {
  const root = createCanonicalTemporaryRoot(prefix);
  temporaryRoots.push(root);
  return root;
}

class TrustedTestSecurity implements PrivateFileSecurity {
  readonly capability = "owner_private" as const;
  directoryChecks = 0;
  fileChecks = 0;

  async assertPrivateDirectory(): Promise<void> {
    this.directoryChecks += 1;
  }

  async assertPrivateFile(): Promise<void> {
    this.fileChecks += 1;
  }
}

class DeterministicEntropy implements SigningKeyEntropy {
  #counter = 1;

  randomBytes(size: number): Uint8Array {
    const result = Buffer.alloc(size);
    for (let index = 0; index < size; index += 1) {
      result[index] = (this.#counter + index) % 256;
    }
    this.#counter += 37;
    return result;
  }
}

class IncrementingClock implements SigningKeyClock {
  #value = Date.parse("2026-07-31T12:00:00.000Z");

  now(): string {
    const result = new Date(this.#value).toISOString();
    this.#value += 1_000;
    return result;
  }
}

function lifecycleAt(
  stateHome: string,
  security: PrivateFileSecurity = new TrustedTestSecurity()
): {
  readonly storage: FilesystemSigningKeyStorage;
  readonly lifecycle: SigningKeyLifecycle;
} {
  const storage = new FilesystemSigningKeyStorage(
    { stateHome },
    security
  );
  return {
    storage,
    lifecycle: new SigningKeyLifecycle(
      storage,
      new DeterministicEntropy(),
      new IncrementingClock()
    )
  };
}

async function loadedSecret(
  lifecycle: SigningKeyLifecycle
): Promise<Buffer> {
  const result = await lifecycle.loadSigningKeyReadOnly();
  if (result.state !== "present") {
    throw new Error(`Expected present, received ${result.state}`);
  }
  try {
    return result.keyring.key.withSecretBytes((bytes) =>
      Buffer.from(bytes)
    );
  } finally {
    result.keyring.key.dispose();
  }
}

describe("trusted signing-key path and read-only operations", () => {
  it("derives one fixed installation-wide path from only the state authority", () => {
    const stateHome = temporary("atlas-signing-home-");
    const location = resolveSigningKeyLocation({ stateHome });

    expect(location.stateRoot).toBe(path.resolve(stateHome));
    expect(location.securityDirectory).toBe(
      path.join(path.resolve(stateHome), "security")
    );
    expect(location.keyringPath).toBe(
      path.join(
        path.resolve(stateHome),
        "security",
        "continuation-keyring-v1.json"
      )
    );
    expect(location.keyringPath).not.toContain(".atlas");
    expect(location.keyringPath).not.toContain("workspaces");
    expect(location.keyringPath).not.toContain("repository");
  });

  it("rejects relative state overrides", () => {
    expect(() =>
      resolveSigningKeyLocation({ stateHome: "relative/state" })
    ).toThrow("absolute filesystem path");
  });

  it("reports missing without creating a directory, lock, temp, or sidecar", async () => {
    const stateHome = temporary("atlas-signing-missing-");
    const { lifecycle } = lifecycleAt(stateHome);

    expect(await lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "missing",
      platformSecurity: "owner_private"
    });
    expect(await lifecycle.loadSigningKeyReadOnly()).toEqual({
      state: "missing",
      status: {
        state: "missing",
        platformSecurity: "owner_private"
      }
    });
    expect(readdirSync(stateHome)).toEqual([]);
  });

  it.runIf(process.platform === "win32")(
    "fails closed before writing when Windows ACL privacy is unproven",
    async () => {
      const stateHome = temporary("atlas-signing-windows-blocked-");
      const storage = new FilesystemSigningKeyStorage({ stateHome });
      const lifecycle = new SigningKeyLifecycle(
        storage,
        new DeterministicEntropy(),
        new IncrementingClock()
      );

      expect(await lifecycle.inspectSigningKeyStatus()).toEqual({
        state: "unsupported_platform_security",
        platformSecurity: "unsupported"
      });
      expect(await lifecycle.createSigningKey()).toEqual({
        state: "unsupported_platform_security"
      });
      expect(readdirSync(stateHome)).toEqual([]);
    }
  );

  it.runIf(
    process.platform !== "win32" &&
      typeof process.getuid === "function"
  )("proves real POSIX owner-only directory and file modes", async () => {
    const stateHome = temporary("atlas-signing-posix-private-");
    const storage = new FilesystemSigningKeyStorage(
      { stateHome },
      new PosixPrivateFileSecurity()
    );
    const lifecycle = new SigningKeyLifecycle(
      storage,
      new DeterministicEntropy(),
      new IncrementingClock()
    );

    expect((await lifecycle.createSigningKey()).state).toBe("created");
    expect(
      statSync(storage.location.stateRoot).mode & 0o777
    ).toBe(0o700);
    expect(
      statSync(storage.location.securityDirectory).mode & 0o777
    ).toBe(0o700);
    expect(
      statSync(storage.location.keyringPath).mode & 0o777
    ).toBe(0o600);
    chmodSync(storage.location.keyringPath, 0o644);
    expect(await lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "unsafe_permissions",
      platformSecurity: "owner_private"
    });
  });

  it("rejects linked security directories and nonregular key targets", async () => {
    const stateHome = temporary("atlas-signing-linked-home-");
    const linkedTarget = temporary("atlas-signing-linked-target-");
    symlinkSync(
      linkedTarget,
      path.join(stateHome, "security"),
      process.platform === "win32" ? "junction" : "dir"
    );
    const { lifecycle } = lifecycleAt(stateHome);

    expect(await lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "unsafe_path",
      platformSecurity: "owner_private"
    });
  });

  it("rejects symlink and hard-link key targets", async () => {
    const kinds =
      process.platform === "win32"
        ? (["hardlink"] as const)
        : (["symlink", "hardlink"] as const);
    for (const kind of kinds) {
      const stateHome = temporary(`atlas-signing-${kind}-`);
      const { storage, lifecycle } = lifecycleAt(stateHome);
      await storage.withWriterLock(async () => undefined);
      const sentinel = path.join(stateHome, `${kind}-sentinel`);
      writeFileSync(sentinel, "not-a-key", "utf8");
      if (kind === "symlink") {
        symlinkSync(sentinel, storage.location.keyringPath, "file");
      } else {
        linkSync(sentinel, storage.location.keyringPath);
      }
      expect(await lifecycle.inspectSigningKeyStatus()).toEqual({
        state: "unsafe_path",
        platformSecurity: "owner_private"
      });
    }
  });

  it("rejects oversized and corrupt files without repair", async () => {
    const stateHome = temporary("atlas-signing-corrupt-");
    const { storage, lifecycle } = lifecycleAt(stateHome);
    await storage.withWriterLock(async () => undefined);
    writeFileSync(
      storage.location.keyringPath,
      Buffer.alloc(SIGNING_KEYRING_MAX_BYTES + 1, 65)
    );
    expect(await lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "corrupt",
      platformSecurity: "owner_private"
    });
    const before = readFileSync(storage.location.keyringPath);
    expect(await lifecycle.createSigningKey()).toEqual({
      state: "corrupt"
    });
    expect(readFileSync(storage.location.keyringPath)).toEqual(before);
  });

  it("maps a proven permission rejection to non-secret unsafe status", async () => {
    const stateHome = temporary("atlas-signing-permissions-");
    const created = lifecycleAt(stateHome);
    expect((await created.lifecycle.createSigningKey()).state).toBe(
      "created"
    );
    const rejecting: PrivateFileSecurity = {
      capability: "owner_private",
      async assertPrivateDirectory(): Promise<void> {},
      async assertPrivateFile(): Promise<void> {
        throw new SigningKeyLifecycleError(
          "UNSAFE_KEYRING_PERMISSIONS"
        );
      }
    };
    const reader = lifecycleAt(stateHome, rejecting);
    expect(await reader.lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "unsafe_permissions",
      platformSecurity: "owner_private"
    });
  });

  it("detects a target identity swap during validation", async () => {
    const stateHome = temporary("atlas-signing-target-swap-");
    const created = lifecycleAt(stateHome);
    expect((await created.lifecycle.createSigningKey()).state).toBe(
      "created"
    );
    let swapped = false;
    const swappingSecurity: PrivateFileSecurity = {
      capability: "owner_private",
      async assertPrivateDirectory(): Promise<void> {},
      async assertPrivateFile(filePath): Promise<void> {
        if (!swapped && filePath.endsWith(".json")) {
          swapped = true;
          const oldPath = `${filePath}.old`;
          renameSync(filePath, oldPath);
          writeFileSync(filePath, "replacement", "utf8");
        }
      }
    };
    const reader = lifecycleAt(stateHome, swappingSecurity);
    expect(await reader.lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "unsafe_path",
      platformSecurity: "owner_private"
    });
  });

  it("detects a parent-directory swap during post-read validation", async () => {
    const stateHome = temporary("atlas-signing-parent-swap-");
    const created = lifecycleAt(stateHome);
    expect((await created.lifecycle.createSigningKey()).state).toBe(
      "created"
    );
    let securityChecks = 0;
    const swappingSecurity: PrivateFileSecurity = {
      capability: "owner_private",
      async assertPrivateDirectory(directory): Promise<void> {
        if (directory.endsWith(`${path.sep}security`)) {
          securityChecks += 1;
          if (securityChecks === 2) {
            renameSync(directory, `${directory}.old`);
            mkdirSync(directory);
          }
        }
      },
      async assertPrivateFile(): Promise<void> {}
    };
    const reader = lifecycleAt(stateHome, swappingSecurity);

    expect(await reader.lifecycle.inspectSigningKeyStatus()).toEqual({
      state: "unsafe_path",
      platformSecurity: "owner_private"
    });
  });
});

describe("explicit create and rotate", () => {
  it("creates exactly one isolated key and exposes only non-secret status", async () => {
    const stateHome = temporary("atlas-signing-create-");
    const { storage, lifecycle } = lifecycleAt(stateHome);
    const created = await lifecycle.createSigningKey();

    expect(created.state).toBe("created");
    const names = readdirSync(storage.location.securityDirectory);
    expect(names).toEqual(["continuation-keyring-v1.json"]);
    const status = await lifecycle.inspectSigningKeyStatus();
    expect(status.state).toBe("present");
    expect(JSON.stringify(status)).not.toContain("secret");
    expect(JSON.stringify(status)).not.toContain(
      (await loadedSecret(lifecycle)).toString("base64url")
    );
    expect(readdirSync(storage.location.securityDirectory)).toEqual(
      names
    );
  });

  it("serializes concurrent creators so exactly one creates", async () => {
    const stateHome = temporary("atlas-signing-concurrent-create-");
    const first = lifecycleAt(stateHome);
    const second = lifecycleAt(stateHome);

    const results = await Promise.all([
      first.lifecycle.createSigningKey(),
      second.lifecycle.createSigningKey()
    ]);
    expect(results.map((result) => result.state).sort()).toEqual([
      "already_exists",
      "created"
    ]);
    expect(
      readdirSync(first.storage.location.securityDirectory)
    ).toEqual(["continuation-keyring-v1.json"]);
  });

  it("cleans private temps after write/flush or install failure", async () => {
    for (const phase of [
      "afterTempSynced",
      "beforeInstall"
    ] as const) {
      const stateHome = temporary(`atlas-signing-${phase}-`);
      const hooks: SigningKeyFilesystemHooks = {
        [phase]: async (): Promise<void> => {
          throw new Error("injected");
        }
      };
      const storage = new FilesystemSigningKeyStorage(
        { stateHome },
        new TrustedTestSecurity(),
        hooks
      );
      const lifecycle = new SigningKeyLifecycle(
        storage,
        new DeterministicEntropy(),
        new IncrementingClock()
      );

      await expect(lifecycle.createSigningKey()).rejects.toMatchObject({
        code: "KEYRING_IO_FAILURE",
        message: "The signing keyring operation failed."
      });
      expect(readdirSync(storage.location.securityDirectory)).toEqual(
        []
      );
    }
  });

  it("honors the same lock across a separate exact-Node process", async () => {
    expect(process.version).toBe("v24.18.0");
    const stateHome = temporary("atlas-signing-cross-process-");
    const { storage, lifecycle } = lifecycleAt(stateHome);
    await storage.withWriterLock(async () => undefined);
    const fixture = fileURLToPath(
      new URL(
        "../fixtures/signing-key-lock-holder.mjs",
        import.meta.url
      )
    );
    const child = spawn(
      process.execPath,
      [fixture, storage.location.lockPath],
      {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    const exitPromise = once(child, "exit");
    if (child.stdout === null) {
      throw new Error("Expected child stdout.");
    }
    const [output] = (await once(child.stdout, "data")) as [Buffer];
    expect(output.toString("utf8")).toContain("ready");

    const result = await lifecycle.createSigningKey();
    const [exitCode] = (await exitPromise) as [
      number | null
    ];
    expect(exitCode).toBe(0);
    expect(result.state).toBe("created");
  });

  it("rotates only the expected key and leaves no old secret material", async () => {
    const stateHome = temporary("atlas-signing-rotate-");
    const { storage, lifecycle } = lifecycleAt(stateHome);
    const created = await lifecycle.createSigningKey();
    if (created.state !== "created") {
      throw new Error("Expected key creation.");
    }
    const oldSecret = await loadedSecret(lifecycle);
    const before = readFileSync(storage.location.keyringPath);

    expect(await lifecycle.rotateSigningKey(`ik_${"Z".repeat(32)}`)).toEqual(
      { state: "expected_key_id_mismatch" }
    );
    expect(readFileSync(storage.location.keyringPath)).toEqual(before);

    const rotated = await lifecycle.rotateSigningKey(
      created.metadata.activeKeyId
    );
    expect(rotated.state).toBe("rotated");
    if (rotated.state !== "rotated") return;
    expect(rotated.metadata.retiredKeyIds).toEqual([
      created.metadata.activeKeyId
    ]);
    expect(rotated.metadata.activeKeyId).not.toBe(
      created.metadata.activeKeyId
    );
    expect(readFileSync(storage.location.keyringPath).toString("utf8")).not
      .toContain(oldSecret.toString("base64url"));
    expect(await loadedSecret(lifecycle)).not.toEqual(oldSecret);
    oldSecret.fill(0);
  });

  it("deduplicates and caps retired key IDs at four", async () => {
    const stateHome = temporary("atlas-signing-tombstones-");
    const { lifecycle } = lifecycleAt(stateHome);
    const created = await lifecycle.createSigningKey();
    if (created.state !== "created") {
      throw new Error("Expected key creation.");
    }
    let activeKeyId = created.metadata.activeKeyId;
    let finalRetiredKeyIds: readonly string[] = [];
    for (let count = 0; count < 6; count += 1) {
      const rotated = await lifecycle.rotateSigningKey(activeKeyId);
      if (rotated.state !== "rotated") {
        throw new Error(`Unexpected rotate state ${rotated.state}`);
      }
      activeKeyId = rotated.metadata.activeKeyId;
      expect(rotated.metadata.retiredKeyIds.length).toBeLessThanOrEqual(
        4
      );
      expect(
        new Set(rotated.metadata.retiredKeyIds).size
      ).toBe(rotated.metadata.retiredKeyIds.length);
      finalRetiredKeyIds = rotated.metadata.retiredKeyIds;
    }
    expect(finalRetiredKeyIds).toHaveLength(4);
  });

  it("cleans the temp and leaves the old valid keyring when replacement is interrupted", async () => {
    const stateHome = temporary("atlas-signing-interrupted-");
    const original = lifecycleAt(stateHome);
    const created = await original.lifecycle.createSigningKey();
    if (created.state !== "created") {
      throw new Error("Expected key creation.");
    }
    const before = readFileSync(original.storage.location.keyringPath);
    const failingStorage = new FilesystemSigningKeyStorage(
      { stateHome },
      new TrustedTestSecurity(),
      {
        async beforeReplace(): Promise<void> {
          throw new Error("injected");
        }
      }
    );
    const lifecycle = new SigningKeyLifecycle(
      failingStorage,
      new DeterministicEntropy(),
      new IncrementingClock()
    );

    await expect(
      lifecycle.rotateSigningKey(created.metadata.activeKeyId)
    ).rejects.toMatchObject({
      code: "KEYRING_IO_FAILURE",
      message: "The signing keyring operation failed."
    });
    expect(readFileSync(original.storage.location.keyringPath)).toEqual(
      before
    );
    expect(
      readdirSync(original.storage.location.securityDirectory)
    ).toEqual(["continuation-keyring-v1.json"]);
    expect(
      (await original.lifecycle.inspectSigningKeyStatus()).state
    ).toBe("present");
  });

  it("does not touch SQLite or repository-local state", async () => {
    const container = temporary("atlas-signing-no-sqlite-");
    const stateHome = path.join(container, "application-state");
    mkdirSync(stateHome, { recursive: false });
    const repository = path.join(container, "repository");
    mkdirSync(repository, { recursive: false });
    const repositoryAtlas = path.join(repository, ".atlas");
    mkdirSync(repositoryAtlas, { recursive: false });
    const sentinel = path.join(repositoryAtlas, "atlas.sqlite");
    writeFileSync(sentinel, "sentinel", "utf8");
    const { lifecycle } = lifecycleAt(stateHome);

    expect((await lifecycle.createSigningKey()).state).toBe("created");
    expect(readFileSync(sentinel, "utf8")).toBe("sentinel");
    expect(
      readdirSync(stateHome, { recursive: true }).some((entry) =>
        String(entry).endsWith(".sqlite")
      )
    ).toBe(false);
  });
});

describe("application orchestration failure quarantine", () => {
  it("does not include key bytes or state content in errors", async () => {
    const canary = Buffer.alloc(32, 91).toString("base64url");
    const storage: SigningKeyStorage = {
      platformSecurity: "owner_private",
      async readReadOnly(): Promise<SigningKeyStorageRead> {
        return {
          state: "present",
          bytes: Buffer.from(`{\"secret\":\"${canary}\"}`, "utf8")
        };
      },
      async withWriterLock<T>(
        operation: () => Promise<T>
      ): Promise<T> {
        return operation();
      },
      async installExclusive(): Promise<"installed"> {
        return "installed";
      },
      async replaceAtomically(): Promise<void> {}
    };
    const lifecycle = new SigningKeyLifecycle(
      storage,
      new DeterministicEntropy(),
      new IncrementingClock()
    );
    const result = await lifecycle.inspectSigningKeyStatus();

    expect(result.state).toBe("corrupt");
    expect(JSON.stringify(result)).not.toContain(canary);
    try {
      throw new SigningKeyLifecycleError("KEYRING_CORRUPT");
    } catch (error) {
      expect(String(error)).not.toContain(canary);
    }
  });
});
