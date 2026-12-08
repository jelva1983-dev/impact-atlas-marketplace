import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBuiltInDatabaseAdapterRegistry,
  prepareBuiltInSourceIntent
} from "../../src/adapters/database/index.js";
import {
  AtlasEngine,
  discoverGitWorkspace,
  pathQuery,
  resolveEntityReference,
  type AtlasIndex
} from "../../src/core/index.js";

const temporaryDirectories: string[] = [];

function write(root: string, relativePath: string, content: string): void {
  const absolute = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function repository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-phase-b-paths-"));
  temporaryDirectories.push(root);
  write(root, "package.json", JSON.stringify({ dependencies: {
    "@supabase/supabase-js": "^2.50.0",
    next: "^15.2.0",
    react: "^19.0.0"
  } }));
  write(root, "package-lock.json", JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: {
        "@supabase/supabase-js": "^2.50.0",
        next: "^15.2.0",
        react: "^19.0.0"
      } },
      "node_modules/@supabase/supabase-js": { version: "2.50.0" },
      "node_modules/next": { version: "15.2.4" },
      "node_modules/react": { version: "19.0.0" }
    }
  }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: {
    baseUrl: ".",
    jsx: "preserve",
    module: "ESNext",
    moduleResolution: "Bundler",
    paths: { "@/*": ["src/*"] }
  }, include: ["src/**/*.ts", "src/**/*.tsx"] }));
  write(root, "src/lib/database.ts", [
    "import { createClient } from '@supabase/supabase-js';",
    "export function createServiceClient() {",
    "  return createClient('https://fixture.invalid', 'fixture-public-key');",
    "}",
    ""
  ].join("\n"));
  write(root, "src/actions/records.ts", [
    "'use server';",
    "import { createServiceClient } from '@/lib/database';",
    "export async function saveRecord() {",
    "  const db = createServiceClient();",
    "  return db.from('records').select('*');",
    "}",
    "export async function unusedAction() { return true; }",
    "export async function dynamicRecord(name: string) {",
    "  const db = createServiceClient();",
    "  return db.from(name).select('*');",
    "}",
    "export async function saveAudit() {",
    "  const db = createServiceClient();",
    "  return db.schema('app').from('audit_records').select('*');",
    "}",
    ""
  ].join("\n"));
  write(root, "src/actions/index.ts",
    "export { saveRecord } from './records';\n");
  write(root, "src/components/Panel.tsx", [
    "import { saveRecord } from '@/actions';",
    "export default function Panel() {",
    "  async function handleSave() { await saveRecord(); }",
    "  return <button onClick={handleSave}>Save</button>;",
    "}",
    ""
  ].join("\n"));
  write(root, "src/components/Pair.tsx", [
    "import { saveRecord } from '@/actions';",
    "export function ActiveWidget() { void saveRecord(); return <div />; }",
    "export function OrphanWidget() { return <div />; }",
    ""
  ].join("\n"));
  write(root, "src/legacy/Panel.tsx",
    "export default function Panel() { return <aside />; }\n");
  write(root, "src/app/dashboard/page.tsx", [
    "import Panel from '@/components/Panel';",
    "import { ActiveWidget } from '@/components/Pair';",
    "import type { OrphanWidget } from '@/components/Pair';",
    "export default function DashboardPage() {",
    "  return <><Panel /><ActiveWidget /></>;",
    "}",
    ""
  ].join("\n"));
  write(root, "src/services/jobs.ts", [
    "import { createServiceClient } from '@/lib/database';",
    "export async function runJob() {",
    "  const db = createServiceClient();",
    "  return db.rpc('touch_records', { requested: true });",
    "}",
    ""
  ].join("\n"));
  write(root, "src/app/api/jobs/route.ts", [
    "import { runJob } from '@/services/jobs';",
    "export async function GET() { return runJob(); }",
    ""
  ].join("\n"));
  write(root, "src/unsupported/wrapper.ts", [
    "import { createServiceClient } from '@/lib/database';",
    "export function unsupportedWrapper() {",
    "  const db = createServiceClient();",
    "  const holder = { db };",
    "  return holder.db.from('records').select('*');",
    "}",
    ""
  ].join("\n"));
  write(root, "src/false-targets.ts", [
    "export const stringOnly = \"db.from('ghost_records').select('*')\";",
    "// db.from('comment_records').select('*');",
    "export const description = \"it reads description_records\";",
    ""
  ].join("\n"));
  write(root, "tests/records.test.ts", [
    "describe(\"db.from('test_description_records')\", () => {",
    "  it('is only prose', () => undefined);",
    "});",
    ""
  ].join("\n"));
  write(root, "supabase/config.toml", "project_id = \"phase-b-fixture\"\n");
  write(root, "supabase/migrations/20260817090000_records.sql", [
    "CREATE SCHEMA IF NOT EXISTS app;",
    "CREATE TABLE public.records(id bigint PRIMARY KEY);",
    "CREATE TABLE app.audit_records(id bigint PRIMARY KEY);",
    "CREATE FUNCTION public.touch_records(requested boolean)",
    "RETURNS boolean LANGUAGE sql AS $$ SELECT requested $$;",
    "CREATE FUNCTION public.guard_records() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;",
    "CREATE TRIGGER records_guard BEFORE INSERT ON public.records FOR EACH ROW EXECUTE FUNCTION public.guard_records();",
    "CREATE POLICY \"fixture records view\" ON public.records FOR SELECT USING (true);",
    ""
  ].join("\n"));
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "atlas@example.test"], {
    cwd: root, stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Impact Atlas Tests"], {
    cwd: root, stdio: "ignore"
  });
  execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "fixture"], {
    cwd: root, stdio: "ignore"
  });
  return root;
}

