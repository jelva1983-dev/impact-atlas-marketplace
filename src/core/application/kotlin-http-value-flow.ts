import { parser } from "@codincod/codemirror-lang-kotlin";
import type { SyntaxNode } from "@lezer/common";
import { literalRoute } from "./android-http-sites.js";

interface KotlinSource { readonly path: string; readonly text: string }
type Module = KotlinSource & {
  readonly root: SyntaxNode;
  readonly namespace: string;
  readonly sourceSet: string;
};
interface Callable {
  readonly module: Module;
  readonly node: SyntaxNode;
}

function visit(root: SyntaxNode, fn: (node: SyntaxNode) => boolean | void, limit = 30_000): boolean {
  const c = root.cursor();
  for (let seen = 0; seen < limit; seen++) {
    if (fn(c.node) !== false && c.firstChild()) continue;
    for (;;) {
      if (c.from === root.from && c.to === root.to && c.name === root.name) return true;
      if (c.nextSibling()) break;
      if (!c.parent()) return true;
    }
  }
  return false;
}

function text(module: Module, node: SyntaxNode | null | undefined): string {
  return node ? module.text.slice(node.from,node.to) : "";
}

function name(module: Module, node: SyntaxNode): string {
  return text(module,node.getChild("Definition"));
}

function children(node: SyntaxNode): SyntaxNode[] {
  const list: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) list.push(child);
  return list;
}

function args(node: SyntaxNode): SyntaxNode[] | undefined {
  const list = node.getChild("ArgumentList")?.getChildren("Argument");
  if (!list || list.some(item => item.getChild("ArgumentName") || item.getChild("Spread"))) return undefined;
  const expressions = list.map(item => item.firstChild);
  return expressions.every((value): value is SyntaxNode => value !== null) ? expressions : undefined;
}

function returnAlternatives(module: Module, callable: SyntaxNode): readonly SyntaxNode[] | undefined {
  const body = callable.getChild("Block");
  let value: SyntaxNode | null | undefined;
  if (body) {
    const returns: SyntaxNode[] = [];
    if (!visit(body,node => {
      if (node.type.isError) returns.push(node);
      if (node.name === "JumpExpression" && node.firstChild?.name === "return") returns.push(node);
    },8_000) || returns.length !== 1) return undefined;
    value = returns[0]?.lastChild;
  } else value = callable.getChild("FunctionBody")?.lastChild ?? callable.lastChild;
  if (value?.name === "Call") return [value];
  if (value?.name !== "WhenExpression") return undefined;
  const entries = value.getChildren("WhenEntry");
  if (!entries.length || entries.length > 16 || !entries.some(entry => entry.firstChild?.name === "else")) return undefined;
  const alternatives: SyntaxNode[] = [];
  for (const entry of entries) {
    const body = entry.getChild("Block") ?? entry;
    const branch = body.getChildren("ExpressionStatement").at(-1)?.firstChild;
    if (branch?.name === "JumpExpression" && branch.firstChild?.name === "throw") continue;
    if (branch?.name !== "Call") return undefined;
    let invalid = false;
    const complete = visit(entry,node => { if (node.type.isError) invalid = true; },4_096);
    if (!complete || invalid) return undefined;
    alternatives.push(branch);
  }
  return alternatives;
}

function returnedPaths({module,node}: Callable, property: string, arity: number): readonly { address:string; line:number }[] | undefined {
  const parameters = node.getChild("FunctionParameters")?.getChildren("FunctionParameter");
  if (!parameters || arity > parameters.length ||
    parameters.slice(arity).some(parameter => !parameter.getChild("DefaultValue"))) return undefined;
  const type = text(module,node.getChild("ReturnType")?.getChild("TypeName"));
  const matching = module.root.getChildren("ClassDeclaration").filter(decl => name(module,decl) === type);
  const record = matching[0];
  if (matching.length !== 1 || !record || !record.getChild("Modifiers")?.getChildren("Modifier")
    .some(modifier => text(module,modifier) === "data") || record.getChild("ClassBody")) return undefined;
  const fields = record.getChild("PrimaryConstructor")?.getChild("ClassParameters")?.getChildren("ClassParameter");
  const position = fields?.findIndex(field => field.getChild("val") && name(module,field) === property) ?? -1;
  if (position < 0) return undefined;
  const alternatives = returnAlternatives(module,node);
  if (!alternatives?.length) return undefined;
  const paths = [];
  for (const constructor of alternatives) {
    if (constructor.firstChild?.name !== "TypeName" || text(module,constructor.firstChild) !== type) return undefined;
    const argument = args(constructor)?.[position];
    if (argument?.name !== "String") return undefined;
    const address = literalRoute(text(module,argument));
    if (!address) return undefined;
    paths.push({ address, line: lineAt(module,argument.from) });
  }
  return paths;
}

function lineAt(module: Module, index: number) {
  return module.text.slice(0,index).split("\n").length;
}

