import { describe, expect, it } from "vitest";

import { parsePostgresSourceOperation } from
  "../../src/adapters/database/postgresql/postgres-source-operation-parser.js";
import {
  analyzePostgresSourceCatalogReconciliation,
  buildSourceCatalogReconciliationReceipts,
  contributePostgresSourceCatalogReconciliation,
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION
} from "../../src/adapters/database/postgresql/postgres-source-catalog-reconciliation.js";
import {
  analyzeSupabaseGeneratedDatabaseTypes,
  SUPABASE_GENERATED_DATABASE_TYPES_VERSION
} from "../../src/adapters/database/postgresql/supabase-generated-database-types.js";
import type { DatabaseGraphObject } from
  "../../src/core/application/database-graph-contributor.js";
import type { DatabaseCatalog, DatabaseCatalogObject } from
  "../../src/core/database/index.js";
import type { Evidence, GraphEntity } from "../../src/core/domain/index.js";
import { asEntityId, InMemoryGraphBuilder } from
  "../../src/core/graph/in-memory-graph.js";
import type { GitWorkspaceSnapshot } from
  "../../src/core/workspace/git-workspace.js";

const generatedSource = {
  path: "src/database.generated.ts",
  contentHash: "fixture",
  content: [
    "export type Database = {",
    "  public: {",
    "    Tables: { assets: { Row: { current_id: string; active: boolean | null }; Insert: {}; Update: {}; Relationships: [] } };",
    "    Views: {};",
    "    Functions: { locate_asset: { Args: { asset_id: string; at_time?: string }; Returns: boolean } };",
    "    Enums: {};",
    "  }",
    "}"
  ].join("\n")
};

function sourceEvidence(path: string, startLine: number): Evidence {
  return {
    kind: "extracted",
    confidence: "confirmed",
    extractorId: "postgres-source-intent-reducer",
    extractorVersion: "fixture",
    revision: "fixture-revision",
    profile: "node:test",
    provenance: "static_source",
    sourceTruthClass: "SOURCE_MIGRATION",
    validFrom: "2026-08-17T00:00:00.000Z",
    stale: false,
    location: { path, startLine, startColumn: 1 }
  };
}

function sourceTableObject(): DatabaseGraphObject {
  const entity = {
    id: asEntityId("entity:source-table-assets"),
    kind: "database_object",
    attributes: {}
  } as GraphEntity;
  const object = {
    kind: "table",
    identity: { namespace: ["public"], name: "assets" },
    references: [],
    evidence: []
  } as unknown as DatabaseCatalogObject;
  const catalog = { layer: "source_intent" } as DatabaseCatalog;
  return { entity, object, catalog };
}

