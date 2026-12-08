import { describe, expect, it } from "vitest";

import {
  createPostgresCatalog,
  type PostgresCatalogInput,
  type PostgresCatalogObjectInput
} from "../../src/adapters/database/postgresql/postgres-catalog.js";
import {
  diffPostgresCatalogs
} from "../../src/adapters/database/postgresql/postgres-schema-diff.js";

function table(
  overrides: Partial<Extract<PostgresCatalogObjectInput, { kind: "table" }>> = {}
): Extract<PostgresCatalogObjectInput, { kind: "table" }> {
  return {
    kind: "table",
    schema: "public",
    name: "accounts",
    owner: "app_owner",
    rowLevelSecurity: true,
    forceRowLevelSecurity: false,
    columns: [
      {
        name: "id",
        ordinal: 1,
        dataType: "uuid",
        nullable: false,
        defaultExpressionHash: "gen-random-uuid"
      },
      {
        name: "email",
        ordinal: 2,
        dataType: "text",
        nullable: false
      }
    ],
    primaryKey: ["id"],
    ...overrides
  };
}

function catalog(
  objects: readonly PostgresCatalogObjectInput[],
  overrides: Partial<Omit<PostgresCatalogInput, "objects">> = {}
) {
  return createPostgresCatalog({
    provenance: "replayed_schema",
    serverVersion: "17.5",
    databaseNameFingerprint: "sha256-atlas-test",
    objects,
    ...overrides
  });
}

describe("PostgreSQL catalog model", () => {
  it("normalizes object collections into stable IDs and deterministic order", () => {
    const extension: PostgresCatalogObjectInput = {
      kind: "extension",
      name: "pgcrypto",
      schema: "public",
      version: "1.3"
    };
    const grant: PostgresCatalogObjectInput = {
      kind: "grant",
      target: { kind: "table", schema: "public", name: "accounts" },
      grantee: "app_user",
      grantor: "app_owner",
      privileges: ["UPDATE", "SELECT", "SELECT"],
      grantable: false
    };

    const first = catalog([table(), extension, grant]);
    const second = catalog([grant, table(), extension]);

    expect(first).toEqual(second);
    expect(first.id).toMatch(/^pgcatalog:/);
    expect(first.objects.map((object) => object.id)).toEqual(
      [...first.objects.map((object) => object.id)].sort()
    );
    const normalizedGrant = first.objects.find(
      (object) => object.kind === "grant"
    );
    expect(normalizedGrant?.kind === "grant" &&
      normalizedGrant.privileges).toEqual(["SELECT", "UPDATE"]);
  });

  it("rejects duplicate PostgreSQL identities", () => {
    expect(() => catalog([table(), table({ owner: "another_owner" })]))
      .toThrow(/Duplicate PostgreSQL catalog object/);
  });

  it("models every required Phase 4 catalog family", () => {
    const objects: readonly PostgresCatalogObjectInput[] = [
      table(),
      {
        kind: "view", schema: "reporting", name: "account_summary",
        owner: "reporter", materialized: false, definitionHash: "view-v1",
        securityBarrier: true
      },
      {
        kind: "function", schema: "public", name: "touch_account",
        identityArguments: "uuid", owner: "app_owner", resultType: "void",
        language: "plpgsql", volatility: "volatile", securityDefiner: false,
        bodyHash: "function-v1"
      },
      {
        kind: "trigger", schema: "public", tableName: "accounts",
        name: "touch_account", timing: "after", events: ["update"],
        functionSchema: "public", functionName: "touch_account",
        functionIdentityArguments: "uuid", enabled: "origin"
      },
      {
        kind: "policy", schema: "public", tableName: "accounts",
        name: "tenant_read", command: "select", permissive: true,
        roles: ["app_user"], usingExpressionHash: "tenant-check"
      },
      {
        kind: "grant",
        target: { kind: "table", schema: "public", name: "accounts" },
        grantee: "app_user", grantor: "app_owner",
        privileges: ["SELECT"], grantable: false
      },
      {
        kind: "extension", name: "pgcrypto", schema: "public", version: "1.3"
      }
    ];

    expect(new Set(catalog(objects).objects.map((object) => object.kind)))
      .toEqual(new Set([
        "table", "view", "function", "trigger", "policy", "grant", "extension"
      ]));
  });
});

