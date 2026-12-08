import {
  compareCodePoints
} from "./canonical-database-json.js";
import { canonicalDatabaseEvidence } from "./database-evidence-order.js";
import type {
  BuiltInDatabaseAdapter,
  DatabaseApplicationQueryTargetOperation,
  DatabaseAdapter,
  DatabaseAdapterCandidate,
  DatabaseDetectionFailure,
  DatabaseDetectionOptions,
  DatabaseDetectionResult,
  DatabaseDetectionStream,
  DatabaseStreamResolution,
  ExplicitDatabaseAdapterSelection
} from "./database-adapter.js";
import {
  APPLICATION_QUERY_TARGET_CAPABILITY_ID
} from "./database-adapter.js";
import type {
  SqlIdentifierPart,
  SqlQueryTargetAnalysis,
  SqlQueryTargetInput
} from "./sql-query-target-types.js";
import type {
  DatabaseQueryIdentifierResolution
} from "./database-adapter.js";

const DEFAULT_MINIMUM_CONFIDENCE = 0.6;
const DEFAULT_AMBIGUITY_MARGIN = 0.05;
const DEFAULT_MAX_STREAMS = 1_000;
const MAX_BUILT_IN_ADAPTERS = 128;

function queryOperationFor(
  adapter: DatabaseAdapter
): DatabaseApplicationQueryTargetOperation | undefined {
  const capabilities = adapter.capabilities.filter((capability) =>
    capability.capabilityId === APPLICATION_QUERY_TARGET_CAPABILITY_ID
  );
  if (capabilities.length > 1) {
    throw new TypeError(
      `Database adapter ${adapter.identity.adapterId} declares duplicate ` +
      `${APPLICATION_QUERY_TARGET_CAPABILITY_ID} capabilities.`
    );
  }
  const capability = capabilities[0];
  const operation = adapter.applicationQueryTargets;
  const declaresCallable =
    capability?.status === "supported" || capability?.status === "partial";
  if (declaresCallable !== (operation !== undefined)) {
    throw new TypeError(
      `Database adapter ${adapter.identity.adapterId} query-target ` +
      "capability does not agree with its callable operation."
    );
  }
  if (operation === undefined) {
    return undefined;
  }
  requireText(operation.operationId, "Application-query operation ID");
  requireText(
    operation.operationVersion,
    "Application-query operation version"
  );
  return operation;
}

function requireText(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new TypeError(`${label} must not be empty.`);
  }
}

