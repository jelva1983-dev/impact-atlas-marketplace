export interface PostgrestSelectReference {
  readonly schema?: string;
  readonly relation: string;
  readonly foreignKey?: string;
}

export interface PostgrestSelectParseResult {
  readonly references: readonly PostgrestSelectReference[];
  readonly complete: boolean;
  readonly truncated: boolean;
}

export interface PostgrestSelectLimits {
  readonly maxBytes: number;
  readonly maxTokens: number;
  readonly maxDepth: number;
  readonly maxRelations: number;
}

interface Token {
  readonly kind: "identifier" | "comma" | "colon" | "bang" | "dot" | "open" | "close" | "star";
  readonly value: string;
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/u;

function tokenize(
  value: string,
  limits: PostgrestSelectLimits
): readonly Token[] | undefined {
  if (Buffer.byteLength(value, "utf8") > limits.maxBytes) {
    return undefined;
  }
  const result: Token[] = [];
  let index = 0;
  while (index < value.length) {
    const character = value[index] as string;
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    const punctuation: Readonly<Record<string, Token["kind"]>> = {
      ",": "comma",
      ":": "colon",
      "!": "bang",
      ".": "dot",
      "(": "open",
      ")": "close",
      "*": "star"
    };
    const kind = punctuation[character];
    if (kind !== undefined) {
      result.push({ kind, value: character });
      index += 1;
    } else {
      const start = index;
      while (
        index < value.length &&
        /[A-Za-z0-9_$]/u.test(value[index] as string)
      ) {
        index += 1;
      }
      const identifier = value.slice(start, index);
      if (!IDENTIFIER.test(identifier)) {
        return undefined;
      }
      result.push({ kind: "identifier", value: identifier });
    }
    if (result.length > limits.maxTokens) {
      return undefined;
    }
  }
  return result;
}

export function parsePostgrestSelectReferences(
  value: string,
  limits: PostgrestSelectLimits
): PostgrestSelectParseResult {
  const tokens = tokenize(value, limits);
  if (tokens === undefined) {
    return { references: [], complete: false, truncated: true };
  }
  const references: PostgrestSelectReference[] = [];
  let index = 0;
  let complete = true;
  let truncated = false;

  const parseList = (depth: number): boolean => {
    if (depth > limits.maxDepth) {
      truncated = true;
      return false;
    }
    let expectItem = true;
    while (index < tokens.length) {
      const token = tokens[index];
      if (token?.kind === "close") {
        return !expectItem;
      }
      if (!expectItem) {
        if (token?.kind !== "comma") {
          return false;
        }
        index += 1;
        expectItem = true;
        continue;
      }
      if (token?.kind === "star") {
        index += 1;
        expectItem = false;
        continue;
      }
      if (token?.kind !== "identifier") {
        return false;
      }
      const names: string[] = [token.value];
      index += 1;
      while (tokens[index]?.kind === "dot") {
        index += 1;
        const next = tokens[index];
        if (next?.kind !== "identifier") {
          return false;
        }
        names.push(next.value);
        index += 1;
      }
      if (tokens[index]?.kind === "colon") {
        index += 1;
        const relation = tokens[index];
        if (relation?.kind !== "identifier") {
          return false;
        }
        names.length = 0;
        names.push(relation.value);
        index += 1;
      }
      let foreignKey: string | undefined;
      if (tokens[index]?.kind === "bang") {
        index += 1;
        const key = tokens[index];
        if (key?.kind !== "identifier") {
          return false;
        }
        foreignKey = key.value;
        index += 1;
      }
      if (tokens[index]?.kind === "open") {
        if (references.length >= limits.maxRelations) {
          truncated = true;
          return false;
        }
        const relation = names.at(-1) as string;
        const schema = names.length > 1 ? names.at(-2) : undefined;
        references.push({
          ...(schema === undefined ? {} : { schema }),
          relation,
          ...(foreignKey === undefined ? {} : { foreignKey })
        });
        index += 1;
        if (!parseList(depth + 1) || tokens[index]?.kind !== "close") {
          return false;
        }
        index += 1;
      } else if (foreignKey !== undefined || names.length > 2) {
        return false;
      }
      expectItem = false;
    }
    return !expectItem;
  };

  complete = parseList(0) && index === tokens.length && !truncated;
  return {
    references,
    complete,
    truncated
  };
}
