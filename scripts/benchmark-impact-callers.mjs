// Compare direct application callers against an independently verified file list.
import { readFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AtlasMcpService } from "../dist/adapters/mcp/atlas-mcp-service.js";

const [rootArg, casesPath] = process.argv.slice(2);
if (!rootArg || !casesPath)
  throw new Error(
    "Usage: node scripts/benchmark-impact-callers.mjs <workspace> <cases.json>",
  );
const root = path.resolve(rootArg);
const cases = JSON.parse(readFileSync(casesPath, "utf8"));
const service = new AtlasMcpService({
  authorizedRoots: [root],
  stateLocation: process.env.IMPACT_ATLAS_STATE_HOME
    ? { stateHome: process.env.IMPACT_ATLAS_STATE_HOME }
    : {},
  relationDiagnosticMode: process.env.IMPACT_ATLAS_RELATION_DIAGNOSTICS_MODE,
});
const metrics = (files, expected) => ({
  files,
  misses: expected.filter((p) => !files.includes(p)),
  falsePositives: files.filter((p) => !expected.includes(p)),
});
function verifyCandidates(paths) {
  const list = [...new Set(paths)].sort();
  for (const file of list) {
    const absolute = path.resolve(root, file);
    if (!absolute.startsWith(root + path.sep))
      throw new Error("Candidate path escaped workspace.");
    readFileSync(absolute);
  }
  return list;
}
try {
  const open = performance.now();
  const status = service.status({ root });
  if (
    status.generationCompatibility !== "compatible" ||
    status.scope.overlayFreshness !== "fresh"
  )
    throw new Error("A fresh compatible generation is required.");
  const openMs = performance.now() - open;
  const reports = [];
  for (const c of cases) {
    const lexicalStart = performance.now();
    let buffer;
    try {
      buffer = execFileSync(
        "git",
        [
          "-c",
          "safe.directory=" + root.replaceAll("\\", "/"),
          "-C",
          root,
          "grep",
          "-Ilz",
          "-F",
          "-e",
          c.term,
          "--",
          ...c.scopes,
        ],
        { maxBuffer: 8 * 1024 * 1024 },
      );
    } catch (err) {
      if (err.status !== 1) throw err;
      buffer = Buffer.alloc(0);
    }
    const lexical = verifyCandidates(
      buffer.toString("utf8").split("\0").filter(Boolean),
    );
    const lexicalMs = performance.now() - lexicalStart;
    const atlas = [];
    for (let run = 0; run < 2; run++) {
      const start = performance.now();
      const receipt = service.explain({
        root,
        entityId: c.locator,
        maxResults: 200,
      });
      const paths = receipt.incoming
        .filter((e) => ["calls", "executes"].includes(e.relation))
        .flatMap((e) =>
          e.evidence.flatMap((x) =>
            !x.stale &&
            x.location &&
            c.scopes.some((scope) => x.location.path.startsWith(scope + "/"))
              ? [x.location.path]
              : [],
          ),
        );
      const files = verifyCandidates(paths);
      atlas.push({
        ...metrics(files, c.expected),
        wallMs: Math.round(performance.now() - start),
        truncated: receipt.traversal.truncated,
      });
    }
    reports.push({
      locator: c.locator,
      oracle: c.expected,
      lexical: {
        ...metrics(lexical, c.expected),
        wallMs: Math.round(lexicalMs),
      },
      atlas,
    });
  }
  console.log(
    JSON.stringify({
      revision: status.scope.revision,
      snapshot: status.snapshotId,
      openMs: Math.round(openMs),
      reports,
    }),
  );
} finally {
  service.close();
}
