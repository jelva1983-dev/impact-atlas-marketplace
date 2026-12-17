import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pathToFileURL } from "node:url";

import {
  atlasMcpInstructions,
  createAtlasMcpServer
} from "../../src/adapters/mcp/atlas-mcp-server.js";
import { AtlasMcpService, type AtlasMcpServiceOptions } from
  "../../src/adapters/mcp/atlas-mcp-service.js";
import { atlasToolNames } from "../../src/adapters/mcp/tool-contracts.js";
import { SqliteAtlasStore } from "../../src/adapters/sqlite/index.js";
import {
  atlasRefreshOutputSchema
} from "../../src/adapters/mcp/tool-schemas.js";
import { createCanonicalTemporaryRoot } from
  "../helpers/canonical-temporary-root.js";

interface ConnectedAtlas {
  readonly client: Client;
  readonly stateHome: string;
  readonly setRoots: (roots: readonly string[]) => void;
  readonly close: () => Promise<void>;
}

const temporaryRoots: string[] = [];
const connections: ConnectedAtlas[] = [];

afterEach(async () => {
  while (connections.length > 0) {
    await connections.pop()?.close();
  }
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function fixture(): string {
  const root = createCanonicalTemporaryRoot("impact-atlas-mcp-");
  temporaryRoots.push(root);
  initializeFixture(root);
  return root;
}

function initializeFixture(root: string): void {
  git(root, ["init"]);
  git(root, ["config", "user.email", "atlas@example.invalid"]);
  git(root, ["config", "user.name", "Impact Atlas"]);
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(
    path.join(root, "src", "dependency.ts"),
    "export function dependency(): string { return 'ok'; }\n",
    "utf8"
  );
  writeFileSync(
    path.join(root, "src", "entry.ts"),
    [
      "import { dependency } from './dependency.js';",
      "export function entry(): string { return dependency(); }",
      ""
    ].join("\n"),
    "utf8"
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "fixture"]);
}

function addDatabaseDiagnosticFixture(root: string): void {
  mkdirSync(path.join(root, "supabase", "migrations"), { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { "@supabase/supabase-js": "2.57.0" }
    }),
    "utf8"
  );
  writeFileSync(
    path.join(root, "src", "database.ts"),
    [
      "import { createClient } from '@supabase/supabase-js';",
      "const database = createClient('https://fixture.invalid', process.env.SUPABASE_ANON_KEY);",
      "const selectedRelation = process.env.SELECTED_RELATION;",
      "database.from(selectedRelation).select('*');",
      "database.from('private_fixture_relation').select('*');",
      ""
    ].join("\n"),
    "utf8"
  );
  writeFileSync(
    path.join(root, "supabase", "migrations", "202608160001_anchor.sql"),
    "create table public.fixture_anchor (id bigint primary key);\n",
    "utf8"
  );
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "database diagnostics fixture"]);
}

async function connect(
  initialRoots: readonly string[] = [],
  existingStateHome?: string,
  advertiseRoots = true,
  relationDiagnosticMode?: AtlasMcpServiceOptions["relationDiagnosticMode"]
): Promise<ConnectedAtlas> {
  const stateHome =
    existingStateHome ??
    createCanonicalTemporaryRoot("impact-atlas-mcp-state-");
  if (existingStateHome === undefined) {
    temporaryRoots.push(stateHome);
  }
  let roots = initialRoots;
  const service = new AtlasMcpService({
    stateLocation: { stateHome },
    ...(relationDiagnosticMode === undefined ? {} : { relationDiagnosticMode })
  });
  const atlas = createAtlasMcpServer(service);
  const client = new Client(
    { name: "impact-atlas-test", version: "1.0.0" },
    {
      capabilities: advertiseRoots
        ? { roots: { listChanged: true } }
        : {}
    }
  );
  if (advertiseRoots) {
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: roots.map((root) => ({
        uri: pathToFileURL(root).href
      }))
    }));
  }
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await atlas.server.connect(serverTransport);
  await client.connect(clientTransport);
  let closed = false;
  const connected = {
    client,
    stateHome,
    setRoots: (nextRoots: readonly string[]) => {
      roots = nextRoots;
    },
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      await client.close();
      atlas.service.close();
    }
  };
  connections.push(connected);
  return connected;
}

function structured(result: unknown): Record<string, unknown> {
  const content =
    typeof result === "object" && result !== null
      ? (result as {
          readonly structuredContent?:
            | Record<string, unknown>
            | undefined;
        }).structuredContent
      : undefined;
  expect(content).toBeDefined();
  return content ?? {};
}

