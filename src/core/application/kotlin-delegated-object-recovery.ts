import type { parser } from "@codincod/codemirror-lang-kotlin";

type KotlinSyntax = ReturnType<typeof parser.parse>;
type SyntaxNode = KotlinSyntax["topNode"];
type DelegatedObject = {
  readonly comma: number;
  readonly openingBrace: number;
  readonly end: number;
  readonly object: number;
  readonly specifier: number;
};

function delegatedObjectAt(text: string, error: SyntaxNode): DelegatedObject | undefined {
  const object = error.parent;
  const specifiers = error.prevSibling;
  const delegation = specifiers?.lastChild;
  const call = delegation?.lastChild;
  const trailing = call?.lastChild;
  const expression = call?.firstChild;
  const lambda = trailing?.firstChild;
  const open = lambda?.firstChild;
  if (error.from !== error.to || error.nextSibling || object?.name !== "ObjectLiteral" ||
      specifiers?.name !== "DelegationSpecifiers" || delegation?.name !== "DelegatedSuperType" ||
      !delegation.getChild("by") || call?.name !== "Call" || !expression ||
      expression.nextSibling?.name !== "TrailingLambda" || trailing?.name !== "TrailingLambda" ||
      lambda?.name !== "Lambda" || open?.name !== "{" || lambda.lastChild?.name !== "}" ||
      lambda.to > error.from || !/^[ \t\f\r\n]*$/u.test(text.slice(lambda.to, error.from))) return undefined;
  const gap = text.slice(expression.to, open.from);
  const blank = /[ \t]/u.exec(gap);
  if (!blank || !/^[ \t\f\r\n]+$/u.test(gap)) return undefined;
  // A direct override belongs to the object's class body. A trailing lambda cannot declare it locally.
  const members = [...lambda.getChildren("FunctionDeclaration"), ...lambda.getChildren("PropertyDeclaration")];
  if (!members.some(member => member.getChild("Modifiers")?.getChildren("Modifier")
      .some(modifier => text.slice(modifier.from, modifier.to) === "override"))) return undefined;
  return {
    comma: expression.to + blank.index,
    openingBrace: open.from,
    end: lambda.to,
    object: object.from,
    specifier: delegation.from
  };
}

function grammarErrors(tree: KotlinSyntax, nodeLimit: number): SyntaxNode[] | undefined {
  const errors: SyntaxNode[] = [];
  let nodes = 0;
  tree.iterate({ enter(ref) {
    if (++nodes > nodeLimit) return false;
    if (ref.type.isError) errors.push(ref.node);
  } });
  return nodes > nodeLimit ? undefined : errors;
}

function isSyntheticSeparatorError(error: SyntaxNode, candidate: DelegatedObject): boolean {
  const specifiers = error.parent;
  const object = specifiers?.parent;
  const body = specifiers?.nextSibling;
  const comma = error.prevSibling;
  return error.from === error.to && !error.nextSibling &&
    comma?.name === "," && comma.from === candidate.comma &&
    comma.prevSibling?.name === "DelegatedSuperType" && comma.prevSibling.from === candidate.specifier &&
    specifiers?.name === "DelegationSpecifiers" && object?.name === "ObjectLiteral" && object.from === candidate.object &&
    body?.name === "ClassBody" && body.from === candidate.openingBrace && body.to === candidate.end &&
    body.lastChild?.name === "}";
}

export function recoverKotlinDelegatedObjects(
  text: string,
  original: KotlinSyntax,
  parse: (source: string) => KotlinSyntax,
  nodeLimit: number
): { readonly tree: KotlinSyntax; readonly bodies: ReadonlySet<number> } | undefined {
  const errors = grammarErrors(original, nodeLimit);
  if (!errors?.length) return undefined;
  const candidates = new Map<number, DelegatedObject>();
  const remaining: SyntaxNode[] = [];
  for (const error of errors) {
    const candidate = delegatedObjectAt(text, error);
    if (candidate) candidates.set(candidate.openingBrace, candidate);
    else remaining.push(error);
  }
  if (!candidates.size) return undefined;

  // A parser-only separator stops the delegate expression before the class body without moving any source offsets.
  const units = text.split("");
  for (const candidate of candidates.values()) units[candidate.comma] = ",";
  const tree = parse(units.join(""));
  const nextErrors = grammarErrors(tree, nodeLimit);
  if (!nextErrors) return undefined;
  const bodies = new Set<number>();
  const nextRemaining: SyntaxNode[] = [];
  for (const error of nextErrors) {
    const candidate = candidates.get(error.from);
    if (candidate && isSyntheticSeparatorError(error, candidate)) bodies.add(candidate.openingBrace);
    else nextRemaining.push(error);
  }
  if (bodies.size !== candidates.size || remaining.length !== nextRemaining.length ||
      remaining.some((error, index) => {
        const next = nextRemaining[index]!;
        return error.from !== next.from || error.to !== next.to || error.parent?.name !== next.parent?.name;
      })) return undefined;
  return { tree, bodies };
}
