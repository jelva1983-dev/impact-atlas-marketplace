import { Buffer } from "node:buffer";
import {
  randomBytes as operatingSystemRandomBytes,
  randomUUID
} from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
  type FileHandle
} from "node:fs/promises";
import path from "node:path";

import {
  SIGNING_KEYRING_MAX_BYTES,
  SigningKeyLifecycleError
} from "../../core/security/signing-keyring.js";
import {
  SigningKeyLifecycle,
  type SigningKeyClock,
  type SigningKeyEntropy,
  type SigningKeyPlatformSecurity,
  type SigningKeyStorage,
  type SigningKeyStorageRead
} from "../../core/application/security/signing-key-lifecycle.js";
import {
  defaultAtlasStateRoot,
  type AtlasStateLocationOptions
} from "../sqlite/atlas-state-location.js";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const SECURITY_DIRECTORY_NAME = "security";
const KEYRING_FILE_NAME = "continuation-keyring-v1.json";
const LOCK_FILE_NAME = ".continuation-keyring-v1.lock";
const LOCK_WAIT_MS = 3_000;
const LOCK_RETRY_MS = 10;

type BigStats = BigIntStats;

export interface SigningKeyLocation {
  readonly stateRoot: string;
  readonly securityDirectory: string;
  readonly keyringPath: string;
  readonly lockPath: string;
}

export interface PrivateFileSecurity {
  readonly capability: SigningKeyPlatformSecurity;
  assertPrivateDirectory(directory: string): Promise<void>;
  assertPrivateFile(filePath: string): Promise<void>;
}

export interface SigningKeyFilesystemHooks {
  afterTempSynced?(temporaryPath: string): void | Promise<void>;
  beforeInstall?(
    temporaryPath: string,
    keyringPath: string
  ): void | Promise<void>;
  beforeReplace?(
    temporaryPath: string,
    keyringPath: string
  ): void | Promise<void>;
}

function unsafePath(): never {
  throw new SigningKeyLifecycleError("UNSAFE_KEYRING_PATH");
}

function unsafePermissions(): never {
  throw new SigningKeyLifecycleError("UNSAFE_KEYRING_PERMISSIONS");
}

function ioFailure(): never {
  throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
}

function unsupported(): never {
  throw new SigningKeyLifecycleError(
    "UNSUPPORTED_PLATFORM_SECURITY"
  );
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}

function isExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "EEXIST"
  );
}

