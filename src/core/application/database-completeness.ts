import type { DatabaseCatalog } from "../database/index.js";
import type {
  ExtractorCoverage,
  ParseFailure
} from "../domain/index.js";

export interface DatabaseCompletenessInputs {
  readonly extractors: readonly ExtractorCoverage[];
  readonly parseFailures: readonly ParseFailure[];
}

export function databaseCompletenessInputs(
  catalogs: readonly DatabaseCatalog[]
): DatabaseCompletenessInputs {
  const extractors: ExtractorCoverage[] = [];
  const parseFailures: ParseFailure[] = [];

  for (const catalog of catalogs) {
    if (catalog.coverage.length === 0) {
      extractors.push({
        extractorId: catalog.adapter.adapterId,
        extractorVersion: catalog.adapter.adapterVersion,
        subject: "database catalog coverage declaration",
        status: "failed",
        detail: "Database catalog coverage is missing."
      });
    } else {
      extractors.push(...catalog.coverage.map((coverage) => ({
        extractorId: coverage.extractorId,
        extractorVersion: coverage.extractorVersion,
        subject: coverage.subject,
        status: coverage.status,
        ...(coverage.detail === undefined
          ? {}
          : { detail: coverage.detail })
      })));
    }

    const objectCapability = catalog.capabilities.find((capability) =>
      capability.capabilityId === "catalog.objects"
    );
    if (objectCapability?.status !== "supported") {
      const status = objectCapability?.status === "partial"
        ? "partial"
        : "failed";
      extractors.push({
        extractorId: catalog.adapter.adapterId,
        extractorVersion: catalog.adapter.adapterVersion,
        subject: "database catalog object visibility",
        status,
        detail: objectCapability === undefined
          ? "The catalog.objects capability declaration is missing."
          : objectCapability.reason ??
            `Catalog object visibility is ${objectCapability.status}.`
      });
    }

    for (const diagnostic of catalog.diagnostics) {
      if (diagnostic.severity !== "error") {
        continue;
      }
      parseFailures.push({
        path: diagnostic.location?.path ?? `database:${catalog.id}`,
        extractorId: diagnostic.adapterId,
        message: `${diagnostic.code}: ${diagnostic.message}`
      });
    }
  }

  return { extractors, parseFailures };
}
