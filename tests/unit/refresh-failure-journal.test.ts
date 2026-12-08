import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BoundedRefreshFailureJournal,
  REFRESH_FAILURE_JOURNAL_BOUNDS,
  REFRESH_FAILURE_JOURNAL_STRING_FIELD_INVENTORY
} from "../../src/adapters/mcp/refresh-failure-journal.js";
import {
  AtlasMcpError,
  normalizeAtlasRefreshError
} from "../../src/adapters/mcp/mcp-errors.js";
import { AtlasMcpService } from
  "../../src/adapters/mcp/atlas-mcp-service.js";
import { RefreshProvenanceTracker } from
  "../../src/adapters/mcp/refresh-provenance.js";
import { atlasToolNames } from
  "../../src/adapters/mcp/tool-contracts.js";
import { SqliteAtlasStore } from
  "../../src/adapters/sqlite/sqlite-atlas-store.js";
import {
  AtlasEngine,
  normalizedSemanticManifest
} from "../../src/core/index.js";
import type {
  RefreshDiagnosticPhase,
  RefreshFailureObserver,
  RefreshFailureStateUpdate
} from "../../src/core/application/refresh-failure-observer.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = createCanonicalTemporaryRoot(prefix);
  temporaryDirectories.push(directory);
  return directory;
}

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function repository(files: Readonly<Record<string, string>>): string {
  const root = temporaryDirectory("impact-atlas-refresh-journal-repo-");
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

function observerFor(
  name: string,
  prohibitedRoots: readonly string[] = []
): {
  readonly observer: BoundedRefreshFailureJournal;
  readonly journalPath: string;
} {
  const directory = temporaryDirectory("impact-atlas-refresh-journal-");
  const journalPath = path.join(directory, `${name}.json`);
  return {
    observer: new BoundedRefreshFailureJournal({
      journalPath,
      prohibitedRoots
    }),
    journalPath
  };
}

function begin(observer: BoundedRefreshFailureJournal): void {
  observer.begin({
    operation: "atlas_refresh",
    operationKind: "full",
    projectId: `project:${"1".repeat(24)}`,
    worktreeId: `worktree:${"2".repeat(24)}`,
    overlayId: `overlay:${"3".repeat(24)}`,
    profileId: "node:test"
  });
  observer.enter("generation_serialization");
}

function record(journalPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(journalPath, "utf8")) as
    Record<string, unknown>;
}

function refreshContext() {
  return {
    failureStage: "index_and_publish" as const,
    canonicalRoot: "C:\\fixture\\repo",
    projectId: "project:fixture",
    worktreeId: "worktree:fixture",
    revision: "a".repeat(40),
    overlayId: "overlay:fixture",
    profiles: ["node:test"],
    mode: "full" as const
  };
}

