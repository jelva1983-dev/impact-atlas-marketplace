import { describe, expect, it } from "vitest";

import {
  parsePostgresSourceOperation
} from "../../src/adapters/database/postgresql/postgres-source-operation-parser.js";
import {
  matchesPostgresRelationName,
  redactedPostgresIdentifier
} from "../../src/adapters/database/postgresql/postgres-redacted-identifiers.js";

function expectUnsupported(sql: string): void {
  const result = parsePostgresSourceOperation(sql);
  expect(result.status).toBe("issue");
  if (result.status === "issue") {
    expect(["unsupported_dynamic_sql", "unsupported_transition"])
      .toContain(result.issue.code);
  }
}

describe("PostgreSQL source-operation parser hardening", () => {
  it("uses a shared redacted relation name for exact DDL and rejects the printable marker as SQL", () => {
    const table = redactedPostgresIdentifier("account_password_events", "relation")!;
    const column = redactedPostgresIdentifier("token_hash", "column")!;
    const result = parsePostgresSourceOperation(
      "CREATE TABLE public.ACCOUNT_PASSWORD_EVENTS (id bigint, token_hash text);"
    );
    expect(result).toMatchObject({
      status: "parsed",
      operations: [{ family: "table",
        object: { parts: [{ value: "public", quoted: false }, { value: table, quoted: true }] } },
        { family: "column", column: {value: "id"} },
        { family: "column", column: {value: column, quoted: true} }]
    });
    expect(JSON.stringify(result)).not.toMatch(/account_password_events|token_hash/iu);
    expect(matchesPostgresRelationName(table, "account_password_events")).toBe(true);
    expect(matchesPostgresRelationName(table, "ACCOUNT_PASSWORD_EVENTS")).toBe(false);
    expect(matchesPostgresRelationName(table, table)).toBe(false);
    expect(parsePostgresSourceOperation(`CREATE TABLE public."${table}" (id bigint);`).status).toBe("issue");
    expectUnsupported("ALTER TABLE public.account_password_events ADD CONSTRAINT assigned PRIMARY KEY USING INDEX owner_password_idx;");
  });

  it("connects redacted columns to explicit table constraints", () => {
    const result = parsePostgresSourceOperation(
      "CREATE TABLE public.links (id bigint, flags integer[] DEFAULT ARRAY[1,2], " +
      "token_hash text, CONSTRAINT links_value UNIQUE (token_hash), label text);"
    );
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.operations[0]).toMatchObject({ family: "table" });
    expect(JSON.stringify(result)).not.toContain("token_hash");
    expect(result.operations.filter((operation) => operation.family === "column")).toHaveLength(4);
    expect(result.operations.filter((operation) => operation.family === "constraint")).toMatchObject([
      {columns: [{value: redactedPostgresIdentifier("token_hash", "column"), quoted: true}]}
    ]);
  });

  it("models only the literal matching table from a guarded static DO block", () => {
    const sql = "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.tables " +
      "WHERE table_name = 'items' AND table_schema = 'public') THEN " +
      "CREATE TABLE public.items (id bigint); RAISE NOTICE 'created'; END IF; END $$;";
    expect(parsePostgresSourceOperation(sql)).toMatchObject({
      status: "parsed", operations: [
        { family: "table", condition: "if_not_exists", sourceCondition: "procedural_conditional" },
        { family: "column", condition: "if_not_exists" }
      ]
    });
    expectUnsupported(sql.replace("'items'", "'other'"));
    expectUnsupported(sql.replace("RAISE NOTICE 'created'", "EXECUTE 'CREATE TABLE unrelated (id int)'"));
  });

  it("retains routine argument types without emitting redacted parameter names", () => {
    const result = parsePostgresSourceOperation(
      "CREATE FUNCTION public.read_page(p_credential_hash text, since timestamptz) " +
      "RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;"
    );
    expect(result).toMatchObject({
      status: "parsed", operations: [{ family: "function", identityArguments: "text,timestamptz" }]
    });
    expect(JSON.stringify(result)).not.toContain("credential_hash");
  });
  it("distinguishes ON CONFLICT from procedural and prepared SQL", () => {
    expect(parsePostgresSourceOperation(
      "INSERT INTO public.accounts (id) VALUES (1) ON CONFLICT DO NOTHING;"
    )).toMatchObject({ status: "issue", issue: { code: "unsupported_transition" } });
    for (const sql of [
      "DO $$ BEGIN EXECUTE 'SELECT 1'; END $$;",
      "PREPARE probe AS SELECT 1;",
      "EXECUTE probe;"
    ]) {
      expect(parsePostgresSourceOperation(sql))
        .toMatchObject({ status: "issue", issue: { code: "unsupported_dynamic_sql" } });
    }
  });

  it("folds only ASCII unquoted identifiers and preserves quoted Unicode", () => {
    expectUnsupported("CREATE TABLE public.İtems (id bigint);");

    const result = parsePostgresSourceOperation(
      'CREATE TABLE public."İtems" (id bigint);'
    );
    expect(result.status).toBe("parsed");
    if (result.status === "parsed") {
      expect(result.operations[0]).toMatchObject({
        family: "table",
        object: {
          parts: [
            { value: "public", quoted: false },
            { value: "İtems", quoted: true }
          ]
        }
      });
    }
  });

  it("accepts only the bounded COMMIT and ROLLBACK grammar", () => {
    for (const sql of [
      "COMMIT;",
      "COMMIT WORK;",
      "COMMIT TRANSACTION;",
      "ROLLBACK;",
      "ROLLBACK WORK;",
      "ROLLBACK TRANSACTION;"
    ]) {
      expect(parsePostgresSourceOperation(sql).status).toBe("parsed");
    }
    for (const [sql, action] of [
      ["SAVEPOINT atlas;", "savepoint"],
      ["ROLLBACK TO SAVEPOINT atlas;", "rollback_to"],
      ["ROLLBACK WORK TO atlas;", "rollback_to"],
      ["ROLLBACK TRANSACTION TO atlas;", "rollback_to"],
      ["RELEASE SAVEPOINT atlas;", "release"],
      ["RELEASE atlas;", "release"]
    ] as const) {
      expect(parsePostgresSourceOperation(sql)).toMatchObject({
        status: "parsed",
        operations: [{family: "transaction", action, savepoint: {value: "atlas", quoted: false}}]
      });
    }
    expect(parsePostgresSourceOperation('ROLLBACK TO "Atlas Stage";')).toMatchObject({
      status: "parsed",
      operations: [{family: "transaction", action: "rollback_to", savepoint: {value: "Atlas Stage", quoted: true}}]
    });
    for (const sql of [
      "COMMIT PREPARED 'atlas';",
      "COMMIT AND CHAIN;",
      "COMMIT WORK NOW;",
      "ROLLBACK PREPARED 'atlas';",
      "ROLLBACK TO;",
      "ROLLBACK TO SAVEPOINT atlas extra;",
      "SAVEPOINT atlas extra;",
      "RELEASE;",
      "ROLLBACK AND CHAIN;"
    ]) {
      expectUnsupported(sql);
    }
  });

  it("does not broaden column privileges or erase function signatures", () => {
    expectUnsupported("GRANT SELECT(id) ON TABLE public.items TO reader;");
    const routineGrant = parsePostgresSourceOperation(
      "GRANT EXECUTE ON FUNCTION public.render(bigint) TO reader;"
    );
    expect(routineGrant.status).toBe("parsed");
    if (routineGrant.status === "parsed") {
      expect(routineGrant.operations[0]).toMatchObject({
        family: "grant",
        targetKind: "function",
        targetIdentityArguments: ["bigint"],
        privileges: ["EXECUTE"]
      });
    }
    expectUnsupported("GRANT SELECT ON TABLE public.items junk TO reader;");

    const result = parsePostgresSourceOperation(
      "GRANT SELECT, UPDATE ON TABLE public.items TO reader WITH GRANT OPTION;"
    );
    expect(result.status).toBe("parsed");
    if (result.status === "parsed") {
      expect(result.operations[0]).toMatchObject({
        family: "grant",
        targetKind: "table",
        privileges: ["SELECT", "UPDATE"],
        grantOption: true
      });
    }
  });

  it("rejects unsupported CREATE TABLE suffixes", () => {
    expectUnsupported(
      "CREATE TABLE public.items (id bigint) PARTITION BY RANGE (id);"
    );
    expectUnsupported(
      "CREATE TABLE public.items (id bigint) INHERITS (public.base_items);"
    );
    expect(parsePostgresSourceOperation(
      "CREATE TABLE public.items (id bigint);"
    ).status).toBe("parsed");
  });

  it("requires complete policy predicates and clause consumption", () => {
    for (const sql of [
      "CREATE POLICY p ON public.items USING owner_id = 1;",
      "CREATE POLICY p ON public.items USING ();",
      "CREATE POLICY p ON public.items WITH CHECK owner_id = 1;",
      "CREATE POLICY p ON public.items FOR MERGE USING (true);",
      "CREATE POLICY p ON public.items USING (true) trailing;"
    ]) {
      expectUnsupported(sql);
    }

    const result = parsePostgresSourceOperation(
      "CREATE POLICY p ON public.items AS RESTRICTIVE FOR UPDATE " +
      "TO authenticated USING (owner_id = auth.uid()) " +
      "WITH CHECK (owner_id = auth.uid());"
    );
    expect(result.status).toBe("parsed");
    if (result.status === "parsed") {
      expect(result.operations[0]).toMatchObject({
        family: "policy",
        command: "update",
        permissive: false
      });
      expect(result.operations[0]).toHaveProperty("usingExpressionHash");
      expect(result.operations[0]).toHaveProperty("checkExpressionHash");
    }
  });

  it("rejects role attributes that the reducer does not model", () => {
    for (const sql of [
      "CREATE ROLE reader PASSWORD 'atlas-secret';",
      "CREATE ROLE reader CREATEDB;",
      "CREATE ROLE reader CONNECTION LIMIT 5;",
      "ALTER ROLE reader CREATEROLE;",
      "ALTER ROLE reader SET search_path = public;"
    ]) {
      expectUnsupported(sql);
    }

    expect(parsePostgresSourceOperation(
      "CREATE ROLE reader NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT;"
    ).status).toBe("parsed");
    expect(parsePostgresSourceOperation(
      "ALTER ROLE reader LOGIN NOINHERIT;"
    ).status).toBe("parsed");
  });

  it("requires a complete supported routine tail", () => {
    const valid = [
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE sql " +
        "SECURITY INVOKER AS $$ SELECT 'safe' $$;",
      "CREATE FUNCTION public.g() RETURNS text LANGUAGE plpgsql " +
        "SET search_path = pg_catalog, public AS $$ BEGIN RETURN 'safe'; END $$;",
      "CREATE FUNCTION public.h() RETURNS text AS $$ BEGIN RETURN 'safe'; END $$ " +
        "LANGUAGE plpgsql STABLE SECURITY DEFINER;",
      "ALTER FUNCTION public.f() SECURITY DEFINER;",
      "ALTER FUNCTION public.f() SET search_path TO pg_catalog, public;",
      "ALTER FUNCTION public.f() RESET search_path;"
    ];
    for (const sql of valid) {
      expect(parsePostgresSourceOperation(sql).status).toBe("parsed");
    }

    for (const sql of [
      "CREATE FUNCTION public.f() RETURNS text AS $$ SELECT 'safe' $$;",
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE sql;",
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE sql UNKNOWN " +
        "AS $$ SELECT 'safe' $$;",
      "CREATE FUNCTION public.f() RETURNS text LANGUAGE sql " +
        "AS $$ SELECT 'safe' $$ TRAILING;",
      "ALTER FUNCTION public.f() SECURITY DEFINER TRAILING;",
      "ALTER FUNCTION public.f() SET statement_timeout TO 1000;",
      "ALTER FUNCTION public.f() RESET ALL;"
    ]) {
      expectUnsupported(sql);
    }
  });

  it("scopes materialized CTEs and records a qualified table function", () => {
    const result = parsePostgresSourceOperation(
      "CREATE FUNCTION public.run() RETURNS void LANGUAGE plpgsql AS $$ BEGIN " +
        "WITH a AS MATERIALIZED (SELECT * FROM private.rows_for(1)), b AS NOT MATERIALIZED " +
        "(SELECT * FROM a) SELECT * FROM b; SELECT * FROM a; END $$;",
    );
    expect(result.status).toBe("parsed");
    if (result.status === "parsed")
      expect(result.operations[0]).toMatchObject({
        dependencies: [
          {
            relation: "executes",
            target: { parts: [{ value: "private" }, { value: "rows_for" }] },
          },
          { relation: "reads", target: { parts: [{ value: "a" }] } },
        ],
      });
  });

  it("retains bounded routine relation dependencies without body text", () => {
    const result = parsePostgresSourceOperation([
      "CREATE FUNCTION public.apply_change() RETURNS void",
      "LANGUAGE plpgsql SET search_path = public AS $$",
      "BEGIN",
      "  WITH recent AS (SELECT id FROM public.accounts),",
      "       combined AS (SELECT id FROM recent)",
      "  PERFORM id FROM combined;",
      "  IF stored_payload IS DISTINCT FROM request_payload THEN NULL; END IF;",
      "  PERFORM EXTRACT(EPOCH FROM p_date);",
      "  PERFORM id FROM public.accounts a JOIN public.organizations o ON true;",
      "  UPDATE public.accounts SET active = true;",
      "  INSERT INTO public.audit_events(id) VALUES (1);",
      "  REFRESH MATERIALIZED VIEW public.account_totals;",
      "END",
      "$$;"
    ].join("\n"));

    expect(result.status).toBe("parsed");
    if (result.status === "parsed") {
      expect(result.operations[0]).toMatchObject({
        family: "function",
        dependencyState: "complete",
        dependencies: [
          { relation: "reads", target: { parts: [
            { value: "public" }, { value: "accounts" }
          ] } },
          { relation: "reads", target: { parts: [
            { value: "public" }, { value: "organizations" }
          ] } },
          { relation: "refreshes", target: { parts: [
            { value: "public" }, { value: "account_totals" }
          ] } },
          { relation: "writes", target: { parts: [
            { value: "public" }, { value: "accounts" }
          ] } },
          { relation: "writes", target: { parts: [
            { value: "public" }, { value: "audit_events" }
          ] } }
        ]
      });
      expect(JSON.stringify(result)).not.toContain("audit_events(id)");
    }

    const dynamic = parsePostgresSourceOperation(
      "CREATE FUNCTION public.dynamic_change() RETURNS void LANGUAGE plpgsql " +
      "AS $$ BEGIN UPDATE public.accounts SET active = true; EXECUTE command; END $$;"
    );
    expect(dynamic.status).toBe("parsed");
    if (dynamic.status === "parsed") {
      expect(dynamic.operations[0]).toMatchObject({
        bodyReferenceState: "dynamic",
        dependencyState: "partial",
        dependencies: [{ relation: "writes" }]
      });
    }

    const setReturning = parsePostgresSourceOperation(
      "CREATE FUNCTION public.series() RETURNS bigint LANGUAGE sql " +
      "AS $$ SELECT value FROM generate_series(1, 2) AS value $$;"
    );
    expect(setReturning.status).toBe("parsed");
    if (setReturning.status === "parsed") {
      expect(setReturning.operations[0]).toMatchObject({
        dependencyState: "partial",
        dependencies: []
      });
    }
  });
});