describe("Impact Atlas MCP server", () => {
  it("negotiates tool capabilities, instructions, schemas, and annotations", async () => {
    const { client } = await connect();

    const version=JSON.parse(readFileSync("package.json","utf8")).version;
    const plugin=JSON.parse(readFileSync("src/plugins/impact-atlas/.codex-plugin/plugin.json","utf8"));
    expect(plugin.version).toBe(version);
    expect(client.getServerVersion()).toEqual({name:"impact-atlas",version});
    expect(client.getServerCapabilities()?.tools).toBeDefined();
    expect(client.getInstructions()).toBe(atlasMcpInstructions);

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(atlasToolNames);
    for (const tool of listed.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.readOnlyHint).toBe(
        tool.name !== "atlas_refresh"
      );
    }
  });

  it("reports contention before indexing and recovers without a parallel refresh", async () => {
    const root = fixture();
    const {client,stateHome} = await connect([root]);
    const {discoverGitWorkspace} = await import("../../src/core/workspace/git-workspace.js");
    const {prepareAtlasStateLocation,reserveRefresh} = await import("../../src/adapters/sqlite/atlas-state-location.js");
    const location = prepareAtlasStateLocation(discoverGitWorkspace(root).identity, {stateHome});
    const release = reserveRefresh(location);
    expect(release).toBeDefined();
    try {
      const result = await client.callTool({name:"atlas_refresh",arguments:{root}});
      expect(structured(result)).toMatchObject({ok:false,error:{code:"PROJECT_LOCKED",retryable:true}});
    } finally {release?.();}
    expect(structured(await client.callTool({name:"atlas_refresh",arguments:{root}})).ok).toBe(true);
  });

  it("reports an unindexed workspace truthfully without requiring hooks", async () => {
    const root = fixture();
    const { client, stateHome } = await connect([root]);
    expect(readdirRecursive(stateHome)).toEqual([]);

    const result = await client.callTool({
      name: "atlas_status",
      arguments: { root }
    });
    const envelope = structured(result);
    expect(envelope.ok).toBe(true);
    const data = envelope.data as Record<string, unknown>;
    expect(data.indexed).toBe(false);
    expect(data.generationCompatibility).toBe("not_indexed");
    expect(data.completeness).toMatchObject({
      state: "incomplete",
      verdict: "incomplete"
    });
    expect(data.capabilities).toMatchObject({
      extractorVersions: { "typescript-ast": expect.any(String) },
      apiVersion: "1",
      transport: "stdio",
      hooksRequired: false
    });
    expect(readdirRecursive(stateHome)).toEqual([]);
    expect(pathExists(path.join(root, ".atlas"))).toBe(false);
  });

  it("refreshes, publishes, and serves every read tool end to end", async () => {
    const root = fixture();
    const { client } = await connect([root]);

    const refresh = await client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    });
    expect(refresh.isError).not.toBe(true);
    const refreshEnvelope = structured(refresh);
    expect(refreshEnvelope).toMatchObject({
      ok: true,
      data: { published: true }
    });
    const refreshData = refreshEnvelope.data as {
      readonly completeness: { readonly state: string };
      readonly scope: {
        readonly extractors: ReadonlyArray<Record<string, unknown>>;
      };
      readonly statistics: Readonly<Record<string, unknown>>;
      readonly snapshotId: string;
      readonly refreshProvenance: Readonly<Record<string, unknown>>;
    };
    expect(atlasRefreshOutputSchema.safeParse(refreshEnvelope).success).toBe(
      true
    );
    expect(refreshData.scope.extractors.length).toBeGreaterThan(0);
    for (const extractor of refreshData.scope.extractors) {
      expect(Object.keys(extractor).sort()).toEqual(
        ["detail", "extractorId", "extractorVersion", "status", "subject"]
          .filter((key) => key in extractor)
          .sort()
      );
      expect(extractor).not.toHaveProperty("semanticIdentity");
    }
    expect(refreshData.statistics).not.toHaveProperty("performance");
    expect(refreshData.refreshProvenance).toMatchObject({
      schemaVersion: "impact-atlas.refresh-provenance.v1",
      candidateGenerationId: refreshData.snapshotId,
      publishedSnapshotId: refreshData.snapshotId,
      currentPointerResult: "published_snapshot_current",
      failureStage: "NONE",
      failureCode: "NONE",
      anotherPublisherWon: false,
      superseded: false,
      databaseSemanticIdentityVersion: "1",
      databaseCatalogGraphVersion: "6"
    });
    const expectedCompleteness = refreshData.completeness.state;

    const status = structured(
      await client.callTool({
        name: "atlas_status",
        arguments: { root }
      })
    );
    expect(status).toMatchObject({
      ok: true,
      data: { indexed: true }
    });
    expect((status.data as {
      readonly statistics: Readonly<Record<string, unknown>>;
    }).statistics).not.toHaveProperty("performance");
    expect(JSON.stringify(status)).not.toContain("semanticIdentity");

    const impact = structured(
      await client.callTool({
        name: "atlas_impact",
        arguments: { root, paths: ["src/dependency.ts"] }
      })
    );
    expect(impact).toMatchObject({
      ok: true,
      data: {
        completeness: { state: expectedCompleteness },
        traversal: { truncated: false }
      }
    });

    const explain = structured(
      await client.callTool({
        name: "atlas_explain",
        arguments: { root, entityId: "src/entry.ts" }
      })
    );
    expect(explain).toMatchObject({
      ok: true,
      data: {
        entity: { name: "src/entry.ts" },
        completeness: { state: expectedCompleteness }
      }
    });

    const dependencyPath = structured(
      await client.callTool({
        name: "atlas_path",
        arguments: {
          root,
          from: "src/entry.ts",
          to: "src/dependency.ts"
        }
      })
    );
    expect(dependencyPath).toMatchObject({
      ok: true,
      data: {
        found: true,
        completeness: { state: expectedCompleteness }
      }
    });

    const constrainedPath = structured(
      await client.callTool({
        name: "atlas_path",
        arguments: {
          root,
          from: "src/entry.ts",
          to: "src/dependency.ts",
          constraints: {
            allowedRelations: ["imports"],
            requiredRelations: ["imports"]
          }
        }
      })
    );
    expect(constrainedPath).toMatchObject({
      ok: true,
      data: {
        found: true,
        receipt: { status: "matched" }
      }
    });
  });

  it("projects bounded unresolved database diagnostics through refresh and status without target text", async () => {
    const root = fixture();
    addDatabaseDiagnosticFixture(root);
    const { client } = await connect([root]);

    const refresh = structured(await client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    }));
    const refreshText = JSON.stringify(refresh);
    expect(refreshText).not.toMatch(
      /SELECTED_RELATION|private_fixture_relation/u
    );
    expect(refresh).toMatchObject({
      ok: true,
      data: {
        databaseReferenceDiagnostics: {
          schemaVersion: "1",
          availability: "available",
          totalCount: 2,
          diagnostics: [
            {
              code: "SUPABASE_DYNAMIC_DATABASE_TARGET",
              graphReason: "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED",
              count: 1
            },
            {
              code: "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED",
              graphReason: "SUPABASE_STATIC_TARGET_UNRESOLVED",
              count: 1
            }
          ]
        }
      }
    });

    const status = structured(await client.callTool({
      name: "atlas_status",
      arguments: { root }
    }));
    expect(status).toMatchObject({
      ok: true,
      data: {
        databaseReferenceDiagnostics:
          (refresh.data as Record<string, unknown>)
            .databaseReferenceDiagnostics
      }
    });
    expect(JSON.stringify(status)).not.toMatch(
      /SELECTED_RELATION|private_fixture_relation/u
    );
  });

  it("reuses an unchanged compatible generation in a new MCP process", async () => {
    const root = fixture();
    const first = await connect([root]);
    const initial = structured(await first.client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    }));
    const snapshotId = (initial.data as { readonly snapshotId: string })
      .snapshotId;
    const stateHome = first.stateHome;
    await first.close();

    const second = await connect([root], stateHome);
    const refreshed = structured(await second.client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "incremental" }
    }));
    expect(refreshed).toMatchObject({
      ok: true,
      data: {
        snapshotId,
        scope: { profiles: ["node:development"] },
        statistics: {
          changedFiles: [],
          generationCacheHit: true,
          persistentCacheHits: 0
        }
      }
    });
    const statistics = (refreshed.data as {
      readonly statistics: {
        readonly indexedFiles: number;
        readonly reusedFiles: readonly string[];
      };
    }).statistics;
    expect(statistics.reusedFiles).toHaveLength(statistics.indexedFiles);
  });

  it("reports cold and stale status from verified metadata without hydrating the graph", async () => {
    const root = fixture();
    writeFileSync(path.join(root, "package.json"), '{"private":true}');
    const first = await connect([root]);
    const empty = structured(await first.client.callTool({ name: "atlas_status", arguments: { root, compact: true } }));
    expect(empty).toMatchObject({ ok: true, runtime: { instance: expect.any(String), state: "unknown" }, data: {
      projectCoverage: { workspace: { languages: [{ name: "typescript", files: 2 }],
        manifestRoots: [{ root: ".", kinds: ["node"] }] }, index: null }
    } });
    const published = structured(await first.client.callTool({ name: "atlas_refresh", arguments: { root } }));
    expect(published).toMatchObject({ ok: true, data: { published: true } });
    const snapshotId = (published.data as { snapshotId: string }).snapshotId;
    await first.close();
    const hydrate = vi.spyOn(SqliteAtlasStore.prototype, "readGeneration");
    try {
      const { client } = await connect([root], first.stateHome);
      const status = async (compact: boolean) => structured(await client.callTool({
        name: "atlas_status", arguments: { root, compact }
      }));
      expect(await status(true)).toMatchObject({ ok: true, data: {
        snapshotId, generationCompatibility: "compatible", scope: { overlayFreshness: "fresh" },
        totals: { entities: expect.any(Number), edges: expect.any(Number) },
        projectCoverage: { index: { generation: snapshotId, freshness: "fresh", profiles: ["node:development"] } }
      } });
      expect(await status(false)).toMatchObject({ ok: true, data: {
        snapshotId, scope: { overlayFreshness: "fresh" }, statistics: expect.any(Object)
      } });
      writeFileSync(path.join(root, "src", "entry.ts"), "export const entry = 'changed';\n");
      const stale = await status(true);
      expect(stale).toMatchObject({ ok: true, data: {
        snapshotId, scope: { overlayFreshness: "stale" }, completeness: { state: "incomplete" },
        projectCoverage: { index: { generation: snapshotId, freshness: "stale" } }
      } });
      expect((stale.data as { scope: { staleEvidence: number } }).scope.staleEvidence).toBeGreaterThan(0);
      expect(hydrate).not.toHaveBeenCalled();
    } finally {
      hydrate.mockRestore();
    }
  });

  it("discovers a candidate by description and serves a compact file inventory", async () => {
    const root = fixture();
    const { client } = await connect([root]);
    await client.callTool({ name: "atlas_refresh", arguments: { root } });
    const inventory = (locator: string, compact: boolean) => client.callTool({ name: "atlas_impact", arguments: {
      root, paths: [locator], workflow: { kind: "files", compact }
    } }).then(structured);
    const described = await inventory("Find the dependency function used by the entry point.", true);
    expect(described).toMatchObject({ ok: true, data: {
      report: { format: "compact", selection: "choose_candidate", impact: null }
    } });
    const candidates = (described.data as { report: { candidates: unknown[] } }).report.candidates;
    expect(candidates[0]).toMatchObject({ name: "dependency", reason: "identifier_words" });
    const locator = "src/dependency.ts#dependency";
    const compact = await inventory(locator, true);
    const full = await inventory(locator, false);
    expect(compact).toMatchObject({ ok: true, data: { report: {
      format: "compact", impact: { files: [{ path: "src/entry.ts", verifyFirst: true, indexedReadSites: expect.any(Number) }] }
    } } });
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length);
  });

  it("reports first-index gaps and keeps test observations scoped, revocable and distinct from static proof", async () => {
    const root = fixture(), testPath = "sample.test.ts";
    const targetText = "export function receive() { return 1 }";
    const use = "export function send(p: Channel) { return p.receive() }";
    writeFileSync(path.join(root,"driver.ts"),"interface Channel {receive():number}\n"+use);
    const ambient = "export declare function imaginary(): void;";
    writeFileSync(path.join(root,"adapter.ts"),targetText+"\n"+ambient);
    writeFileSync(path.join(root,testPath),"export const testCase = 1");
    writeFileSync(path.join(root,"worker.py"),"print(1)");
    const first = await connect([root]);
    let client = first.client;
    const call = async (name:string, args:Record<string,unknown>={}) =>
      structured(await client.callTool({name,arguments:{root,...args}}));
    const refresh = await call("atlas_refresh");
    // The static scanner admits the file. The semantic Python gap remains visible.
    expect(refresh).toMatchObject({ok:true,data:{inputCoverage:{
      stages:expect.objectContaining({static_partial:expect.any(Number)}),
      groups:expect.arrayContaining([expect.objectContaining({
        example:"worker.py", cause:"other", reason:expect.stringMatching(/^Static python scan only/)
      })])}}});
    const generation = (refresh.data as {snapshotId:string}).snapshotId;
    const request = {snapshotId:generation, path:"driver.ts",limit:1};
    expect(await call("atlas_status",{compact:true,functionPage:request})).toMatchObject({
      ok:true,data:{functionPage:{entries:[{name:"send",path:"driver.ts"}]}}});
    expect(await call("atlas_status",{compact:true,relationPage:request})).toMatchObject({
      ok:true,data:{relationSummary:{located:expect.any(Number)}, relationPage:{snapshotId:generation,
        entries:[{line:2,path:"driver.ts",reason:"TS_CALL_TARGET_ABSENT"}]}}});
    expect(await call("atlas_status",{compact:true,relationPage:{...request,snapshotId:"other"}})).toMatchObject({ok:false});
    const start = use.indexOf("p.receive()")+1;
    const pair = {site:{path:"driver.ts",startLine:2,startColumn:start,endLine:2,endColumn:start+11},
      target:{path:"adapter.ts",startLine:1,startColumn:1,endLine:1,endColumn:targetText.length+1}};
    const trace = {generation,profile:"node:development",testPath,runId:"example",calls:[pair,pair]};
    const save = (overrides:Record<string,unknown>={}) => call("atlas_refresh",{testTrace:{...trace,...overrides}});
    const target = "adapter.ts#receive";
    const impact = () => call("atlas_impact",{paths:[target],workflow:{kind:"files"}});
    expect(await save({profile:"node:test"})).toMatchObject({ok:false});
    expect(await save({calls:[{...pair,target:{...pair.target,startLine:2,endLine:2,endColumn:ambient.length+1}}]}))
      .toMatchObject({ok:false});
    expect(await save({testPath:"driver.ts"})).toMatchObject({ok:false});
    expect(await save({calls:[pair,{...pair,target:{...pair.target,endColumn:2}}]})).toMatchObject({ok:false});
    expect(await call("atlas_status",{compact:true})).toMatchObject({data:{testObservations:{pairs:0}}});
    expect(await save()).toMatchObject({ok:true,data:{testTrace:{pairs:1,state:"recorded",confidence:"observed"}}});
    await first.close();
    client = (await connect([root],first.stateHome)).client;
    expect(await call("atlas_status",{compact:true})).toMatchObject({ok:true,data:{testObservations:{runs:1,pairs:1}}});
    expect(await call("atlas_impact",{paths:["driver.ts#Channel.receive"],workflow:{kind:"files"}}))
      .toMatchObject({ok:true,data:{report:{impact:{graphCoverage:{observedCalls:{pairs:1},
        typeMember:{dispatch:{siteProfilesWithoutCandidate:1}}}}}}});
    expect(await impact()).toMatchObject({ok:true,data:{report:{impact:{graphCoverage:{observedCalls:{pairs:1}},
      files:expect.arrayContaining([expect.objectContaining({path:testPath,isTest:true,onConfirmedTestChain:false})])}}}});
    expect(await call("atlas_impact",{paths:["driver.ts#send"],workflow:{kind:"files",inspect:"deep"}}))
      .toMatchObject({ok:true,data:{report:{impact:{siteAnalysis:{mode:"deep",generation,closedWorld:false,
        sourceFilesOpened:expect.arrayContaining(["driver.ts"]), sites:expect.arrayContaining([
          expect.objectContaining({path:"driver.ts",line:2,reason:"observed_only",
            targets:expect.arrayContaining([expect.objectContaining({name:"receive",evidence:"observed"})])})
        ])}}}}});
    expect(await call("atlas_impact",{paths:[target],workflow:{kind:"files",inspect:"deep",inspectFiles:["../other.ts"]}}))
      .toMatchObject({ok:false,error:{code:"INVALID_ARGUMENT"}});
    expect(await call("atlas_path",{from:"driver.ts#send",to:target,maxDepth:1,
      constraints:{allowedRelations:["observed_call"]}})).toMatchObject({ok:true,data:{found:true,
        pathContract:{certainty:"may"},edges:[expect.objectContaining({relation:"observed_call"})]}});
    expect(await save({calls:[]})).toMatchObject({ok:true,data:{testTrace:{state:"removed"}}});
    expect(JSON.stringify(await impact())).not.toContain(testPath);
    expect(await save()).toMatchObject({ok:true});
    writeFileSync(path.join(root,"adapter.ts"),targetText.replace("1","2"));
    expect(await save()).toMatchObject({ok:false,error:{code:"STALE_WORKSPACE"}});
    expect(await call("atlas_refresh")).toMatchObject({ok:true});
    expect(await call("atlas_status",{compact:true})).toMatchObject({data:{testObservations:{pairs:0}}});
    expect(await save()).toMatchObject({ok:false,error:{code:"STALE_WORKSPACE"}});
  });

  it("reuses a verified source-link after reconnect and withholds it after the evidence changes", async () => {
    const root = fixture();
    const testPath = "tests/source-contract.test.ts";
    const target = "src/dependency.ts#dependency";
    const writeContract = (file: string) => {
      mkdirSync(path.join(root, "tests"), { recursive: true });
      writeFileSync(path.join(root, testPath), [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        `export const text = fs.readFileSync(path.join(process.cwd(), '${file}'), 'utf8');`
      ].join("\n"));
    };
    writeContract("src/dependency.ts");
    const first = await connect([root]);
    const call = async (client: Client, name: string, arguments_: Record<string, unknown> = {}) =>
      structured(await client.callTool({ name, arguments: { root, ...arguments_ } }));
    const refreshed = await call(first.client, "atlas_refresh", { mode: "full" });
    expect(refreshed).toMatchObject({ ok: true, data: { published: true } });
    const generation = (refreshed.data as { snapshotId: string }).snapshotId;
    const impact = (client: Client) => call(client, "atlas_impact", { paths: [target], workflow: { kind: "files" } });
    expect(JSON.stringify(await impact(first.client))).not.toContain(testPath);

    const proposal = { generation, testPath, target, readLine: 3 };
    expect(await call(first.client, "atlas_refresh", { sourceLink: { ...proposal, readLine: 1 } })).toMatchObject({
      ok: true, data: { sourceLink: { state: "unverified", reason: "exact_file_read_unproven" } }
    });
    const recorded = await call(first.client, "atlas_refresh", { sourceLink: proposal });
    expect(recorded).toMatchObject({ ok: true, data: { snapshotId: generation, sourceLink: { state: "recorded", readLine: 3 } } });
    expect(atlasRefreshOutputSchema.safeParse(recorded).success).toBe(true);
    const { source, target: destination } = (recorded.data as { sourceLink: { source: string; target: string } }).sourceLink;
    expect(await call(first.client, "atlas_refresh", { sourceLink: proposal })).toEqual(recorded);
    await first.close();

    const second = await connect([root], first.stateHome);
    expect(await call(second.client, "atlas_status")).toMatchObject({ ok: true, data: { snapshotId: generation } });
    expect(await impact(second.client)).toMatchObject({ ok: true, data: { report: { impact: {
      files: expect.arrayContaining([expect.objectContaining({ path: testPath, isTest: true, onConfirmedTestChain: false })])
    } } } });
    expect(await call(second.client, "atlas_path", { from: source, to: destination, maxDepth: 1 })).toMatchObject({
      ok: true, data: { found: true, pathContract: { certainty: "may", runtimeExecutionClaimed: false },
        edges: [expect.objectContaining({ relation: "tests", evidence: [expect.objectContaining({
          confidence: "may", location: expect.objectContaining({ path: testPath, startLine: 3 })
        })] })] }
    });

    writeFileSync(path.join(root, "src", "unrelated.ts"), "export const value = 2;\n");
    expect(await call(second.client, "atlas_refresh")).toMatchObject({ ok: true, data: { published: true } });
    expect(JSON.stringify(await impact(second.client))).toContain(testPath);

    writeFileSync(path.join(root, "src", "dependency.ts"), "export function dependency(): string { return 'changed'; }\n");
    const changedTarget = await call(second.client, "atlas_refresh");
    expect(changedTarget).toMatchObject({ ok: true, data: { published: true } });
    expect(JSON.stringify(await impact(second.client))).not.toContain(testPath);
    const newGeneration = (changedTarget.data as { snapshotId: string }).snapshotId;
    expect(await call(second.client, "atlas_refresh", { sourceLink: { ...proposal, generation: newGeneration } })).toMatchObject({
      ok: true, data: { snapshotId: newGeneration, sourceLink: { state: "recorded" } }
    });
    expect(JSON.stringify(await impact(second.client))).toContain(testPath);

    writeContract("src/entry.ts");
    expect(await call(second.client, "atlas_refresh")).toMatchObject({ ok: true, data: { published: true } });
    const verifiedImpact = await impact(second.client);
    expect(verifiedImpact).toMatchObject({ ok: true });
    expect(JSON.stringify(verifiedImpact)).not.toContain(testPath);
    expect(await call(second.client, "atlas_refresh", { sourceLink: proposal })).toMatchObject({
      ok: false, error: { code: "STALE_WORKSPACE" }
    });
    expect(pathExists(path.join(root, ".atlas"))).toBe(false);
  }, 90_000);

  it("reports incompatible evidence on a fresh overlay and requires refresh before serving it", async () => {
    const root = fixture();
    writeFileSync(path.join(root, "src", "draft.ts"), [
      "function internal() { return 1; }",
      "export function caller() { return internal(); }"
    ].join("\n"));
    const previous = await connect([root], undefined, true, "diagnostics_disabled");
    const initial = structured(await previous.client.callTool({
      name: "atlas_refresh", arguments: { root, mode: "full" }
    }));
    expect(initial).toMatchObject({ ok: true, data: { published: true } });
    await previous.close();

    const { client } = await connect([root], previous.stateHome, true, "enabled");
    const status = () => client.callTool({ name: "atlas_status", arguments: { root } });
    expect(structured(await status())).toMatchObject({
      ok: true,
      data: { indexed: true, generationCompatibility: "incompatible", scope: { overlayFreshness: "fresh" } }
    });
    const query = { name: "atlas_impact", arguments: { root, paths: ["src/draft.ts#internal"] } };
    for (const request of [
      query,
      { name: "atlas_explain", arguments: { root, entityId: "src/draft.ts#internal" } },
      { name: "atlas_path", arguments: { root, from: "src/draft.ts#caller", to: "src/draft.ts#internal" } }
    ]) {
      expect(structured(await client.callTool(request))).toMatchObject({
        ok: false, error: { code: "GENERATION_INCOMPATIBLE", retryable: true }
      });
    }
    const refresh = structured(await client.callTool({
      name: "atlas_refresh", arguments: { root, mode: "incremental" }
    }));
    expect(refresh).toMatchObject({ ok: true, data: { published: true } });
    expect(structured(await status())).toMatchObject({
      ok: true, data: { generationCompatibility: "compatible", scope: { overlayFreshness: "fresh" } }
    });
    expect(structured(await client.callTool(query))).toMatchObject({
      ok: true, data: { changedEntities: [expect.any(String)], impactedEntities: expect.arrayContaining([expect.any(String)]) }
    });
  });

  it("keeps explicit browser and edge profiles as separate generations", async () => {
    const root = fixture();
    const { client } = await connect([root]);
    const snapshots: string[] = [];

    for (const profile of ["browser:development", "edge:development"]) {
      const refreshed = structured(await client.callTool({
        name: "atlas_refresh",
        arguments: { root, profiles: [profile], mode: "full" }
      }));
      const refreshData = refreshed.data as {
        readonly snapshotId: string;
        readonly scope: { readonly profiles: readonly string[] };
      };
      expect(refreshData.scope.profiles).toEqual([profile]);
      snapshots.push(refreshData.snapshotId);

      const status = structured(await client.callTool({
        name: "atlas_status",
        arguments: { root, profiles: [profile] }
      }));
      expect(status).toMatchObject({
        ok: true,
        data: {
          indexed: true,
          snapshotId: refreshData.snapshotId,
          workspace: { root },
          scope: { profiles: [profile] }
        }
      });
    }

    expect(new Set(snapshots).size).toBe(2);
  });

  it("does not use a main-worktree generation for an unindexed linked worktree", async () => {
    const root = fixture();
    git(root, ["branch", "linked-mcp-fixture"]);
    const parent = createCanonicalTemporaryRoot("impact-atlas-mcp-linked-");
    temporaryRoots.push(parent);
    const linkedRoot = path.join(parent, "worktree");
    git(root, ["worktree", "add", linkedRoot, "linked-mcp-fixture"]);
    const { client } = await connect([root, linkedRoot]);

    await client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    });
    const mainStatus = structured(await client.callTool({
      name: "atlas_status",
      arguments: { root }
    }));
    const linkedStatus = structured(await client.callTool({
      name: "atlas_status",
      arguments: { root: linkedRoot }
    }));
    const mainData = mainStatus.data as {
      readonly workspace: { readonly worktreeId: string };
    };

    expect(linkedStatus).toMatchObject({
      ok: true,
      data: {
        indexed: false,
        workspace: { root: linkedRoot },
        scope: { profiles: ["node:development"] },
        completeness: { state: "incomplete" }
      }
    });
    expect(
      (linkedStatus.data as {
        readonly workspace: { readonly worktreeId: string };
      }).workspace.worktreeId
    ).not.toBe(mainData.workspace.worktreeId);
  });

  it("returns stable structured errors for missing generations and entities", async () => {
    const root = fixture();
    const { client } = await connect([root]);

    const notIndexed = await client.callTool({
      name: "atlas_impact",
      arguments: { root, paths: ["src/dependency.ts"] }
    });
    expect(notIndexed.isError).toBe(true);
    expect(structured(notIndexed)).toEqual({
      ok: false,
      error: {
        code: "NOT_INDEXED",
        message:
          "No persisted generation exists for this worktree and profile. Call atlas_refresh first.",
        retryable: true
      }
    });

    await client.callTool({
      name: "atlas_refresh",
      arguments: { root }
    });
    const missing = await client.callTool({
      name: "atlas_explain",
      arguments: { root, entityId: "src/missing.ts" }
    });
    expect(missing.isError).toBe(true);
    expect(structured(missing)).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARGUMENT", retryable: false }
    });
  });

  it("returns a bounded safe receipt for an immutable graph conflict", async () => {
    const root = fixture();
    const secret = "RAW_IDENTITY_AND_SECRET_MUST_NOT_LEAK";
    writeFileSync(
      path.join(root, "src", "conflict.ts"),
      [
        "export class ConflictingSymbol {}",
        `export const ConflictingSymbol = ${JSON.stringify(secret)};`,
        ""
      ].join("\n"),
      "utf8"
    );
    const { client } = await connect([root]);

    const result = await client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    });
    const receipt = structured(result);
    expect(result.isError).toBe(true);
    expect(receipt).toMatchObject({
      ok: false,
      error: {
        code: "GRAPH_CONFLICT",
        message: "Impact Atlas rejected conflicting immutable graph facts.",
        retryable: false,
        details: {
          conflictCategory: "ENTITY_FACT_CONFLICT",
          sourceEvidence: [
            {
              declarationKind: "class",
              location: { path: "src/conflict.ts", startLine: 1 }
            },
            {
              declarationKind: "variable",
              location: { path: "src/conflict.ts", startLine: 2 }
            }
          ]
        }
      }
    });
    const serialized = JSON.stringify(receipt);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(4_096);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("entity:");
  });

  it("serves diagnostic, diff and release reports through the existing impact tool", async () => {
    const root = fixture();
    const base = git(root, ["rev-parse", "HEAD"]);
    writeFileSync(
      path.join(root, "src", "dependency.ts"),
      "export function dependency(): string { return 'next'; }\n",
    );
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "update"]);
    const head = git(root, ["rev-parse", "HEAD"]);
    const { client } = await connect([root]);
    await client.callTool({ name: "atlas_refresh", arguments: { root } });
    for (const [workflow, paths, expected] of [
      [
        { kind: "diagnose" },
        ["src/dependency.ts:1:4"],
        { selection: "resolved" },
      ],
      [{ kind: "review" }, [base, head], { base, head }],
      [
        { kind: "release", environment: "TEST", deployment: "fixture" },
        ["release"],
        { verdict: "unverified" },
      ],
    ] as const) {
      const result = structured(
        await client.callTool({
          name: "atlas_impact",
          arguments: { root, workflow, paths },
        }),
      );
      expect(result, `Atlas workflow ${workflow.kind} returned ${JSON.stringify(result.error ?? {})}`).toMatchObject({
        ok: true,
        data: { workflow: workflow.kind, report: expected },
      });
    }
  });

  it("compares a saved pre-edit generation after reopening the MCP connection", async () => {
    const root = fixture();
    const target = "src/dependency.ts#dependency";
    writeFileSync(path.join(root, "src", "preexisting.ts"), "export const ordered = true;\n");
    const testNames = ["dependency.test.ts", "dependency-contract.test.ts"];
    for (const test of testNames) writeFileSync(path.join(root, test),
      "import { test } from 'node:test';\nimport { dependency } from './src/dependency.js';\ntest('dependency', () => dependency());\n");
    const initial = await connect([root]);
    await initial.client.callTool({ name: "atlas_refresh", arguments: { root } });
    const before = structured(await initial.client.callTool({
      name: "atlas_impact", arguments: { root, paths: [target], workflow: { kind: "summary" } }
    }));
    expect(before).toMatchObject({ ok: true, data: { report: {
      reports: [{ firstRead: expect.arrayContaining([expect.objectContaining({
        path: "src/entry.ts", range: { startLine: 1, endLine: 2 }
      })]) }]
    } } });
    const baselineGeneration = (before.data as { snapshotId: string }).snapshotId;
    await initial.close();

    writeFileSync(path.join(root, "src", "entry.ts"), "export function entry() { return 'standalone'; }\n");
    writeFileSync(path.join(root, "src", "next.ts"),
      "import { dependency } from './dependency.js';\nexport const next = dependency();\n");
    const { client } = await connect([root], initial.stateHome);
    const refreshed = structured(await client.callTool({ name: "atlas_refresh", arguments: { root } }));
    const generation = (refreshed.data as { snapshotId: string }).snapshotId;
    const result = structured(await client.callTool({ name: "atlas_impact", arguments: {
      root, paths: [target], workflow: { kind: "summary", baselineGeneration, plannedFiles: ["src/entry.ts", "src/next.ts"],
        testResults: { generation, files: [{ path: testNames[0], outcome: "passed" }] } }
    } }));
    expect(result).toMatchObject({ ok: true, runtime: { instance: expect.any(String) },
      data: { workspace: { root, worktreeId: expect.any(String), overlay: expect.any(String) }, report: {
      baselineGeneration, planComparison: { changedFiles: 2, outsidePlan: 0 },
      reports: [{ testVerification: { provenance: "client_reported",
        counts: { selected: 2, passed: 1, failed: 0, skipped: 0, not_reported: 1 },
        next: [{ path: testNames[1], outcome: "not_reported" }] },
        comparison: { state: "compared", fileDelta: { added: 1, removed: 1 },
        verifyAgain: { files: expect.arrayContaining([
          expect.objectContaining({ path: "src/entry.ts", membership: "left", sourceChange: "modified" }),
          expect.objectContaining({ path: "src/next.ts", membership: "entered", sourceChange: "added" })
        ]) } } }]
    } } });

    const oldResults = structured(await client.callTool({ name: "atlas_impact", arguments: {
      root, paths: [target], workflow: { kind: "summary",
        testResults: { generation: baselineGeneration, files: [{ path: testNames[0], outcome: "passed" }] } }
    } }));
    expect(oldResults).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });

    const unavailable = structured(await client.callTool({ name: "atlas_impact", arguments: {
      root, paths: [target], workflow: { kind: "summary", baselineGeneration: "snapshot:" + "0".repeat(24) }
    } }));
    expect(unavailable).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
  });

  it("executes the skill examples, reuses B evidence across reconnects and rechecks drift", async () => {
    const root=fixture();
    const file="src/service.ts", test="tests/direct.test.ts", target=file+"#ingest";
    mkdirSync(path.join(root,"tests"));
    writeFileSync(path.join(root,file),"export function ingest(n:number){return n+1}");
    const consumer=(n:number)=>"import {ingest} from '../src/service'; export function verify(){return ingest("+n+")}";
    writeFileSync(path.join(root,test),consumer(1));
    git(root,["add",file,test]);
    git(root,["commit","-m","skill example"]);
    const examples=["SKILL.md","references/diagnostic-workflows.md"].flatMap(name=>{
      const md=readFileSync(path.join("src/plugins/impact-atlas/skills/impact-atlas",name),"utf8");
      return [...md.matchAll(/workflow: (\{"kind":"summary"[^}]*\})/gu)].map(x=>JSON.parse(x[1]!))
        .filter(w=>w.miniMap || w.intent || w.plannedFiles);
    });
    expect(examples).toHaveLength(4);
    let server=await connect([root]);
    const invoke=async (name:string, args:Record<string,unknown>={})=>
      structured(await server.client.callTool({name,arguments:{root,...args}}));
    const query=async (workflow:unknown)=>{
      const response=await invoke("atlas_impact",{paths:[target],workflow});
      expect(response.ok).toBe(true);
      const data=response.data as {snapshotId:string;report:{reports:Array<{
        miniMap:{mode:string;proof:string;selectionReasons?:string[];checkpoint:string};
        targetContext:{pageProof:string;files:{path:string;source?:unknown}[]};
      }>}};
      const row=data.report.reports[0]!;
      expect(row.targetContext.files[0]?.path).toBe(file);
      expect(row.targetContext.pageProof).toMatch(/^context-page-proof:/);
      expect(row.miniMap.proof).toMatch(/^map-proof:/);
      return {...row,check:{generation:data.snapshotId,target,files:[file],
        pageProof:row.targetContext.pageProof,mapProof:row.miniMap.proof}};
    };
    expect(await invoke("atlas_refresh")).toMatchObject({ok:true});
    const [normal,files,signature,both]=examples;
    const first=await query(normal);
    expect(first.miniMap).toMatchObject({mode:"B",checkpoint:"not_pinned"});
    expect(first.targetContext.files[0]?.source).toBeDefined();
    expect((await query(files)).miniMap).toMatchObject({mode:"C",selectionReasons:["multiple_files"]});
    expect((await query(signature)).miniMap).toMatchObject({mode:"C",selectionReasons:["signature_change"]});
    expect((await query(both)).miniMap).toMatchObject({mode:"C",selectionReasons:["signature_change","multiple_files"]});
    expect((await query(normal)).miniMap.mode).toBe("B");
    const confirm=(contextCheck:unknown)=>invoke("atlas_refresh",{contextCheck});
    expect(await confirm({...first.check,files:[test]})).toMatchObject({ok:false,error:{code:"INVALID_ARGUMENT"}});
    expect(await confirm(first.check)).toMatchObject({ok:true,data:{contextCheck:{mapPinned:true}}});
    const state=server.stateHome;
    await server.close();
    server=await connect([root],state);
    const warm=await query(normal);
    expect(warm.miniMap).toMatchObject({mode:"B",checkpoint:"same_source"});
    expect(warm.targetContext.files[0]?.source).toBeUndefined();
    expect(JSON.stringify(warm.targetContext)).toContain("reusedRange");
    // The existing fixture's entry/dependency component is disconnected from ingest.
    writeFileSync(path.join(root,"src","dependency.ts"),"export function dependency(){return 'independent'}");
    expect(await invoke("atlas_refresh")).toMatchObject({ok:true});
    const unchanged=await query(normal);
    expect(unchanged.miniMap.checkpoint).toBe("same_source");
    expect(unchanged.miniMap.proof).not.toBe(first.miniMap.proof);
    expect(unchanged.targetContext.files[0]?.source).toBeUndefined();
    writeFileSync(path.join(root,test),consumer(3));
    expect(await invoke("atlas_refresh")).toMatchObject({ok:true});
    expect(await confirm(first.check)).toMatchObject({ok:false,error:{code:"STALE_WORKSPACE"}});
    const drift=await query(normal);
    expect(drift.miniMap).toMatchObject({mode:"C",checkpoint:"review_changes"});
    expect(drift.targetContext.files[0]?.source).toBeUndefined();
    expect(await confirm(drift.check)).toMatchObject({ok:true,data:{contextCheck:{mapPinned:true}}});
    expect((await query(normal)).miniMap).toMatchObject({mode:"B",checkpoint:"same_source"});
    writeFileSync(path.join(root,file),"export function ingest(n:number){return n+2}");
    expect(await invoke("atlas_refresh")).toMatchObject({ok:true});
    const changed=await query(normal);
    expect(changed.miniMap.checkpoint).toBe("review_changes");
    expect(changed.targetContext.files[0]?.source).toBeDefined();
  },90_000);

  it("pins a reviewed map with the context transaction and reports drift after reconnect", async () => {
    const root = fixture();
    const target = "src/dependency.ts#dependency";
    const initial = await connect([root]);
    const invoke = async (server: ConnectedAtlas, name: string, args: Record<string,unknown>) =>
      structured(await server.client.callTool({ name, arguments: { root, ...args } }));
    const map = async (server: ConnectedAtlas) => {
      const result = await invoke(server, "atlas_impact", { paths:[target], workflow:{kind:"summary",miniMap:true} });
      expect(result).toMatchObject({ ok:true });
      return (result.data as {report:{reports:[{miniMap:{checkpoint:string;proof:string}}]}}).report.reports[0].miniMap;
    };
    await invoke(initial,"atlas_refresh",{});
    const first = await map(initial);
    expect(first).toMatchObject({checkpoint:"not_pinned",proof:expect.stringMatching(/^map-proof:/)});
    const combined = async (server: ConnectedAtlas) => {
      const r=await invoke(server,"atlas_impact",{paths:[target],workflow:{kind:"summary",miniMap:"auto",includeTargetContext:true}});
      expect(r).toMatchObject({ok:true});
      return (r.data as {report:{reports:[{targetContext:unknown}]}}).report.reports[0].targetContext;
    };
    const standalone=await invoke(initial,"atlas_impact",{paths:[target],workflow:{
      kind:"context",files:["src/dependency.ts"],includeSources:true,compact:true}});
    expect(await combined(initial)).toEqual((standalone.data as {report:unknown}).report);
    expect(await invoke(initial,"atlas_impact",{paths:[target],workflow:{kind:"summary",includeTargetContext:true}}))
      .toMatchObject({ok:false,error:{code:"INVALID_ARGUMENT"}});
    const ctx = await invoke(initial,"atlas_impact",{ paths:[target],
      workflow:{kind:"context", compact:true, includeSources:true} });
    const page = ctx.data as {snapshotId:string;report:{pageProof:string}};
    const confirm = (mapProof:string) => invoke(initial,"atlas_refresh",{ contextCheck:{
      target, generation:page.snapshotId, pageProof:page.report.pageProof, mapProof } });
    expect(await confirm("map-proof:"+"0".repeat(24))).toMatchObject({ok:false,error:{code:"INVALID_ARGUMENT"}});
    expect((await map(initial)).checkpoint).toBe("not_pinned");
    expect(await confirm(first.proof)).toMatchObject({ok:true,data:{contextCheck:{mapPinned:true}}});
    await initial.close();
    const next = await connect([root],initial.stateHome);
    expect((await map(next)).checkpoint).toBe("same_source");
    const previouslyRead=await combined(next);
    expect(JSON.stringify(previouslyRead)).toContain('"textOnly":true');
    expect(JSON.stringify(previouslyRead)).not.toContain('"source":');
    writeFileSync(path.join(root,"src","dependency.ts"),"export function dependency(){return 'changed'}");
    await invoke(next,"atlas_refresh",{});
    expect((await map(next)).checkpoint).toBe("review_changes");
  },60_000);

  it("reuses acknowledged context after reconnect and invalidates changes to bound source or profile", async () => {
    const root = fixture();
    const target = "src/dependency.ts#dependency";
    const files = ["src/entry.ts"];
    const initial = await connect([root]);
    const refresh = (atlas: ConnectedAtlas, profiles?: string[]) =>
      atlas.client.callTool({ name: "atlas_refresh", arguments: { root, ...(profiles ? { profiles } : {}) } });
    const plan = async (atlas: ConnectedAtlas, profiles?: string[]) => {
      const received = structured(await atlas.client.callTool({ name: "atlas_impact", arguments: {
        root, ...(profiles ? { profiles } : {}), paths: [target], workflow: { kind: "context", files, includeSources: true }
      } }));
      expect(received).toMatchObject({ ok: true, data: { report: { storage: "available", files } } });
      return (received.data as { report: { generation: string; items: {
        id: string; state: string; proof?: string; source?: string
      }[] } }).report;
    };
    const acknowledge = (atlas: ConnectedAtlas, generation: string, receipts: { id: string; proof: string }[]) =>
      atlas.client.callTool({ name: "atlas_refresh", arguments: { root,
        contextCheck: { generation, target, files, receipts }
      } });
    await refresh(initial);
    const first = await plan(initial);
    expect(first.items.length).toBeGreaterThan(0);
    const receipts = first.items.map(item => {
      expect(item).toMatchObject({ state: "read", source: expect.stringContaining("dependency") });
      expect(item.proof).toBeDefined();
      return { id: item.id, proof: item.proof! };
    });
    expect(structured(await acknowledge(initial, first.generation, [...receipts,
      { id: receipts[0]!.id, proof: "context-proof:" + "0".repeat(24) }])))
      .toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    expect((await plan(initial)).items.every(item => item.state === "read")).toBe(true);
    const saved = structured(await acknowledge(initial, first.generation, receipts));
    expect(saved, JSON.stringify(saved.error ?? {}))
      .toMatchObject({ ok: true, data: { contextCheck: { acknowledged: receipts.length } } });
    await initial.close();

    const next = await connect([root], initial.stateHome);
    const warm = await plan(next);
    expect(warm.items).toHaveLength(receipts.length);
    expect(warm.items.every(item => item.state === "reuse" && item.source === undefined && item.proof === undefined)).toBe(true);

    writeFileSync(path.join(root, "src", "unrelated.ts"), "export const unrelated = true;\n");
    await refresh(next);
    expect((await plan(next)).items.every(item => item.state === "reuse")).toBe(true);
    await refresh(next, ["node:test"]);
    expect((await plan(next, ["node:test"])).items.every(item => item.state === "read")).toBe(true);

    writeFileSync(path.join(root, "src", "dependency.ts"), "export function dependency() { return 'edited'; }\n");
    await refresh(next);
    expect((await plan(next)).items.every(item => item.state === "read")).toBe(true);
    expect(structured(await acknowledge(next, first.generation, receipts)))
      .toMatchObject({ ok: false, error: { code: "STALE_WORKSPACE" } });
  }, 60_000);

  it("pages every call site and acknowledges compact context without repeating source lines", async () => {
    const root = fixture();
    const target = "src/dependency.ts#dependency";
    const file = "src/entry.ts";
    const lines = [
      "import { dependency } from './dependency.js';",
      "export function entry() {",
      "  dependency(); dependency();",
      ...Array.from({ length: 28 }, () => "  dependency();"),
      "}"
    ];
    writeFileSync(path.join(root, ...file.split("/")), lines.join("\n") + "\n");
    const { client } = await connect([root]);
    await client.callTool({ name: "atlas_refresh", arguments: { root } });
    const files = [file, "src/outside.ts"];
    const request = async (cursor?: string, selection = files) => structured(await client.callTool({
      name: "atlas_impact", arguments: { root, paths: [target], workflow: {
        kind: "context", compact: true, files: selection, includeSources: true, ...(cursor ? { cursor } : {})
      } }
    }));
    type Site = { line: number; column: number; reusedRange?: [number, number]; unavailable?: true };
    type Page = { snapshotId: string; report: { totalSites: number; nextCursor: string | null; pageProof?: string;
      files: { path: string; facts: { relation: string; sites: Site[] }[];
        source?: { startLine: number; source: string }[] }[] } };
    const sites = (page: Page) => page.report.files.flatMap(row =>
      row.facts.flatMap(fact => fact.sites.map(site => ({ ...site, relation: fact.relation }))));
    const first = await request();
    expect(first).toMatchObject({ ok: true, data: { report: {
      format: "compact", outsideScope: ["src/outside.ts"], totalSites: expect.any(Number)
    } } });
    const page1 = first.data as Page;
    expect(page1.report.nextCursor).toBeTruthy();
    expect(page1.report.pageProof).toBeTruthy();
    expect(sites(page1).filter(site => site.line === 3 && site.relation === "calls")).toHaveLength(2);
    expect(page1.report.files[0]!.facts.length).toBeLessThan(sites(page1).length);
    expect(page1.report.files[0]?.source?.filter(section =>
      section.startLine <= 3 && section.startLine + section.source.split("\n").length > 3)).toHaveLength(1);
    const second = await request(page1.report.nextCursor!);
    expect(second).toMatchObject({ ok: true, data: { report: { nextCursor: null } } });
    const page2 = second.data as Page;
    const all = [...sites(page1), ...sites(page2)];
    expect(all).toHaveLength(page1.report.totalSites);
    const calls = all.filter(fact => fact.relation === "calls");
    expect(calls).toHaveLength(30);
    expect(new Set(calls.map(fact => fact.line + ":" + fact.column)).size).toBe(30);
    expect(await request(page1.report.nextCursor!, [file])).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });

    const acknowledge = (pageProof: string, cursor?: string) => client.callTool({
      name: "atlas_refresh", arguments: { root, contextCheck: {
        generation: page1.snapshotId, target, files, pageProof, ...(cursor ? { cursor } : {})
      } }
    });
    expect(structured(await acknowledge(page2.report.pageProof!))).toMatchObject({
      ok: false, error: { code: "INVALID_ARGUMENT" }
    });
    expect(structured(await acknowledge(page1.report.pageProof!))).toMatchObject({
      ok: true, data: { contextCheck: { acknowledged: sites(page1).length } }
    });
    const reused = (await request()).data as Page;
    expect(sites(reused).every(site => site.reusedRange !== undefined)).toBe(true);
    expect(reused.report.files[0]?.source).toBeUndefined();
    const stillUnread = (await request(page1.report.nextCursor!)).data as Page;
    expect(sites(stillUnread).every(site => site.reusedRange === undefined && !site.unavailable)).toBe(true);
  }, 60_000);

  it("reuses an exact commit review on the same generation", async () => {
    const root = fixture();
    const revision = git(root, ["rev-parse", "HEAD"]);
    const {client} = await connect([root]);
    await client.callTool({name:"atlas_refresh", arguments:{root}});
    const request = {name:"atlas_impact", arguments:{root,paths:[revision,revision],workflow:{kind:"review"}}};
    expect(structured(await client.callTool(request))).toMatchObject({data:{report:{reuse:"computed"}}});
    expect(structured(await client.callTool(request))).toMatchObject({data:{report:{reuse:"cached_commit_pair"}}});
  });

  it("bounds large generation receipts without claiming completeness", async () => {
    const root = fixture();
    const unsupportedDirectory = path.join(root, "unsupported");
    mkdirSync(unsupportedDirectory);
    for (let index = 0; index < 130; index += 1) {
      writeFileSync(
        path.join(unsupportedDirectory, `input-${index.toString().padStart(3, "0")}.txt`),
        "unsupported fixture\n",
        "utf8"
      );
    }
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "unsupported fixtures"]);
    const { client } = await connect([root]);

    const refreshed = structured(await client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    }));
    expect(refreshed).toMatchObject({
      ok: true,
      data: {
        published: true,
        scope: { truncated: true },
        completeness: {
          state: "incomplete",
          blockingReasons: expect.arrayContaining([
            expect.objectContaining({ code: "TRUNCATED" })
          ])
        }
      }
    });
    const data = (refreshed as {
      readonly data: { readonly scope: { readonly skippedInputs: readonly unknown[] } };
    }).data;
    expect(data.scope.skippedInputs).toHaveLength(128);
    expect(Buffer.byteLength(JSON.stringify(refreshed), "utf8")).toBeLessThan(
      1_000_000
    );

    for (const query of [
      { name: "atlas_impact", arguments: { root, paths: ["src/dependency.ts"] } },
      { name: "atlas_explain", arguments: { root, entityId: "src/dependency.ts" } },
      {
        name: "atlas_path",
        arguments: {
          root,
          from: "src/entry.ts",
          to: "src/dependency.ts"
        }
      }
    ]) {
      const receipt = structured(await client.callTool(query));
      expect(receipt).toMatchObject({
        ok: true,
        data: {
          scope: { truncated: true },
          completeness: {
            state: "incomplete",
            blockingReasons: expect.arrayContaining([
              expect.objectContaining({ code: "TRUNCATED" })
            ])
          }
        }
      });
      expect(Buffer.byteLength(JSON.stringify(receipt), "utf8")).toBeLessThan(
        1_000_000
      );
    }
  });

  it("rejects invalid inputs at the MCP schema boundary", async () => {
    const root = fixture();
    const { client } = await connect([root]);

    const result = await client.callTool({
      name: "atlas_impact",
      arguments: {
        root,
        paths: [],
        maxResults: 501
      }
    });
    expect(result.isError).toBe(true);
    expect(
      (result as { readonly content?: readonly unknown[] }).content?.[0]
    ).toMatchObject({ type: "text" });
  });

  it("rejects a valid but unauthorized Git root before creating state", async () => {
    const authorized = fixture();
    const unauthorized = fixture();
    const { client, stateHome } = await connect([authorized]);

    const result = await client.callTool({
      name: "atlas_status",
      arguments: { root: unauthorized }
    });

    expect(result.isError).toBe(true);
    expect(structured(result)).toEqual({
      ok: false,
      error: {
        code: "WORKSPACE_NOT_AUTHORIZED",
        message:
          "The requested Git workspace is not authorized for this MCP session.",
        retryable: false
      }
    });
    expect(readdirRecursive(stateHome)).toEqual([]);
    expect(pathExists(path.join(unauthorized, ".atlas"))).toBe(false);
  });

  it("fails closed when the client provides no roots capability", async () => {
    const root = fixture();
    const { client, stateHome } = await connect(
      [],
      undefined,
      false
    );

    const result = await client.callTool({
      name: "atlas_status",
      arguments: { root }
    });

    expect(structured(result)).toMatchObject({
      ok: false,
      error: { code: "WORKSPACE_NOT_AUTHORIZED" }
    });
    expect(readdirRecursive(stateHome)).toEqual([]);
  });

  it("rejects state-path fields at the strict MCP boundary", async () => {
    const root = fixture();
    const { client } = await connect([root]);

    const result = await client.callTool({
      name: "atlas_status",
      arguments: { root, state: path.join(root, "atlas.sqlite") }
    });

    expect(result.isError).toBe(true);
  });

  it("opens existing state through read tools without changing its files", async () => {
    const root = fixture();
    const writer = await connect([root]);
    await writer.client.callTool({
      name: "atlas_refresh",
      arguments: { root }
    });
    await writer.close();
    const before = stateSnapshot(writer.stateHome);

    const reader = await connect([root], writer.stateHome);
    const status = structured(
      await reader.client.callTool({
        name: "atlas_status",
        arguments: { root }
      })
    );
    expect(status).toMatchObject({
      ok: true,
      data: {
        indexed: true,
        scope: { profiles: ["node:development"] }
      }
    });
    await reader.close();

    expect(stateSnapshot(writer.stateHome)).toEqual(before);
  });

  it("does not silently re-authorize a replaced protocol root", async () => {
    const root = fixture();
    const moved = `${root}-replaced`;
    temporaryRoots.push(moved);
    const { client, stateHome } = await connect([root]);
    const first = await client.callTool({
      name: "atlas_status",
      arguments: { root }
    });
    expect(first.isError).not.toBe(true);
    renameSync(root, moved);
    mkdirSync(root);
    initializeFixture(root);

    const second = await client.callTool({
      name: "atlas_status",
      arguments: { root }
    });

    expect(structured(second)).toMatchObject({
      ok: false,
      error: { code: "WORKSPACE_NOT_AUTHORIZED" }
    });
    expect(readdirRecursive(stateHome)).toEqual([]);
  });

  it("observes a later writer generation through a cached read-only session", async () => {
    const root = fixture();
    const writer = await connect([root]);
    await writer.client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    });
    const reader = await connect([root], writer.stateHome);
    const first = structured(
      await reader.client.callTool({
        name: "atlas_status",
        arguments: { root }
      })
    );
    const firstSnapshot = (first.data as { snapshotId: string }).snapshotId;
    writeFileSync(
      path.join(root, "src", "dependency.ts"),
      "export function dependency(): string { return 'updated'; }\n",
      "utf8"
    );
    await writer.client.callTool({
      name: "atlas_refresh",
      arguments: { root, mode: "full" }
    });

    const second = structured(
      await reader.client.callTool({
        name: "atlas_status",
        arguments: { root }
      })
    );
    expect((second.data as { snapshotId: string }).snapshotId).not.toBe(
      firstSnapshot
    );
  });
});

function pathExists(value: string): boolean {
  try {
    lstatSync(value);
    return true;
  } catch {
    return false;
  }
}

function readdirRecursive(root: string): readonly string[] {
  const entries: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      entries.push(path.relative(root, absolute).replaceAll("\\", "/"));
      if (entry.isDirectory()) {
        visit(absolute);
      }
    }
  };
  visit(root);
  return entries.sort();
}

function stateSnapshot(
  root: string
): Readonly<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  for (const relative of readdirRecursive(root)) {
    const absolute = path.join(root, ...relative.split("/"));
    const metadata = statSync(absolute);
    if (!metadata.isFile()) {
      continue;
    }
    const hash = createHash("sha256")
      .update(readFileSync(absolute))
      .digest("hex");
    snapshot[relative] =
      `${metadata.size}:${metadata.mtimeMs}:${hash}`;
  }
  return snapshot;
}
