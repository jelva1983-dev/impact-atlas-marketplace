const RUNTIME_REFERENCE =
  /^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,255}@sha256:([a-f0-9]{64})$/u;
const SETTING_NAME = /^[a-z][a-z0-9_.-]{0,127}$/u;
const SENSITIVE_SETTING =
  /(?:api.?key|access.?key|private.?key|connection|credential|dsn|password|passwd|secret|token|url|uri|auth|user|role|cert|sslkey)/iu;

export function validateReplayRuntimeReference(
  reference: string,
  digest: string
): string {
  const match = RUNTIME_REFERENCE.exec(reference);
  if (match?.[1] !== digest) {
    throw new TypeError(
      "Replay runtime reference must end with its exact SHA-256 digest."
    );
  }
  return reference;
}

export function validateReplaySettingName(name: string): string {
  if (!SETTING_NAME.test(name) || SENSITIVE_SETTING.test(name)) {
    throw new TypeError(
      "Replay engine settings require a safe non-credential name."
    );
  }
  return name;
}