function index(root: string): AtlasIndex {
  const workspace = discoverGitWorkspace(root);
  const prepared = prepareBuiltInSourceIntent(workspace, ["node:test"]);
  return new AtlasEngine({
    databaseAdapterRegistry: createBuiltInDatabaseAdapterRegistry()
  }).index(
    root,
    ["node:test"],
    "full",
    prepared.analysisContextId,
    prepared.catalogs,
    { bindings: [] },
    prepared.graphExtensions
  );
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("active application-to-database path composition", () => {
  it("composes page and route paths through exact client/query nodes", () => {
    const current = index(repository());
    const page = "source://src/app/dashboard/page.tsx#default";
    const panel = "source://src/components/Panel.tsx#default";
    const action = "source://src/actions/records.ts#saveRecord";
    const table = "postgresql://public/table/records";
    const client = current.graph.entities.find((entity) =>
      entity.attributes.entryKind === "supabase_client_provenance" &&
      entity.attributes.path === "src/actions/records.ts" &&
      current.graph.edges.some((edge) =>
        edge.source === entity.id &&
        current.graph.entities.some((target) =>
          target.id === edge.target && target.attributes.targetName === "records"
        )
      )
    );
    const query = current.graph.entities.find((entity) =>
      entity.kind === "query" &&
      entity.attributes.path === "src/actions/records.ts" &&
      entity.attributes.targetName === "records"
    );
    expect(client).toBeDefined();
    expect(query).toBeDefined();
    const pagePath = pathQuery(current, page, table, 16, 500, {
      requiredIntermediates: [
        panel,
        action,
        client?.id ?? "missing-client",
        query?.id ?? "missing-query"
      ],
      requiredRelations: ["references", "calls", "reads"]
    });
    expect(pagePath.pathContract.status).toBe("PATH_MATCHED");
    expect(pagePath.pathContract.activeReachabilityClass).toBe(
      "ACTIVE_ENTRY_REACHABLE"
    );
    expect(pagePath.pathContract.orderedNodes.map((node) => node.name)).toEqual(
      expect.arrayContaining([
        "DashboardPage",
        "Panel",
        "saveRecord",
        "createServiceClient"
      ])
    );
    expect(pagePath.pathContract.orderedEdges.every((edge) =>
      edge.evidenceIdentities.length > 0
    )).toBe(true);
    expect(pagePath.pathContract.runtimeExecutionClaimed).toBe(false);

    const route = "source://src/app/api/jobs/route.ts#GET";
    const service = "source://src/services/jobs.ts#runJob";
    const routine = "postgresql://public/function/touch_records(boolean)";
    const rpcClient = current.graph.entities.find((entity) =>
      entity.attributes.entryKind === "supabase_client_provenance" &&
      entity.attributes.path === "src/services/jobs.ts"
    );
    const rpcQuery = current.graph.entities.find((entity) =>
      entity.kind === "query" &&
      entity.attributes.path === "src/services/jobs.ts" &&
      entity.attributes.targetName === "touch_records"
    );
    const routePath = pathQuery(current, route, routine, 16, 500, {
      preferCallable: true,
      requiredIntermediates: [
        service,
        rpcClient?.id ?? "missing-client",
        rpcQuery?.id ?? "missing-query"
      ],
      requiredRelations: ["calls", "executes"]
    });
    expect(routePath.pathContract.status).toBe("PATH_MATCHED");
    expect(routePath.pathContract.start?.kind).toBe("route");
    expect(routePath.pathContract.end?.identity).toBe(routine);

    const auditClient = current.graph.entities.find((entity) =>
      entity.attributes.entryKind === "supabase_client_provenance" &&
      entity.attributes.path === "src/actions/records.ts" &&
      current.graph.edges.some((edge) =>
        edge.source === entity.id &&
        current.graph.entities.some((target) =>
          target.id === edge.target && target.attributes.targetName === "audit_records"
        )
      )
    );
    const auditQuery = current.graph.entities.find((entity) =>
      entity.kind === "query" && entity.attributes.targetName === "audit_records"
    );
    const schemaQualified = pathQuery(
      current,
      "source://src/actions/records.ts#saveAudit",
      "postgresql://app/table/audit_records",
      8,
      500,
      { requiredIntermediates: [
        auditClient?.id ?? "missing-client",
        auditQuery?.id ?? "missing-query"
      ] }
    );
    expect(schemaQualified.pathContract.status).toBe("PATH_MATCHED");
  }, 30_000);

  it("separates active, orphan, ambiguous, dynamic, and false targets", () => {
    const current = index(repository());
    const table = "postgresql://public/table/records";
    const active = pathQuery(
      current,
      "source://src/components/Pair.tsx#ActiveWidget",
      table,
      12,
      500
    );
    expect(active.pathContract.start?.activeReachability.classification).toBe(
      "ACTIVE_MEMBER_REACHABLE"
    );
    const orphan = pathQuery(
      current,
      "source://src/components/Pair.tsx#OrphanWidget",
      table,
      12,
      500
    );
    expect(orphan.pathContract.start?.activeReachability.classification).toBe(
      "DORMANT_OR_ORPHAN"
    );
    expect(orphan.pathContract.status).toBe(
      "PATH_PARTIAL_WITH_EXACT_MISSING_HOP"
    );

    const ambiguous = pathQuery(current, "Panel", table);
    expect(ambiguous.pathContract.status).toBe(
      "PATH_AMBIGUOUS_WITH_CANDIDATES"
    );
    expect(ambiguous.pathContract.candidates).toHaveLength(2);
    expect(new Set(ambiguous.pathContract.candidates.map((candidate) =>
      candidate.activeReachability.classification
    ))).toEqual(new Set(["ACTIVE_MEMBER_REACHABLE", "DORMANT_OR_ORPHAN"]));

    const unprovenActionFile = pathQuery(
      current,
      "source://src/actions/records.ts",
      table
    );
    expect(
      unprovenActionFile.pathContract.start?.activeReachability.classification
    ).toBe("EXPORTED_BUT_UNPROVEN");
    const dormantComponentFile = pathQuery(
      current,
      "source://src/legacy/Panel.tsx",
      table
    );
    expect(
      dormantComponentFile.pathContract.start?.activeReachability.classification
    ).toBe("DORMANT_OR_ORPHAN");

    const dynamicQuery = current.graph.entities.find((entity) =>
      entity.kind === "query" &&
      entity.attributes.path === "src/actions/records.ts" &&
      entity.attributes.terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED"
    );
    const dynamic = pathQuery(
      current,
      "source://src/actions/records.ts#dynamicRecord",
      table,
      12,
      500,
      { requiredIntermediates: dynamicQuery === undefined ? [] : [dynamicQuery.id] }
    );
    expect(dynamicQuery).toBeDefined();
    expect(dynamic.pathContract.status).toBe(
      "PATH_UNSUPPORTED_WITH_EXACT_REASON"
    );
    expect(dynamic.pathContract.exactStopReason).toContain(
      "DYNAMIC_TARGET_BOUNDARY"
    );

    expect(current.graph.entities.some((entity) =>
      entity.kind === "database_object" &&
      /ghost_records|comment_records|description_records|test_description_records/u
        .test(entity.name)
    )).toBe(false);
    expect(resolveEntityReference(
      current,
      "source://src/app/dashboard/page.tsx#default"
    ).name).toBe("DashboardPage");
    expect(resolveEntityReference(
      current,
      "postgresql://public/trigger/records_guard"
    ).name).toBe("public.records.records_guard");
    expect(resolveEntityReference(
      current,
      "postgresql://public/policy/fixture records view"
    ).name).toBe("public.records.fixture records view");
  }, 30_000);
});
