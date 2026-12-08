import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  nextActionDiagnosticReason,
  nextResultIdentityDiagnosticReason,
  nextRouteDiagnosticReason,
  nextSupabaseDiagnosticReason,
  nextTestDiagnosticReason
} from "../../src/adapters/nextjs/nextjs-graph-contributor.js";
import {
  applicationDatabaseIdentityDiagnosticReason,
  applicationDatabaseReferenceDiagnosticReason
} from "../../src/core/application/application-database-reference-contributor.js";
import {
  applicationQueryAdmissionDiagnosticReason,
  applicationQueryUncertaintyDiagnosticReason,
  selectApplicationQueryStaticLinkDiagnosticReason
} from "../../src/core/application/application-query-linker.js";
import {
  databaseReferenceDiagnosticReason
} from "../../src/core/application/database-graph-contributor.js";
import {
  AtlasEngine,
  discoverGitWorkspace,
  semanticGraphSignature
} from "../../src/core/index.js";
import {
  RELATION_DIAGNOSTIC_PRIMARY_REASONS,
  type RelationDiagnosticPrimaryReason
} from "../../src/core/domain/relation-diagnostics.js";
import {
  extractTypeScriptFile
} from "../../src/core/extraction/typescript-extractor.js";
import type {
  ExtractorCacheEntry,
  ExtractorCachePort
} from "../../src/core/application/ports/extractor-cache.js";

const temporaryRoots: string[] = [];

class MemoryExtractorCache implements ExtractorCachePort {
  readonly values = new Map<string, unknown>();

  get(cacheKey: string): unknown | undefined {
    return this.values.get(cacheKey);
  }

  getMany(cacheKeys: readonly string[]): ReadonlyMap<string, unknown> {
    return new Map(cacheKeys.flatMap((key) =>
      this.values.has(key) ? [[key, this.values.get(key)]] : []
    ));
  }

  put(cacheKey: string, payload: unknown): void {
    this.values.set(cacheKey, payload);
  }

  putMany(entries: readonly ExtractorCacheEntry[]): void {
    for (const entry of entries) this.put(entry.cacheKey, entry.payload);
  }
}

function repository(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(path.join(tmpdir(), "atlas-a6-2-producers-"));
  temporaryRoots.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "atlas@example.test"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["config", "user.name", "Impact Atlas Tests"], {
    cwd: root,
    stdio: "ignore"
  });
  execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "fixture"], {
    cwd: root,
    stdio: "ignore"
  });
  return root;
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function reasonCounts(
  values: readonly { readonly primaryReason: string; readonly count: number }[]
): Readonly<Record<string, number>> {
  return Object.fromEntries(values.map((item) => [
    item.primaryReason,
    item.count
  ]));
}

