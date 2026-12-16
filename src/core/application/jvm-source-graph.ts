import { androidHttpObservation, androidNetworkImports, type AndroidHttpObservation } from "./android-http-sites.js";
import { kotlinHttpFacts, type KotlinHttpFacts } from "./kotlin-http.js";
import { ANDROID_HTTP_CONTRACT_CONDITION, kotlinHttpContractChecks, type KotlinHttpContractCheck } from "./kotlin-http-contract-tests.js";
import { androidServiceAssociations } from "./android-service-association.js";
import { recoverKotlinDelegatedObjects } from "./kotlin-delegated-object-recovery.js";
import { parser as kotlin } from "@codincod/codemirror-lang-kotlin";
import { parser as java } from "@lezer/java";
import type { AnalysisProfile, Evidence, GraphEntity, ParseFailure, RelationKind, SourceLocation } from "../domain/index.js";
import type { InMemoryGraphBuilder } from "../graph/in-memory-graph.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import type { GitWorkspaceSnapshot, WorkspaceInput } from "../workspace/git-workspace.js";
import { fileKey, symbolKey, testKey } from "./graph-keys.js";

export const JVM_SOURCE_ID = "jvm-source";
export const JVM_SOURCE_VERSION = "0.6.1";

type SyntaxTree = ReturnType<typeof kotlin.parse>;
type SyntaxNode = SyntaxTree["topNode"];
type Site = { name: string; location: SourceLocation };
type JavaTypeAccess = "public" | "package" | "private";
type Declaration = Site & { kind: string; owner?: string; staticNestedTypeAccess?: JavaTypeAccess };
type Reference = Site & { owner: Declaration; member?: string; localType?: string; staticType?: string };
interface FileFacts {
  path: string;
  namespace: string;
  declarations: Declaration[];
  imports: (Site & { alias: string })[];
  references: Reference[];
  http?: KotlinHttpFacts;
  contractChecks?: readonly KotlinHttpContractCheck[];
  observations?: AndroidHttpObservation[];
  issue?: string;
}

const typeDeclarations = new Set(["ClassDeclaration", "InterfaceDeclaration", "ObjectDeclaration",
  "EnumDeclaration", "RecordDeclaration", "AnnotationTypeDeclaration"]);
const functions = new Set(["FunctionDeclaration", "MethodDeclaration", "ConstructorDeclaration"]);
const sourceLimit = 2 * 1024 * 1024;
const totalLimit = 64 * 1024 * 1024;
// Bound each declaration independently. A large suite may spend at most
// three windows in aggregate, even when it contains thousands of tiny tests.
const declarationBudget = 200_000;
const maxNodesPerFile = 3 * declarationBudget;

type KotlinRecovery = { from: number; to: number; text: string };
const kotlinHardKeywords = new Set([
  "as", "break", "class", "continue", "do", "else", "false", "for", "fun", "if", "in", "interface",
  "is", "null", "object", "package", "return", "super", "this", "throw", "true", "try", "typealias",
  "typeof", "val", "var", "when", "while"
]);

function isKotlinLabelIdentifier(value: string): boolean {
  return /^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(value) && !kotlinHardKeywords.has(value);
}

function kotlinParseErrors(tree: ReturnType<typeof kotlin.parse>): number | undefined {
  let visited = 0;
  let errors = 0;
  tree.iterate({ enter(ref) {
    if (++visited > maxNodesPerFile) return false;
    if (ref.type.isError) errors++;
  } });
  return visited <= maxNodesPerFile ? errors : undefined;
}

function kotlinBareSetterCall(tree: ReturnType<typeof kotlin.parse>, offset: number): boolean {
  const identifier = tree.resolveInner(offset + 3, -1);
  const call = identifier.parent;
  if (identifier.name !== "Identifier" || identifier.from !== offset || identifier.to !== offset + 3 ||
      call?.name !== "Call" || call.from !== offset || call.parent?.name !== "ExpressionStatement") return false;
  const argumentsNode = call.getChild("ArgumentList");
  // A property setter cannot have two value arguments.
  if (!argumentsNode || argumentsNode.getChildren("Argument").length < 2 || argumentsNode.lastChild?.name !== ")") return false;
  for (let child = argumentsNode.firstChild; child; child = child.nextSibling) {
    if (child.type.isError) return false;
  }
  return call.parent.parent?.name === "Block" || call.parent.parent?.name === "Lambda";
}

