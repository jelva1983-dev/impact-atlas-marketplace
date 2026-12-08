import type { Evidence } from "./evidence.js";

declare const entityIdBrand: unique symbol;
declare const lineageIdBrand: unique symbol;
declare const snapshotIdBrand: unique symbol;

export type EntityId = string & { readonly [entityIdBrand]: true };
export type LineageId = string & { readonly [lineageIdBrand]: true };
export type SnapshotId = string & { readonly [snapshotIdBrand]: true };

export type EntityKind =
  | "repository"
  | "module"
  | "file"
  | "symbol"
  | "route"
  | "api_operation"
  | "query"
  | "database_object"
  | "migration"
  | "environment"
  | "test"
  | "job"
  | "queue"
  | "external_service"
  | "generated_artifact";

export type RelationKind =
  | "contains"
  | "imports"
  | "exports"
  | "calls"
  | "reads"
  | "writes"
  | "references"
  | "applies_to"
  | "grants_on"
  | "executes"
  | "refreshes"
  | "exposes"
  | "tests"
  | "generates"
  | "generated_from"
  | "migrates"
  | "deploys_to"
  | "observed_call"
  | "may_call";

export interface GraphEntity {
  readonly id: EntityId;
  readonly lineageId: LineageId;
  readonly snapshotId: SnapshotId;
  readonly kind: EntityKind;
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface DependencyEdge {
  readonly id: string;
  readonly source: EntityId;
  readonly target: EntityId;
  readonly relation: RelationKind;
  readonly directed: true;
  readonly evidence: readonly Evidence[];
  readonly condition?: string;
}

export interface ProjectGraph {
  readonly snapshotId: SnapshotId;
  readonly entities: readonly GraphEntity[];
  readonly edges: readonly DependencyEdge[];
}
