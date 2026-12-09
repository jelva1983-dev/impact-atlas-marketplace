import { parser } from "@codincod/codemirror-lang-kotlin";
import type { DependencyEdge, EntityId, GraphEntity, SourceLocation } from "../domain/index.js";
import { stableId } from "../infrastructure/hash.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import type { AtlasIndex } from "./atlas-engine.js";
import { getDirectionalGraphEdgeIndex, getGraphEntityQueryIndex } from "./graph-query-index.js";

type Node = ReturnType<typeof parser.parse>["topNode"];
type Binding = { declaration: Node; annotation?: Node | null };
const maxCandidateFiles = 32;
const byteLimit = 1024 * 1024;
const totalByteLimit = 4 * 1024 * 1024;
const condition = "kotlin-typed-receiver";

function nodeText(source: string, node: Node) {
  return source.slice(node.from, node.to);
}

function annotation(node: Node) {
  return node.getChild("TypeName") ?? node.getChild("NullableType")?.getChild("TypeName") ?? null;
}

function bindingAt(source: string, site: Node, name: string): Binding | undefined {
  const named = (node: Node) => node.getChildren("Definition").some(child => nodeText(source, child) === name);
  const local = (node: Node) => named(node) || (!!node.getChild("MultiVariable") && named(node.getChild("MultiVariable")!));
  for (let scope = site.parent; scope; scope = scope.parent) {
    if (scope.name === "Block" || scope.name === "Lambda" || scope.name === "ClassBody") {
      const declarations = scope.getChildren("PropertyDeclaration")
        .filter(node => (scope!.name === "ClassBody" || node.from < site.from) && local(node));
      const declaration = declarations.at(-1);
      if (declaration) return { declaration, ...(declarations.length === 1 ? { annotation: annotation(declaration) } : {}) };
      if (scope.name === "ClassBody" && scope.parent?.name !== "ObjectLiteral") return undefined;
      const parameters = scope.getChild("LambdaParameters");
      if (parameters && named(parameters)) return { declaration: parameters };
    } else if (scope.name === "FunctionDeclaration" || scope.name === "SecondaryConstructor") {
      const declaration = scope.getChild("FunctionParameters")?.getChildren("FunctionParameter").find(named);
      if (declaration) return { declaration, annotation: annotation(declaration) };
    } else if (["CatchBlock", "ForStatement", "WhenSubject"].includes(scope.name) && local(scope)) {
      return { declaration: scope };
    }
  }
  return undefined;
}

function imports(tree: Node, text: string) {
  const result = new Map<string, Set<string>>();
  for (const header of tree.getChildren("ImportHeader")) {
    const match = /^import\s+([\w.]+)(?:\s+as\s+([\w]+))?\s*;?$/u.exec(nodeText(text, header).trim());
    if (!match) continue;
    const target = match[1]!;
    const alias = match[2] ?? target.split(".").at(-1)!;
    const names = result.get(alias) ?? new Set<string>();
    names.add(target);
    result.set(alias, names);
  }
  return result;
}

function qualifiedType(tree: Node, text: string, localImports: ReadonlyMap<string, Set<string>>, binding: Binding) {
  if (!binding.annotation) return undefined;
  const spelling = nodeText(text, binding.annotation).replace(/\s/gu, "");
  if (!/^[\w.]+$/u.test(spelling)) return undefined;
  if (spelling.includes(".")) return spelling;
  for (let scope = binding.declaration.parent; scope; scope = scope.parent) {
    const typeParameters = scope.getChild("TypeParameters");
    if (typeParameters && new RegExp(`(?:^|[^\\w])${spelling}(?:$|[^\\w])`, "u").test(nodeText(text, typeParameters)))
      return undefined;
  }
  const explicit = localImports.get(spelling);
  if (explicit) return explicit.size === 1 ? explicit.values().next().value : undefined;
  const packageHeader = tree.getChild("PackageHeader");
  const namespace = packageHeader && /^package\s+([\w.]+)/u.exec(nodeText(text, packageHeader))?.[1];
  return namespace ? namespace + "." + spelling : spelling;
}

function position(text: string, node: Node, path: string): SourceLocation {
  const prefix = text.slice(0, node.from);
  return { path, startLine: prefix.split("\n").length, startColumn: node.from - prefix.lastIndexOf("\n") };
}

function receiverSites(text: string, path: string, methods: ReadonlySet<string>) {
  const tree = parser.parse(text).topNode;
  const localImports = imports(tree, text);
  const sites: { type: string; member: string; location: SourceLocation; owner?: SourceLocation }[] = [];
  const stack = [tree];
  let visited = 0;
  while (stack.length && ++visited <= 100_000) {
    const node = stack.pop()!;
    const access = node.name === "Call" ? node.firstChild : undefined;
    if (access?.name === "MemberAccess" && access.firstChild?.name === "Identifier") {
      const member = access.getChild("PropertyName");
      const name = member && nodeText(text, member);
      if (member && name && methods.has(name)) {
        const value = bindingAt(text, access, nodeText(text, access.firstChild));
        const type = value && qualifiedType(tree, text, localImports, value);
        if (type) {
          let scope = node.parent;
          while (scope && scope.name !== "FunctionDeclaration") scope = scope.parent;
          const definition = scope?.getChild("Definition");
          sites.push({ type, member: name, location: position(text, member, path),
            ...(definition ? { owner: position(text, definition, path) } : {}) });
        }
      }
    }
    for (let child = node.lastChild; child; child = child.prevSibling) {
      if (!child.type.isError) stack.push(child);
    }
  }
  return sites;
}

