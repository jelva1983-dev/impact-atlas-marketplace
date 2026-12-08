import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Creates a test fixture base under the current temporary directory and
 * returns its native filesystem identity. Callers retain cleanup ownership.
 */
export function createCanonicalTemporaryRoot(prefix: string): string {
  const rawRoot = mkdtempSync(path.join(tmpdir(), prefix));
  return realpathSync.native(rawRoot);
}
