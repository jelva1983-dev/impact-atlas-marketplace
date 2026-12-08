import { describe, expect, it } from "vitest";
import {
  DatabaseReplayService
} from "../../src/core/application/database-replay-service.js";
import type {
  DatabaseReplayCatalogPublicationPolicy,
  DatabaseReplayProvider
} from "../../src/core/application/ports/database-replay-provider.js";
import type {
  DatabaseDiagnostic
} from "../../src/core/database/index.js";
import {
  approvedPreflight,
  FakeProvider,
  freshness,
  manifestInput,
  publication,
  replay
} from "../fixtures/database-replay-service-fixture.js";
describe("DatabaseReplayService", () => {
  it("synthesizes final context only after two independent clean runs", async () => {
    const provider = new FakeProvider();
    const workspace = freshness();
    const output = await replay(provider, workspace);
    expect(output.result.status).toBe("succeeded");
    expect(output.result.determinism).toBe("verified_two_clean_runs");
    expect(output.result.replayId).not.toBe(output.result.manifestId);
    expect(output.catalog?.context).toMatchObject({
      kind: "replay",
      manifestId: output.result.manifestId,
      replayId: output.result.replayId,
      verification: "two_clean_runs",
      cleanup: "verified"
    });
    expect(provider.attempts).toEqual([1, 2]);
    expect(provider.cleanups).toEqual(["attempt-1", "attempt-2"]);
    expect(workspace.calls).toBe(3);
  });
  it("sanitizes synchronous errors and cleans the acquired attempt", async () => {
    const provider = new FakeProvider("sync_throw");
    const output = await replay(provider);
    const serialized = JSON.stringify(output);
    expect(output.result.status).toBe("failed");
    expect(output.result.runs[0]?.cleanup).toBe("failed");
    expect(provider.cleanups).toEqual(["attempt-1"]);
    expect(serialized).not.toContain("ATLAS_SECRET_CANARY");
    expect(serialized).not.toContain("super-private-password");
    expect(serialized).not.toContain("stderr");
  });
  it("sanitizes pure createAttempt failure before acquisition", async () => {
    const provider: DatabaseReplayProvider = {
      providerId: "fake.replay-provider",
      providerVersion: "1.0.0",
      createAttempt: () => {
        throw new Error("ATLAS_SECRET_CANARY createAttempt credential");
      }
    };
    const output = await replay(provider);
    expect(output.result.status).toBe("failed");
    expect(output.result.cleanup).toBe("not_required");
    expect(JSON.stringify(output)).not.toContain("ATLAS_SECRET_CANARY");
  });
  it.each([
    (p: DatabaseReplayCatalogPublicationPolicy) => ({
      ...p, adapter: { ...p.adapter, adapterId: "wrong.adapter" }
    }),
    (p: DatabaseReplayCatalogPublicationPolicy) => ({
      ...p, operation: { ...p.operation, operationVersion: "wrong" }
    }),
    (p: DatabaseReplayCatalogPublicationPolicy) => ({
      ...p, generatedAt: "2026-07-28T00:00:00Z"
    })
  ])("rejects unbound or noncanonical policy before create", async (change) => {
    const provider = new FakeProvider();
    const input = manifestInput();
    const output = await new DatabaseReplayService(provider, freshness().check)
      .replay(input, approvedPreflight(input), change(publication()));
    expect(output.result.diagnostics[0]?.code).toBe("REPLAY_MANIFEST_INVALID");
    expect(provider.attempts).toEqual([]);
  });
  it("rejects raw provider output fields and secret values", async () => {
    const output = await replay(new FakeProvider("raw_secret"));
    const serialized = JSON.stringify(output);
    expect(output.result.status).toBe("failed");
    expect(output.catalog).toBeUndefined();
    expect(serialized).not.toContain("ATLAS_SECRET_CANARY");
    expect(serialized).not.toContain("super-private-password");
  });
  it("withholds catalog when cleanup cannot be verified", async () => {
    const provider = new FakeProvider("cleanup_failure");
    const output = await replay(provider);
    expect(output.result.cleanup).toBe("failed");
    expect(output.result.diagnostics[0]?.code)
      .toBe("REPLAY_CLEANUP_FAILED");
    expect(output.catalog).toBeUndefined();
  });
  it("requires quiescence after abort before accepting cleanup", async () => {
    const provider = new FakeProvider("late_not_quiesced");
    const output = await replay(provider, freshness(), manifestInput(5));
    expect(output.result.status).toBe("failed");
    expect(output.result.cleanup).toBe("failed");
    expect(output.result.diagnostics.map((entry) => entry.code))
      .toContain("REPLAY_CLEANUP_FAILED");
    expect(provider.cleanups).toEqual(["attempt-1"]);
  });
  it.each([
    ["identity_mismatch", "REPLAY_RUNTIME_IDENTITY_MISMATCH"],
    ["settings_mismatch", "REPLAY_RUNTIME_IDENTITY_MISMATCH"],
    ["preflight_mismatch", "REPLAY_PREFLIGHT_REJECTED"]
  ] as const)("rejects %s attestation", async (mode, code) => {
    const output = await replay(new FakeProvider(mode));
    expect(output.result.status).toBe("failed");
    expect(output.result.diagnostics[0]?.code).toBe(code);
    expect(output.catalog).toBeUndefined();
  });
  it("reports schema or safety metadata mismatch as nondeterministic", async () => {
    const schema = await replay(new FakeProvider("nondeterministic"));
    expect(schema.result.determinism).toBe("mismatch");
    expect(schema.catalog).toBeUndefined();
    const safetyProvider = new FakeProvider();
    const changedMetadata = publication();
    const service = new DatabaseReplayService(
      safetyProvider,
      freshness().check
    );
    const metadata: DatabaseReplayCatalogPublicationPolicy = {
      ...changedMetadata,
      get diagnostics(): readonly DatabaseDiagnostic[] {
        return [{
          code: "REPLAY_CATALOG_NORMALIZED",
          severity: "info",
          message: safetyProvider.attempts.length === 1
            ? "First trusted diagnostic."
            : "Changed between attempt snapshots.",
          adapterId: "impact-atlas.database.postgresql"
        }];
      }
    };
    const input = manifestInput();
    const safety = await service.replay(
      input,
      approvedPreflight(input),
      metadata
    );
    expect(safety.result.determinism).toBe("mismatch");
    expect(safety.catalog).toBeUndefined();
  });
  it.each(["same_sandbox", "same_resource_set"] as const)(
    "rejects reused isolation identity: %s",
    async (mode) => {
      const output = await replay(new FakeProvider(mode));
      expect(output.result.status).toBe("failed");
      expect(output.result.diagnostics[0]?.code)
        .toBe("REPLAY_ISOLATION_UNVERIFIED");
      expect(output.catalog).toBeUndefined();
    }
  );
  it("binds replay identity to safety metadata but not timestamps", async () => {
    const run = (metadata: DatabaseReplayCatalogPublicationPolicy) => {
      const input = manifestInput();
      return (
      new DatabaseReplayService(new FakeProvider(), freshness().check)
        .replay(input, approvedPreflight(input), metadata)
      );
    };
    const baseline = await run(publication());
    const timestampOnly = await run({
      ...publication(),
      generatedAt: "2026-07-29T00:00:00.000Z"
    });
    const safetyChange = await run(
      publication("Different trusted catalog diagnostic.")
    );
    expect(timestampOnly.result.replayId).toBe(baseline.result.replayId);
    expect(safetyChange.result.replayId).not.toBe(baseline.result.replayId);
  });
  it("does not accept sentinel cleanup for invalid attempt identity", async () => {
    let cleanupCalls = 0;
    const provider: DatabaseReplayProvider = {
      providerId: "fake.replay-provider",
      providerVersion: "1.0.0",
      createAttempt: (request) => ({
        get attemptId(): string {
          throw new Error("ATLAS_SECRET_CANARY invalid identity");
        },
        run: () => Promise.reject(new Error("must not run")),
        cleanup: () => {
          cleanupCalls += 1;
          return Promise.resolve({
            formatVersion: 1,
            manifestId: request.manifest.manifestId,
            attemptId: "invalid-attempt",
            sandboxFingerprint: "sandbox-invalid",
            resourceSetFingerprint: "resources-invalid",
            status: "verified",
            quiescence: "verified",
            remainingResources: 0
          });
        }
      })
    };
    const output = await replay(provider);
    expect(output.result.cleanup).toBe("failed");
    expect(cleanupCalls).toBe(1);
    expect(JSON.stringify(output)).not.toContain("ATLAS_SECRET_CANARY");
  });
  it("maps final freshness cancellation to cancellation", async () => {
    const controller = new AbortController();
    let calls = 0;
    const service = new DatabaseReplayService(
      new FakeProvider(),
      async () => {
        calls += 1;
        if (calls === 3) {
          controller.abort();
        }
        return true;
      }
    );
    const input = manifestInput();
    const output = await service.replay(
      input,
      approvedPreflight(input),
      publication(),
      controller.signal
    );
    expect(output.result.status).toBe("failed");
    expect(output.result.diagnostics[0]?.code).toBe("REPLAY_CANCELLED");
    expect(output.catalog).toBeUndefined();
  });
});
