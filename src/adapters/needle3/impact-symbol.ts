import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { machine } from "node:os";
import path from "node:path";
import type { AtlasIndex } from "../../core/application/atlas-engine.js";
import { EntityNotFoundError, resolveEntityReference } from "../../core/application/graph-queries.js";
import type { ImpactResult } from "../../core/domain/impact-result.js";

interface Candidate {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly similarity: number;
  readonly nameMatch?: true;
}

export class InvalidSymbolSearchError extends Error {}
export class SymbolSearchUnavailableError extends Error {}

export interface SymbolSearch {
  readonly provider: "needle3";
  readonly status: "suggested";
  readonly description: string;
  readonly scope: string;
  readonly searched: number;
  readonly candidates: readonly Candidate[];
}

const omittedWords = new Set("a an and by find for from is locate of on that the to used which with where s src lib ts tsx".split(" "));

function words(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2").toLowerCase()
    .split(/[^\p{L}\p{N}]+/u).filter((word) => word && !omittedWords.has(word)).join(" ");
}

function singularTerm(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (/(?:ches|shes|sses|xes|zzes)$/u.test(word)) return word.slice(0, -2);
  return word.length > 3 ? word.replace(/(?<![siu])s$/u, "") : word;
}

export function impactSymbolCandidates(ranked: readonly Candidate[], description: string): Candidate[] {
  const terms = (text: string) => words(text).split(" ").filter(Boolean).map(singularTerm);
  const query = terms(description);
  const queryTerms = new Set(query);
  const names = ranked.map((candidate) => new Set(terms(candidate.name)));
  const frequency = new Map<string, number>();
  for (const name of names) {
    for (const term of name) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  }
  let best = -1;
  let bestScore = 0;
  let complete = -1;
  let completeLength = 0;
  let completeScore = 0;
  for (const [index, name] of names.entries()) {
    let score = 0;
    let lastPosition = -1;
    let orderedMatch = true;
    for (const term of name) {
      if (queryTerms.has(term)) score += Math.log1p(ranked.length / frequency.get(term)!);
      if (orderedMatch) {
        lastPosition = query.indexOf(term, lastPosition + 1);
        orderedMatch = lastPosition !== -1;
      }
    }
    score /= Math.sqrt(name.size || 1);
    if (score > bestScore) { bestScore = score; best = index; }
    // A complete multiword identifier in query order is stronger than shared topic words.
    if (orderedMatch && name.size >= 3 &&
        (name.size > completeLength || (name.size === completeLength && score > completeScore))) {
      complete = index;
      completeLength = name.size;
      completeScore = score;
    }
  }
  if (complete > 0) {
    const first = { ...ranked[complete]!, nameMatch: true as const };
    return [first, ...ranked.filter((_, index) => index !== complete)].slice(0, 5);
  }
  if (best <= 0) return ranked.slice(0, 5);
  return [ranked[0]!, { ...ranked[best]!, nameMatch: true as const },
    ...ranked.slice(1).filter((_, index) => index + 1 !== best)].slice(0, 5);
}

export async function suggestImpactSymbol(index: AtlasIndex, references: readonly string[],
  scopeInput: string, stateRoot: string): Promise<SymbolSearch | undefined> {
  if (references.length !== 1) throw new InvalidSymbolSearchError("Needle search requires one reference or English description.");
  const reference = references[0]!;
  try {
    resolveEntityReference(index, reference);
    return undefined;
  } catch (error) {
    if (!(error instanceof EntityNotFoundError)) throw error;
  }
  const description = reference.trim();
  if (description.length > 512 || Array.from(description).some((c) => /\p{L}/u.test(c) && !/\p{Script=Latin}/u.test(c)) ||
      /[\x00-\x1f]/u.test(description) || !/\b[a-z]+\b.*\s.*\b[a-z]+\b/iu.test(description)) {
    throw new InvalidSymbolSearchError("Provide a short English description or use an exact Atlas locator.");
  }
  const scope = scopeInput.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/$/u, "");
  if (!scope || scope.length > 1024 || scope.includes(":") ||
      (scope !== "." && scope.split("/").some((part) => !part || part === "." || part === ".."))) {
    throw new InvalidSymbolSearchError("Needle search requires a workspace-relative file or directory scope.");
  }
  const symbols = index.graph.entities.flatMap((entity) => {
    const file = entity.attributes.path;
    if (entity.kind !== "symbol" || entity.attributes.exported !== true || typeof file !== "string" ||
        !(scope === "." || file === scope || file.startsWith(scope + "/"))) return [];
    return [{ id: entity.id, name: entity.name, path: file }];
  }).sort((a, b) => a.id.localeCompare(b.id));
  if (!symbols.length) throw new InvalidSymbolSearchError("No indexed exported symbols in the specified scope.");
  if (symbols.length > 512) throw new InvalidSymbolSearchError("More than 512 exported symbols. Narrow the Needle search scope.");

  const runtime = path.join(stateRoot, "needle3");
  const python = path.join(runtime, "venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  if (!existsSync(python)) throw new SymbolSearchUnavailableError("Needle 3 is unavailable. Provision its optional venv in the Atlas state home.");
  const worker = path.join(import.meta.dirname, "rank-symbols.py");
  const request = { query: description, symbols: symbols.map((s) => words(s.name) + ". Source file: " + words(s.path) + ".") };
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(python, ["-I", "-X", "utf8", worker], {
      cwd: runtime, timeout: 180_000, maxBuffer: 64 * 1024, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TMP: process.env.TMP, TEMP: process.env.TEMP,
        PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE ?? machine(), PROCESSOR_IDENTIFIER: process.env.PROCESSOR_IDENTIFIER,
        PROCESSOR_ARCHITEW6432: process.env.PROCESSOR_ARCHITEW6432,
        HOME: runtime, USERPROFILE: runtime, XDG_CACHE_HOME: path.join(runtime, "cache"),
        HF_HOME: path.join(runtime, "hf"), HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1",
        CACTUS_TELEMETRY: "0", DO_NOT_TRACK: "1" }
    }, (error, stdout) => {
      if (error) reject(new SymbolSearchUnavailableError("Local Needle 3 search failed. Check the optional runtime and cached base weights."));
      else resolve(stdout);
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(JSON.stringify(request));
  });
  const ranked: unknown = JSON.parse(output);
  if (!Array.isArray(ranked) || ranked.length !== symbols.length) throw new Error("Invalid Needle ranking.");
  const seen = new Set<number>();
  const candidates: Candidate[] = ranked.map((row: {index: number; similarity: number}) => {
    const symbol = symbols[row.index];
    if (!Number.isInteger(row.index) || !symbol || seen.has(row.index) || !Number.isFinite(row.similarity)) {
      throw new Error("Invalid Needle candidate.");
    }
    seen.add(row.index);
    return { ...symbol, similarity: row.similarity };
  });
  return { provider: "needle3", status: "suggested", description, scope, searched: symbols.length,
    candidates: impactSymbolCandidates(candidates, description) };
}

export function withSymbolSearch(result: ImpactResult, search: SymbolSearch | undefined) {
  if (!search) return result;
  return { ...result, symbolSearch: search, completeness: {
    ...result.completeness, state: "incomplete" as const, verdict: "incomplete" as const,
    blockingReasons: [...result.completeness.blockingReasons, {
      code: "SYMBOL_SELECTION_UNCONFIRMED" as const,
      message: "Impact preview for the first suggested symbol. Verify the declaration and query its exact ID."
    }]
  } };
}
