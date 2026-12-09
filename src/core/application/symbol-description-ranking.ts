import type { GraphEntity } from "../domain/index.js";
import { singularSymbolWord, splitSymbolWords } from "./symbol-name-terms.js";
import { isTestPath } from "./typescript-test-contributor.js";

const commonWords = new Set((
  "a an and are as at by can could do does find for from how in into is it its locate me of on or please " +
  "should show tell than that the their them then this to use used we what when where which who will with would you your " +
  "function method endpoint route interface type class"
).split(" "));

type DeclarationIntent = "function" | "method" | "route" | "endpoint" | "interface" | "type" | "class" | "test";
const intentWords = new Set<string>(["function", "method", "route", "endpoint", "interface", "type", "class", "test"]);
const jvmDeclarationKinds = new Map([
  ["FunctionDeclaration", "function"],
  ["MethodDeclaration", "method"],
  ["ClassDeclaration", "class"],
  ["ObjectDeclaration", "class"],
  ["RecordDeclaration", "class"],
  ["InterfaceDeclaration", "interface"],
  ["AnnotationTypeDeclaration", "interface"],
  ["EnumDeclaration", "enum"],
]);

function terms(value: string): string[] {
  return splitSymbolWords(value).map(singularSymbolWord).filter(word => word.length > 1 && !commonWords.has(word));
}

function orderedNameMatch(name: readonly string[], query: readonly string[]): boolean {
  let position = -1;
  for (const word of name) {
    position = query.indexOf(word, position + 1);
    if (position === -1) return false;
  }
  return true;
}

function declarationPreference(entity: GraphEntity, intent: DeclarationIntent | undefined): number {
  const declared = entity.attributes.declarationKind;
  const kind = typeof declared === "string" ? jvmDeclarationKinds.get(declared) ?? declared : undefined;
  if (intent === "function" || intent === "method") {
    if (entity.attributes.nonCallable === true || entity.attributes.typeMember === true ||
        kind === "class" || kind === "type_alias" || kind === "interface" || kind === "enum") return -2;
    return kind === "function" || kind === "method" ? 2 : 0;
  }
  if (intent === "route" || intent === "endpoint") return entity.kind === "route" ? 2 : 0;
  if (intent === "type") return kind === "type_alias" || kind === "interface" ? 2 : 0;
  if (intent === "test") return entity.kind === "test" ? 2 : 0;
  return intent !== undefined && intent === kind ? 2 : 0;
}

function scoreCandidates(entities: readonly GraphEntity[], description: string, limit: number) {
  const query = terms(description);
  if (!query.length) return [];
  const queryTerms = new Set(query);
  const intent = splitSymbolWords(description).slice(0, 8).map(singularSymbolWord)
    .find((word): word is DeclarationIntent => intentWords.has(word));
  const mentionsTests = queryTerms.has("test") || queryTerms.has("mock") || queryTerms.has("fixture");
  const frequency = new Map<string, number>();
  const candidates: { entity: GraphEntity; name: string[]; matches: Set<string>; qualifier: string[] }[] = [];
  let searchable = 0;
  for (const entity of entities) {
    if (entity.kind !== "symbol" && entity.kind !== "route" && !(intent === "test" && entity.kind === "test")) continue;
    searchable++;
    const qualifierEnd = entity.kind === "symbol" ? entity.name.lastIndexOf(".") : -1;
    const name = terms(entity.name.slice(qualifierEnd + 1));
    const qualifier = qualifierEnd < 0 ? [] : terms(entity.name.slice(0, qualifierEnd));
    const matches = new Set(name.filter(word => queryTerms.has(word)));
    const matchedName = new Set([...matches, ...qualifier.filter(word => queryTerms.has(word))]);
    if (!matchedName.size) continue;
    for (const term of matchedName) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    candidates.push({ entity, name, matches, qualifier });
  }
  const weights = new Map([...frequency].map(([word, count]) => [word, 1 + Math.log((searchable + 1) / (count + 1))]));
  return candidates.map(({ entity, name, matches, qualifier }) => {
    const path = String(entity.attributes.path ?? entity.attributes.sourcePath ?? "");
    const contextMatches = new Set([...qualifier, ...terms(path)]
      .filter(word => queryTerms.has(word) && !matches.has(word)));
    const distinct = Math.max(1, new Set(name).size);
    const nameWeight = [...matches].reduce((sum, word) => sum + weights.get(word)!, 0);
    const phrase = name.length >= 2 && orderedNameMatch(name, query) ? Math.min(3, distinct) : 0;
    const testLocation = isTestPath(path) || entity.attributes.sourceSet === "test" ||
      entity.attributes.sourceSet === "androidTest";
    const score = nameWeight / Math.sqrt(distinct) + 2 * matches.size / distinct + phrase +
      declarationPreference(entity, intent) + Math.min(2, contextMatches.size * 0.5) -
      (testLocation && !mentionsTests ? 1.5 : 0);
    return { entity, score };
  }).sort((a, b) => b.score - a.score || a.entity.name.localeCompare(b.entity.name) ||
    a.entity.id.localeCompare(b.entity.id)).slice(0, limit).map(item => item.entity);
}

/** Search the requested symbol before the separate impact-report instruction. */
export function rankSymbolsByDescription(entities: readonly GraphEntity[], description: string, limit = 8): GraphEntity[] {
  const followUp = /(?:\b(?:and|then)\s+|[.!?]\s+)(?:show|list|identify|report|explain|summarize|trace)\b/iu.exec(description);
  const focused = followUp ? scoreCandidates(entities, description.slice(0, followUp.index), limit) : [];
  return focused.length ? focused : scoreCandidates(entities, description, limit);
}
