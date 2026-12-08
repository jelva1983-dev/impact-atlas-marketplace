export type {
  AnalysisScope,
  ExtractorCoverage,
  ExtractorStatus,
  OverlayFreshness,
  ParseFailure,
  SkippedInput
} from "./analysis-scope.js";
export type {
  Evidence,
  EvidenceKind,
  EvidenceProvenance,
  SourceTruthClass,
  RelationConfidence,
  SourceLocation
} from "./evidence.js";
export type {
  DependencyEdge,
  EntityId,
  EntityKind,
  GraphEntity,
  LineageId,
  ProjectGraph,
  RelationKind,
  SnapshotId
} from "./graph.js";
export type {
  CompletenessReason,
  CompletenessReport,
  CompletenessState,
  ImpactResult,
  ImpactVerdict,
  TraversalReport,
  TraversalCycle,
  TraversalFrontier,
  TraversalPathReceipt,
  TraversalStopReason
} from "./impact-result.js";
export {
  parseProfile,
  parseProfiles,
  type AnalysisProfile,
  type BuildMode,
  type ProfileId,
  type RuntimeTarget
} from "./profile.js";
export * from "./relation-diagnostics.js";
