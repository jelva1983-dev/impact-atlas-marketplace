import {
  bindDatabaseReplayPreflightReceipt,
  createDatabaseReplayManifest,
  type DatabaseCatalog,
  type DatabaseReplayDiagnostic,
  type DatabaseReplayDiagnosticCode,
  type DatabaseReplayManifest,
  type DatabaseReplayManifestInput,
  type DatabaseReplayPreflightReceipt,
  type DatabaseReplayResult,
  type DatabaseReplayRunSummary
} from "../database/index.js";
import {
  replayIntegerLimit,
  runReplayBounded
} from "./database-replay-service-bounds.js";
import {
  finalReplayCatalog,
  replayIdentity,
  ReplayEnvelopeValidationError,
  validateReplayAttemptEnvelope,
  validateReplayCleanup,
  validateReplayPublicationPolicy,
  type ValidatedReplayAttempt
} from "./database-replay-service-validation.js";
import type {
  DatabaseReplayCatalogPublicationPolicy,
  DatabaseReplayProvider,
  DatabaseReplayProviderAttempt,
  DatabaseReplayWorkspaceFreshnessCheck
} from "./ports/database-replay-provider.js";

const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const MAX_FRESHNESS_TIMEOUT_MS = 60_000;
const MAX_CLEANUP_TIMEOUT_MS = 120_000;

export interface DatabaseReplayServiceOptions {
  readonly freshnessTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
}

export interface DatabaseReplayServiceResult {
  readonly result: DatabaseReplayResult;
  readonly catalog?: DatabaseCatalog;
}

interface SuccessfulAttempt {
  readonly summary: DatabaseReplayRunSummary;
  readonly attemptId: string;
  readonly validation: ValidatedReplayAttempt;
}

function diagnostic(
  code: DatabaseReplayDiagnosticCode,
  subject?: DatabaseReplayDiagnostic["subject"]
): DatabaseReplayDiagnostic {
  return {
    code,
    severity: "error",
    ...(subject === undefined ? {} : { subject })
  };
}

function failedResult(
  manifest: DatabaseReplayManifest,
  runs: readonly DatabaseReplayRunSummary[],
  diagnostics: readonly DatabaseReplayDiagnostic[],
  cleanup: "not_required" | "verified" | "failed"
): DatabaseReplayServiceResult {
  return {
    result: {
      status: "failed",
      manifestId: manifest.manifestId,
      replayId: manifest.manifestId,
      determinism: "not_verified",
      cleanup,
      runs,
      diagnostics
    }
  };
}

function cleanupState(
  runs: readonly DatabaseReplayRunSummary[]
): "not_required" | "verified" {
  return runs.length > 0 && runs.every((run) => run.cleanup === "verified")
    ? "verified"
    : "not_required";
}

function providerMatches(
  provider: DatabaseReplayProvider,
  manifest: DatabaseReplayManifest
): boolean {
  try {
    return provider.providerId === manifest.provider.providerId &&
      provider.providerVersion === manifest.provider.providerVersion;
  } catch {
    return false;
  }
}

export class DatabaseReplayService {
  readonly #freshnessTimeoutMs: number;
  readonly #cleanupTimeoutMs: number;