function samePath(
  left: string,
  right: string,
  platform: NodeJS.Platform
): boolean {
  return platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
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

function identity(metadata: BigStats): string {
  return [
    metadata.dev,
    metadata.ino,
    metadata.mode,
    metadata.nlink,
    metadata.size,
    metadata.mtimeNs,
    metadata.ctimeNs
  ].join(":");
}

function objectIdentity(metadata: BigStats): string {
  return `${metadata.dev}:${metadata.ino}`;
}

async function metadata(
  target: string,
  expectedKind: "directory" | "file"
): Promise<BigStats> {
  let result: BigStats;
  try {
    result = await lstat(target, { bigint: true });
  } catch (error) {
    if (isMissing(error)) unsafePath();
    ioFailure();
  }
  if (
    result.isSymbolicLink() ||
    (expectedKind === "directory"
      ? !result.isDirectory()
      : !result.isFile())
  ) {
    unsafePath();
  }
  if (expectedKind === "file" && result.nlink !== 1n) {
    unsafePath();
  }
  return result;
}

async function canonicalContained(
  stateRoot: string,
  target: string,
  platform: NodeJS.Platform
): Promise<void> {
  let canonicalRoot: string;
  let canonicalTarget: string;
  try {
    canonicalRoot = await realpath(stateRoot);
    canonicalTarget = await realpath(target);
  } catch {
    unsafePath();
  }
  if (
    !samePath(canonicalRoot, path.resolve(stateRoot), platform) ||
    !samePath(canonicalTarget, path.resolve(target), platform) ||
    !isWithin(canonicalRoot, canonicalTarget)
  ) {
    unsafePath();
  }
}

export function resolveSigningKeyLocation(
  options: AtlasStateLocationOptions = {}
): SigningKeyLocation {
  const stateRoot = defaultAtlasStateRoot(options);
  const securityDirectory = path.join(
    stateRoot,
    SECURITY_DIRECTORY_NAME
  );
  const keyringPath = path.join(securityDirectory, KEYRING_FILE_NAME);
  if (
    !path.isAbsolute(stateRoot) ||
    !isWithin(stateRoot, securityDirectory) ||
    !isWithin(stateRoot, keyringPath)
  ) {
    unsafePath();
  }
  return Object.freeze({
    stateRoot,
    securityDirectory,
    keyringPath,
    lockPath: path.join(securityDirectory, LOCK_FILE_NAME)
  });
}

class UnsupportedPrivateFileSecurity implements PrivateFileSecurity {
  readonly capability = "unsupported" as const;

  async assertPrivateDirectory(): Promise<void> {
    unsupported();
  }

  async assertPrivateFile(): Promise<void> {
    unsupported();
  }
}

export class PosixPrivateFileSecurity implements PrivateFileSecurity {
  readonly capability = "owner_private" as const;

  async assertPrivateDirectory(directory: string): Promise<void> {
    const result = await metadata(directory, "directory");
    if (
      typeof process.getuid !== "function" ||
      result.uid !== BigInt(process.getuid()) ||
      (result.mode & 0o777n) !== BigInt(PRIVATE_DIRECTORY_MODE)
    ) {
      unsafePermissions();
    }
  }

  async assertPrivateFile(filePath: string): Promise<void> {
    const result = await metadata(filePath, "file");
    if (
      typeof process.getuid !== "function" ||
      result.uid !== BigInt(process.getuid()) ||
      (result.mode & 0o777n) !== BigInt(PRIVATE_FILE_MODE)
    ) {
      unsafePermissions();
    }
  }
}

export function defaultPrivateFileSecurity(
  platform: NodeJS.Platform = process.platform
): PrivateFileSecurity {
  return platform === "win32"
    ? new UnsupportedPrivateFileSecurity()
    : new PosixPrivateFileSecurity();
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export class FilesystemSigningKeyStorage implements SigningKeyStorage {
  readonly #location: SigningKeyLocation;
  readonly #security: PrivateFileSecurity;
  readonly #platform: NodeJS.Platform;
  readonly #hooks: SigningKeyFilesystemHooks;

  constructor(
    options: AtlasStateLocationOptions = {},
    security: PrivateFileSecurity = defaultPrivateFileSecurity(
      options.platform
    ),
    hooks: SigningKeyFilesystemHooks = {}
  ) {
    this.#location = resolveSigningKeyLocation(options);
    this.#security = security;
    this.#platform = options.platform ?? process.platform;
    this.#hooks = hooks;
  }

  get platformSecurity(): SigningKeyPlatformSecurity {
    return this.#security.capability;
  }

  get location(): SigningKeyLocation {
    return this.#location;
  }

  async #validateDirectory(
    directory: string,
    expectedIdentity?: string
  ): Promise<string> {
    const result = await metadata(directory, "directory");
    if (
      expectedIdentity !== undefined &&
      objectIdentity(result) !== expectedIdentity
    ) {
      unsafePath();
    }
    await canonicalContained(
      this.#location.stateRoot,
      directory,
      this.#platform
    );
    await this.#security.assertPrivateDirectory(directory);
    const after = await metadata(directory, "directory");
    if (objectIdentity(result) !== objectIdentity(after)) unsafePath();
    return objectIdentity(after);
  }

  async #validateParents(): Promise<{
    readonly stateRootIdentity: string;
    readonly securityDirectoryIdentity: string;
  }> {
    const stateRootIdentity = await this.#validateDirectory(
      this.#location.stateRoot
    );
    const securityDirectoryIdentity = await this.#validateDirectory(
      this.#location.securityDirectory
    );
    return { stateRootIdentity, securityDirectoryIdentity };
  }

  async #validateFile(
    filePath: string,
    expectedIdentity?: string
  ): Promise<string> {
    const result = await metadata(filePath, "file");
    if (
      expectedIdentity !== undefined &&
      identity(result) !== expectedIdentity
    ) {
      unsafePath();
    }
    if (result.size > BigInt(SIGNING_KEYRING_MAX_BYTES)) {
      throw new SigningKeyLifecycleError("KEYRING_CORRUPT");
    }
    await canonicalContained(
      this.#location.stateRoot,
      filePath,
      this.#platform
    );
    await this.#security.assertPrivateFile(filePath);
    const after = await metadata(filePath, "file");
    if (identity(result) !== identity(after)) unsafePath();
    return identity(after);
  }

  async readReadOnly(): Promise<SigningKeyStorageRead> {
    if (this.platformSecurity === "unsupported") unsupported();
    try {
      await lstat(this.#location.stateRoot, { bigint: true });
    } catch (error) {
      if (isMissing(error)) return { state: "missing" };
      ioFailure();
    }
    const stateRootIdentity = await this.#validateDirectory(
      this.#location.stateRoot
    );
    try {
      await lstat(this.#location.securityDirectory, { bigint: true });
    } catch (error) {
      if (isMissing(error)) {
        await this.#validateDirectory(
          this.#location.stateRoot,
          stateRootIdentity
        );
        return { state: "missing" };
      }
      ioFailure();
    }
    const securityDirectoryIdentity = await this.#validateDirectory(
      this.#location.securityDirectory
    );
    let before: BigStats;
    try {
      before = await lstat(this.#location.keyringPath, { bigint: true });
    } catch (error) {
      if (isMissing(error)) {
        await this.#validateDirectory(
          this.#location.stateRoot,
          stateRootIdentity
        );
        await this.#validateDirectory(
          this.#location.securityDirectory,
          securityDirectoryIdentity
        );
        return { state: "missing" };
      }
      ioFailure();
    }
    if (
      before.isSymbolicLink() ||
      !before.isFile() ||
      before.nlink !== 1n
    ) {
      unsafePath();
    }
    if (
      before.size <= 0n ||
      before.size > BigInt(SIGNING_KEYRING_MAX_BYTES)
    ) {
      throw new SigningKeyLifecycleError("KEYRING_CORRUPT");
    }
    const fileIdentity = await this.#validateFile(
      this.#location.keyringPath,
      identity(before)
    );

    let handle: FileHandle | undefined;
    let bytes: Buffer | undefined;
    try {
      handle = await open(
        this.#location.keyringPath,
        constants.O_RDONLY
      );
      const opened = await handle.stat({ bigint: true });
      if (
        identity(opened) !== fileIdentity ||
        !opened.isFile() ||
        opened.nlink !== 1n
      ) {
        unsafePath();
      }
      bytes = await handle.readFile();
      if (
        bytes.byteLength === 0 ||
        bytes.byteLength > SIGNING_KEYRING_MAX_BYTES
      ) {
        throw new SigningKeyLifecycleError("KEYRING_CORRUPT");
      }
      const afterOpen = await handle.stat({ bigint: true });
      if (identity(opened) !== identity(afterOpen)) unsafePath();
    } catch (error) {
      bytes?.fill(0);
      if (error instanceof SigningKeyLifecycleError) throw error;
      unsafePath();
    } finally {
      await handle?.close().catch(() => undefined);
    }

    try {
      await this.#validateDirectory(
        this.#location.stateRoot,
        stateRootIdentity
      );
      await this.#validateDirectory(
        this.#location.securityDirectory,
        securityDirectoryIdentity
      );
      await this.#validateFile(this.#location.keyringPath, fileIdentity);
    } catch (error) {
      bytes?.fill(0);
      throw error;
    }
    if (bytes === undefined) ioFailure();
    return { state: "present", bytes };
  }

  async #prepareWriterDirectories(): Promise<void> {
    if (this.platformSecurity === "unsupported") unsupported();
    try {
      await mkdir(this.#location.stateRoot, {
        recursive: true,
        mode: PRIVATE_DIRECTORY_MODE
      });
      await this.#validateDirectory(this.#location.stateRoot);
      try {
        await mkdir(this.#location.securityDirectory, {
          recursive: false,
          mode: PRIVATE_DIRECTORY_MODE
        });
      } catch (error) {
        if (!isExists(error)) throw error;
      }
      await this.#validateParents();
    } catch (error) {
      if (error instanceof SigningKeyLifecycleError) throw error;
      ioFailure();
    }
  }

  async withWriterLock<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    await this.#prepareWriterDirectories();
    const startedAt = Date.now();
    let handle: FileHandle | undefined;
    while (handle === undefined) {
      try {
        handle = await open(
          this.#location.lockPath,
          constants.O_CREAT |
            constants.O_EXCL |
            constants.O_WRONLY,
          PRIVATE_FILE_MODE
        );
      } catch (error) {
        if (
          isExists(error) &&
          Date.now() - startedAt < LOCK_WAIT_MS
        ) {
          await delay(LOCK_RETRY_MS);
          continue;
        }
        if (isExists(error)) {
          throw new SigningKeyLifecycleError("KEYRING_BUSY");
        }
        unsafePath();
      }
    }

    let lockIdentity: string | undefined;
    try {
      await handle.sync();
      const lockMetadata = await metadata(
        this.#location.lockPath,
        "file"
      );
      lockIdentity = objectIdentity(lockMetadata);
      await this.#security.assertPrivateFile(this.#location.lockPath);
      return await operation();
    } finally {
      await handle.close().catch(() => undefined);
      if (lockIdentity !== undefined) {
        try {
          const current = await metadata(
            this.#location.lockPath,
            "file"
          );
          if (objectIdentity(current) !== lockIdentity) unsafePath();
          await unlink(this.#location.lockPath);
        } catch (error) {
          if (isMissing(error)) unsafePath();
          if (error instanceof SigningKeyLifecycleError) throw error;
          ioFailure();
        }
      }
    }
  }

  async #writePrivateTemp(bytes: Uint8Array): Promise<{
    readonly path: string;
    readonly objectIdentity: string;
  }> {
    const parents = await this.#validateParents();
    const suffix = randomUUID().replaceAll("-", "");
    const temporaryPath = path.join(
      this.#location.securityDirectory,
      `.continuation-keyring-v1.${suffix}.tmp`
    );
    let handle: FileHandle | undefined;
    try {
      handle = await open(
        temporaryPath,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY,
        PRIVATE_FILE_MODE
      );
      await handle.writeFile(bytes);
      await handle.sync();
      try {
        await this.#hooks.afterTempSynced?.(temporaryPath);
      } catch {
        throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
      }
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        opened.size !== BigInt(bytes.byteLength)
      ) {
        unsafePath();
      }
      await this.#security.assertPrivateFile(temporaryPath);
      await this.#validateDirectory(
        this.#location.stateRoot,
        parents.stateRootIdentity
      );
      await this.#validateDirectory(
        this.#location.securityDirectory,
        parents.securityDirectoryIdentity
      );
      return {
        path: temporaryPath,
        objectIdentity: objectIdentity(opened)
      };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      handle = undefined;
      await unlink(temporaryPath).catch(() => undefined);
      if (error instanceof SigningKeyLifecycleError) throw error;
      throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #cleanupTemp(
    temporaryPath: string,
    expectedObjectIdentity: string
  ): Promise<void> {
    try {
      const current = await lstat(temporaryPath, { bigint: true });
      if (
        current.isSymbolicLink() ||
        !current.isFile() ||
        objectIdentity(current) !== expectedObjectIdentity
      ) {
        unsafePath();
      }
      await unlink(temporaryPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async #flushDirectory(): Promise<void> {
    if (this.#platform === "win32") return;
    let directory: FileHandle | undefined;
    try {
      directory = await open(
        this.#location.securityDirectory,
        constants.O_RDONLY
      );
      await directory.sync();
    } catch {
      ioFailure();
    } finally {
      await directory?.close().catch(() => undefined);
    }
  }

  async installExclusive(
    bytes: Uint8Array
  ): Promise<"installed" | "exists"> {
    if (this.platformSecurity === "unsupported") unsupported();
    const temporary = await this.#writePrivateTemp(bytes);
    let temporaryRemoved = false;
    try {
      try {
        await this.#hooks.beforeInstall?.(
          temporary.path,
          this.#location.keyringPath
        );
      } catch {
        throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
      }
      try {
        await link(temporary.path, this.#location.keyringPath);
      } catch (error) {
        if (isExists(error)) return "exists";
        unsafePath();
      }
      const temporaryAfterLink = await lstat(temporary.path, {
        bigint: true
      });
      const installedTarget = await lstat(
        this.#location.keyringPath,
        { bigint: true }
      );
      if (
        temporaryAfterLink.isSymbolicLink() ||
        installedTarget.isSymbolicLink() ||
        !temporaryAfterLink.isFile() ||
        !installedTarget.isFile() ||
        objectIdentity(temporaryAfterLink) !==
          objectIdentity(installedTarget) ||
        temporaryAfterLink.nlink !== 2n ||
        installedTarget.nlink !== 2n
      ) {
        unsafePath();
      }
      await unlink(temporary.path);
      temporaryRemoved = true;
      await this.#flushDirectory();
      await this.#validateFile(this.#location.keyringPath);
      return "installed";
    } finally {
      if (!temporaryRemoved) {
        await this.#cleanupTemp(
          temporary.path,
          temporary.objectIdentity
        ).catch(() => undefined);
      }
    }
  }

  async replaceAtomically(bytes: Uint8Array): Promise<void> {
    if (this.platformSecurity === "unsupported") unsupported();
    const parents = await this.#validateParents();
    const originalIdentity = await this.#validateFile(
      this.#location.keyringPath
    );
    const temporary = await this.#writePrivateTemp(bytes);
    let replaced = false;
    try {
      await this.#validateDirectory(
        this.#location.stateRoot,
        parents.stateRootIdentity
      );
      await this.#validateDirectory(
        this.#location.securityDirectory,
        parents.securityDirectoryIdentity
      );
      await this.#validateFile(
        this.#location.keyringPath,
        originalIdentity
      );
      try {
        await this.#hooks.beforeReplace?.(
          temporary.path,
          this.#location.keyringPath
        );
      } catch {
        throw new SigningKeyLifecycleError("KEYRING_IO_FAILURE");
      }
      await rename(temporary.path, this.#location.keyringPath);
      replaced = true;
      await this.#flushDirectory();
      await this.#validateFile(this.#location.keyringPath);
    } catch (error) {
      if (error instanceof SigningKeyLifecycleError) throw error;
      unsafePath();
    } finally {
      if (!replaced) {
        await this.#cleanupTemp(
          temporary.path,
          temporary.objectIdentity
        ).catch(() => undefined);
      }
    }
  }
}

const nodeSigningKeyEntropy: SigningKeyEntropy = Object.freeze({
  randomBytes(size: number): Uint8Array {
    return operatingSystemRandomBytes(size);
  }
});

const systemSigningKeyClock: SigningKeyClock = Object.freeze({
  now(): string {
    return new Date().toISOString();
  }
});

export function createFilesystemSigningKeyLifecycle(
  options: AtlasStateLocationOptions = {},
  security: PrivateFileSecurity = defaultPrivateFileSecurity(
    options.platform
  )
): SigningKeyLifecycle {
  return new SigningKeyLifecycle(
    new FilesystemSigningKeyStorage(options, security),
    nodeSigningKeyEntropy,
    systemSigningKeyClock
  );
}