function recoverKotlinSetterCalls(text: string, original: ReturnType<typeof kotlin.parse>) {
  const unchanged = { text, tree: original };
  const starts = Array.from(text.matchAll(/(?<![\p{ID_Continue}$.`])set(?=[ \t]*\()/gu), match => match.index);
  if (!starts.length || starts.length > maxNodesPerFile) return unchanged;
  const errors = kotlinParseErrors(original);
  if (!errors) return unchanged;
  // An ordinary identifier preserves the statement shape and its source offsets.
  // Retain only positions that parse as standalone calls in the resulting tree.
  const rewrite = (offsets: readonly number[]) => {
    const units = text.split("");
    for (const offset of offsets) units[offset] = "x";
    return units.join("");
  };
  const trial = kotlin.parse(rewrite(starts));
  const calls = starts.filter(offset => kotlinBareSetterCall(trial, offset) && !kotlinBareSetterCall(original, offset));
  if (!calls.length) return unchanged;
  const recoveredText = rewrite(calls);
  const tree = kotlin.parse(recoveredText);
  const after = kotlinParseErrors(tree);
  return after !== undefined && after < errors && calls.every(offset => kotlinBareSetterCall(tree, offset))
    ? { text: recoveredText, tree } : unchanged;
}

function kotlinArgumentLabel(text: string, error: SyntaxNode): { patch: KotlinRecovery; lambdaAt: number } | undefined {
  if (text.slice(error.from, error.to) !== "@") return undefined;
  const parent = error.parent;
  const named = parent?.name === "Argument";
  const identifier = named ? error.prevSibling : parent;
  const call = named ? undefined : identifier?.parent;
  const argument = named ? parent : call?.parent;
  if (identifier?.name !== "Identifier" || argument?.name !== "Argument" || argument.parent?.name !== "ArgumentList" ||
      (named ? identifier.to !== error.from : call?.name !== "Call" || call.from !== identifier.from ||
        identifier.to !== error.to) ||
      !isKotlinLabelIdentifier(text.slice(identifier.from, error.from))) return undefined;
  const next = /[ \t\f\r\n]*(?=\{)/uy;
  next.lastIndex = error.to;
  if (!next.test(text)) return undefined;
  return {
    patch: { from: identifier.from, to: error.to, text: " ".repeat(error.to - identifier.from) },
    lambdaAt: next.lastIndex
  };
}

function kotlinArgumentLambdaAt(tree: ReturnType<typeof kotlin.parse>, offset: number): boolean {
  const open = tree.resolveInner(offset + 1, -1);
  const lambda = open.parent;
  const argument = lambda?.parent;
  const list = argument?.parent;
  return open.from === offset && open.name === "{" && lambda?.name === "Lambda" && lambda.lastChild?.name === "}" &&
    argument?.name === "Argument" && list?.name === "ArgumentList" && list.lastChild?.name === ")";
}

function parseKotlinBase(text: string) {
  const recovered = recoverKotlinSetterCalls(text, kotlin.parse(text));
  const original = recovered.tree;
  const possibleLabel = /@\s*\{/u.test(text);
  const possibleFraction = /(?:^|[^\d.]|\.\.)\.\d/u.test(text);
  const possibleComparison = /<[ \t]*\d/u.test(text);
  if (!possibleLabel && !possibleFraction && !possibleComparison) return original;
  const replacements: KotlinRecovery[] = [];
  const comparisons = new Map<number, KotlinRecovery>();
  const argumentLabels = new Map<number, KotlinRecovery>();
  let visited = 0;
  original.iterate({ enter(ref) {
    if (++visited > maxNodesPerFile) return false;
    if (!ref.type.isError) return;
    const node = ref.node;
    const label = node.prevSibling;
    // The grammar recovers a valid labeled trailing lambda as an infix call.
    if (possibleLabel && node.parent?.name === "InfixCall" && label?.name === "InfixName" &&
      node.nextSibling?.name === "Lambda" && label.to === node.from &&
      text.slice(node.from, node.to) === "@" &&
      /^[ \t\f\r\n]*$/u.test(text.slice(node.to, node.nextSibling.from)) &&
      isKotlinLabelIdentifier(text.slice(label.from, label.to))) {
      replacements.push({from: label.from, to: node.to, text: " ".repeat(node.to - label.from)});
    } else if (possibleLabel && text.slice(node.from, node.to) === "@") {
      const argumentLabel = kotlinArgumentLabel(text, node);
      if (argumentLabel) argumentLabels.set(argumentLabel.lambdaAt, argumentLabel.patch);
    } else if (possibleFraction) {
      const fraction = leadingKotlinFraction(text, node);
      if (fraction) replacements.push(fraction);
    }
    if (possibleComparison && node.parent?.name === "TypeArguments" && label?.name === "TypeArgsStart" &&
        text.slice(label.from, label.to) === "<" && /^[ \t]*$/u.test(text.slice(label.to, node.from)) &&
        /^[0-9]/u.test(text[node.from] ?? "") &&
        !/^\d[\w.]*[ \t]*>/u.test(text.slice(node.from, Math.min(text.length, node.from + 256)))) {
      comparisons.set(label.from, {from: label.from, to: label.to, text: ">"});
    }
  }});
  if (visited > maxNodesPerFile) return original;
  const reparse = (patches: KotlinRecovery[]) => {
    if (!patches.length) return original;
    let start = 0;
    const parts: string[] = [];
    for (const replacement of patches.sort((a, b) => a.from - b.from)) {
      if (replacement.from < start) return original;
      parts.push(recovered.text.slice(start, replacement.from), replacement.text);
      start = replacement.to;
    }
    parts.push(recovered.text.slice(start));
    return kotlin.parse(parts.join(""));
  };
  if (argumentLabels.size) {
    // Replace only the parser's copy of the label and check that the lambda
    // remains a complete argument. Evidence and label uses keep their source offsets.
    const candidate = reparse([...replacements, ...argumentLabels.values()]);
    if ([...argumentLabels.keys()].every(offset => kotlinArgumentLambdaAt(candidate, offset))) {
      replacements.push(...argumentLabels.values());
    }
  }
  if (comparisons.size) {
    // The parser can mistake a less-than comparison for generic arguments.
    // Both comparison operators use the same syntax tree shape and source width.
    const candidate = reparse([...replacements, ...comparisons.values()]);
    if ([...comparisons.keys()].every(offset => {
      const operator = candidate.resolveInner(offset + 1, -1);
      const comparison = operator.parent?.parent;
      return operator.from === offset && operator.to === offset + 1 && operator.name === "GreaterOp" &&
        operator.parent?.name === "CompareOp" && comparison?.name === "BinaryExpression" &&
        comparison.getChildren("CompareOp").length === 1 &&
        !(comparison.parent?.name === "BinaryExpression" && comparison.parent.getChild("CompareOp"));
    })) return candidate;
  }
  return reparse(replacements);
}

const kotlinFraction = /\.\d(?:[\d_]*\d)?(?:[eE][+-]?\d(?:[\d_]*\d)?)?[fF]?(?![\p{ID_Continue}$])/uy;
const kotlinFractionContexts = new Set([
  "Argument", "ArgumentList", "AssignmentExpression", "BinaryExpression", "Block", "DefaultValue",
  "FunctionBody", "IfExpression", "IndexedAccess", "JumpExpression", "Lambda", "ParenthesizedExpression",
  "PropertyInit", "RangeExpression", "UnaryExpression", "WhenEntry", "WhenExpression"
]);
function leadingKotlinFraction(text: string, node: SyntaxNode) {
  let from = node.from;
  let operand = node.nextSibling;
  const templateOpen = node.prevSibling;
  const inTemplate = node.parent?.name === "Template" && node.from === node.to &&
    templateOpen?.name === "TemplateOpen" && text.slice(templateOpen.to, from).trim() === "";
  if (node.parent?.name === "MemberAccess") {
    const dot = node.prevSibling;
    const conditional = dot?.prevSibling;
    const missingElse = conditional?.lastChild;
    let keyword = missingElse?.prevSibling;
    while (keyword && ["LineComment", "BlockComment", "DocComment"].includes(keyword.name)) keyword = keyword.prevSibling;
    // An unparsed fractional else body can attach to the whole if expression
    // as an invalid member access. Require the empty else recovery marker.
    if (dot?.name !== "." || dot.to !== from || conditional?.name !== "IfExpression" ||
        !missingElse?.type.isError || missingElse.from !== missingElse.to ||
        keyword?.name !== "else" || missingElse.to !== dot.from) return undefined;
    from = dot.from;
    operand = node.firstChild;
  } else if (!inTemplate && (node.to !== from + 1 || text[from] !== "." ||
             !node.parent || !kotlinFractionContexts.has(node.parent.name))) return undefined;
  kotlinFraction.lastIndex = from;
  const fraction = kotlinFraction.exec(text)?.[0];
  if (!fraction) return undefined;
  const end = from + fraction.length;
  // Parse a token of the same kind and width. Indexers read the actual
  // literal and all source coordinates from the unchanged source text.
  const replacement = {from, to: end, text: fraction.length === 2 ? "0F" : "0." + "0".repeat(fraction.length - 2)};
  if (inTemplate) return replacement;
  while (operand && operand.from === from + 1 && operand.to >= end && !operand.type.isError) {
    if (operand.name === "IntegerLiteral" || operand.name === "FloatLiteral") {
      return operand.to === end ? replacement : undefined;
    }
    operand = operand.firstChild;
  }
}

function recoveredJavaClassLiteral(text: string, error: SyntaxNode): SyntaxNode | undefined {
  const expression = error.parent;
  const type = expression?.firstChild;
  const dot = error.prevSibling;
  if (expression?.name !== "ObjectCreationExpression" || type?.name !== "Identifier" ||
      dot?.name !== "." || type.nextSibling?.from !== dot.from || error.nextSibling ||
      text.slice(error.from, error.to) !== "class") return undefined;
  return type;
}

function javaClassLiteralBinding(text: string, literal: SyntaxNode):
  { kind: "local"; name: string } | { kind: "type_parameter" | "unindexed" | "ordinary" } {
  const name = text.slice(literal.from, literal.to);
  const declarationName = (node: SyntaxNode) => {
    const definition = node.getChild("Definition");
    return definition && text.slice(definition.from, definition.to);
  };
  for (let scope = literal.parent; scope; scope = scope.parent) {
    const parameters = scope.getChild("TypeParameters");
    const typeParameter = parameters?.getChildren("TypeParameter").some(parameter => declarationName(parameter) === name);
    if (scope.name === "Block" || scope.name === "SwitchBlock") {
      for (let child = scope.firstChild; child && child.from < literal.from; child = child.nextSibling) {
        if (typeDeclarations.has(child.name) && declarationName(child) === name) return { kind: "unindexed" };
      }
    }
    if (scope.name === "ClassBody" && scope.parent?.name === "ObjectCreationExpression") return { kind: "unindexed" };
    const body = typeDeclarations.has(scope.name)
      ? scope.getChild("ClassBody") ?? scope.getChild("InterfaceBody") ?? scope.getChild("EnumBody")
      : null;
    if (!body || literal.from < body.from || literal.to > body.to) {
      if (typeParameter) return { kind: "type_parameter" };
      continue;
    }
    const nested = [];
    for (let child = body.firstChild; child; child = child.nextSibling) {
      if (typeDeclarations.has(child.name) && declarationName(child) === name) nested.push(child);
    }
    if (nested.length > 1) return { kind: "unindexed" };
    if (!nested.length) {
      if (typeParameter) return { kind: "type_parameter" };
      if (scope.getChild("Superclass") || scope.getChild("SuperInterfaces") ||
          scope.getChild("ExtendsInterfaces")) return { kind: "unindexed" };
    }
    const target = nested[0] ?? (declarationName(scope) === name ? scope : undefined);
    if (target) {
      const names: string[] = [];
      for (let enclosing: SyntaxNode | null = target; enclosing; enclosing = enclosing.parent) {
        if (!typeDeclarations.has(enclosing.name)) continue;
        const local = declarationName(enclosing);
        if (!local) return { kind: "unindexed" };
        names.unshift(local);
      }
      return { kind: "local", name: names.join(".") };
    }
  }
  return { kind: "ordinary" };
}

function javaStaticNestedTypeAccess(node: SyntaxNode): JavaTypeAccess | undefined {
  const inInterface = (declaration: SyntaxNode) =>
    ["InterfaceDeclaration", "AnnotationTypeDeclaration"].includes(declaration.parent?.parent?.name ?? "");
  if (!node.getChild("Modifiers")?.getChild("static") && !inInterface(node) &&
      !["InterfaceDeclaration", "EnumDeclaration", "RecordDeclaration", "AnnotationTypeDeclaration"].includes(node.name)) {
    return undefined;
  }
  let access: JavaTypeAccess = "public";
  for (let type: SyntaxNode | null = node; type; type = type.parent) {
    if (!typeDeclarations.has(type.name)) continue;
    const modifiers = type.getChild("Modifiers");
    if (modifiers?.getChild("private")) return "private";
    if (!modifiers?.getChild("public") && !inInterface(type)) access = "package";
  }
  return access;
}

// Apply only local, width-preserving grammar disambiguations at parser errors.
// Tokens, source spans and graph names always come from the original text.
// The pinned Lezer Kotlin grammar extends identifiers for these two hard
// keywords. Retry only on an ambiguity and verify the tokenizer contract.
// configure() returns a private copy. Never change the shared parser.
function keywordTrial(text: string, original: SyntaxTree) {
  type Specializer = (word:string, stack:unknown)=>number;
  const trial = kotlin.configure({}) as typeof kotlin & {specializers?: Specializer[]};
  const specialize = trial.specializers?.[0];
  if (!specialize || trial === kotlin || trial.specializers?.length !== 1) return original;
  const ids = new Map<string,number>();
  for (const word of ["do", "when"]) {
    const code = specialize(word, null);
    if (!(code & 1) || trial.nodeSet.types[code >> 1]?.name !== word) return original;
    ids.set(word,code-1);
  }
  trial.specializers = [(word, stack) => ids.get(word) ?? specialize(word,stack)];
  return trial.parse(text);
}

function parseKotlin(text: string, recoveredBodies?:Set<number>) {
  const tree = parseKotlinBase(text);
  const patches = new Map<number,KotlinRecovery>();
  const place=(from:number, token:string) => patches.set(from,{from,to:from+token.length,text:token});
  let errors=0, visited=0, keyword=false, delegated=false;
  tree.iterate({enter(ref) {
    if (++visited>maxNodesPerFile || patches.size>256) return false;
    if (!ref.type.isError) return;
    errors++;
    const node=ref.node, parent=node.parent;
    if (!parent) return;
    if (parent.name==="ObjectLiteral" || parent.name==="ClassBody") delegated=true;
    if ((parent.name==="Block" && text.startsWith("while",node.from)) ||
        (parent.name==="Call" && text.startsWith("->",node.from))) keyword=true;
    const before=text.slice(Math.max(0,node.from-100),node.from);
    const after=text.slice(node.from,node.from+40);
    if (parent.name==="String" && /[(*,\-+\/]$/u.test(before) && /^\.\d/u.test(after)) {
      kotlinFraction.lastIndex=node.from;
      const literal=kotlinFraction.exec(text)?.[0];
      if (literal) place(node.from,literal.length===2?"0F":"0."+"0".repeat(literal.length-2));
    } else if (parent.name==="JumpExpression" && parent.parent?.name==="ElvisExpression" &&
        /^return(?:@[a-zA-Z_]\w*)?$/u.test(text.slice(parent.from,node.from)) && /^[,)]/u.test(after)) {
      place(parent.from,"null".padEnd(node.from-parent.from));
    } else if ((parent.name==="PropertyDeclaration" || parent.name==="FunctionDeclaration") && parent.parent?.name==="ClassBody" &&
        /^set\b[ \t]*(?:\r?\n|;|\})/u.test(after) && /;[ \t]*private[ \t]+$/u.test(before)) {
      place(node.from-before.length+before.lastIndexOf(";"),"\n");
    } else if (parent.name==="TypeArguments" && parent.parent?.name==="CallableReference" &&
        /^<[ \t]*[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*[ \t]*$/u.test(text.slice(parent.from,node.from)) &&
        /^(?:&&|\|\||\*[ \t]*\d)/u.test(after)) {
      place(parent.from,">");
    }
  }});
  if (recoveredBodies && delegated && errors && visited<=maxNodesPerFile) {
    // When the delegate is a bare name the grammar may take the entire class
    // body as a trailing lambda. Preserve supertype and original body offsets.
    tree.iterate({enter(ref) {
      if (ref.name!=="DelegatedSuperType" || patches.size>=256) return;
      const node=ref.node, by=node.getChild("by"), call=node.lastChild;
      if (!by || call?.name!=="Call" || call.firstChild?.name!=="Identifier" ||
          call.lastChild?.name!=="TrailingLambda" || call.firstChild.nextSibling?.name!=="TrailingLambda" ||
          node.parent?.parent?.name!=="ObjectLiteral") return;
      const fragment=text.slice(by.from,call.firstChild.to);
      if (/^by[ \t]+[A-Za-z_]\w*$/u.test(fragment) &&
          /^\s*\{\s*(?:override|private|public|protected|internal)\b/u.test(text.slice(call.firstChild.to,call.firstChild.to+120)))
        {
          recoveredBodies.add(call.lastChild.from);
          place(by.from," ".repeat(fragment.length));
        }
    }});
  }
  if ((!patches.size && !keyword) || visited>maxNodesPerFile || patches.size>256) return tree;
  const units=text.split("");
  for (const p of patches.values()) units.splice(p.from,p.text.length,...p.text);
  const copy=units.join("");
  const trial=keyword ? keywordTrial(copy,tree) : parseKotlinBase(copy);
  const remaining=kotlinParseErrors(trial);
  return remaining!==undefined && remaining<errors ? trial : tree;
}

function analyze(path: string, text: string): FileFacts {
  if (!path.endsWith(".kt")) return analyzeSyntax(path, text, java.parse(text));
  const tree = parseKotlin(text);
  const original = analyzeSyntax(path, text, tree);
  if (!text.includes("object") || !/\bby\b/u.test(text)) return original;
  let recovered = recoverKotlinDelegatedObjects(text, tree, parseKotlin, maxNodesPerFile);
  if (!recovered && original.issue) {
    const bodies=new Set<number>();
    const fallback=parseKotlin(text,bodies);
    if (!bodies.size || kotlinParseErrors(fallback)!==0) return original;
    const verified=new Set<number>();
    fallback.iterate({enter(n) {
      if(n.name==="ClassBody" && n.node.parent?.name==="ObjectLiteral" && bodies.has(n.from))
        verified.add(n.from);
    }});
    if (verified.size!==bodies.size) return original;
    recovered={tree:fallback,bodies};
  }
  if (!recovered) return original;
  const candidate = analyzeSyntax(path, text, recovered.tree, recovered.bodies);
  const position = ({ kind, location }: Declaration) => `${kind}:${location.startLine}:${location.startColumn}`;
  const declarations = new Map(candidate.declarations.map(declaration => [position(declaration), declaration]));
  if (candidate.namespace !== original.namespace || declarations.size !== candidate.declarations.length ||
      original.declarations.some(declaration => !declarations.has(position(declaration)))) return original;

  // Recover declaration scopes without inferring bindings for newly visible Kotlin receivers.
  candidate.imports = original.imports;
  candidate.references = original.references.map(reference => ({
    ...reference,
    owner: declarations.get(position(reference.owner))!
  }));
  if (original.observations) {
    const observationKey = ({ owner: _owner, ...request }: AndroidHttpObservation) => JSON.stringify(request);
    const observations = new Map(candidate.observations?.map(observation => [observationKey(observation), observation]));
    candidate.observations = original.observations.map(observation => observations.get(observationKey(observation)) ?? observation);
  } else delete candidate.observations;
  if (original.http) candidate.http = original.http;
  else delete candidate.http;
  return candidate;
}

function analyzeSyntax(path: string, text: string, tree: SyntaxTree, recoveredBodies?: ReadonlySet<number>): FileFacts {
  const isKotlin = path.endsWith(".kt");
  const sourceSet = /(?:^|\/)src\/([^/]+)\/(?:java|kotlin)\//u.exec(path)?.[1];
  const androidSource = !!sourceSet && !/test|fixture|benchmark/iu.test(sourceSet);
  const lines = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines.push(i + 1);
  function location(node: SyntaxNode): SourceLocation {
    let low = 0, high = lines.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (lines[mid]! <= node.from) low = mid;
      else high = mid;
    }
    return { path, startLine: low + 1, startColumn: node.from - lines[low]! + 1 };
  }
  const token = (node: SyntaxNode) => text.slice(node.from, node.to);
  const file: FileFacts = { path, namespace: "", declarations: [], imports: [], references: [] };
  const header = tree.topNode.getChild(isKotlin ? "PackageHeader" : "PackageDeclaration");
  const qualified = "[A-Za-z_$][A-Za-z0-9_$]*(?:\\s*\\.\\s*[A-Za-z_$][A-Za-z0-9_$]*)*";
  if (header) {
    const match = new RegExp("^package\\s+(" + qualified + ")\\s*;?$", "u").exec(token(header));
    if (!match) { file.issue = "Unsupported package declaration at line " + location(header).startLine; return file; }
    file.namespace = match[1]!.replace(/\s/gu, "");
  }
  const importPattern = new RegExp("^import\\s+(" + qualified + ")(?:\\s+as\\s+([\\w$]+))?\\s*;?$", "u");
  const javaStaticImports = new Map<string, Set<string>>();
  let javaStaticImportUncertain = false;
  for (const node of tree.topNode.getChildren(isKotlin ? "ImportHeader" : "ImportDeclaration")) {
    const source = token(node);
    if (!isKotlin && (node.getChild("static") || /^import\s+static\b/u.test(source))) {
      if (node.getChild("Asterisk")) continue;
      const target = node.getChild("ScopedIdentifier");
      const terminal = target?.lastChild;
      if (target && terminal?.name === "Identifier") {
        const alias = token(terminal);
        const names = javaStaticImports.get(alias) ?? new Set<string>();
        names.add(token(target).replace(/\s/gu, ""));
        javaStaticImports.set(alias, names);
      } else javaStaticImportUncertain = true;
      continue;
    }
    const match = importPattern.exec(source);
    if (!match) continue;
    const name = match[1]!.replace(/\s/gu, "");
    file.imports.push({ name, alias: match[2] ?? name.split(".").at(-1)!, location: location(node) });
  }
  const httpOwners = new Map<number,string>();
  const stack: { node: SyntaxNode; owner?: Declaration; insideRecoveredBody?: boolean }[] = [{ node: tree.topNode }];
  let visited = 0;
  let currentDeclaration = 0;
  while (stack.length) {
    const frame = stack.pop()!;
    const { node } = frame;
    let owner = frame.owner;
    if (functions.has(node.name) && node.parent?.name === "ClassBody") currentDeclaration = 0;
    if (++visited > maxNodesPerFile || ++currentDeclaration > declarationBudget) {
      file.issue = "Traversal node budget reached at line " + location(node).startLine;
      break;
    }
    if (node.type.isError) {
      if (node.parent?.name === "DelegationSpecifiers" && recoveredBodies?.has(node.from)) continue;
      const literal = isKotlin ? undefined : recoveredJavaClassLiteral(text, node);
      if (literal !== undefined) {
        const binding = javaClassLiteralBinding(text, literal);
        if (binding.kind === "type_parameter") {
          file.issue ??= "Java class literal selects a type parameter at line " + location(literal).startLine;
        } else if (owner && binding.kind === "local") {
          file.references.push({ name: token(literal), owner, location: location(literal), localType: binding.name });
        } else if (owner && binding.kind === "ordinary" && !javaStaticImportUncertain) {
          const name = token(literal);
          const staticImports = javaStaticImports.get(name);
          const [staticType] = staticImports ?? [];
          if (staticImports === undefined || (staticImports.size === 1 && staticType &&
              file.imports.every(imported => imported.alias !== name || imported.name === staticType))) {
            file.references.push({ name, owner, location: location(literal), ...(staticType ? { staticType } : {}) });
          }
        }
        continue;
      }
      file.issue ??= "Grammar recovery in " + (node.parent?.name || "source") + " at line " + location(node).startLine;
      continue;
    }
    const insideRecoveredBody = frame.insideRecoveredBody || recoveredBodies?.has(node.from);
    if (insideRecoveredBody && node.name === "ClassBody" && node.parent?.name === "ObjectLiteral") {
      const object = node.parent.getChild("object");
      if (object) {
        const at = location(object);
        const local = `object@${at.startLine}:${at.startColumn}`;
        owner = { name: owner ? owner.name + "." + local : local, kind: "ObjectLiteral",
          ...(owner ? { owner: owner.name } : {}), location: at };
        file.declarations.push(owner);
        if (androidSource) httpOwners.set(node.from, owner.name);
      }
    }
    const top = node.parent?.parent === null;
    const member = node.parent?.name === "ClassBody" || node.parent?.name === "InterfaceBody";
    if (typeDeclarations.has(node.name) || functions.has(node.name)) {
      const companion = isKotlin && node.name === "ObjectDeclaration" &&
        node.getChild("Modifiers")?.getChildren("Modifier").some(m => token(m) === "companion");
      const declared = node.getChild("Definition");
      const definition = declared ?? (companion ? node.getChild("object") : null);
      if (!definition || !(top || member) || (!top && !owner)) continue;
      const name = declared ? token(declared) : "Companion";
      if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)) continue;
      const local: string = owner ? owner.name + "." + name : name;
      const staticNestedTypeAccess = !isKotlin && member && typeDeclarations.has(node.name)
        ? javaStaticNestedTypeAccess(node) : undefined;
      owner = { name: local, kind: node.name, ...(owner ? { owner: owner.name } : {}), location: location(definition),
        ...(staticNestedTypeAccess ? { staticNestedTypeAccess } : {}) };
      file.declarations.push(owner);
      if (androidSource) httpOwners.set(node.from,local);
    }
    // Restrict references to type positions and a simple named receiver at a call site.
    if (owner && node.name === "TypeName" && (node.prevSibling?.name === ":" ||
      ["ReturnType", "FieldDeclaration", "FormalParameter", "LocalVariableDeclaration"].includes(node.parent?.name ?? ""))) {
      file.references.push({ name: token(node), owner, location: location(node) });
    }
    if (owner && (node.name === "Call" || node.name === "MethodInvocation")) {
      const receiver = isKotlin ? node.firstChild?.getChild("TypeName") : node.firstChild;
      const method = isKotlin ? node.firstChild?.getChild("PropertyName") : node.getChild("MethodName");
      if (receiver && method && (isKotlin ? node.firstChild?.name === "MemberAccess" :
          receiver.name === "Identifier" && receiver.nextSibling?.name === ".")) {
        file.references.push({ name: token(receiver), member: token(method), owner, location: location(method) });
      }
    }
    for (let child = node.lastChild; child; child = child.prevSibling) {
      stack.push({ node: child, ...(owner ? { owner } : {}), ...(insideRecoveredBody ? { insideRecoveredBody } : {}) });
    }
  }
  if (androidSource) {
    const network = androidNetworkImports(text);
    const work: {node:SyntaxNode; owner:string}[] = [{node:tree.topNode,owner:""}];
    let count=0;
    while (work.length) {
      if (++count>maxNodesPerFile) { file.issue ??= "Android HTTP syntax observation budget reached"; break; }
      const next=work.pop()!;
      const owner=httpOwners.get(next.node.from) ?? next.owner;
      const observation=androidHttpObservation(next.node,text,owner,location,network);
      if (observation) (file.observations ??= []).push(observation);
      for (let child=next.node.lastChild;child;child=child.prevSibling) work.push({node:child,owner});
    }
  }
  if (isKotlin && visited <= maxNodesPerFile && androidSource)
    file.http = kotlinHttpFacts(tree.topNode, text, location);
  if (isKotlin && visited <= maxNodesPerFile && (sourceSet === "test" || sourceSet === "androidTest"))
    file.contractChecks = kotlinHttpContractChecks(tree.topNode, text, location);
  return file;
}

export function contributeJvmSources(builder: InMemoryGraphBuilder, workspace: GitWorkspaceSnapshot,
  inputs: readonly WorkspaceInput[], profiles: readonly AnalysisProfile[]) {
  const files: FileFacts[] = [];
  const failures: ParseFailure[] = [];
  const claimed = new Set<string>();
  let remaining = totalLimit;
  let truncated = false;
  for (const input of inputs) {
    const source = readBoundedWorkspaceUtf8(input, workspace.identity.root, Math.min(sourceLimit, remaining));
    if (!("text" in source)) {
      truncated ||= source.code === "input_too_large";
      failures.push({ path: input.path, extractorId: JVM_SOURCE_ID, message: source.code });
      continue;
    }
    remaining -= source.buffer.byteLength;
    const file = analyze(input.path, source.text);
    claimed.add(input.path);
    files.push(file);
    if (file.issue) {
      truncated ||= file.issue.includes("budget reached");
      const line = Number(/at line (\d+)/u.exec(file.issue)?.[1]);
      failures.push({ path: input.path, extractorId: JVM_SOURCE_ID, message: file.issue,
        ...(line ? {line} : {}), code: file.issue.includes("budget reached") ? "JVM_NODE_LIMIT" : "JVM_PARSE_GAP" });
    }
  }
  const project = workspace.identity.projectId;
  const byQualified = new Map<string, GraphEntity[]>();
  const byStaticType = new Map<string, { entity: GraphEntity; access: JavaTypeAccess }[]>();
  const byLocal = new Map<FileFacts, Map<string, GraphEntity[]>>();
  const declarationEntities = new Map<Declaration, GraphEntity>();
  const fileNodes = new Map<FileFacts, GraphEntity>();
  const testNodes = new Map<FileFacts, GraphEntity>();
  function append(map: Map<string, GraphEntity[]>, key: string, entity: GraphEntity) {
    const bucket = map.get(key);
    if (bucket) bucket.push(entity); else map.set(key, [entity]);
  }
  function edge(from: GraphEntity, to: GraphEntity, relation: RelationKind, location: SourceLocation, inferred = false) {
    const evidence: Evidence[] = profiles.map((profile) => ({
      kind: inferred ? "inferred" : "resolved", confidence: inferred ? "may" : "confirmed", provenance: "static_source",
      revision: workspace.identity.revision, profile: profile.id, validFrom: workspace.identity.generatedAt,
      extractorId: JVM_SOURCE_ID, extractorVersion: JVM_SOURCE_VERSION, stale: false, location
    }));
    builder.addEdge({ source: from.id, target: to.id, relation, evidence });
  }
  for (const file of files) {
    const layout = /^(?:(.*)\/)?src\/([^/]+)\/(?:java|kotlin)\//u.exec(file.path);
    const attrs = { path: file.path, language: file.path.endsWith(".kt") ? "kotlin" : "java", namespace: file.namespace,
      ...(layout ? { sourceSet: layout[2]!, sourceRootProject: layout[1] ?? "." } : {}) };
    const fileNode = builder.addEntity({ key: fileKey(project, file.path), name: file.path, kind: "file", attributes: attrs });
    fileNodes.set(file, fileNode);
    const local = new Map<string, GraphEntity[]>();
    byLocal.set(file, local);
    if (layout && ["test", "androidTest"].includes(layout[2]!)) {
      const test = builder.addEntity({ key: testKey(project, file.path), name: file.path, kind: "test", attributes: attrs });
      testNodes.set(file, test);
      edge(fileNode, test, "contains", { path: file.path, startLine: 1, startColumn: 1 });
    }
    const counts = new Map<string, number>();
    for (const decl of file.declarations) counts.set(decl.name, (counts.get(decl.name) ?? 0) + 1);
    for (const decl of file.declarations) {
      const entity = builder.addEntity({ key: symbolKey(project, file.path, counts.get(decl.name) === 1 ? decl.name :
        decl.name + "@" + decl.location.startLine + ":" + decl.location.startColumn), name: decl.name, kind: "symbol",
        attributes: { ...attrs, declarationKind: decl.kind, startLine: decl.location.startLine, startColumn: decl.location.startColumn } });
      const parents = decl.owner === undefined ? undefined : local.get(decl.owner);
      edge(parents?.length === 1 ? parents[0]! : fileNode, entity, "contains", decl.location);
      append(local, decl.name, entity);
      declarationEntities.set(decl, entity);
      if (decl.owner === undefined && typeDeclarations.has(decl.kind)) {
        append(byQualified, file.namespace ? file.namespace + "." + decl.name : decl.name, entity);
      }
      if (decl.staticNestedTypeAccess) {
        const qualified = file.namespace ? file.namespace + "." + decl.name : decl.name;
        const declarations = byStaticType.get(qualified) ?? [];
        declarations.push({ entity, access: decl.staticNestedTypeAccess });
        byStaticType.set(qualified, declarations);
      }
    }
  }
  const membersByPath = new Map(files.map((file) => [file.path, byLocal.get(file)!]));
  for (const file of files) {
    const fileNode = fileNodes.get(file)!;
    const test = testNodes.get(file);
    const imports = new Map<string, string[]>();
    for (const item of file.imports) {
      const list = imports.get(item.alias) ?? [];
      list.push(item.name);
      imports.set(item.alias, list);
      const targets = byQualified.get(item.name);
      if (targets?.length === 1) edge(fileNode, targets[0]!, "imports", item.location, true);
    }
    for (const site of file.references) {
      const names = imports.get(site.name) ?? [file.namespace ? file.namespace + "." + site.name : site.name];
      let types: GraphEntity[] | undefined;
      if (site.localType !== undefined) {
        types = byLocal.get(file)?.get(site.localType)?.filter(entity => typeDeclarations.has(String(entity.attributes.declarationKind)));
      } else if (site.staticType !== undefined) {
        const candidates = byStaticType.get(site.staticType);
        const candidate = candidates?.length === 1 ? candidates[0] : undefined;
        if (candidate && (candidate.access === "public" ||
            (candidate.access === "package" && candidate.entity.attributes.namespace === file.namespace))) {
          types = [candidate.entity];
        }
      } else if (names.length === 1) {
        types = byQualified.get(names[0]!);
      }
      if (types?.length !== 1) continue;
      const type = types[0]!;
      const owner = declarationEntities.get(site.owner);
      if (!owner) continue;
      if (site.member) {
        if (type.attributes.declarationKind !== "ObjectDeclaration") continue;
        const members = membersByPath.get(String(type.attributes.path))?.get(type.name + "." + site.member);
        if (members?.length !== 1) continue;
        edge(owner, members[0]!, "may_call", site.location, true);
      } else {
        edge(owner, type, "references", site.location, true);
        if (test && type.attributes.path !== file.path) edge(test, type, "tests", site.location, true);
      }
    }
  }
  function linkHttpRoutes() {
    const association = androidServiceAssociations(workspace);
    const routes = new Map<string, GraphEntity[]>();
    for (const route of builder.entitiesOfKind("route")) {
      const {path,appRoot,method,internalTemplate} = route.attributes;
      if (typeof appRoot !== "string" || typeof path !== "string" || !path.startsWith(appRoot + "/") ||
          typeof method !== "string" || typeof internalTemplate !== "string") continue;
      const owner = /^(?:(.*?)\/)??(?:src\/)?app$/u.exec(appRoot);
      if (!owner) continue;
      const root = owner[1] ?? "";
      append(routes, JSON.stringify([root,method,internalTemplate]), route);
    }
    const wrappers = new Map<string, {field: string; pathIndex: number; verb: string; configNamespace: string}[]>();
    const contracts = new Map<string, Map<string, GraphEntity>>();
    const knownClients = new Set<string>();
    const knownOperations = new Set<string>();
    const constants = new Map<string,{path:string; address:string|null; private:boolean}[]>();
    const routePaths = new Set([...routes.values()].flat().map(r=>r.attributes.internalTemplate));
    const localConfigs = new Set(files.filter(f=>f.declarations.some(d=>d.name==="BuildConfig")).map(f=>f.namespace));
    for (const file of files) {
      const app = /^(?:(.*)\/)?src\/([^/]+)\/(?:java|kotlin)\//u.exec(file.path);
      if (!app || app[2] !== "main") continue;
      for (const c of file.http?.constants ?? []) {
        const key=JSON.stringify([app?.[1] ?? "",file.namespace+"."+c.name]);
        const list=constants.get(key) ?? [];
        list.push({...c,path:file.path}); constants.set(key,list);
      }
      for (const t of file.http?.transports ?? []) {
        const client=file.namespace+"."+t.className;
        knownClients.add(JSON.stringify([app?.[1] ?? "",client]));
        knownOperations.add(JSON.stringify([app?.[1] ?? "",client,t.member]));
      }
      for (const w of file.http?.wrappers ?? []) {
        const key = JSON.stringify([app?.[1] ?? "",file.namespace+"."+w.className,w.member]);
        knownOperations.add(key);
        const list = wrappers.get(key) ?? [];
        const imports = file.imports.filter(i=>i.alias === "BuildConfig");
        if (imports.length > 1 || (imports.length && !imports[0]!.name.endsWith(".BuildConfig"))) continue;
        const configNamespace = imports[0]?.name.slice(0,-12) ?? file.namespace;
        if (localConfigs.has(configNamespace)) continue;
        list.push({field:w.originField,pathIndex:w.pathIndex,verb:w.verb,configNamespace}); wrappers.set(key,list);
      }
    }
    for (const file of files) {
      const layout = /^(?:(.*)\/)?src\/([^/]+)\/(?:java|kotlin)\//u.exec(file.path);
      const app = layout?.[1] ?? "";
      const variant = layout?.[2] !== "main";
      const covered = new Set<string>();
      const handledCalls = new Set<string>();
      function receipt(ownerName:string, at:SourceLocation, status:string, reason:string,
        address:string|null, member:string, route?:GraphEntity) {
        const owners=byLocal.get(file)?.get(ownerName);
        const owner=owners?.length===1 ? owners[0]! : fileNodes.get(file)!;
        const key=[project,"android-http",file.path,at.startLine,at.startColumn,member,status,address ?? ""].join(":");
        const site=builder.addEntity({key,kind:"api_operation",name:"Android HTTP "+file.path+":"+at.startLine+":"+at.startColumn,
          attributes:{entryKind:"android_http_site",status,reason,path:file.path,startLine:at.startLine,
            startColumn:at.startColumn ?? 1,ownerId:owner.id,member,...(address ? {address} : {}),
            ...(route ? {targetRoute:route.id} : {})}});
        edge(owner,site,"contains",at);
      }
      for (const site of file.http?.calls ?? []) {
        const imports = file.imports.filter(i => i.alias === site.receiver);
        if (imports.length > 1) continue;
        const type = imports[0]?.name ?? file.namespace + "." + site.receiver;
        const ws = wrappers.get(JSON.stringify([app,type,site.member]));
        const known = knownOperations.has(JSON.stringify([app,type,site.member]));
        const hint=site.args.find(p=>p!==null) ?? null;
        if (!known && !(hint && knownClients.has(JSON.stringify([app,type])))) continue;
        handledCalls.add(site.location.startLine+":"+site.location.startColumn+":"+site.member);
        const w = ws?.length === 1 ? ws[0] : undefined;
        function resolveTerm(value:{path:string|null;constant:string|null}) {
          if (!value.constant) return value.path;
          const [first,...rest]=value.constant.split(".");
          const aliases=file.imports.filter(i=>i.alias===first);
          const qualified=[aliases[0]?.name ?? file.namespace+"."+first,...rest].join(".");
          const values=constants.get(JSON.stringify([app,qualified]))?.filter(c=>!c.private || c.path===file.path);
          return aliases.length<=1 && values?.length===1 ? values[0]!.address : null;
        }
        const branches=w && site.alternatives[w.pathIndex];
        const paths=branches?.length ? branches.map(resolveTerm) : [resolveTerm({
          path:w ? site.args[w.pathIndex] ?? null : hint,constant:w ? site.constants[w.pathIndex] ?? null : null
        })];
        const root = w && association(app,w.field,w.configNamespace);
        for (const path of new Set(paths)) {
          const matches = w && path && root!==undefined ? routes.get(JSON.stringify([root,w.verb,path])) : undefined;
          const owners = byLocal.get(file)?.get(site.owner);
          const reason = variant ? "source_set_build_variant_unverified" : !w ? "transport_method_or_verb_unresolved" : !path ? (site.argumentStops[w.pathIndex] ?? "path_argument_not_statically_bound") :
            root===undefined ? "service_association_or_origin_unproven" : !matches?.length ? "route_method_or_path_missing" :
            matches.length!==1 ? "ambiguous_route" : owners?.length!==1 ? "caller_symbol_ambiguous" : "matched";
          const target=reason==="matched" ? matches?.[0] : undefined;
          receipt(site.owner,site.location,target?"linked":"stopped",reason,path ?? null,site.member,target);
          const slot=w?.pathIndex ?? site.args.indexOf(hint);
          if(slot>=0 && site.args[slot]) covered.add(site.argLines[slot]+":"+site.argColumns[slot]);
          if (!target || !owners || !w) continue;
          if (site.contractPort && w.pathIndex === 0) {
            const key = JSON.stringify([app, file.namespace + "." + site.contractPort.className,
              site.contractPort.name, path]);
            const options = contracts.get(key) ?? new Map<string, GraphEntity>();
            options.set(target.id, target);
            contracts.set(key, options);
          }
          builder.addEdge({source:owners[0]!.id,target:target.id,relation:"may_call",evidence:profiles.map(profile => ({
            kind:"inferred",confidence:"may",provenance:"static_source",sourceTruthClass:"SOURCE_STATIC_DERIVATION",
            revision:workspace.identity.revision,profile:profile.id,validFrom:workspace.identity.generatedAt,
            extractorId:JVM_SOURCE_ID,extractorVersion:JVM_SOURCE_VERSION,stale:false,location:site.location,
            detail:"Conditional HTTP dispatch: " + w.verb + " " + path + " when BuildConfig." + w.field +
              " targets the web application associated with this Android package. Runtime execution unobserved."
          }))});
        }
      }
      for (const obs of file.observations ?? []) {
        if (covered.has(obs.location.startLine+":"+obs.location.startColumn)) continue;
        if (obs.possibleCall) {
          const call=obs.possibleCall;
          if (handledCalls.has(obs.location.startLine+":"+obs.location.startColumn+":"+call.member)) continue;
          const cls=obs.owner.split(".").slice(0,-1).join(".");
          const type=call.constructed ? call.receiver : !call.receiver ? cls :
            file.http?.receiverFields.find(v=>v.owner===cls && v.field===call.receiver)?.type;
          const qualified=file.imports.find(i=>i.alias===type)?.name ?? file.namespace+"."+type;
          if (type && knownOperations.has(JSON.stringify([app,qualified,call.member])))
            receipt(obs.owner,obs.location,"source_observation",obs.reason,null,call.member);
          continue;
        }
        if (!obs.primitive && !routePaths.has(obs.address ?? "")) continue;
        receipt(obs.owner,obs.location,"source_observation",obs.reason,obs.address ?? null,obs.primitive ?? "");
      }
    }
    for (const [file, test] of testNodes) {
      const sourceRoot = test.attributes.sourceRootProject;
      const app = sourceRoot === "." ? "" : sourceRoot;
      for (const check of file.contractChecks ?? []) {
        const imports = file.imports.filter(item => item.alias === check.client);
        if (imports.length > 1) continue;
        const client = imports[0]?.name ?? file.namespace + "." + check.client;
        const declarations = byQualified.get(client)?.filter(item => item.attributes.sourceRootProject === sourceRoot);
        if (declarations?.length !== 1 || declarations[0]?.attributes.sourceSet !== "main") continue;
        const options = contracts.get(JSON.stringify([app, client, check.port, check.address]));
        if (options?.size !== 1) continue;
        const route = options.values().next().value!;
        builder.addEdge({source: test.id, target: route.id, relation: "tests",
          condition: ANDROID_HTTP_CONTRACT_CONDITION,
          evidence: profiles.map(profile => ({
            kind: "inferred", confidence: "may", provenance: "static_source", revision: workspace.identity.revision,
            profile: profile.id, validFrom: workspace.identity.generatedAt, extractorId: JVM_SOURCE_ID,
            extractorVersion: JVM_SOURCE_VERSION, stale: false, location: check.location,
            detail: "The test checks the path passed to the substituted transport of this Android HTTP operation."
          }))});
      }
    }
  }
  return { claimed, failures, truncated, linkHttpRoutes };
}
