import path from "node:path";
import ts from "typescript";
import { sha256 } from "../infrastructure/hash.js";

interface DeclarationPackage {
  readonly owner?: string;
  readonly relatives?: ReadonlyMap<string, string>;
  readonly version: string;
  readonly file: string;
  readonly digest: string;
  readonly dependencies: readonly string[];
}

// The compiler host loads these files from Atlas, never from ignored consumer
// installations. An issuer must match the version of every admitted dependency.
export const declarationPackages: ReadonlyMap<string, DeclarationPackage> = new Map([
  ["@modelcontextprotocol/sdk/client/index.js", {owner: "@modelcontextprotocol/sdk",
    relatives: new Map([["../shared/protocol.js", "@modelcontextprotocol/sdk/shared/protocol.js"]]),
    version: "1.30.0", file: "dist/esm/client/index.d.ts", dependencies: [],
    digest: "94c7286929d33877f7f09c1068964028f4e69f7ca9d33c2663474d1a0c33ab2d"}],
  ["@modelcontextprotocol/sdk/shared/protocol.js", {owner: "@modelcontextprotocol/sdk",
    version: "1.30.0", file: "dist/esm/shared/protocol.d.ts", dependencies: [],
    digest: "beb2cdafa1697caece370cedc97cddc7638b2df66310193cd2ab2a76029828e8"}],
  ["@lezer/common", {version: "1.5.5", file: "dist/index.d.ts", dependencies: [],
    digest: "cd2c7883508d58ea807fa200255f8fa56544859f18aa199c7d1a8836f3011b04"}],
  ["@lezer/lr", {version: "1.4.12", file: "dist/index.d.ts", dependencies: ["@lezer/common"],
    digest: "7d470d5054929cb61ab1f1bd67cb6fab6561e6b16f33fd608138889f90d7a5ab"}],
  ["@lezer/java", {version: "1.1.5", file: "dist/index.d.ts", dependencies: ["@lezer/lr"],
    digest: "36ad2ab7e5f6342b63b28314dfb52843f8b3ee15f16bf68656a3dfcfed487cf0"}],
  ["@codincod/codemirror-lang-kotlin", {version: "0.1.1", file: "dist/index.d.ts", dependencies: ["@lezer/lr"],
    digest: "73ec7d9039e935f8c3c5ba735ecaa37311813a1aa22b20d32d5585dfdb9adea0"}],
  ["esbuild", {version: "0.28.1", file: "lib/main.d.ts", dependencies: [],
    digest: "161c8e0690c46021506e32fda85956d785b70f309ae97011fd27374c065cac9b"}]
]);

export function declarationAsset(name: string): string {
  return "atlas-" + name.replaceAll("/", "-") + ".d.ts";
}

export function readDeclarationPackage(directory: string, name: string): string {
  const entry = declarationPackages.get(name);
  if (!entry) throw new Error("Unknown declaration package.");
  const packaged = path.join(directory, declarationAsset(name));
  const native = path.basename(directory) === "lib" && path.basename(path.dirname(directory)) === "typescript";
  const file = native ? path.resolve(directory, "../..", entry.owner ?? name, entry.file) : packaged;
  const text = ts.sys.readFile(file);
  if (text === undefined || sha256(text) !== entry.digest)
    throw new Error("Missing or incompatible Atlas declaration asset: " + name);
  return text;
}
