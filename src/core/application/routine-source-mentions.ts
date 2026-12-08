import type { AtlasIndex } from "./atlas-engine.js";
import type { GraphEntity } from "../domain/index.js";
import { findWorkspaceTextCandidates } from "../workspace/git-workspace.js";
import { readBoundedTypeScriptSource, readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import { isTypeScriptJavaScriptPath } from "../extraction/typescript-extractor.js";

const sourceFile = /\.(?:sql|psql|pgsql|[cm]?[jt]sx?|py|rb|go|rs|java|kt|kts|cs|php|sh)$/iu;
const maxReadFiles = 96;
const maxFileBytes = 16 * 1024 * 1024;
type Spelling = "signature" | "qualified_name" | "identifier";
type Site = { line: number; spelling: Spelling };

function inspectRoutineSources(index: AtlasIndex, schema: string, name: string, signature: string) {
  const inputs = index.workspace.inputs.filter(input => input.state === "present" && sourceFile.test(input.path));
  const byPath = new Map(inputs.map(input => [input.path, input]));
  const utf16Paths = new Set(inputs.filter(input => input.utf16Bom && isTypeScriptJavaScriptPath(input.path))
    .map(input => input.path));
  const { matched, unchecked } = findWorkspaceTextCandidates(index.workspace,
    inputs.filter(input => !utf16Paths.has(input.path)).map(input => input.path), name);
  const escape = (value: string) => value.replace(/[.*+?^$(){}|[\]\\]/gu, "\\$&");
  const word = `(?<![\\p{L}\\p{N}_$])"?${escape(name)}"?(?![\\p{L}\\p{N}_$])`;
  const bare = new RegExp(word, "iu");
  const qualifiedPattern = `(?<![\\p{L}\\p{N}_$])"?${escape(schema)}"?\\s*\\.\\s*${word}`;
  const qualified = new RegExp(qualifiedPattern, "iu");
  const args = signature.trim().split(",").map(arg => escape(arg.trim()).replace(/\s+/gu, "\\s+")).join("\\s*,\\s*");
  const exact = new RegExp(qualifiedPattern + "\\s*\\(\\s*" + args + "\\s*\\)", "iu");
  const matches: { path: string; matchingLines: number; sites: Site[] }[] = [];
  let unread = 0;
  const candidates = [...[...matched].sort(), ...utf16Paths];
  for (const path of candidates.slice(0, maxReadFiles)) {
    const input = byPath.get(path)!;
    const source = utf16Paths.has(path)
      ? readBoundedTypeScriptSource(input, index.workspace.identity.root, maxFileBytes)
      : readBoundedWorkspaceUtf8(input, index.workspace.identity.root, maxFileBytes);
    if (!("text" in source)) { unread++; continue; }
    let matchingLines = 0;
    const sites = new Map<Spelling, Site>();
    let line = 0;
    for (const text of source.text.split(/\r?\n/u)) {
      line++;
      if (!bare.test(text)) continue;
      matchingLines++;
      const spelling = exact.test(text) ? "signature" : qualified.test(text) ? "qualified_name" : "identifier";
      if (!sites.has(spelling)) sites.set(spelling, { line, spelling });
    }
    if (matchingLines) matches.push({ path, matchingLines, sites: [...sites.values()] });
  }
  const uncheckedFiles = unchecked + unread + Math.max(0, candidates.length - maxReadFiles);
  return { kind: "postgres_routine_text" as const, evidence: "lexical" as const, fileScope: sourceFile.source,
    eligibleFiles: inputs.length, uncheckedFiles, matches };
}

// A verified spelling is a source lead. Comments, tests and historical SQL can
// all name a routine without calling it. These rows never create graph edges.
const cache = new WeakMap<AtlasIndex["graph"], Map<string, ReturnType<typeof inspectRoutineSources>>>();
export function routineSourceMentions(index: AtlasIndex, entity: GraphEntity) {
  if (index.scope.overlayFreshness !== "fresh" || entity.kind !== "database_object" ||
      entity.attributes.dialect !== "postgresql" || entity.attributes.objectKind !== "function") return undefined;
  const match = /^([a-z_][\w$]*)\.([a-z_][\w$]*)\(([^()\n]*)\)$/iu.exec(entity.name);
  if (!match || entity.name.length > 4096) return undefined;
  let entries = cache.get(index.graph);
  if (!entries) { entries = new Map(); cache.set(index.graph, entries); }
  const cached = entries.get(entity.id);
  if (cached) return cached;
  const result = inspectRoutineSources(index, match[1]!, match[2]!, match[3]!);
  if (!result.uncheckedFiles) {
    if (entries.size >= 16) entries.delete(entries.keys().next().value!);
    entries.set(entity.id, result);
  }
  return result;
}