/** Recheck explicitly typed Kotlin receivers in source linked to the selected declaring type. */
export function kotlinReceiverEdges(index: AtlasIndex, targets: readonly GraphEntity[]): ReadonlyMap<EntityId, DependencyEdge[]> {
  const kotlin = targets.filter(entity => entity.kind === "symbol" && entity.attributes.language === "kotlin" &&
    entity.attributes.declarationKind === "FunctionDeclaration" && entity.name.includes("."));
  const result = new Map<EntityId, DependencyEdge[]>();
  if (!kotlin.length || index.scope.overlayFreshness !== "fresh") return result;
  const graph = index.graph;
  const reverse = getDirectionalGraphEdgeIndex(graph, "reverse");
  const { entityById, entitiesByPath, entitiesByName } = getGraphEntityQueryIndex(graph);
  const inputs = new Map(index.workspace.inputs.filter(input => input.state === "present").map(input => [input.path, input]));
  const methods = new Set(kotlin.map(target => target.name.split(".").at(-1)!));
  const checkedSources = new Map<string, ReturnType<typeof receiverSites>>();
  let bytes = 0;
  function readSites(file: string) {
    const cached = checkedSources.get(file);
    if (cached) return cached;
    const input = inputs.get(file);
    const available = Math.min(byteLimit, totalByteLimit - bytes);
    const read = input && available > 0 && readBoundedWorkspaceUtf8(input, index.workspace.identity.root, available);
    if (!read || !("text" in read)) {
      checkedSources.set(file, []);
      return [];
    }
    bytes += read.buffer.byteLength;
    const sites = receiverSites(read.text, file, methods);
    checkedSources.set(file, sites);
    return sites;
  }
  for (const target of kotlin) {
    const type = reverse.get(target.id)?.filter(edge => edge.relation === "contains")
      .map(edge => entityById.get(edge.source)).find(entity => entity?.attributes.declarationKind === "ClassDeclaration");
    const { path, namespace, sourceRootProject } = type?.attributes ?? {};
    if (!type || typeof path !== "string" || typeof namespace !== "string" || type.name.includes(".") ||
      entitiesByName.get(type.name)?.filter(item => item.kind === "symbol" && item.attributes.namespace === namespace &&
        item.attributes.declarationKind === "ClassDeclaration").length !== 1 ||
      entitiesByName.get(target.name)?.filter(item => item.kind === "symbol" && item.attributes.path === path).length !== 1) continue;
    const method = target.name.split(".").at(-1)!;
    const qualified = namespace ? namespace + "." + type.name : type.name;
    const paths = new Set([path]);
    for (const edge of reverse.get(type.id) ?? []) {
      if (edge.relation !== "imports" && edge.relation !== "references") continue;
      for (const proof of edge.evidence) {
        if (!proof.stale && proof.location?.path.endsWith(".kt") && index.scope.profiles.includes(proof.profile))
          paths.add(proof.location.path);
      }
    }
    if (typeof sourceRootProject === "string") for (const [file, declarations] of entitiesByPath) {
      if (file.endsWith(".kt") && declarations.some(item => item.kind === "file" &&
        item.attributes.namespace === namespace && item.attributes.sourceRootProject === sourceRootProject)) paths.add(file);
    }
    for (const file of [...paths].slice(0, maxCandidateFiles)) {
      for (const site of readSites(file)) {
        if (site.type !== qualified || site.member !== method) continue;
        const entities = entitiesByPath.get(file) ?? [];
        const owner = site.owner && entities.find(item => item.kind === "symbol" &&
          item.attributes.declarationKind === "FunctionDeclaration" && item.attributes.startLine === site.owner?.startLine &&
          item.attributes.startColumn === site.owner?.startColumn);
        const caller = owner ?? entities.find(item => item.kind === "file");
        if (!caller) continue;
        for (const [source, relation] of [[caller, "may_call"],
          [entities.find(item => item.kind === "test"), "tests"]] as const) {
          if (!source || reverse.get(target.id)?.some(edge => edge.source === source.id && edge.relation === relation &&
            edge.evidence.some(proof => !proof.stale && proof.location?.path === file &&
              proof.location.startLine === site.location.startLine && proof.location.startColumn === site.location.startColumn))) continue;
          const edge: DependencyEdge = {
            id: stableId("edge", JSON.stringify([condition, source.id, target.id, site.location])),
            source: source.id, target: target.id, relation, directed: true, condition,
            evidence: index.scope.profiles.map(profile => ({
              kind: "inferred", confidence: "may", provenance: "static_source", profile,
              extractorId: condition, extractorVersion: "1", revision: index.scope.revision, validFrom: index.scope.generatedAt,
              stale: false, location: site.location, detail: "The receiver's declared Kotlin type identifies this member; runtime dispatch can select an override."
            }))
          };
          const edges = result.get(target.id) ?? [];
          edges.push(edge);
          result.set(target.id, edges);
        }
      }
    }
  }
  return result;
}

export function withKotlinReceiverEvidence(index: AtlasIndex, targets: readonly GraphEntity[]): AtlasIndex {
  const edges = [...kotlinReceiverEdges(index, targets).values()].flat();
  return edges.length ? { ...index, graph: { ...index.graph, edges: [...index.graph.edges, ...edges] } } : index;
}
