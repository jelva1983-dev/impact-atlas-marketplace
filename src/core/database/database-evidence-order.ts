import type { Evidence } from "../domain/index.js";
import { canonicalDatabaseJson } from "./canonical-database-json.js";

export function canonicalDatabaseEvidence(evidence: Evidence): string {
  return canonicalDatabaseJson({
    confidence: evidence.confidence,
    detail: evidence.detail ?? null,
    extractorId: evidence.extractorId,
    extractorVersion: evidence.extractorVersion,
    kind: evidence.kind,
    location: evidence.location === undefined
      ? null
      : {
        endColumn: evidence.location.endColumn ?? null,
        endLine: evidence.location.endLine ?? null,
        path: evidence.location.path,
        startColumn: evidence.location.startColumn,
        startLine: evidence.location.startLine
      },
    profile: evidence.profile,
    provenance: evidence.provenance,
    sourceTruthClass: evidence.sourceTruthClass ?? null,
    ...(evidence.sourceRevision === undefined ? {} : { sourceRevision: evidence.sourceRevision }),
    ...(evidence.sourceContentHash === undefined ? {} : { sourceContentHash: evidence.sourceContentHash }),
    revision: evidence.revision,
    stale: evidence.stale,
    validFrom: evidence.validFrom,
    validTo: evidence.validTo ?? null
  });
}
