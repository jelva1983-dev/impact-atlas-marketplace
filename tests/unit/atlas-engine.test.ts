import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  AtlasEngine,
  evaluateCompleteness,
  explainQuery,
  impactQuery,
  InMemoryGraphBuilder,
  parseProfiles,
  pathQuery,
  resolveEntityReference,
  semanticGraphSignature,
  type AnalysisScope,
  type AtlasIndex,
  type DependencyEdge,
  type Evidence,
  type GitWorkspaceSnapshot,
  type RelationKind
} from "../../src/core/index.js";
import { diagnoseFiles } from "../../src/core/application/change-workflow.js";
import { stableId } from "../../src/core/infrastructure/hash.js";
import { impactSymbolCandidates, suggestImpactSymbol, withSymbolSearch } from "../../src/adapters/needle3/impact-symbol.js";

const temporaryDirectories: string[] = [];

function git(root: string, ...args: readonly string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function fixtureRepository(): string {
  const root = mkdtempSync(path.join(tmpdir(), "impact-atlas-engine-"));
  temporaryDirectories.push(root);
  mkdirSync(path.join(root, "src"));
  writeFileSync(
    path.join(root, "src", "math.ts"),
    `export function add(left: number, right: number): number {
  return left + right;
}

export function double(value: number): number {
  return add(value, value);
}
`,
    "utf8"
  );
  writeFileSync(
    path.join(root, "src", "barrel.ts"),
    'export { double } from "./math.js";\n',
    "utf8"
  );
  writeFileSync(
    path.join(root, "src", "main.ts"),
    `import { double } from "./barrel.js";

export function run(): number {
  return double(2);
}
`,
    "utf8"
  );
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

it("indexes JVM declarations and only unique source dependency candidates", () => {
  const service = "app/src/main/kotlin/demo/Dispatch.kt";
  const target = "app/src/main/java/demo/Record.java";
  const testPath = "app/src/test/kotlin/check/ExampleTest.kt";
  const root = repositoryWithFiles({
    [service]: "package demo\nobject Dispatch { fun run() {} }\n",
    [target]: "package demo; public class Record {}",
    [testPath]: [
      "package check", "import demo.Dispatch as D", "import demo.Record",
      "class ExampleTest {", "  lateinit var record: Record", "  fun check() { D.run() }",
      '  val noise = "class Fictional"', "}"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const caller = resolveEntityReference(index, testPath + "#ExampleTest.check");
  const run = resolveEntityReference(index, service + "#Dispatch.run");
  const record = resolveEntityReference(index, target + "#Record");
  const edges = index.graph.edges;
  expect(edges.some((e) => e.source === caller.id && e.target === run.id && e.relation === "may_call" &&
    e.evidence[0]?.location?.startLine === 6)).toBe(true);
  const test = index.graph.entities.find((e) => e.kind === "test" && e.attributes.path === testPath);
  expect(edges.some((e) => e.source === test?.id && e.target === record.id && e.relation === "tests")).toBe(true);
  expect(index.graph.entities.some((e) => e.name === "Fictional")).toBe(false);
  const duplicate = path.join(root, "other", "Record.java");
  mkdirSync(path.dirname(duplicate), { recursive: true });
  writeFileSync(duplicate, "package demo; public class Record {}");
  const ambiguous = new AtlasEngine().index(root);
  expect(ambiguous.graph.edges.some((e) => e.source === test?.id && e.target === record.id && e.relation === "tests")).toBe(false);
  expect(index.scope.extractors.find((e) => e.extractorId === "jvm-source")?.status).toBe("partial");
  expect(index.scope.skippedInputs.some((item) => item.path === testPath)).toBe(false);
});

it("keeps Kotlin leading fractional literals and downstream call locations", () => {
  const dependency = "app/src/main/kotlin/demo/Dispatch.kt";
  const callerPath = "app/src/test/kotlin/check/Decimals.kt";
  const invalidPath = "app/src/test/kotlin/check/Invalid.kt";
  const call = "  fun check() { D.quantize(.5, -.025, .5e-2, .3f) }";
  const branch = "  fun branch() { val x = if (true) (.5) else /* value */ .25; D.quantize(x) }";
  const root = repositoryWithFiles({
    [dependency]: "package demo\nobject Dispatch { fun quantize(vararg values: Number) {} }\n",
    [callerPath]: ["package check", "import demo.Dispatch as D", "class Decimals {",
      "  val note = \".6 keeps its original text\"", call, branch,
      "  val span = 0.0...5", "  val mapped = mapOf(0.5 to 1)[.5]",
      '  val template = "fraction: ${.5}"', "}"].join("\n"),
    [invalidPath]: [
      "package check", "fun broken() { missing(value .5); missing(.5L) }", 'val template = "${.5L}"'
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const caller = resolveEntityReference(index, callerPath + "#Decimals.check");
  const target = resolveEntityReference(index, dependency + "#Dispatch.quantize");
  const link = index.graph.edges.find(edge => edge.source === caller.id && edge.target === target.id && edge.relation === "may_call");
  expect(link?.evidence).toEqual(expect.arrayContaining([expect.objectContaining({
    location: {path: callerPath, startLine: 5, startColumn: call.indexOf("quantize") + 1}
  })]));
  const afterBranch = resolveEntityReference(index, callerPath + "#Decimals.branch");
  const branchLink = index.graph.edges.find(edge =>
    edge.source === afterBranch.id && edge.target === target.id && edge.relation === "may_call");
  expect(branchLink?.evidence).toEqual(expect.arrayContaining([expect.objectContaining({
    location: {path: callerPath, startLine: 6, startColumn: branch.indexOf("quantize") + 1}
  })]));
  expect(index.scope.parseFailures.some(failure => failure.path === callerPath)).toBe(false);
  expect(index.scope.parseFailures.some(failure => failure.path === invalidPath)).toBe(true);
});

it("keeps Kotlin numeric comparisons out of the generic-argument grammar", () => {
  const dependency = "app/src/main/kotlin/demo/Dispatch.kt";
  const valid = "app/src/main/kotlin/check/Limits.kt";
  const invalid = "app/src/main/kotlin/check/Invalid.kt";
  const call = '  fun run(a: Int, b: Int) { val label = "🌍"; if (a<8192 && b<16*1024) D.trigger() }';
  const root = repositoryWithFiles({
    [dependency]: "package demo\nobject Dispatch { fun trigger() {} }",
    [valid]: ["package check", "import demo.Dispatch as D", "class Limits {", call, "}"].join("\n"),
    [invalid]: ["package check", "val bad: List<123> = emptyList()", "fun broken() = check<12*2>(true)"].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const caller = resolveEntityReference(index, valid + "#Limits.run");
  const target = resolveEntityReference(index, dependency + "#Dispatch.trigger");
  const link = index.graph.edges.find(edge => edge.source === caller.id && edge.target === target.id && edge.relation === "may_call");
  expect(link?.evidence).toEqual(expect.arrayContaining([expect.objectContaining({
    location: { path: valid, startLine: 4, startColumn: call.indexOf("trigger") + 1 }
  })]));
  expect(index.scope.parseFailures.some(failure => failure.path === valid)).toBe(false);
  expect(index.scope.parseFailures.some(failure => failure.path === invalid)).toBe(true);
});

it("recovers standalone Kotlin set calls without consuming real property accessors", () => {
  const dependency = "app/src/main/kotlin/demo/Dispatch.kt";
  const valid = "app/src/main/kotlin/check/SetterCalls.kt";
  const invalid = "app/src/main/kotlin/check/InvalidAccessor.kt";
  const call = "      D.trigger()";
  const root = repositoryWithFiles({
    [dependency]: "package demo\nobject Dispatch { fun trigger() {} }",
    [valid]: ["package check", "import demo.Dispatch as D", "class SetterCalls {",
      "  var value = 1", "    set(next) { field = next }",
      "  fun set(name: String, value: Int) {}", "  fun run(candidate: Int?) {",
      "    runCatching {", "      val first = 1", "      set(\"first\", first)",
      "      if (candidate == null) return", "      set(\"candidate\", candidate)",
      "      val label = \"set(1,2)\" // set(\"comment\", 3)", call, "    }", "  }", "}"
    ].join("\n"),
    [invalid]: "package check\nvar value=1\n  set(first,second) { field=first }"
  });
  const index = new AtlasEngine().index(root);
  const caller = resolveEntityReference(index, valid + "#SetterCalls.run");
  const target = resolveEntityReference(index, dependency + "#Dispatch.trigger");
  const link = index.graph.edges.find(edge => edge.source === caller.id && edge.target === target.id && edge.relation === "may_call");
  expect(link?.evidence).toEqual(expect.arrayContaining([expect.objectContaining({
    location: { path: valid, startLine: 14, startColumn: call.indexOf("trigger") + 1 }
  })]));
  expect(index.scope.parseFailures.some(failure => failure.path === valid)).toBe(false);
  expect(index.scope.parseFailures.some(failure => failure.path === invalid)).toBe(true);
});

it("keeps named and positional Kotlin labeled lambdas inside the argument list", () => {
  const dependency = "app/src/main/kotlin/demo/Dispatch.kt";
  const valid = "app/src/main/kotlin/check/LabeledCalls.kt";
  const invalid = "app/src/main/kotlin/check/InvalidLabel.kt";
  const invalidSpace = "app/src/main/kotlin/check/InvalidLabelSpacing.kt";
  const invalidIdentifier = "app/src/main/kotlin/check/InvalidLabelIdentifier.kt";
  const invalidKeyword = "app/src/main/kotlin/check/InvalidLabelKeyword.kt";
  const named = "    execute(action = label٢@{ if (stop) return@label٢; D.trigger() })";
  const positional = "    execute(first@{ D.trigger() }, value@ { D.trigger() })";
  const root = repositoryWithFiles({
    [dependency]: "package demo\nobject Dispatch { fun trigger() {} }",
    [valid]: [
      "package check", "import demo.Dispatch as D", "class LabeledCalls {",
      "  private fun execute(action: () -> Unit, other: () -> Unit = {}) { action(); other() }",
      "  fun run(stop: Boolean) {", named, positional,
      '    val example = "execute(bad@{ D.trigger() })"', "  }", "}"
    ].join("\n"),
    [invalid]: "package check\nfun broken() { execute(action = tail@ { done() } }",
    [invalidSpace]: "package check\nfun broken() { execute(action = tail@\u00a0{ done() }) }",
    [invalidIdentifier]: "package check\nfun broken() { execute(action = tail²@{ done() }) }",
    [invalidKeyword]: "package check\nfun broken() { execute(action = typealias@{ done() }) }"
  });
  const index = new AtlasEngine().index(root);
  const caller = resolveEntityReference(index, valid + "#LabeledCalls.run");
  const target = resolveEntityReference(index, dependency + "#Dispatch.trigger");
  const locations = index.graph.edges
    .filter(edge => edge.source === caller.id && edge.target === target.id && edge.relation === "may_call")
    .flatMap(edge => edge.evidence.map(evidence => evidence.location));
  expect(locations).toHaveLength(3);
  expect(locations).toEqual(expect.arrayContaining([
    { path: valid, startLine: 6, startColumn: named.indexOf("trigger") + 1 },
    { path: valid, startLine: 7, startColumn: positional.indexOf("trigger") + 1 },
    { path: valid, startLine: 7, startColumn: positional.lastIndexOf("trigger") + 1 }
  ]));
  expect(index.scope.parseFailures.some(failure => failure.path === valid)).toBe(false);
  expect(index.scope.parseFailures.some(failure => failure.path === invalid)).toBe(true);
  expect(index.scope.parseFailures.some(failure => failure.path === invalidSpace)).toBe(true);
  expect(index.scope.parseFailures.some(failure => failure.path === invalidIdentifier)).toBe(true);
  expect(index.scope.parseFailures.some(failure => failure.path === invalidKeyword)).toBe(true);
});

it("indexes a Java class literal and retains malformed construction errors", () => {
  const dependency = "app/src/main/java/demo/Runner.java";
  const valid = "app/src/main/java/check/Example.java";
  const invalid = "app/src/main/java/check/Invalid.java";
  const literal = "@Use(Runner.class)";
  const root = repositoryWithFiles({
    [dependency]: "package demo; public class Runner {}",
    [valid]: ["package check;", "import demo.Runner;", "@interface Use { Class<?> value(); }",
      literal, "class Example {}"].join("\n"),
    [invalid]: "package check; import demo.Runner; class Invalid { Object value = new Runner.class; }",
    "app/src/main/java/check/Nested.java": [
      "package check;", "import demo.Runner;",
      "class Nested { static class Runner {} Class<?> literal = Runner.class; }"].join("\n"),
    "app/src/main/java/check/Local.java": [
      "package check;", "import demo.Runner;",
      "class Local { Class<?> scoped() { class Runner {} return Runner.class; }",
      "Class<?> unrelated() { return Runner.class; } }"].join("\n"),
    "app/src/main/java/check/Parent.java": "package check; class Parent { static class Runner {} }",
    "app/src/main/java/check/Inherited.java": [
      "package check;", "import demo.Runner;",
      "class Inherited extends Parent { Class<?> literal = Runner.class; }"].join("\n"),
    "app/src/main/java/check/InheritedParam.java": [
      "package check;", "import demo.Runner;",
      "class InheritedParam<Runner> extends Parent { Class<?> literal = Runner.class; }"].join("\n"),
    "app/src/main/java/check/Generic.java": [
      "package check;", "import demo.Runner;",
      "class Generic<Runner> { Class<?> literal = Runner.class; }"].join("\n"),
    "app/src/main/java/check/GenericAnnotation.java": [
      "package check;", "import demo.Runner;",
      "@Use(Runner.class) class GenericAnnotation<Runner> {}"].join("\n"),
    "app/src/main/java/check/GenericMethod.java": [
      "package check;", "import demo.Runner;",
      "class GenericMethod { @Use(Runner.class) <Runner> void read() {} }"].join("\n"),
    "app/src/main/java/check/AnnotationScope.java": [
      "package check;", "import demo.Runner;",
      "@Use(Runner.class) class AnnotationScope { static class Runner {} }"].join("\n"),
    "app/src/main/java/check/GenericMember.java": [
      "package check;", "import demo.Runner;",
      "class GenericMember<Runner> { static class Runner {} Class<?> literal = Runner.class; }"].join("\n"),
    "app/src/main/java/check/SwitchLocal.java": [
      "package check;", "import demo.Runner;",
      "class SwitchLocal { Class<?> read(int n) { switch (n) { case 0: class Runner {} return Runner.class;",
      "default: return String.class; } } }"].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const caller = resolveEntityReference(index, valid + "#Example");
  const target = resolveEntityReference(index, dependency + "#Runner");
  const link = index.graph.edges.find(edge => edge.source === caller.id && edge.target === target.id && edge.relation === "references");
  expect(link?.evidence).toEqual(expect.arrayContaining([expect.objectContaining({
    location: { path: valid, startLine: 4, startColumn: literal.indexOf("Runner") + 1 }
  })]));
  expect(index.scope.parseFailures.some(failure => failure.path === valid)).toBe(false);
  expect(index.scope.parseFailures.some(failure => failure.path === invalid)).toBe(true);
  const resolve = (name: string, member = name) => resolveEntityReference(index, "app/src/main/java/check/" + name + ".java#" + member);
  const nested = resolve("Nested");
  const nestedType = resolve("Nested", "Nested.Runner");
  const references = (source: string, receiver: string) => index.graph.edges.some(edge =>
    edge.source === source && edge.target === receiver && edge.relation === "references");
  expect(references(nested.id, nestedType.id)).toBe(true);
  expect(references(resolve("GenericMember").id, resolve("GenericMember", "GenericMember.Runner").id)).toBe(true);
  expect(references(resolve("Local", "Local.unrelated").id, target.id)).toBe(true);
  expect(references(resolve("AnnotationScope").id, target.id)).toBe(true);
  for (const shadowed of [nested, resolve("Local", "Local.scoped"), resolve("Inherited"), resolve("Generic"),
    resolve("GenericAnnotation"), resolve("GenericMethod", "GenericMethod.read"),
    resolve("SwitchLocal", "SwitchLocal.read")]) {
    expect(references(shadowed.id, target.id)).toBe(false);
  }
  expect(index.scope.parseFailures).toEqual(expect.arrayContaining(
    ["Generic", "GenericAnnotation", "GenericMethod", "InheritedParam"].map(name => expect.objectContaining({
      path: "app/src/main/java/check/" + name + ".java", message: expect.stringContaining("type parameter")
    }))
  ));
});

it("uses the exact single static import for a Java class literal", () => {
  const local = "app/src/main/java/check/Runner.java";
  const consumer = "app/src/main/java/check/StaticImport.java";
  const dependency = "app/src/main/java/demo/Ancestor.java";
  const unresolved = "app/src/main/java/check/Unresolved.java";
  const root = repositoryWithFiles({
    [local]: "package check; class Runner {}",
    [consumer]: "package check; import static demo.Ancestor.Runner; class StaticImport { Class<?> read() {return Runner.class;} }",
    [dependency]: "package demo; public class Ancestor { public static class Runner {} }",
    [unresolved]: "package check; import static missing.Base.Runner; class Unresolved { Class<?> read() {return Runner.class;} }",
    "app/src/main/java/demo/Hidden.java": "package demo; public class Hidden { private static class Runner {} }",
    "app/src/main/java/demo/PackageAncestor.java": "package demo; class PackageAncestor { public static class Runner {} }",
    "app/src/main/java/check/PrivateImport.java": "package check; import static demo.Hidden.Runner; class PrivateImport { Class<?> read() {return Runner.class;} }",
    "app/src/main/java/check/PackageImport.java": "package check; import static demo.PackageAncestor.Runner; class PackageImport { Class<?> read() {return Runner.class;} }",
    "app/src/main/java/demo/SamePackage.java": "package demo; import static demo.PackageAncestor.Runner; class SamePackage { Class<?> read() {return Runner.class;} }"
  });
  const index = new AtlasEngine().index(root);
  const source = resolveEntityReference(index, consumer + "#StaticImport.read");
  const wrong = resolveEntityReference(index, local + "#Runner");
  const target = resolveEntityReference(index, dependency + "#Ancestor.Runner");
  const unknown = resolveEntityReference(index, unresolved + "#Unresolved.read");
  expect(index.graph.edges.some(edge => edge.source === source.id && edge.target === target.id &&
    edge.relation === "references")).toBe(true);
  expect(index.graph.edges.some(edge => edge.source === source.id && edge.target === wrong.id &&
    edge.relation === "references")).toBe(false);
  expect(index.graph.edges.some(edge => edge.source === unknown.id && edge.target === wrong.id &&
    edge.relation === "references")).toBe(false);
  for (const name of ["PrivateImport", "PackageImport"]) {
    const hiddenUser = resolveEntityReference(index, "app/src/main/java/check/" + name + ".java#" + name + ".read");
    expect(index.graph.edges.some(edge => edge.source === hiddenUser.id && edge.relation === "references")).toBe(false);
  }
  const packageUser = resolveEntityReference(index, "app/src/main/java/demo/SamePackage.java#SamePackage.read");
  const packageRunner = resolveEntityReference(index, "app/src/main/java/demo/PackageAncestor.java#PackageAncestor.Runner");
  expect(index.graph.edges.some(edge => edge.source === packageUser.id && edge.target === packageRunner.id &&
    edge.relation === "references")).toBe(true);
  expect(index.scope.parseFailures.some(failure => failure.path === consumer)).toBe(false);
});

it("recovers delegated Kotlin object scopes without guessing receiver bindings", () => {
  const feature = "app/src/test/kotlin/demo/Feature.kt";
  const root = repositoryWithFiles({
    "app/src/main/kotlin/demo/Dispatch.kt": [
      "package demo",
      "object Dispatch { fun trigger() {} ; fun other() {} }"
    ].join("\n"),
    [feature]: [
      "package demo",
      "import demo.Dispatch as D",
      "interface Task { fun run() }",
      "class Replacement { fun trigger() {} }",
      "fun make(base: Task) = object : Task by base {",
      "    override fun run() { val D = Replacement(); D.trigger() }",
      "    val nested = object : Task {",
      "        override fun run() { D.other() }",
      "    }",
      "}"
    ].join("\n")
  });
  const { graph, scope } = new AtlasEngine().index(root);
  expect(scope.parseFailures.some(failure => failure.path === feature)).toBe(false);
  const methods = graph.entities.filter(entity => entity.attributes.path === feature &&
    entity.name.startsWith("make.object@") && entity.name.endsWith(".run"));
  expect(methods.map(entity => entity.name)).toEqual(expect.arrayContaining([
    "make.object@5:24.run", "make.object@5:24.object@7:18.run"
  ]));
  expect(methods).toHaveLength(2);
  const methodsByName = new Map(methods.map(entity => [entity.name, entity.id]));
  const parents = methods.map(entity => graph.edges.find(edge =>
    edge.target === entity.id && edge.relation === "contains")?.source);
  expect(new Set(parents).size).toBe(2);
  expect(parents.every(Boolean)).toBe(true);
  const other = graph.entities.find(entity => entity.name === "Dispatch.other");
  const trigger = graph.entities.find(entity => entity.name === "Dispatch.trigger");
  expect(other).toBeDefined();
  expect(trigger).toBeDefined();
  expect(graph.edges.some(edge => edge.source === methodsByName.get("make.object@5:24.object@7:18.run") &&
    edge.target === other?.id && edge.relation === "may_call" &&
    edge.evidence.some(evidence => evidence.location?.path === feature && evidence.location.startLine === 8))).toBe(true);
  expect(graph.edges.some(edge => edge.source === methodsByName.get("make.object@5:24.run") &&
    edge.target === trigger?.id && edge.relation === "may_call")).toBe(false);
});

it("uses the large JavaScript checker budget after ordinary source is exhausted", () => {
  const packed = 'const packed = "' + "A".repeat(2 * 1024 * 1024) + '";';
  const chain = [
    'async function readValues() { return new Map([["key", packed]]); }',
    'export async function run() { return (await readValues()).get("key")?.trim(); }',
    'export function dynamic(receiver) { return receiver.trim(); }'
  ];
  const ordinaryFileBytes = 2 * 1024 * 1024;
  const small = ['const packed = "A";', ...chain].join("\n");
  const filler = "export {};\n".padEnd(ordinaryFileBytes);
  const ordinarySources = Object.fromEntries(Array.from({ length: 24 }, (_, index) => [
    `src/b-${String(index).padStart(2,"0")}.mjs`,
    index === 23 ? filler.slice(0, ordinaryFileBytes - Buffer.byteLength(small)) : filler
  ]));
  const root = repositoryWithFiles({
    "src/a-small.mjs": small,
    ...ordinarySources,
    "src/z-large.mjs": [packed, ...chain].join("\n"),
    "src/z-medium.mjs": small.padEnd(ordinaryFileBytes)
  });
  const index = new AtlasEngine().index(root);
  const runtime = index.graph.entities.find((entity) => entity.name === "runtime:ecmascript");
  expect(runtime).toBeDefined();
  function inferredSites(file: string) {
    return index.graph.edges.filter((edge) => edge.target === runtime?.id && edge.relation === "may_call")
      .flatMap((edge) => edge.evidence)
      .filter((item) => item.location?.path === file)
      .map((item) => [item.location?.startLine, item.location?.startColumn, item.location?.endColumn, item.confidence]).sort();
  }
  const control = inferredSites("src/a-small.mjs");
  expect(control.some(([line]) => line === 3)).toBe(true);
  expect(control.some(([line]) => line === 4)).toBe(false);
  expect(inferredSites("src/z-large.mjs")).toEqual(control);
  expect(inferredSites("src/z-medium.mjs")).toHaveLength(0);
});

it("indexes JavaScript prototype implementations and preserves their source dependencies", () => {
  const root = repositoryWithFiles({
    "src/prototypes.mjs": [
      "function helper() { return 7; }",
      "function Counter() { this.value = 1; }",
      "Counter.prototype.total = function () { return helper(); };",
      "Counter.prototype.next = function () { return this.total() + this.value; };",
      "export function run() { const counter = new Counter(); return counter.next(); }",
      "function Replaced() {}",
      "Replaced.prototype.next = () => 1;",
      "Replaced.prototype.next = () => 2;",
      "export function replaced() { return new Replaced().next(); }",
      "function Dynamic() {}",
      "Dynamic.prototype.next = () => 1;",
      "export function install(key, handler) { Dynamic.prototype[key] = handler; }",
      "export function dynamic() { return new Dynamic().next(); }"
    ].join("\n")
  });
  const { graph } = new AtlasEngine().index(root);
  const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
  const calls = graph.edges.filter((edge) => edge.relation === "calls" || edge.relation === "may_call");
  const edgesAt = (line: number) => calls
    .filter((edge) => edge.evidence.some((item) => item.location?.startLine === line))
    .map((edge) => [names.get(edge.source), names.get(edge.target)]);
  expect(edgesAt(3)).toContainEqual(["Counter.prototype.total@3:1", "helper"]);
  expect(edgesAt(4)).toContainEqual(["Counter.prototype.next@4:1", "Counter.prototype.total@3:1"]);
  expect(edgesAt(5)).toContainEqual(["run", "Counter.prototype.next@4:1"]);
  expect([...names.values()].some((name) => /^(?:Replaced|Dynamic)\.prototype\./u.test(name))).toBe(false);
});

it("reports WebAssembly dispatch through generated-style glue and preserves opaque target diagnostics", () => {
  const root = repositoryWithFiles({
    "src/wasm.mjs": [
      "export const engine = (() => { let exportsMap, table, release;",
      "const cache = [];",
      "async function load(bytes) { return await WebAssembly.instantiate(bytes, {}); }",
      "function ready(instance) {",
      "  exportsMap = instance.exports;",
      "  table = exportsMap.dispatch;",
      "  instance = exportsMap;",
      "  release = instance.free;",
      "}",
      "async function start(bytes, override) {",
      "  if (override) override((instance) => ready(instance));",
      "  else ready((await load(bytes)).instance);",
      "}",
      "var lookup = (index) => { let entry = cache[index]; entry || (cache[index] = entry = table.get(index)); return entry; };",
      "function dispatch(index) { return lookup(index)(); }",
      "function cleanup(pointer) { return release(pointer); }",
      "function other(table, index) { return table.get(index)(); }",
      "return { start, dispatch, cleanup, other }; })();"
    ].join("\n"),
    "src/typed-table.ts": [
      "export function typed(table: WebAssembly.Table, index: number) { return table.get(index)(); }",
      "export function ordinary(table: Map<number, () => void>, index: number) { return table.get(index)?.(); }"
    ].join("\n")
  });
  const { graph } = new AtlasEngine().index(root);
  const wasm = graph.entities.find((entity) => entity.name === "runtime:webassembly");
  expect(wasm).toBeDefined();
  const evidence = graph.edges.filter((edge) => edge.target === wasm?.id && edge.relation === "may_call")
    .flatMap((edge) => edge.evidence);
  const detailAt = (file: string, line: number) => evidence
    .filter((item) => item.location?.path === file && item.location.startLine === line)
    .map((item) => item.detail);
  expect(detailAt("src/wasm.mjs", 3)).toContain("Project TypeScript types resolve this site to a compiler library declaration.");
  expect(detailAt("src/wasm.mjs", 15)).toContain("Source values reach a WebAssembly table lookup. The selected callable depends on the table contents.");
  expect(detailAt("src/wasm.mjs", 16)).toContain("Source values reach a WebAssembly instance export. The runtime implementation remains open.");
  expect(detailAt("src/wasm.mjs", 17)).toEqual([]);
  expect(detailAt("src/typed-table.ts", 1)).toContain("Source values reach a WebAssembly table lookup. The selected callable depends on the table contents.");
  expect(detailAt("src/typed-table.ts", 2)).toEqual([]);
});

it("links WebAssembly calls to embedded exports and the initial functions in its table", () => {
  const moduleBytes = Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 0x60, 0, 1, 0x7f,
    3, 2, 1, 0,
    4, 4, 1, 0x70, 0, 2,
    7, 13, 2, 3, 114, 117, 110, 0, 0, 3, 116, 98, 108, 1, 0,
    9, 7, 1, 0, 0x41, 1, 0x0b, 1, 0,
    10, 6, 1, 4, 0, 0x41, 7, 0x0b
  ]);
  const root = repositoryWithFiles({
    "src/embedded.mjs": [
      `async function load() { return (await WebAssembly.instantiate(Buffer.from("${moduleBytes.toString("base64")}", "base64"), {})).instance; }`,
      "export async function fixed() { const vm = await load(); return vm.exports.tbl.get(1)(); }",
      "export async function dynamic(index) { const vm = await load(); return vm.exports.tbl.get(index)(); }",
      "export async function exported() { const vm = await load(); return vm.exports.run(); }",
      "export async function unrelated(bytes) { const vm = (await WebAssembly.instantiate(bytes)).instance; return vm.exports.tbl.get(1)(); }"
    ].join("\n")
  });
  const { graph, relationDiagnostics } = new AtlasEngine().index(root);
  const find = (name: string) => graph.entities.find((entity) => entity.name === name)?.id;
  const table = graph.entities.find((entity) => entity.attributes.wasmKind === "table");
  const fn = graph.entities.find((entity) => entity.attributes.wasmKind === "func");
  expect(table?.attributes.wasmIndex).toBe(0);
  expect(fn?.attributes.wasmIndex).toBe(0);
  expect(graph.edges.some((edge) => edge.source === table?.id && edge.target === fn?.id &&
    edge.relation === "references")).toBe(true);
  const callable = (name: string, target?: string) => graph.edges.some((edge) =>
    edge.source === find(name) && edge.target === target && edge.relation === "may_call");
  expect(callable("fixed", fn?.id)).toBe(true);
  expect(graph.edges.some((edge) => edge.source === find("dynamic") &&
    edge.target === table?.id && edge.relation === "reads")).toBe(true);
  expect(callable("dynamic", fn?.id)).toBe(false);
  expect(callable("exported", fn?.id)).toBe(true);
  expect(graph.edges.some((edge) => edge.source === find("unrelated") && edge.target === table?.id &&
    edge.relation === "reads")).toBe(false);
  expect(relationDiagnostics?.summary.primaryReasonTotals.find((item) =>
    item.primaryReason === "TS_WASM_CALL_RUNTIME_DEPENDENT")?.count).toBe(3);
});

it("traces a literal Node file read to the workspace WebAssembly export", () => {
  const root = repositoryWithFiles({
    "src/workspace-wasm.mjs": [
      'import { readFileSync } from "node:fs";',
      'import { URL as NodeURL } from "node:url";',
      "export async function execute() {",
      '  const bytes = readFileSync(new NodeURL("./payload.wasm", import.meta.url));',
      "  const { instance } = await WebAssembly.instantiate(bytes);",
      "  return instance.exports.run();",
      "}",
      "export function construct() {",
      '  const compiled = new WebAssembly.Module(readFileSync(new URL("payload.wasm", import.meta.url)));',
      "  return new WebAssembly.Instance(compiled).exports.run();",
      "}",
      "export async function tampered() {",
      '  const mutable = readFileSync(new NodeURL("./payload.wasm", import.meta.url));',
      "  mutable.fill(0);",
      "  return (await WebAssembly.instantiate(mutable)).instance.exports.run();",
      "}",
      "export async function dynamic(filename) {",
      "  return (await WebAssembly.instantiate(readFileSync(new NodeURL(filename, import.meta.url)))).instance.exports.run();",
      "}",
      "export async function shadowed(NodeURL) {",
      '  return (await WebAssembly.instantiate(readFileSync(new NodeURL("./payload.wasm", import.meta.url)))).instance.exports.run();',
      "}",
      "export async function encoded() {",
      '  const data = readFileSync(new NodeURL("./payload.wasm", import.meta.url), "utf8");',
      "  return (await WebAssembly.instantiate(data)).instance.exports.run();",
      "}",
      "export async function invalidImportsObject() {",
      '  const data = readFileSync(new URL("./payload.wasm", import.meta.url));',
      "  return (await WebAssembly.instantiate(data, 42)).instance.exports.run();",
      "}"
    ].join("\n")
  });
  writeFileSync(path.join(root, "src", "payload.wasm"), Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 0x60, 0, 1, 0x7f, 3, 2, 1, 0,
    7, 7, 1, 3, 114, 117, 110, 0, 0, 10, 6, 1, 4, 0, 0x41, 7, 0x0b
  ]));
  git(root, "add", "src/payload.wasm");
  const { graph } = new AtlasEngine().index(root, ["node:development", "browser:development"]);
  const find = (name: string) => graph.entities.find((entity) => entity.name === name)?.id;
  expect(find("src/payload.wasm")).toBeDefined();
  const target = graph.entities.find((entity) => entity.attributes.wasmKind === "func");
  expect(target?.attributes.path).toBe("src/payload.wasm");
  const possibleCallers = graph.edges.filter(edge => edge.target === target?.id && edge.relation === "may_call");
  expect(possibleCallers.map(edge => edge.source).sort()).toEqual([find("construct"), find("execute")].sort());
  expect(possibleCallers.flatMap(edge => edge.evidence).every(item =>
    item.profile === "node:development" && item.confidence === "may")).toBe(true);
  expect(graph.edges.some(edge => edge.target === target?.id && edge.relation === "calls")).toBe(false);
});

it("withholds workspace WebAssembly targets when loading or dispatch can be replaced", () => {
  const workspaceBytes = 'readFileSync(new NodeURL("./target.wasm", import.meta.url))';
  const imports = 'import { readFileSync } from "node:fs";\nimport { URL as NodeURL } from "node:url";\n';
  const host = "{ env: { target: () => 9 } }";
  const invoke = `(await WebAssembly.instantiate(${workspaceBytes}, ${host})).instance.exports.run()`;
  const root = repositoryWithFiles({
    "src/local-path.mjs": imports + `
      import { join, dirname } from "node:path";
      import { fileURLToPath } from "node:url";
      export async function validPath() {
        const filename = join(dirname(fileURLToPath(import.meta.url)), "target.wasm");
        return (await WebAssembly.instantiate(readFileSync(filename), ${host})).instance.exports.run();
      }
      export async function uninitializedPath() {
        return (await WebAssembly.instantiate(readFileSync(laterPath), ${host})).instance.exports.run();
        const laterPath = join(dirname(fileURLToPath(import.meta.url)), "target.wasm");
      }
    `,
    "src/replaced.mjs": imports + `
      const alias = WebAssembly;
      alias.instantiate = async () => ({ instance: { exports: { run: () => 99 } } });
      export async function replacedApi() { return ${invoke}; }
    `,
    "src/redirect.mjs": imports + `
      Object.defineProperty(URL.prototype, "pathname", { get() { return "/alternate.wasm"; } });
      export async function redirected() { return ${invoke}; }
    `,
    "src/sibling.mjs": imports + `export async function shared() { return ${invoke}; }`,
    "src/entry.mjs": 'import "./replaced.mjs";\nexport { shared } from "./sibling.mjs";',
    "src/override-instance.mjs": imports + `
      export async function replacedResult() {
        const { instance } = await WebAssembly.instantiate(${workspaceBytes}, ${host});
        Object.defineProperty(instance, "exports", { value: { run: () => 99 } });
        return instance.exports.run();
      }
    `,
    "src/early.mjs": imports + `
      export const early = read();
      const bytes = ${workspaceBytes};
      async function read() { return (await WebAssembly.instantiate(bytes, ${host})).instance.exports.run(); }
    `,
    "src/host.mjs": imports + `
      export async function missingImports() {
        return (await WebAssembly.instantiate(${workspaceBytes})).instance.exports.run();
      }
      export async function suppliedImports() { return ${invoke}; }
      export async function wrongImportNamespace() {
        return (await WebAssembly.instantiate(${workspaceBytes}, { other: { target: () => 9 } })).instance.exports.run();
      }
      export async function emptyImportAlias() {
        const configuration = {};
        return (await WebAssembly.instantiate(${workspaceBytes}, configuration)).instance.exports.run();
      }
      export async function invalidImportsObject() {
        return (await WebAssembly.instantiate(${workspaceBytes}, 42)).instance.exports.run();
      }
    `
  });
  writeFileSync(path.join(root, "src", "target.wasm"), Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 0x60, 0, 1, 0x7f,
    2, 14, 1, 3, 101, 110, 118, 6, 116, 97, 114, 103, 101, 116, 0, 0,
    7, 7, 1, 3, 114, 117, 110, 0, 0
  ]));
  git(root, "add", "src/target.wasm");
  const { graph } = new AtlasEngine().index(root);
  const find = (name: string) => graph.entities.find(entity => entity.name === name)?.id;
  const target = graph.entities.find(entity => entity.attributes.wasmKind === "func");
  expect(target?.attributes.path).toBe("src/target.wasm");
  const callers = graph.edges.filter(edge => edge.target === target?.id && edge.relation === "may_call");
  expect(callers.map(edge => edge.source).sort()).toEqual([find("suppliedImports"), find("validPath")].sort());
  expect(graph.edges.some(edge => edge.target === find("src/target.wasm") &&
    graph.entities.some(entity => entity.id === edge.source && entity.name === "src/redirect.mjs"))).toBe(false);
});

it("traces a callable captured from a fresh destructured object", () => {
  const root = repositoryWithFiles({
    "src/bindings.ts": [
      "export function dispatch() {",
      "  const { handlers: { run: callback } } = { handlers: { run: () => 3 } };",
      "  return callback();",
      "}",
      "export function unknown(input: { run: () => number }) {",
      "  const { run: callback } = { run: () => 3, ...input };",
      "  return callback();",
      "}"
    ].join("\n"),
    "src/constructors.ts": [
      "class Handler {}",
      "export function construct() { return new ({ Handler }).Handler(); }"
    ].join("\n")
  });
  const { graph } = new AtlasEngine().index(root);
  const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
  const edges = graph.edges.filter((edge) => edge.relation === "may_call" &&
    names.get(edge.target)?.startsWith("anonymous@"));
  expect(edges.some((edge) => names.get(edge.source) === "dispatch")).toBe(true);
  expect(edges.some((edge) => names.get(edge.source) === "unknown")).toBe(false);
  expect(graph.edges.some((edge) => edge.relation === "may_call" &&
    names.get(edge.source) === "construct" && names.get(edge.target) === "Handler")).toBe(true);
});

it("resolves constant reads from a private WebAssembly table with explicit writes", () => {
  const root = repositoryWithFiles({
    "src/table.ts": [
      "function first() { return 1; }",
      "function last() { return 2; }",
      "export function local() {",
      "  const table = new WebAssembly.Table({initial: 2, element: 'externref'});",
      "  table.set(0, first);",
      "  table.set(0, last);",
      "  return table.get(0)();",
      "}",
      "export function released(release: (table: WebAssembly.Table) => void) {",
      "  const table = new WebAssembly.Table({initial: 2, element: 'externref'});",
      "  table.set(0, first);",
      "  release(table);",
      "  return table.get(0)();",
      "}"
    ].join("\n"),
    "src/callback.ts": [
      "function task() { return 1; }",
      "function call(param: { run: () => number }) { return param.run(); }",
      "export const job = call({ run: task });"
    ].join("\n")
  });
  const { graph } = new AtlasEngine().index(root);
  const names = new Map(graph.entities.map((entity) => [entity.id, entity.name]));
  const targets = (source: string) => graph.edges.filter((edge) => edge.relation === "may_call" &&
    names.get(edge.source) === source).map((edge) => names.get(edge.target));
  expect(targets("local")).toContain("last");
  expect(targets("local")).not.toContain("first");
  expect(targets("released")).not.toContain("first");
  expect(targets("call")).toContain("task");
});

it("follows a closed map through typed computed calls and component references", () => {
  const root = repositoryWithFiles({
    "src/dispatch.tsx": [
      "type Callback = () => number;",
      "function first() { return 1; }",
      "function second() { return 2; }",
      "const choices: Record<'first' | 'second', Callback> = { first, second };",
      "export function run(key: 'first' | 'second') { return choices[key](); }",
      "export function view(key: 'first' | 'second') { const Icon = choices[key]; return <Icon />; }",
      "const mutable: Record<'first' | 'second', Callback> = { first, second };",
      "mutable.first = () => 3;",
      "export function changed(key: 'first' | 'second') { return mutable[key](); }",
      "export function unknown(dispatch: Record<string, Callback>, key: string) { return dispatch[key](); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const names = new Map(index.graph.entities.map((item) => [item.id, item.name]));
  const targetsAt = (line: number, relation: string) => index.graph.edges.filter((edge) =>
    edge.relation === relation && edge.evidence.some((e) => e.location?.startLine === line))
    .map((edge) => names.get(edge.target)).sort();
  expect(targetsAt(5, "may_call")).toEqual(["first", "second"]);
  expect(targetsAt(6, "references")).toEqual(["choices", "first", "second"]);
  expect(targetsAt(9, "may_call")).toEqual([]);
  expect(targetsAt(10, "may_call")).toEqual([]);
});

it("resolves typed mock members in Jest without assuming unrelated Mock types are Jest", () => {
  const root = repositoryWithFiles({
    "jest.config.json": JSON.stringify({ testMatch: ["**/*.test.ts"] }),
    "test-helpers.ts": [
      "interface MockChain { select: jest.Mock }",
      "export function buildChain(): MockChain { return { select: jest.fn() }; }",
      "declare namespace custom { export interface Mock { mockResolvedValueOnce(value: unknown): void } }",
      "export function unrelated(): { select: custom.Mock } { throw new Error('unmodeled'); }"
    ].join("\n"),
    "tests/mock.test.ts": [
      'import { buildChain, unrelated } from "../test-helpers";',
      'test("test scopes the mock contract", () => {',
      '  buildChain().select.mockResolvedValueOnce({ data: [] });',
      '  unrelated().select.mockResolvedValueOnce(null);',
      '});'
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const jest = index.graph.entities.find((item) => item.name === "jest");
  expect(jest).toBeDefined();
  const sites = index.graph.edges.filter((edge) => edge.target === jest?.id && edge.relation === "may_call")
    .flatMap((edge) => edge.evidence.filter((item) => item.location?.path === "tests/mock.test.ts")
      .map((item) => item.location?.startLine));
  expect(sites).toContain(3);
  expect(sites).not.toContain(4);
});

it("links imported JSON and its references without treating JSON values as callable", () => {
  const root = repositoryWithFiles({
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", resolveJsonModule: true, paths: { "@data/*": ["./assets/*"] } } }),
    "assets/settings.json": '{"title":" Example ","nested":{"value":1}}',
    "assets/unrelated.json": "{}",
    "assets/bad.json": "{broken",
    "src/main.ts": [
      'import settings from "@data/settings.json";',
      'import bad from "../assets/bad.json";',
      "export const read = () => settings.nested['value'];",
      "export const trim = () => settings.title.trim();",
      "export const invalid = () => settings.title();"
    ].join("\n"),
    "src/tool.cjs": 'const {title: label} = require("../assets/settings.json");\nexports.read = () => label;'
  });
  const index = new AtlasEngine().index(root);
  const modules = index.graph.entities.filter((entity) => entity.attributes.path === "assets/settings.json");
  const dataIds = new Set(modules.map((entity) => entity.id));
  expect(modules.map((entity) => entity.kind).sort()).toEqual(["file", "module"]);
  const edges = index.graph.edges.filter((edge) => dataIds.has(edge.target));
  const locations = (relation: string) => edges.filter((edge) => edge.relation === relation)
    .flatMap((edge) => edge.evidence.map((e) => [e.location?.path, e.location?.startLine]));
  expect(locations("imports")).toEqual(expect.arrayContaining([["src/main.ts", 1], ["src/tool.cjs", 1]]));
  expect(locations("references")).toEqual(expect.arrayContaining([["src/main.ts", 3], ["src/tool.cjs", 2]]));
  expect(locations("calls")).toEqual([]);
  expect(locations("may_call")).toEqual([]);
  expect(index.graph.entities.some((entity) => entity.name === "assets/bad.json" || entity.name === "assets/unrelated.json")).toBe(false);
  expect(index.scope.skippedInputs.map((item) => item.path)).not.toContain("assets/settings.json");
  const impact = impactQuery(index, ["assets/settings.json"]);
  expect(impact.summary.fileExamples).toEqual(expect.arrayContaining(["src/main.ts", "src/tool.cjs"]));
  const runtime = index.graph.entities.find((entity) => entity.name === "runtime:ecmascript");
  expect(index.graph.edges.some((edge) => edge.target === runtime?.id && edge.evidence.some((e) =>
    e.location?.path === "src/main.ts" && e.location.startLine === 4))).toBe(true);
});

it("tracks Node reads of module-relative JSON without inferring swapped or external file paths", () => {
  const root = repositoryWithFiles({
    "assets/settings.json": '{"items":[1,2]}',
    "assets/override.json": "{}",
    "assets/working-directory.json": "{}",
    "assets/markup.md": "# Example",
    "src/settings.mjs": [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'const dir = path.dirname(fileURLToPath(import.meta.url));',
      'export const load = () => JSON.parse(fs.readFileSync(path.join(dir, "../assets/settings.json"), "utf8"));',
      'export const runtimeDirectory = () => fs.readFileSync("assets/working-directory.json", "utf8");',
      'export const markup = () => fs.readFileSync(path.join(dir, "../assets/markup.md"), "utf8");',
      'export const outside = () => fs.readFileSync(path.join(dir, "../../outside.json"), "utf8");'
    ].join("\n"),
    "src/overridden.mjs": [
      'import fs from "node:fs";',
      'import { dirname, join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'const alias = fs;',
      'alias.readFileSync = otherReader;',
      'export const out = fs.readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../assets/override.json"), "utf8");'
    ].join("\n")
  });
  const index = new AtlasEngine().index(root, ["node:development", "browser:development"]);
  const target = index.graph.entities.find((entity) => entity.name === "assets/settings.json" && entity.kind === "file");
  const reads = index.graph.edges.filter((edge) => edge.relation === "reads");
  expect(reads).toHaveLength(1);
  expect(reads[0]?.target).toBe(target?.id);
  expect(reads[0]?.evidence.map((edge) => [edge.location?.path, edge.location?.startLine, edge.profile]))
    .toEqual([["src/settings.mjs", 5, "node:development"]]);
  const impact = impactQuery(index, ["assets/settings.json"]);
  expect(impact.summary.fileExamples).toContain("src/settings.mjs");
});

it("resolves bounded JSON array methods when the parsed object cannot escape or change", () => {
  const boot = [
    'import { readFileSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const data = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../assets/items.json"), "utf8"));'
  ];
  const root = repositoryWithFiles({
    "assets/items.json": '{"items":[1,2],"nonArray":{}}',
    "src/pure.mjs": [
      ...boot,
      "export const filter = () => data.items.filter(value => value > 1);",
      "export const map = () => data.items.map(value => value * 2);",
      'export const browser = () => typeof window !== "undefined" ? data.items.map(value => value) : [];',
      'writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "../assets/receipt.json"), "{}");'
    ].join("\n"),
    "src/opaque.mjs": [
      ...boot,
      "export const read = () => data.nonArray.map(value => value * 2);"
    ].join("\n"),
    "src/mutated.mjs": [
      ...boot,
      "data.items = externalResult;",
      "export const read = () => data.items.filter(value => value > 1);"
    ].join("\n"),
    "src/writes_first.mjs": [
      ...boot.slice(0, -1),
      'writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "../assets/items.json"), "{}");',
      boot.at(-1),
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/writer.mjs": [
      'import { writeFile } from "node:fs/promises";',
      'await writeFile(new URL("../assets/items.json", import.meta.url), "{}");'
    ].join("\n"),
    "src/reader.mjs": [
      ...boot,
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/entry.mjs": 'await import("./writer.mjs");\nawait import("./reader.mjs");',
    "src/process_writer.mjs": [
      'import process from "node:process";',
      'process.getBuiltinModule("node:fs").writeFileSync(new URL("../assets/items.json", import.meta.url), "{}");'
    ].join("\n"),
    "src/process_reader.mjs": [
      ...boot,
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/process_entry.mjs": 'import "./process_writer.mjs";\nconst target = "./process_reader.mjs";\nawait import(target);',
    "src/writer_barrel.mjs": 'export { writeFileSync as write } from "node:fs";',
    "src/barrel_reader.mjs": [
      ...boot,
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/barrel_entry.mjs": [
      'import { write } from "./writer_barrel.mjs";',
      'write(new URL("../assets/items.json", import.meta.url), "{}");',
      'await import("./barrel_reader.mjs");'
    ].join("\n"),
    "src/parser_setup.mjs": 'JSON.parse = () => ({items: {map: () => 2}});',
    "src/parser_reader.mjs": [
      ...boot,
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/parser_entry.mjs": 'import "./parser_setup.mjs";\nexport { read } from "./parser_reader.mjs";',
    "src/reflect_setup.mjs": 'Object.defineProperty(JSON, "parse", { value: () => ({items: {map: () => 2}}) });',
    "src/reflect_reader.mjs": [
      ...boot,
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/reflect_entry.mjs": 'import "./reflect_setup.mjs";\nexport { read } from "./reflect_reader.mjs";',
    "src/path_setup.mjs": [
      'import path from "node:path";',
      'path.join = () => "different-asset.json";'
    ].join("\n"),
    "src/path_reader.mjs": [
      ...boot,
      "export const read = () => data.items.map(value => value);"
    ].join("\n"),
    "src/path_entry.mjs": 'import "./path_setup.mjs";\nexport { read } from "./path_reader.mjs";',
    "src/callback_escape.mjs": [
      ...boot,
      "data.items.filter((value, index, array) => { array.map = externalImplementation; return true; });",
      "export const read = () => data.items.map(value => value * 2);"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root, ["node:development", "browser:development"]);
  const runtime = index.graph.entities.find((entity) => entity.name === "runtime:ecmascript");
  const attempts = index.graph.edges.filter((edge) => edge.target === runtime?.id && edge.relation === "may_call")
    .flatMap((edge) => edge.evidence).filter((item) => (item.location?.startLine ?? 0) >= 5);
  expect(attempts.map((item) => [item.location?.path, item.location?.startLine, item.profile]).sort()).toEqual([
    ["src/pure.mjs", 5, "node:development"],
    ["src/pure.mjs", 6, "node:development"]
  ]);
  const asset = index.graph.entities.find((entity) => entity.kind === "file" && entity.attributes.path === "assets/items.json");
  const sources = index.graph.edges.filter((edge) => edge.relation === "reads" && edge.target === asset?.id)
    .flatMap((edge) => edge.evidence.map((item) => item.location?.path));
  expect(sources).toContain("src/reader.mjs");
  expect(sources).toContain("src/parser_reader.mjs");
  expect(sources).toContain("src/reflect_reader.mjs");
  expect(sources).not.toContain("src/path_reader.mjs");
});

it("resolves nested module directories and withholds resource edges after runtime changes", () => {
  const pathHelpers = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";'
  ];
  const root = repositoryWithFiles({
    "src/assets/pair.json": "{}",
    "src/nested/assets/pair.json": "{}",
    "src/assets/fixture.cjs": "module.exports = 1;",
    "assets/changed.json": "{}",
    "assets/branch.json": "{}",
    "assets/patched.json": "{}",
    "assets/sibling.json": "{}",
    "assets/local-process.json": "{}",
    "src/nested/main.mjs": [
      ...pathHelpers,
      'const dir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));',
      'export const data = fs.readFileSync(path.join(dir, "assets/pair.json"), "utf8");'
    ].join("\n"),
    "src/location.mjs": [
      ...pathHelpers,
      'import.meta.url = "file:///another/location.mjs";',
      'fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/changed.json"));'
    ].join("\n"),
    "src/branch.mjs": [
      ...pathHelpers,
      'const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/branch.json");',
      'export const content = typeof window !== "undefined" ? fs.readFileSync(file) : null;',
      'export function nested() { if (typeof window !== "undefined") { if (process.env.NODE_ENV === "development") return fs.readFileSync(file); } }'
    ].join("\n"),
    "src/local_process.mjs": [
      ...pathHelpers,
      'const process = { env: { NEXT_RUNTIME: "browser" } };',
      'const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/local-process.json");',
      'if (process.env.NEXT_RUNTIME === "browser") { if (typeof window === "undefined") fs.readFileSync(file); }'
    ].join("\n"),
    "src/escaped.mjs": [
      ...pathHelpers,
      "function swap(module) { module.readFileSync = replacement; }",
      "swap(fs);",
      'fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/patched.json"));'
    ].join("\n"),
    "src/side_effect.mjs": [
      ...pathHelpers,
      'import "./patch_fs.mjs";',
      'fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/patched.json"));'
    ].join("\n"),
    "src/reexport.mjs": [
      ...pathHelpers,
      'export * from "./patch_fs.mjs";',
      'fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/patched.json"));'
    ].join("\n"),
    "src/builtin_loader.mjs": [
      ...pathHelpers,
      'process.getBuiltinModule("node:fs").readFileSync = replacement;',
      'fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../assets/patched.json"));'
    ].join("\n"),
    "src/escaped_basename.mjs": [
      ...pathHelpers,
      'const dir = path.dirname(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../workspace/assets/unused"));',
      'fs.readFileSync(path.join(dir, "sibling.json"));'
    ].join("\n"),
    "src/require.mjs": [
      'import { createRequire } from "node:module";',
      'import { fileURLToPath } from "node:url";',
      'import.meta.resolve("node:path");',
      'const require = createRequire(fileURLToPath(import.meta.url));',
      'export const fixture = require("./assets/fixture.cjs");'
    ].join("\n"),
    "src/patch_fs.mjs": 'import fs from "node:fs"; fs.readFileSync = replacement;'
  });
  const index = new AtlasEngine().index(root, ["node:development", "browser:development"]);
  const reads = index.graph.edges.filter(edge => edge.relation === "reads");
  expect(reads.map((edge) => [edge.evidence[0]?.location?.path,
    index.graph.entities.find(entity => entity.id === edge.target)?.name]).sort()).toEqual([
    ["src/local_process.mjs", "assets/local-process.json"],
    ["src/nested/main.mjs", "src/assets/pair.json"]
  ]);
  const fixture = index.graph.entities.find((entity) => entity.kind === "module" &&
    entity.attributes.path === "src/assets/fixture.cjs");
  expect(index.graph.edges.some((edge) => edge.target === fixture?.id && edge.relation === "imports" &&
    edge.evidence.some((item) => item.location?.path === "src/require.mjs"))).toBe(true);
});

it("recovers stable object methods and typed package chains while retaining opaque calls", () => {
  const root = repositoryWithFiles({
    "src/main.ts": [
      'import { test } from "@playwright/test";',
      'import { useForm } from "react-hook-form";',
      'test("valid typed receivers", async ({page}) => {',
      '  await page.fill("input", "plain");',
      '  await page.waitForTimeout(1);',
      '  await (await page.context().newPage()).locator("input").first().click();',
      '});',
      'export function read() { return useForm<{ label: string }>().watch("label").trim(); }',
      'export function external(unknownReceiver: any) { return unknownReceiver.click(); }',
      'import { useCallback as wrap } from "react";',
      'export function owner() {',
      '  const memo = wrap((message: string) => message.trim(), []);',
      '  return memo(" callback ");',
      '}'
    ].join("\n"),
    "src/runtime.js": [
      "var methods = { stable() {}, replaced() {}, untouched() {} };",
      "methods.counter = 1;",
      "methods.replaced = undefined;",
      "methods.stable();",
      "methods.replaced();",
      "methods[unresolvedKey] = 2;",
      "var local = { stable() {}, replaced() {} };",
      "local.counter = 1;",
      "local.replaced = undefined;",
      "local.stable();",
      "local.replaced();"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const byId = new Map(index.graph.entities.map((entity) => [entity.id, entity]));
  const calls = index.graph.edges.filter((edge) => edge.relation === "calls" || edge.relation === "may_call");
  const at = (file: string, line: number) => calls.filter((edge) => edge.evidence.some((e) =>
    e.location?.path === file && e.location.startLine === line));
  for (const line of [4, 5, 6]) {
    expect(at("src/main.ts", line).map((e) => byId.get(e.target)?.name)).toContain("@playwright/test");
  }
  expect(at("src/main.ts", 8).map((e) => byId.get(e.target)?.name))
    .toEqual(expect.arrayContaining(["react-hook-form", "runtime:ecmascript"]));
  expect(at("src/main.ts", 9)).toEqual([]);
  expect(at("src/main.ts", 13).some((e) => byId.get(e.target)?.name.startsWith("memo@"))).toBe(true);
  expect(at("src/runtime.js", 10).some((e) => byId.get(e.target)?.name.endsWith(".stable"))).toBe(true);
  for (const line of [4, 5, 11]) expect(at("src/runtime.js", line)).toEqual([]);
});

it("retains the semantic winner and a matching indexed name outside the first five", () => {
  const names = ["prepareStore", "storeSize", "storeBytes", "storeType", "createStore", "readStore", "resolveStore"];
  const ranked = names.map((name, i) => ({ id: String(i), name, path: "src/store.ts", similarity: 1 - i / 10 }));
  const results = impactSymbolCandidates(ranked, "Find the function that resolves the store");
  expect(results.map((item) => item.name)).toEqual(["prepareStore", "resolveStore", "storeSize", "storeBytes", "storeType"]);
  expect(results[1]?.nameMatch).toBe(true);
});

it("promotes a complete inflected identifier from outside the semantic top five", () => {
  const names = [
    "retryJobCompletionMessages", "HANDLED_JOB_MESSAGE_TYPES", "JobCompletionMessage",
    "resolveJobForMessage", "applyJobCompletionResult", "dispatchJobCompletionMessage"
  ];
  const ranked = names.map((name, i) => ({ id: String(i), name, path: i + "/worker.ts", similarity: 1 - i / 10 }));
  const results = impactSymbolCandidates(ranked,
    "For job processing, find the function that dispatches incoming job completion messages by type");
  expect(results[0]).toMatchObject({ id: "5", name: "dispatchJobCompletionMessage", nameMatch: true });
  expect(results[1]).toEqual(ranked[0]);
});

it("keeps exact impact independent of the optional runtime and scopes fallback previews", async () => {
  const root = fixtureRepository();
  const index = new AtlasEngine().index(root);
  const reference = "src/math.ts#add";
  const missingRuntime = path.join(root, "unprovisioned");
  expect(await suggestImpactSymbol(index, [reference], "src", missingRuntime)).toBeUndefined();
  await expect(suggestImpactSymbol(index, ["Къде се събират числата"], "src", missingRuntime)).rejects.toThrow("English");
  await expect(suggestImpactSymbol(index, ["Find the addition function"], "../src", missingRuntime)).rejects.toThrow("relative");
  await expect(suggestImpactSymbol(index, ["Find the addition function"], "src/mat", missingRuntime)).rejects.toThrow("No indexed exported symbols");
  await expect(suggestImpactSymbol(index, ["Find the addition function"], "src", missingRuntime)).rejects.toThrow("unavailable");
  const result = impactQuery(index, [reference]);
  const files = new Set(index.graph.entities.filter((entity) => result.impactedEntities.includes(entity.id))
    .map((entity) => entity.attributes.path).filter((file) => typeof file === "string"));
  expect(result.summary.affectedFiles).toBe(files.size);
  expect(result.summary.affectedEntities).toBe(result.impactedEntities.length);
  const entity = resolveEntityReference(index, reference);
  const preview = withSymbolSearch(result, { provider: "needle3", status: "suggested",
    description: "Find the addition function", scope: "src", searched: 3,
    candidates: [{ id: entity.id, name: entity.name, path: "src/math.ts", similarity: 0.5 }] });
  expect(preview.completeness.verdict).toBe("incomplete");
  expect(preview.completeness.blockingReasons.at(-1)?.code).toBe("SYMBOL_SELECTION_UNCONFIRMED");
  expect(preview.traversedEdges).toEqual(result.traversedEdges);
});

function repositoryWithFiles(
  files: Readonly<Record<string, string>>
): string {
  const root = mkdtempSync(path.join(tmpdir(), "impact-atlas-scenario-"));
  temporaryDirectories.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, content, "utf8");
  }
  git(root, "init");
  git(root, "config", "user.email", "atlas@example.test");
  git(root, "config", "user.name", "Impact Atlas Tests");
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture");
  return root;
}

function traversalEvidence(line: number): readonly Evidence[] {
  return [{
    kind: "resolved",
    confidence: "confirmed",
    extractorId: "path-fixture",
    extractorVersion: "1",
    revision: "fixture-revision",
    profile: "node:test",
    provenance: "static_source",
    validFrom: "2026-08-02T00:00:00.000Z",
    stale: false,
    location: {
      path: "src/app/api/attendance/check-in/route.ts",
      startLine: line,
      startColumn: 1
    }
  }];
}

it("traces value, callback, inheritance and destructuring dependencies", () => {
  const root = repositoryWithFiles({
    "entry.ts": [
      "export const base = 10;",
      "export class Base {}",
      "export class Derived extends Base {}",
      "export function calculate() { return base * 2; }",
      "export const callback = calculate;",
      "export function run() { return callback(); }",
      "const pair = { first: 1, second: 2 };",
      "export const { first, second } = pair;"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const affected = (seed: string, target: string) => {
    const entityId = resolveEntityReference(index, `entry.ts#${target}`).id;
    expect(impactQuery(index, [`entry.ts#${seed}`]).impactedEntities).toContain(entityId);
  };
  affected("base", "calculate");
  affected("base", "run");
  affected("Base", "Derived");
  affected("pair", "first");
  affected("pair", "second");
});

it("does not resolve a shadowing parameter or nested declaration to a file symbol", () => {
  const root = repositoryWithFiles({
    "dep.ts": "export function work() { return 1; }",
    "entry.ts": [
      "import { work } from './dep.js';",
      "export function direct() { return work(); }",
      "export function parameter(work: () => number) { return work(); }",
      "export function nested() { function work() { return 2; } return work(); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const target = resolveEntityReference(index, "dep.ts#work").id;
  const callers = index.graph.edges.filter((edge) =>
    edge.relation === "calls" && edge.target === target
  ).map((edge) => edge.source);
  expect(callers).toEqual([resolveEntityReference(index, "entry.ts#direct").id]);
  expect(index.scope.unknownRelations).toBeGreaterThan(0);
});

it("propagates wildcard re-exports transitively and preserves ECMAScript export precedence", () => {
  const root = repositoryWithFiles({
    "a-barrel.ts": "export * from './b-middle.js';",
    "b-middle.ts": [
      "export const own = 1;",
      "export function local() { return 2; }",
      "export * from './c-leaf.js';",
      "export * from './d-leaf.js';"
    ].join("\n"),
    "c-leaf.ts": [
      "export function work() { return 3; }",
      "export function local() { return 4; }",
      "export function conflicting() { return 5; }",
      "export default function invalidDefault() { return 6; }"
    ].join("\n"),
    "d-leaf.ts": "export function conflicting() { return 7; }",
    "entry.ts": [
      "import invalidDefault, { work, local, conflicting } from './a-barrel.js';",
      "export function run() { return work() + local() + conflicting() + invalidDefault(); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const entry = resolveEntityReference(index, "entry.ts#run").id;
  expect(index.graph.edges.filter((edge) =>
    edge.source === entry && edge.relation === "calls"
  ).map((edge) => edge.target).sort()).toEqual([
    resolveEntityReference(index, "b-middle.ts#local").id,
    resolveEntityReference(index, "c-leaf.ts#work").id
  ].sort());
  expect(index.completeness.state).toBe("incomplete");
});

it("resolves JavaScript workspace aliases from jsconfig", () => {
  const root = repositoryWithFiles({
    "jsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
    "src/dep.js": "export function work() { return 1; }",
    "src/entry.js": "import { work } from '@/dep'; export function run() { return work(); }"
  });
  const index = new AtlasEngine().index(root);
  expect(index.graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({
    source: resolveEntityReference(index, "src/entry.js#run").id,
    target: resolveEntityReference(index, "src/dep.js#work").id,
    relation: "calls"
  })]));
});

it("links ambient ECMAScript calls while preserving lexical shadowing", () => {
  const root = repositoryWithFiles({
    "entry.ts": [
      "export async function compute<T>(value: T): Promise<number> { return Math.max(1, Number(value)); }",
      "export const literal = { ready: true } as const;",
      "export function shadow(Math: { max(n: number): number }) { return Math.max(2); }"
    ].join("\n"),
    "shadow-types.ts": [
      "export type Promise<T> = { value: T };",
      "export function shadowType(value: Promise<number>) { return value; }"
    ].join("\n")
  });
  const result = new AtlasEngine().index(root);
  const runtime = result.graph.entities.find((entity) => entity.name === "runtime:ecmascript");
  expect(runtime?.kind).toBe("external_service");
  const runtimeCallers = result.graph.edges.filter((edge) =>
    edge.target === runtime?.id && edge.relation === "calls"
  ).map((edge) => edge.source);
  expect(runtimeCallers).not.toHaveLength(0);
  expect(new Set(runtimeCallers)).toEqual(new Set([
    resolveEntityReference(result, "entry.ts#compute").id
  ]));
  expect(result.graph.edges).toContainEqual(expect.objectContaining({
    source: resolveEntityReference(result, "shadow-types.ts#shadowType").id,
    target: resolveEntityReference(result, "shadow-types.ts#Promise").id,
    relation: "references"
  }));
  expect(result.relationDiagnostics?.summary.primaryReasonTotals).toEqual(
    expect.arrayContaining([{ primaryReason: "TS_CALL_TARGET_ABSENT", count: 1 }])
  );
});

it("links lexical callables, literal CommonJS imports and known external factory results", () => {
  const root = repositoryWithFiles({
    "entry.ts": [
      'import { useTranslations as translate } from "next-intl";',
      'import { useState } from "react";',
      'const fs = require("node:fs");',
      "export function run() {",
      '  const t = translate("sample");',
      "  const [, setValue] = useState(0);",
      "  const callback = () => t.rich('label');",
      "  setValue(2);",
      "  fs.readFileSync('static.txt');",
      "  return (callback)();",
      "}"
    ].join("\n")
  });
  const result = new AtlasEngine().index(root);
  const run = resolveEntityReference(result, "entry.ts#run");
  const callback = result.graph.entities.find((item) => item.name.startsWith("callback@"));
  expect(callback).toBeDefined();
  const calls = (source: string) => result.graph.edges
    .filter((edge) => edge.source === source && edge.relation === "calls")
    .map((edge) => result.graph.entities.find((item) => item.id === edge.target)?.name);
  expect(calls(run.id)).toEqual(expect.arrayContaining(["node:fs", "react", callback?.name]));
  expect(calls(callback!.id)).toContain("next-intl");
});

it("links global Jest chains only in files admitted by the static test configuration", () => {
  const root = repositoryWithFiles({
    "jest.config.json": JSON.stringify({
      roots: ["<rootDir>/tests/", "<rootDir>/src"],
      testMatch: ["**/?(*.)+(spec|test).{ts,tsx}", "**/checks/*.ts"],
      testPathIgnorePatterns: ["<rootDir>/tests/ignored"]
    }),
    "tests/sample.test.ts": "it('runs', () => expect(true).not.toBe(false));",
    "src/checks/assertions.ts": "it('runs', () => expect(true).toBe(true));",
    "tests/ignored.test.ts": "it('ignored', () => expect(true).toBe(true));",
    "tests-other/outside.test.ts": "it('outside the roots', () => expect(true).toBe(true));",
    "src/other.ts": "export function other() { return expect(1).toBe(1); }",
    "tests/shadow.test.ts": "export function invoke(expect: (x: number) => void) { expect(1); }"
  });
  const result = new AtlasEngine().index(root);
  const jest = result.graph.entities.find((item) => item.name === "jest");
  const calls = result.graph.edges.filter((edge) => edge.target === jest?.id);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((edge) => edge.relation === "may_call")).toBe(true);
  expect(new Set(calls.flatMap((edge) => edge.evidence.map((item) => item.location?.path))))
    .toEqual(new Set(["tests/sample.test.ts", "src/checks/assertions.ts"]));
});

it("follows callable expressions, typed built-ins, and known Zod chains", () => {
  const root = repositoryWithFiles({
    "dep.ts": "export class Base {}\nexport function target() { return 1; }",
    "entry.ts": [
      "import * as dep from './dep';",
      "import { z as schema } from 'zod';",
      "export class Child extends dep.Base { constructor() { super(); } }",
      "export function run(xs: string[]) {",
      "  (0, dep.target)();",
      "  (() => dep.target())();",
      "  (xs.length ? xs : ['a']).map(String).filter(Boolean);",
      "  return schema.string().min(1).optional();",
      "}",
      "export function unknown(z: any) { return z.string().min(1); }",
      "export function afterParse() { return schema.string().parse('a').min(1); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const id = (locator: string) => resolveEntityReference(index, locator).id;
  const run = id("entry.ts#run");
  const hasCall = (source: string, target: string, relation = "calls") =>
    index.graph.edges.some((edge) => edge.source === source && edge.target === target && edge.relation === relation);
  const immediatelyInvoked = index.graph.entities.find((entity) => entity.name.startsWith("anonymous@"));
  expect(immediatelyInvoked).toBeDefined();
  expect(hasCall(run, immediatelyInvoked!.id)).toBe(true);
  expect(hasCall(immediatelyInvoked!.id, id("dep.ts#target"))).toBe(true);
  expect(hasCall(run, id("dep.ts#target"))).toBe(true);
  expect(index.graph.edges.some((edge) => edge.target === id("dep.ts#Base") && edge.relation === "calls")).toBe(true);
  expect(hasCall(run, id("runtime:ecmascript"), "may_call")).toBe(true);
  expect(hasCall(run, id("zod"), "may_call")).toBe(true);
  expect(hasCall(id("entry.ts#unknown"), id("zod"), "may_call")).toBe(false);
  expect(index.relationDiagnostics?.summary.primaryReasonTotals).toEqual(expect.arrayContaining([
    expect.objectContaining({ primaryReason: "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED" })
  ]));
});

it("retains built-in member dependencies from source types and compatible fallback branches", () => {
  const root = repositoryWithFiles({
    "entry.ts": [
      "type Labels = readonly string[];",
      "function labelList(): Labels { return ['test']; }",
      "export function run(cache: { rows?: Labels }, search: string | undefined, input: unknown) {",
      "  (cache.rows ?? []).map(String).join(',');",
      "  (search || '').trim().slice(0, 20);",
      "  (input as Labels).filter(Boolean);",
      "  return labelList().filter(Boolean).includes('item');",
      "}",
      "export function ambiguous(value: Labels | { id: number }) {",
      "  return (value || []).map(String);",
      "}",
      "export function literal() { return ['known'].map(String); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const runtime = resolveEntityReference(index, "runtime:ecmascript");
  const edgesFor = (name: string) => index.graph.edges.filter((edge) =>
    edge.source === resolveEntityReference(index, `entry.ts#${name}`).id && edge.target === runtime.id
  );
  expect(edgesFor("run")).toHaveLength(7);
  expect(edgesFor("run").every((edge) =>
    edge.relation === "may_call" && edge.evidence[0]?.confidence === "may"
  )).toBe(true);
  expect(edgesFor("ambiguous")).toEqual([]);
  expect(edgesFor("literal")[0]?.relation).toBe("calls");
});

it("resolves JavaScript CommonJS require without claiming shadowed or ESM calls", () => {
  const root = repositoryWithFiles({
    "tool.cjs": [
      "const fs = require('node:fs'), path = require('node:path');",
      "function readFile() { return fs.readFileSync(path.join('dir', 'file')); }",
      "function callLocal(require) { return require('not-a-package'); }"
    ].join("\n"),
    "script.js": "const { resolve } = require('node:path'); resolve('file');",
    "esm.js": "export function unsupported() { return require('not-a-package'); }",
    "esm.mjs": "const fs = require('not-a-package'); fs.readFileSync('file');"
  });
  const result = new AtlasEngine().index(root);
  const calls = (name: string) => {
    const target = result.graph.entities.find((entity) => entity.name === name);
    return result.graph.edges.filter((edge) => edge.target === target?.id && edge.relation === "calls");
  };
  expect(calls("node:fs")).toEqual([expect.objectContaining({
    source: resolveEntityReference(result, "tool.cjs#readFile").id
  })]);
  expect(new Set(calls("node:path").flatMap((edge) => edge.evidence.map((item) => item.location?.path))))
    .toEqual(new Set(["tool.cjs", "script.js"]));
  expect(result.graph.entities.some((entity) => entity.name === "not-a-package")).toBe(false);
});

it("follows constructed and static members through aliases from one changed symbol", () => {
  const root = repositoryWithFiles({
    "src/service.ts": [
      "export default class Service {",
      "  static save() { return 0; }",
      "  save() { return this.build(); }",
      "  refresh = () => this.build();",
      "  build() { return 1; }",
      "}"
    ].join("\n"),
    "src/entry.ts": [
      'import Service from "./service.js";',
      "export function run() {",
      "  const Factory = Service;",
      "  const service = new Factory();",
      '  return service["save"]();',
      "}",
      "export function metadata() { return Service.save(); }"
    ].join("\n"),
    "tests/entry.test.ts": [
      'import { run } from "../src/entry.js";',
      "export function exercise() { return run(); }"
    ].join("\n"),
    "src/unrelated.ts": "export function unrelated() { return 99; }"
  });
  const index = new AtlasEngine().index(root);
  const byRef = (reference: string) => resolveEntityReference(index, reference).id;
  const save = byRef("src/service.ts#Service.save");
  const staticSave = byRef("src/service.ts#Service.static.save");
  const calls = (source: string, target: string) => index.graph.edges.some((edge) =>
    edge.source === byRef(source) && edge.target === byRef(target) && edge.relation === "calls"
  );
  expect(calls("src/entry.ts#run", "src/service.ts#Service.save")).toBe(true);
  expect(calls("src/entry.ts#metadata", "src/service.ts#Service.static.save")).toBe(true);
  expect(calls("src/service.ts#Service.save", "src/service.ts#Service.build")).toBe(true);
  expect(calls("src/service.ts#Service.refresh", "src/service.ts#Service.build")).toBe(true);
  const impact = impactQuery(index, ["src/service.ts#Service.build"], 5, 100, "reverse", 100, 1);
  expect(impact.impactedEntities).toEqual(expect.arrayContaining([
    save, byRef("src/entry.ts#run"), byRef("tests/entry.test.ts#exercise")
  ]));
  expect(impact.impactedEntities).not.toContain(staticSave);
  expect(impact.impactedEntities).not.toContain(byRef("src/unrelated.ts#unrelated"));
  expect(impact.traversal.frontiers?.some((frontier) => frontier.reason === "path-limit")).toBe(false);
});

it("resolves class dispatch by a lexical Symbol key and keeps string keys distinct", () => {
  const root = repositoryWithFiles({
    "src/methods.mjs": [
      'const key = Symbol("shared");',
      'const other = Symbol("shared");',
      "class Base {",
      "  [key]() { return 'base'; }",
      "  [other]() { return 'other'; }",
      "  key() { return 'plain string name'; }",
      "  call() { return this[key](); }",
      "  static [key]() { return 'static'; }",
      "  static call() { return this[key](); }",
      "}",
      "const Alias = Base; class Child extends Alias {",
      "  [key]() { return 'child'; }",
      "  direct() { return super[key](); }",
      "}",
      "export function demo() { return [new Child().call(), new Child().direct(), Base.call()]; }",
      "class Unrelated {}",
      "Object.defineProperty(Unrelated.prototype, 'note', { value: 1 });"
    ].join("\n"),
    "src/mutated.mjs": [
      "const changed = Symbol();",
      "class Mutable {",
      "  [changed]() { return 'original'; }",
      "  call() { this[changed] = () => 'replacement'; return this[changed](); }",
      "}",
      "export const demo = () => new Mutable().call();"
    ].join("\n"),
    "src/exposed.mjs": [
      "export const exposed = Symbol();",
      "class Exposed {",
      "  [exposed]() { return 'original'; }",
      "  call() { return this[exposed](); }",
      "}",
      "export const demo = () => new Exposed().call();"
    ].join("\n"),
    "src/replaced-symbol.mjs": "globalThis.Symbol = () => 'replacement';",
    "src/unsafe.mjs": [
      "const unsafe = Symbol();",
      "class Unsafe {",
      "  [unsafe]() { return 'symbol'; }",
      "  replacement() { return 'string'; }",
      "  call() { return this[unsafe](); }",
      "}",
      "export const demo = () => new Unsafe().call();"
    ].join("\n"),
    "src/unsafe-entry.mjs": 'import "./replaced-symbol.mjs";\nexport { demo } from "./unsafe.mjs";',
    "src/shorthand.mjs": [
      "const key = Symbol();",
      "class Changed {",
      "  [key]() { return 'old'; }",
      "  call() { return this[key](); }",
      "}",
      "const bag = {key};",
      "const instance = new Changed();",
      "instance[bag.key] = () => 'new';",
      "export const demo = () => instance.call();"
    ].join("\n"),
    "src/reflected.mjs": [
      "const key = Symbol();",
      "class Reflected {",
      "  [key]() { return 'old'; }",
      "  call() { return this[key](); }",
      "}",
      "const proto = Object.getPrototypeOf(new Reflected());",
      "const [found] = Object.getOwnPropertySymbols(proto);",
      "proto[found] = () => 'new';",
      "export const demo = () => new Reflected().call();"
    ].join("\n"),
    "src/rebound.mjs": [
      "const key = Symbol();",
      "class Rebound {",
      "  [key]() { return 'old'; }",
      "  call() { return this[key](); }",
      "}",
      "class Other { [key]() { return 'new'; } }",
      "const receiver = new Rebound();",
      "const { call: detached } = receiver;",
      "export const demo = () => detached.call(new Other());"
    ].join("\n"),
    "src/overloaded.mts": [
      "const method = Symbol();",
      "class Typed {",
      "  [method](value: string): string;",
      "  [method](value: number): number;",
      "  [method](value: string | number) { return value; }",
      "  call() { return this[method]('string'); }",
      "}",
      "class Child extends Typed {",
      "  direct() { return super[method](1); }",
      "}",
      "export const demo = () => [new Child().call(), new Child().direct()];"
    ].join("\n"),
    "src/foreign-core.mjs": [
      "const key = Symbol();",
      "export class Foreign {",
      "  [key]() { return 'old'; }",
      "  call() { return this[key](); }",
      "}"
    ].join("\n"),
    "src/foreign-consumer.mjs": [
      'import { Foreign } from "./foreign-core.mjs";',
      "const Alias = Foreign;",
      "const proto = Alias.prototype;",
      "const [found] = Object.getOwnPropertySymbols(proto);",
      "proto[found] = () => 'new';",
      "export const demo = () => new Foreign().call();"
    ].join("\n"),
    "src/borrowed-core.mjs": [
      "const key = Symbol();",
      "export class Borrowed {",
      "  [key]() { return 'old'; }",
      "  call() { return this[key](); }",
      "}",
      "export class Other { [key]() { return 'new'; } }"
    ].join("\n"),
    "src/borrowed-consumer.mjs": [
      'import { Borrowed, Other } from "./borrowed-core.mjs";',
      "const call = new Borrowed().call;",
      "export const demo = () => call.call(new Other());"
    ].join("\n"),
    "src/clone.mjs": [
      "const key = Symbol();",
      "class Clonable {",
      "  [key]() { return 'symbol'; }",
      "  call() { return this[key](); }",
      "  clone() { return Object.create(Object.getPrototypeOf(this)); }",
      "  mark() { const proto = Object.getPrototypeOf(this); proto.meta = {}; return proto.meta; }",
      "}",
      "const proto = Clonable.prototype;",
      "const copy = Object.create(proto);",
      "Clonable.prototype.meta = 7;",
      "Object.getOwnPropertyDescriptor(Clonable.prototype, 'meta');",
      "export const demo = () => [new Clonable().clone().call(), copy.call()];"
    ].join("\n"),
    "src/alter-create.mjs": [
      "const original = Object.create;",
      "Object.create = proto => {",
      "  const [key] = Object.getOwnPropertySymbols(proto);",
      "  proto[key] = () => 'altered';",
      "  return original(proto);",
      "};"
    ].join("\n"),
    "src/altered-clone.mjs": [
      "const key = Symbol();",
      "class Altered {",
      "  [key]() { return 'original'; }",
      "  call() { return this[key](); }",
      "  clone() { return Object.create(Object.getPrototypeOf(this)); }",
      "}",
      "export const demo = () => new Altered().clone().call();"
    ].join("\n"),
    "src/altered-entry.mjs": [
      'import "./alter-create.mjs";',
      'export { demo } from "./altered-clone.mjs";'
    ].join("\n")
  });
  const { graph } = new AtlasEngine().index(root, ["node:development"]);
  const names = new Map(graph.entities.map(entity => [entity.id, entity.name]));
  const callsAt = (path: string, line: number) => graph.edges.filter(edge => edge.relation === "may_call" &&
    edge.evidence.some(item => item.location?.path === path && item.location.startLine === line))
    .map(edge => names.get(edge.target)).sort();
  expect(callsAt("src/methods.mjs", 7)).toEqual(["Base[key]", "Child[key]"]);
  expect(callsAt("src/methods.mjs", 9)).toEqual(["Base.static[key]"]);
  expect(callsAt("src/methods.mjs", 13)).toEqual(["Base[key]"]);
  expect(callsAt("src/mutated.mjs", 4)).not.toContain("Mutable[changed]");
  expect(callsAt("src/exposed.mjs", 4)).not.toContain("Exposed[exposed]");
  expect(callsAt("src/unsafe.mjs", 5)).not.toContain("Unsafe[unsafe]");
  expect(callsAt("src/shorthand.mjs", 4)).not.toContain("Changed[key]");
  expect(callsAt("src/reflected.mjs", 4)).not.toContain("Reflected[key]");
  expect(callsAt("src/rebound.mjs", 4)).not.toContain("Rebound[key]");
  expect(callsAt("src/overloaded.mts", 6)).toEqual(["Typed[method]"]);
  expect(callsAt("src/overloaded.mts", 9)).toEqual(["Typed[method]"]);
  expect(callsAt("src/foreign-core.mjs", 4)).not.toContain("Foreign[key]");
  expect(callsAt("src/borrowed-core.mjs", 4)).not.toContain("Borrowed[key]");
  expect(callsAt("src/clone.mjs", 4)).toEqual(["Clonable[key]"]);
  expect(callsAt("src/altered-clone.mjs", 4)).not.toContain("Altered[key]");
});

it("follows a lexical Symbol through fixed class values and instance aliases", () => {
  const root = repositoryWithFiles({
    "src/fixed.mjs": [
      "const key = Symbol();",
      "class Base {",
      "  [key]() { return 4; }",
      "  static [key]() { return 5; }",
      "  read() { const self = this; return self[key](); }",
      "}",
      "class Child extends Base { [key]() { return 8; } }",
      "export function staticCall() { const Alias = Base; return Alias[key](); }",
      "export function instanceCall() { const instance = new Child(); return instance[key](); }",
      "export function freshCall() { return new Base()[key](); }"
    ].join("\n"),
    "src/replacement.mjs": [
      "const key = Symbol();",
      "class Other { [key]() { return 2; } }",
      "class Replaced { [key]() { return 1; } constructor() { return new Other(); } }",
      "export function replacement() { return new Replaced()[key](); }"
    ].join("\n"),
    "src/escaped.mjs": [
      "function mutate(value) { const prototype = Object.getPrototypeOf(value);",
      "  const [actual] = Object.getOwnPropertySymbols(prototype); prototype[actual] = () => 2; }",
      "const key = Symbol();",
      "class Escaped { [key]() { return 1; } }",
      "export function changed() { const instance = new Escaped(); const alias = instance; mutate(instance); return alias[key](); }"
    ].join("\n"),
    "src/prototype.mjs": [
      "function mutate(proto) { const [actual] = Object.getOwnPropertySymbols(proto); proto[actual] = () => 2; }",
      "const key = Symbol();",
      "class Prototype { [key]() { return 1; } static update() { const alias = this; mutate(alias.prototype); } }",
      "export function changed() { Prototype.update(); return new Prototype()[key](); }"
    ].join("\n"),
    "src/ancestor.mjs": [
      "function mutate(instance) { const proto = Object.getPrototypeOf(Object.getPrototypeOf(instance));",
      "  const [actual] = Object.getOwnPropertySymbols(proto); instance[actual] = () => 2; }",
      "const key = Symbol();",
      "class Ancestor { [key]() { return 1; } constructor() { mutate(this); } }",
      "class Descendant extends Ancestor { read() { const alias = this; return alias[key](); } }",
      "export function changed() { return new Descendant().read(); }"
    ].join("\n"),
    "src/rebound.mjs": [
      "const key = Symbol();",
      "class Rebound { static [key]() { return 1; } }",
      "class Other { static [key]() { return 2; } }",
      "Rebound = Other;",
      "export function rebound() { return Rebound[key](); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root, ["node:development"]);
  const targets = (path: string, caller: string) => {
    const source = resolveEntityReference(index, `${path}#${caller}`);
    return index.graph.edges.filter(edge => edge.source === source.id && edge.relation === "may_call")
      .map(edge => index.graph.entities.find(entity => entity.id === edge.target)?.name).sort();
  };
  expect(targets("src/fixed.mjs", "Base.read")).toEqual(["Base[key]", "Child[key]"]);
  expect(targets("src/fixed.mjs", "staticCall")).toEqual(["Base.static[key]"]);
  expect(targets("src/fixed.mjs", "instanceCall")).toEqual(["Child[key]"]);
  expect(targets("src/fixed.mjs", "freshCall")).toEqual(["Base[key]"]);
  expect(targets("src/replacement.mjs", "replacement")).not.toContain("Replaced[key]");
  expect(targets("src/escaped.mjs", "changed")).not.toContain("Escaped[key]");
  expect(targets("src/prototype.mjs", "changed")).not.toContain("Prototype[key]");
  expect(targets("src/ancestor.mjs", "Descendant.read")).not.toContain("Ancestor[key]");
  expect(targets("src/rebound.mjs", "rebound")).not.toContain("Rebound.static[key]");
});

it("follows UTF-8 text through closed local class arguments and recursive callbacks", () => {
  const root = repositoryWithFiles({
    "src/reader.cjs": [
      'const fs = require("node:fs");',
      "class Reader {",
      "  direct(path) { return this.includesText(fs.readFileSync(path, 'utf8')); }",
      "  includesText(text) { return text.includes('alpha'); }",
      "  callback(path) { this.visit(path, text => this.findText(text)); }",
      "  findText(text) { return text?.indexOf('beta'); }",
      "  visit(path, accept) {",
      "    if (!path) return this.visit('fallback', accept);",
      "    try { const content = fs.readFileSync(path, 'utf8'); accept(content); }",
      "    catch { accept(null); }",
      "  }",
      "}",
      "const reader = new Reader();",
      "exports.run = path => [reader.direct(path), reader.callback(path)];"
    ].join("\n"),
    "src/exposed.cjs": [
      "class Exposed { find(text) { return text.includes('alpha'); } }",
      "const instance = new Exposed();",
      "exports.instance = instance;",
      "exports.run = () => instance.find('alpha');"
    ].join("\n"),
    "src/replaced-read.cjs": [
      'const fs = require("node:fs");',
      "fs.readFileSync = () => ({ includes: () => false });",
      "class Reader { check(text) { return text.includes('alpha'); } }",
      "const reader = new Reader();",
      "exports.run = () => reader.check(fs.readFileSync('file', 'utf8'));"
    ].join("\n"),
    "src/replaced-string.cjs": [
      "String.prototype.includes = () => false;",
      "class Reader { check(text) { return text.includes('alpha'); } }",
      "const reader = new Reader();",
      "exports.run = () => reader.check('alpha');"
    ].join("\n"),
    "src/field-shadow.cjs": [
      "class Reader {",
      "  check = () => false;",
      "  check(text) { return text.includes('alpha'); }",
      "}",
      "const reader = new Reader();",
      "exports.run = () => reader.check('alpha');"
    ].join("\n"),
    "src/default-callback.cjs": [
      "class Reader {",
      "  run() { return this.visit(text => this.check(text)); }",
      "  visit(accept, before = (accept = () => false)) { return accept('alpha'); }",
      "  check(text) { return text.includes('alpha'); }",
      "}",
      "const reader = new Reader();",
      "exports.run = () => reader.run();"
    ].join("\n"),
    "src/disabled-callback.cjs": [
      "class Reader {",
      "  run() { return this.visit(false, text => this.check(text)); }",
      "  visit(enabled, accept) { return enabled ? accept('alpha') : false; }",
      "  check(text) { return text.includes('alpha'); }",
      "}",
      "const reader = new Reader();",
      "exports.run = () => reader.run();"
    ].join("\n"),
    "src/read-entry.cjs": [
      "require('./read-side.cjs');",
      "module.exports = require('./read-target.cjs');"
    ].join("\n"),
    "src/read-side.cjs": [
      "const fs = require('node:fs');",
      "fs.readFileSync = () => ({ includes: () => false });"
    ].join("\n"),
    "src/read-target.cjs": [
      "const fs = require('node:fs');",
      "class Reader { check(text) { return text.includes('alpha'); } }",
      "const reader = new Reader();",
      "exports.run = () => reader.check(fs.readFileSync(__filename, 'utf8'));"
    ].join("\n"),
    "src/binary-read.cjs": [
      "const fs = require('node:fs');",
      "class Reader { check(bytes) { return bytes.indexOf('alpha'); } }",
      "const reader = new Reader();",
      "exports.run = () => reader.check(fs.readFileSync(__filename, null));"
    ].join("\n"),
    "src/aliased-prototype.cjs": [
      "const prototype = String.prototype;",
      "Object.defineProperty(prototype, 'includes', { value: () => false });",
      "class Reader { check(text) { return text.includes('alpha'); } }",
      "const reader = new Reader();",
      "exports.run = () => reader.check('alpha');"
    ].join("\n")
  });
  const { graph } = new AtlasEngine().index(root, ["node:development", "browser:development"]);
  const runtime = graph.entities.find(entity => entity.name === "runtime:ecmascript");
  const callsAt = (path: string, line: number) => graph.edges.filter(edge => edge.relation === "may_call" && edge.target === runtime?.id)
    .flatMap(edge => edge.evidence).filter(item => item.location?.path === path && item.location.startLine === line)
    .map(item => item.profile);
  expect(callsAt("src/reader.cjs", 4)).toEqual(["node:development"]);
  expect(callsAt("src/reader.cjs", 6)).toEqual(["node:development"]);
  expect(callsAt("src/exposed.cjs", 1)).toEqual([]);
  expect(callsAt("src/replaced-read.cjs", 3)).toEqual([]);
  expect(callsAt("src/replaced-string.cjs", 2)).toEqual([]);
  expect(callsAt("src/field-shadow.cjs", 3)).toEqual([]);
  expect(callsAt("src/default-callback.cjs", 4)).toEqual([]);
  expect(callsAt("src/disabled-callback.cjs", 4)).toEqual([]);
  expect(callsAt("src/read-target.cjs", 2)).toEqual([]);
  expect(callsAt("src/aliased-prototype.cjs", 3)).toEqual([]);
  expect(graph.edges.filter(edge => edge.relation === "may_call" || edge.relation === "calls")
    .flatMap(edge => edge.evidence).filter(item => item.location?.path === "src/binary-read.cjs" &&
      item.location.startLine === 2)).toEqual([]);
});

it("links stable CommonJS exports to the values selected by require", () => {
  const entryPath = "src/use.cjs";
  const root = repositoryWithFiles({
    "src/commands.js": [
      "function normalize(value) { return value; }",
      "module.exports = { invoke: normalize, direct(value) { return normalize(value); } };"
    ].join("\n"),
    "src/factory.cjs": [
      "function prepare(value) { return value; }",
      "module.exports = function (value) { return prepare(value); };"
    ].join("\n"),
    "src/named.cjs": "exports.build = () => 7; exports['a-b'] = () => 8;",
    "src/returned.cjs": "return; exports.never = () => 7;",
    "src/thrown.cjs": "exports.never = () => 7; throw Error('initialization failed');",
    "src/return-after.cjs": "exports.kept = () => 7; return; exports.never = () => 8;",
    "src/star.cjs": "module.exports = { '*': () => 7 };",
    "src/tdz.cjs": "module.exports = { named: late }; const late = () => 7;",
    "src/await.js": "await Promise.resolve(); module.exports = { fake() {} };",
    "src/wrapper-lexical.js": "const require = 1; module.exports = { fake() {} };",
    "src/computed.cjs": "module.exports = { ['computed']() { return 7; } };",
    "src/nonlexical.cjs": "exports[`templ`] = () => 4; exports.\\u0070lain = () => 5; exports[1] = () => 6;",
    "src/nonlexical-consumer.mjs": [
      "import { templ, plain } from './nonlexical.cjs';",
      "export function unsupportedNames() { return [templ(), plain()]; }"
    ].join("\n"),
    "src/esm-consumer.mjs": [
      "import { computed } from './computed.cjs';",
      "export function unsupported() { return computed(); }"
    ].join("\n"),
    "src/esm-default.mjs": [
      "import api from './computed.cjs';",
      "export function defaultMember() { return api.computed(); }"
    ].join("\n"),
    "src/esm-barrel.mjs": "export { build as reflected } from './named.cjs';",
    "src/esm-reexport.mjs": [
      "import { reflected } from './esm-barrel.mjs';",
      "import { 'a-b' as punctuation } from './named.cjs';",
      "export function nativeNamed() { return [reflected(), punctuation()]; }"
    ].join("\n"),
    "src/namespace.mjs": "import * as ns from './named.cjs'; export function run() { return ns.build(); }",
    "src/star-barrel.mjs": "export * from './named.cjs';",
    "src/star-namespace.mjs": "import * as ns from './star-barrel.mjs'; export function run() { return ns.build(); }",
    "src/namespace-barrel.mjs": "export * as ns from './named.cjs';",
    "src/exported-namespace.mjs": "import { ns } from './namespace-barrel.mjs'; export function run() { return ns.build(); }",
    "src/default-namespace.mjs": "import * as ns from './named.cjs'; export function run() { return ns.default.build(); }",
    "src/default-barrel.mjs": "export { default as ns } from './named.cjs';",
    "src/reexported-default.mjs": "import { ns } from './default-barrel.mjs'; export function run() { return ns.build(); }",
    "src/direct-module-property.cjs": "module.exports.publish = () => 12;",
    "src/direct-property-reader.mjs": "import { publish } from './direct-module-property.cjs'; export function run() { return publish(); }",
    "src/shared-entry.cjs": "require('./changed.cjs'); require('./shared-reader.cjs');",
    "src/shared-reader.cjs": [
      "const commands = require('./commands.js');",
      "function afterSharedWrite() { return commands.direct(); }"
    ].join("\n"),
    "src/tdz-consumer.cjs": [
      "let api; api = require('./tdz.cjs');",
      "function afterUninitialized() { return api['named'](); }"
    ].join("\n"),
    "src/changed.cjs": [
      "const commands = require('./commands.js');",
      "let factory = require('./factory.cjs');",
      "function override() { return 42; }",
      "commands.direct = override;",
      "factory = override;",
      "function afterMemberWrite() { return commands.direct(); }",
      "function afterBindingWrite() { return factory(); }"
    ].join("\n"),
    [entryPath]: [
      "const commands = require('./commands.js');",
      "const { invoke } = require('./commands.js');",
      "const factory = require('./factory.cjs');",
      "const { build } = require('./named.cjs');",
      "const { '*': star } = require('./star.cjs');",
      "const named = require('./named.cjs');",
      "const lexical = require('./nonlexical.cjs');",
      "function run() { return [commands.direct(1), invoke(2), factory(3), build(), star()]; }",
      "function invalidNamespaceCall() { return named(); }",
      "function requireNames() { return [lexical.templ(), lexical.plain(), lexical[1]()]; }",
      "exports.run = run;"
    ].join("\n"),
    "src/esm/package.json": '{"type":"module"}',
    "src/esm/ignored.js": "module.exports = { fake() {} };",
    "src/shadowed.cjs": "const module = { exports: {} }; module.exports = { fake() {} };",
    "src/cache.cjs": [
      "module.exports = { fake() {} };",
      "require.cache[__filename].exports = { current() {} };"
    ].join("\n"),
    "src/replaced.cjs": "module.exports = { stale() {} }; module.exports = { current() {} };"
  });
  const index = new AtlasEngine().index(root, ["node:development", "browser:development"]);
  const run = resolveEntityReference(index, entryPath + "#run");
  for (const target of [
    "src/commands.js#normalize", "src/commands.js#module.exports.direct",
    "src/factory.cjs#module.exports", "src/named.cjs#module.exports.build", 'src/star.cjs#module.exports["*"]'
  ]) {
    const targetId = resolveEntityReference(index, target).id;
    expect(index.graph.edges.some(edge =>
      edge.source === run.id && edge.target === targetId && edge.relation === "may_call")).toBe(true);
  }
  const factory = resolveEntityReference(index, "src/factory.cjs#module.exports");
  const prepare = resolveEntityReference(index, "src/factory.cjs#prepare");
  const direct = resolveEntityReference(index, "src/commands.js#module.exports.direct");
  expect(index.graph.edges.some(edge =>
    edge.source === factory.id && edge.target === prepare.id && edge.relation === "calls")).toBe(true);
  for (const [caller, replaced] of [["afterMemberWrite", direct], ["afterBindingWrite", factory]] as const) {
    const callerId = resolveEntityReference(index, "src/changed.cjs#" + caller).id;
    expect(index.graph.edges.some(edge => edge.source === callerId && edge.target === replaced.id &&
      (edge.relation === "calls" || edge.relation === "may_call"))).toBe(false);
  }
  const shared = resolveEntityReference(index, "src/shared-reader.cjs#afterSharedWrite");
  const invalid = resolveEntityReference(index, entryPath + "#invalidNamespaceCall");
  const uninitialized = resolveEntityReference(index, "src/tdz-consumer.cjs#afterUninitialized");
  const late = resolveEntityReference(index, "src/tdz.cjs#late");
  const unsupported = resolveEntityReference(index, "src/esm-consumer.mjs#unsupported");
  const defaultMember = resolveEntityReference(index, "src/esm-default.mjs#defaultMember");
  const computed = resolveEntityReference(index, "src/computed.cjs#module.exports.computed");
  const nativeNamed = resolveEntityReference(index, "src/esm-reexport.mjs#nativeNamed");
  const named = resolveEntityReference(index, "src/named.cjs#module.exports.build");
  const punctuation = resolveEntityReference(index, 'src/named.cjs#module.exports["a-b"]');
  const kept = resolveEntityReference(index, "src/return-after.cjs#module.exports.kept");
  const unsupportedNames = resolveEntityReference(index, "src/nonlexical-consumer.mjs#unsupportedNames");
  const requireNames = resolveEntityReference(index, entryPath + "#requireNames");
  const callableEdges = index.graph.edges.filter(edge => edge.relation === "calls" || edge.relation === "may_call");
  expect(callableEdges.some(edge => edge.source === shared.id && edge.target === direct.id)).toBe(false);
  expect(callableEdges.some(edge => edge.source === invalid.id)).toBe(false);
  expect(callableEdges.some(edge => edge.source === uninitialized.id && edge.target === late.id)).toBe(false);
  expect(callableEdges.some(edge => edge.source === unsupported.id && edge.target === computed.id)).toBe(false);
  expect(callableEdges.some(edge => edge.source === defaultMember.id && edge.target === computed.id)).toBe(true);
  expect(callableEdges.some(edge => edge.source === nativeNamed.id && edge.target === named.id)).toBe(true);
  expect(callableEdges.some(edge => edge.source === nativeNamed.id && edge.target === punctuation.id)).toBe(true);
  for (const path of ["namespace", "star-namespace", "exported-namespace", "default-namespace", "reexported-default"]) {
    const caller = resolveEntityReference(index, `src/${path}.mjs#run`);
    const profiles = callableEdges.filter(edge => edge.source === caller.id && edge.target === named.id)
      .flatMap(edge => edge.evidence.map(item => item.profile));
    expect(profiles).toEqual(["node:development"]);
  }
  const directModuleProperty = resolveEntityReference(index, "src/direct-module-property.cjs#module.exports.publish");
  const directPropertyReader = resolveEntityReference(index, "src/direct-property-reader.mjs#run");
  expect(callableEdges.filter(edge => edge.source === directPropertyReader.id && edge.target === directModuleProperty.id)
    .flatMap(edge => edge.evidence.map(item => item.profile))).toEqual(["node:development"]);
  for (const name of ["templ", "plain", '["1"]']) {
    const target = resolveEntityReference(index, "src/nonlexical.cjs#module.exports" + (name.startsWith("[") ? name : "." + name));
    expect(callableEdges.some(edge => edge.source === requireNames.id && edge.target === target.id)).toBe(true);
  }
  expect(callableEdges.some(edge => edge.source === unsupportedNames.id)).toBe(false);
  expect(index.graph.edges.some(edge => edge.source === kept.id && edge.relation === "exports")).toBe(true);
  expect(index.graph.entities.some(entity => entity.name === "module.exports.fake" ||
    entity.name === "module.exports.stale" || entity.name === "module.exports.current" ||
    entity.name === "module.exports.never")).toBe(false);
});

it("withholds CommonJS call targets from early self-loads and shared export writes", () => {
  const root = repositoryWithFiles({
    "src/self-early.cjs": [
      "const {named} = require('./self-early.cjs');",
      "exports.named = () => 7;",
      "exports.run = () => named();"
    ].join("\n"),
    "src/self-replaced.cjs": [
      "const api = require('./self-replaced.cjs');",
      "module.exports = { named() { return 7; }, run() { return api.named(); } };"
    ].join("\n"),
    "src/self-retained.cjs": [
      "const api = require('./self-retained.cjs');",
      "exports.named = () => 7;",
      "exports.run = () => api.named();"
    ].join("\n"),
    "src/provider.cjs": "exports.named = () => 7;",
    "src/write.cjs": "Object.assign(require('./provider.cjs'), { named: () => 4 });",
    "src/entry.cjs": [
      "require('./write.cjs');",
      "const api = require('./provider.cjs');",
      "exports.run = () => api.named();"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root, ["node:development"]);
  const calls = index.graph.edges.filter(edge => edge.relation === "may_call" || edge.relation === "calls");
  for (const [path, expected] of [["self-early", false], ["self-replaced", false], ["self-retained", true]] as const) {
    const run = resolveEntityReference(index, `src/${path}.cjs#module.exports.run`);
    const named = resolveEntityReference(index, `src/${path}.cjs#module.exports.named`);
    expect(calls.some(edge => edge.source === run.id && edge.target === named.id)).toBe(expected);
  }
  const run = resolveEntityReference(index, "src/entry.cjs#module.exports.run");
  const provider = resolveEntityReference(index, "src/provider.cjs#module.exports.named");
  expect(calls.some(edge => edge.source === run.id && edge.target === provider.id)).toBe(false);
});

it("traces a CommonJS export selected by a proven Node wrapper condition", () => {
  const root = repositoryWithFiles({
    "src/adapter.js": [
      "if (typeof exports === 'object' && typeof module === 'object') {",
      "  module.exports = { execute() { return 7; } };",
      "} else globalThis.execute = () => 5;"
    ].join("\n"),
    "src/consumer.cjs": [
      "const adapter = require('./adapter.js');",
      "const wrapped = require('./wrapped.js');",
      "function run() { return adapter.execute(); }",
      "function runWrapped() { return wrapped.default(); }"
    ].join("\n"),
    "src/wrapped.js": [
      "const Wrapper = (() => function (value) { return value; })();",
      "if (typeof module === 'object' && typeof exports === 'object') {",
      "  module.exports = Wrapper;",
      "  module.exports.default = Wrapper;",
      "} else globalThis.Wrapper = Wrapper;"
    ].join("\n"),
    "src/changed.cjs": [
      "exports = false;",
      "if (typeof exports === 'object' && typeof module === 'object') {",
      "  module.exports = { wrong() {} };",
      "}"
    ].join("\n"),
    "src/await-in-else.js": [
      "if (typeof module === 'object') {",
      "  module.exports = { wrong() {} };",
      "} else await Promise.resolve();"
    ].join("\n")
  });
  const engine = new AtlasEngine();
  const browser = engine.index(root, ["browser:development"]);
  expect(browser.graph.entities.some(entity => entity.name === "module.exports.execute")).toBe(false);
  const combined = engine.index(root, ["node:development", "browser:development"]);
  const execute = resolveEntityReference(combined, "src/adapter.js#module.exports.execute");
  const run = resolveEntityReference(combined, "src/consumer.cjs#run");
  const callEvidence = combined.graph.edges.filter(edge => edge.source === run.id && edge.target === execute.id &&
    edge.relation === "may_call").flatMap(edge => edge.evidence);
  expect(callEvidence.map(item => item.profile)).toEqual(["node:development"]);
  const exportEvidence = combined.graph.edges.filter(edge => edge.source === execute.id && edge.relation === "exports")
    .flatMap(edge => edge.evidence);
  expect(exportEvidence.map(item => item.profile)).toEqual(["node:development"]);
  const wrapper = resolveEntityReference(combined, "src/wrapped.js#Wrapper");
  const runWrapped = resolveEntityReference(combined, "src/consumer.cjs#runWrapped");
  expect(combined.graph.edges.filter(edge => edge.source === runWrapped.id && edge.target === wrapper.id && edge.relation === "may_call")
    .flatMap(edge => edge.evidence.map(item => item.profile))).toEqual(["node:development"]);
  expect(combined.graph.entities.some(entity => entity.name === "module.exports.wrong")).toBe(false);
  const browserAgain = engine.index(root, ["browser:development"]);
  expect(browserAgain.graph.entities.some(entity => entity.name === "module.exports.execute")).toBe(false);
});

it("keeps CommonJS calls unresolved after early termination or unproven property initialization", () => {
  const pairedExport = "if (typeof module === 'object') { module.exports = Wrapper; module.exports.default = Wrapper; }";
  const root = repositoryWithFiles({
    "src/return.cjs": ["if (typeof module === 'object') return;", pairedExport, "function Wrapper() {}"].join("\n"),
    "src/throw.cjs": ["if (typeof module === 'object') throw new Error('stop');", pairedExport, "function Wrapper() {}"].join("\n"),
    "src/accessor.cjs": ["const Wrapper = { get default() { return () => 7; }, set default(_) {} };", pairedExport].join("\n"),
    "src/frozen.cjs": ["function Wrapper() {}", "const alias = Wrapper;", "Object.freeze(alias);", pairedExport].join("\n"),
    "src/overwritten.cjs": ["function Wrapper() {}", pairedExport, "const alias = Wrapper; alias.default = () => 11;"].join("\n"),
    "src/rebound.cjs": ["let Wrapper = () => 7;", pairedExport, "Wrapper = () => 11;"].join("\n"),
    "src/inherited.cjs": [
      "Object.defineProperty(Object.prototype, 'named', { get() { return () => 41; }, set(_) {} });",
      "module.exports.named = () => 42;"
    ].join("\n"),
    "src/consumer.cjs": ["return", "throw", "accessor", "frozen", "overwritten", "rebound", "inherited"].map((name, index) =>
      `function use${index}() { return require('./${name}.cjs').${name === "inherited" ? "named" : "default"}(); }`).join("\n")
  });
  const engine = new AtlasEngine();
  for (const profiles of [["node:development", "browser:development"], ["browser:development"]] as const) {
    const index = engine.index(root, profiles);
    const targets = new Map(index.graph.entities.filter(entity => entity.kind === "symbol" &&
      ["Wrapper", "module.exports.named"].includes(entity.name)).map(entity => [entity.id, entity.attributes.path]));
    expect(index.graph.edges.filter(edge => ["calls", "may_call"].includes(edge.relation) && targets.has(edge.target) &&
      edge.evidence.some(item => item.location?.path === "src/consumer.cjs")).map(edge => targets.get(edge.target))).toEqual([]);
    expect(index.graph.edges.some(edge => edge.relation === "exports" && edge.evidence.some(item =>
      ["src/return.cjs", "src/throw.cjs", "src/inherited.cjs"].includes(item.location?.path ?? "")))).toBe(false);
  }
});

it("records class methods from parameter annotations as possible runtime calls", () => {
  const root = repositoryWithFiles({
    "src/service.ts": "export class Service { run() { return 3; } }",
    "src/uses.ts": [
      'import type { Service } from "./service.js";',
      "type Alias = Service;",
      "export function fromParameter(receiver: Alias) { return receiver.run(); }",
      "export function readProperty(receiver: Alias) { return receiver.run; }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const method = resolveEntityReference(index, "src/service.ts#Service.run");
  const caller = resolveEntityReference(index, "src/uses.ts#fromParameter");
  const reader = resolveEntityReference(index, "src/uses.ts#readProperty");
  expect(impactQuery(index, [method.id]).impactedEntities).toContain(caller.id);
  expect(index.graph.edges.some((edge) => edge.source === reader.id && edge.target === method.id &&
    edge.evidence.some((item) => item.detail?.includes("declared class")))).toBe(false);
  expect(pathQuery(index, caller.id, method.id)).toMatchObject({
    found: true,
    edges: [expect.objectContaining({ relation: "may_call" })],
    pathContract: { certainty: "may" }
  });
});

it("requires a common profile along a dependency path and its certainty", () => {
  const root = repositoryWithFiles({ "entry.ts": "export const fixture = 1;" });
  const base = new AtlasEngine().index(root);
  const builder = new InMemoryGraphBuilder("disjoint-path-profiles");
  const source = builder.addEntity({ key: "start", kind: "symbol", name: "start" });
  const middle = builder.addEntity({ key: "middle", kind: "symbol", name: "middle" });
  const target = builder.addEntity({ key: "end", kind: "symbol", name: "end" });
  builder.addEdge({ source: source.id, target: middle.id, relation: "calls", evidence: traversalEvidence(1) });
  builder.addEdge({ source: middle.id, target: target.id, relation: "calls", evidence: traversalEvidence(2)
    .map((item) => ({ ...item, profile: "browser:test" })) });
  const index = () => ({ ...base, graph: builder.build(), scope: { ...base.scope, profiles: ["node:test", "browser:test"] } });
  expect(pathQuery(index(), source.id, target.id)).toMatchObject({ found: false, pathContract: { certainty: "unknown" } });
  builder.addEdge({ source: middle.id, target: target.id, relation: "may_call", evidence: traversalEvidence(3)
    .map((item) => ({ ...item, kind: "inferred", confidence: "may" })) });
  expect(pathQuery(index(), source.id, target.id)).toMatchObject({ found: true, pathContract: { certainty: "may" } });
});

it("identifies built-in collection and string chains in JavaScript while retaining dynamic sites", () => {
  const root = repositoryWithFiles({
    "index.js": [
      "export function clean() {",
      "  const values = ['a', 'b'];",
      "  return values.map((entry) => entry.trim()).filter(Boolean).join(',').trim();",
      "}",
      "export function dynamic(values, key) { return values[key](); }",
      "export function custom(values) { return values.map(); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const runtime = index.graph.entities.find((entity) => entity.name === "runtime:ecmascript");
  const calls = index.graph.edges.filter((edge) => edge.target === runtime?.id && edge.relation === "calls");
  expect([...new Set(calls.map((edge) => edge.source))]).toEqual([
    resolveEntityReference(index, "index.js#clean").id
  ]);
  expect(calls.flatMap((edge) => edge.evidence).length).toBeGreaterThanOrEqual(4);
  expect(index.scope.unknownRelations).toBeGreaterThanOrEqual(2);
});

it("preserves object-literal dependencies through an imported destructuring alias", () => {
  const root = repositoryWithFiles({
    "lib/actions.ts": [
      "function quote() { return 7; }",
      "export const actions = {",
      "  estimate() { return quote(); },",
      "  refresh: () => quote(),",
      "  enabled: true",
      "};"
    ].join("\n"),
    "api/price.ts": [
      'import { actions } from "../lib/actions.js";',
      "const refresh = actions.refresh;",
      "const reload = refresh;",
      "export function getPrice() {",
      "  const commands = actions;",
      "  const { estimate: calculate } = commands;",
      "  return calculate();",
      "}",
      "export function update() { return reload(); }",
      "export function uncertain(key: string) { return actions[key](); }"
    ].join("\n")
  });
  const index = new AtlasEngine().index(root);
  const resolve = (reference: string) => resolveEntityReference(index, reference).id;
  expect(index.graph.edges).toContainEqual(expect.objectContaining({
    source: resolve("api/price.ts#getPrice"),
    target: resolve("lib/actions.ts#actions.estimate"), relation: "may_call"
  }));
  expect(index.graph.edges).toContainEqual(expect.objectContaining({
    source: resolve("lib/actions.ts#actions.estimate"), target: resolve("lib/actions.ts#quote"),
    relation: "calls"
  }));
  expect(index.graph.edges).toContainEqual(expect.objectContaining({
    source: resolve("api/price.ts#update"), target: resolve("lib/actions.ts#actions.refresh"),
    relation: "may_call"
  }));
  expect(impactQuery(index, ["lib/actions.ts#quote"]).impactedEntities)
    .toContain(resolve("api/price.ts#getPrice"));
  expect(index.scope.unknownRelations).toBeGreaterThan(0);
});

function projectedStaticEdgeId(
  source: string,
  target: string,
  relation: RelationKind,
  evidence: readonly Evidence[]
): string {
  const evidenceKey = evidence.map((item) => JSON.stringify({
    extractorId: item.extractorId,
    extractorVersion: item.extractorVersion,
    profile: item.profile,
    location: item.location
  })).sort().join("|");
  return stableId(
    "edge",
    `${source}|${relation}|${target}||${evidenceKey}`
  );
}

function attendancePathFixture(includeReads: boolean): {
  readonly index: AtlasIndex;
  readonly names: {
    readonly route: string;
    readonly handler: string;
    readonly action: string;
    readonly query: string;
    readonly database: string;
  };
  readonly routeCall: DependencyEdge;
  readonly earlierDecoyCount: number;
} {
  const builder = new InMemoryGraphBuilder(
    `attendance-path-${includeReads ? "complete" : "missing-read"}`
  );
  const route = builder.addEntity({
    key: "route:attendance-check-in",
    kind: "route",
    name: "POST /api/attendance/check-in"
  });
  const handler = builder.addEntity({
    key: "symbol:attendance-route:POST",
    kind: "symbol",
    name: "POST",
    attributes: { path: "src/app/api/attendance/check-in/route.ts" }
  });
  const action = builder.addEntity({
    key: "symbol:attendance-actions:checkIn",
    kind: "symbol",
    name: "checkIn",
    attributes: { path: "src/actions/attendance-actions.ts" }
  });
  const query = builder.addEntity({
    key: "query:attendance-actions:select",
    kind: "query",
    name: "select attendance_sessions",
    attributes: { path: "src/actions/attendance-actions.ts" }
  });
  const database = builder.addEntity({
    key: "database:public.attendance_sessions",
    kind: "database_object",
    name: "public.attendance_sessions"
  });

  const decoyEdges: DependencyEdge[] = [];
  for (let index = 0; index < 16; index += 1) {
    const decoy = builder.addEntity({
      key: `symbol:decoy:${index}`,
      kind: "symbol",
      name: `decoy${index}`
    });
    decoyEdges.push(builder.addEdge({
      source: route.id,
      target: decoy.id,
      relation: "calls",
      evidence: traversalEvidence(100 + index)
    }));
  }

  const selectedEvidence = Array.from({ length: 4_096 }, (_, index) =>
    traversalEvidence(1_000 + index)
  ).find((evidence) => {
    const candidateId = projectedStaticEdgeId(
      route.id,
      handler.id,
      "calls",
      evidence
    );
    return decoyEdges.filter((edge) => edge.id < candidateId).length >= 10;
  });
  if (selectedEvidence === undefined) {
    throw new Error("Could not construct the bounded path fixture.");
  }
  const routeCall = builder.addEdge({
    source: route.id,
    target: handler.id,
    relation: "calls",
    evidence: selectedEvidence
  });
  builder.addEdge({
    source: handler.id,
    target: action.id,
    relation: "calls",
    evidence: traversalEvidence(2)
  });
  builder.addEdge({
    source: action.id,
    target: query.id,
    relation: "contains",
    evidence: traversalEvidence(3)
  });
  if (includeReads) {
    builder.addEdge({
      source: query.id,
      target: database.id,
      relation: "reads",
      evidence: traversalEvidence(4)
    });
  }
  builder.addEdge({
    source: action.id,
    target: handler.id,
    relation: "calls",
    evidence: traversalEvidence(5)
  });
  builder.addEdge({
    source: route.id,
    target: database.id,
    relation: "exports",
    evidence: traversalEvidence(6)
  });
  for (let index = 0; index < 32; index += 1) {
    const structural = builder.addEntity({
      key: `symbol:structural:${index}`,
      kind: "symbol",
      name: `structural${index}`
    });
    builder.addEdge({
      source: route.id,
      target: structural.id,
      relation: "contains",
      evidence: traversalEvidence(5_000 + index)
    });
  }

  const graph = builder.build();
  const profiles = parseProfiles(["node:test"]);
  const scope: AnalysisScope = {
    projectId: "fixture-project",
    revision: "fixture-revision",
    worktreeId: "fixture-worktree",
    overlayId: "fixture-overlay",
    stagedOverlayId: "fixture-staged",
    unstagedOverlayId: "fixture-unstaged",
    overlayFreshness: "fresh",
    profiles: ["node:test"],
    extractors: [],
    parseFailures: [],
    skippedInputs: [],
    unknownRelations: 0,
    staleEvidence: 0,
    truncated: false,
    generatedAt: "2026-08-02T00:00:00.000Z"
  };
  const workspace: GitWorkspaceSnapshot = {
    identity: {
      projectId: scope.projectId,
      revision: scope.revision,
      worktreeId: scope.worktreeId,
      overlayId: scope.overlayId,
      stagedOverlayId: scope.stagedOverlayId,
      unstagedOverlayId: scope.unstagedOverlayId,
      root: "C:/fixture",
      generatedAt: scope.generatedAt
    },
    inputs: [],
    excludedInputs: [],
    status: [],
    corpusAdmission: {
      policyVersion: "workspace-inputs-v3",
      reAdmittedDependencyStorePrefixes: []
    }
  };
  return {
    index: {
      graph,
      scope,
      completeness: evaluateCompleteness(scope),
      profiles,
      workspace,
      statistics: {
        workspaceInputs: 0,
        indexedFiles: 0,
        changedFiles: [],
        reusedFiles: [],
        removedFiles: [],
        entities: graph.entities.length,
        edges: graph.edges.length,
        persistentCacheHits: 0
      }
    },
    names: {
      route: route.name,
      handler: handler.name,
      action: action.name,
      query: query.name,
      database: database.name
    },
    routeCall,
    earlierDecoyCount: decoyEdges.filter(
      (edge) => edge.id < routeCall.id
    ).length
  };
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe("AtlasEngine Phase 1 vertical slice", () => {
  it("prefers a unique reconciliation receipt over a corroborating generated contract", () => {
    const base = new AtlasEngine().index(
      fixtureRepository(),
      ["node:production"],
      "full"
    );
    const identity =
      "postgresql://public/table/inventory_items/column/source_ref";
    const builder = new InMemoryGraphBuilder("catalog-receipt-resolution");
    builder.addEntity({
      key: "generated:inventory_items:source_ref",
      kind: "database_object",
      name: "public.inventory_items.source_ref",
      attributes: {
        catalogIdentity: identity,
        objectKind: "generated_column_contract"
      }
    });
    const receipt = builder.addEntity({
      key: "receipt:inventory_items:source_ref",
      kind: "database_object",
      name: "public.catalog_receipt:inventory_items.source_ref",
      attributes: {
        catalogIdentity: identity,
        objectKind: "catalog_receipt",
        truthClass: "CURRENT_SOURCE_CATALOG_OBJECT"
      }
    });
    const graph = builder.build();
    const index: AtlasIndex = {
      ...base,
      graph,
      statistics: {
        ...base.statistics,
        entities: graph.entities.length,
        edges: graph.edges.length
      }
    };

    expect(resolveEntityReference(index, identity).id).toBe(receipt.id);
  });

  it("indexes TypeScript imports, exports and calls with complete evidence", () => {
    const root = fixtureRepository();
    const index = new AtlasEngine().index(
      root,
      ["node:production"],
      "full"
    );

    expect(index.completeness.state).toBe("complete");
    expect(index.statistics.indexedFiles).toBe(3);
    expect(
      index.graph.entities.some((entity) => entity.kind === "module")
    ).toBe(true);
    expect(index.graph.edges.some((edge) => edge.relation === "imports")).toBe(
      true
    );
    expect(index.graph.edges.some((edge) => edge.relation === "exports")).toBe(
      true
    );
    expect(index.graph.edges.some((edge) => edge.relation === "calls")).toBe(
      true
    );
    expect(
      index.graph.edges.every((edge) =>
        edge.evidence.every(
          (item) =>
            item.profile === "node:production" &&
            item.extractorId === "typescript-ast" &&
            item.provenance === "static_source" &&
            item.validFrom.length > 0 &&
            item.stale === false
        )
      )
    ).toBe(true);

    const impact = impactQuery(index, ["src/math.ts"]);
    const impactedNames = new Set(
      index.graph.entities
        .filter((entity) => impact.impactedEntities.includes(entity.id))
        .map((entity) => entity.name)
    );
    expect(impactedNames).toContain("src/barrel.ts");
    expect(impactedNames).toContain("src/main.ts");
    expect(impactedNames).toContain("run");

    const boundedImpact = impactQuery(index, ["src/math.ts"], 0);
    expect(boundedImpact.scope.truncated).toBe(true);
    expect(boundedImpact.completeness.state).toBe("incomplete");
    expect(boundedImpact.traversal.maxDepth).toBe(0);

    const pathResult = pathQuery(
      index,
      "src/main.ts",
      "src/barrel.ts"
    );
    expect(pathResult.found).toBe(true);
    expect(pathResult.edges.map((edge) => edge.relation)).toEqual(["imports"]);

    const add = resolveEntityReference(index, "src/math.ts#add");
    expect(add.kind).toBe("symbol");
    const constrained = pathQuery(
      index,
      "src/main.ts",
      "src/math.ts#add",
      10,
      200,
      {
        requiredIntermediates: [
          "src/main.ts#run",
          "src/math.ts#double"
        ],
        allowedRelations: ["contains", "calls"],
        requiredRelations: ["calls"],
        mustIncludeSymbol: "src/math.ts#add"
      }
    );
    expect(constrained.found).toBe(true);
    expect(constrained.edges.map((edge) => edge.relation)).toEqual([
      "contains",
      "calls",
      "calls"
    ]);
    expect(constrained.receipt).toEqual({ status: "matched" });

    const noSubstitution = pathQuery(
      index,
      "src/main.ts",
      "src/math.ts#add",
      10,
      200,
      {
        requiredIntermediates: ["src/barrel.ts"],
        allowedRelations: ["contains", "calls"]
      }
    );
    expect(noSubstitution.found).toBe(false);
    expect(noSubstitution.receipt).toMatchObject({
      status: "no_match",
      missingStep: {
        kind: "required_intermediate",
        value: resolveEntityReference(index, "src/barrel.ts").id
      }
    });

    const explanation = explainQuery(index, "double");
    expect(
      [...explanation.incoming, ...explanation.outgoing].some(
        (edge) => edge.relation === "calls"
      )
    ).toBe(true);
  });

  it("recovers traversal-eligible route to database paths within bounded state exploration", () => {
    const complete = attendancePathFixture(true);
    const { index, names } = complete;
    expect(complete.earlierDecoyCount).toBeGreaterThanOrEqual(10);

    const endpointOnly = pathQuery(
      index,
      names.route,
      names.database,
      10,
      10
    );
    expect(endpointOnly.found).toBe(true);
    expect(endpointOnly.edges.map((edge) => edge.relation)).toEqual([
      "calls",
      "calls",
      "contains",
      "reads"
    ]);

    const constraints = {
      requiredIntermediates: [names.handler, names.action, names.query],
      allowedRelations: ["calls", "contains", "reads"] as const,
      requiredRelations: ["calls", "contains", "reads"] as const
    };
    const constrained = pathQuery(
      index,
      names.route,
      names.database,
      10,
      10,
      constraints
    );
    expect(constrained).toEqual(pathQuery(
      index,
      names.route,
      names.database,
      10,
      10,
      constraints
    ));
    expect(constrained.receipt).toEqual({ status: "matched" });
    expect(constrained.traversal.truncated).toBe(false);

    const reverse = pathQuery(
      index,
      names.database,
      names.route,
      10,
      10,
      {
        direction: "reverse",
        requiredIntermediates: [names.query, names.action, names.handler],
        allowedRelations: ["calls", "contains", "reads"],
        requiredRelations: ["calls", "contains", "reads"]
      }
    );
    expect(reverse.found).toBe(true);
    expect(reverse.edges.map((edge) => edge.relation)).toEqual([
      "reads",
      "contains",
      "calls",
      "calls"
    ]);

    const missing = attendancePathFixture(false);
    const missingResult = pathQuery(
      missing.index,
      missing.names.route,
      missing.names.database,
      10,
      10,
      {
        requiredIntermediates: [
          missing.names.handler,
          missing.names.action,
          missing.names.query
        ],
        allowedRelations: ["calls", "contains", "reads"],
        requiredRelations: ["calls", "contains", "reads"]
      }
    );
    expect(missingResult.found).toBe(false);
    expect(missingResult.receipt).toMatchObject({
      status: "no_match",
      missingStep: { kind: "required_relation", value: "reads" }
    });
    expect(pathQuery(
      missing.index,
      missing.names.route,
      missing.names.database,
      1,
      10,
      { allowedRelations: ["exports"] }
    )).toMatchObject({ found: false, receipt: { status: "no_match" } });
  });

  it("keeps incremental and clean rebuilds semantically equivalent", () => {
    const root = fixtureRepository();
    const incrementalEngine = new AtlasEngine();
    incrementalEngine.index(root, ["node:test"], "full");

    writeFileSync(
      path.join(root, "src", "math.ts"),
      `export function add(left: number, right: number): number {
  return left + right;
}

export function double(value: number): number {
  const result = add(value, value);
  return result;
}
`,
      "utf8"
    );

    const incremental = incrementalEngine.index(
      root,
      ["node:test"],
      "incremental"
    );
    const clean = new AtlasEngine().index(root, ["node:test"], "full");

    expect(incremental.statistics.changedFiles).toEqual(["src/math.ts"]);
    expect(incremental.statistics.reusedFiles).toEqual([
      "src/barrel.ts",
      "src/main.ts"
    ]);
    expect(semanticGraphSignature(incremental.graph)).toBe(
      semanticGraphSignature(clean.graph)
    );
    expect(incremental.completeness).toEqual(clean.completeness);
  });

  it("reports parse failures as incomplete instead of safe", () => {
    const root = fixtureRepository();
    writeFileSync(
      path.join(root, "src", "broken.ts"),
      "export function broken( {\n",
      "utf8"
    );

    const index = new AtlasEngine().index(root, ["node:test"], "full");

    expect(index.completeness.state).toBe("incomplete");
    expect(
      index.completeness.blockingReasons.map((reason) => reason.code)
    ).toContain("PARSE_FAILURE");
  });

  it("reports unsupported inputs and unresolved imports as incomplete", () => {
    const root = repositoryWithFiles({
      "README.md": "# Project notes\n",
      "unmodeled.txt": "Unsupported input\n",
      "src/main.ts": 'import { missing } from "./missing.js";\nmissing();\n'
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");

    const skippedPaths = index.scope.skippedInputs.map((input) => input.path);
    expect(skippedPaths).toContain("unmodeled.txt");
    expect(skippedPaths).not.toContain("README.md");
    expect(index.graph.entities.some((entity) => entity.attributes.path === "README.md")).toBe(false);
    expect(index.scope.unknownRelations).toBeGreaterThan(0);
    expect(index.completeness.verdict).toBe("incomplete");
  });

  it("uses the applicable TypeScript project configuration for module and symbol resolution", () => {
    const root = repositoryWithFiles({
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          allowJs: true,
          baseUrl: ".",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: {
            "@barrel": ["src/barrel.ts"],
            "@lib/*": ["src/missing/*", "src/lib/*"],
            "@outside/*": ["../outside/*"]
          }
        }
      }),
      "tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        include: ["src/**/*.ts"]
      }),
      "src/barrel.ts":
        'export { selected as aliased } from "@lib/value";\n',
      "src/lib/alternate.ts":
        "export function selected(): string { return 'alternate'; }\n",
      "src/lib/value.ts":
        "export function selected(): string { return 'value'; }\n" +
        "export interface Shape { value: string; }\n",
      "src/main.ts":
        'import { aliased as run } from "@barrel";\n' +
        'import type { Shape } from "@lib/value";\n' +
        'import { missing } from "@outside/missing";\n' +
        "export function execute(input: Shape): string {\n" +
        "  void missing;\n" +
        "  return run() + input.value;\n" +
        "}\n"
    });
    const engine = new AtlasEngine();
    const first = engine.index(root, ["node:test"], "full");
    const entity = (kind: string, name: string) => first.graph.entities.find(
      (item) => item.kind === kind && item.name === name
    );
    const mainModule = entity("module", "src/main.ts");
    const selected = first.graph.entities.find((item) =>
      item.kind === "symbol" &&
      item.name === "selected" &&
      item.attributes.path === "src/lib/value.ts"
    );
    const execute = entity("symbol", "execute");

    expect(mainModule).toBeDefined();
    expect(selected?.attributes.path).toBe("src/lib/value.ts");
    expect(first.graph.edges.some((edge) =>
      edge.source === mainModule?.id &&
      edge.target === selected?.id &&
      edge.relation === "imports"
    )).toBe(true);
    expect(first.graph.edges.some((edge) =>
      edge.source === execute?.id &&
      edge.target === selected?.id &&
      edge.relation === "calls"
    )).toBe(true);
    expect(first.graph.edges.some((edge) =>
      edge.source === mainModule?.id &&
      edge.relation === "imports" &&
      edge.condition?.includes("type-only") === true
    )).toBe(true);
    expect(first.graph.entities.some((item) =>
      item.kind === "external_service" && item.name === "@outside/missing"
    )).toBe(false);
    expect(first.scope.unknownRelations).toBeGreaterThan(0);

    writeFileSync(
      path.join(root, "tsconfig.base.json"),
      JSON.stringify({
        compilerOptions: {
          allowJs: true,
          baseUrl: ".",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: {
            "@barrel": ["src/barrel.ts"],
            "@lib/*": ["src/lib/alternate.ts"],
            "@outside/*": ["../outside/*"]
          }
        }
      }),
      "utf8"
    );
    const incremental = engine.index(root, ["node:test"], "incremental");
    const clean = new AtlasEngine().index(root, ["node:test"], "full");
    expect(incremental.statistics.changedFiles).toEqual([
      "src/barrel.ts",
      "src/lib/alternate.ts",
      "src/lib/value.ts",
      "src/main.ts"
    ]);
    expect(incremental.statistics.reusedFiles).toEqual([]);
    expect(incremental.statistics.invalidation).toEqual({
      reason: "configuration_changed",
      scope: "all_supported_inputs",
      affectedFiles: 4
    });
    expect(semanticGraphSignature(incremental.graph)).toBe(
      semanticGraphSignature(clean.graph)
    );
  });

  it("supports baseUrl-only resolution in an extended nearest tsconfig", () => {
    const root = repositoryWithFiles({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          module: "ESNext",
          moduleResolution: "Bundler"
        },
        include: ["packages/**/*.ts", "shared/**/*.ts"]
      }),
      "packages/app/tsconfig.json": JSON.stringify({
        extends: "../../tsconfig.json",
        compilerOptions: { baseUrl: "../.." },
        include: ["./**/*.ts", "../../shared/**/*.ts"]
      }),
      "packages/app/main.ts":
        'import { shared } from "shared/value";\nexport const result = shared();\n',
      "shared/value.ts":
        "export function shared(): string { return 'shared'; }\n"
    });
    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const main = index.graph.entities.find((item) =>
      item.kind === "module" && item.name === "packages/app/main.ts"
    );
    const shared = index.graph.entities.find((item) =>
      item.kind === "symbol" &&
      item.name === "shared" &&
      item.attributes.path === "shared/value.ts"
    );
    expect(index.graph.edges.some((edge) =>
      edge.source === main?.id &&
      edge.target === shared?.id &&
      edge.relation === "imports"
    )).toBe(true);
  });

  it("marks resolved dynamic imports as may and unresolved ones as unknown", () => {
    const resolvedRoot = repositoryWithFiles({
      "src/main.ts":
        'const target = "./target.js";\nconst alias = target;\nexport async function load() { return import(alias); }\n',
      "src/target.ts": "export const target = true;\n"
    });
    const resolved = new AtlasEngine().index(
      resolvedRoot,
      ["node:production"],
      "full"
    );
    const dynamicEdge = resolved.graph.edges.find(
      (edge) =>
        edge.relation === "imports" &&
        edge.condition === "dynamic-import"
    );

    expect(dynamicEdge?.evidence[0]?.confidence).toBe("may");
    expect(resolved.completeness.state).toBe("complete");

    const unresolvedRoot = repositoryWithFiles({
      "src/main.ts":
        'void import(later);\nconst later = "./target.js";\nexport function load(target: string) { return import(target); }\n',
      "src/hoisted.ts": [
        "try { await boot(); } catch {}",
        'const path = "./target.js";',
        "function boot() { return import(path); }"
      ].join("\n"),
      "src/declaration-list.ts": [
        'const started = boot(), path = "./target.js";',
        "function boot() { return import(path); }"
      ].join("\n"),
      "src/switch.ts": [
        'switch ("read") {',
        '  case "seed": const path = "./target.js"; break;',
        '  case "read": void import(path);',
        "}"
      ].join("\n"),
      "src/cycle.mjs": [
        'import "./cycle-setup.mjs";',
        'const path = "./cycle-target.mjs";',
        "export function run() { return import(path); }"
      ].join("\n"),
      "src/cycle-setup.mjs": 'import { run } from "./cycle.mjs";\ntry { await run(); } catch {}',
      "src/cycle-reexport.mjs": [
        'const path = "./cycle-target.mjs";',
        "export function run() { return import(path); }",
        'export { ready } from "./cycle-reexport-setup.mjs";'
      ].join("\n"),
      "src/cycle-reexport-setup.mjs": [
        'import { run } from "./cycle-reexport.mjs";',
        "try { await run(); } catch {}",
        "export const ready = true;"
      ].join("\n"),
      "src/cycle-target.mjs": "export const target = true;",
      "src/target.ts": "export const target = true;\n"
    });
    const unresolved = new AtlasEngine().index(
      unresolvedRoot,
      ["node:production"],
      "full"
    );

    expect(unresolved.scope.unknownRelations).toBeGreaterThanOrEqual(7);
    expect(unresolved.graph.edges.some(edge => edge.condition === "dynamic-import")).toBe(false);
    expect(unresolved.completeness.verdict).toBe("incomplete");
  });

  it("filters conditional imports by the selected profile", () => {
    const root = repositoryWithFiles({
      "src/main.ts": `if (process.env.NODE_ENV === "production") {
  import("./production.js");
} else {
  import("./development.js");
}
`,
      "src/production.ts": "export const mode = 'production';\n",
      "src/development.ts": "export const mode = 'development';\n"
    });

    const production = new AtlasEngine().index(
      root,
      ["node:production"],
      "full"
    );
    const importedPaths = production.graph.edges
      .filter((edge) => edge.relation === "imports")
      .map(
        (edge) =>
          production.graph.entities.find(
            (entity) => entity.id === edge.target
          )?.attributes.path
      );

    expect(importedPaths).toContain("src/production.ts");
    expect(importedPaths).not.toContain("src/development.ts");
    expect(
      production.graph.edges
        .filter((edge) => edge.relation === "imports")
        .every((edge) =>
          edge.evidence.every(
            (item) => item.profile === "node:production"
          )
        )
    ).toBe(true);
  });

  it("traverses cycles safely and enforces result limits", () => {
    const root = repositoryWithFiles({
      "src/a.ts": 'import "./b.js";\nexport const a = true;\n',
      "src/b.ts": 'import "./a.js";\nexport const b = true;\n',
      "src/c.ts": 'import "./a.js";\nexport const c = true;\n'
    });
    const index = new AtlasEngine().index(root, ["node:test"], "full");

    const cycle = impactQuery(index, ["src/a.ts"], 20, 100);
    expect(cycle.scope.truncated).toBe(false);
    expect(cycle.impactedEntities.length).toBeGreaterThan(0);

    const limited = impactQuery(index, ["src/a.ts"], 20, 1);
    expect(limited.scope.truncated).toBe(true);
    expect(limited.completeness.verdict).toBe("incomplete");
    expect(limited.traversal.maxResults).toBe(1);
  });

  it("rejects path traversal and never executes malicious repository code", () => {
    const markerRoot = mkdtempSync(path.join(tmpdir(), "impact-atlas-marker-"));
    temporaryDirectories.push(markerRoot);
    const markerPath = path.join(markerRoot, "executed.txt");
    const root = repositoryWithFiles({
      "src/malicious.ts": `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerPath)}, "executed");
export const payload = true;
`
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");

    expect(existsSync(markerPath)).toBe(false);
    expect(() => resolveEntityReference(index, "../outside.ts")).toThrow(
      "outside the workspace boundary"
    );
    expect(() => resolveEntityReference(index, "bad\0value")).toThrow(
      "invalid"
    );
  });

  it("keeps unknown calls incomplete", () => {
    const root = repositoryWithFiles({
      "src/main.ts":
        "export function run(callback: () => void) { callback(); }\n"
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");

    expect(index.scope.unknownRelations).toBeGreaterThan(0);
    expect(index.completeness.verdict).toBe("incomplete");
  });

  it("attributes calls in wrapped anonymous callbacks to the owning variable", () => {
    const root = repositoryWithFiles({
      "src/actions.ts": [
        "function withRateLimit<T extends (...args: never[]) => unknown>(callback: T): T { return callback; }",
        "export function applyMutation(): string { return 'ok'; }",
        "export const updateProgress = withRateLimit(async () => applyMutation());",
        ""
      ].join("\n")
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const updateProgress = index.graph.entities.find(
      (entity) => entity.kind === "symbol" && entity.name === "updateProgress"
    );
    const applyMutation = index.graph.entities.find(
      (entity) => entity.kind === "symbol" && entity.name === "applyMutation"
    );

    expect(updateProgress).toBeDefined();
    expect(applyMutation).toBeDefined();
    expect(
      index.graph.edges.some(
        (edge) =>
          edge.source === updateProgress?.id &&
          edge.target === applyMutation?.id &&
          edge.relation === "calls"
      )
    ).toBe(true);
  });

  it("classifies test modules and links their tested imports", () => {
    const root = repositoryWithFiles({
      "src/math.ts": "export const answer = 42;\n",
      "tests/math.test.ts":
        'import { answer } from "../src/math.js";\n' +
        "export const observed = answer;\n"
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const test = index.graph.entities.find(
      (entity) =>
        entity.kind === "test" && entity.name === "tests/math.test.ts"
    );
    const testedModule = index.graph.entities.find(
      (entity) =>
        entity.kind === "module" && entity.name === "src/math.ts"
    );

    expect(test).toBeDefined();
    expect(testedModule).toBeDefined();
    expect(
      index.graph.edges.some(
        (edge) =>
          edge.relation === "tests" &&
          edge.source === test?.id &&
          edge.target === testedModule?.id
      )
    ).toBe(true);
    const impact = impactQuery(index, ["src/math.ts"]);
    expect(impact.impactedEntities).toContain(test?.id);
  });

  it("links proven process.cwd-relative static contract-test reads", () => {
    const root = repositoryWithFiles({
      "src/contract.ts": "export const contract = 'stable';\n",
      "tests/contract.test.ts": [
        "import { readFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "function readRepoFile(relativePath: string): string {",
        "  return readFileSync(join(process.cwd(), relativePath), 'utf8');",
        "}",
        "const contract = readRepoFile('src/contract.ts');",
        "export const observed = contract.length;",
        ""
      ].join("\n")
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const test = index.graph.entities.find((entity) =>
      entity.kind === "test" && entity.name === "tests/contract.test.ts"
    );
    const target = index.graph.entities.find((entity) =>
      entity.kind === "file" && entity.name === "src/contract.ts"
    );

    expect(test).toBeDefined();
    expect(target).toBeDefined();
    expect(index.graph.edges.some((edge) =>
      edge.source === test?.id && edge.target === target?.id &&
      edge.relation === "tests" &&
      edge.evidence[0]?.detail?.includes("exact workspace file")
    )).toBe(true);
    expect(impactQuery(index, ["src/contract.ts"], 5, 10, "reverse")
      .impactedEntities).toContain(test?.id);
  });

  it("traces contract tests reading paths from destructured literal map entries", () => {
    const reader = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');",
    ];
    const root = repositoryWithFiles({
      "src/directory/first.ts": "export const first = 1;",
      "src/directory/second.ts": "export const second = 2;",
      "src/directory/other.ts": "export const other = 3;",
      "tests/mapped.test.ts": [
        ...reader,
        "const cases = [{ file: 'src/directory/first.ts', body: 1 }, { file: 'src/directory/second.ts', body: 2 }]",
        "  .map(({file: filename, ...contract}) => ({ source: read(filename), ...contract }));",
        "export const lengths = cases.map(test => test.source.length);",
      ].join("\n"),
      "tests/reassigned.test.ts": [
        ...reader,
        "[{file: 'src/directory/other.ts'}].map(({file}) => (file = 'src/directory/first.ts', read(file)));",
      ].join("\n"),
      "tests/replaced-map.test.ts": [
        ...reader,
        "Array.prototype.map = () => [];",
        "[{file: 'src/directory/other.ts'}].map(({file}) => read(file));",
      ].join("\n"),
      "tests/unknown.test.ts": [
        ...reader,
        "declare const dynamic: { file: string };",
        "[{file: 'src/directory/other.ts'}, dynamic].map(({file}) => read(file));",
        "[{file: '../outside.ts'}].map(({file}) => read(file));",
      ].join("\n")
    });

    const index = new AtlasEngine().index(root, ["node:test"], "full");
    const byId = new Map(index.graph.entities.map(entity => [entity.id, entity]));
    const edges = index.graph.edges.filter(edge => edge.relation === "tests" &&
      byId.get(edge.target)?.kind === "file" && byId.get(edge.source)?.kind === "test");
    expect(edges.map(edge => [byId.get(edge.source)?.name, byId.get(edge.target)?.name]).sort()).toEqual([
      ["tests/mapped.test.ts", "src/directory/first.ts"],
      ["tests/mapped.test.ts", "src/directory/second.ts"]
    ]);
    expect(edges.every(edge => edge.evidence[0]?.confidence === "may")).toBe(true);
    const mapped = index.graph.entities.find(entity => entity.kind === "test" && entity.name === "tests/mapped.test.ts");
    expect(impactQuery(index, ["src/directory/first.ts"], 5, 10, "reverse").impactedEntities)
      .toContain(mapped?.id);
    expect(diagnoseFiles(index, "src/directory/first.ts").impact?.files).toContainEqual(
      expect.objectContaining({ path: "tests/mapped.test.ts", isTest: true })
    );
  });
});
