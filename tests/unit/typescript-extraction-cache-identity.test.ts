import { describe, expect, it } from "vitest";

import {
  CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS,
  isCurrentTypeScriptExtractionCoverage,
  typescriptExtractionSemanticIdentity,
  typescriptExtractorCacheContext,
  typescriptExtractorCacheKey
} from "../../src/core/application/typescript-extraction-identity.js";
import type {
  GitWorkspaceSnapshot,
  WorkspaceInput
} from "../../src/core/workspace/git-workspace.js";

const source: WorkspaceInput = {
  path: "src/page.tsx",
  absolutePath: "C:/fixture/src/page.tsx",
  kind: "tracked",
  contentHash: "same-source-bytes",
  gitObjectId: "same-source-bytes",
  state: "present"
};

const workspace: GitWorkspaceSnapshot = {
  identity: {
    projectId: "project:cache-identity",
    revision: "fixture-revision",
    worktreeId: "worktree:cache-identity",
    overlayId: "overlay:cache-identity",
    stagedOverlayId: "staged:cache-identity",
    unstagedOverlayId: "unstaged:cache-identity",
    root: "C:/fixture",
    generatedAt: "2026-08-18T00:00:00.000Z"
  },
  inputs: [
    source,
    {
      ...source,
      path: "tsconfig.json",
      absolutePath: "C:/fixture/tsconfig.json",
      contentHash: "same-semantic-configuration",
      gitObjectId: "same-semantic-configuration"
    }
  ],
  excludedInputs: [],
  status: [],
  corpusAdmission: {
    policyVersion: "workspace-inputs-v3",
    reAdmittedDependencyStorePrefixes: []
  }
};

describe("TypeScript extraction cache semantic identity", () => {
  it("does not reuse identical source bytes across extractor semantic versions", () => {
    const previous = typescriptExtractorCacheContext(
      workspace,
      ["node:test"],
      {
        ...CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS,
        extractorVersion: "0.6.0"
      }
    );
    const current = typescriptExtractorCacheContext(
      workspace,
      ["node:test"],
      CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS
    );
    const cache = new Map<string, unknown>();
    cache.set(typescriptExtractorCacheKey(previous, source), {
      extraction: "previous-semantics"
    });

    expect(current.extractorFingerprint).not.toBe(
      previous.extractorFingerprint
    );
    expect(cache.get(typescriptExtractorCacheKey(current, source))).toBeUndefined();
  });

  it("retains safe reuse for identical source and semantic identity", () => {
    const first = typescriptExtractorCacheContext(
      workspace,
      ["node:test"],
      CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS
    );
    const second = typescriptExtractorCacheContext(
      workspace,
      ["node:test"],
      { ...CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS }
    );
    const key = typescriptExtractorCacheKey(first, source);
    const extraction = { extraction: "current-semantics" };
    const cache = new Map([[key, extraction]]);

    expect(second).toEqual(first);
    expect(typescriptExtractorCacheKey(second, source)).toBe(key);
    expect(cache.get(typescriptExtractorCacheKey(second, source))).toBe(extraction);
  });

  it("rejects generation reuse when persisted semantic identity is absent or stale", () => {
    const current = {
      extractorId: CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS.extractorId,
      extractorVersion: CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS.extractorVersion,
      compilerLibraryVersion: CURRENT_TYPESCRIPT_EXTRACTION_SEMANTICS.parserVersion,
      semanticIdentity: typescriptExtractionSemanticIdentity(
        workspace.corpusAdmission
      ),
      subject: "fixture",
      status: "supported" as const
    };

    expect(isCurrentTypeScriptExtractionCoverage(
      current,
      workspace.corpusAdmission
    )).toBe(true);
    const {compilerLibraryVersion: _library, ...unverifiedLibraries} = current;
    expect(isCurrentTypeScriptExtractionCoverage(unverifiedLibraries, workspace.corpusAdmission)).toBe(false);
    expect(isCurrentTypeScriptExtractionCoverage({...current, compilerLibraryVersion:"older"}, workspace.corpusAdmission)).toBe(false);
    const legacyAdmission = {
      ...workspace.corpusAdmission,
      policyVersion: "generic-dependency-store-v2"
    } as unknown as GitWorkspaceSnapshot["corpusAdmission"];
    expect(isCurrentTypeScriptExtractionCoverage(
      { ...current, semanticIdentity: typescriptExtractionSemanticIdentity(legacyAdmission) },
      legacyAdmission
    )).toBe(false);
    const { semanticIdentity: _semanticIdentity, ...legacy } = current;
    expect(isCurrentTypeScriptExtractionCoverage(
      legacy,
      workspace.corpusAdmission
    )).toBe(false);
    expect(isCurrentTypeScriptExtractionCoverage(
      { ...current, semanticIdentity: "typescript-extractor-schema:stale" },
      workspace.corpusAdmission
    )).toBe(false);
  });
});
