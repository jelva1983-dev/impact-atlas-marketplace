import {
  type AuthorityRequirementV1,
  type CapabilityAuthorityFactV1,
  type CurrentBaselineFactsV1
} from "../../src/core/change-contract/change-contract-domain.js";
import {
  type ChangeContractAdapterDependenciesV1,
  type CurrentContractAuthorityVerificationRequestV1,
  type CurrentContractAuthorityVerificationV1,
  type CurrentPredecessorRequestV1,
  type CurrentPredecessorResultV1,
  type TrustedProviderResultV1
} from "../../src/adapters/change-contract/change-contract-proposal-adapter.js";

const FAKE_PROVIDER_CALL_JOURNAL_LIMIT = 1_024;

export type FakeTrustedProviderStepV1<T> =
  | Readonly<{
      kind: "return";
      result: TrustedProviderResultV1<T>;
    }>
  | Readonly<{
      kind: "malformed";
      value: unknown;
    }>
  | Readonly<{
      kind: "throw";
      value?: unknown;
    }>;

export interface FakeChangeContractProviderScriptsV1 {
  readonly baseline: readonly FakeTrustedProviderStepV1<
    CurrentBaselineFactsV1
  >[];
  readonly authority: readonly FakeTrustedProviderStepV1<
    CurrentContractAuthorityVerificationV1
  >[];
  readonly capabilities: readonly FakeTrustedProviderStepV1<
    readonly CapabilityAuthorityFactV1[]
  >[];
  readonly predecessor: readonly FakeTrustedProviderStepV1<
    CurrentPredecessorResultV1
  >[];
}

export type FakeChangeContractProviderCallV1 =
  | Readonly<{
      order: number;
      port: "baseline";
      operation: "getCurrentBaseline";
    }>
  | Readonly<{
      order: number;
      port: "authority";
      operation: "verifyCurrentAuthority";
      input: CurrentContractAuthorityVerificationRequestV1;
    }>
  | Readonly<{
      order: number;
      port: "capability";
      operation: "verifyCurrentCapabilities";
      requirements: readonly AuthorityRequirementV1[];
    }>
  | Readonly<{
      order: number;
      port: "predecessor";
      operation: "getCurrentPredecessorFacts";
      input: CurrentPredecessorRequestV1;
    }>;

type FakeChangeContractProviderCallWithoutOrderV1 =
  | Readonly<{
      port: "baseline";
      operation: "getCurrentBaseline";
    }>
  | Readonly<{
      port: "authority";
      operation: "verifyCurrentAuthority";
      input: CurrentContractAuthorityVerificationRequestV1;
    }>
  | Readonly<{
      port: "capability";
      operation: "verifyCurrentCapabilities";
      requirements: readonly AuthorityRequirementV1[];
    }>
  | Readonly<{
      port: "predecessor";
      operation: "getCurrentPredecessorFacts";
      input: CurrentPredecessorRequestV1;
    }>;

export interface FakeChangeContractProviderCallCountsV1 {
  readonly baseline: number;
  readonly authority: number;
  readonly capability: number;
  readonly predecessor: number;
}

export interface FakeChangeContractProvidersV1 {
  readonly dependencies: ChangeContractAdapterDependenciesV1;
  calls(): readonly FakeChangeContractProviderCallV1[];
  callCounts(): FakeChangeContractProviderCallCountsV1;
}

function cloneAndFreezePlainTestData<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(
      value.map((item) => cloneAndFreezePlainTestData(item))
    ) as T;
  }
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      copy[key] = cloneAndFreezePlainTestData(
        (value as Record<string, unknown>)[key]
      );
    }
    return Object.freeze(copy) as T;
  }
  return value;
}

function copyScript<T>(
  script: readonly FakeTrustedProviderStepV1<T>[]
): readonly FakeTrustedProviderStepV1<T>[] {
  return Object.freeze(script.map((step) => {
    if (step.kind === "throw") {
      return Object.freeze({ kind: step.kind, value: step.value });
    }
    if (step.kind === "malformed") {
      return Object.freeze({
        kind: step.kind,
        value: cloneAndFreezePlainTestData(step.value)
      });
    }
    return Object.freeze({
      kind: step.kind,
      result: cloneAndFreezePlainTestData(step.result)
    });
  }));
}

