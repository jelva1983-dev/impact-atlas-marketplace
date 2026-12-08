import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { declarationAsset, declarationPackages, readDeclarationPackage } from "../dist/core/extraction/typescript-declaration-catalog.js";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, "..");
const sourcePlugin = path.join(
  projectRoot,
  "src",
  "plugins",
  "impact-atlas"
);
const outputPluginsRoot = path.join(projectRoot, "dist", "plugins");
const outputPlugin = path.join(outputPluginsRoot, "impact-atlas");

if (
  path.dirname(outputPlugin) !== outputPluginsRoot ||
  path.basename(outputPlugin) !== "impact-atlas"
) {
  throw new Error("Refusing to replace an unexpected plugin output path.");
}

const needleWorker = path.join(projectRoot, "src", "adapters", "needle3", "rank-symbols.py");

// Keep lazy analyzer code in its own chunks. Shared error classes and the SDK
// must have exactly one module instance on either side of the dynamic import.
const serverDirectory = path.join(outputPlugin, "server");
// In a bundle TypeScript resolves its standard declaration files next to the
// executing module. Both entry points can build graphs in a standalone install.
const tsLib = path.join(projectRoot, "node_modules", "typescript", "lib");
const declarationFiles = (await readdir(tsLib)).filter(file =>
  file === "typescript.d.ts" || /^lib(?:\.[a-z0-9.]+)?\.d\.ts$/u.test(file)).sort();

