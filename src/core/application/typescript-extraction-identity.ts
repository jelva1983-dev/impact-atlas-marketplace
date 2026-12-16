import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { ExtractorCoverage } from "../domain/index.js";
import {
  TYPESCRIPT_EXTRACTOR_ID,
  TYPESCRIPT_EXTRACTOR_VERSION,
  TYPESCRIPT_PARSER_VERSION
} from "../extraction/typescript-extractor.js";
import { stableId } from "../infrastructure/hash.js";
import {
  WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION,
  type GitWorkspaceSnapshot,
  type WorkspaceCorpusAdmissionReceipt,
  type WorkspaceInput
} from "../workspace/git-workspace.js";

export const TYPESCRIPT_FACT_CACHE_SCHEMA_VERSION = "4";
export const TYPESCRIPT_GRAPH_SCHEMA_VERSION = "6";

/** Compiler declarations are a graph input. AST facts do not depend on them. */
export function verifiedTypeScriptLibraryVersion(): string {
  const directory = path.dirname(ts.getDefaultLibFilePath({target:ts.ScriptTarget.ESNext}));
  for (const name of ["lib.esnext.d.ts","lib.es5.d.ts","lib.dom.d.ts","lib.dom.iterable.d.ts","typescript.d.ts"]) {
    if (!existsSync(path.join(directory,name))) throw new Error("TypeScript compiler declaration missing from the Atlas installation: "+name);
  }
  return TYPESCRIPT_PARSER_VERSION;
}

export interface TypeScriptExtractionSemanticComponents {
  readonly cacheSchema: string;
  readonly extractorId: string;
  readonly extractorVersion: string;
  readonly graphSchema: string;
  readonly parserVersion: string;
}

export interface TypeScriptExtractorCacheContext {
  readonly configurationFingerprint: string;
  readonly extractorFingerprint: string;
  readonly cacheNamespace: string;
}

export const CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS:
TypeScriptExtractionSemanticComponents = Object.freeze({
  cacheSchema: TYPESCRIPT_FACT_CACHE_SCHEMA_VERSION,
  extractorId: TYPESCRIPT_EXTRACTOR_ID,
  extractorVersion: TYPESCRIPT_EXTRACTOR_VERSION,
  graphSchema: TYPESCRIPT_GRAPH_SCHEMA_VERSION,
  parserVersion: TYPESCRIPT_PARSER_VERSION
});

function canonicalWorkspaceRoot(root: string): string {
  const normalized = root.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isResolutionConfiguration(pathValue: string): boolean {
  const path = pathValue.toLowerCase();
  const name = path.split("/").at(-1) ?? path;
  return (
    /^(?:tsconfig|jsconfig)(?:\.[^.]+)?\.json$/u.test(name) ||
    name === "package.json" ||
    name === "package-lock.json" ||
    name === "npm-shrinkwrap.json" ||
    name === "pnpm-lock.yaml" ||
    name === "yarn.lock" ||
    name === "bun.lock" ||
    name === "bun.lockb"
  );
}

export function typescriptExtractionSemanticIdentity(
  corpusAdmission: WorkspaceCorpusAdmissionReceipt,
  semantics: TypeScriptExtractionSemanticComponents =
    CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS
): string {
  return stableId(
    "typescript-extractor-schema",
    JSON.stringify({
      ...semantics,
      workspaceCorpusAdmission: corpusAdmission
    })
  );
}

export function isCurrentTypeScriptExtractionCoverage(
  coverage: ExtractorCoverage | undefined,
  corpusAdmission: WorkspaceCorpusAdmissionReceipt
): boolean {
  return (
    corpusAdmission?.policyVersion === WORKSPACE_CORPUS_ADMISSION_POLICY_VERSION &&
    coverage?.extractorId === TYPESCRIPT_EXTRACTOR_ID &&
    coverage.extractorVersion === TYPESCRIPT_EXTRACTOR_VERSION &&
    coverage.compilerLibraryVersion === TYPESCRIPT_PARSER_VERSION &&
    coverage.semanticIdentity === typescriptExtractionSemanticIdentity(
      corpusAdmission
    )
  );
}

export function typescriptExtractorCacheContext(
  workspace: GitWorkspaceSnapshot,
  profileIds: readonly string[],
  semantics: TypeScriptExtractionSemanticComponents =
    CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS
): TypeScriptExtractorCacheContext {
  const configurationFingerprint = stableId(
    "typescript-configuration",
    JSON.stringify(workspace.inputs
      .filter((input) =>
        input.state === "present" && isResolutionConfiguration(input.path)
      )
      .map((input) => [input.path, input.contentHash])
      .sort((left, right) => {
        const leftPath = String(left[0]);
        const rightPath = String(right[0]);
        return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
      }))
  );
  const extractorFingerprint = typescriptExtractionSemanticIdentity(
    workspace.corpusAdmission,
    semantics
  );
  return {
    configurationFingerprint,
    extractorFingerprint,
    cacheNamespace: stableId(
      "typescript-cache-namespace",
      JSON.stringify({
        configurationFingerprint,
        extractorFingerprint,
        profiles: [...profileIds].sort(),
        projectId: workspace.identity.projectId,
        root: canonicalWorkspaceRoot(workspace.identity.root),
        worktreeId: workspace.identity.worktreeId
      })
    )
  };
}

export function typescriptExtractorCacheKey(
  context: TypeScriptExtractorCacheContext,
  input: Pick<WorkspaceInput, "path" | "contentHash">
): string {
  return stableId(
    "extractor-cache",
    `${context.cacheNamespace}|${input.path}|${input.contentHash}`
  );
}
