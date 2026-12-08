import { readBoundedTypeScriptSource } from "../workspace/bounded-workspace-file.js";
import { isTargetlessTransaction } from "../database/sql-query-targets.js";

import {
  type DatabaseAdapterRegistry,
  type DatabaseCatalog,
  type SqlQueryTargetAnalysis,
  SqlQueryTargetError
} from "../database/index.js";
import type {
  AnalysisProfile,
  ExtractorCoverage,
  ParseFailure
} from "../domain/index.js";
import {
  APPLICATION_QUERY_DISCOVERY_ID,
  APPLICATION_QUERY_DISCOVERY_VERSION,
  discoverApplicationQueries
} from "../extraction/application-query-discovery.js";
import type { WorkspaceInput } from "../workspace/git-workspace.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import type {
  ApplicationQueryConnectionCatalog,
  ApplicationQueryLinkInput,
  ApplicationQueryResolutionPolicy,
  ApplicationQueryUncertaintyInput
} from "./application-query-linker.js";

export interface ApplicationQueryAnalysisBatch {
  readonly queries: readonly ApplicationQueryLinkInput[];
  readonly uncertainties: readonly ApplicationQueryUncertaintyInput[];
  readonly parseFailures: readonly ParseFailure[];
  readonly dynamicQueries: number;
  readonly truncated: boolean;
  readonly coverage: ExtractorCoverage;
}

/**
 * Umbrella semantic version for discovery, generic target scanning, limits,
 * and sanitized handoff behavior. Bump whenever any dependency semantics
 * change so immutable graph snapshot identities cannot collide.
 */
export const APPLICATION_QUERY_ANALYSIS_VERSION = "0.2.5";
const MAX_TOTAL_APPLICATION_QUERY_FACTS = 10_000;
const MAX_TOTAL_SQL_QUERY_TARGETS = 4_096;
const MAX_QUERY_BYTES = 256 * 1_024;
const MAX_QUERY_TOKENS = 20_000;
const MAX_QUERY_TARGETS = 256;
const MAX_QUERY_DIAGNOSTICS = 64;
// This closed grammar names no database object, even without knowing the
// server or schema. Keep the query fact without requiring a catalog binding.
const catalogIndependentStatement = /^[ \t\r\n]*(?:SELECT[ \t\r\n]+[0-9]{1,18}|(?:BEGIN|COMMIT|ROLLBACK)(?:[ \t\r\n]+(?:WORK|TRANSACTION))?)[ \t\r\n]*(?:;[ \t\r\n]*)?$/i;

function parseFailure(
  path: string,
  message: string
): ParseFailure {
  return {
    path,
    extractorId: APPLICATION_QUERY_DISCOVERY_ID,
    message
  };
}

function unresolvedAnalysis(queryId: string): SqlQueryTargetAnalysis {
  return {
    contentHash: queryId,
    status: "unsupported",
    uncertainty: ["unsupported"],
    targets: [],
    diagnostics: [{
      code: "unsupported_statement",
      uncertainty: "unsupported",
      message:
        "No explicitly bound database adapter operation analyzed this query."
    }],
    truncated: false
  };
}

function analyzeUnboundQuery(queryId: string, sql: string): SqlQueryTargetAnalysis {
  return (catalogIndependentStatement.test(sql) || isTargetlessTransaction(sql))
    ? {
      contentHash: queryId,
      status: "supported",
      uncertainty: [],
      targets: [],
      diagnostics: [],
      truncated: false
    }
    : unresolvedAnalysis(queryId);
}

function registryMatchesCatalog(
  catalog: DatabaseCatalog,
  registry: DatabaseAdapterRegistry
): boolean {
  const registered = registry.list().find((adapter) =>
    adapter.identity.adapterId === catalog.adapter.adapterId
  )?.identity;
  return (
    registered !== undefined &&
    registered.adapterVersion === catalog.adapter.adapterVersion &&
    registered.family === catalog.adapter.family &&
    registered.dialect === catalog.adapter.dialect &&
    registered.flavor === catalog.adapter.flavor
  );
}

export function applicationQueryOperationSnapshotKeys(
  catalogs: readonly DatabaseCatalog[],
  registry: DatabaseAdapterRegistry | undefined
): readonly string[] {
  const adapters = new Map(
    (registry?.list() ?? []).map((adapter) => [
      adapter.identity.adapterId,
      adapter
    ])
  );
  return [...new Set(catalogs.map((catalog) => {
    const operation = adapters.get(
      catalog.adapter.adapterId
    )?.applicationQueryTargets;
    return operation === undefined
      ? `application-query-operation:${catalog.adapter.adapterId}:unavailable`
      : `application-query-operation:${operation.operationId}@` +
        operation.operationVersion;
  }))].sort();
}

