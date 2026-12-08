import type {
  AnalysisProfile,
  Evidence,
  ProjectGraph
} from "../../../core/domain/index.js";
import type { InMemoryGraphBuilder } from
  "../../../core/graph/in-memory-graph.js";
import { stableId } from "../../../core/infrastructure/hash.js";
import type { GitWorkspaceSnapshot } from
  "../../../core/workspace/git-workspace.js";
import { moduleKey } from "../../../core/application/graph-keys.js";
import type { SupabaseApplicationLinkageResult } from
  "./supabase-js-application-linkage-types.js";

export const SUPABASE_APPLICATION_PATH_COMPOSITION_VERSION = "1";

export interface SupabaseApplicationPathContribution {
  readonly clientEntities: number;
  readonly linkedClientQueries: number;
  readonly unsupportedClientQueries: number;
}

function evidence(
  workspace: GitWorkspaceSnapshot,
  profile: AnalysisProfile,
  call: SupabaseApplicationLinkageResult["calls"][number],
  complete: boolean
): readonly Evidence[] {
  return [{
    kind: complete ? "resolved" : "inferred",
    confidence: complete ? "confirmed" : "may",
    extractorId: "supabase-application-path-composition",
    extractorVersion: SUPABASE_APPLICATION_PATH_COMPOSITION_VERSION,
    revision: workspace.identity.revision,
    profile: profile.id,
    provenance: "static_source",
    sourceTruthClass: "SOURCE_STATIC_DERIVATION",
    validFrom: workspace.identity.generatedAt,
    stale: false,
    location: call.location,
    detail:
      "Exact static owner-to-client provenance for one literal Supabase database reference; not runtime execution."
  }];
}

export function contributeSupabaseApplicationPaths(
  builder: InMemoryGraphBuilder,
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  application: SupabaseApplicationLinkageResult,
  typescriptGraph: ProjectGraph
): SupabaseApplicationPathContribution {
  const profileById = new Map<string, AnalysisProfile>(
    profiles.map((profile) => [profile.id, profile])
  );
  const clientById = new Map(application.clients.map((client) => [
    client.clientId,
    client
  ]));
  const symbolByOwnerId = new Map<string, ProjectGraph["entities"][number]>();
  for (const entity of typescriptGraph.entities) {
    if (entity.kind !== "symbol" || typeof entity.attributes.path !== "string") {
      continue;
    }
    symbolByOwnerId.set(
      stableId(
        "supabase-symbol",
        `${entity.attributes.path}\u0000${entity.name}`
      ),
      entity
    );
  }
  let clientEntities = 0;
  let linkedClientQueries = 0;
  let unsupportedClientQueries = 0;

  for (const call of application.calls) {
    const profile = profileById.get(call.profileId);
    const client = clientById.get(call.clientId);
    const query = builder.findEntityByKey([
      workspace.identity.projectId,
      "query",
      call.databaseReferenceId ?? call.callId,
      call.profileId
    ].join(":"));
    const owner = call.ownerSymbolId === undefined
      ? undefined
      : symbolByOwnerId.get(call.ownerSymbolId);
    const source = owner?.attributes.path === call.path
      ? owner
      : builder.findEntityByKey(moduleKey(workspace.identity.projectId, call.path));
    if (profile === undefined || client === undefined || query === undefined ||
      source === undefined) {
      unsupportedClientQueries += 1;
      continue;
    }
    const complete = client.complete && call.target.confidence === "confirmed";
    const wrapperNames = client.wrapperChain.flatMap((symbolId) => {
      const wrapper = symbolByOwnerId.get(symbolId);
      return wrapper === undefined ? [] : [wrapper.name];
    });
    const displayFactory = wrapperNames.at(-1) ?? client.factory;
    const clientEntity = builder.addEntity({
      key: [
        workspace.identity.projectId,
        "supabase-client-path",
        call.callId,
        call.profileId
      ].join(":"),
      kind: "api_operation",
      name: displayFactory,
      attributes: {
        apiName: call.apiName,
        clientId: client.clientId,
        complete,
        entryKind: "supabase_client_provenance",
        factory: client.factory,
        path: call.path,
        profileId: call.profileId,
        runtimeSurface: client.runtimeSurface,
        sourceIntentOnly: true,
        wrapperChain: JSON.stringify(client.wrapperChain),
        wrapperNames: JSON.stringify(wrapperNames),
        wrapperDepth: client.wrapperDepth
      }
    });
    const proof = evidence(workspace, profile, call, complete);
    builder.addEdge({
      source: source.id,
      target: clientEntity.id,
      relation: "calls",
      evidence: proof,
      condition: `supabase-client:${call.clientId}`
    });
    builder.addEdge({
      source: clientEntity.id,
      target: query.id,
      relation: "calls",
      evidence: proof,
      condition: `supabase-call:${call.callId}`
    });
    clientEntities += 1;
    linkedClientQueries += 1;
  }
  return { clientEntities, linkedClientQueries, unsupportedClientQueries };
}
