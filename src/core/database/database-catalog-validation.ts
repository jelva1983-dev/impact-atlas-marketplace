import type {
  DatabaseCapability,
  DatabaseCoverage,
  DatabaseDiagnostic
} from "./database-ir.js";

const CAPABILITY_STATUSES = new Set([
  "supported",
  "partial",
  "unsupported",
  "not_applicable",
  "failed"
]);
const EXTRACTOR_STATUSES = new Set([
  "supported",
  "partial",
  "unsupported",
  "failed"
]);
const DIAGNOSTIC_SEVERITIES = new Set(["info", "warning", "error"]);
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/u;

function text(value: string, label: string): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 2_048 ||
    CONTROL_CHARACTER.test(value)
  ) {
    throw new TypeError(`${label} is invalid.`);
  }
}

export function validateDatabaseCatalogMetadata(
  capabilities: readonly DatabaseCapability[],
  coverage: readonly DatabaseCoverage[],
  diagnostics: readonly DatabaseDiagnostic[],
  generatedAt: string
): void {
  text(generatedAt, "Database catalog generation time");
  for (const capability of capabilities) {
    if (!CAPABILITY_STATUSES.has(capability.status)) {
      throw new TypeError("Database capability status is invalid.");
    }
  }
  for (const entry of coverage) {
    text(entry.subject, "Database coverage subject");
    text(entry.extractorId, "Database coverage extractor ID");
    text(entry.extractorVersion, "Database coverage extractor version");
    if (!EXTRACTOR_STATUSES.has(entry.status)) {
      throw new TypeError("Database coverage status is invalid.");
    }
  }
  for (const diagnostic of diagnostics) {
    text(diagnostic.code, "Database diagnostic code");
    text(diagnostic.message, "Database diagnostic message");
    text(diagnostic.adapterId, "Database diagnostic adapter ID");
    if (!DIAGNOSTIC_SEVERITIES.has(diagnostic.severity)) {
      throw new TypeError("Database diagnostic severity is invalid.");
    }
  }
}
