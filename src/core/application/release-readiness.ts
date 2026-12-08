import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";

const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,159}$/);
const observed = z
  .object({
    check: label,
    result: z.enum(["pass", "fail"]),
    observedAt: z.iso.datetime(),
    source: label,
    correlationId: label.optional(),
  })
  .strict();
const payload = z
  .object({
    version: z.literal(1),
    projectId: label,
    revision: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    environment: label,
    deployment: label,
    observations: z.array(observed).max(512),
  })
  .strict();
export const releaseEnvelope = z
  .object({
    payload: z
      .string()
      .min(1)
      .max(128000)
      .regex(/^[A-Za-z0-9_-]+$/),
    signature: z
      .string()
      .regex(/^[A-Za-z0-9_-]{86}$/)
      .optional(),
  })
  .strict();

export function releaseReadiness(
  target: {
    projectId: string;
    revision: string;
    environment: string;
    deployment: string;
  },
  envelope: unknown,
  trustedKey: string | undefined,
  stages: readonly string[] = [],
  now = Date.now(),
  maxAgeMs = 24 * 60 * 60 * 1000,
  trustedDigest?: string,
  requirements: readonly string[] = [
    "schema",
    "migrations",
    "configuration",
    "client_versions",
  ],
) {
  label.parse(target.environment);
  label.parse(target.deployment);
  if (stages.length > 20 || new Set(stages).size !== stages.length)
    throw new Error("Expected up to 20 distinct ordered runtime stages.");
  stages.forEach((s) => label.parse(s));
  if (
    !requirements.length ||
    requirements.length > 32 ||
    new Set(requirements).size !== requirements.length
  )
    throw new Error("Expected 1 to 32 distinct release prerequisites.");
  requirements.forEach((r) => label.parse(r));
  const required = requirements;
  const unchecked = (reason: string) => ({
    target,
    verdict: "unverified" as const,
    reason,
    checks: required.map((check) => ({ check, status: "missing" })),
    runtime: { stages, verified: false, correlationId: null as string | null, observedPrefix: [] as string[], nextMissingStage: stages[0] ?? null },
  });
  if (!envelope) return unchecked("missing_environment_evidence");
  const parsed = releaseEnvelope.safeParse(envelope);
  if (!parsed.success) return unchecked("invalid_envelope");
  const bytes = Buffer.from(parsed.data.payload, "base64url");
  const pinned =
    trustedDigest !== undefined &&
    /^[0-9a-f]{64}$/.test(trustedDigest) &&
    createHash("sha256").update(bytes).digest("hex") === trustedDigest;
  if (!pinned)
    try {
      if (!trustedKey || !parsed.data.signature)
        return unchecked("missing_attestation");
      const key = createPublicKey(trustedKey);
      if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(
          null,
          bytes,
          key,
          Buffer.from(parsed.data.signature, "base64url"),
        )
      )
        return unchecked("signature_unverified");
    } catch {
      return unchecked("signature_unverified");
    }
  let receipt;
  try {
    receipt = payload.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    return unchecked("invalid_signed_payload");
  }
  if (
    receipt.projectId !== target.projectId ||
    receipt.revision !== target.revision ||
    receipt.environment !== target.environment ||
    receipt.deployment !== target.deployment
  )
    return unchecked("target_mismatch");
  const valid = receipt.observations.filter((o) => {
    const time = Date.parse(o.observedAt);
    return time <= now && now - time <= maxAgeMs;
  });
  const checks = required.map((check) => {
    const matches = valid.filter((o) => o.check === check);
    return {
      check,
      status: matches.some((o) => o.result === "fail")
        ? "failed"
        : matches.length
          ? "confirmed"
          : "missing",
      observations: matches,
    };
  });
  const correlations = new Set(
    valid.flatMap((o) => (o.correlationId ? [o.correlationId] : [])),
  );
  let correlationId: string | null = null;
  let longestPrefix = 0;
  for (const id of correlations) {
    let prefix = 0;
    let last = -Infinity;
    const complete = stages.every((stage) => {
      const ordered = valid
        .filter((o) => o.correlationId === id && o.check === stage)
        .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
      if (ordered.some((o) => o.result === "fail")) return false;
      const event = ordered.find(
        (o) => o.result === "pass" && Date.parse(o.observedAt) > last,
      );
      if (!event) return false;
      prefix++;
      last = Date.parse(event.observedAt);
      return true;
    });
    longestPrefix = Math.max(longestPrefix, prefix);
    if (complete && stages.length) {
      correlationId = id;
      break;
    }
  }
  const blocked =
    checks.some((c) => c.status === "failed") ||
    valid.some((o) => stages.includes(o.check) && o.result === "fail");
  const ready =
    checks.every((c) => c.status === "confirmed") &&
    (!stages.length || correlationId !== null);
  return {
    target,
    verdict: blocked ? "blocked" : ready ? "verified" : "unverified",
    reason: pinned
      ? "pinned_environment_observations"
      : "signed_environment_observations",
    checks,
    runtime: { stages, verified: correlationId !== null, correlationId, observedPrefix: stages.slice(0, longestPrefix), nextMissingStage: stages[longestPrefix] ?? null },
  };
}
