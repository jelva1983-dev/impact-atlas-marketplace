import { describe, expect, it } from "vitest";

import {
  parsePostgresSourceOperation
} from "../../src/adapters/database/postgresql/postgres-source-operation-parser.js";

function issueCode(sql: string): string | undefined {
  const result = parsePostgresSourceOperation(sql);
  expect(result.status).toBe("issue");
  return result.status === "issue" ? result.issue.code : undefined;
}

function issueCodeWithPrior(
  sql: string,
  priorWork: {
    readonly enumLabelOperands: number;
    readonly enumLabelDecodedBytes: number;
    readonly typeOperations: number;
  }
): string | undefined {
  const result = parsePostgresSourceOperation(sql, { priorWork });
  expect(result.status).toBe("issue");
  return result.status === "issue" ? result.issue.code : undefined;
}

describe("PostgreSQL enum source-operation parser", () => {
  it("emits format-v4 ordered hash-only enum labels", () => {
    const canary = "ATLAS_SECRET_CANARY_enum_label";
    const result = parsePostgresSourceOperation(
      `CREATE TYPE public.mood AS ENUM ('sad', '${canary}', E'happy\\n');`
    );

    expect(result.status).toBe("parsed");
    expect(result.formatVersion).toBe(4);
    expect(result.work).toEqual({
      enumLabelOperands: 3,
      enumLabelDecodedBytes: 3 + Buffer.byteLength(canary) + 6,
      typeOperations: 1
    });
    if (result.status === "parsed") {
      expect(result.operations).toHaveLength(1);
      expect(result.operations[0]).toMatchObject({
        family: "type",
        action: "create",
        typeKind: "enum",
        labels: [
          { order: 0, decodedByteLength: 3 },
          { order: 1, decodedByteLength: Buffer.byteLength(canary) },
          { order: 2, decodedByteLength: 6 }
        ]
      });
      for (const label of result.operations[0]?.family === "type"
        ? result.operations[0].labels ?? []
        : []) {
        expect(label.hash).toMatch(/^[0-9a-f]{64}$/u);
      }
      expect(JSON.stringify(result)).not.toContain(canary);
      expect(JSON.stringify(result)).not.toContain("happy");
      expect(JSON.stringify(result)).not.toContain("sad");
    }

    const quoted = parsePostgresSourceOperation(
      "CREATE TYPE public.one AS ENUM ('a''b');"
    );
    const escaped = parsePostgresSourceOperation(
      "CREATE TYPE public.two AS ENUM (E'a\\'b');"
    );
    expect(quoted.status).toBe("parsed");
    expect(escaped.status).toBe("parsed");
    if (quoted.status === "parsed" && escaped.status === "parsed") {
      const quotedOperation = quoted.operations[0];
      const escapedOperation = escaped.operations[0];
      expect(quotedOperation?.family).toBe("type");
      expect(escapedOperation?.family).toBe("type");
      if (quotedOperation?.family === "type" && escapedOperation?.family === "type") {
        expect(quotedOperation.labels?.[0]?.hash)
          .toBe(escapedOperation.labels?.[0]?.hash);
      }
    }
  });

  it("fully consumes the accepted enum lifecycle grammar", () => {
    const add = parsePostgresSourceOperation(
      "ALTER TYPE public.mood ADD VALUE IF NOT EXISTS 'calm' BEFORE 'happy';"
    );
    expect(add.status).toBe("parsed");
    if (add.status === "parsed") {
      expect(add.work).toEqual({
        enumLabelOperands: 2,
        enumLabelDecodedBytes: 9,
        typeOperations: 1
      });
      expect(add.operations[0]).toMatchObject({
        family: "type",
        action: "add_value",
        condition: "if_not_exists",
        label: { decodedByteLength: 4 },
        placement: {
          relation: "before",
          neighbor: { decodedByteLength: 5 }
        }
      });
    }

    for (const [sql, action] of [
      ["ALTER TYPE public.mood RENAME VALUE 'calm' TO 'quiet';", "rename_value"],
      ["ALTER TYPE public.mood RENAME TO feeling;", "rename"],
      ["ALTER TYPE public.mood SET SCHEMA private;", "set_schema"]
    ] as const) {
      const result = parsePostgresSourceOperation(sql);
      expect(result.status).toBe("parsed");
      if (result.status === "parsed") {
        expect(result.operations[0]).toMatchObject({ family: "type", action });
      }
    }

    const drop = parsePostgresSourceOperation(
      "DROP TYPE IF EXISTS public.mood, private.feeling CASCADE;"
    );
    expect(drop.status).toBe("parsed");
    if (drop.status === "parsed") {
      expect(drop.work.typeOperations).toBe(2);
      expect(drop.operations).toHaveLength(2);
      expect(drop.operations).toEqual(expect.arrayContaining([
        expect.objectContaining({
          family: "type",
          action: "drop",
          condition: "if_exists",
          cascade: true
        })
      ]));
    }
  });

  it("rejects neighboring and extra type grammar without guessing", () => {
    for (const sql of [
      "CREATE DOMAIN public.mood AS text;",
      "CREATE TYPE public.shell;",
      "CREATE TYPE public.composite AS (value text);",
      "CREATE TYPE public.span AS RANGE (subtype = integer);",
      "CREATE TYPE public.multi AS RANGE (subtype = integer, multirange_type_name = public.multispan);",
      "CREATE TYPE public.mood AS ENUM ('ok') trailing;",
      "ALTER TYPE public.mood OWNER TO app_owner;",
      "ALTER TYPE public.mood ADD ATTRIBUTE value text;",
      "ALTER TYPE public.mood RENAME ATTRIBUTE value TO next_value;",
      "ALTER TYPE public.mood SET (receive = fn);",
      "DROP DOMAIN public.mood;"
    ]) {
      expect(issueCode(sql)).toBe("unsupported_transition");
    }
    expect(parsePostgresSourceOperation("COMMENT ON TYPE public.mood IS 'comment';"))
      .toMatchObject({ status: "parsed", operations: [], work: { typeOperations: 0 } });
    const owner = parsePostgresSourceOperation(
      "ALTER TYPE public.mood OWNER TO app_owner;"
    );
    expect(owner.status).toBe("issue");
    if (owner.status === "issue") {
      expect(owner.issue.subjectHints).toEqual(["types", "ownership"]);
    }
    const ownerResource = parsePostgresSourceOperation(
      `ALTER TYPE public.mood OWNER TO "${"o".repeat(257)}";`
    );
    expect(ownerResource.status).toBe("issue");
    if (ownerResource.status === "issue") {
      expect(ownerResource.issue).toMatchObject({
        code: "identifier_resource_bound_exceeded",
        subjectHints: ["types", "ownership"]
      });
    }
  });

  it("enforces semantic/resource Unicode byte bounds and monotonic label work", () => {
    const utf8At = `${"é".repeat(31)}a`;
    expect(parsePostgresSourceOperation(
      `CREATE TYPE public.ok_62 AS ENUM ('${"é".repeat(31)}');`
    ).status).toBe("parsed");
    expect(parsePostgresSourceOperation(
      `CREATE TYPE public.ok_63 AS ENUM ('${utf8At}');`
    ).status).toBe("parsed");
    expect(issueCode(
      `CREATE TYPE public.long_64 AS ENUM ('${"é".repeat(32)}');`
    )).toBe("enum_label_standard_profile_bound_unsupported");
    expect(parsePostgresSourceOperation(
      `CREATE TYPE public.ok_unicode AS ENUM ('${"🙂".repeat(15)}');`
    ).status).toBe("parsed");
    expect(issueCode(
      `CREATE TYPE public.long_unicode AS ENUM ('${"🙂".repeat(16)}');`
    )).toBe("enum_label_standard_profile_bound_unsupported");
    for (const length of [4_095, 4_096]) {
      expect(issueCode(
        `CREATE TYPE public.large_${length} AS ENUM ('${"a".repeat(length)}');`
      )).toBe("enum_label_standard_profile_bound_unsupported");
    }
    expect(issueCode(
      `CREATE TYPE public.huge_4097 AS ENUM ('${"a".repeat(4_097)}');`
    )).toBe("enum_label_resource_bound_exceeded");

    for (const priorWork of [
      {
        enumLabelOperands: 99_999,
        enumLabelDecodedBytes: 0,
        typeOperations: 0
      },
      {
        enumLabelOperands: 0,
        enumLabelDecodedBytes: 1_048_575,
        typeOperations: 0
      }
    ]) {
      expect(parsePostgresSourceOperation(
        "ALTER TYPE public.mood ADD VALUE 'x';",
        { priorWork }
      ).status).toBe("parsed");
    }

    for (const priorWork of [
      {
        enumLabelOperands: 100_000,
        enumLabelDecodedBytes: 0,
        typeOperations: 0
      },
      {
        enumLabelOperands: 0,
        enumLabelDecodedBytes: 1_048_576,
        typeOperations: 0
      }
    ]) {
      expect(issueCodeWithPrior(
        "ALTER TYPE public.mood ADD VALUE 'x';",
        priorWork
      )).toBe("enum_label_work_exceeded");
    }

    const aggregate = parsePostgresSourceOperation(
      "ALTER TYPE public.mood ADD VALUE 'x';",
      {
        priorWork: {
          enumLabelOperands: 100_000,
          enumLabelDecodedBytes: 1_048_576,
          typeOperations: 0
        }
      }
    );
    expect(aggregate.status).toBe("issue");
    if (aggregate.status === "issue") {
      expect(aggregate.issue.code).toBe("enum_label_work_exceeded");
      expect(aggregate.work.enumLabelOperands).toBe(1);
    }

    const dualExhausted = parsePostgresSourceOperation(
      `ALTER TYPE public.mood ADD VALUE '${"x".repeat(4_097)}';`,
      {
        priorWork: {
          enumLabelOperands: 0,
          enumLabelDecodedBytes: 1_044_480,
          typeOperations: 0
        }
      }
    );
    expect(dualExhausted.status).toBe("issue");
    if (dualExhausted.status === "issue") {
      expect(dualExhausted.issue.code).toBe("enum_label_work_exceeded");
      expect(dualExhausted.issue.scope).toBe("migration");
      expect(dualExhausted.work.enumLabelDecodedBytes).toBe(4_097);
    }
  });

  it("stops rejected label and identifier token work at the fixed ceilings", () => {
    const canary = "ATLAS_SECRET_CANARY_AFTER_RESOURCE_CEILING";
    const hugeLabel = `${"a".repeat(200_000)}${canary}`;
    const labelResult = parsePostgresSourceOperation(
      `CREATE TYPE public.huge AS ENUM ('${hugeLabel}');`
    );
    expect(labelResult.status).toBe("issue");
    if (labelResult.status === "issue") {
      expect(labelResult.issue.code).toBe("enum_label_resource_bound_exceeded");
      expect(labelResult.work).toEqual({
        enumLabelOperands: 1,
        enumLabelDecodedBytes: 4_097,
        typeOperations: 1
      });
      expect(JSON.stringify(labelResult)).not.toContain(canary);
    }

    const precharged = parsePostgresSourceOperation(
      `ALTER TYPE public.mood ADD VALUE 'abc${hugeLabel}';`,
      {
        priorWork: {
          enumLabelOperands: 0,
          enumLabelDecodedBytes: 1_048_574,
          typeOperations: 0
        }
      }
    );
    expect(precharged.status).toBe("issue");
    if (precharged.status === "issue") {
      expect(precharged.issue.code).toBe("enum_label_work_exceeded");
      expect(precharged.work.enumLabelDecodedBytes).toBe(3);
      expect(JSON.stringify(precharged)).not.toContain(canary);
    }

    const identifierResult = parsePostgresSourceOperation(
      `CREATE TYPE public."${"i".repeat(300)}${canary}" AS ENUM ('x');`
    );
    expect(identifierResult.status).toBe("issue");
    if (identifierResult.status === "issue") {
      expect(identifierResult.issue.code).toBe(
        "identifier_resource_bound_exceeded"
      );
      expect(identifierResult.work.typeOperations).toBe(1);
      expect(JSON.stringify(identifierResult)).not.toContain(canary);
    }
  });

  it("enforces N1/N4 statement and migration work without partial groups", () => {
    for (const count of [1_023, 1_024]) {
      const labels = Array.from({ length: count }, (_, index) => `'v${index}'`)
        .join(",");
      expect(parsePostgresSourceOperation(
        `CREATE TYPE public.labels_${count} AS ENUM (${labels});`
      ).status).toBe("parsed");
    }
    const labels = Array.from({ length: 1_025 }, (_, index) => `'v${index}'`)
      .join(",");
    expect(issueCode(
      `CREATE TYPE public.too_many AS ENUM (${labels});`
    )).toBe("enum_label_count_exceeded");

    for (const count of [1_023, 1_024]) {
      const targets = Array.from(
        { length: count },
        (_, index) => `public.t${index}`
      ).join(",");
      const parsed = parsePostgresSourceOperation(`DROP TYPE ${targets};`);
      expect(parsed.status).toBe("parsed");
      if (parsed.status === "parsed") {
        expect(parsed.operations).toHaveLength(count);
        expect(parsed.work.typeOperations).toBe(count);
      }
    }
    const targets = Array.from(
      { length: 1_025 },
      (_, index) => `public.t${index}`
    ).join(",");
    const drop = parsePostgresSourceOperation(`DROP TYPE ${targets};`);
    expect(drop.status).toBe("issue");
    if (drop.status === "issue") {
      expect(drop.issue.code).toBe("type_operation_budget_exceeded");
      expect(drop.issue.scope).toBe("statement");
      expect(drop.work.typeOperations).toBe(1_025);
    }
    const dualDrop = parsePostgresSourceOperation(
      `DROP TYPE ${targets};`,
      {
        priorWork: {
          enumLabelOperands: 0,
          enumLabelDecodedBytes: 0,
          typeOperations: 9_500
        }
      }
    );
    expect(dualDrop.status).toBe("issue");
    if (dualDrop.status === "issue") {
      expect(dualDrop.issue.code).toBe("type_operation_budget_exceeded");
      expect(dualDrop.issue.scope).toBe("migration");
      expect(dualDrop.work.typeOperations).toBe(1_025);
    }

    const migrationAt = parsePostgresSourceOperation(
      "ALTER TYPE public.mood RENAME TO feeling;",
      {
        priorWork: {
          enumLabelOperands: 0,
          enumLabelDecodedBytes: 0,
          typeOperations: 9_999
        }
      }
    );
    expect(migrationAt.status).toBe("parsed");
    const migrationPlusOne = parsePostgresSourceOperation(
      "ALTER TYPE public.mood RENAME TO feeling;",
      {
        priorWork: {
          enumLabelOperands: 0,
          enumLabelDecodedBytes: 0,
          typeOperations: 10_000
        }
      }
    );
    expect(migrationPlusOne.status).toBe("issue");
    if (migrationPlusOne.status === "issue") {
      expect(migrationPlusOne.issue.code)
        .toBe("type_operation_budget_exceeded");
      expect(migrationPlusOne.issue.scope).toBe("migration");
      expect(migrationPlusOne.work.typeOperations).toBe(1);
    }
  });

  it("detects CREATE ENUM label positions with one state transition per token", () => {
    const hook = Symbol.for(
      "impact-atlas:postgresql:enum-label-tokenizer-test-hook"
    );
    const measurements: Array<{
      readonly stateTransitions: number;
      readonly tokenCount: number;
    }> = [];
    Reflect.set(globalThis, hook, (measurement: {
      readonly stateTransitions: number;
      readonly tokenCount: number;
    }): void => {
      measurements.push(measurement);
    });
    try {
      for (const count of [1_023, 1_024]) {
        const labels = Array.from(
          { length: count },
          (_, index) => `'linear_${index}'`
        ).join(",");
        expect(parsePostgresSourceOperation(
          `CREATE TYPE public.linear_${count} AS ENUM (${labels});`
        ).status).toBe("parsed");
      }
    } finally {
      Reflect.deleteProperty(globalThis, hook);
    }

    expect(measurements).toHaveLength(2);
    for (const [index, count] of [1_023, 1_024].entries()) {
      expect(measurements[index]).toEqual({
        stateTransitions: 2 * count + 8,
        tokenCount: 2 * count + 8
      });
    }
    expect(
      (measurements[1]?.stateTransitions ?? 0) -
        (measurements[0]?.stateTransitions ?? 0)
    ).toBe(2);
  });

  it("applies uniform identifier byte admission without truncation", () => {
    for (const length of [62, 63]) {
      expect(parsePostgresSourceOperation(
        `CREATE TYPE public.${"a".repeat(length)} AS ENUM ('x');`
      ).status).toBe("parsed");
    }
    expect(parsePostgresSourceOperation(
      `CREATE TYPE public.${"a".repeat(63)} AS ENUM ('x');`
    ).status).toBe("parsed");
    expect(issueCode(
      `CREATE TYPE public.${"a".repeat(64)} AS ENUM ('x');`
    )).toBe("identifier_truncation_semantics_unsupported");
    expect(issueCode(
      `CREATE TYPE public."${"🙂".repeat(16)}" AS ENUM ('x');`
    )).toBe("identifier_truncation_semantics_unsupported");
    expect(issueCode(
      `CREATE TYPE public."${"🙂".repeat(65)}" AS ENUM ('x');`
    )).toBe("identifier_resource_bound_exceeded");

    const common = "a".repeat(63);
    for (const suffix of ["x", "y"]) {
      expect(issueCode(
        `CREATE TYPE public."${common}${suffix}" AS ENUM ('x');`
      )).toBe("identifier_truncation_semantics_unsupported");
    }
    for (const length of [255, 256]) {
      expect(issueCode(
        `CREATE TYPE public."${"a".repeat(length)}" AS ENUM ('x');`
      )).toBe("identifier_truncation_semantics_unsupported");
    }
    expect(issueCode(
      `CREATE TYPE public."${"a".repeat(257)}" AS ENUM ('x');`
    )).toBe("identifier_resource_bound_exceeded");
  });

  it("preserves normalization distinctions and rejects malformed Unicode", () => {
    const composed = parsePostgresSourceOperation(
      "CREATE TYPE public.\"\u00e9\" AS ENUM ('\u00e9');"
    );
    const decomposed = parsePostgresSourceOperation(
      "CREATE TYPE public.\"e\u0301\" AS ENUM ('e\u0301');"
    );
    expect(composed.status).toBe("parsed");
    expect(decomposed.status).toBe("parsed");
    if (composed.status === "parsed" && decomposed.status === "parsed") {
      const composedType = composed.operations[0];
      const decomposedType = decomposed.operations[0];
      expect(composedType?.family).toBe("type");
      expect(decomposedType?.family).toBe("type");
      if (composedType?.family === "type" && decomposedType?.family === "type") {
        expect(composedType.object.parts[1]?.value).not.toBe(
          decomposedType.object.parts[1]?.value
        );
        expect(composedType.labels?.[0]?.hash).not.toBe(
          decomposedType.labels?.[0]?.hash
        );
      }
    }

    const loneSurrogate = "\uD800";
    for (const sql of [
      `CREATE TYPE public.bad_label AS ENUM ('${loneSurrogate}');`,
      `CREATE TYPE public."bad_${loneSurrogate}" AS ENUM ('x');`,
      "CREATE TYPE public.bad_escape AS ENUM (E'\\uD800');"
    ]) {
      const result = parsePostgresSourceOperation(sql);
      expect(result.status).toBe("issue");
      expect(JSON.stringify(result)).not.toContain(loneSurrogate);
    }
  });

  it("rejects PostgreSQL enum byte escapes without retaining their source", () => {
    const canary = "ATLAS_SECRET_CANARY_BYTE_ESCAPE";
    for (const sql of [
      "CREATE TYPE public.hex_utf8 AS ENUM (E'\\xC3\\xA9');",
      "CREATE TYPE public.octal_utf8 AS ENUM (E'\\303\\251');",
      "CREATE TYPE public.hex_invalid AS ENUM (E'\\xFF');",
      "CREATE TYPE public.octal_invalid AS ENUM (E'\\377');",
      `CREATE TYPE public.private AS ENUM (E'prefix\\xFF${canary}');`
    ]) {
      const result = parsePostgresSourceOperation(sql);
      expect(result.status).toBe("issue");
      if (result.status === "issue") {
        expect(result.issue).toEqual({
          code: "unsupported_transition",
          message:
            "PostgreSQL enum label byte escape syntax is outside the bounded reducer subset.",
          scope: "statement"
        });
      }
      expect(JSON.stringify(result)).not.toContain(canary);
      expect(JSON.stringify(result)).not.toContain("xC3");
      expect(JSON.stringify(result)).not.toContain("303");
    }

    const unicodeEscape = parsePostgresSourceOperation(
      "CREATE TYPE public.unicode_escape AS ENUM (E'\\u00E9');"
    );
    const unicodeLiteral = parsePostgresSourceOperation(
      "CREATE TYPE public.unicode_literal AS ENUM ('é');"
    );
    expect(unicodeEscape.status).toBe("parsed");
    expect(unicodeLiteral.status).toBe("parsed");
    if (unicodeEscape.status === "parsed" && unicodeLiteral.status === "parsed") {
      const escapedOperation = unicodeEscape.operations[0];
      const literalOperation = unicodeLiteral.operations[0];
      expect(escapedOperation?.family).toBe("type");
      expect(literalOperation?.family).toBe("type");
      if (escapedOperation?.family === "type" && literalOperation?.family === "type") {
        expect(escapedOperation.labels?.[0]?.hash)
          .toBe(literalOperation.labels?.[0]?.hash);
      }
    }

    const escapedBackslash = parsePostgresSourceOperation(
      "CREATE TYPE public.escaped_backslash AS ENUM (E'a\\\\b');"
    );
    const literalBackslash = parsePostgresSourceOperation(
      "CREATE TYPE public.literal_backslash AS ENUM ('a\\b');"
    );
    expect(escapedBackslash.status).toBe("parsed");
    expect(literalBackslash.status).toBe("parsed");
    if (escapedBackslash.status === "parsed" && literalBackslash.status === "parsed") {
      const escapedOperation = escapedBackslash.operations[0];
      const literalOperation = literalBackslash.operations[0];
      expect(escapedOperation?.family).toBe("type");
      expect(literalOperation?.family).toBe("type");
      if (escapedOperation?.family === "type" && literalOperation?.family === "type") {
        expect(escapedOperation.labels?.[0]?.hash)
          .toBe(literalOperation.labels?.[0]?.hash);
      }
    }
  });

  it("emits bounded exact/unresolved column and routine type selectors", () => {
    const table = parsePostgresSourceOperation(
      "CREATE TABLE public.items (" +
      "mood public.mood, fallback mood, note text, moods public.mood[][], " +
      "bounded public.mood[10]);"
    );
    expect(table.status).toBe("parsed");
    if (table.status === "parsed") {
      const columns = table.operations.filter((operation) =>
        operation.family === "column"
      );
      expect(columns[0]).toMatchObject({
        typeDependency: {
          resolution: "resolved",
          name: { parts: [{ value: "public" }, { value: "mood" }] },
          arrayDimensions: 0
        }
      });
      expect(columns[1]).toMatchObject({
        typeDependency: {
          resolution: "unresolved",
          name: { parts: [{ value: "mood" }] }
        }
      });
      expect(columns[2]).not.toHaveProperty("typeDependency");
      expect(columns[3]).toMatchObject({
        typeDependency: { resolution: "resolved", arrayDimensions: 2 }
      });
      expect(columns[4]).toMatchObject({
        typeDependency: { resolution: "resolved", arrayDimensions: 1 }
      });
    }

    const routine = parsePostgresSourceOperation(
      "CREATE FUNCTION public.echo(input public.mood, fallback mood, " +
      "bounded public.mood[10]) RETURNS public.mood[20] " +
      "LANGUAGE sql AS $$ SELECT $1 $$;"
    );
    expect(routine.status).toBe("parsed");
    if (routine.status === "parsed") {
      expect(routine.operations[0]).toMatchObject({
        family: "function",
        typeDependencies: [
          { role: "argument", position: 0, selector: { resolution: "resolved" } },
          { role: "argument", position: 1, selector: { resolution: "unresolved" } },
          {
            role: "argument",
            position: 2,
            selector: { resolution: "resolved", arrayDimensions: 1 }
          },
          {
            role: "result",
            position: 0,
            selector: { resolution: "resolved", arrayDimensions: 1 }
          }
        ]
      });
    }

    expect(parsePostgresSourceOperation(
      "CREATE TABLE public.builtins (amount numeric(10));"
    ).status).toBe("parsed");
    for (const sql of [
      "CREATE TABLE public.bad (m public.mood(10));",
      "CREATE TABLE public.bad (m public.mood[10] trailing);",
      "CREATE FUNCTION public.bad(m public.mood(10)) RETURNS void " +
        "LANGUAGE sql AS $$ SELECT NULL $$;",
      "CREATE FUNCTION public.bad(m public.mood[bad]) RETURNS void " +
        "LANGUAGE sql AS $$ SELECT NULL $$;",
      "CREATE FUNCTION public.bad() RETURNS public.mood(10) " +
        "LANGUAGE sql AS $$ SELECT NULL $$;"
    ]) {
      expect(issueCode(sql)).toBe("unsupported_transition");
    }
  });

  it("renders quoted custom types canonically without lowercasing", () => {
    const created = parsePostgresSourceOperation(
      'CREATE TABLE public.quoted_types(value "App"."Mood"[10][]);'
    );
    expect(created.status).toBe("parsed");
    if (created.status === "parsed") {
      const column = created.operations.find((operation) =>
        operation.family === "column"
      );
      expect(column).toMatchObject({
        family: "column",
        dataType: '"App"."Mood"[10][]',
        typeDependency: {
          resolution: "resolved",
          name: {
            parts: [
              { value: "App", quoted: true },
              { value: "Mood", quoted: true }
            ]
          },
          arrayDimensions: 2
        }
      });
    }

    const altered = parsePostgresSourceOperation(
      'ALTER TABLE public.quoted_types ALTER COLUMN value TYPE "App"."Mood"[];'
    );
    expect(altered.status).toBe("parsed");
    if (altered.status === "parsed") {
      expect(altered.operations[0]).toMatchObject({
        family: "column",
        action: "alter",
        dataType: '"App"."Mood"[]'
      });
    }

    const routine = parsePostgresSourceOperation(
      'CREATE FUNCTION public.quoted_echo(value "App"."Mood"[]) ' +
      "RETURNS void LANGUAGE sql AS $$ SELECT NULL $$;"
    );
    expect(routine.status).toBe("parsed");
    if (routine.status === "parsed") {
      expect(routine.operations[0]).toMatchObject({
        family: "function",
        identityArguments: '"App"."Mood"[]'
      });
    }
  });

  it("keeps direct TYPE grants grouped, bounded, and privilege-normalized", () => {
    const grant = parsePostgresSourceOperation(
      "GRANT ALL PRIVILEGES ON TYPE public.mood, public.color " +
      "TO reader WITH GRANT OPTION;"
    );
    expect(grant.status).toBe("parsed");
    if (grant.status === "parsed") {
      expect(grant.work.typeOperations).toBe(2);
      expect(grant.operations).toHaveLength(1);
      expect(grant.operations[0]).toMatchObject({
        family: "grant",
        action: "grant",
        targetKind: "type",
        privileges: ["USAGE"],
        grantOption: true,
        targets: [
          { parts: [{ value: "public" }, { value: "mood" }] },
          { parts: [{ value: "public" }, { value: "color" }] }
        ]
      });
    }

    expect(parsePostgresSourceOperation(
      "REVOKE USAGE ON TYPE public.mood FROM reader RESTRICT;"
    ).status).toBe("parsed");
    expect(issueCode(
      "GRANT SELECT ON TYPE public.mood TO reader;"
    )).toBe("unsupported_transition");
    expect(issueCode(
      "REVOKE USAGE ON TYPE public.mood FROM reader CASCADE;"
    )).toBe("unsupported_transition");
    const invalidPrivilege = parsePostgresSourceOperation(
      "GRANT SELECT ON TYPE public.mood TO reader;"
    );
    expect(invalidPrivilege.status).toBe("issue");
    if (invalidPrivilege.status === "issue") {
      expect(invalidPrivilege.issue.subjectHints).toEqual([
        "object_privileges"
      ]);
    }
    const invalidTarget = parsePostgresSourceOperation(
      "GRANT SELECT ON TYPE public.mood.extra TO reader;"
    );
    expect(invalidTarget.status).toBe("issue");
    if (invalidTarget.status === "issue") {
      expect(invalidTarget.issue.subjectHints).toEqual([
        "object_privileges",
        "types"
      ]);
    }
    const privilegeResource = parsePostgresSourceOperation(
      `GRANT USAGE ON TYPE public.mood TO "${"g".repeat(257)}";`
    );
    expect(privilegeResource.status).toBe("issue");
    if (privilegeResource.status === "issue") {
      expect(privilegeResource.issue).toMatchObject({
        code: "identifier_resource_bound_exceeded",
        subjectHints: ["object_privileges"]
      });
    }
  });

  it("never reflects label or identifier canaries in issue diagnostics", () => {
    const labelCanary = `ATLAS_SECRET_CANARY_${"x".repeat(80)}`;
    const result = parsePostgresSourceOperation(
      `CREATE TYPE public.mood AS ENUM ('${labelCanary}');`
    );
    expect(result.status).toBe("issue");
    expect(JSON.stringify(result)).not.toContain(labelCanary);
    if (result.status === "issue") {
      expect(result.issue.message).not.toContain("ATLAS_SECRET_CANARY");
    }
  });
});