function validateUnitInterval(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${label} must be between 0 and 1.`);
  }
}

function candidateOrder(
  left: DatabaseAdapterCandidate,
  right: DatabaseAdapterCandidate
): number {
  return (
    right.confidence - left.confidence ||
    compareCodePoints(left.adapter.adapterId, right.adapter.adapterId)
  );
}

function streamOrder(
  left: DatabaseDetectionStream,
  right: DatabaseDetectionStream
): number {
  return compareCodePoints(left.streamId, right.streamId);
}

function normalizeSelections(
  selections: readonly ExplicitDatabaseAdapterSelection[]
): ReadonlyMap<string, ExplicitDatabaseAdapterSelection> {
  const sorted = [...selections].sort((left, right) =>
    compareCodePoints(left.streamId, right.streamId)
  );
  const result = new Map<string, ExplicitDatabaseAdapterSelection>();
  for (const selection of sorted) {
    requireText(selection.streamId, "Explicit selection stream ID");
    requireText(selection.adapterId, "Explicit selection adapter ID");
    requireText(selection.reason, "Explicit selection reason");
    if (result.has(selection.streamId)) {
      throw new TypeError(
        `Duplicate explicit database selection for stream ${selection.streamId}.`
      );
    }
    result.set(selection.streamId, selection);
  }
  return result;
}

function validateStreams(
  streams: readonly DatabaseDetectionStream[],
  maximum: number
): readonly DatabaseDetectionStream[] {
  if (!Number.isInteger(maximum) || maximum < 1) {
    throw new RangeError("Database detection maxStreams must be a positive integer.");
  }
  if (streams.length > maximum) {
    throw new RangeError(
      `Database detection received ${streams.length} streams; limit is ${maximum}.`
    );
  }
  const sorted = streams.map((stream) => ({
    streamId: stream.streamId,
    kind: stream.kind,
    contentHash: stream.contentHash,
    signals: [...stream.signals].sort(compareCodePoints),
    evidence: [...stream.evidence].sort((left, right) =>
      compareCodePoints(
        canonicalDatabaseEvidence(left),
        canonicalDatabaseEvidence(right)
      )
    ),
    ...(stream.path === undefined ? {} : { path: stream.path }),
    ...(stream.mediaType === undefined ? {} : { mediaType: stream.mediaType })
  })).sort(streamOrder);
  for (let index = 0; index < sorted.length; index += 1) {
    const stream = sorted[index] as DatabaseDetectionStream;
    requireText(stream.streamId, "Database detection stream ID");
    requireText(stream.kind, "Database detection stream kind");
    requireText(stream.contentHash, "Database detection content hash");
    if (index > 0 && stream.streamId === sorted[index - 1]?.streamId) {
      throw new TypeError(`Duplicate database detection stream: ${stream.streamId}.`);
    }
  }
  return sorted;
}

function explicitResolution(
  streamId: string,
  selection: ExplicitDatabaseAdapterSelection,
  adapter: DatabaseAdapter,
  candidates: readonly DatabaseAdapterCandidate[]
): DatabaseStreamResolution {
  return {
    streamId,
    status: "selected",
    source: "explicit",
    adapter: adapter.identity,
    candidates,
    reason: selection.reason
  };
}

function automaticResolution(
  streamId: string,
  candidates: readonly DatabaseAdapterCandidate[],
  adaptersById: ReadonlyMap<string, DatabaseAdapter>,
  minimumConfidence: number,
  ambiguityMargin: number
): DatabaseStreamResolution {
  const first = candidates[0];
  if (first === undefined || first.confidence < minimumConfidence) {
    return {
      streamId,
      status: "unknown",
      candidates,
      reason: first === undefined
        ? "No trusted adapter produced evidence for this stream."
        : `Best confidence ${first.confidence} is below ${minimumConfidence}.`
    };
  }
  const second = candidates[1];
  const closeCompetitors = candidates.slice(1).filter((candidate) =>
    first.confidence - candidate.confidence <= ambiguityMargin
  );
  const refinements = new Set(
    adaptersById.get(first.adapter.adapterId)?.refines ?? []
  );
  if (
    second !== undefined &&
    closeCompetitors.some((candidate) =>
      !refinements.has(candidate.adapter.adapterId)
    )
  ) {
    return {
      streamId,
      status: "ambiguous",
      candidates,
      reason:
        `Top adapter candidates are within ambiguity margin ${ambiguityMargin}.`
    };
  }
  return {
    streamId,
    status: "selected",
    source: "detected",
    adapter: first.adapter,
    candidates,
    reason: first.reason
  };
}

interface StreamClaims {
  readonly candidates: readonly DatabaseAdapterCandidate[];
  readonly failures: readonly DatabaseDetectionFailure[];
}

async function detectStream(
  stream: DatabaseDetectionStream,
  adapters: readonly DatabaseAdapter[]
): Promise<StreamClaims> {
  const candidates: DatabaseAdapterCandidate[] = [];
  const failures: DatabaseDetectionFailure[] = [];
  for (const adapter of adapters) {
    try {
      const claim = await adapter.detect(stream);
      if (claim === undefined) {
        continue;
      }
      validateUnitInterval(
        claim.confidence,
        `Detection confidence from ${adapter.identity.adapterId}`
      );
      requireText(claim.reason, "Database detection reason");
      if (claim.evidence.length === 0) {
        throw new TypeError("Automatic database detection requires evidence.");
      }
      candidates.push({
        adapter: adapter.identity,
        confidence: claim.confidence,
        evidence: [...claim.evidence].sort((left, right) =>
          compareCodePoints(
            canonicalDatabaseEvidence(left),
            canonicalDatabaseEvidence(right)
          )
        ),
        reason: claim.reason
      });
    } catch (error) {
      failures.push({
        streamId: stream.streamId,
        adapterId: adapter.identity.adapterId,
        message: error instanceof Error
          ? "Adapter detection failed."
          : "Adapter detection failed with a non-error value."
      });
    }
  }
  candidates.sort(candidateOrder);
  failures.sort((left, right) =>
    compareCodePoints(left.adapterId, right.adapterId)
  );
  return { candidates, failures };
}

export class DatabaseAdapterRegistry {
  readonly #adapters: readonly DatabaseAdapter[];
  readonly #byId: ReadonlyMap<string, DatabaseAdapter>;

  constructor(registrations: readonly BuiltInDatabaseAdapter[]) {
    if (registrations.length > MAX_BUILT_IN_ADAPTERS) {
      throw new RangeError(
        `At most ${MAX_BUILT_IN_ADAPTERS} built-in database adapters are allowed.`
      );
    }
    const adapters = registrations
      .map((registration) => {
        if (registration.trust !== "built_in") {
          throw new TypeError("Only built-in database adapters may be registered.");
        }
        const identity = registration.adapter.identity;
        requireText(identity.adapterId, "Database adapter ID");
        requireText(identity.adapterVersion, "Database adapter version");
        requireText(identity.family, "Database adapter family");
        requireText(identity.dialect, "Database adapter dialect");
        for (const refinedAdapterId of registration.adapter.refines ?? []) {
          requireText(refinedAdapterId, "Refined database adapter ID");
          if (refinedAdapterId === identity.adapterId) {
            throw new TypeError(
              `Database adapter ${identity.adapterId} cannot refine itself.`
            );
          }
        }
        const refines = Object.freeze([
          ...new Set(registration.adapter.refines ?? [])
        ].sort(compareCodePoints));
        const applicationQueryTargets = queryOperationFor(
          registration.adapter
        );
        return Object.freeze({
          identity: Object.freeze({ ...identity }),
          capabilities: Object.freeze(
            structuredClone([...registration.adapter.capabilities])
              .map((capability) => Object.freeze(capability))
          ),
          ...(refines.length === 0 ? {} : { refines }),
          ...(applicationQueryTargets === undefined
            ? {}
            : {
              applicationQueryTargets: Object.freeze({
                operationId: applicationQueryTargets.operationId,
                operationVersion: applicationQueryTargets.operationVersion,
                extractTargets:
                  applicationQueryTargets.extractTargets.bind(
                    applicationQueryTargets
                  ),
                resolveIdentifier:
                  applicationQueryTargets.resolveIdentifier.bind(
                    applicationQueryTargets
                  )
              })
            }),
          detect: registration.adapter.detect.bind(registration.adapter)
        });
      })
      .sort((left, right) =>
        compareCodePoints(left.identity.adapterId, right.identity.adapterId)
      );
    for (let index = 1; index < adapters.length; index += 1) {
      if (adapters[index]?.identity.adapterId ===
        adapters[index - 1]?.identity.adapterId) {
        throw new TypeError(
          `Duplicate database adapter ID: ${adapters[index]?.identity.adapterId}.`
        );
      }
    }
    const adapterById = new Map(
      adapters.map((adapter) => [adapter.identity.adapterId, adapter])
    );
    for (const adapter of adapters) {
      for (const refinedId of adapter.refines ?? []) {
        const target = adapterById.get(refinedId);
        if (target === undefined) {
          throw new TypeError(
            `Database adapter ${adapter.identity.adapterId} refines an unknown adapter.`
          );
        }
        if (
          target.identity.family !== adapter.identity.family ||
          target.identity.dialect !== adapter.identity.dialect
        ) {
          throw new TypeError(
            `Database adapter ${adapter.identity.adapterId} has an incompatible refinement.`
          );
        }
      }
    }
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (adapterId: string): void => {
      if (visiting.has(adapterId)) {
        throw new TypeError("Database adapter refinement graph contains a cycle.");
      }
      if (visited.has(adapterId)) {
        return;
      }
      visiting.add(adapterId);
      for (const target of adapterById.get(adapterId)?.refines ?? []) {
        visit(target);
      }
      visiting.delete(adapterId);
      visited.add(adapterId);
    };
    for (const adapter of adapters) {
      visit(adapter.identity.adapterId);
    }
    this.#adapters = Object.freeze(adapters);
    this.#byId = adapterById;
  }

  list(): readonly DatabaseAdapter[] {
    return this.#adapters;
  }

  extractApplicationQueryTargets(
    adapterId: string,
    input: SqlQueryTargetInput
  ): SqlQueryTargetAnalysis {
    requireText(adapterId, "Database adapter ID");
    const operation = this.#byId.get(adapterId)?.applicationQueryTargets;
    if (operation === undefined) {
      throw new TypeError(
        `Database adapter ${adapterId} has no static query-target operation.`
      );
    }
    return operation.extractTargets(input);
  }

  resolveApplicationQueryIdentifier(
    adapterId: string,
    identifier: SqlIdentifierPart
  ): DatabaseQueryIdentifierResolution {
    requireText(adapterId, "Database adapter ID");
    const operation = this.#byId.get(adapterId)?.applicationQueryTargets;
    if (operation === undefined) {
      throw new TypeError(
        `Database adapter ${adapterId} has no identifier-resolution operation.`
      );
    }
    return operation.resolveIdentifier(identifier);
  }

  async detect(
    streams: readonly DatabaseDetectionStream[],
    options: DatabaseDetectionOptions = {}
  ): Promise<DatabaseDetectionResult> {
    const minimumConfidence =
      options.minimumConfidence ?? DEFAULT_MINIMUM_CONFIDENCE;
    const ambiguityMargin =
      options.ambiguityMargin ?? DEFAULT_AMBIGUITY_MARGIN;
    validateUnitInterval(minimumConfidence, "Database minimum confidence");
    validateUnitInterval(ambiguityMargin, "Database ambiguity margin");
    const orderedStreams = validateStreams(
      streams,
      options.maxStreams ?? DEFAULT_MAX_STREAMS
    );
    const selections = normalizeSelections(options.explicitSelections ?? []);
    for (const selection of selections.values()) {
      if (!orderedStreams.some((stream) =>
        stream.streamId === selection.streamId
      )) {
        throw new TypeError(
          `Explicit selection references unknown stream ${selection.streamId}.`
        );
      }
      if (!this.#byId.has(selection.adapterId)) {
        throw new TypeError(
          `Explicit selection references unknown adapter ${selection.adapterId}.`
        );
      }
    }

    const resolutions: DatabaseStreamResolution[] = [];
    const failures: DatabaseDetectionFailure[] = [];
    for (const stream of orderedStreams) {
      const claims = await detectStream(stream, this.#adapters);
      failures.push(...claims.failures);
      const selection = selections.get(stream.streamId);
      if (selection !== undefined) {
        resolutions.push(explicitResolution(
          stream.streamId,
          selection,
          this.#byId.get(selection.adapterId) as DatabaseAdapter,
          claims.candidates
        ));
      } else {
        resolutions.push(automaticResolution(
          stream.streamId,
          claims.candidates,
          this.#byId,
          minimumConfidence,
          ambiguityMargin
        ));
      }
    }
    failures.sort((left, right) =>
      compareCodePoints(left.streamId, right.streamId) ||
      compareCodePoints(left.adapterId, right.adapterId)
    );
    return { streams: resolutions, failures };
  }
}
