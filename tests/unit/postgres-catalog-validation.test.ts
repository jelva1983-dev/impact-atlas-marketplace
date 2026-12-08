import { describe, expect, it } from "vitest";

import {
  createPostgresCatalog,
  type PostgresCatalogInput
} from "../../src/adapters/database/index.js";

function input(): PostgresCatalogInput {
  return {
    provenance: "source_intent",
    serverVersion: "17",
    databaseNameFingerprint: "sha256-database",
    objects: [{
      kind: "view",
      schema: "public",
      name: "accounts_view",
      owner: "owner",
      materialized: false,
      definitionHash: "sha256-definition",
      securityBarrier: true
    }]
  };
}

describe("PostgreSQL catalog runtime validation", () => {
  it("rejects computed ID overrides and unknown cyclic fields", () => {
    const malicious = input() as unknown as {
      objects: Array<Record<string, unknown>>;
    };
    malicious.objects[0]!.id = "attacker-controlled";
    expect(() => createPostgresCatalog(
      malicious as unknown as PostgresCatalogInput
    )).toThrow(/unsupported field/);

    const cyclic = input() as unknown as {
      objects: Array<Record<string, unknown>>;
    };
    cyclic.objects[0]!.secret = cyclic.objects[0];
    expect(() => createPostgresCatalog(
      cyclic as unknown as PostgresCatalogInput
    )).toThrow(/unsupported field/);
  });

  it("returns frozen projected facts and rejects raw database names", () => {
    const catalog = createPostgresCatalog(input());
    expect(Object.isFrozen(catalog)).toBe(true);
    expect(Object.isFrozen(catalog.objects)).toBe(true);
    expect(Object.isFrozen(catalog.objects[0])).toBe(true);

    expect(() => createPostgresCatalog({
      ...input(),
      databaseNameFingerprint: "production_database"
    })).toThrow(/fingerprint is invalid/);
  });

  it("rejects duplicate table column names or ordinals", () => {
    const column = {
      name: "id",
      ordinal: 1,
      dataType: "uuid",
      nullable: false
    };
    expect(() => createPostgresCatalog({
      ...input(),
      objects: [{
        kind: "table",
        schema: "public",
        name: "accounts",
        owner: "owner",
        rowLevelSecurity: true,
        forceRowLevelSecurity: false,
        columns: [column, { ...column }],
        primaryKey: ["id"]
      }]
    })).toThrow(/duplicate column/);
  });

  it("rejects invalid enum and boolean values for every catalog family", () => {
    const table = {
      kind: "table",
      schema: "public",
      name: "accounts",
      owner: "owner",
      rowLevelSecurity: true,
      forceRowLevelSecurity: false,
      columns: [{
        name: "id",
        ordinal: 1,
        dataType: "uuid",
        nullable: false,
        identity: "always"
      }],
      primaryKey: ["id"]
    };
    const view = input().objects[0]!;
    const routine = {
      kind: "function",
      schema: "public",
      name: "account",
      identityArguments: "uuid",
      owner: "owner",
      resultType: "void",
      language: "sql",
      volatility: "stable",
      securityDefiner: false,
      bodyHash: "sha256-body"
    };
    const trigger = {
      kind: "trigger",
      schema: "public",
      tableName: "accounts",
      name: "account_trigger",
      timing: "before",
      events: ["insert"],
      functionSchema: "public",
      functionName: "account",
      functionIdentityArguments: "uuid",
      enabled: "origin"
    };
    const policy = {
      kind: "policy",
      schema: "public",
      tableName: "accounts",
      name: "account_policy",
      command: "select",
      permissive: true,
      roles: ["authenticated"]
    };
    const grant = {
      kind: "grant",
      target: { kind: "table", schema: "public", name: "accounts" },
      grantee: "authenticated",
      grantor: "owner",
      privileges: ["SELECT"],
      grantable: false
    };
    const invalidObjects: readonly Record<string, unknown>[] = [
      { ...table, rowLevelSecurity: "true" },
      { ...table, forceRowLevelSecurity: 1 },
      {
        ...table,
        columns: [{ ...table.columns[0], identity: "sometimes" }]
      },
      { ...view, materialized: "false" },
      { ...view, securityBarrier: 1 },
      { ...routine, volatility: "trusted" },
      { ...routine, securityDefiner: "false" },
      { ...trigger, timing: "during" },
      { ...trigger, events: ["execute"] },
      { ...trigger, enabled: "enabled" },
      { ...policy, command: "superuser" },
      { ...policy, permissive: "yes" },
      { ...grant, target: { ...grant.target, kind: "server" } },
      { ...grant, privileges: ["SUPERUSER"] },
      { ...grant, grantable: "false" }
    ];

    for (const object of invalidObjects) {
      expect(() => createPostgresCatalog({
        ...input(),
        objects: [object]
      } as unknown as PostgresCatalogInput)).toThrow(/invalid/);
    }
  });
});