function frozenCallSnapshot(
  journal: readonly FakeChangeContractProviderCallV1[]
): readonly FakeChangeContractProviderCallV1[] {
  return cloneAndFreezePlainTestData(journal);
}

/**
 * Creates four deterministic test-only providers backed exclusively by
 * caller-supplied scripts. No ambient time, random source, environment,
 * filesystem, network, database, or module-global state is consulted.
 */
export function createFakeChangeContractProvidersV1(
  configured: FakeChangeContractProviderScriptsV1
): FakeChangeContractProvidersV1 {
  const scripts = {
    authority: copyScript(configured.authority),
    baseline: copyScript(configured.baseline),
    capabilities: copyScript(configured.capabilities),
    predecessor: copyScript(configured.predecessor)
  };
  const cursors = {
    authority: 0,
    baseline: 0,
    capabilities: 0,
    predecessor: 0
  };
  const journal: FakeChangeContractProviderCallV1[] = [];

  function record(call: FakeChangeContractProviderCallWithoutOrderV1): void {
    if (journal.length >= FAKE_PROVIDER_CALL_JOURNAL_LIMIT) {
      throw new Error("fake_provider_call_journal_exhausted");
    }
    journal.push(cloneAndFreezePlainTestData({
      ...call,
      order: journal.length + 1
    }) as FakeChangeContractProviderCallV1);
  }

  function takeStep<T>(
    script: readonly FakeTrustedProviderStepV1<T>[],
    cursor: number
  ): FakeTrustedProviderStepV1<T> {
    const step = script[cursor];
    if (step === undefined) {
      throw new Error("fake_provider_script_exhausted");
    }
    return step;
  }

  async function settle<T>(
    step: FakeTrustedProviderStepV1<T>
  ): Promise<TrustedProviderResultV1<T>> {
    if (step.kind === "throw") {
      throw step.value ?? new Error("fake_provider_scripted_throw");
    }
    if (step.kind === "malformed") {
      return step.value as TrustedProviderResultV1<T>;
    }
    return step.result;
  }

  const baseline: ChangeContractAdapterDependenciesV1["baseline"] =
    Object.freeze({
      async getCurrentBaseline() {
        record({
          operation: "getCurrentBaseline",
          port: "baseline"
        });
        const step = takeStep(scripts.baseline, cursors.baseline);
        cursors.baseline += 1;
        return settle(step);
      }
    });

  const authority: ChangeContractAdapterDependenciesV1["authority"] =
    Object.freeze({
      async verifyCurrentAuthority(
        input: CurrentContractAuthorityVerificationRequestV1
      ) {
        record({
          input: cloneAndFreezePlainTestData(input),
          operation: "verifyCurrentAuthority",
          port: "authority"
        });
        const step = takeStep(scripts.authority, cursors.authority);
        cursors.authority += 1;
        return settle(step);
      }
    });

  const capabilities: ChangeContractAdapterDependenciesV1["capabilities"] =
    Object.freeze({
      async verifyCurrentCapabilities(
        requirements: readonly AuthorityRequirementV1[]
      ) {
        record({
          operation: "verifyCurrentCapabilities",
          port: "capability",
          requirements: cloneAndFreezePlainTestData(requirements)
        });
        const step = takeStep(scripts.capabilities, cursors.capabilities);
        cursors.capabilities += 1;
        return settle(step);
      }
    });

  const predecessor: ChangeContractAdapterDependenciesV1["predecessor"] =
    Object.freeze({
      async getCurrentPredecessorFacts(input: CurrentPredecessorRequestV1) {
        record({
          input: cloneAndFreezePlainTestData(input),
          operation: "getCurrentPredecessorFacts",
          port: "predecessor"
        });
        const step = takeStep(scripts.predecessor, cursors.predecessor);
        cursors.predecessor += 1;
        return settle(step);
      }
    });

  return Object.freeze({
    dependencies: Object.freeze({
      authority,
      baseline,
      capabilities,
      predecessor
    }),
    calls: () => frozenCallSnapshot(journal),
    callCounts: () => Object.freeze({
      authority: cursors.authority,
      baseline: cursors.baseline,
      capability: cursors.capabilities,
      predecessor: cursors.predecessor
    })
  });
}
