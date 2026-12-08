import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { build } from "esbuild";

const temporaryRoot = await mkdtemp(join(tmpdir(), "impact-atlas-a6-closure-"));
const bundledVerifier = join(temporaryRoot, "verify-a6-diagnostic-closure.mjs");

try {
  await build({
    entryPoints: [resolve("scripts/verify-a6-diagnostic-closure.mjs")],
    outfile: bundledVerifier,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: false,
    logLevel: "silent"
  });
  const result = spawnSync(process.execPath, [bundledVerifier], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    windowsHide: true
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  await unlink(bundledVerifier).catch(() => undefined);
  await rmdir(temporaryRoot).catch(() => undefined);
}