describe("Phase-C source catalog reconciliation", () => {
  it("parses multi-column ADD IF NOT EXISTS transitions atomically", () => {
    const result = parsePostgresSourceOperation([
      "ALTER TABLE public.attendance_sessions",
      "ADD COLUMN IF NOT EXISTS source_table text,",
      "ADD COLUMN IF NOT EXISTS check_in_client_event_id text,",
      "ADD COLUMN IF NOT EXISTS created_offline boolean NOT NULL DEFAULT false;"
    ].join("\n"));

    expect(result.status).toBe("parsed");
    expect(result.status === "parsed" ? result.operations : []).toMatchObject([
      { family: "column", action: "add", condition: "if_not_exists",
        column: { value: "source_table" } },
      { family: "column", action: "add", condition: "if_not_exists",
        column: { value: "check_in_client_event_id" } },
      { family: "column", action: "add", condition: "if_not_exists",
        column: { value: "created_offline" } }
    ]);
  });

  it("limits reconciliation analysis to bounded application-source facts", () => {
    expect(POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION).toBe("0.4.1");
    const analysis = analyzePostgresSourceCatalogReconciliation([generatedSource]);
    expect(Object.keys(analysis).sort()).toEqual([
      "sourceColumnReferences",
      "sqlRoutineCallers",
      "truncated"
    ]);
    expect(analysis).not.toHaveProperty("historyEvents");
    expect(analysis).not.toHaveProperty("unsupportedStatements");
  });

  it("reports malformed generated identifiers without discarding valid contracts", () => {
    const marker = "[redacted-relation:" + "0".repeat(64) + "]";
    const source = {
      ...generatedSource,
      content: generatedSource.content.replace("Tables: { assets", "Tables: { " +
        JSON.stringify(marker) + ": { Row: { id: string } }; assets")
    };
    const result = analyzeSupabaseGeneratedDatabaseTypes([source]);
    expect(result.facts.find(fact => fact.name === "assets")).toBeDefined();
    expect(result.facts.some(fact => fact.name === marker)).toBe(false);
    expect(result.parseFailures).toEqual([expect.objectContaining({ path: source.path })]);
  });

  it("extracts generated columns, ordered arguments, optionality, and returns", () => {
    const analysis = analyzeSupabaseGeneratedDatabaseTypes([generatedSource]);
    const table = analysis.facts.find((fact) => fact.family === "Tables");
    const routine = analysis.facts.find((fact) => fact.family === "Functions");

    expect(SUPABASE_GENERATED_DATABASE_TYPES_VERSION).toBe("0.4.3");
    expect(table?.columns).toEqual([
      { name: "current_id", typeIdentity: "string", optional: false },
      { name: "active", typeIdentity: "boolean|null", optional: false }
    ]);
    expect(routine).toMatchObject({
      name: "locate_asset",
      arguments: [
        { name: "asset_id", typeIdentity: "string", optional: false },
        { name: "at_time", typeIdentity: "string", optional: true }
      ],
      returnIdentity: "boolean"
    });
  });

  it("retains exact routine return identities without retaining routine bodies", () => {
    const tableReturn = parsePostgresSourceOperation([
      "CREATE FUNCTION app.pending_jobs(run_date date)",
      "RETURNS TABLE(job_id uuid, queued_at timestamp with time zone)",
      "LANGUAGE sql AS $$ SELECT id, created_at FROM app.jobs $$;"
    ].join("\n"));
    const scalarReturn = parsePostgresSourceOperation(
      "CREATE FUNCTION app.accept_job(job_id uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;"
    );

    expect(tableReturn.status).toBe("parsed");
    expect(tableReturn.status === "parsed" ? tableReturn.operations[0] : undefined)
      .toMatchObject({
        identityArguments: "date",
        returnIdentity: "table(job_id uuid,queued_at timestamp with time zone)"
      });
    expect(scalarReturn.status === "parsed" ? scalarReturn.operations[0] : undefined)
      .toMatchObject({ identityArguments: "uuid", returnIdentity: "boolean" });
    expect(JSON.stringify(tableReturn)).not.toContain("SELECT id");
  });

  it("requires canonical corroboration for stale references and consumes reducer transitions", () => {
    const generatedTypes = analyzeSupabaseGeneratedDatabaseTypes([generatedSource]);
    const at = (path: string, startLine: number) => ({
      path,
      startLine,
      startColumn: 1
    });
    const analysis = {
      sourceColumnReferences: [{
        schema: "public",
        table: "assets",
        column: "legacy_id",
        operation: "read" as const,
        location: at("src/consumer.ts", 9)
      }],
      sqlRoutineCallers: [{
        schema: "public",
        name: "locate_asset",
        observedArgumentCount: 3,
        argumentShape: "static_template" as const,
        argumentValueKinds: ["expression", "expression", "expression"],
        location: at("src/consumer.ts", 14)
      }, {
        schema: "public",
        name: "locate_asset",
        observedArgumentCount: 1,
        argumentShape: "static_template" as const,
        argumentValueKinds: ["expression"],
        location: at("src/consumer.ts", 18)
      }],
      truncated: false
    };
    const sourceCatalogTransitions = [{
      identity: "postgresql://public/trigger/legacy_assets_guard",
      action: "drop" as const,
      eventCount: 2,
      ambiguous: false,
      evidence: [sourceEvidence("migrations/002.sql", 1)]
    }, {
      identity: "postgresql://public/table/conditional_archive",
      action: "drop" as const,
      eventCount: 2,
      ambiguous: true,
      evidence: [sourceEvidence("migrations/004.sql", 1)]
    }, {
      identity: "postgresql://public/index/current_assets_key",
      action: "create" as const,
      eventCount: 1,
      ambiguous: true,
      evidence: [sourceEvidence("migrations/006.sql", 1)]
    }];

    const uncorroborated = buildSourceCatalogReconciliationReceipts({
      analysis,
      generatedTypes,
      applications: [],
      databaseObjects: [],
      sourceCatalogTransitions: []
    });
    expect(uncorroborated).not.toContainEqual(expect.objectContaining({
      identity: "postgresql://public/table/assets/column/legacy_id"
    }));

    const receipts = buildSourceCatalogReconciliationReceipts({
      analysis,
      generatedTypes,
      applications: [],
      databaseObjects: [sourceTableObject()],
      sourceCatalogTransitions
    });

    expect(receipts).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/table/assets/column/legacy_id",
      resultClasses: [
        "OBSOLETE_SOURCE_REFERENCE",
        "GENERATED_TYPE_CORROBORATION"
      ],
      targetEntityIds: [asEntityId("entity:source-table-assets")],
      attributes: expect.objectContaining({
        canonicalParentTargetCount: 1,
        canonicalColumnTargetCount: 0,
        generatedTypeCorroborated: true
      })
    }));
    expect(receipts).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/function/locate_asset(unknown)",
      resultClasses: [
        "GENERATED_TYPE_CORROBORATION",
        "SOURCE_DEFINITION_MISSING",
        "SOURCE_CONTRACT_DRIFT"
      ],
      attributes: expect.objectContaining({
        generatedContractArity: 2,
        observedArities: "[1,3]",
        observedArgumentShapes: "[\"static_template\"]",
        observedArgumentValueKinds: "[\"expression\"]",
        callerCount: 2,
        canonicalDefinitionTargetCount: 0
      })
    }));
    expect(receipts).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/trigger/legacy_assets_guard",
      resultClasses: ["OBSOLETE_SOURCE_REFERENCE"]
    }));
    expect(receipts).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/table/conditional_archive",
      resultClasses: ["OBSOLETE_SOURCE_REFERENCE", "AMBIGUOUS_HISTORY"]
    }));
    expect(receipts).toContainEqual(expect.objectContaining({
      identity: "postgresql://public/index/current_assets_key",
      resultClasses: ["CURRENT_SOURCE_CATALOG_OBJECT", "AMBIGUOUS_HISTORY"],
      attributes: expect.objectContaining({
        finalHistoryAction: "create",
        currentLocalDefinition: true,
        deployedTruthClaimed: false
      })
    }));
    expect(receipts.some((item) =>
      item.resultClasses.includes("EXPLICIT_UNSUPPORTED")
    )).toBe(false);
    expect(JSON.stringify(receipts)).not.toContain("SELECT");
  });

  it("publishes reconciliation receipts only with bidirectional source evidence edges", () => {
    const generatedTypes = analyzeSupabaseGeneratedDatabaseTypes([generatedSource]);
    const receipts = buildSourceCatalogReconciliationReceipts({
      analysis: {
        sourceColumnReferences: [],
        sqlRoutineCallers: [{
          schema: "public",
          name: "locate_asset",
          observedArgumentCount: 1,
          argumentShape: "static_template",
          argumentValueKinds: ["expression"],
          location: { path: "src/consumer.ts", startLine: 4, startColumn: 1 }
        }],
        truncated: false
      },
      generatedTypes,
      applications: [],
      databaseObjects: [],
      sourceCatalogTransitions: [{
        identity: "postgresql://public/trigger/legacy_assets_guard",
        action: "drop",
        eventCount: 1,
        ambiguous: false,
        evidence: [sourceEvidence("migrations/002.sql", 1)]
      }]
    }).filter((item) =>
      item.identity.includes("locate_asset") ||
      item.identity.includes("legacy_assets_guard")
    );
    const builder = new InMemoryGraphBuilder("phase-c-reconciliation-evidence");
    builder.addEntity({
      key: "fixture:module:src/consumer.ts",
      kind: "module",
      name: "src/consumer.ts",
      attributes: { path: "src/consumer.ts" }
    });
    const workspace = {
      identity: {
        projectId: "fixture-project",
        revision: "fixture-revision",
        worktreeId: "fixture-worktree",
        overlayId: "fixture-overlay",
        stagedOverlayId: "fixture-staged",
        unstagedOverlayId: "fixture-unstaged",
        root: "C:/fixture",
        generatedAt: "2026-08-17T00:00:00.000Z"
      },
      inputs: [{
        path: "src/consumer.ts",
        absolutePath: "C:/fixture/src/consumer.ts",
        kind: "tracked",
        contentHash: "consumer-hash",
        gitObjectId: "consumer-object",
        state: "present"
      }, {
        path: "migrations/002.sql",
        absolutePath: "C:/fixture/migrations/002.sql",
        kind: "tracked",
        contentHash: "migration-hash",
        gitObjectId: "migration-object",
        state: "present"
      }],
      excludedInputs: [],
      status: [],
      corpusAdmission: {
        policyVersion: "workspace-inputs-v3",
        reAdmittedDependencyStorePrefixes: []
      }
    } satisfies GitWorkspaceSnapshot;

    contributePostgresSourceCatalogReconciliation(
      builder,
      workspace,
      "node:test",
      receipts
    );
    const graph = builder.build();
    const receiptEntities = graph.entities.filter((entity) =>
      entity.attributes.objectKind === "catalog_receipt"
    );
    expect(receiptEntities).toHaveLength(2);
    for (const entity of receiptEntities) {
      const incident = graph.edges.filter((edge) =>
        edge.source === entity.id || edge.target === entity.id
      );
      expect(incident).toHaveLength(2);
      expect(incident.every((edge) =>
        edge.evidence.some((item) => item.location !== undefined)
      )).toBe(true);
    }
    expect(graph.entities).toContainEqual(expect.objectContaining({
      kind: "migration",
      attributes: expect.objectContaining({
        path: "migrations/002.sql",
        contentHash: "migration-hash"
      })
    }));
  });
});