  constructor(
    readonly provider: DatabaseReplayProvider,
    readonly verifyWorkspaceFreshness: DatabaseReplayWorkspaceFreshnessCheck,
    options: DatabaseReplayServiceOptions = {}
  ) {
    this.#freshnessTimeoutMs = replayIntegerLimit(
      options.freshnessTimeoutMs, 10_000, MAX_FRESHNESS_TIMEOUT_MS,
      "Replay freshness timeout"
    );
    this.#cleanupTimeoutMs = replayIntegerLimit(
      options.cleanupTimeoutMs, 30_000, MAX_CLEANUP_TIMEOUT_MS,
      "Replay cleanup timeout"
    );
  }

  async replay(
    input: DatabaseReplayManifestInput,
    preflight: DatabaseReplayPreflightReceipt,
    policy: DatabaseReplayCatalogPublicationPolicy,
    signal?: AbortSignal
  ): Promise<DatabaseReplayServiceResult> {
    const manifest = createDatabaseReplayManifest(input);
    try {
      validateReplayPublicationPolicy(policy, manifest);
    } catch {
      return failedResult(manifest, [], [
        diagnostic("REPLAY_MANIFEST_INVALID", "manifest")
      ], "not_required");
    }
    let boundPreflight: DatabaseReplayPreflightReceipt;
    try {
      boundPreflight = bindDatabaseReplayPreflightReceipt(
        preflight,
        manifest,
        policy.preflightPolicy
      );
    } catch {
      return failedResult(manifest, [], [
        diagnostic("REPLAY_PREFLIGHT_REJECTED", "migration")
      ], "not_required");
    }
    if (!providerMatches(this.provider, manifest)) {
      return failedResult(manifest, [], [
        diagnostic("REPLAY_RUNTIME_IDENTITY_MISMATCH", "runtime")
      ], "not_required");
    }
    const runs: DatabaseReplayRunSummary[] = [];
    const successful: SuccessfulAttempt[] = [];
    for (const ordinal of [1, 2] as const) {
      const fresh = await runReplayBounded(
        (attemptSignal) =>
          this.verifyWorkspaceFreshness(manifest, attemptSignal),
        this.#freshnessTimeoutMs,
        signal
      );
      if (fresh.status !== "ok" || fresh.value !== true) {
        return failedResult(manifest, runs, [
          diagnostic(
            fresh.status === "cancelled"
              ? "REPLAY_CANCELLED"
              : "REPLAY_INPUT_CHANGED",
            "input"
          )
        ], cleanupState(runs));
      }
      let attempt: DatabaseReplayProviderAttempt;
      try {
        attempt = this.provider.createAttempt({
          ordinal,
          manifest,
          preflight: boundPreflight
        });
      } catch {
        return failedResult(manifest, runs, [
          diagnostic("REPLAY_INTERNAL_FAILURE", "runtime")
        ], cleanupState(runs));
      }
      let attemptId = "invalid-attempt";
      let validAttemptId = false;
      let validation: ValidatedReplayAttempt | undefined;
      let failureCode: DatabaseReplayDiagnosticCode | undefined;
      let cleanupVerified = false;
      let cleanupFailure = false;
      try {
        try {
          attemptId = attempt.attemptId;
          validAttemptId = ATTEMPT_ID.test(attemptId) &&
            successful.every((entry) => entry.attemptId !== attemptId);
          if (!validAttemptId) {
            failureCode = "REPLAY_ISOLATION_UNVERIFIED";
          }
        } catch {
          failureCode = "REPLAY_ISOLATION_UNVERIFIED";
        }
        if (failureCode === undefined) {
          const run = await runReplayBounded(
            (attemptSignal) => attempt.run(attemptSignal),
            manifest.limits.wallClockTimeoutMs,
            signal
          );
          if (run.status !== "ok") {
            failureCode = run.status === "cancelled"
              ? "REPLAY_CANCELLED"
              : run.status === "timeout"
                ? "REPLAY_RESOURCE_LIMIT_EXCEEDED"
                : "REPLAY_INTERNAL_FAILURE";
          } else {
            try {
              validation = validateReplayAttemptEnvelope(
                run.value,
                attemptId,
                manifest,
                boundPreflight,
                policy
              );
            } catch (error) {
              failureCode = error instanceof ReplayEnvelopeValidationError
                ? error.code
                : "REPLAY_INTERNAL_FAILURE";
            }
          }
        }
      } finally {
        const cleanup = await runReplayBounded(
          (cleanupSignal) => attempt.cleanup(cleanupSignal),
          this.#cleanupTimeoutMs
        );
        if (cleanup.status === "ok") {
          try {
            cleanupVerified = validateReplayCleanup(
              cleanup.value,
              manifest.manifestId,
              attemptId,
              validAttemptId,
              validation
            );
          } catch {
            cleanupVerified = false;
          }
        }
      }
      if (!cleanupVerified) {
        cleanupFailure = true;
        failureCode ??= "REPLAY_CLEANUP_FAILED";
      }
      if (failureCode !== undefined || validation === undefined) {
        const primary = failureCode ?? "REPLAY_INTERNAL_FAILURE";
        const runDiagnostics = [
          diagnostic(
            primary,
            primary === "REPLAY_CLEANUP_FAILED" ? "cleanup" : "runtime"
          ),
          ...(cleanupFailure && primary !== "REPLAY_CLEANUP_FAILED"
            ? [diagnostic("REPLAY_CLEANUP_FAILED", "cleanup")]
            : [])
        ];
        runs.push({
          ordinal,
          runId: validAttemptId ? attemptId : "invalid-attempt",
          state: "failed",
          cleanup: cleanupVerified ? "verified" : "failed",
          diagnostics: runDiagnostics
        });
        return failedResult(
          manifest,
          runs,
          runDiagnostics,
          cleanupVerified ? "verified" : "failed"
        );
      }
      const summary: DatabaseReplayRunSummary = {
        ordinal,
        runId: attemptId,
        state: "cleanup_verified",
        cleanup: "verified",
        engineFingerprint: validation.engineFingerprint,
        catalogContentId: validation.normalizedCatalog.contentId,
        diagnostics: validation.diagnostics
      };
      runs.push(summary);
      successful.push({ summary, attemptId, validation });
    }
    const finalFreshness = await runReplayBounded(
      (freshnessSignal) =>
        this.verifyWorkspaceFreshness(manifest, freshnessSignal),
      this.#freshnessTimeoutMs,
      signal
    );
    if (finalFreshness.status !== "ok" || finalFreshness.value !== true) {
      return failedResult(manifest, runs, [
        diagnostic(
          finalFreshness.status === "cancelled"
            ? "REPLAY_CANCELLED"
            : "REPLAY_INPUT_CHANGED",
          "input"
        )
      ], "verified");
    }
    const [first, second] = successful;
    if (
      first === undefined ||
      second === undefined ||
      first.validation.engineFingerprint !==
        second.validation.engineFingerprint ||
      first.validation.providerFingerprint !==
        second.validation.providerFingerprint ||
      first.validation.consensusFingerprint !==
        second.validation.consensusFingerprint
    ) {
      const mismatch = diagnostic("REPLAY_NONDETERMINISTIC", "catalog");
      return {
        result: {
          status: "incomplete",
          manifestId: manifest.manifestId,
          replayId: manifest.manifestId,
          determinism: "mismatch",
          cleanup: "verified",
          runs,
          diagnostics: [mismatch]
        }
      };
    }
    if (
      first.validation.sandboxFingerprint ===
        second.validation.sandboxFingerprint ||
      first.validation.resourceSetFingerprint ===
        second.validation.resourceSetFingerprint
    ) {
      return failedResult(manifest, runs, [
        diagnostic("REPLAY_ISOLATION_UNVERIFIED", "runtime")
      ], "verified");
    }
    const replayId = replayIdentity(
      manifest,
      boundPreflight,
      second.validation
    );
    const catalog = finalReplayCatalog(
      manifest,
      policy,
      second.validation,
      replayId
    );
    return {
      result: {
        status: "succeeded",
        manifestId: manifest.manifestId,
        replayId,
        determinism: "verified_two_clean_runs",
        cleanup: "verified",
        runs,
        diagnostics: runs.flatMap((run) => run.diagnostics)
      },
      catalog
    };
  }
}
