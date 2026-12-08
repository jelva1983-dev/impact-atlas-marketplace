import { stableId } from "../infrastructure/hash.js";
import {
  canonicalDatabaseJson,
  type DatabaseCatalog,
  type DatabaseJsonValue
} from "../database/index.js";

export const SOURCE_ONLY_ANALYSIS_CONTEXT_ID = "source-only-v1";

const MAX_ANALYSIS_CONTEXT_PARTS = 64;
const MAX_ANALYSIS_CONTEXT_PART_LENGTH = 512;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;
const ANALYSIS_LAYERS = new Set([
  "source_intent",
  "replayed",
  "live",
  "observed"
]);

export interface AnalysisContextInput {
  readonly layers: readonly (
    | "source_intent"
    | "replayed"
    | "live"
    | "observed"
  )[];
  readonly databaseContexts?: readonly string[];
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeParts(
  values: readonly string[] | undefined,
  label: string
): readonly string[] {
  if (values === undefined) {
    return [];
  }
  if (values.length > MAX_ANALYSIS_CONTEXT_PARTS) {
    throw new Error(`${label} exceeds the supported item limit.`);
  }
  return [...new Set(values.map((value) => {
    if (typeof value !== "string") {
      throw new Error(`${label} contains a non-string value.`);
    }
    const normalized = value.trim();
    if (
      normalized.length === 0 ||
      normalized.length > MAX_ANALYSIS_CONTEXT_PART_LENGTH ||
      CONTROL_CHARACTER.test(normalized)
    ) {
      throw new Error(`${label} contains an invalid value.`);
    }
    return normalized;
  }))].sort(compareCodePoints);
}

export function createAnalysisContextId(input: AnalysisContextInput): string {
  const layers = normalizeParts(input.layers, "Analysis layers");
  if (layers.some((layer) => !ANALYSIS_LAYERS.has(layer))) {
    throw new Error("Analysis layers contain an unsupported value.");
  }
  const databaseContexts = normalizeParts(
    input.databaseContexts,
    "Database contexts"
  );
  if (
    layers.length === 1 &&
    layers[0] === "source_intent" &&
    databaseContexts.length === 0
  ) {
    return SOURCE_ONLY_ANALYSIS_CONTEXT_ID;
  }
  if (layers.length === 0) {
    throw new Error("At least one analysis layer is required.");
  }
  return stableId(
    "analysis-context",
    JSON.stringify({ layers, databaseContexts })
  );
}

export function analysisContextIdForDatabaseCatalogs(
  catalogs: readonly DatabaseCatalog[]
): string {
  if (catalogs.length === 0) {
    return SOURCE_ONLY_ANALYSIS_CONTEXT_ID;
  }
  return createAnalysisContextId({
    layers: catalogs.map((catalog) => catalog.layer),
    databaseContexts: catalogs.map((catalog) =>
      stableId(
        "database-context",
        canonicalDatabaseJson({
          adapter: {
            dialect: catalog.adapter.dialect,
            family: catalog.adapter.family,
            flavor: catalog.adapter.flavor ?? null
          },
          context: catalog.context as unknown as DatabaseJsonValue,
          layer: catalog.layer,
          ...(catalog.sourceScopeId === undefined ? {} : { sourceScopeId: catalog.sourceScopeId })
        })
      )
    )
  });
}

export function normalizeAnalysisContextId(
  value: string | undefined
): string {
  if (value === undefined) {
    return SOURCE_ONLY_ANALYSIS_CONTEXT_ID;
  }
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_ANALYSIS_CONTEXT_PART_LENGTH ||
    CONTROL_CHARACTER.test(normalized)
  ) {
    throw new Error("Analysis context identity is invalid.");
  }
  return normalized;
}
