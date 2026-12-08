import { describe, expect, it } from "vitest";
import { applicationRoutineUses, pythonDefinitionOrder } from "../../src/adapters/database/postgresql/routine-source-contracts.js";
import { parsePostgresSourceOperation, routineDefinitionLookups } from "../../src/adapters/database/postgresql/postgres-source-operation-parser.js";

describe("PostgreSQL routine source dependencies", () => {
  it("keeps nested calls, local CTEs, correlated reads, exact positions and qualification separate", () => {
    const sql = [
      "CREATE FUNCTION app.report() RETURNS integer LANGUAGE sql SET search_path TO '' AS $$",
      "WITH scoped AS MATERIALIZED (SELECT id FROM app.records)",
      "SELECT app.wrap(app.score(s.id), (SELECT h.v FROM app.history h WHERE h.id=s.id))",
      "FROM scoped s JOIN (SELECT id FROM app.jobs) j ON j.id=s.id",
      "WHERE 'EXECUTE fake.bad()' <> '' /* FROM app.phantom */",
      "$$;",
    ].join("\n");
    const parsed = parsePostgresSourceOperation(sql);
    if (parsed.status !== "parsed") throw Error("Expected a parsed definition");
    const op = parsed.operations[0]!;
    if (op.family !== "function") throw Error("Expected a routine");
    expect(op.bodyReferenceState).toBe("qualified");
    expect(op.dependencyState).toBe("complete");
    const deps = new Map(op.dependencies?.map(dep => [dep.target.parts.map(part => part.value).join("."), dep]));
    expect([...deps.keys()].sort()).toEqual(["app.history", "app.jobs", "app.records", "app.score", "app.wrap"]);
    expect(deps.get("app.score")?.callSites).toEqual([{lineOffset:2, column:17, argumentCount:1}]);
    expect(deps.get("app.history")?.referenceSites?.[0]?.lineOffset).toBe(2);
    const partial = parsePostgresSourceOperation(sql.replace("app.score", "search_path_dependent"));
    if (partial.status !== "parsed") throw Error("Expected a parsed definition");
    expect(partial.operations[0]).toMatchObject({dependencyState:"partial", bodyReferenceState:"unresolved"});
  });

  it("keeps catalog-dependent casts unresolved when the routine only contains a literal", () => {
    for (const value of ["'app.t'::regclass", "cast('app.f()' as pg_catalog.regprocedure)"]) {
      const op = parsePostgresSourceOperation("CREATE FUNCTION app.f() RETURNS oid LANGUAGE sql AS $$ SELECT "+value+" $$;");
      if (op.status !== "parsed") throw Error("Expected a parsed definition");
      expect(op.operations[0]).toMatchObject({bodyReferenceState:"unresolved",dependencyState:"partial"});
    }
  });

  it("binds only an exact catalog lookup and literal SQL used by the matching EXECUTE", () => {
    const sql = [
      "DO $do$ BEGIN",
      "SELECT pg_catalog.pg_get_functiondef('app.report(uuid)'::pg_catalog.regprocedure) INTO ddl;",
      "EXECUTE replace(ddl,$before$other.old()$before$,$after$x, app.score(x)$after$);",
      "END $do$;",
    ].join("\n");
    const [lookup] = routineDefinitionLookups(sql);
    expect(lookup?.signature).toBe("app.report(uuid)");
    expect(lookup?.replacementCalls).toEqual([{name:["app","score"], arity:1, offset:sql.indexOf("app.score")}]);
    expect(routineDefinitionLookups(sql.replace("replace(ddl,", "replace(other,"))[0]?.replacementCalls).toEqual([]);
    expect(routineDefinitionLookups(sql.replace("EXECUTE replace", "ddl := other; EXECUTE replace"))[0]?.replacementCalls).toEqual([]);
    expect(routineDefinitionLookups(sql.replace("::pg_catalog.regprocedure", "::text"))).toEqual([]);
    expect(routineDefinitionLookups("-- "+sql.replace(/\n/gu," "))).toEqual([]);
    expect(routineDefinitionLookups("SELECT $example$"+sql+"$example$;")).toEqual([]);
  });

  it("distinguishes literal queries and contract polarity from ordinary text", () => {
    const source = [
      "db.query('SELECT * FROM app.report($1)');",
      "expect(sql).toContain('app.report');",
      "expect(sql).not.toContain('report(');",
      "// db.query('SELECT app.nope()');",
      "const example = \"expect(sql).toContain('app.nope')\";",
      "db.query('SELECT ' + fn);",
      "expect(sql).toContain('arbitrary');",
    ].join("\n");
    expect(applicationRoutineUses("tests/check.test.ts", source).map(x => [x.role,x.name.join("."),x.line,x.arity])).toEqual([
      ["static_query","app.report",1,1], ["positive_assertion","app.report",2,undefined], ["negative_assertion","report",3,undefined],
    ]);
    expect(applicationRoutineUses("src/check.ts",source)).toHaveLength(1);
  });

  it("requires the Python list to be used for ordering catalog names", () => {
    const code = "order=['report','score']\nrows.sort(key=lambda row:order.index(row['name']))";
    expect(pythonDefinitionOrder(code).map(x=>[x.name[0], x.column])).toEqual([["report",9],["score",18]]);
    expect(pythonDefinitionOrder(code.replace("order.index","other.index"))).toEqual([]);
    expect(pythonDefinitionOrder('"""'+code+'"""')).toEqual([]);
  });
});
