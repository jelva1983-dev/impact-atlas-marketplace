import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import type { DatabaseWorkspaceContext } from "./database-ir.js";
import type { SourceLocation } from "../domain/index.js";
import { sha256, stableId } from "../infrastructure/hash.js";

export type ApplicationDatabaseReferenceOperation =
  | "reads"
  | "writes"
  | "executes"
  | "references";

export type ApplicationDatabaseReferenceTerminalState =
  | "LINKED"
  | "STATIC_UNRESOLVED"
  | "EXPLICIT_DYNAMIC_UNSUPPORTED"
  | "EXCLUDED_WITH_REASON";

export interface ApplicationDatabaseReference {
  readonly referenceId: string;
  readonly callerWitness?: SourceLocation;
  readonly callId: string;
  readonly path: string;
  readonly moduleId: string;
  readonly ownerSymbolId?: string;
  readonly profileId: string;
  readonly apiClass: string;
  readonly operation: ApplicationDatabaseReferenceOperation;
  readonly targetKind: "relation" | "routine";
  readonly targetSchema?: string;
  readonly targetName?: string;
  readonly observedArgumentCount?: number;
  readonly argumentShape?: "absent" | "static_object" | "dynamic";
  readonly argumentNames?: readonly string[];
  readonly argumentValueKinds?: readonly string[];
  readonly fieldNames?: readonly string[];
  readonly terminalState: ApplicationDatabaseReferenceTerminalState;
  readonly exclusionReason?: string;
  readonly contextClass: string;
  readonly location: SourceLocation;
  readonly targetObjectId?: string;
  readonly dependencyObjectIds: readonly string[];
  readonly confidence: "confirmed" | "may" | "unknown";
  readonly securityControlIds: readonly string[];
}

export interface ApplicationDatabaseReferenceAnalysis {
  readonly formatVersion: 1;
  readonly analysisId: string;
  readonly analysisHash: string;
  readonly workspace: DatabaseWorkspaceContext;
  readonly catalogId: string;
  readonly sourceAnalysisId: string;
  readonly references: readonly ApplicationDatabaseReference[];
  readonly truncated: boolean;
}

export interface ApplicationDatabaseReferenceAnalysisInput {
  readonly workspace: DatabaseWorkspaceContext;
  readonly catalogId: string;
  readonly sourceAnalysisId: string;
  readonly references: readonly Omit<
    ApplicationDatabaseReference,
    "referenceId"
  >[];
  readonly truncated: boolean;
}

export type UnboundApplicationDatabaseReferenceAnalysis = Omit<ApplicationDatabaseReferenceAnalysis, "catalogId"> &
  { readonly catalogId?: undefined };
type UnboundApplicationDatabaseReferenceAnalysisInput = Omit<ApplicationDatabaseReferenceAnalysisInput, "catalogId"> &
  { readonly catalogId?: undefined };

export function createApplicationDatabaseReferenceAnalysis(
  input: ApplicationDatabaseReferenceAnalysisInput
): ApplicationDatabaseReferenceAnalysis;
export function createApplicationDatabaseReferenceAnalysis(
  input: UnboundApplicationDatabaseReferenceAnalysisInput
): UnboundApplicationDatabaseReferenceAnalysis;
export function createApplicationDatabaseReferenceAnalysis(
  input: ApplicationDatabaseReferenceAnalysisInput | UnboundApplicationDatabaseReferenceAnalysisInput
): ApplicationDatabaseReferenceAnalysis | UnboundApplicationDatabaseReferenceAnalysis {
  const references = input.references.map((reference) => {
    if (input.catalogId === undefined && (
      reference.terminalState === "LINKED" || reference.targetObjectId !== undefined ||
      reference.dependencyObjectIds.length !== 0 || reference.securityControlIds.length !== 0
    )) {
      throw new TypeError("An unbound application query cannot claim database or security targets.");
    }
    const semantic = canonicalDatabaseJson(
      reference as unknown as DatabaseJsonValue
    );
    return {
      ...reference,
      dependencyObjectIds: [...new Set(reference.dependencyObjectIds)]
        .sort(compareCodePoints),
      securityControlIds: [...new Set(reference.securityControlIds)]
        .sort(compareCodePoints),
      ...(reference.argumentNames === undefined
        ? {}
        : { argumentNames: [...new Set(reference.argumentNames)].sort(compareCodePoints) }),
      ...(reference.argumentValueKinds === undefined
        ? {}
        : { argumentValueKinds: [...reference.argumentValueKinds] }),
      ...(reference.fieldNames === undefined
        ? {}
        : { fieldNames: [...new Set(reference.fieldNames)].sort(compareCodePoints) }),
      referenceId: stableId("application-database-reference", semantic)
    };
  }).sort((left, right) =>
    compareCodePoints(left.referenceId, right.referenceId)
  );
  const semantic: DatabaseJsonValue = {
    ...(input.catalogId === undefined ? {} : { catalogId: input.catalogId }),
    references: references as unknown as DatabaseJsonValue,
    sourceAnalysisId: input.sourceAnalysisId,
    truncated: input.truncated,
    workspace: input.workspace as unknown as DatabaseJsonValue
  };
  const analysisHash = sha256(canonicalDatabaseJson({
    domain: "impact-atlas.application-database-references.v1",
    semantic
  }));
  const identity = {
    formatVersion: 1 as const,
    analysisId: stableId("application-database-analysis", analysisHash),
    analysisHash,
    workspace: input.workspace
  };
  const data = {
    sourceAnalysisId: input.sourceAnalysisId,
    references,
    truncated: input.truncated
  };
  return freezeDatabaseValue(input.catalogId === undefined
    ? { ...identity, ...data }
    : { ...identity, catalogId: input.catalogId, ...data });
}
