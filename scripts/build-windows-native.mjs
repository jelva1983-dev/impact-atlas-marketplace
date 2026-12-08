import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ARTIFACT_NAME = "impact_atlas_windows_private_storage.node";
const PRODUCTION_SOURCE_ALLOWLIST = Object.freeze([
  "binding.gyp",
  "node-api.def",
  "src/addon.cc",
  "src/ancestor_policy.cc",
  "src/ancestor_policy.h",
  "src/handle_inheritance_policy.h",
  "src/pin_store.cc",
  "src/pin_store.h",
  "src/support_probe.cc",
  "src/support_probe.h"
]);
const TEST_SOURCE_ALLOWLIST = Object.freeze([
  "test/handle_inheritance_harness.cc",
  "test/policy_harness.cc"
]);
const SOURCE_ALLOWLIST = Object.freeze([
  ...PRODUCTION_SOURCE_ALLOWLIST,
  ...TEST_SOURCE_ALLOWLIST
]);
const IMPORT_ALLOWLIST = new Set([
  "advapi32.dll",
  "bcrypt.dll",
  "kernel32.dll",
  "node.exe"
]);
const EXPECTED_HEADER_ARCHIVE_SHA256 =
  "6c7d41d83c3481d2301115b8ce4a44b7d4fbfa52859b1aac14f445d460137887";
const EXPECTED_NODE_EXECUTABLE_SHA256 =
  "9a4eb5f1c29c6a2e93852ead46b999e284a6a5ca8bab4d4e241d587d025a52de";
const EXPECTED_BASELINE_COMMIT =
  "283188354528deaf7bfa945d739b528f42637b6e";

function argumentsByName(argv) {
  const result = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error("Native build arguments must be --name value pairs.");
    }
    result.set(name.slice(2), value);
  }
  return result;
}

function requiredAbsolute(args, name) {
  const value = args.get(name);
  if (value === undefined || !path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`--${name} must be an absolute path.`);
  }
  return path.resolve(value);
}

async function sha256(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

async function assertAbsent(target, label) {
  await stat(target).then(
    () => {
      throw new Error(`${label} must not already exist.`);
    },
    () => undefined
  );
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: options.cwd,
    encoding: "utf8",
    windowsHide: true,
    env: options.env
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`Native build tool failed.\n${output}`);
  }
  return output;
}

function toolVersion(executable, args, pattern, label) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    windowsHide: true
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.error !== undefined) {
    throw result.error;
  }
  const version = pattern.exec(output)?.[1];
  if (version === undefined) {
    throw new Error(`Unable to determine the exact ${label} version.`);
  }
  return version;
}

function importedDlls(dumpbinOutput) {
  const imports = new Set();
  for (const line of dumpbinOutput.split(/\r?\n/u)) {
    const match = /^\s+([A-Za-z0-9_.-]+\.(?:dll|exe))\s*$/iu.exec(line);
    if (match?.[1] !== undefined) {
      imports.add(match[1].toLowerCase());
    }
  }
  return [...imports].sort();
}

const args = argumentsByName(process.argv.slice(2));
const nodeDirectory = requiredAbsolute(args, "nodedir");
const buildDirectory = requiredAbsolute(args, "build-dir");
const stageDirectory = requiredAbsolute(args, "stage-dir");
const pythonExecutable = requiredAbsolute(args, "python");
const dumpbinExecutable = requiredAbsolute(args, "dumpbin");
const compilerExecutable = requiredAbsolute(args, "cl");
const linkerExecutable = requiredAbsolute(args, "link");
const visualStudioInstall = requiredAbsolute(args, "vs-install");
const nodeKitEvidencePath = path.join(
  nodeDirectory,
  "node-kit-evidence.json"
);
const sdkVersion = args.get("sdk-version");
const msvsVersion = args.get("msvs-version");