export function analyzeApplicationQueries(
  inputs: readonly WorkspaceInput[],
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  catalogs: readonly DatabaseCatalog[],
  policy: ApplicationQueryResolutionPolicy,
  registry: DatabaseAdapterRegistry | undefined,
  inferredCatalogId?: string,
  connectionCatalogs?: ReadonlyMap<string, ApplicationQueryConnectionCatalog>
): ApplicationQueryAnalysisBatch {
  const queries: ApplicationQueryLinkInput[] = [];
  const uncertainties: ApplicationQueryUncertaintyInput[] = [];
  const parseFailures: ParseFailure[] = [];
  let truncated = false;
  let totalTargets = 0;
  const inferred = inferredCatalogId === undefined ? undefined : catalogs.find(catalog => catalog.id === inferredCatalogId &&
    catalog.layer === "source_intent" && catalog.adapter.adapterId === "impact-atlas.database.postgresql");
  if (profiles.length === 0) {
    throw new TypeError("Application query analysis requires a profile.");
  }

  analysisLoop:
  for (const input of inputs) {
    // The byte budget applies before decoding. Large bundles still use the same AST and finding limits.
    const maxSourceBytes = 16 * 1024 * 1024;
    const file = readBoundedTypeScriptSource(input, workspace.identity.root, maxSourceBytes);
    if (!("text" in file)) {
      parseFailures.push(parseFailure(input.path, file.message));
      truncated ||= file.code === "input_too_large";
      continue;
    }
    const sourceText = file.text;

    for (const profile of profiles) {
      let discovery;
      try {
        discovery = discoverApplicationQueries(sourceText, {
          path: input.path,
          profile,
          evidence: {
            revision: workspace.identity.revision,
            profile: profile.id,
            validFrom: workspace.identity.generatedAt,
            stale: false
          }
        }, { maxSourceBytes });
      } catch {
        parseFailures.push(parseFailure(
          input.path,
          "Application query discovery failed within its safety boundary."
        ));
        continue;
      }
      truncated ||= discovery.truncated;
      if (profile === profiles[0]) {
        parseFailures.push(...discovery.parseFailures.map((failure) =>
          parseFailure(input.path, failure.message)
        ));
      }
      for (const query of discovery.uncertainties) {
        if (
          queries.length + uncertainties.length >=
            MAX_TOTAL_APPLICATION_QUERY_FACTS
        ) {
          truncated = true;
          break analysisLoop;
        }
        uncertainties.push({
          path: input.path,
          apiName: query.apiName,
          queryId: query.uncertaintyId,
          profileId: profile.id,
          reason: query.reason,
          location: query.location,
          ...(query.callLocation === undefined ? {} : { callLocation: query.callLocation }),
          ...(query.receiverName === undefined
            ? {}
            : { receiverName: query.receiverName }),
          ...(query.ownerSymbol === undefined
            ? {}
            : { ownerSymbol: query.ownerSymbol })
        });
      }

      for (const query of discovery.staticQueries) {
        if (
          queries.length + uncertainties.length >=
            MAX_TOTAL_APPLICATION_QUERY_FACTS ||
          totalTargets >= MAX_TOTAL_SQL_QUERY_TARGETS
        ) {
          truncated = true;
          break analysisLoop;
        }
        const binding = policy.bindings.find((item) =>
          item.queryId === query.handoffId &&
          item.profileId === profile.id
        );
        const callSite = query.callLocation;
        const connection = callSite && query.apiName === "query" ? connectionCatalogs?.get(
          JSON.stringify([input.path, callSite.startLine, callSite.startColumn, profile.id])) : undefined;
        const catalog = catalogs.find((item) =>
          item.id === binding?.catalogId
        ) ?? (binding === undefined && query.apiName === "query" ?
          connection ? catalogs.find(item => item.id === connection.catalogId) : inferred : undefined);
        if (
          catalog === undefined ||
          registry === undefined ||
          !registryMatchesCatalog(catalog, registry)
        ) {
          queries.push({
            path: input.path,
            apiName: query.apiName,
            queryId: query.handoffId,
            profileId: profile.id,
            location: query.location,
            analysis: binding === undefined
              ? analyzeUnboundQuery(query.handoffId, query.rawSql)
              : unresolvedAnalysis(query.handoffId),
            ...(query.receiverName === undefined
              ? {}
              : { receiverName: query.receiverName }),
            ...(query.ownerSymbol === undefined
              ? {}
              : { ownerSymbol: query.ownerSymbol })
          });
          if (binding !== undefined) {
            parseFailures.push(parseFailure(
              input.path,
              "The bound database adapter operation is unavailable."
            ));
          }
          continue;
        }
        try {
          const analysis = registry.extractApplicationQueryTargets(
            catalog.adapter.adapterId,
            {
            content: query.rawSql,
            contentHash: query.handoffId,
            evidence: [query.evidence],
            // Target spans are relative to the SQL literal, not the source file.
            path: `application-query:${query.handoffId}`,
            maxBytes: MAX_QUERY_BYTES,
            maxTokens: MAX_QUERY_TOKENS,
            maxTargets: Math.min(
              MAX_QUERY_TARGETS,
              MAX_TOTAL_SQL_QUERY_TARGETS - totalTargets
            ),
            maxDiagnostics: MAX_QUERY_DIAGNOSTICS
            }
          );
          totalTargets += analysis.targets.length;
          queries.push({
            path: input.path,
            apiName: query.apiName,
            queryId: query.handoffId,
            profileId: profile.id,
            location: query.location,
            analysis,
            ...(binding === undefined ? { inferredCatalogId: catalog.id,
              ...(connection?.defaultNamespace === undefined ? {} : {inferredDefaultNamespace:connection.defaultNamespace}) } : {}),
            ...(query.receiverName === undefined
              ? {}
              : { receiverName: query.receiverName }),
            ...(query.ownerSymbol === undefined
              ? {}
              : { ownerSymbol: query.ownerSymbol })
          });
        } catch (error) {
          parseFailures.push(parseFailure(
            input.path,
            "Static SQL target extraction failed within its safety boundary."
          ));
          if (error instanceof SqlQueryTargetError) {
            truncated = true;
            break analysisLoop;
          }
        }
      }
    }
  }

  return {
    queries,
    uncertainties,
    parseFailures,
    dynamicQueries: uncertainties.length,
    truncated,
    coverage: {
      extractorId: APPLICATION_QUERY_DISCOVERY_ID,
      extractorVersion: APPLICATION_QUERY_DISCOVERY_VERSION,
      subject:
        "Recognized literal TypeScript/JavaScript database query calls",
      status: "partial",
      detail:
        "Unknown APIs, ORMs, builders, concatenation, interpolation and runtime SQL remain unresolved."
    }
  };
}