async function publishFile(destination, contents) {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: "wx" });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readExistingFile(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function publishPluginFiles(source, destination) {
  await mkdir(destination, { recursive: true });
  const items = await readdir(source, { withFileTypes: true });
  await Promise.all(items.map(async item => {
    const input = path.join(source, item.name);
    const output = path.join(destination, item.name);
    if (item.isDirectory()) await publishPluginFiles(input, output);
    else if (item.isFile()) await publishFile(output, await readFile(input));
    else throw new Error(`Unexpected plugin input ${input}.`);
  }));
}

const server = await build({
  entryPoints: [path.join(projectRoot, "dist", "adapters", "mcp", "stdio-server.js")],
  outdir: serverDirectory,
  outExtension: { ".js": ".mjs" },
  chunkNames: "chunk-[hash]",
  write: false,
  bundle: true,
  absWorkingDir: projectRoot,
  metafile: true,
  splitting: true,
  platform: "node",
  target: "node24",
  format: "esm",
  banner: { js: [
    'import { createRequire as atlasCreateRequire } from "node:module";',
    'const require = atlasCreateRequire(import.meta.url);',
    'const __filename = import.meta.filename, __dirname = import.meta.dirname;'
  ].join("\n") },
  minify: true,
  legalComments: "eof",
  sourcemap: false
});
const hook = await build({
  entryPoints: [
    path.join(projectRoot, "dist", "adapters", "hooks", "refresh-hook.js")
  ],
  outfile: path.join(outputPlugin, "hooks", "refresh.cjs"),
  write: false,
  define: { "import.meta.dirname": "__dirname" },
  bundle: true,
  absWorkingDir: projectRoot,
  metafile: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  minify: true,
  legalComments: "eof",
  sourcemap: false
});

if (!server.outputFiles.some(file => path.basename(file.path) === "stdio-server.mjs") || hook.outputFiles.length !== 1) {
  throw new Error("Missing Impact Atlas plugin entry point.");
}

const declarations = await Promise.all(declarationFiles.map(async name => ({ name, contents: await readFile(path.join(tsLib, name)) })));
for (const name of declarationPackages.keys()) {
  const asset = declarationAsset(name);
  declarations.push({name: asset, contents: Buffer.from(readDeclarationPackage(tsLib, name))});
  const license = name === "esbuild" ? "LICENSE.md" : "LICENSE";
  const owner = declarationPackages.get(name).owner ?? name;
  declarations.push({name: asset + ".LICENSE", contents: await readFile(path.join(projectRoot, "node_modules", owner, license))});
}
for (const name of ["LICENSE.txt", "ThirdPartyNoticeText.txt"]) {
  const contents = await readFile(path.join(tsLib, "..", name));
  declarations.push({ name: `typescript-${name}`, contents });
}
const bundledPackagePaths = new Set();
for (const result of [server, hook]) {
  for (const output of Object.values(result.metafile.outputs)) {
    for (const [file, input] of Object.entries(output.inputs)) {
      if (!input.bytesInOutput) continue;
      const parts = file.split(/[\\/]/u);
      const modules = parts.lastIndexOf("node_modules");
      if (modules < 0) continue;
      const packageEnd = modules + (parts[modules + 1].startsWith("@") ? 3 : 2);
      bundledPackagePaths.add(path.resolve(projectRoot, ...parts.slice(0, packageEnd)));
    }
  }
}

const notices = ["# Bundled third-party packages"];
for (const directory of [...bundledPackagePaths].sort()) {
  const metadata = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter(item => item.isFile() && /^(?:licen[cs]e|copying|notice|thirdpartynoticetext)(?:[._-].*)?$/iu.test(item.name))
    .map(item => item.name)
    .sort();
  if (!names.some(name => /^(?:licen[cs]e|copying)/iu.test(name))) {
    throw new Error("Missing bundled package license for " + metadata.name);
  }
  notices.push("## " + metadata.name + " " + metadata.version);
  for (const name of names) {
    notices.push("### " + name, (await readFile(path.join(directory, name), "utf8")).trim());
  }
}
const files = new Map([
  ["THIRD_PARTY_NOTICES.md", Buffer.from(notices.join("\n\n") + "\n")],
  ...server.outputFiles.map(file => [`server/${path.basename(file.path)}`, file.contents]),
  ["server/rank-symbols.py", await readFile(needleWorker)],
  ["hooks/refresh.cjs", hook.outputFiles[0].contents],
  ...declarations.flatMap(({ name, contents }) => [[`server/${name}`, contents], [`hooks/${name}`, contents]])
]);
const digest = createHash("sha256");
for (const name of [...files.keys()].sort()) {
  const contents = files.get(name);
  digest.update(`${name}\0${contents.byteLength}\0`).update(contents);
}
const release = digest.digest("hex");
const releaseDirectory = path.join(outputPlugin, "releases", release);
for (const directory of ["server", "hooks"]) await mkdir(path.join(releaseDirectory, directory), { recursive: true });
await Promise.all([...files].map(([name, contents]) => publishFile(path.join(releaseDirectory, name), contents)));
await publishPluginFiles(sourcePlugin, outputPlugin);
await publishFile(path.join(outputPlugin, "LICENSE"), await readFile(path.join(projectRoot, "LICENSE")));
await mkdir(serverDirectory, { recursive: true });
await publishFile(path.join(projectRoot, "dist", "adapters", "needle3", "rank-symbols.py"), files.get("server/rank-symbols.py"));

// Both launchers select the same complete release. A running MCP connection
// keeps its own analyzer chunks, declarations and optional worker after rebuilds.
const launcher = [
  'const { readFileSync } = require("node:fs");',
  'const path = require("node:path");',
  'let release;',
  'try { release = JSON.parse(readFileSync(path.join(__dirname, "..", "release.json"), "utf8")); }',
  'catch (error) { if (error.code !== "ENOENT") throw error; }',
  'if (release !== undefined && (typeof release !== "string" || !/^[a-f0-9]{64}$/.test(release))) {',
  '  throw new Error("Invalid Impact Atlas release.");',
  '}'
].join("\n");
const serverLauncher = launcher + '\nimport(release ? `../releases/${release}/server/stdio-server.mjs` : "./stdio-server-legacy.cjs");\n';
const hookLauncher = launcher + '\nrequire(release ? `../releases/${release}/hooks/refresh.cjs` : "./refresh-legacy.cjs");\n';
const serverLauncherPath = path.join(serverDirectory, "stdio-server.cjs");
const hookLauncherPath = path.join(outputPlugin, "hooks", "refresh.cjs");
const releasePointer = path.join(outputPlugin, "release.json");
const [existingServer, existingHook, currentRelease] = await Promise.all([
  readExistingFile(serverLauncherPath), readExistingFile(hookLauncherPath), readExistingFile(releasePointer)
]);
// During the first upgrade, preserve the legacy launchers until the first
// complete release is visible, including after a failed pointer replacement.
if (currentRelease === undefined) {
  if (existingServer !== undefined && existingServer !== serverLauncher) {
    await publishFile(path.join(serverDirectory, "stdio-server-legacy.cjs"), existingServer);
  }
  if (existingHook !== undefined && existingHook !== hookLauncher) {
    await publishFile(path.join(outputPlugin, "hooks", "refresh-legacy.cjs"), existingHook);
  }
}
await Promise.all([
  existingServer === serverLauncher ? undefined : publishFile(serverLauncherPath, serverLauncher),
  existingHook === hookLauncher ? undefined : publishFile(hookLauncherPath, hookLauncher)
]);
await publishFile(releasePointer, `${JSON.stringify(release)}\n`);