export interface KotlinPathCandidate {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly addresses: readonly { readonly address:string; readonly path:string; readonly line:number }[];
}

/** Source-level address candidates. Verb, runtime origin and compiler linkage
 * remain separate proofs. This never contributes an HTTP graph edge. */
export function kotlinPathCandidates(sources: readonly KotlinSource[]): readonly KotlinPathCandidate[] {
  const modules: Module[] = sources.flatMap(source => {
    const sourceSet = /^(.*\/src\/(?:main|test|androidTest))\/(?:kotlin|java)\//u.exec(source.path)?.[1];
    if (!sourceSet) return [];
    const root = parser.parse(source.text).topNode;
    const namespace = /^package\s+([\w.]+)\s*$/mu.exec(source.text)?.[1] ?? "";
    return [{ ...source,root,namespace,sourceSet }];
  });
  const declarations = new Map<string,Callable[]>();
  const key = (module: Module, qualified: string) => module.sourceSet + "\0" + qualified;
  for (const module of modules) {
    for (const node of module.root.getChildren("FunctionDeclaration")) {
      const signature = key(module,[module.namespace,name(module,node)].filter(Boolean).join("."));
      const entries = declarations.get(signature) ?? [];
      entries.push({module,node});
      declarations.set(signature,entries);
    }
  }
  const results: KotlinPathCandidate[] = [];
  for (const module of modules) {
    const imports = module.root.getChildren("ImportHeader").map(node =>
      /^import\s+([\w.]+)(?:\s+as\s+(\w+))?\s*$/u.exec(text(module,node)));
    if (imports.some(value => value === null)) continue;
    visit(module.root,node => {
      if (node.name !== "FunctionDeclaration" || results.length >= 24) return;
      const body = node.getChild("Block");
      if (!body) return false;
      const bindings = new Map<string,SyntaxNode[]>();
      const consumers: SyntaxNode[] = [];
      const complete = visit(body,child => {
        if (child.type.isError) return;
        if (["PropertyDeclaration","FunctionParameter","LambdaParameter","FunctionDeclaration"].includes(child.name)) {
          const label = name(module,child);
          const bucket = bindings.get(label) ?? [];
          bucket.push(child);
          bindings.set(label,bucket);
          if (child.name === "FunctionDeclaration") return false;
        }
        if (child.name === "Call") consumers.push(child);
      },12_000);
      if (!complete) return false;
      const parameterNames = new Set(node.getChild("FunctionParameters")?.getChildren("FunctionParameter").map(p => name(module,p)));
      const classBody = node.parent?.name === "ClassBody" ? node.parent : undefined;
      const members = new Set(classBody ? children(classBody).map(member => name(module,member)) : []);
      for (const consumer of consumers) for (const argument of args(consumer) ?? []) {
        if (results.length >= 24 || argument.name !== "MemberAccess" ||
            argument.firstChild?.name !== "Identifier" || !argument.getChild(".")) continue;
        const bucket = bindings.get(text(module,argument.firstChild));
        if (bucket?.length !== 1) continue;
        const local = bucket[0]!;
        const declarationScope = local.parent;
        if (!local.getChild("val") || local.to >= argument.from ||
            (declarationScope?.name !== "Block" && declarationScope?.name !== "Lambda")) continue;
        let scope = argument.parent;
        while (scope && (scope.from !== declarationScope.from || scope.to !== declarationScope.to) &&
          scope.name !== "Lambda") scope = scope.parent;
        if (!scope || scope.from !== declarationScope.from || scope.to !== declarationScope.to) continue;
        const initializer = local.getChild("PropertyInit")?.lastChild;
        if (initializer?.name !== "Call" || initializer.firstChild?.name !== "Identifier") continue;
        const fn = text(module,initializer.firstChild);
        const actual = args(initializer);
        if (!actual || bindings.has(fn) || parameterNames.has(fn) || members.has(fn)) continue;
        const alias = imports.filter(value => (value?.[2] ?? value?.[1]?.split(".").at(-1)) === fn);
        if (alias.length > 1) continue;
        const qualified = alias[0]?.[1] ?? [module.namespace,fn].filter(Boolean).join(".");
        const candidates = declarations.get(key(module,qualified));
        if (candidates?.length !== 1) continue;
        const factory = candidates[0]!;
        if (factory.module !== module && /\bprivate\b/u.test(text(factory.module,factory.node.getChild("Modifiers")))) continue;
        const paths = returnedPaths(factory,text(module,argument.getChild("PropertyName")),actual.length);
        if (!paths?.length) continue;
        const line = lineAt(module,argument.from);
        const column = argument.from - module.text.lastIndexOf("\n",argument.from-1);
        results.push({path:module.path,line,column,addresses:paths.map(item => ({...item,path:factory.module.path}))});
      }
      return false;
    });
  }
  return results;
}
