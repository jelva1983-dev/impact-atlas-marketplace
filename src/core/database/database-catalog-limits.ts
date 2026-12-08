import type { DatabaseJsonValue } from "./canonical-database-json.js";
import type { DatabaseCatalogInput } from "./database-ir.js";

const MAX_CATALOG_OBJECTS = 50_000;
const MAX_OBJECT_REFERENCES = 2_000;
const MAX_OBJECT_EVIDENCE = 256;
const MAX_REFERENCE_EVIDENCE = 256;
const MAX_NAMESPACE_COMPONENTS = 64;
const MAX_METADATA_ENTRIES = 10_000;
const MAX_JSON_DEPTH = 64;
const MAX_OBJECT_JSON_BYTES = 1024 * 1024;
const MAX_TOTAL_JSON_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_JSON_NODES = 1_000_000;
const MAX_TOTAL_REFERENCES = 200_000;
const MAX_TOTAL_EVIDENCE = 500_000;
const MAX_TOTAL_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_EVIDENCE_TEXT = 4_096;

function boundedLength(
  values: readonly unknown[],
  maximum: number,
  label: string
): void {
  if (values.length > maximum) {
    throw new RangeError(`${label} exceeds the limit of ${maximum}.`);
  }
}

interface JsonMetrics {
  readonly depth: number;
  readonly nodes: number;
}

function jsonMetrics(value: DatabaseJsonValue): JsonMetrics {
  let maximum = 0;
  let nodes = 0;
  const pending: Array<{ value: DatabaseJsonValue; depth: number }> = [{
    value,
    depth: 1
  }];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      continue;
    }
    nodes += 1;
    if (nodes > MAX_TOTAL_JSON_NODES) {
      return { depth: maximum, nodes };
    }
    maximum = Math.max(maximum, current.depth);
    if (maximum > MAX_JSON_DEPTH) {
      return { depth: maximum, nodes };
    }
    if (Array.isArray(current.value)) {
      for (const entry of current.value) {
        pending.push({ value: entry, depth: current.depth + 1 });
      }
    } else if (typeof current.value === "object" && current.value !== null) {
      for (const entry of Object.values(current.value)) {
        pending.push({ value: entry, depth: current.depth + 1 });
      }
    }
  }
  return { depth: maximum, nodes };
}

function validateJson(
  value: DatabaseJsonValue,
  label: string
): { readonly bytes: number; readonly nodes: number } {
  const metrics = jsonMetrics(value);
  if (metrics.depth > MAX_JSON_DEPTH) {
    throw new RangeError(`${label} exceeds the JSON depth limit.`);
  }
  if (metrics.nodes > MAX_TOTAL_JSON_NODES) {
    throw new RangeError(`${label} exceeds the JSON node limit.`);
  }
  const serialized = JSON.stringify(value);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > MAX_OBJECT_JSON_BYTES) {
    throw new RangeError(`${label} exceeds the JSON byte limit.`);
  }
  return { bytes, nodes: metrics.nodes };
}

function evidenceText(value: string | undefined, label: string): void {
  if (value !== undefined && value.length > MAX_EVIDENCE_TEXT) {
    throw new RangeError(`${label} exceeds the text limit.`);
  }
}

function validateEvidence(
  evidence: DatabaseCatalogInput["objects"][number]["evidence"]
): void {
  for (const item of evidence) {
    for (const value of [
      item.extractorId,
      item.extractorVersion,
      item.revision,
      item.profile,
      item.validFrom,
      item.validTo,
      item.detail,
      item.location?.path
    ]) {
      evidenceText(value, "Database evidence");
    }
  }
}

export function validateDatabaseCatalogLimits(
  input: DatabaseCatalogInput
): void {
  let totalReferences = 0;
  let totalEvidence = 0;
  let totalJsonBytes = 0;
  let totalJsonNodes = 0;
  boundedLength(input.objects, MAX_CATALOG_OBJECTS, "Database catalog objects");
  boundedLength(
    input.capabilities,
    MAX_METADATA_ENTRIES,
    "Database catalog capabilities"
  );
  boundedLength(
    input.coverage,
    MAX_METADATA_ENTRIES,
    "Database catalog coverage"
  );
  boundedLength(
    input.diagnostics,
    MAX_METADATA_ENTRIES,
    "Database catalog diagnostics"
  );
  const metadataBytes = new TextEncoder().encode(JSON.stringify({
    capabilities: input.capabilities,
    coverage: input.coverage,
    diagnostics: input.diagnostics
  })).byteLength;
  if (metadataBytes > MAX_TOTAL_METADATA_BYTES) {
    throw new RangeError("Database catalog metadata byte budget exceeded.");
  }

  for (const object of input.objects) {
    boundedLength(
      object.identity.namespace,
      MAX_NAMESPACE_COMPONENTS,
      "Database object namespace"
    );
    boundedLength(
      object.references,
      MAX_OBJECT_REFERENCES,
      "Database object references"
    );
    boundedLength(
      object.evidence,
      MAX_OBJECT_EVIDENCE,
      "Database object evidence"
    );
    totalReferences += object.references.length;
    totalEvidence += object.evidence.length;
    validateEvidence(object.evidence);
    const attributes = validateJson(
      object.attributes as DatabaseJsonValue,
      "Database object attributes"
    );
    totalJsonBytes += attributes.bytes;
    totalJsonNodes += attributes.nodes;
    if (object.dialectDetail !== undefined) {
      const detail = validateJson(
        object.dialectDetail,
        "Database dialect detail"
      );
      totalJsonBytes += detail.bytes;
      totalJsonNodes += detail.nodes;
    }
    for (const reference of object.references) {
      boundedLength(
        reference.target.identity.namespace,
        MAX_NAMESPACE_COMPONENTS,
        "Database reference target namespace"
      );
      boundedLength(
        reference.evidence,
        MAX_REFERENCE_EVIDENCE,
        "Database reference evidence"
      );
      totalEvidence += reference.evidence.length;
      validateEvidence(reference.evidence);
    }
  }
  if (totalReferences > MAX_TOTAL_REFERENCES) {
    throw new RangeError("Database catalog reference budget exceeded.");
  }
  if (totalEvidence > MAX_TOTAL_EVIDENCE) {
    throw new RangeError("Database catalog evidence budget exceeded.");
  }
  if (totalJsonBytes > MAX_TOTAL_JSON_BYTES) {
    throw new RangeError("Database catalog JSON byte budget exceeded.");
  }
  if (totalJsonNodes > MAX_TOTAL_JSON_NODES) {
    throw new RangeError("Database catalog JSON node budget exceeded.");
  }
}
