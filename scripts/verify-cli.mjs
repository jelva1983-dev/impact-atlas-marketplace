import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const cliPath = path.join(projectRoot, "dist", "cli", "index.js");
const expectedVersion = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8")).version;
const doctor = JSON.parse(execFileSync(process.execPath, [cliPath, "doctor"], { encoding: "utf8" }));
if (doctor.version !== expectedVersion) throw new Error("CLI version differs from package.json.");

function temporaryRoot(prefix) {
  return realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
}

const fixtureRoot = temporaryRoot("impact-atlas-cli-repo-");
const stateHome = temporaryRoot("impact-atlas-cli-state-");
const explicitDirectory = temporaryRoot("impact-atlas-cli-explicit-");
const explicitState = path.join(explicitDirectory, "atlas.sqlite");

function git(...args) {
  execFileSync("git", args, {
    cwd: fixtureRoot,
    stdio: "ignore"
  });
}

function run(arguments_, expectedStatus = 0) {
  const result = spawnSync(
    process.execPath,
    [cliPath, ...arguments_],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        IMPACT_ATLAS_STATE_HOME: stateHome
      },
      maxBuffer: 2 * 1024 * 1024
    }
  );
  if (result.status !== expectedStatus) {
    throw new Error(
      `CLI ${JSON.stringify(arguments_)} exited ${String(result.status)}.\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    );
  }
  return result;
}

function json(result) {
  return JSON.parse(result.stdout);
}

try {
  git("init");
  git("config", "user.email", "atlas@example.invalid");
  git("config", "user.name", "Impact Atlas CLI Verification");
  mkdirSync(path.join(fixtureRoot, "src"));
  mkdirSync(path.join(fixtureRoot, "supabase", "migrations"), {
    recursive: true
  });
  writeFileSync(
    path.join(fixtureRoot, "src", "index.ts"),
    [
      "import { createClient } from '@supabase/supabase-js';",
      "const database = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "const selectedRelation = process.env.SELECTED_RELATION;",
      "database.from(selectedRelation).select('*');",
      "database.from('private_fixture_relation').select('*');",
      "export const verified = true;",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    path.join(fixtureRoot, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { "@supabase/supabase-js": "2.57.0" }
    }),
    "utf8"
  );
  writeFileSync(
    path.join(
      fixtureRoot,
      "supabase",
      "migrations",
      "202608160001_anchor.sql"
    ),
    "create table public.fixture_anchor (id bigint primary key);\n",
    "utf8"
  );
  writeFileSync(path.join(fixtureRoot, "src", "consumer.ts"), "import './index';\n", "utf8");
  git("add", ".");
  git("commit", "-m", "fixture");

  const initial = json(
    run(["status", "--root", fixtureRoot])
  );
  if (initial.indexed !== false || readdirSync(stateHome).length !== 0) {
    throw new Error("CLI status created state for an unindexed workspace.");
  }

  const indexed = json(
    run(["index", "--root", fixtureRoot, "--full"])
  );
  if (
    indexed.published !== true ||
    indexed.databaseReferenceDiagnostics?.totalCount !== 2 ||
    readdirSync(stateHome).length === 0 ||
    existsSync(path.join(fixtureRoot, ".atlas"))
  ) {
    throw new Error("CLI default state ownership verification failed.");
  }
  const files = json(run(["diagnose", "src/index.ts", "--files", "--root", fixtureRoot]));
  if (files.selection !== "resolved" || !files.impact.files.some(row => row.path === "src/consumer.ts"))
    throw new Error("CLI file diagnosis lost its importing consumer.");
  const status = json(run(["status", "--root", fixtureRoot]));
  if (
    status.indexed !== true ||
    status.databaseReferenceDiagnostics?.totalCount !== 2 ||
    JSON.stringify(status.databaseReferenceDiagnostics).includes(
      "private_fixture_relation"
    )
  ) {
    throw new Error("CLI did not read its application-owned generation.");
  }
  const calibration = json(
    run(["calibration", "--root", fixtureRoot])
  );
  if (
    calibration.calibrated !== true ||
    calibration.calibration?.identity?.profileId !== "node:development"
  ) {
    throw new Error("CLI did not read its persisted workspace calibration.");
  }

  const explicit = json(
    run([
      "index",
      "--root",
      fixtureRoot,
      "--state",
      explicitState,
      "--full"
    ])
  );
  if (explicit.published !== true || !existsSync(explicitState)) {
    throw new Error("CLI absolute explicit state verification failed.");
  }
  const explicitStatus = json(
    run([
      "status",
      "--root",
      fixtureRoot,
      "--state",
      explicitState
    ])
  );
  if (explicitStatus.indexed !== true) {
    throw new Error("CLI could not read its explicit state.");
  }

  const relative = run(
    [
      "status",
      "--root",
      fixtureRoot,
      "--state",
      "relative-atlas.sqlite"
    ],
    1
  );
  if (!relative.stderr.includes("absolute filesystem path")) {
    throw new Error("CLI did not reject a relative explicit state path.");
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        defaultState: "application-owned",
        explicitAbsoluteState: "accepted",
        explicitRelativeState: "rejected",
        repositoryLocalState: "absent",
        indexed: status.indexed,
        calibrated: calibration.calibrated
      },
      null,
      2
    )}\n`
  );
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(stateHome, { recursive: true, force: true });
  rmSync(explicitDirectory, { recursive: true, force: true });
}