describe("diffPostgresCatalogs", () => {
  it("classifies destructive column removal and breaking type changes", () => {
    const before = catalog([table()]);
    const after = catalog([table({
      columns: [{
        name: "id",
        ordinal: 1,
        dataType: "bigint",
        nullable: false
      }]
    })]);

    const diff = diffPostgresCatalogs(before, after);

    expect(diff.destructive).toBe(true);
    expect(diff.breaking).toBe(true);
    expect(diff.changes.map((change) => [
      change.path, change.changeType, change.risks
    ])).toEqual([
      ["columns.email", "removed", ["destructive", "breaking"]],
      [
        "columns.id.dataType", "modified",
        ["destructive", "breaking"]
      ],
      ["columns.id.defaultExpressionHash", "modified", []]
    ]);
  });

  it("classifies policies, grants, RLS, and security-definer changes", () => {
    const oldPolicy: PostgresCatalogObjectInput = {
      kind: "policy", schema: "public", tableName: "accounts",
      name: "tenant_read", command: "select", permissive: true,
      roles: ["app_user"], usingExpressionHash: "tenant-v1"
    };
    const newPolicy: PostgresCatalogObjectInput = {
      ...oldPolicy,
      roles: ["support_user", "app_user"],
      usingExpressionHash: "tenant-v2"
    };
    const oldGrant: PostgresCatalogObjectInput = {
      kind: "grant",
      target: { kind: "table", schema: "public", name: "accounts" },
      grantee: "app_user", grantor: "app_owner",
      privileges: ["SELECT", "UPDATE"], grantable: false
    };
    const newGrant: PostgresCatalogObjectInput = {
      ...oldGrant,
      privileges: ["SELECT"]
    };
    const oldFunction: PostgresCatalogObjectInput = {
      kind: "function", schema: "public", name: "lookup_account",
      identityArguments: "uuid", owner: "app_owner", resultType: "jsonb",
      language: "sql", volatility: "stable", securityDefiner: false,
      bodyHash: "body-v1"
    };
    const newFunction: PostgresCatalogObjectInput = {
      ...oldFunction,
      securityDefiner: true
    };

    const before = catalog([
      table(), oldPolicy, oldGrant, oldFunction
    ]);
    const after = catalog([
      table({ rowLevelSecurity: false }), newPolicy, newGrant, newFunction
    ]);
    const diff = diffPostgresCatalogs(before, after);

    expect(diff.privilegeSensitive).toBe(true);
    expect(diff.breaking).toBe(true);
    expect(diff.changes.filter((change) =>
      change.risks.includes("privilege_sensitive")
    )).toHaveLength(4);
    expect(diff.changes.find((change) =>
      change.path === "rowLevelSecurity"
    )?.risks).toEqual(["privilege_sensitive", "breaking"]);
  });

  it("distinguishes safe nullable additions from required-column additions", () => {
    const before = catalog([table()]);
    const nullableColumn = {
      name: "display_name",
      ordinal: 3,
      dataType: "text",
      nullable: true
    } as const;
    const requiredColumn = {
      name: "tenant_id",
      ordinal: 4,
      dataType: "uuid",
      nullable: false
    } as const;
    const after = catalog([table({
      columns: [...table().columns, requiredColumn, nullableColumn]
    })]);

    const diff = diffPostgresCatalogs(before, after);

    expect(diff.changes.find((change) =>
      change.path === "columns.display_name"
    )?.risks).toEqual([]);
    expect(diff.changes.find((change) =>
      change.path === "columns.tenant_id"
    )?.risks).toEqual(["breaking"]);
    expect(diff.destructive).toBe(false);
  });

  it("produces the same ordered diff for permuted catalog input", () => {
    const extensionV1: PostgresCatalogObjectInput = {
      kind: "extension", name: "pgcrypto", schema: "public", version: "1.2"
    };
    const extensionV2: PostgresCatalogObjectInput = {
      ...extensionV1, version: "1.3"
    };
    const removedView: PostgresCatalogObjectInput = {
      kind: "view", schema: "public", name: "legacy_accounts",
      owner: "app_owner", materialized: false, definitionHash: "v1",
      securityBarrier: false
    };

    const first = diffPostgresCatalogs(
      catalog([table(), extensionV1, removedView]),
      catalog([extensionV2, table({ owner: "new_owner" })])
    );
    const second = diffPostgresCatalogs(
      catalog([removedView, extensionV1, table()]),
      catalog([table({ owner: "new_owner" }), extensionV2])
    );

    expect(first).toEqual(second);
    expect(first.changes.map((change) => change.id)).toEqual(
      [...first.changes.map((change) => change.id)].sort((left, right) => {
        const leftChange = first.changes.find((change) => change.id === left);
        const rightChange = first.changes.find((change) => change.id === right);
        return (leftChange?.objectId ?? "").localeCompare(
          rightChange?.objectId ?? ""
        ) || (leftChange?.path ?? "").localeCompare(rightChange?.path ?? "");
      })
    );
  });
});