afterEach(() => {
  vi.useRealTimers();
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("bounded refresh failure journal", () => {
  it("retains exact publication provenance when a later stage fails", () => {
    const tracker = new RefreshProvenanceTracker("full");
    tracker.requested({
      projectId: "project:fixture",
      worktreeId: "worktree:fixture",
      overlayId: "overlay:fixture",
      profiles: ["node:test"]
    });
    tracker.candidate("snapshot:candidate");
    tracker.published("snapshot:published");

    expect(tracker.failure(
      "post_publish_revalidation",
      "INTERNAL_ERROR",
      "snapshot:published"
    )).toMatchObject({
      terminalState: "failed",
      candidateGenerationId: "snapshot:published",
      publishedSnapshotId: "snapshot:published",
      currentPointerResult: "published_snapshot_current",
      anotherPublisherWon: false,
      superseded: false,
      failureStage: "post_publish_revalidation"
    });
    expect(tracker.failure(
      "bound_receipt",
      "INTERNAL_ERROR",
      "snapshot:other"
    )).toMatchObject({
      publishedSnapshotId: "snapshot:published",
      currentPointerResult: "published_snapshot_superseded",
      anotherPublisherWon: true,
      superseded: true
    });
  });

  it("reports a published current snapshot when post-publication revalidation fails", async () => {
    const root = repository({
      "src/index.ts": "export const postPublicationFixture = true;\n"
    });
    const stateHome = temporaryDirectory(
      "impact-atlas-post-publication-state-"
    );
    class PostPublicationFailureObserver implements RefreshFailureObserver {
      begin(): void {}
      enter(phase: RefreshDiagnosticPhase): void {
        if (phase === "post_publish_identity_validation") {
          throw new Error("injected post-publication failure");
        }
      }
      complete(): void {}
      update(): void {}
      markFailedPhase(): void {}
      captureFailure(): boolean { return true; }
    }
    const service = new AtlasMcpService({
      authorizedRoots: [root],
      stateLocation: { stateHome },
      refreshFailureObserverFactory: () =>
        new PostPublicationFailureObserver()
    });
    let thrown: AtlasMcpError | undefined;
    try {
      await service.refresh({
        root,
        profiles: ["node:test"],
        mode: "full"
      });
    } catch (error) {
      if (error instanceof AtlasMcpError) thrown = error;
    } finally {
      service.close();
    }

    const provenance = thrown?.atlasError.details?.refreshProvenance as
      Record<string, unknown> | undefined;
    expect(thrown).toBeInstanceOf(AtlasMcpError);
    expect(provenance).toMatchObject({
      terminalState: "failed",
      failureStage: "post_publish_revalidation",
      currentPointerResult: "published_snapshot_current",
      anotherPublisherWon: false,
      superseded: false
    });
    expect(provenance?.publishedSnapshotId).toBe(
      provenance?.candidateGenerationId
    );
    expect(provenance?.publishedSnapshotId).not.toBe("NONE");
  });

  it("retains publication provenance when the daemon fails after commit but before return", async () => {
    const root = repository({
      "src/index.ts": "export const committedPublicationFixture = true;\n"
    });
    const stateHome = temporaryDirectory(
      "impact-atlas-committed-publication-state-"
    );
    class CommittedPublicationFailureObserver implements RefreshFailureObserver {
      begin(): void {}
      enter(): void {}
      complete(
        phase: RefreshDiagnosticPhase,
        update?: RefreshFailureStateUpdate
      ): void {
        if (
          phase === "sqlite_transaction_commit" &&
          update?.publishState === "committed"
        ) {
          throw new Error("injected failure after committed publication");
        }
      }
      update(): void {}
      markFailedPhase(): void {}
      captureFailure(): boolean { return true; }
    }
    const service = new AtlasMcpService({
      authorizedRoots: [root],
      stateLocation: { stateHome },
      refreshFailureObserverFactory: () =>
        new CommittedPublicationFailureObserver()
    });
    let thrown: AtlasMcpError | undefined;
    try {
      await service.refresh({
        root,
        profiles: ["node:test"],
        mode: "full"
      });
    } catch (error) {
      if (error instanceof AtlasMcpError) thrown = error;
    } finally {
      service.close();
    }

    const provenance = thrown?.atlasError.details?.refreshProvenance as
      Record<string, unknown> | undefined;
    expect(thrown).toBeInstanceOf(AtlasMcpError);
    expect(provenance).toMatchObject({
      terminalState: "failed",
      failureStage: "index_and_publish",
      currentPointerResult: "published_snapshot_current",
      anotherPublisherWon: false,
      superseded: false
    });
    expect(provenance?.publishedSnapshotId).toBe(
      provenance?.candidateGenerationId
    );
    expect(provenance?.publishedSnapshotId).not.toBe("NONE");
  });

  it("preserves useful structural diagnosis for an ordinary coded Error", () => {
    const { observer, journalPath } = observerFor("ordinary");
    begin(observer);
    const error = new Error("ordinary serialization failure") as Error & {
      code?: string;
    };
    error.code = "ERR_REFRESH_SERIALIZATION";
    expect(observer.captureFailure(error)).toBe(true);
    const saved = record(journalPath);
    expect(saved.exceptionName).toBe("Error");
    expect(saved.messageCategory).toBe("coded_failure");
    expect(saved.nodeErrorCode).toBe("ERR_REFRESH_SERIALIZATION");
    expect(saved.safeExceptionMessage).toBe(
      "Failure exposed a stable structural error code."
    );
    expect(saved.safeStack).not.toContain("ordinary serialization failure");
    expect(saved.failedPhase).toBe("generation_serialization");
  });

  it("preserves a bounded nested cause chain", () => {
    const { observer, journalPath } = observerFor("cause");
    begin(observer);
    const error = new Error("outer", {
      cause: new TypeError("inner", { cause: new RangeError("root") })
    });
    observer.captureFailure(error);
    const causes = record(journalPath).causeChain as
      readonly Record<string, unknown>[];
    expect(causes.map((item) => item.exceptionName)).toEqual([
      "TypeError",
      "RangeError"
    ]);
  });

  it("bounds circular causes without recursive serialization", () => {
    const { observer, journalPath } = observerFor("circular");
    begin(observer);
    const error = new Error("circular") as Error & { cause?: unknown };
    error.cause = error;
    observer.captureFailure(error);
    expect(JSON.stringify(record(journalPath))).toContain("CircularCause");
  });

  it("bounds AggregateError children", () => {
    const { observer, journalPath } = observerFor("aggregate");
    begin(observer);
    observer.captureFailure(new AggregateError(
      Array.from({ length: 20 }, (_, index) => new Error(`child-${index}`)),
      "aggregate"
    ));
    const aggregate = record(journalPath).aggregateErrors as readonly unknown[];
    expect(aggregate).toHaveLength(
      REFRESH_FAILURE_JOURNAL_BOUNDS.maxAggregateErrors
    );
  });

  it("classifies non-Error values without serializing object payloads", () => {
    const { observer, journalPath } = observerFor("non-error");
    begin(observer);
    observer.captureFailure({ secret: "must-not-appear" });
    const text = readFileSync(journalPath, "utf8");
    expect(text).toContain("NonErrorThrown<object>");
    expect(text).not.toContain("must-not-appear");
  });

  it("preserves available Node and SQLite-style codes", () => {
    const { observer, journalPath } = observerFor("sqlite");
    begin(observer);
    const error = new Error("constraint failed") as Error & {
      code?: string;
      sqliteCode?: number;
      sqliteExtendedCode?: number;
    };
    error.name = "SqliteError";
    error.code = "ERR_SQLITE_ERROR";
    error.sqliteCode = 19;
    error.sqliteExtendedCode = 2067;
    observer.captureFailure(error);
    const saved = record(journalPath);
    expect(saved.nodeErrorCode).toBe("ERR_SQLITE_ERROR");
    expect(saved.sqliteCode).toBe(19);
    expect(saved.sqliteExtendedCode).toBe(2067);
  });

  it("never persists raw SQL embedded in exception.message", () => {
    const { observer, journalPath } = observerFor("raw-sql");
    begin(observer);
    const sql = "SELECT private_email FROM secret_users WHERE token = 'sql-canary'";
    observer.captureFailure(new Error(`query failed: ${sql}`));
    const saved = record(journalPath);
    const text = readFileSync(journalPath, "utf8");
    expect(saved.messageCategory).toBe("database_or_query_failure");
    expect(saved.safeExceptionMessage).toBe("Database or query processing failed.");
    expect(text).not.toContain("private_email");
    expect(text).not.toContain("secret_users");
    expect(text).not.toContain("sql-canary");
  });

  it("never persists raw JavaScript or TypeScript source in exception.message", () => {
    const { observer, journalPath } = observerFor("raw-source");
    begin(observer);
    const source =
      "export const sourceCanary: string = process.env.PRIVATE_SOURCE_TOKEN!;";
    observer.captureFailure(new SyntaxError(`parser input: ${source}`));
    const saved = record(journalPath);
    const text = readFileSync(journalPath, "utf8");
    expect(saved.messageCategory).toBe("source_processing_failure");
    expect(text).not.toContain("sourceCanary");
    expect(text).not.toContain("PRIVATE_SOURCE_TOKEN");
    expect(text).not.toContain("process.env");
  });

  it("never persists a multiline source fragment", () => {
    const { observer, journalPath } = observerFor("multiline-source");
    begin(observer);
    const fragment = [
      "function multilineCanary() {",
      "  const privateValue = 'multiline-secret';",
      "  return privateValue;",
      "}"
    ].join("\n");
    observer.captureFailure(new Error(fragment));
    const text = readFileSync(journalPath, "utf8");
    expect(text).not.toContain("multilineCanary");
    expect(text).not.toContain("privateValue");
    expect(text).not.toContain("multiline-secret");
  });

  it("never persists credential or token assignments", () => {
    const { observer, journalPath } = observerFor("credentials");
    begin(observer);
    const error = new Error(
      "authorization=Bearer-private-canary password=hunter-canary " +
      "token=session-canary"
    ) as Error & { code?: string };
    error.code = "ERR_TOKEN_PRIVATECREDENTIALCANARY";
    observer.captureFailure(error);
    const text = readFileSync(journalPath, "utf8");
    expect(record(journalPath).nodeErrorCode).toBe("UNRECOGNIZED_CODE");
    expect(text).not.toContain("Bearer-private-canary");
    expect(text).not.toContain("hunter-canary");
    expect(text).not.toContain("session-canary");
    expect(text).not.toContain("ERR_TOKEN_PRIVATECREDENTIALCANARY");
  });

  it("maps every unknown string code to one static closed-domain value", () => {
    const codes = [
      "ERR_AKIAIOSFODNN7EXAMPLE",
      "E_SECRET_TOKEN_ABC123",
      "ERR_GITHUB_TOKEN_GHP_CREDENTIAL_CANARY",
      "ERR_EXPORT_CONST_PRIVATE_SOURCE_IDENTIFIER",
      "ESELECTPRIVATEFROMSECRETS",
      "ERR_FUTURE_STORAGE_FAILURE"
    ];
    for (const [index, code] of codes.entries()) {
      const { observer, journalPath } = observerFor(`unknown-code-${index}`);
      begin(observer);
      const error = new Error("unknown code") as Error & { code?: string };
      error.code = code;
      expect(observer.captureFailure(error)).toBe(true);
      const text = readFileSync(journalPath, "utf8");
      expect(record(journalPath).nodeErrorCode).toBe("UNRECOGNIZED_CODE");
      expect(text).not.toContain(code);
    }
  });

  it("closes malicious names and codes recursively across causes and aggregates", () => {
    const { observer, journalPath } = observerFor("recursive-closed-codes");
    begin(observer);
    const nested = new Error("nested private") as Error & { code?: string };
    nested.name = "CredentialBearingPrivateSourceError";
    nested.code = "ERR_AKIAIOSFODNN7EXAMPLE";
    const child = new Error("aggregate private") as Error & { code?: string };
    child.name = "SelectPrivateFromSecretsError";
    child.code = "E_SECRET_TOKEN_ABC123";
    const root = new AggregateError([child], "aggregate", { cause: nested }) as
      AggregateError & { code?: string };
    root.name = "RepositoryDerivedAggregateError";
    root.code = "ERR_EXPORT_CONST_PRIVATE_SOURCE_IDENTIFIER";
    expect(observer.captureFailure(root)).toBe(true);
    const saved = record(journalPath);
    const causes = saved.causeChain as readonly Record<string, unknown>[];
    const aggregate = saved.aggregateErrors as readonly Record<string, unknown>[];
    expect(saved.exceptionName).toBe("AggregateError");
    expect(saved.nodeErrorCode).toBe("UNRECOGNIZED_CODE");
    expect(causes[0]?.exceptionName).toBe("Error");
    expect(causes[0]?.nodeErrorCode).toBe("UNRECOGNIZED_CODE");
    expect(aggregate[0]?.exceptionName).toBe("Error");
    expect(aggregate[0]?.nodeErrorCode).toBe("UNRECOGNIZED_CODE");
    const text = readFileSync(journalPath, "utf8");
    for (const prohibited of [
      "CredentialBearingPrivateSourceError",
      "SelectPrivateFromSecretsError",
      "RepositoryDerivedAggregateError",
      "ERR_AKIAIOSFODNN7EXAMPLE",
      "E_SECRET_TOKEN_ABC123",
      "ERR_EXPORT_CONST_PRIVATE_SOURCE_IDENTIFIER"
    ]) {
      expect(text).not.toContain(prohibited);
    }
  });

  it("rejects arbitrary strings from every observer-controlled persisted field", () => {
    const { observer, journalPath } = observerFor("all-string-fields");
    const canaries = [
      "repository-private-project", "repository-private-worktree",
      "repository-private-overlay", "repository-private-profile",
      "repository-private-generation", "repository-private-phase",
      "repository-private-subphase", "repository-private-operation",
      "repository-private-object", "repository-private-relation",
      "repository-private-current-digest", "repository-private-last-digest",
      "repositoryPrivateCounterName", "repositoryPrivateBoundName",
      "repository-private-exception-name", "repository-private-code",
      "repository-private-request-correlation",
      "repository-private-request-process",
      "repository-private-published-snapshot",
      "repository-private-publisher-process",
      "repository-private-current-pointer",
      "repository-private-failure-stage",
      "repository-private-failure-code",
      "repository-private-terminal-state"
    ] as const;
    observer.begin({
      operation: "atlas_refresh",
      operationKind: canaries[7],
      projectId: canaries[0],
      worktreeId: canaries[1],
      overlayId: canaries[2],
      profileId: canaries[3],
      generationId: canaries[4],
      requestCorrelationId: canaries[16],
      requestProcessId: canaries[17]
    } as never);
    observer.enter(canaries[5] as never, canaries[6]);
    observer.update({
      currentInputDigest: canaries[10],
      lastSuccessfulInputDigest: canaries[11],
      operationKind: canaries[7],
      objectKind: canaries[8],
      relationKind: canaries[9],
      publishedSnapshotId: canaries[18],
      publisherProcessId: canaries[19],
      currentPointerResult: canaries[20] as never,
      failureStage: canaries[21],
      failureCode: canaries[22],
      terminalState: canaries[23] as never,
      payloadSizeCounters: { [canaries[12]]: 1 },
      configuredHardBounds: { [canaries[13]]: 2 }
    });
    const error = new Error("arbitrary message") as Error & { code?: string };
    error.name = canaries[14];
    error.code = canaries[15];
    expect(observer.captureFailure(error)).toBe(true);
    const saved = record(journalPath);
    expect(saved.phase).toBeNull();
    expect(saved.subphase).toBeNull();
    expect(saved.projectId).toBeNull();
    expect(saved.worktreeId).toBeNull();
    expect(saved.overlayId).toBeNull();
    expect(saved.profileId).toBeNull();
    expect(saved.generationId).toBeNull();
    expect(saved.requestCorrelationId).toBeNull();
    expect(saved.requestProcessId).toBeNull();
    expect(saved.publishedSnapshotId).toBeNull();
    expect(saved.publisherProcessId).toBeNull();
    expect(saved.currentPointerResult).toBe("not_confirmed");
    expect(saved.failureStage).toBe("NONE");
    expect(saved.failureCode).toBe("INTERNAL_ERROR");
    expect(saved.terminalState).toBe("failed");
    expect(saved.operationKind).toBe("unknown");
    expect(saved.objectKind).toBeNull();
    expect(saved.relationKind).toBeNull();
    expect(saved.currentInputDigest).toBeNull();
    expect(saved.lastSuccessfulInputDigest).toBeNull();
    expect(saved.exceptionName).toBe("Error");
    expect(saved.nodeErrorCode).toBe("UNRECOGNIZED_CODE");
    expect(saved.payloadSizeCounters).toEqual({});
    expect(saved.configuredHardBounds).toEqual({});
    expect(saved.runtimeIdentity).not.toHaveProperty("execPath");
    const text = readFileSync(journalPath, "utf8");
    for (const canary of canaries) expect(text).not.toContain(canary);
  });

  it("mechanically inventories every persisted field without an unsafe string", () => {
    expect(REFRESH_FAILURE_JOURNAL_STRING_FIELD_INVENTORY.length)
      .toBeGreaterThan(0);
    expect(REFRESH_FAILURE_JOURNAL_STRING_FIELD_INVENTORY.some(
      (entry) => String(entry.classification) === "UNSAFE_ARBITRARY_STRING"
    )).toBe(false);
    expect(new Set(
      REFRESH_FAILURE_JOURNAL_STRING_FIELD_INVENTORY.map((entry) => entry.path)
    ).size).toBe(REFRESH_FAILURE_JOURNAL_STRING_FIELD_INVENTORY.length);
  });

  it("never persists an absolute Windows path", () => {
    const { observer, journalPath } = observerFor("windows-path");
    begin(observer);
    const error = new Error(
      "failed at C:\\private-repository\\src\\secret-module.ts"
    );
    error.stack = [
      `Error: ${error.message}`,
      "    at privateFunction (C:\\private-repository\\src\\secret-module.ts:42:7)"
    ].join("\n");
    observer.captureFailure(error);
    const text = readFileSync(journalPath, "utf8");
    expect(text).not.toContain("private-repository");
    expect(text).not.toContain("secret-module.ts");
    expect(text).not.toContain("privateFunction");
    expect(text).toContain("at <frame> (<path>:42:7)");
  });

  it("never persists SQL or source text from a nested cause", () => {
    const { observer, journalPath } = observerFor("nested-private-cause");
    begin(observer);
    const nested = new Error(
      "SELECT nested_sql_canary FROM confidential_table"
    );
    const error = new Error(
      "const nestedSourceCanary = 'must-not-persist';",
      { cause: nested }
    );
    observer.captureFailure(error);
    const text = readFileSync(journalPath, "utf8");
    const causes = record(journalPath).causeChain as
      readonly Record<string, unknown>[];
    expect(causes[0]?.messageCategory).toBe("database_or_query_failure");
    expect(text).not.toContain("nested_sql_canary");
    expect(text).not.toContain("confidential_table");
    expect(text).not.toContain("nestedSourceCanary");
    expect(text).not.toContain("must-not-persist");
  });

  it("never persists SQL or source text from AggregateError children", () => {
    const { observer, journalPath } = observerFor("aggregate-private");
    begin(observer);
    observer.captureFailure(new AggregateError([
      new Error("DELETE FROM aggregate_sql_canary"),
      new Error("export const aggregateSourceCanary = 'private';")
    ], "aggregate-private-message"));
    const text = readFileSync(journalPath, "utf8");
    const aggregate = record(journalPath).aggregateErrors as
      readonly Record<string, unknown>[];
    expect(aggregate.map((item) => item.messageCategory)).toEqual([
      "database_or_query_failure",
      "source_processing_failure"
    ]);
    expect(text).not.toContain("aggregate_sql_canary");
    expect(text).not.toContain("aggregateSourceCanary");
    expect(text).not.toContain("aggregate-private-message");
  });

  it("truncates oversized messages and stacks to explicit bounds", () => {
    const { observer, journalPath } = observerFor("oversize");
    begin(observer);
    const error = new Error("oversize-arbitrary-canary-".repeat(2_000));
    error.stack = Array.from(
      { length: 100 },
      (_, index) => `at frame${index} (C:\\source\\file${index}.ts:1:1)`
    ).join("\n");
    observer.captureFailure(error);
    const saved = record(journalPath);
    expect(saved.messageCategory).toBe("resource_bound_failure");
    expect(String(saved.safeExceptionMessage)).not.toContain(
      "oversize-arbitrary-canary"
    );
    expect(Buffer.byteLength(String(saved.safeExceptionMessage), "utf8"))
      .toBeLessThanOrEqual(REFRESH_FAILURE_JOURNAL_BOUNDS.maxSafeMessageBytes);
    expect(String(saved.safeStack).split("\n")).toHaveLength(
      REFRESH_FAILURE_JOURNAL_BOUNDS.maxStackFrames
    );
    expect(Buffer.byteLength(readFileSync(journalPath)))
      .toBeLessThanOrEqual(REFRESH_FAILURE_JOURNAL_BOUNDS.maxRecordBytes);
  });

  it("keeps the public MCP error sanitized while the private journal has detail", () => {
    const { observer, journalPath } = observerFor("privacy");
    begin(observer);
    const privateMessage = [
      "SELECT public_sql_canary FROM private_table;",
      "export const publicSourceCanary = 'private-source';",
      "token=private-token-canary",
      "C:\\sensitive\\source.sql"
    ].join("\n");
    const original = new Error(privateMessage);
    observer.captureFailure(original);
    const publicError = normalizeAtlasRefreshError(original, refreshContext());
    const publicText = JSON.stringify(publicError.atlasError);
    expect(publicError.atlasError.message).toBe(
      "Impact Atlas could not refresh the requested worktree/profile generation."
    );
    for (const prohibited of [
      "public_sql_canary",
      "private_table",
      "publicSourceCanary",
      "private-source",
      "private-token-canary",
      "source.sql"
    ]) {
      expect(publicText).not.toContain(prohibited);
    }
    const privateText = readFileSync(journalPath, "utf8");
    expect(privateText).not.toContain("public_sql_canary");
    expect(privateText).not.toContain("private_table");
    expect(privateText).not.toContain("publicSourceCanary");
    expect(privateText).not.toContain("private-source");
    expect(privateText).not.toContain("private-token-canary");
    expect(privateText).not.toContain("source.sql");
  });

  it("binds a failed request to the same public and private correlation identity", async () => {
    const authorized = repository({
      "src/index.ts": "export const admitted = true;\n"
    });
    const unauthorized = repository({
      "src/index.ts": "export const privateCanary = true;\n"
    });
    const stateHome = temporaryDirectory("impact-atlas-correlation-state-");
    const privateDirectory = temporaryDirectory(
      "impact-atlas-correlation-private-"
    );
    const journalPath = path.join(privateDirectory, "failure.json");
    const service = new AtlasMcpService({
      authorizedRoots: [authorized],
      stateLocation: { stateHome },
      refreshFailureObserverFactory: () =>
        new BoundedRefreshFailureJournal({
          journalPath,
          prohibitedRoots: [authorized, unauthorized, stateHome]
        })
    });
    let publicError: AtlasMcpError | undefined;
    try {
      await service.refresh({
        root: unauthorized,
        profiles: ["node:test"],
        mode: "full"
      });
    } catch (error) {
      if (error instanceof AtlasMcpError) publicError = error;
    } finally {
      service.close();
    }

    expect(publicError?.atlasError.code).toBe("WORKSPACE_NOT_AUTHORIZED");
    const publicProvenance = publicError?.atlasError.details
      ?.refreshProvenance as Record<string, unknown>;
    const saved = record(journalPath);
    expect(publicProvenance).toMatchObject({
      schemaVersion: "impact-atlas.refresh-provenance.v1",
      terminalState: "failed",
      publishedSnapshotId: "NONE",
      currentPointerResult: "not_confirmed",
      failureStage: "resolve_workspace",
      failureCode: "WORKSPACE_NOT_AUTHORIZED",
      anotherPublisherWon: false,
      superseded: false
    });
    expect(saved).toMatchObject({
      schemaVersion: "impact-atlas.refresh-failure-journal.v4",
      requestCorrelationId: publicProvenance.requestCorrelationId,
      requestProcessId: (
        publicProvenance.requestProcess as Record<string, unknown>
      ).processInstanceId,
      publishedSnapshotId: null,
      publisherProcessId: null,
      currentPointerResult: "not_confirmed",
      failureStage: "resolve_workspace",
      failureCode: "WORKSPACE_NOT_AUTHORIZED",
      terminalState: "failed",
      anotherPublisherWon: false,
      superseded: false
    });
    expect(JSON.stringify(publicError?.atlasError)).not.toContain(
      unauthorized
    );
    expect(readFileSync(journalPath, "utf8")).not.toContain(unauthorized);
  });

  it("never lets journal write failure replace the original exception", () => {
    const { observer, journalPath } = observerFor("write-failure");
    begin(observer);
    writeFileSync(journalPath, "occupied", "utf8");
    const original = new Error("original failure");
    expect(() => observer.captureFailure(original)).not.toThrow();
    expect(observer.captureFailure(original)).toBe(false);
    expect(readFileSync(journalPath, "utf8")).toBe("occupied");
    expect(original.message).toBe("original failure");
  });

  it("reports exact generic payload counters and accepted hard bounds", () => {
    const { observer, journalPath } = observerFor("counters");
    begin(observer);
    observer.update({
      processedInputCount: 7,
      processedEntityCount: 11,
      processedEdgeCount: 13,
      cacheRowsWritten: 5,
      payloadSizeCounters: { calibrationLogicalBytes0: 101 },
      configuredHardBounds: { calibrationRecordBytes: 4_194_304 }
    });
    observer.captureFailure(new Error("counter fixture"));
    const saved = record(journalPath);
    expect(saved.processedInputCount).toBe(7);
    expect(saved.processedEntityCount).toBe(11);
    expect(saved.processedEdgeCount).toBe(13);
    expect(saved.cacheRowsWritten).toBe(5);
    expect(saved.payloadSizeCounters).toEqual({ calibrationLogicalBytes0: 101 });
    expect(saved.configuredHardBounds).toEqual({
      calibrationRecordBytes: 4_194_304
    });
  });

  it("retains fail-closed rollback and lets a later valid publisher win", () => {
    const root = repository({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "export { a } from './a.js';\n"
    });
    const databaseDirectory = temporaryDirectory("impact-atlas-journal-state-");
    const databasePath = path.join(databaseDirectory, "atlas.sqlite");
    const first = new AtlasEngine().index(root, ["node:test"], "full");
    const initial = new SqliteAtlasStore(databasePath);
    expect(initial.acquireProjectLock(first.scope.projectId, "initial", 30_000))
      .toBe(true);
    initial.publishGeneration(first, "initial");
    initial.releaseProjectLock(first.scope.projectId, "initial");
    initial.close();

    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
    const second = new AtlasEngine().index(root, ["node:test"], "full");
    const { observer, journalPath } = observerFor("rollback", [root, databaseDirectory]);
    observer.begin({ operation: "atlas_refresh", operationKind: "full" });
    const writer = new SqliteAtlasStore(databasePath, {
      faultInjector(step) {
        if (step === "after_entities") throw new Error("injected interruption");
      }
    });
    expect(writer.acquireProjectLock(second.scope.projectId, "writer", 30_000))
      .toBe(true);
    let original: unknown;
    try {
      writer.publishGeneration(second, "writer", observer);
    } catch (error) {
      original = error;
      observer.captureFailure(error);
    }
    expect(original).toBeInstanceOf(Error);
    writer.releaseProjectLock(second.scope.projectId, "writer");
    writer.close();

    const reader = new SqliteAtlasStore(databasePath, { readOnly: true });
    expect(reader.readGeneration(second.graph.snapshotId)).toBeUndefined();
    expect(reader.readLatestCurrentGeneration({
      projectId: first.scope.projectId,
      worktreeId: first.scope.worktreeId,
      canonicalRoot: first.workspace.identity.root,
      profiles: first.scope.profiles
    })?.graph.snapshotId).toBe(first.graph.snapshotId);
    reader.close();
    const saved = record(journalPath);
    expect(saved.failedPhase).toBe("entity_insert");
    expect(saved.transactionState).toBe("rolled_back");
    expect(saved.publishState).toBe("rolled_back");

    const recovery = new SqliteAtlasStore(databasePath);
    expect(recovery.acquireProjectLock(
      second.scope.projectId,
      "recovery-writer",
      30_000
    )).toBe(true);
    recovery.publishGeneration(second, "recovery-writer");
    recovery.releaseProjectLock(second.scope.projectId, "recovery-writer");
    recovery.close();
    const finalReader = new SqliteAtlasStore(databasePath, { readOnly: true });
    expect(finalReader.readLatestCurrentGeneration({
      projectId: second.scope.projectId,
      worktreeId: second.scope.worktreeId,
      canonicalRoot: second.workspace.identity.root,
      profiles: second.scope.profiles
    })?.graph.snapshotId).toBe(second.graph.snapshotId);
    finalReader.close();
  });

  it("keeps a resource-bound failure sanitized and does not change the bound", () => {
    const { observer, journalPath } = observerFor("resource-bound");
    begin(observer);
    observer.update({
      payloadSizeCounters: { calibrationLogicalBytes0: 4_194_305 },
      configuredHardBounds: { calibrationRecordBytes: 4_194_304 }
    });
    const error = new TypeError("Calibration record exceeds its byte bound.");
    observer.captureFailure(error);
    const normalized = normalizeAtlasRefreshError(error, refreshContext());
    expect(normalized.atlasError.code).toBe("INTERNAL_ERROR");
    expect(normalized.atlasError.message).not.toContain("Calibration record");
    expect(record(journalPath).configuredHardBounds).toEqual({
      calibrationRecordBytes: 4_194_304
    });
  });

  it("keeps failure observation semantically inert and correlates each successful request", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T12:00:00.000Z"));
    const root = repository({
      "src/a.ts": "export const a = 1;\n",
      "src/b.ts": "import { a } from './a.js'; export const b = a + 1;\n"
    });
    const disabledState = temporaryDirectory("impact-atlas-disabled-state-");
    const enabledState = temporaryDirectory("impact-atlas-enabled-state-");
    const privateDirectory = temporaryDirectory("impact-atlas-enabled-private-");
    const journalPath = path.join(privateDirectory, "failure.json");
    const disabled = new AtlasMcpService({
      authorizedRoots: [root],
      stateLocation: { stateHome: disabledState }
    });
    const enabled = new AtlasMcpService({
      authorizedRoots: [root],
      stateLocation: { stateHome: enabledState },
      refreshFailureObserverFactory: () =>
        new BoundedRefreshFailureJournal({
          journalPath,
          prohibitedRoots: [root, enabledState]
        })
    });
    try {
      const left = await disabled.refresh({
        root,
        profiles: ["node:test"],
        mode: "full"
      });
      const right = await enabled.refresh({
        root,
        profiles: ["node:test"],
        mode: "full"
      });
      const {
        refreshProvenance: leftProvenance,
        ...leftSemantic
      } = left;
      const {
        refreshProvenance: rightProvenance,
        ...rightSemantic
      } = right;
      expect(rightSemantic).toEqual(leftSemantic);
      expect(rightProvenance.requestCorrelationId).not.toBe(
        leftProvenance.requestCorrelationId
      );
      expect(rightProvenance.requestProcess).toEqual(
        leftProvenance.requestProcess
      );
      expect(rightProvenance).toMatchObject({
        schemaVersion: "impact-atlas.refresh-provenance.v1",
        mode: "full",
        terminalState: "published",
        candidateGenerationId: right.snapshotId,
        publishedSnapshotId: right.snapshotId,
        currentPointerResult: "published_snapshot_current",
        failureStage: "NONE",
        failureCode: "NONE",
        anotherPublisherWon: false,
        superseded: false,
        databaseSemanticIdentityVersion: "1",
        databaseCatalogGraphVersion: "6"
      });
      expect(rightProvenance.publisherProcess).toEqual(
        rightProvenance.requestProcess
      );
      expect(rightProvenance.requested).toMatchObject({
        projectId: right.scope.projectId,
        worktreeId: right.scope.worktreeId,
        overlayId: right.scope.overlayId,
        profiles: ["node:test"]
      });
      expect(right.statistics.entities).toBe(left.statistics.entities);
      expect(right.statistics.edges).toBe(left.statistics.edges);
      expect(existsSync(journalPath)).toBe(false);

      const leftStore = new SqliteAtlasStore(
        path.join(disabledState, "workspaces",
          // Location is resolved by the service; inspect the only workspace DB.
          (await import("node:fs")).readdirSync(path.join(disabledState, "workspaces"))[0] as string,
          "atlas.sqlite"),
        { readOnly: true }
      );
      const rightStore = new SqliteAtlasStore(
        path.join(enabledState, "workspaces",
          (await import("node:fs")).readdirSync(path.join(enabledState, "workspaces"))[0] as string,
          "atlas.sqlite"),
        { readOnly: true }
      );
      const leftIndex = leftStore.readGeneration(left.snapshotId);
      const rightIndex = rightStore.readGeneration(right.snapshotId);
      expect(leftIndex).toBeDefined();
      expect(rightIndex).toBeDefined();
      expect(normalizedSemanticManifest(rightIndex!)).toBe(
        normalizedSemanticManifest(leftIndex!)
      );
      leftStore.close();
      rightStore.close();
    } finally {
      disabled.close();
      enabled.close();
    }
    expect(atlasToolNames).toEqual([
      "atlas_status",
      "atlas_impact",
      "atlas_explain",
      "atlas_path",
      "atlas_refresh"
    ]);
  });
});