if (
  process.platform !== "win32" ||
  process.arch !== "x64" ||
  process.version !== "v24.18.0" ||
  Number(process.versions.napi) < 10
) {
  throw new Error("Native build requires Node 24.18.0 win32-x64.");
}
if (msvsVersion !== "2019" || sdkVersion !== "10.0.19041.0") {
  throw new Error("Native build toolchain version is not the approved contract.");
}
await assertAbsent(buildDirectory, "Native build directory");
await assertAbsent(stageDirectory, "Native stage directory");
await stat(path.join(nodeDirectory, "include", "node", "node_api.h"));
await stat(path.join(nodeDirectory, "Release", "node.lib"));
await stat(nodeKitEvidencePath);
await stat(compilerExecutable);
await stat(linkerExecutable);
const nodeKitEvidence = JSON.parse(
  await readFile(nodeKitEvidencePath, "utf8")
);
if (
  nodeKitEvidence?.schemaVersion !== 1 ||
  nodeKitEvidence?.node?.version !== "v24.18.0" ||
  nodeKitEvidence?.node?.platform !== "win32" ||
  nodeKitEvidence?.node?.arch !== "x64" ||
  Number(nodeKitEvidence?.node?.napi) !== 10 ||
  nodeKitEvidence?.headerArchiveSha256 !==
    EXPECTED_HEADER_ARCHIVE_SHA256 ||
  nodeKitEvidence?.nodeExecutableSha256 !==
    EXPECTED_NODE_EXECUTABLE_SHA256
) {
  throw new Error("Native Node kit evidence does not match the exact contract.");
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const nativeSourceRoot = path.join(
  repositoryRoot,
  "native",
  "windows-private-storage"
);
const baselineCommit = run("git", ["rev-parse", "HEAD"], {
  cwd: repositoryRoot
}).trim();
if (baselineCommit !== EXPECTED_BASELINE_COMMIT) {
  throw new Error("Native build baseline commit is not the approved commit.");
}
const baselineTree = run("git", ["rev-parse", "HEAD^{tree}"], {
  cwd: repositoryRoot
}).trim();
const sourceWorkingTreeStatus = run(
  "git",
  ["status", "--short", "--untracked-files=all"],
  { cwd: repositoryRoot }
);
const copiedSourceRoot = path.join(buildDirectory, "source");
await mkdir(copiedSourceRoot, { recursive: true });
const sourceHashes = {};
for (const relative of SOURCE_ALLOWLIST) {
  const source = path.join(nativeSourceRoot, relative);
  const destination = path.join(copiedSourceRoot, relative);
  await mkdir(path.dirname(destination), { recursive: true });
  await copyFile(source, destination);
  sourceHashes[relative] = await sha256(source);
}

const nodeGypPackage = JSON.parse(
  await readFile(
    path.join(repositoryRoot, "node_modules", "node-gyp", "package.json"),
    "utf8"
  )
);
if (nodeGypPackage.version !== "13.0.1") {
  throw new Error("Native build requires exact node-gyp 13.0.1.");
}
const nodeGypScript = path.join(
  repositoryRoot,
  "node_modules",
  "node-gyp",
  "bin",
  "node-gyp.js"
);
const toolSuppliedSource = path.join(
  repositoryRoot,
  "node_modules",
  "node-gyp",
  "src",
  "win_delay_load_hook.cc"
);
await stat(toolSuppliedSource);
const nodeGypArguments = [
  nodeGypScript,
  "rebuild",
  "--release",
  "--arch=x64",
  `--nodedir=${nodeDirectory}`,
  `--python=${pythonExecutable}`,
  `--msvs_version=${msvsVersion}`
];
const buildEnvironment = {
  ...process.env,
  VCINSTALLDIR: `${path.join(visualStudioInstall, "VC")}\\`,
  VSCMD_VER: "16.11.42",
  WindowsSDKVersion: `${sdkVersion}\\`,
  npm_config_build_from_source: "true",
  npm_config_offline: "true",
  npm_config_nodedir: nodeDirectory,
  npm_config_python: pythonExecutable,
  npm_config_msvs_version: msvsVersion
};
const buildLog = run(process.execPath, nodeGypArguments, {
  cwd: copiedSourceRoot,
  env: buildEnvironment
});
await writeFile(path.join(buildDirectory, "build-log.txt"), buildLog, {
  encoding: "utf8",
  flag: "wx"
});

const builtArtifact = path.join(
  copiedSourceRoot,
  "build",
  "Release",
  ARTIFACT_NAME
);
const artifactMetadata = await stat(builtArtifact);
if (
  !artifactMetadata.isFile() ||
  artifactMetadata.size <= 0 ||
  artifactMetadata.size > 16 * 1024 * 1024
) {
  throw new Error("Native Release artifact is missing or invalid.");
}
const artifactSha256 = await sha256(builtArtifact);
const imports = importedDlls(
  run(dumpbinExecutable, ["/nologo", "/dependents", builtArtifact])
);
if (
  imports.length === 0 ||
  imports.some((name) => !IMPORT_ALLOWLIST.has(name))
) {
  throw new Error(`Native artifact import allowlist failed: ${imports.join(",")}`);
}

const runtimeDirectory = path.join(stageDirectory, "adapters", "state");
const nativeAssetDirectory = path.join(
  runtimeDirectory,
  "native",
  "win32-x64"
);
await mkdir(nativeAssetDirectory, { recursive: true });
const stagedArtifact = path.join(nativeAssetDirectory, ARTIFACT_NAME);
await copyFile(builtArtifact, stagedArtifact);
for (const runtimeFile of [
  "windows-native-loader.js",
  "windows-native-private-storage.js"
]) {
  const runtimeSource = await readFile(
    path.join(repositoryRoot, "dist", "adapters", "state", runtimeFile),
    "utf8"
  );
  await writeFile(
    path.join(runtimeDirectory, runtimeFile),
    runtimeSource.replace(/\n\/\/# sourceMappingURL=.*\n?$/u, "\n"),
    { encoding: "utf8", flag: "wx" }
  );
}

const embeddedIdentity = Object.freeze({
  staged: true,
  artifactName: ARTIFACT_NAME,
  artifactSha256,
  artifactSize: artifactMetadata.size,
  platform: "win32",
  architecture: "x64",
  nodeVersion: "24.18.0",
  nodeApiVersion: 10
});
const identityModule = `export const windowsNativeEmbeddedBuildIdentity = Object.freeze(${JSON.stringify(embeddedIdentity, null, 2)});\n`;
await writeFile(
  path.join(runtimeDirectory, "windows-native-build-identity.js"),
  identityModule,
  { encoding: "utf8", flag: "wx" }
);

const pythonVersion = run(pythonExecutable, ["--version"]).trim();
const compilerVersion = toolVersion(
  compilerExecutable,
  ["/Bv"],
  /Optimizing Compiler Version ([0-9.]+) for x64/u,
  "MSVC compiler"
);
const linkerVersion = toolVersion(
  linkerExecutable,
  ["/?"],
  /Incremental Linker Version ([0-9.]+)/u,
  "MSVC linker"
);
if (
  !compilerVersion.startsWith("19.29.301") ||
  !linkerVersion.startsWith("14.29.301")
) {
  throw new Error("Native compiler or linker version is not approved.");
}
const manifest = Object.freeze({
  schemaVersion: 1,
  contract: "impact-atlas.windows-native-foundation-b.v1",
  artifactRelativePath: path.posix.join(
    "adapters",
    "state",
    "native",
    "win32-x64",
    ARTIFACT_NAME
  ),
  artifact: {
    name: ARTIFACT_NAME,
    size: artifactMetadata.size,
    sha256: artifactSha256,
    importedDlls: imports
  },
  runtime: {
    node: process.version,
    nodeApi: process.versions.napi,
    platform: process.platform,
    architecture: process.arch
  },
  toolchain: {
    nodeGyp: nodeGypPackage.version,
    python: pythonVersion,
    compiler: {
      version: compilerVersion,
      sha256: await sha256(compilerExecutable)
    },
    linker: {
      version: linkerVersion,
      sha256: await sha256(linkerExecutable)
    },
    msvs: msvsVersion,
    visualStudioInstall,
    windowsSdk: sdkVersion,
    nodeKitEvidenceSha256: await sha256(nodeKitEvidencePath)
  },
  build: {
    configuration: "Release",
    command: [process.execPath, ...nodeGypArguments],
    baselineCommit,
    baselineTree,
    sourceWorkingTreeStatusSha256: createHash("sha256")
      .update(sourceWorkingTreeStatus)
      .digest("hex"),
    sourceAllowlist: PRODUCTION_SOURCE_ALLOWLIST,
    testSourceAllowlist: TEST_SOURCE_ALLOWLIST,
    sourceHashes,
    sourceContentSha256: createHash("sha256")
      .update(JSON.stringify(sourceHashes))
      .digest("hex"),
    toolSuppliedSources: {
      "node-gyp/src/win_delay_load_hook.cc": await sha256(
        toolSuppliedSource
      )
    },
    packageLockSha256: await sha256(
      path.join(repositoryRoot, "package-lock.json")
    ),
    buildLogSha256: await sha256(
      path.join(buildDirectory, "build-log.txt")
    ),
    hardening: [
      "C++17",
      "/W4",
      "/WX",
      "/sdl",
      "/guard:cf",
      "/DYNAMICBASE",
      "/NXCOMPAT",
      "/HIGHENTROPYVA",
      "/Brepro",
      "/INCREMENTAL:NO",
      "/OPT:REF",
      "/OPT:ICF",
      "static release CRT",
      "RTTI disabled",
      "exceptions enabled"
    ]
  },
  embeddedIdentity
});
const manifestPath = path.join(
  nativeAssetDirectory,
  "impact_atlas_windows_private_storage.provenance.json"
);
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
  encoding: "utf8",
  flag: "wx"
});
console.log(
  JSON.stringify(
    {
      buildDirectory,
      stageDirectory,
      stagedArtifact,
      manifestPath,
      artifact: manifest.artifact,
      toolchain: manifest.toolchain
    },
    null,
    2
  )
);
