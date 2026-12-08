import type { AnalysisProfile } from "../domain/index.js";
import type { RelationDiagnosticAggregate } from "../domain/relation-diagnostics.js";
import type { CallFact, TypeScriptExternalCallTarget, TypeScriptFileFacts } from "../extraction/typescript-extractor.js";
import { matchingImportProfiles } from "./typescript-graph-evidence.js";

function callSiteKey(call: Pick<CallFact, "location" | "calleeName">): string {
  const { path, startLine, startColumn, endLine, endColumn } = call.location;
  return JSON.stringify([path, startLine, startColumn, endLine, endColumn, call.calleeName]);
}

export function afterUnsupportedCallRecovery(
  file: TypeScriptFileFacts,
  recovered: number
): { readonly unknownRelations: number; readonly unknownRelationDiagnostics: readonly RelationDiagnosticAggregate[] } {
  const reason = "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED";
  const diagnostic = file.unknownRelationDiagnostics.find((entry) => entry.primaryReason === reason);
  if (recovered === 0) return file;
  if (diagnostic === undefined || recovered > diagnostic.count) {
    throw new Error("Recovered TypeScript call evidence exceeds the matching diagnostic count.");
  }
  const remaining = diagnostic.count - recovered;
  return {
    unknownRelations: file.unknownRelations - recovered,
    unknownRelationDiagnostics: file.unknownRelationDiagnostics.flatMap((entry) =>
      entry !== diagnostic ? [entry] : remaining === 0 ? [] : [{ ...entry, count: remaining }]
    )
  };
}

export function applyTypeScriptExternalCallTargets(
  facts: readonly TypeScriptFileFacts[],
  profiles: readonly AnalysisProfile[],
  claims: readonly TypeScriptExternalCallTarget[]
): readonly TypeScriptFileFacts[] {
  if (claims.length === 0) return facts;
  const bySite = new Map<string, Map<string, Set<string>>>();
  for (const claim of claims) {
    const key = callSiteKey(claim);
    const packages = bySite.get(key) ?? new Map<string, Set<string>>();
    const covered = packages.get(claim.packageName) ?? new Set<string>();
    covered.add(claim.profileId);
    packages.set(claim.packageName, covered);
    bySite.set(key, packages);
  }
  return facts.map((file) => {
    if (file.unmodeledMemberCalls === undefined) return file;
    const resolved: CallFact[] = [];
    const recovered = new Set<CallFact>();
    for (const call of file.unmodeledMemberCalls) {
      const packages = bySite.get(callSiteKey(call));
      if (packages?.size !== 1) continue;
      const [packageName, covered] = packages.entries().next().value!;
      const required = matchingImportProfiles(profiles, call);
      if (required.length > 0 && required.every((profile) => covered.has(profile.id))) {
        resolved.push({ ...call, externalCallPackage: packageName });
        recovered.add(call);
      }
    }
    if (resolved.length === 0) return file;
    return {
      ...file,
      ...afterUnsupportedCallRecovery(file, recovered.size),
      calls: [...file.calls, ...resolved],
      unmodeledMemberCalls: file.unmodeledMemberCalls.filter((call) => !recovered.has(call))
    };
  });
}
