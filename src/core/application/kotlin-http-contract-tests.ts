import type { SyntaxNode } from "@lezer/common";
import type { SourceLocation } from "../domain/index.js";
import { literalRoute } from "./android-http-sites.js";

export interface KotlinHttpContractCheck {
  readonly client: string;
  readonly port: string;
  readonly address: string;
  readonly location: SourceLocation;
}
export const ANDROID_HTTP_CONTRACT_CONDITION = "Android HTTP contract via substituted transport";

export function kotlinHttpContractChecks(root: SyntaxNode, source: string,
  location: (node: SyntaxNode) => SourceLocation): readonly KotlinHttpContractCheck[] {
  const text = (node: SyntaxNode | null | undefined) => node ? source.slice(node.from, node.to) : "";
  const imports = new Set(root.getChildren("ImportHeader").map(text));
  const junit = ["org.junit.Test", "org.junit.jupiter.api.Test", "kotlin.test.Test"]
    .some(name => imports.has("import " + name) || imports.has("import " + name.slice(0, -4) + "*"));
  const asserts = ["org.junit.Assert", "org.junit.jupiter.api.Assertions", "kotlin.test"]
    .some(name => imports.has("import " + name + ".*") || imports.has("import " + name + ".assertEquals"));
  const isTest = (node: SyntaxNode) => !!node.getChild("Modifiers")?.getChildren("Annotation").some(annotation => {
    const tag = text(annotation);
    return (tag === "@Test" && junit) || /^@(?:org\.junit(?:\.jupiter\.api)?|kotlin\.test)\.Test$/u.test(tag);
  });
  const name = (node: SyntaxNode) => text(node.getChild("Definition"));
  const checks: KotlinHttpContractCheck[] = [];
  function getCheck(node: SyntaxNode, parameter: string): SyntaxNode | undefined {
    if (node.name === "EqualityExpression" && node.getChild("==")) {
      if (text(node.firstChild) === parameter && node.lastChild?.name === "String") return node.lastChild;
      if (text(node.lastChild) === parameter && node.firstChild?.name === "String") return node.firstChild;
    }
    if (node.name !== "Call") return;
    const args = node.getChild("ArgumentList")?.getChildren("Argument") ?? [];
    if (args.some(arg => arg.getChild("ArgumentName"))) return;
    const left = args[0]?.firstChild;
    if (left?.name !== "String") return;
    const head = text(node.firstChild);
    if (asserts && head === "assertEquals" && args.length === 2 && text(args[1]?.firstChild) === parameter) return left;
    if (head === parameter + ".startsWith" && args.length === 1 && text(left).endsWith('?"')) return left;
  }
  function callback(client: string, arg: SyntaxNode) {
    const port = text(arg.getChild("ArgumentName"));
    const lambda = arg.getChild("Lambda");
    const parameter = text(lambda?.getChild("LambdaParameters")?.getChild("Definition"));
    if (!port || !lambda || !/^[A-Za-z_]\w*$/u.test(parameter)) return;
    const found = new Map<string, SyntaxNode>();
    const stack = [lambda];
    let remaining = 8_000;
    while (stack.length) {
      if (--remaining < 0) return;
      const node = stack.pop()!;
      if (node.type.isError || (node.name === "AssignmentExpression" && text(node.firstChild) === parameter) ||
          (node.name === "PropertyDeclaration" && node.getChildren("Definition").some(def => text(def) === parameter))) return;
      if (node.from !== lambda.from && ["Lambda", "FunctionDeclaration", "ObjectLiteral"].includes(node.name)) continue;
      const predicate = getCheck(node, parameter);
      const address = predicate && literalRoute(text(predicate));
      if (address && !found.has(address)) found.set(address, predicate!);
      for (let child = node.lastChild; child; child = child.prevSibling) stack.push(child);
    }
    for (const [address, at] of found)
      checks.push({ client, port, address, location: location(at) });
  }
  const cursor = root.cursor();
  let scanned = 0;
  const methods = new Map<number, {node: SyntaxNode; callers: Set<string>; shadowed: Set<string>}>();
  const calls: {owner: number; client: string; args: SyntaxNode[]}[] = [];
  do {
    if (++scanned > 200_000 || checks.length > 256) return [];
    const node = cursor.node;
    if (node.name === "FunctionDeclaration" && ["ClassBody", "SourceFile"].includes(node.parent?.name ?? "")) {
      methods.set(node.from, {node, callers: new Set<string>(), shadowed: new Set<string>()});
      continue;
    }
    if (!["Call","FunctionDeclaration","FunctionParameter","PropertyDeclaration","LambdaParameters"].includes(node.name)) continue;
    let enclosing = node.parent;
    while (enclosing && enclosing.name !== "FunctionDeclaration") enclosing = enclosing.parent;
    const owner = enclosing && methods.get(enclosing.from);
    if (!owner) continue;
    if (node.name !== "Call") {
      for (const def of node.getChildren("Definition")) owner.shadowed.add(text(def));
      continue;
    }
    if (node.firstChild?.name === "Identifier") owner.callers.add(text(node.firstChild));
    if (node.firstChild?.name !== "TypeName") continue;
    const argumentsWithCallbacks = node.getChild("ArgumentList")?.getChildren("Argument")
      .filter(arg => arg.getChild("ArgumentName") && arg.getChild("Lambda")) ?? [];
    if (argumentsWithCallbacks.length) calls.push({owner:owner.node.from,client:text(node.firstChild),args:argumentsWithCallbacks});
  } while (cursor.next());
  if (!calls.length) return [];
  const eligible = new Set<number>();
  const queue = [...methods.values()].filter(item => isTest(item.node));
  const byContainer = new Map<string, number[]>();
  const key = (node: SyntaxNode, member: string) => JSON.stringify([node.parent?.from,member]);
  for (const {node} of methods.values()) {
    const bucket = byContainer.get(key(node,name(node))) ?? [];
    bucket.push(node.from);
    byContainer.set(key(node,name(node)),bucket);
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const item = queue[cursor]!;
    if (eligible.has(item.node.from)) continue;
    eligible.add(item.node.from);
    for (const label of item.callers) {
      if (item.shadowed.has(label)) continue;
      const options = byContainer.get(key(item.node,label));
      if (options?.length === 1 && !eligible.has(options[0]!)) queue.push(methods.get(options[0]!)!);
    }
  }
  for (const call of calls) {
    if (eligible.has(call.owner)) for (const arg of call.args) callback(call.client,arg);
    if (checks.length > 256) return [];
  }
  return checks;
}
