import { expect, it } from "vitest";
import { parser as java } from "@lezer/java";
import { parser as kotlin } from "@codincod/codemirror-lang-kotlin";
import { androidHttpObservation, androidNetworkImports, literalRoute } from "../../src/core/application/android-http-sites.js";
import { kotlinPathCandidates } from "../../src/core/application/kotlin-http-value-flow.js";

it("records a Java network operation without inferring an endpoint from a comment or executing a client", () => {
  const source = [
    "package books;",
    "import java.net.URL;",
    "class BookClient {",
    '  // new URL("/comments/only").openConnection()',
    "  void read(URL url) throws Exception { url.openConnection(); }",
    "}"
  ].join("\n");
  const found: string[] = [];
  const libs=androidNetworkImports(source);
  java.parse(source).iterate({enter(n) {
    const item=androidHttpObservation(n.node, source, "BookClient.read", () => ({path:"BookClient.java",startLine:5,startColumn:1}),libs);
    if (item) found.push(item.reason);
  }});
  expect(found).toEqual(["network_primitive_requires_caller_origin_and_method"]);
});

it("keeps a Retrofit declaration separate from an observed request", () => {
  const source = 'package books\nimport retrofit2.http.GET\ninterface Books {\n @GET("/v1/books") fun list(): String\n}';
  const network=androidNetworkImports(source);
  const declarations: string[]=[];
  kotlin.parse(source).iterate({enter(n) {
    const observation=androidHttpObservation(n.node,source,"Books.list",()=>({path:"Books.kt",startLine:4,startColumn:1}),network);
    if (observation?.reason==="retrofit_service_origin_untraced") declarations.push(observation.address!);
  }});
  expect(declarations).toEqual(["/v1/books"]);
});

it("retains fixed path segments and rejects runtime path segments, traversal and foreign hosts", () => {
  expect(literalRoute('"/v1/books?cursor=$next"')).toBe("/v1/books");
  for (const input of ['"/v1/$id"', '"/v1/../private"', '"//elsewhere/v1/books"', '"https://elsewhere/v1/books"'])
    expect(literalRoute(input)).toBeUndefined();
});

it("follows a cross-file immutable Kotlin request property as a candidate with source evidence", () => {
  const dir = "android/src/main/kotlin/shop";
  const contract = [
    "package shop",
    "data class Request(val path: String, val body: String?)",
    "fun prepare(operation: String): Request {",
    "  return when(operation) {",
    '    "items" -> Request("/api/items", null)',
    '    "orders" -> { val body = "data"; Request("/api/orders?mode=one", body) }',
    "    else -> throw IllegalArgumentException()",
    "  }",
    "}"
  ].join("\n");
  const consumer = [
    "package shop",
    "class Runner { fun run(operation: String) {",
    "  val prepared = prepare(operation)",
    "  api.send(prepared.path, prepared.body)",
    "} }"
  ].join("\n");
  const run = (origin: string, use: string, originDir = dir) => kotlinPathCandidates([
    { path: originDir + "/Request.kt", text: origin },
    { path: dir + "/Runner.kt", text: use }
  ]);
  expect(run(contract,consumer)).toEqual([expect.objectContaining({
    path: dir + "/Runner.kt", line: 4, addresses: [
      { address: "/api/items", path:dir + "/Request.kt", line: 5 },
      { address: "/api/orders", path:dir + "/Request.kt", line: 6 }
    ]
  })]);
  expect(run(contract,consumer.replace("val prepared","var prepared"))).toEqual([]);
  expect(run(contract,consumer,"another-app/src/main/kotlin/shop")).toEqual([]);
  expect(run(contract.replace("val path","var path"),consumer)).toEqual([]);
  const deferred = consumer.replace("  val prepared", "  val effect = {\n  val prepared")
    .replace("  api.send(prepared.path, prepared.body)","  api.send(prepared.path, prepared.body)\n  }\n  effect()");
  expect(run(contract,deferred)).toEqual([expect.objectContaining({line:5,addresses:[
    expect.objectContaining({address:"/api/items"}),expect.objectContaining({address:"/api/orders"})
  ]})]);
  const shadowed = consumer.replace("api.send(prepared.path, prepared.body)",
    "val effect = { prepared: Request -> api.send(prepared.path, prepared.body) }");
  expect(run(contract,shadowed)).toEqual([]);
});
