import { auxiliaryId, auxiliaryVersion } from "../../core/application/workspace-inputs.js";
import { standaloneRoutineVersion } from "./postgresql/standalone-routine-references.js";
import { NODE_HTTP_EXTRACTOR_ID, NODE_HTTP_EXTRACTOR_VERSION } from "../../core/application/node-http-contributor.js";
import { JVM_SOURCE_ID, JVM_SOURCE_VERSION } from "../../core/application/jvm-source-graph.js";
import type { AtlasIndex } from "../../core/application/atlas-engine.js";
import { currentDatabaseCatalogGraph } from
  "../../core/application/database-graph-contributor.js";
import { isCurrentTypeScriptExtractionCoverage } from
  "../../core/application/typescript-extraction-identity.js";
import {
  areRelationDiagnosticsCompatible,
  type RelationDiagnosticMode
} from "../../core/application/relation-diagnostic-mode.js";
import {
  APPLICATION_QUERY_DISCOVERY_ID,
  APPLICATION_QUERY_DISCOVERY_VERSION
} from "../../core/extraction/application-query-discovery.js";
import {
  TYPESCRIPT_EXTRACTOR_ID,
  TYPESCRIPT_EXTRACTOR_VERSION
} from "../../core/extraction/typescript-extractor.js";
import {
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID,
  NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION
} from "../nextjs/nextjs-route-action-test-linkage-types.js";
import { postgresqlDatabaseAdapter } from
  "./postgresql/postgresql-database-adapter.js";
import {
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
  POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION
} from "./postgresql/postgres-source-catalog-reconciliation.js";
import {
  POSTGRES_SOURCE_INTENT_REDUCER_ID,
  POSTGRES_SOURCE_INTENT_REDUCER_VERSION
} from "./postgresql/postgres-source-intent-reducer.js";
import {
  SUPABASE_GENERATED_DATABASE_TYPES_ID,
  SUPABASE_GENERATED_DATABASE_TYPES_VERSION
} from "./postgresql/supabase-generated-database-types.js";
import {
  SUPABASE_JS_APPLICATION_LINKAGE_ID,
  SUPABASE_JS_APPLICATION_LINKAGE_VERSION
} from "./postgresql/supabase-js-application-linkage-types.js";
import { supabaseDatabaseAdapter } from
  "./postgresql/supabase-database-adapter.js";
import { sqliteDatabaseAdapter } from
  "./sqlite/sqlite-database-adapter.js";
import { historicalPostgresBaselineId, readHistoricalPostgresBaseline } from
  "./postgresql/postgres-migration-source.js";

const currentExtractorVersions = new Map<string, string>([
  [NODE_HTTP_EXTRACTOR_ID, NODE_HTTP_EXTRACTOR_VERSION],
  ["postgres-standalone-routines", standaloneRoutineVersion],
  [JVM_SOURCE_ID, JVM_SOURCE_VERSION],
  [auxiliaryId, auxiliaryVersion],
  [TYPESCRIPT_EXTRACTOR_ID, TYPESCRIPT_EXTRACTOR_VERSION],
  [APPLICATION_QUERY_DISCOVERY_ID, APPLICATION_QUERY_DISCOVERY_VERSION],
  [
    postgresqlDatabaseAdapter.identity.adapterId,
    postgresqlDatabaseAdapter.identity.adapterVersion
  ],
  [
    sqliteDatabaseAdapter.identity.adapterId,
    sqliteDatabaseAdapter.identity.adapterVersion
  ],
  [
    supabaseDatabaseAdapter.identity.adapterId,
    supabaseDatabaseAdapter.identity.adapterVersion
  ],
  [POSTGRES_SOURCE_INTENT_REDUCER_ID, POSTGRES_SOURCE_INTENT_REDUCER_VERSION],
  [
    SUPABASE_GENERATED_DATABASE_TYPES_ID,
    SUPABASE_GENERATED_DATABASE_TYPES_VERSION
  ],
  [
    POSTGRES_SOURCE_CATALOG_RECONCILIATION_ID,
    POSTGRES_SOURCE_CATALOG_RECONCILIATION_VERSION
  ],
  [SUPABASE_JS_APPLICATION_LINKAGE_ID, SUPABASE_JS_APPLICATION_LINKAGE_VERSION],
  [NEXTJS_ROUTE_ACTION_TEST_LINKAGE_ID, NEXTJS_ROUTE_ACTION_TEST_LINKAGE_VERSION]
]);

/** Advertise the extractor versions loaded in this server process, even before indexing. */
export const runningExtractorVersions: Readonly<Record<string, string>> =
  Object.freeze(Object.fromEntries(currentExtractorVersions));

/** Checks the stored analysis format independently of worktree freshness. */
export function isCompatibleBuiltInGeneration(
  index: AtlasIndex,
  relationDiagnosticMode: RelationDiagnosticMode
): boolean {
  return currentDatabaseCatalogGraph(index.graph) && isCompatibleBuiltInMetadata(index, relationDiagnosticMode);
}

export function isCompatibleBuiltInMetadata(
  index: Pick<AtlasIndex, "scope" | "workspace" | "relationDiagnostics" | "relationDiagnosticAvailability">,
  relationDiagnosticMode: RelationDiagnosticMode
): boolean {
  const typescript = index.scope.extractors.find((item) =>
    item.extractorId === TYPESCRIPT_EXTRACTOR_ID
  );
  const baseline = readHistoricalPostgresBaseline(
    index.workspace.identity.root, process.env.IMPACT_ATLAS_POSTGRES_BASELINE_JSON
  );
  return index.scope.postgresBaselineId === historicalPostgresBaselineId(baseline) &&
    isCurrentTypeScriptExtractionCoverage(
      typescript,
      index.workspace.corpusAdmission
    ) &&
    areRelationDiagnosticsCompatible(index, relationDiagnosticMode) &&
    index.scope.extractors.every((item) => {
      const expected = currentExtractorVersions.get(item.extractorId);
      return expected !== undefined && expected === item.extractorVersion;
    });
}

export function isReusableBuiltInGeneration(
  index: AtlasIndex,
  relationDiagnosticMode: RelationDiagnosticMode
): boolean {
  return index.scope.overlayFreshness === "fresh" &&
    isCompatibleBuiltInGeneration(index, relationDiagnosticMode);
}
