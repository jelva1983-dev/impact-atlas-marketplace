import type { SourceLocation } from "../domain/index.js";
import { RELATION_DIAGNOSTIC_PRIMARY_REASONS } from
  "../domain/relation-diagnostics.js";
import type { WorkspaceInput } from "../workspace/git-workspace.js";
import type { TypeScriptFileFacts } from "./typescript-extractor.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validLocation(value: unknown): value is SourceLocation {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.startLine === "number" &&
    typeof value.startColumn === "number"
  );
}

function arrayWithLocations(value: unknown): value is Array<
  Record<string, unknown> & { location: SourceLocation }
> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) => isRecord(item) && validLocation(item.location)
    )
  );
}

function rebaseLocation(
  location: SourceLocation,
  filePath: string
): SourceLocation {
  return { ...location, path: filePath };
}

function validUnknownRelationDiagnostics(
  value: unknown,
  expectedTotal: unknown
): boolean {
  if (
    !Array.isArray(value) ||
    !Number.isSafeInteger(expectedTotal) ||
    (expectedTotal as number) < 0
  ) {
    return false;
  }
  let total = 0;
  const reasons = new Set<string>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item.primaryReason !== "string" ||
      !RELATION_DIAGNOSTIC_PRIMARY_REASONS.includes(
        item.primaryReason as typeof RELATION_DIAGNOSTIC_PRIMARY_REASONS[number]
      ) ||
      reasons.has(item.primaryReason) ||
      !Number.isSafeInteger(item.count) ||
      (item.count as number) <= 0 ||
      !isRecord(item.facets) ||
      total > Number.MAX_SAFE_INTEGER - (item.count as number)
    ) {
      return false;
    }
    reasons.add(item.primaryReason);
    total += item.count as number;
  }
  return total === expectedTotal;
}

export function readCachedTypeScriptFacts(
  value: unknown,
  input: WorkspaceInput
): TypeScriptFileFacts | undefined {
  if (
    !isRecord(value) ||
    !arrayWithLocations(value.declarations) ||
    !value.declarations.every(
      (declaration) => typeof declaration.symbolIdentity === "string"
    ) ||
    !arrayWithLocations(value.imports) ||
    !value.imports.every((item) => item.importEquals === undefined || item.importEquals === true) ||
    !arrayWithLocations(value.exports) ||
    !arrayWithLocations(value.calls) ||
    (value.unmodeledMemberCalls !== undefined && !arrayWithLocations(value.unmodeledMemberCalls)) ||
    (value.modifiedJestGlobals !== undefined && (!Array.isArray(value.modifiedJestGlobals) ||
      !value.modifiedJestGlobals.every(name => typeof name === "string"))) ||
    !arrayWithLocations(value.staticFileReads) ||
    !value.staticFileReads.every(
      (item) => typeof item.targetPath === "string" &&
        (item.viaArrayMap === undefined || item.viaArrayMap === true)
    ) ||
    !Array.isArray(value.parseFailures) ||
    !value.parseFailures.every(
      (failure) =>
        isRecord(failure) &&
        typeof failure.extractorId === "string" &&
        typeof failure.message === "string"
    ) ||
    typeof value.unknownRelations !== "number" ||
    !validUnknownRelationDiagnostics(
      value.unknownRelationDiagnostics,
      value.unknownRelations
    )
  ) {
    return undefined;
  }

  const cached = value as unknown as TypeScriptFileFacts;
  return {
    ...cached,
    path: input.path,
    contentHash: input.contentHash,
    declarations: cached.declarations.map((item) => ({
      ...item,
      location: rebaseLocation(item.location, input.path)
    })),
    imports: cached.imports.map((item) => ({
      ...item,
      location: rebaseLocation(item.location, input.path)
    })),
    exports: cached.exports.map((item) => ({
      ...item,
      location: rebaseLocation(item.location, input.path)
    })),
    calls: cached.calls.map((item) => ({
      ...item,
      location: rebaseLocation(item.location, input.path)
    })),
    ...(cached.unmodeledMemberCalls === undefined ? {} : {
      unmodeledMemberCalls: cached.unmodeledMemberCalls.map((item) => ({
        ...item, location: rebaseLocation(item.location, input.path)
      }))
    }),
    staticFileReads: cached.staticFileReads.map((item) => ({
      ...item,
      location: rebaseLocation(item.location, input.path)
    })),
    parseFailures: cached.parseFailures.map((failure) => ({
      ...failure,
      path: input.path
    }))
  };
}
