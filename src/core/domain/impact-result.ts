import type { AnalysisScope } from "./analysis-scope.js";
import type { DependencyEdge, EntityId } from "./graph.js";

export type CompletenessState = "complete" | "incomplete";
export type ImpactVerdict = "safe_to_scope" | "incomplete";

export interface CompletenessReason {
  readonly code:
    | "MISSING_IDENTITY"
    | "MISSING_PROFILE"
    | "OVERLAY_NOT_FRESH"
    | "EXTRACTOR_PARTIAL"
    | "EXTRACTOR_UNAVAILABLE"
    | "PARSE_FAILURE"
    | "SKIPPED_UNKNOWN_IMPACT"
    | "UNKNOWN_RELATION"
    | "STALE_EVIDENCE"
    | "SYMBOL_SELECTION_UNCONFIRMED"
    | "TRUNCATED";
  readonly message: string;
  readonly subject?: string;
}

export interface CompletenessReport {
  readonly state: CompletenessState;
  readonly verdict: ImpactVerdict;
  readonly blockingReasons: readonly CompletenessReason[];
  readonly advisoryReasons: readonly CompletenessReason[];
}

export interface TraversalReport {
  readonly maxDepth: number;
  readonly maxResults: number;
  readonly reachedDepth: number;
  readonly resultCount: number;
  readonly truncated: boolean;
  readonly direction?: "forward" | "reverse" | "both";
  readonly status?: "complete" | "partial" | "incomplete";
  readonly maxNodes?: number;
  readonly maxPaths?: number;
  readonly currentDepth?: number;
  readonly visitedNodes?: number;
  readonly visitedEntities?: readonly EntityId[];
  readonly exploredPaths?: number;
  readonly frontierCount?: number;
  readonly frontiers?: readonly TraversalFrontier[];
  readonly cycles?: readonly TraversalCycle[];
  readonly deepestPaths?: readonly TraversalPathReceipt[];
}

export type TraversalStopReason =
  | "terminal"
  | "external-frontier"
  | "dynamic-frontier"
  | "cycle"
  | "depth-limit"
  | "node-limit"
  | "path-limit"
  | "result-limit"
  | "unknown-relation"
  | "profile-excluded"
  | "authorization-boundary"
  | "missing-extractor"
  | "truncated-mcp-receipt";

export interface TraversalFrontier {
  readonly entityId: EntityId;
  readonly depth: number;
  readonly reason: TraversalStopReason;
  readonly continuation?: string;
}

export interface TraversalCycle {
  readonly entities: readonly EntityId[];
  readonly closingEdgeId: string;
}

export interface TraversalPathReceipt {
  readonly entities: readonly EntityId[];
  readonly edgeIds: readonly string[];
  readonly depth: number;
  readonly stopReason: TraversalStopReason;
}

export interface ImpactResult {
  readonly summary: {
    readonly affectedEntities: number;
    readonly affectedFiles: number;
    readonly evidenceLocations: number;
    readonly entitiesWithoutFile: number;
    readonly fileExamples: readonly string[];
  };
  readonly changedEntities: readonly EntityId[];
  readonly impactedEntities: readonly EntityId[];
  readonly traversedEdges: readonly DependencyEdge[];
  readonly traversal: TraversalReport;
  readonly scope: AnalysisScope;
  readonly completeness: CompletenessReport;
}
