import { randomUUID } from "node:crypto";

import {
  DATABASE_CATALOG_GRAPH_VERSION,
  DATABASE_SEMANTIC_IDENTITY_VERSION
} from "../../core/index.js";
import { stableId } from "../../core/infrastructure/hash.js";
import type {
  AtlasRefreshProvenance,
  AtlasToolError
} from "./tool-contracts.js";

export const REFRESH_PROVENANCE_VERSION =
  "impact-atlas.refresh-provenance.v1" as const;

const PROCESS_INSTANCE_ID = stableId(
  "refresh-process",
  JSON.stringify({
    pid: process.pid,
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    nonce: randomUUID()
  })
);

const runtimeIdentity = Object.freeze({
  processInstanceId: PROCESS_INSTANCE_ID,
  nodeVersion: process.version,
  platform: process.platform,
  architecture: process.arch,
  pid: process.pid
});

export class RefreshProvenanceTracker {
  readonly requestCorrelationId = stableId("refresh-request", randomUUID());
  readonly #startedAt = new Date().toISOString();
  readonly #mode: "full" | "incremental";
  #projectId: string | "NONE" = "NONE";
  #worktreeId: string | "NONE" = "NONE";
  #overlayId: string | "NONE" = "NONE";
  #profiles: readonly string[] = Object.freeze([]);
  #candidateGenerationId: string | "NONE" = "NONE";
  #publishedSnapshotId: string | "NONE" = "NONE";

  constructor(mode: "full" | "incremental") {
    this.#mode = mode;
  }

  get processInstanceId(): string {
    return PROCESS_INSTANCE_ID;
  }

  requested(input: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly overlayId: string;
    readonly profiles: readonly string[];
  }): void {
    this.#projectId = input.projectId;
    this.#worktreeId = input.worktreeId;
    this.#overlayId = input.overlayId;
    this.#profiles = Object.freeze([...input.profiles]);
  }

  candidate(generationId: string): void {
    this.#candidateGenerationId = generationId;
  }

  published(snapshotId: string): void {
    this.#candidateGenerationId = snapshotId;
    this.#publishedSnapshotId = snapshotId;
  }

  success(
    publishedSnapshotId: string,
    currentSnapshotId: string | undefined,
    terminalState: "published" | "reused_current_generation"
  ): AtlasRefreshProvenance {
    const currentConfirmed = currentSnapshotId !== undefined;
    const superseded = currentConfirmed &&
      currentSnapshotId !== publishedSnapshotId;
    return this.#receipt({
      terminalState,
      publishedSnapshotId,
      publisherProcess: terminalState === "published" ? runtimeIdentity : null,
      currentPointerResult: !currentConfirmed
        ? "not_confirmed"
        : superseded
          ? "published_snapshot_superseded"
          : "published_snapshot_current",
      failureStage: "NONE",
      failureCode: "NONE",
      anotherPublisherWon: superseded,
      superseded
    });
  }

  failure(
    failureStage: AtlasRefreshProvenance["failureStage"],
    failureCode: AtlasToolError["code"],
    currentSnapshotId?: string
  ): AtlasRefreshProvenance {
    const publicationConfirmed = this.#publishedSnapshotId !== "NONE";
    const currentConfirmed = publicationConfirmed &&
      currentSnapshotId !== undefined;
    const superseded = currentConfirmed &&
      currentSnapshotId !== this.#publishedSnapshotId;
    return this.#receipt({
      terminalState: "failed",
      publishedSnapshotId: this.#publishedSnapshotId,
      publisherProcess: publicationConfirmed ? runtimeIdentity : null,
      currentPointerResult: !currentConfirmed
        ? "not_confirmed"
        : superseded
          ? "published_snapshot_superseded"
          : "published_snapshot_current",
      failureStage,
      failureCode,
      anotherPublisherWon: superseded,
      superseded
    });
  }

  #receipt(input: Pick<
    AtlasRefreshProvenance,
    | "terminalState"
    | "publishedSnapshotId"
    | "publisherProcess"
    | "currentPointerResult"
    | "failureStage"
    | "failureCode"
    | "anotherPublisherWon"
    | "superseded"
  >): AtlasRefreshProvenance {
    return Object.freeze({
      schemaVersion: REFRESH_PROVENANCE_VERSION,
      requestCorrelationId: this.requestCorrelationId,
      requestProcess: runtimeIdentity,
      requested: Object.freeze({
        projectId: this.#projectId,
        worktreeId: this.#worktreeId,
        overlayId: this.#overlayId,
        profiles: this.#profiles
      }),
      mode: this.#mode,
      startedAt: this.#startedAt,
      terminalAt: new Date().toISOString(),
      terminalState: input.terminalState,
      candidateGenerationId: this.#candidateGenerationId,
      publishedSnapshotId: input.publishedSnapshotId,
      publisherProcess: input.publisherProcess,
      currentPointerResult: input.currentPointerResult,
      failureStage: input.failureStage,
      failureCode: input.failureCode,
      anotherPublisherWon: input.anotherPublisherWon,
      superseded: input.superseded,
      databaseSemanticIdentityVersion:
        DATABASE_SEMANTIC_IDENTITY_VERSION,
      databaseCatalogGraphVersion: DATABASE_CATALOG_GRAPH_VERSION
    });
  }
}
