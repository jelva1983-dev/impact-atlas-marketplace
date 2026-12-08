import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REQUIRED_NODE_API_EXPORTS = Object.freeze([
  "napi_call_function",
  "napi_create_async_work",
  "napi_create_error",
  "napi_create_function",
  "napi_create_object",
  "napi_create_promise",
  "napi_create_string_utf8",
  "napi_create_uint32",
  "napi_define_properties",
  "napi_delete_async_work",
  "napi_get_boolean",
  "napi_get_cb_info",
  "napi_get_global",
  "napi_get_named_property",
  "napi_get_null",
  "napi_get_undefined",
  "napi_get_value_string_utf16",
  "napi_get_version",
  "napi_object_freeze",
  "napi_queue_async_work",
  "napi_reject_deferred",
  "napi_resolve_deferred",
  "napi_set_named_property",
  "napi_throw_error",
  "napi_typeof",
  "napi_unwrap",
  "napi_wrap"
]);

function argumentsByName(argv) {
  const result = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error("Native Node kit arguments must be --name value pairs.");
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

function run(executable, args) {
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status !== 0) {
    throw new Error("Native Node kit tool failed.");
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

const args = argumentsByName(process.argv.slice(2));
const headersRoot = requiredAbsolute(args, "headers-root");
const nodeExecutable = requiredAbsolute(args, "node-exe");
const dumpbinExecutable = requiredAbsolute(args, "dumpbin");
const libExecutable = requiredAbsolute(args, "lib");
const output = requiredAbsolute(args, "output");
const headerArchive = requiredAbsolute(args, "headers-archive");
const expectedHeaderArchiveSha256 = args.get("headers-sha256");

if (
  process.platform !== "win32" ||
  process.arch !== "x64" ||
  process.version !== "v24.18.0" ||
  Number(process.versions.napi) < 10
) {
  throw new Error("Native Node kit requires Node 24.18.0 win32-x64.");
}
if (!/^[a-fA-F0-9]{64}$/u.test(expectedHeaderArchiveSha256 ?? "")) {
  throw new Error("--headers-sha256 must be an exact SHA-256 digest.");
}
await stat(output).then(
  () => {
    throw new Error("Native Node kit output must not already exist.");
  },
  () => undefined
);
const actualHeaderArchiveSha256 = await sha256(headerArchive);
if (
  actualHeaderArchiveSha256 !== expectedHeaderArchiveSha256.toLowerCase()
) {
  throw new Error("Verified Node header archive digest does not match.");
}

const nodeFacts = JSON.parse(
  run(nodeExecutable, [
    "-p",
    "JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,napi:process.versions.napi})"
  ])
);
if (
  nodeFacts.version !== "v24.18.0" ||
  nodeFacts.platform !== "win32" ||
  nodeFacts.arch !== "x64" ||
  Number(nodeFacts.napi) < 10
) {
  throw new Error("Verified Node executable does not match the build contract.");
}

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  ".."
);
const definitionFile = path.join(
  repositoryRoot,
  "native",
  "windows-private-storage",
  "node-api.def"
);
const dumpbinOutput = run(dumpbinExecutable, ["/nologo", "/exports", nodeExecutable]);
for (const name of REQUIRED_NODE_API_EXPORTS) {
  if (!new RegExp(`\\s${name}(?:\\s|$)`, "u").test(dumpbinOutput)) {
    throw new Error("Verified Node executable lacks a required Node-API export.");
  }
}

const sourceInclude = path.join(headersRoot, "include", "node");
await stat(path.join(sourceInclude, "node_api.h"));
await stat(path.join(sourceInclude, "common.gypi"));
await stat(path.join(sourceInclude, "config.gypi"));
await mkdir(path.join(output, "include"), { recursive: true });
await cp(sourceInclude, path.join(output, "include", "node"), {
  recursive: true,
  force: false,
  errorOnExist: true
});
await copyFile(
  path.join(sourceInclude, "common.gypi"),
  path.join(output, "common.gypi")
);
await copyFile(
  path.join(sourceInclude, "config.gypi"),
  path.join(output, "config.gypi")
);
await mkdir(path.join(output, "Release"), { recursive: true });
const nodeImportLibrary = path.join(output, "Release", "node.lib");
run(libExecutable, [
  "/nologo",
  "/machine:x64",
  `/def:${definitionFile}`,
  `/out:${nodeImportLibrary}`
]);
await stat(nodeImportLibrary);

const evidence = Object.freeze({
  schemaVersion: 1,
  node: nodeFacts,
  nodeExecutableSha256: await sha256(nodeExecutable),
  headerArchiveSha256: actualHeaderArchiveSha256,
  nodeApiHeaderSha256: await sha256(path.join(sourceInclude, "node_api.h")),
  commonGypiSha256: await sha256(path.join(sourceInclude, "common.gypi")),
  configGypiSha256: await sha256(path.join(sourceInclude, "config.gypi")),
  nodeApiDefinitionSha256: await sha256(definitionFile),
  nodeImportLibrarySha256: await sha256(nodeImportLibrary),
  requiredNodeApiExports: REQUIRED_NODE_API_EXPORTS
});
await writeFile(
  path.join(output, "node-kit-evidence.json"),
  `${JSON.stringify(evidence, null, 2)}\n`,
  { encoding: "utf8", flag: "wx" }
);
console.log(JSON.stringify({ output, evidence }, null, 2));
