import type { DatabaseEngineIdentity } from "./database-ir.js";

const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

function text(value: string, label: string): string {
  if (
    value.trim().length === 0 ||
    value.length > 512 ||
    CONTROL_CHARACTER.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

export function normalizeDatabaseEngine(
  engine: DatabaseEngineIdentity | undefined
): DatabaseEngineIdentity | undefined {
  if (engine === undefined) {
    return undefined;
  }
  return {
    version: text(engine.version, "Database engine version"),
    ...(engine.edition === undefined
      ? {}
      : { edition: text(engine.edition, "Database engine edition") }),
    ...(engine.runtimeFingerprint === undefined
      ? {}
      : {
        runtimeFingerprint: text(
          engine.runtimeFingerprint,
          "Database engine runtime fingerprint"
        )
      })
  };
}