describe("A6.2 remaining-producer mechanical attribution", () => {
  it("attributes all seven TypeScript extractor increment predicates once", () => {
    const root = repository({
      "src/branches.ts": [
        "import value from importTarget;",
        "export * from exportTarget;",
        "declare const dynamicTarget: string;",
        "void import(dynamicTarget);",
        "void require(dynamicTarget);",
        "void (getFactory())();",
        "void new (getConstructor())();",
        "module.exports = value;",
        ""
      ].join("\n")
    });
    const workspace = discoverGitWorkspace(root);
    const input = workspace.inputs.find((item) =>
      item.path === "src/branches.ts"
    );
    expect(input).toBeDefined();
    const facts = extractTypeScriptFile(input!);

    expect(facts.unknownRelations).toBe(7);
    expect(reasonCounts(facts.unknownRelationDiagnostics)).toEqual({
      TS_EXTRACT_CALL_CALLEE_UNSUPPORTED: 1,
      TS_EXTRACT_COMMONJS_EXPORT_ASSIGNMENT: 1,
      TS_EXTRACT_DYNAMIC_IMPORT_ARGUMENT_NONLITERAL: 1,
      TS_EXTRACT_EXPORT_TARGET_NONLITERAL: 1,
      TS_EXTRACT_IMPORT_SPECIFIER_NONLITERAL: 1,
      TS_EXTRACT_NEW_CALLEE_UNSUPPORTED: 1,
      TS_EXTRACT_REQUIRE_ARGUMENT_NONLITERAL: 1
    });
  });

  it("maps every database graph predicate with one fixed primary reason", () => {
    expect(databaseReferenceDiagnosticReason(false, false)).toBe(
      "DB_REFERENCE_TARGET_AND_RELATION_UNSUPPORTED"
    );
    expect(databaseReferenceDiagnosticReason(false, true)).toBe(
      "DB_REFERENCE_TARGET_ABSENT"
    );
    expect(databaseReferenceDiagnosticReason(true, false)).toBe(
      "DB_REFERENCE_RELATION_UNSUPPORTED"
    );
    expect(databaseReferenceDiagnosticReason(true, true)).toBeUndefined();
  });

  it("maps every application-query admission and uncertainty predicate", () => {
    const admitted = {
      sourcePresent: true,
      profilePresent: true,
      bindingPresent: true,
      analysisSupported: true,
      indexTruncated: false
    };
    expect(applicationQueryAdmissionDiagnosticReason({
      ...admitted,
      sourcePresent: false
    })).toBe("AQ_STATIC_SOURCE_ENTITY_ABSENT");
    expect(applicationQueryAdmissionDiagnosticReason({
      ...admitted,
      profilePresent: false
    })).toBe("AQ_PROFILE_ABSENT");
    expect(applicationQueryAdmissionDiagnosticReason({
      ...admitted,
      bindingPresent: false
    })).toBe("AQ_POLICY_BINDING_ABSENT");
    expect(applicationQueryAdmissionDiagnosticReason({
      ...admitted,
      analysisSupported: false
    })).toBe("AQ_ANALYSIS_STATUS_UNSUPPORTED");
    expect(applicationQueryAdmissionDiagnosticReason({
      ...admitted,
      indexTruncated: true
    })).toBe("AQ_DATABASE_INDEX_TRUNCATED");
    expect(applicationQueryAdmissionDiagnosticReason(admitted)).toBeUndefined();

    expect([
      "template_substitution",
      "concatenation",
      "nonliteral",
      "missing_argument",
      "sql_too_large",
      "malformed_sql"
    ].map((reason) => applicationQueryUncertaintyDiagnosticReason(
      reason as Parameters<typeof applicationQueryUncertaintyDiagnosticReason>[0]
    ))).toEqual([
      "AQ_DYNAMIC_TEMPLATE_SUBSTITUTION",
      "AQ_DYNAMIC_CONCATENATION",
      "AQ_DYNAMIC_NONLITERAL",
      "AQ_MISSING_ARGUMENT",
      "AQ_SQL_TOO_LARGE",
      "AQ_MALFORMED_SQL"
    ]);
  });

  it("selects a deterministic static-query reason independent of target order", () => {
    const select = (
      reasons: readonly RelationDiagnosticPrimaryReason[]
    ): RelationDiagnosticPrimaryReason | undefined => reasons.reduce(
      (current, candidate) =>
        selectApplicationQueryStaticLinkDiagnosticReason(current, candidate),
      undefined as RelationDiagnosticPrimaryReason | undefined
    );
    expect(select([
      "AQ_TARGET_EVIDENCE_NOT_CURRENT",
      "AQ_TARGET_MATCH_ABSENT"
    ])).toBe("AQ_TARGET_MATCH_ABSENT");
    expect(select([
      "AQ_TARGET_MATCH_ABSENT",
      "AQ_TARGET_EVIDENCE_NOT_CURRENT"
    ])).toBe("AQ_TARGET_MATCH_ABSENT");
    expect(select([
      "AQ_TARGET_MATCH_ABSENT",
      "AQ_LINK_BUDGET_EXHAUSTED"
    ])).toBe("AQ_LINK_BUDGET_EXHAUSTED");
    expect(select([
      "AQ_LINK_BUDGET_EXHAUSTED",
      "AQ_TARGET_MATCH_ABSENT"
    ])).toBe("AQ_LINK_BUDGET_EXHAUSTED");
  });

  it("maps every Supabase application-to-database predicate", () => {
    expect(applicationDatabaseIdentityDiagnosticReason(false)).toBe(
      "SUPABASE_ANALYSIS_IDENTITY_MISMATCH"
    );
    expect(applicationDatabaseIdentityDiagnosticReason(true)).toBeUndefined();
    const admitted = {
      profilePresent: true,
      targetCount: 1,
      allTargetsPresent: true,
      confidence: "confirmed" as const
    };
    expect(applicationDatabaseReferenceDiagnosticReason({
      ...admitted,
      profilePresent: false
    })).toBe("SUPABASE_PROFILE_ABSENT");
    expect(applicationDatabaseReferenceDiagnosticReason({
      ...admitted,
      targetCount: 0
    })).toBe("SUPABASE_TARGET_SET_EMPTY");
    expect(applicationDatabaseReferenceDiagnosticReason({
      ...admitted,
      allTargetsPresent: false
    })).toBe("SUPABASE_CATALOG_TARGET_ABSENT");
    expect(applicationDatabaseReferenceDiagnosticReason({
      ...admitted,
      confidence: "unknown"
    })).toBe("SUPABASE_REFERENCE_CONFIDENCE_UNKNOWN");
    expect(applicationDatabaseReferenceDiagnosticReason({
      ...admitted,
      confidence: "may"
    })).toBe("SUPABASE_REFERENCE_CONFIDENCE_MAY");
    expect(applicationDatabaseReferenceDiagnosticReason(admitted)).toBeUndefined();
  });

  it("maps every Next.js route/action/Supabase/test contributor predicate", () => {
    expect(nextResultIdentityDiagnosticReason(false)).toBe(
      "NEXT_RESULT_IDENTITY_MISMATCH"
    );
    expect(nextResultIdentityDiagnosticReason(true)).toBeUndefined();
    expect(nextRouteDiagnosticReason(false, false)).toBe(
      "NEXT_ROUTE_SOURCE_ABSENT"
    );
    expect(nextRouteDiagnosticReason(true, false)).toBe(
      "NEXT_ROUTE_PROFILE_ABSENT"
    );
    expect(nextRouteDiagnosticReason(true, true)).toBeUndefined();
    expect(nextActionDiagnosticReason(false, false)).toBe(
      "NEXT_ACTION_SOURCE_ABSENT"
    );
    expect(nextActionDiagnosticReason(true, false)).toBe(
      "NEXT_ACTION_PROFILE_ABSENT"
    );
    expect(nextActionDiagnosticReason(true, true)).toBeUndefined();

    const supabase = {
      entryPresent: true,
      profilePresent: true,
      queryPresent: true,
      confidenceConfirmed: true
    };
    expect(nextSupabaseDiagnosticReason({
      ...supabase,
      entryPresent: false
    })).toBe("NEXT_SUPABASE_ENTRY_ABSENT");
    expect(nextSupabaseDiagnosticReason({
      ...supabase,
      profilePresent: false
    })).toBe("NEXT_SUPABASE_PROFILE_ABSENT");
    expect(nextSupabaseDiagnosticReason({
      ...supabase,
      queryPresent: false
    })).toBe("NEXT_SUPABASE_QUERY_ABSENT");
    expect(nextSupabaseDiagnosticReason({
      ...supabase,
      confidenceConfirmed: false
    })).toBe("NEXT_SUPABASE_CONFIDENCE_NOT_CONFIRMED");
    expect(nextSupabaseDiagnosticReason(supabase)).toBeUndefined();

    const test = {
      entryPresent: true,
      testPresent: true,
      profilePresent: true
    };
    expect(nextTestDiagnosticReason({
      ...test,
      entryPresent: false
    })).toBe("NEXT_TEST_ENTRY_ABSENT");
    expect(nextTestDiagnosticReason({
      ...test,
      testPresent: false
    })).toBe("NEXT_TEST_ENTITY_ABSENT");
    expect(nextTestDiagnosticReason({
      ...test,
      profilePresent: false
    })).toBe("NEXT_TEST_PROFILE_ABSENT");
    expect(nextTestDiagnosticReason(test)).toBeUndefined();
  });

  it("preserves semantic graph populations and signature when diagnostics are disabled", () => {
    const root = repository({
      "src/main.ts": [
        "const target = './dynamic.js';",
        "export function run() { missing(); return import(target); }",
        ""
      ].join("\n")
    });
    const enabled = new AtlasEngine().index(root, ["node:test"], "full");
    const disabled = new AtlasEngine({
      relationDiagnosticSummaryEnabled: false
    }).index(root, ["node:test"], "full");

    expect(enabled.statistics.indexedFiles).toBe(disabled.statistics.indexedFiles);
    expect(enabled.statistics.entities).toBe(disabled.statistics.entities);
    expect(enabled.statistics.edges).toBe(disabled.statistics.edges);
    expect(enabled.scope.unknownRelations).toBe(disabled.scope.unknownRelations);
    expect(semanticGraphSignature(enabled.graph)).toBe(
      semanticGraphSignature(disabled.graph)
    );
    expect(enabled.relationDiagnostics?.summary.primaryReasonTotals).not
      .toContainEqual(expect.objectContaining({ primaryReason: "UNATTRIBUTED" }));
  });

  it("separates corpus-policy generation and cache identity from diagnostic-only drift", () => {
    const root = repository({
      "src/main.ts": "export const main = true;\n",
      "tests/stress/node_modules/dependency/index.ts": [
        "const target = './dynamic.js';",
        "export function dependency() { return import(target); }",
        ""
      ].join("\n")
    });
    const cache = new MemoryExtractorCache();
    const defaultIndex = new AtlasEngine({ extractorCache: cache }).index(
      root,
      ["node:test"],
      "full"
    );
    const admittedOptions = {
      extractorCache: cache,
      workspaceCorpusAdmissionPolicy: {
        reAdmittedDependencyStorePrefixes: [
          "tests/stress/node_modules/dependency"
        ]
      }
    } as const;
    const admitted = new AtlasEngine(admittedOptions).index(
      root,
      ["node:test"],
      "full"
    );
    const admittedWarm = new AtlasEngine(admittedOptions).index(
      root,
      ["node:test"],
      "full"
    );

    expect(defaultIndex.statistics.indexedFiles).toBe(1);
    expect(admitted.statistics.indexedFiles).toBe(2);
    expect(admitted.graph.snapshotId).not.toBe(defaultIndex.graph.snapshotId);
    expect(admitted.scope.unknownRelations).toBeGreaterThan(
      defaultIndex.scope.unknownRelations
    );
    expect(admitted.statistics.persistentCacheHits).toBe(0);
    expect(admittedWarm.statistics.persistentCacheHits).toBe(2);
    expect(admittedWarm.graph.snapshotId).toBe(admitted.graph.snapshotId);
    expect(semanticGraphSignature(admittedWarm.graph)).toBe(
      semanticGraphSignature(admitted.graph)
    );
  });

  it("keeps the versioned A6/A4 reason registry closed and within the ADR cap", () => {
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).toHaveLength(64);
    expect(new Set(RELATION_DIAGNOSTIC_PRIMARY_REASONS).size).toBe(64);
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).toContain("TS_WASM_CALL_RUNTIME_DEPENDENT");
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS.length).toBeLessThanOrEqual(64);
    expect(RELATION_DIAGNOSTIC_PRIMARY_REASONS).not.toEqual(expect.arrayContaining([
      "EXPECTED_UNKNOWN",
      "CAPABILITY_GAP",
      "LIKELY_DEFECT"
    ]));
  });
});
