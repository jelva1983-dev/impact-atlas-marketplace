import { describe, expect, it } from "vitest";

import {
  DatabaseAdapterRegistry,
  type DatabaseAdapter
} from "../../src/core/database/index.js";

function adapter(
  adapterId: string,
  family: string,
  dialect: string,
  refines: readonly string[] = []
): DatabaseAdapter {
  return {
    identity: {
      adapterId,
      adapterVersion: "1",
      family,
      dialect,
      flavor: adapterId
    },
    capabilities: [],
    refines,
    detect: () => undefined
  };
}

function registry(...adapters: readonly DatabaseAdapter[]) {
  return new DatabaseAdapterRegistry(adapters.map((item) => ({
    trust: "built_in" as const,
    adapter: item
  })));
}

describe("database adapter refinement topology", () => {
  it("rejects missing and cross-dialect refinement targets", () => {
    expect(() => registry(
      adapter("flavor", "postgresql", "postgresql", ["missing"])
    )).toThrow(/unknown adapter/);

    expect(() => registry(
      adapter("postgresql", "postgresql", "postgresql"),
      adapter("sqlite", "sqlite", "sqlite", ["postgresql"])
    )).toThrow(/incompatible refinement/);
  });

  it("rejects refinement cycles and snapshots registration metadata", () => {
    expect(() => registry(
      adapter("one", "family", "dialect", ["two"]),
      adapter("two", "family", "dialect", ["one"])
    )).toThrow(/cycle/);

    const source = adapter("source", "family", "dialect");
    const registered = registry(source).list()[0];
    if (registered === undefined) {
      throw new Error("Missing registered adapter.");
    }
    (source.identity as { adapterId: string }).adapterId = "mutated";
    expect(registered.identity.adapterId).toBe("source");
    expect(Object.isFrozen(registered.identity)).toBe(true);
  });
});
