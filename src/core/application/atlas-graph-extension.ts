import type {
  AnalysisProfile,
  ExtractorCoverage,
  ParseFailure,
  RelationDiagnosticCountAdmission
} from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import type { TypeScriptExternalCallTarget } from "../extraction/typescript-extractor.js";
import type { GitWorkspaceSnapshot } from "../workspace/git-workspace.js";
import type { DatabaseGraphObject } from "./database-graph-contributor.js";

export interface AtlasGraphExtensionContext {
  readonly builder: InMemoryGraphBuilder;
  readonly workspace: GitWorkspaceSnapshot;
  readonly profiles: readonly AnalysisProfile[];
  readonly databaseObjects: readonly DatabaseGraphObject[];
}

export interface AtlasGraphExtensionResult {
  readonly extractors?: readonly ExtractorCoverage[];
  readonly partialInputs?: readonly import("../domain/index.js").SkippedInput[];
  readonly parseFailures?: readonly ParseFailure[];
  readonly unknownRelations?: number;
  readonly unknownRelationContributions?:
    readonly RelationDiagnosticCountAdmission[];
  readonly truncated?: boolean;
}

/**
 * Adds a bounded, immutable analysis projection to the shared Atlas graph.
 * Snapshot keys must identify every semantic input used by contribute().
 */
export interface AtlasGraphExtension {
  readonly snapshotKeys: readonly string[];
  readonly claimedPaths?: readonly string[];
  readonly externalTypeScriptCalls?: readonly TypeScriptExternalCallTarget[];
  /** Source-proven schema candidate for unbound literal PostgreSQL queries. */
  readonly inferredApplicationQueryCatalogId?: string;
  readonly applicationQueryConnectionCatalogs?: ReadonlyMap<string, import("./application-query-linker.js").ApplicationQueryConnectionCatalog>;
  contribute(context: AtlasGraphExtensionContext): AtlasGraphExtensionResult;
}
