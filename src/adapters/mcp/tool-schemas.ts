import * as z from "zod/v4";
import path from "node:path";

const profileSchema = z.enum([
  "node:development",
  "node:test",
  "node:production",
  "browser:development",
  "browser:test",
  "browser:production",
  "edge:development",
  "edge:test",
  "edge:production"
]);

const entityKindSchema = z.enum([
  "repository", "module", "file", "symbol", "route", "api_operation",
  "query", "database_object", "migration", "environment", "test", "job",
  "queue", "external_service", "generated_artifact"
]);

const relationKindSchema = z.enum([
  "contains", "imports", "exports", "calls", "reads", "writes",
  "references", "applies_to", "grants_on", "executes", "exposes", "tests",
  "generates", "generated_from", "migrates", "deploys_to", "observed_call",
  "may_call"
]);

const workspaceInputShape = {
  root: z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => path.isAbsolute(value), {
      message: "The workspace root must be an absolute path."
    })
    .describe(
      "Absolute canonical Git root already authorized by the MCP client roots capability or trusted server startup configuration."
    ),
  profiles: z
    .array(profileSchema)
    .min(1)
    .max(9)
    .optional()
    .describe("Runtime/build profiles. Defaults to node:development.")
};

import { releaseEnvelope } from "../../core/application/release-readiness.js";
import { MAX_CONTEXT_FILES, MAX_CONTEXT_RECEIPTS } from "../../core/application/verified-context.js";
import { MAX_CHANGE_TEST_RESULTS } from "../../core/application/change-test-results.js";

const contextId = z.string().regex(/^context:[0-9a-f]{24}$/u);
const contextProof = z.string().regex(/^context-proof:[0-9a-f]{24}$/u);
const contextCursor = z.string().regex(/^context-page:[0-9a-f]{24}\.\d{1,9}$/u);
const contextPageProof = z.string().regex(/^context-page-proof:[0-9a-f]{24}$/u);
const contextFileList = z.array(z.string().min(1).max(4_096)).max(MAX_CONTEXT_FILES);
const contextFiles = contextFileList.min(1);

export const atlasStatusInputSchema = z.object({
  ...workspaceInputShape,
  relationPage: z.object({snapshotId:z.string().min(1), reason:z.string().min(1).max(128).optional(),
    path:z.string().min(1).max(1024).optional(), callerId:z.string().regex(/^entity:[0-9a-f]{24}$/u).optional(),
    offset:z.int().nonnegative().optional(), limit:z.int().min(1).max(50).optional()}).strict().optional()
    .describe("Page unresolved sites on a fresh snapshot by exact reason, path or caller id. Offset starts at zero."),
  functionPage: z.object({snapshotId:z.string().min(1), path:z.string().min(1).max(1024).optional(),
    offset:z.int().nonnegative().optional(), limit:z.int().min(1).max(50).optional()}).strict().optional()
    .describe("Inventory indexed function and method symbols and their incoming and outgoing call counts."),
  compact: z.boolean().optional().describe("Return totals and a few input examples instead of file inventories.")
}).strict();

export const atlasImpactInputSchema = z
  .object({
    ...workspaceInputShape,
    workflow: z.discriminatedUnion("kind", [
      z.object({kind:z.literal("diagnose"),traceSteps:z.boolean().optional(),cursor:z.string().min(1).max(48).optional()}).strict(),
      z.object({kind:z.literal("files"),changed:z.boolean().optional(),cursor:z.string().min(1).max(48).optional(),
        atGeneration:z.string().max(128).optional(),
        compact:z.boolean().optional().describe("Return the paginated file inventory, priority, test and coverage indicators without detailed evidence."),
        inspect:z.enum(["sites","deep"]).optional().describe("Explain sites in selected files. Deep mode retries static resolution within a bounded source scope."),
        inspectFiles:z.array(z.string().min(1).max(4096)).max(8).optional().describe("Additional exact indexed files for this inspection."),
        inspectSiteOffset:z.int().nonnegative().optional().describe("Continue a site report using its nextSiteOffset with the same generation and options.")
      }).strict(),
      z.object({kind:z.literal("summary"),changed:z.boolean().optional(),
        miniMap:z.union([z.boolean(),z.literal("auto")]).optional().describe("One exact symbol. Use auto for focused context (B) or expanded map (C) by risk. True forces the full map with eight checks per page."),
        includeTargetContext:z.boolean().optional().describe("With miniMap on the first page, include the compact verified context for the target file. This can return source text."),
        mapCursor:z.string().regex(/^(map:[0-9a-f]{24})\.\d{1,8}$/u).optional().describe("Continue miniMap candidates on the same generation and locator."),
        intent:z.literal("signature").optional().describe("Prioritize callers, re-exports, endpoints and tests without filtering the inventory."),
        includeExcerpt:z.boolean().optional().describe("Read up to five hash-verified source lines per target, up to 200 characters each."),
        plannedFiles:z.array(z.string().min(1).max(4096)).max(1000).optional().describe("Before editing, list known workspace-relative edit targets for automatic map selection. Also checks changes since the baseline generation or Git HEAD."),
        baselineGeneration:z.string().regex(/^snapshot:[0-9a-f]{24}$/u).optional().describe("Compare to the pre-edit Atlas generation using the same locators and bounds. Omit changed:true."),
         verificationCursor:z.string().min(1).max(48).optional().describe("Continue verifyAgain using the same locator, baseline generation and traversal bounds."),
         incomingHttp: z.boolean().optional().describe("For reached fixed HTTP routes, inspect indexed request sites for matching methods and paths with unverified origins."),
         testResults: z.object({ generation: z.string().regex(/^snapshot:[0-9a-f]{24}$/u),
           files: z.array(z.object({ path: z.string().min(1).max(4096),
             outcome: z.enum(["passed", "failed", "skipped"]) }).strict()).max(MAX_CHANGE_TEST_RESULTS)
         }).strict().optional().describe("Optional runner outcomes reported by the caller for exact indexed tests in the current generation.")
       }).strict(),
      z.object({ kind: z.literal("context"), atGeneration: z.string().regex(/^snapshot:[0-9a-f]{24}$/u).optional(),
        files: contextFiles.optional().describe("Select exact indexed impact files. Defaults to the target and highest-priority files."),
        includeSources: z.boolean().optional().describe("Return bounded source for sites without verified context."),
        compact: z.boolean().optional().describe("Group facts by file, merge overlapping source, and return one page proof."),
        forceRead: z.boolean().optional().describe("Request current source even when previously acknowledged."),
        cursor: contextCursor.optional().describe("Continue this site's inventory using nextCursor, the same locator and file selection.")
      }).strict(),
      z.object({kind:z.literal("review")}).strict(),
      z.object({kind:z.literal("release"), environment:z.string().max(160),deployment:z.string().max(160),
        stages:z.array(z.string().max(160)).max(20).optional(), requirements:z.array(z.string().max(160)).min(1).max(32).optional(), evidence:releaseEnvelope.optional()}).strict()
    ]).optional().describe("summary prioritizes files; files gives the paginated reverse impact inventory; context checks reusable, verified source ranges for one exact locator; diagnose traces evidence; review compares two commits; release checks a signed receipt."),
    needleScope: z.string().min(1).max(1024).optional().describe(
      "Opt in to local Needle 3 only when one English description in paths has no exact match. Supply an indexed relative directory or file."
    ),
    paths: z
      .array(z.string().min(1).max(4_096))
      .min(1)
      .max(100)
      .describe("Changed workspace-relative paths or stable entity IDs."),
    maxDepth: z.int().min(0).max(100).optional(),
    maxResults: z.int().min(1).max(500).optional(),
    direction: z.enum(["forward", "reverse"]).optional().describe(
      "Traversal direction. Reverse is change impact; forward follows dependencies."
    ),
    maxNodes: z.int().min(1).max(5_000).optional(),
    maxPaths: z.int().min(1).max(100).optional()
  })
  .strict();

export const atlasExplainInputSchema = z
  .object({
    ...workspaceInputShape,
    entityId: z
      .string()
      .min(1)
      .max(4_096)
      .describe("Workspace-relative path, unique name, or stable entity ID."),
    maxResults: z.int().min(1).max(500).optional()
  })
  .strict();

export const atlasPathInputSchema = z
  .object({
    ...workspaceInputShape,
    from: z.string().min(1).max(4_096),
    to: z.string().min(1).max(4_096),
    maxDepth: z.int().min(0).max(100).optional(),
    maxResults: z.int().min(1).max(500).optional(),
    constraints: z.object({
      direction: z.enum(["forward", "reverse"]).optional(),
      requiredIntermediates: z.array(z.string().min(1).max(4_096))
        .max(32).optional(),
      allowedRelations: z.array(relationKindSchema).min(1).max(32).optional(),
      requiredRelations: z.array(relationKindSchema).max(32).optional(),
      startKind: entityKindSchema.optional(),
      endKind: entityKindSchema.optional(),
      mustIncludeSymbol: z.string().min(1).max(4_096).optional(),
      excludedPathPrefixes: z.array(z.string().min(1).max(4_096))
        .max(32).optional(),
      preferCallable: z.boolean().optional()
    }).strict().optional()
  })
  .strict();

const testTraceSpan = z.object({
  path: z.string().min(1).max(4096),
  startLine: z.int().positive(), startColumn: z.int().positive(),
  endLine: z.int().positive(), endColumn: z.int().positive()
}).strict();
export const atlasRefreshInputSchema = z
  .object({
    ...workspaceInputShape,
    mode: z.enum(["incremental", "full"]).optional(),
    testTrace: z.object({
      generation: z.string().regex(/^snapshot:[0-9a-f]{24}$/u), profile: z.string().max(80),
      testPath: z.string().min(1).max(4096), runId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/u),
      calls: z.array(z.object({site:testTraceSpan,target:testTraceSpan,owner:testTraceSpan.optional()}).strict()).max(256)
    }).strict().optional().describe("Opt in to recording client-observed direct calls for one indexed test and generation. Exact source spans, 1-based, end exclusive. Replaces the same run. Empty calls removes it. Never executes code."),
    sourceLink: z.object({
      generation: z.string().regex(/^snapshot:[0-9a-f]{24}$/u),
      testPath: z.string().min(1).max(4_096),
      target: z.string().min(1).max(4_096),
      readLine: z.int().positive().optional()
    }).strict().optional().describe(
      "Verify and retain one test-to-symbol or test-to-route source link in the current generation. Supply the indexed test path, target locator, and optional source read line. Does not refresh the graph."
    ),
    contextCheck: z.object({
      generation: z.string().regex(/^snapshot:[0-9a-f]{24}$/u),
      target: z.string().min(1).max(4_096), files: contextFiles.optional(), cursor: contextCursor.optional(),
      pageProof: contextPageProof.optional(),
      mapProof: z.string().regex(/^map-proof:[0-9a-f]{24}$/u).optional().describe("Also pin reviewed static map evidence for drift detection, never a test outcome."),
      receipts: z.array(z.object({ id: contextId, proof: contextProof }).strict()).min(1).max(MAX_CONTEXT_RECEIPTS).optional()
    }).strict().refine(check => (check.pageProof === undefined) !== (check.receipts === undefined), {
      message: "Acknowledge one page proof or individual context receipts."
    }).optional().describe("Acknowledge the inspected source on one context page without refreshing the index.")
  })
  .strict().refine(input => [input.sourceLink,input.testTrace,input.contextCheck,input.mode].filter(item => item !== undefined).length <= 1, {
    message: "Choose graph refresh, source-link verification, test trace or context acknowledgement."
  });

const completenessReasonSchema = z.object({
  code: z.enum([
    "MISSING_IDENTITY",
    "MISSING_PROFILE",
    "OVERLAY_NOT_FRESH",
    "EXTRACTOR_PARTIAL",
    "EXTRACTOR_UNAVAILABLE",
    "PARSE_FAILURE",
    "SKIPPED_UNKNOWN_IMPACT",
    "UNKNOWN_RELATION",
    "STALE_EVIDENCE",
    "TRUNCATED", "SYMBOL_SELECTION_UNCONFIRMED"
  ]),
  message: z.string(),
  subject: z.string().optional()
});

export const completenessSchema = z.object({
  state: z.enum(["complete", "incomplete"]),
  verdict: z.enum(["safe_to_scope", "incomplete"]),
  blockingReasons: z.array(completenessReasonSchema),
  advisoryReasons: z.array(completenessReasonSchema)
});

const scopeSchema = z.object({
  projectId: z.string(),
  revision: z.string(),
  worktreeId: z.string(),
  analysisContextId: z.string().optional(),
  postgresBaselineId: z.string().optional(),
  overlayId: z.string(),
  stagedOverlayId: z.string(),
  unstagedOverlayId: z.string(),
  overlayFreshness: z.enum(["fresh", "stale", "unknown"]),
  profiles: z.array(z.string()),
  extractors: z.array(
    z.object({
      extractorId: z.string(),
      extractorVersion: z.string(),
      subject: z.string(),
      status: z.enum(["supported", "partial", "unsupported", "failed"]),
      detail: z.string().optional()
    })
  ),
  parseFailures: z.array(
    z.object({
      path: z.string(),
      extractorId: z.string(),
      message: z.string(), code:z.string().optional(), line:z.int().optional(),
      endLine:z.int().optional(), hint:z.string().optional(),
      candidatePath:z.string().optional(), candidateLine:z.int().optional()
    })
  ),
  skippedInputs: z.array(
    z.object({
      path: z.string(),
      reason: z.string(),
      impact: z.enum(["safe_exclusion", "unknown_impact"])
    })
  ),
  unknownRelations: z.number(),
  staleEvidence: z.number(),
  truncated: z.boolean(),
  generatedAt: z.string()
});

const workspaceIdentitySchema = z.object({
  projectId: z.string(),
  revision: z.string(),
  worktreeId: z.string(),
  overlayId: z.string(),
  stagedOverlayId: z.string(),
  unstagedOverlayId: z.string(),
  root: z.string(),
  generatedAt: z.string()
});

const databaseReferenceDiagnosticEntrySchema = z.object({
  code: z.enum([
    "SUPABASE_DYNAMIC_DATABASE_TARGET",
    "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED"
  ]),
  graphReason: z.enum([
    "SUPABASE_DYNAMIC_TARGET_UNSUPPORTED",
    "SUPABASE_STATIC_TARGET_UNRESOLVED"
  ]),
  count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
}).strict();

const databaseReferenceDiagnosticsSchema = z.discriminatedUnion(
  "availability",
  [
    z.object({
      schemaVersion: z.literal("1"),
      availability: z.literal("available"),
      generationId: z.string().min(1).max(4_096),
      sourceAggregateDigest: z.string().regex(/^[a-f0-9]{64}$/u),
      totalCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      diagnostics: z.array(databaseReferenceDiagnosticEntrySchema).length(2)
    }).strict(),
    z.object({
      schemaVersion: z.literal("1"),
      availability: z.enum([
        "diagnostics_not_available_legacy",
        "diagnostics_disabled",
        "failed"
      ])
    }).strict()
  ]
);

const refreshRuntimeIdentitySchema = z.object({
  processInstanceId: z.string().regex(/^refresh-process:[a-f0-9]{24}$/u),
  nodeVersion: z.string().regex(/^v\d+\.\d+\.\d+$/u),
  platform: z.string().min(1).max(64),
  architecture: z.string().min(1).max(64),
  pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
}).strict();

const refreshProvenanceSchema = z.object({
  schemaVersion: z.literal("impact-atlas.refresh-provenance.v1"),
  requestCorrelationId:
    z.string().regex(/^refresh-request:[a-f0-9]{24}$/u),
  requestProcess: refreshRuntimeIdentitySchema,
  requested: z.object({
    projectId: z.string().min(1).max(512),
    worktreeId: z.string().min(1).max(512),
    overlayId: z.string().min(1).max(512),
    profiles: z.array(profileSchema).min(1).max(9)
  }).strict(),
  mode: z.enum(["incremental", "full"]),
  startedAt: z.iso.datetime(),
  terminalAt: z.iso.datetime(),
  terminalState: z.enum([
    "published", "reused_current_generation", "failed"
  ]),
  candidateGenerationId: z.string().min(1).max(512),
  publishedSnapshotId: z.string().min(1).max(512),
  publisherProcess: refreshRuntimeIdentitySchema.nullable(),
  currentPointerResult: z.enum([
    "published_snapshot_current",
    "published_snapshot_superseded",
    "not_confirmed"
  ]),
  failureStage: z.enum([
    "NONE", "resolve_workspace", "prepare_source_intent",
    "pre_publish_revalidation", "index_and_publish",
    "post_publish_revalidation", "bound_receipt"
  ]),
  failureCode: z.enum([
    "NONE", "INVALID_ARGUMENT", "WORKSPACE_UNAVAILABLE",
    "WORKSPACE_NOT_AUTHORIZED", "STATE_UNAVAILABLE", "NOT_INDEXED",
    "GENERATION_INCOMPATIBLE",
    "PROJECT_LOCKED", "STALE_WORKSPACE", "RESULT_TOO_LARGE",
    "GRAPH_CONFLICT", "INTERNAL_ERROR"
  ]),
  anotherPublisherWon: z.boolean(),
  superseded: z.boolean(),
  databaseSemanticIdentityVersion: z.string().min(1).max(64),
  databaseCatalogGraphVersion: z.string().min(1).max(64)
}).strict();

const statisticsSchema = z.object({
  workspaceInputs: z.number(),
  indexedFiles: z.number(),
  changedFiles: z.array(z.string()),
  reusedFiles: z.array(z.string()),
  removedFiles: z.array(z.string()),
  entities: z.number(),
  edges: z.number(),
  persistentCacheHits: z.number(),
  invalidation: z.object({
    reason: z.enum(["configuration_changed", "extractor_schema_changed"]),
    scope: z.literal("all_supported_inputs"),
    affectedFiles: z.number()
  }).optional(),
  generationCacheHit: z.boolean().optional()
});

const traversalSchema = z.object({
  maxDepth: z.number(),
  maxResults: z.number(),
  reachedDepth: z.number(),
  resultCount: z.number(),
  truncated: z.boolean(),
  direction: z.enum(["forward", "reverse", "both"]).optional(),
  status: z.enum(["complete", "partial", "incomplete"]).optional(),
  maxNodes: z.number().optional(),
  maxPaths: z.number().optional(),
  currentDepth: z.number().optional(),
  visitedNodes: z.number().optional(),
  visitedEntities: z.array(z.string()).optional(),
  exploredPaths: z.number().optional(),
  frontierCount: z.number().optional(),
  frontiers: z.array(z.object({
    entityId: z.string(),
    depth: z.number(),
    reason: z.enum([
      "terminal",
      "external-frontier",
      "dynamic-frontier",
      "cycle",
      "depth-limit",
      "node-limit",
      "path-limit",
      "result-limit",
      "unknown-relation",
      "profile-excluded",
      "authorization-boundary",
      "missing-extractor",
      "truncated-mcp-receipt"
    ]),
    continuation: z.string().optional()
  })).optional(),
  cycles: z.array(z.object({
    entities: z.array(z.string()),
    closingEdgeId: z.string()
  })).optional(),
  deepestPaths: z.array(z.object({
    entities: z.array(z.string()),
    edgeIds: z.array(z.string()),
    depth: z.number(),
    stopReason: z.enum([
      "terminal",
      "external-frontier",
      "dynamic-frontier",
      "cycle",
      "depth-limit",
      "node-limit",
      "path-limit",
      "result-limit",
      "unknown-relation",
      "profile-excluded",
      "authorization-boundary",
      "missing-extractor",
      "truncated-mcp-receipt"
    ])
  })).optional()
});

const sourceLocationSchema = z.object({
  path: z.string(),
  startLine: z.number(),
  startColumn: z.number(),
  endLine: z.number().optional(),
  endColumn: z.number().optional()
});

const evidenceSchema = z.object({
  kind: z.enum(["extracted", "resolved", "observed", "inferred", "ambiguous"]),
  confidence: z.enum(["confirmed", "may", "observed", "unknown"]),
  extractorId: z.string(),
  extractorVersion: z.string(),
  revision: z.string(),
  profile: z.string(),
  provenance: z.enum([
    "static_source",
    "replayed_schema",
    "live_introspection",
    "runtime_observation",
    "inference"
  ]),
  sourceTruthClass: z.enum([
    "SOURCE_MIGRATION",
    "SOURCE_GENERATED_TYPE",
    "SOURCE_APPLICATION_REFERENCE",
    "SOURCE_CONFIG",
    "SOURCE_STATIC_DERIVATION"
  ]).optional(),
  validFrom: z.string(),
  validTo: z.string().optional(),
  stale: z.boolean(),
  location: sourceLocationSchema.optional(),
  detail: z.string().optional()
});

export const atlasGraphEntitySchema = z.object({
  id: z.string(),
  lineageId: z.string(),
  snapshotId: z.string(),
  kind: entityKindSchema,
  name: z.string(),
  attributes: z.record(
    z.string(),
    z.union([z.string(), z.number(), z.boolean()])
  )
});

export const atlasGraphEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  relation: relationKindSchema,
  directed: z.literal(true),
  evidence: z.array(evidenceSchema).min(1),
  condition: z.string().optional()
});

const errorSchema = z.object({
  code: z.enum([
    "INVALID_ARGUMENT",
    "WORKSPACE_UNAVAILABLE",
    "WORKSPACE_NOT_AUTHORIZED",
    "STATE_UNAVAILABLE",
    "NOT_INDEXED",
    "GENERATION_INCOMPATIBLE",
    "PROJECT_LOCKED",
    "STALE_WORKSPACE",
    "RESULT_TOO_LARGE",
    "GRAPH_CONFLICT",
    "INTERNAL_ERROR"
  ]),
  message: z.string(),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional()
});

function resultSchema<T extends z.ZodType>(data: T) {
  return z
    .object({
      ok: z.boolean(),
      data: data.optional(),
      error: errorSchema.optional(),
      runtime: z.object({
        instance: z.uuid(),
        loadedRelease: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
        installedRelease: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
        state: z.enum(["current", "restart_required", "unknown"])
      }).optional()
    })
    .superRefine((value, context) => {
      if (value.ok && value.data === undefined) {
        context.addIssue({
          code: "custom",
          message: "Successful Atlas results require data."
        });
      }
      if (!value.ok && value.error === undefined) {
        context.addIssue({
          code: "custom",
          message: "Failed Atlas results require an error."
        });
      }
    });
}

const capabilitiesSchema = z.object({
  apiVersion: z.literal("1"),
  extractorVersions: z.record(z.string(), z.string()).optional(),
  transport: z.literal("stdio"),
  persistence: z.literal("sqlite-immutable-generations"),
  tools: z.array(z.string()),
  profiles: z.array(z.string()),
  limits: z.object({
    maxPaths: z.number(),
    maxDepth: z.number(),
    maxResults: z.number(),
    maxOutputBytes: z.number()
  }),
  hooksRequired: z.literal(false)
});

const calibrationCapabilityCountsSchema = z.object({
  supported: z.number().int().nonnegative(),
  partial: z.number().int().nonnegative(),
  unsupported: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  not_applicable: z.number().int().nonnegative(),
  not_checked: z.number().int().nonnegative()
}).strict();

const calibrationStatusSummarySchema = z.object({
  schemaVersion: z.literal("1"),
  semanticSchemaVersion: z.literal("2").optional(),
  profiles: z.array(z.object({
    profileId: z.string(),
    lifecycleState: z.enum([
      "not_calibrated", "calibrating", "calibrated",
      "partially_calibrated", "stale", "incompatible", "blocked",
      "unsupported"
    ]),
    generation: z.string(),
    validationSequence: z.number().int().positive(),
    driftStatus: z.enum(["current", "selectively_stale", "incompatible"]),
    technologies: z.number().int().nonnegative(),
    capabilities: calibrationCapabilityCountsSchema,
    modules: z.number().int().nonnegative(),
    seeds: z.number().int().nonnegative(),
    recommendedProfiles: z.array(z.string()).max(9),
    unclassifiedEntities: z.number().int().nonnegative(),
    ambiguousEntities: z.number().int().nonnegative(),
    sharedEntities: z.number().int().nonnegative(),
    crossModuleEntities: z.number().int().nonnegative(),
    truncated: z.boolean(),
    moduleQuality: z.object({
      moduleEligibleEntities: z.number().int().nonnegative(),
      classifiedEligibleEntities: z.number().int().nonnegative(),
      unclassifiedEligibleEntities: z.number().int().nonnegative(),
      ambiguousEligibleEntities: z.number().int().nonnegative(),
      moduleEligibleAnchors: z.number().int().nonnegative(),
      classifiedEligibleAnchors: z.number().int().nonnegative(),
      unclassifiedEligibleAnchors: z.number().int().nonnegative(),
      ambiguousEligibleAnchors: z.number().int().nonnegative(),
      nonEligibleEntities: z.number().int().nonnegative(),
      sharedPlatformEntities: z.number().int().nonnegative(),
      crossModuleEntities: z.number().int().nonnegative(),
      routeOnlyCandidates: z.number().int().nonnegative(),
      multiLayerCandidates: z.number().int().nonnegative(),
      evidenceCategoryCoverage: z.number().int().nonnegative()
    }).strict().optional(),
    proposedPaths: z.number().int().nonnegative().optional(),
    validatedPaths: z.number().int().nonnegative().optional(),
    failedPaths: z.number().int().nonnegative().optional(),
    availableGenerations: z.array(z.string()).max(9).optional(),
    scopedCompleteness: z.object({
      complete: z.number().int().nonnegative(),
      incomplete: z.number().int().nonnegative(),
      not_checked: z.number().int().nonnegative()
    }).strict().optional(),
    semanticDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    recordBytes: z.number().int().nonnegative().max(4194304).optional(),
    reuse: z.object({
      mode: z.enum(["cold", "warm", "selective"]),
      reusedSections: z.number().int().nonnegative(),
      recomputedSections: z.number().int().nonnegative(),
      skippedSections: z.number().int().nonnegative()
    }).strict().optional()
  }).strict()).max(9)
}).strict();

const inputCoverageSchema = z.object({
  stages:z.record(z.string(),z.int().nonnegative()).optional(),
  distinctReports:z.int().nonnegative().optional(),
  diagnosticExamples:z.array(z.object({extractorId:z.string(),path:z.string(),code:z.string().optional(),
    line:z.int().optional(),hint:z.string().optional(),candidatePath:z.string().optional(),candidateLine:z.int().optional()})).max(12).optional(),
  relations:z.object({totalAttempts:z.int().nonnegative(),otherAttempts:z.int().nonnegative(),
    reasons:z.array(z.object({code:z.string(),count:z.int().nonnegative()})).max(40)}).optional(),
  migrationIssues: z.array(z.object({code:z.string(),count:z.int().positive(),files:z.int().positive()})).max(8).optional(),
  otherMigrationCodes: z.int().nonnegative().optional(),
  migrationReview:z.array(z.object({path:z.string(),line:z.int().positive(),code:z.string(),hint:z.string(),
    candidatePath:z.string().optional(),candidateLine:z.int().positive().optional()})).max(32).optional(),
  additionalMigrationLocations:z.int().nonnegative().optional(),
  failureExamples: z.array(z.object({extractorId:z.string(),path:z.string()})).max(8),
  byCause: z.object({no_extractor: z.int().nonnegative(), build_or_cache: z.int().nonnegative(), other: z.int().nonnegative()}),
  skipped: z.int().nonnegative(), failures: z.int().nonnegative(), failedPaths: z.int().nonnegative(),
  byExtractor: z.record(z.string(), z.int().nonnegative()),
  groups: z.array(z.object({cause: z.enum(["no_extractor","build_or_cache","other"]), area: z.string(),
    role: z.string(), format: z.string(), reason: z.string(), count: z.int().positive(), example: z.string()})).max(24),
  otherGroups: z.int().nonnegative(), otherInputs: z.int().nonnegative()
});

const projectCoverageSchema = z.object({
  workspace: z.object({
    presentInputs: z.int().nonnegative(), excludedBeforeAnalysis: z.int().nonnegative(),
    languages: z.array(z.object({ name: z.string(), files: z.int().positive() })).max(12),
    manifestRoots: z.array(z.object({ root: z.string(), kinds: z.array(z.string()) })).max(12),
    testCandidates: z.int().nonnegative()
  }),
  index: z.object({
    generation: z.string(), revision: z.string(), overlay: z.string(), profiles: z.array(z.string()),
    freshness: z.enum(["fresh", "stale", "unknown"]), indexedFiles: z.int().nonnegative(),
    intentionalExclusions: z.int().nonnegative(), unknownImpactInputs: z.int().nonnegative(),
    failedPaths: z.int().nonnegative(),
    analyzers: z.array(z.object({
      id: z.string(), supported: z.int(), partial: z.int(), unsupported: z.int(), failed: z.int()
    })).max(12)
  }).nullable(),
  omitted: z.object({ languages: z.int(), manifestRoots: z.int(), analyzers: z.int() })
});

export const atlasStatusOutputSchema = resultSchema(
  z.object({
    indexed: z.boolean(),
    totals: z.object({ indexedFiles: z.int(), entities: z.int(), edges: z.int(),
      parseFailures: z.int(), skippedInputs: z.int() }).optional(),
    relationSummary: z.object({located:z.int(), unlocated:z.int()}).optional(),
    relationPage: z.object({snapshotId:z.string(),matched:z.int(),unlocated:z.int(),nextOffset:z.int().nullable(),
      entries:z.array(z.object({producer:z.string(),reason:z.string(),path:z.string(),line:z.int(),column:z.int().optional(),
        callerId:z.string().optional(),block:z.string().optional(),candidateIds:z.array(z.string())}))}).optional(),
    functionPage: z.object({snapshotId:z.string(),indexedFunctions:z.int(),matched:z.int(),nextOffset:z.int().nullable(),
      entries:z.array(z.object({id:z.string(),name:z.string(),path:z.string(),line:z.int().nullable(),kind:z.string(),
        incoming:z.int(),possibleIncoming:z.int(),outgoing:z.int(),possibleOutgoing:z.int(),locatedOpen:z.int()}))}).optional(),
    inputCoverage: inputCoverageSchema.optional(),
    projectCoverage: projectCoverageSchema.optional(),
    testObservations: z.object({runs:z.int(),pairs:z.int()}).optional(),
    generationCompatibility: z.enum(["not_indexed", "compatible", "incompatible"]).optional(),
    snapshotId: z.string().optional(),
    workspace: workspaceIdentitySchema,
    scope: scopeSchema,
    completeness: completenessSchema,
    statistics: statisticsSchema.optional(),
    capabilities: capabilitiesSchema,
    calibration: calibrationStatusSummarySchema.optional(),
    databaseReferenceDiagnostics:
      databaseReferenceDiagnosticsSchema.optional()
  })
);

const processTraceSchema = z.object({
  basis: z.literal("ordered_dependency_checks"), runtimeExecutionClaimed: z.literal(false),
  firstUnprovenTransition: z.int().min(1).max(3).nullable(),
  transitions: z.array(z.object({
    from: z.string(), to: z.string(),
    status: z.enum(["unresolved_endpoint", "same_endpoint", "no_indexed_path", "search_truncated", "dependency_path"]),
    certainty: z.enum(["confirmed", "may", "unknown"]).optional(), reason: z.string().optional(),
    edges: z.array(z.object({id:z.string(),relation:z.string(),certainty:z.enum(["confirmed","may","unknown"])})).optional(),
    evidenceOrigins: z.array(z.string()).optional()
  })).min(1).max(3)
});
const diagnosisReport = z.looseObject({
      androidHttp: z.object({total:z.int(),truncated:z.boolean(),sites:z.array(z.object({
        id:z.string(),path:z.string(),line:z.int(),column:z.int(),status:z.enum(["linked","stopped","source_observation"]),
        reason:z.string(),member:z.string(),address:z.string().nullable(),targetRoute:z.string().nullable()
      }))}).optional(),
      direction: z.literal("forward").optional(),
      forward: z.object({generation:z.string(),completeness:z.enum(["complete","incomplete"]),
        traversal:traversalSchema,reachedCount:z.int(),displayedEdgesTruncated:z.boolean(),runtimeExecutionClaimed:z.literal(false)
      }).nullable().optional(),
      selection: z.enum(["resolved", "choose_candidate", "no_match"]),
      candidates: z.array(z.looseObject({ id: z.string(), name: z.string(), reason: z.string() })),
      impact: z.looseObject({ tests: z.array(z.looseObject({ reason: z.string() })), gaps: z.array(z.string()) }).nullable(),
      dependencies: z.array(z.looseObject({ relation: z.string() }))
    });

const frontierEntity = z.object({ id: z.string(), name: z.string(), kind: z.string(), path: z.string(), line: z.int().nullable() });
const workflowFrontierStop = z.object({ at: z.string(), next: z.string(), reason: z.enum(["depth", "entities"]),
  relation: z.string(), nextDepth: z.int(), current: frontierEntity, neighbor: frontierEntity,
  location: z.looseObject({path: z.string(), startLine: z.int()}).nullable(), confidence: z.string() });

const workspaceChangeScope = z.object({
  state: z.enum(["text", "whole_file", "no_text_changes", "unavailable"]),
  scope: z.enum(["changed_declarations", "whole_file"]),
  ranges: z.int(),
  reason: z.enum(["git_worktree_diff_unavailable", "source_changed_or_unreadable", "no_indexed_source", "non_text_diff"]).optional(),
  comparison: z.enum(["git_diff", "pinned_blob"]).optional(),
  baselineReviewNeeded: z.boolean()
});

const memberSite = z.object({path: z.string(), line: z.int(), column: z.int()});
const memberCoverage = z.object({
  directReferenceSites: z.int(), directFiles: z.int(), examples: z.array(memberSite).max(5),
  runtimeDispatch: z.literal("requires_separate_evidence"),
  dispatch: z.object({
    siteProfilesWithCandidate: z.int(), siteProfilesWithoutCandidate: z.int(),
    missing: z.array(memberSite.extend({profile: z.string(),
      reason: z.enum(["external_declaration_unverified", "receiver_implementation_unknown"])})).max(3)
  }).optional(),
  ownerReview: z.object({locator: z.string(), reason: z.literal("owner_references_only"), totalSites: z.int(),
    examples: z.array(memberSite).max(3)}).optional()
});

const sourceReadRange = z.object({ startLine: z.int().positive(), endLine: z.int().positive() });
const sourceChange = z.enum(["added", "removed", "modified", "unchanged", "unavailable"]);
const fileReadSites = {
  indexedReadSites: z.int().nonnegative(),
  readSites: z.array(z.object({ line: z.int().positive(), range: sourceReadRange, reason: z.string() })).max(3)
};
const entitySelection = z.enum(["resolved", "choose_candidate", "no_match"]);
const comparisonSelection = z.object({ before: entitySelection, after: entitySelection });
const impactComparison = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unavailable"), selection: comparisonSelection }),
  z.object({
    state: z.literal("compared"), selection: comparisonSelection, completeness: z.enum(["complete", "incomplete"]),
    targets: z.object({ before: z.string().nullable(), after: z.string().nullable() }),
    fileDelta: z.object({ added: z.int().nonnegative(), removed: z.int().nonnegative() }),
    relations: z.object({
      counts: z.object({ added: z.int().nonnegative(), removed: z.int().nonnegative(), evidenceChanged: z.int().nonnegative() }),
      examples: z.array(z.object({ change: z.enum(["added", "removed", "evidenceChanged"]), from: z.string(),
        to: z.string(), relation: z.string(), paths: z.array(z.string()).max(3) })).max(8)
    }),
    verifyAgain: z.object({
      total: z.int().nonnegative(), nextCursor: z.string().nullable(),
      files: z.array(z.object({
        path: z.string(), sourceChange, membership: z.enum(["same", "entered", "left"]),
        readFrom: z.enum(["current", "baseline_graph"]).nullable(), test: z.boolean(),
        range: sourceReadRange.nullable(), baselineRange: sourceReadRange.optional(), reason: z.string()
      })).max(12)
    })
  })
]);

const contextCoverage = z.object({
  storage: z.enum(["available", "unavailable"]), completeness: z.enum(["complete", "incomplete"]),
  totalFiles: z.int().nonnegative(), unselectedFiles: z.int().nonnegative(), totalSites: z.int().nonnegative(),
  nextCursor: contextCursor.nullable()
});
const contextEvidence = z.object({ relation: z.string(), from: z.string(), to: z.string().nullable(),
  confidence: z.enum(["confirmed", "may", "observed", "unknown"]) });
const contextState = z.enum(["read", "reuse", "unavailable"]);
const fileInventoryPage = z.object({
  offset: z.int(), size: z.int(), totalFiles: z.int(), verificationFiles: z.int(), nextCursor: z.string().nullable()
});
const fileVerificationStrategy = z.enum(["confirmed_relations", "direct_http_contract", "all_files", "no_files_in_scope"]);
const compactFileInventoryReport = z.object({
  format: z.literal("compact"), selection: entitySelection,
  candidates: z.array(z.looseObject({ id: z.string(), name: z.string(), reason: z.string() })),
  impact: z.object({
    generation: z.string(), freshness: z.enum(["fresh", "stale", "unknown"]),
    completeness: z.enum(["complete", "incomplete"]), traversalTruncated: z.boolean(),
    verificationStrategy: fileVerificationStrategy, totalTests: z.int(), page: fileInventoryPage,
    changes: workspaceChangeScope.optional(),
    coverage: z.object({
      reasons: z.array(z.string()), gapsInScope: z.int().nonnegative(),
      baselineReviewNeeded: z.literal(true).optional(), detailedSqlSourceLeads: z.literal(true).optional(),
      depthStops: z.int().optional(), entityStops: z.int().optional(), omittedSeeds: z.int().optional()
    }),
    files: z.array(z.object({
      path: z.string(), indexedReadSites: z.int().nonnegative(),
      isTest: z.literal(true).optional(), verifyFirst: z.literal(true).optional(), httpContractTest: z.literal(true).optional(),
      onlyViaAggregateSchema: z.literal(true).optional(), directRelations: z.array(z.string()).optional()
    }))
  }).nullable()
});

const workflowWorkspace = z.object({
  root: z.string(), worktreeId: z.string(), revision: z.string(), overlay: z.string(), profiles: z.array(z.string())
}).optional();

const workflowOutput = z.discriminatedUnion("workflow", [
  z.object({
    workflow: z.literal("context"), snapshotId: z.string(), workspace: workflowWorkspace,
    report: z.union([
      contextCoverage.extend({
        generation: z.string(), locator: z.string(), target: frontierEntity,
        files: contextFileList, outsideScope: contextFileList, filesWithoutSites: contextFileList,
        items: z.array(z.object({
          path: z.string(), range: sourceReadRange, line: z.int().positive(), column: z.int().positive(),
          state: contextState, id: contextId.optional(), source: z.string().optional(), proof: contextProof.optional(),
          evidence: contextEvidence, textOnly: z.literal(true).optional()
        })).max(MAX_CONTEXT_RECEIPTS)
      }),
      contextCoverage.extend({
        format: z.literal("compact"), outsideScope: contextFileList.optional(), filesWithoutSites: contextFileList.optional(),
        pageProof: contextPageProof.optional(),
        files: z.array(z.object({
          path: z.string(),
          facts: z.array(contextEvidence.extend({
            sites: z.array(z.object({ line: z.int().positive(), column: z.int().positive(),
              reusedRange: z.tuple([z.int().positive(), z.int().positive()]).optional(),
              textOnly: z.literal(true).optional(),
              unavailable: z.literal(true).optional()
            })).min(1).max(MAX_CONTEXT_RECEIPTS)
          })).max(MAX_CONTEXT_RECEIPTS),
          source: z.array(z.object({ startLine: z.int().positive(), source: z.string() })).max(MAX_CONTEXT_RECEIPTS).optional()
        })).max(MAX_CONTEXT_FILES)
      })
    ])
  }),
  z.object({
    workflow: z.literal("summary"), snapshotId: z.string(), workspace: workflowWorkspace,
    report: z.object({ generation: z.string(), revision: z.string(), profile: z.array(z.string()), overlay: z.string(),
      baselineGeneration: z.string().optional(), baselineRevision: z.string().optional(), baselineOverlay: z.string().optional(),
      workspaceDelta: z.object({ changedFiles: z.int().nonnegative(),
        examples: z.array(z.object({ path: z.string(), state: z.enum(["added", "removed", "modified"]) })).max(8)
      }).optional(),
      planComparison: z.looseObject({state:z.enum(["compared","unavailable"])}).optional(),
      reports: z.array(z.looseObject({
        locator: z.string(), selection: entitySelection,
        changes: workspaceChangeScope.optional(),
        targetRead: z.object({ path: z.string(), reason: z.literal("declaration"),
          range: sourceReadRange.nullable(), sourceChange: sourceChange.optional() }).optional(),
        firstRead: z.array(z.looseObject({ path: z.string(), line: z.int().nullable(), reason: z.string(),
          range: sourceReadRange.nullable(), ...fileReadSites, sourceChange: sourceChange.optional(),
          excerptState: z.enum(["verified", "stale", "unavailable"]).optional()
        })).max(5).optional(),
        nextChecks: z.array(z.looseObject({ kind: z.enum(["inspect_input", "follow_frontier", "expand_seed_budget",
          "verify_runtime_binding", "inspect_sql_source_leads", "check_source_references", "compare_baseline",
          "confirm_locator", "check_locator_in_source"])
        })).max(4),
         comparison: impactComparison.optional(),
         testVerification: z.object({
           provenance: z.enum(["client_reported", "no_results_reported"]),
           counts: z.object({ selected: z.int().nonnegative(), passed: z.int().nonnegative(),
             failed: z.int().nonnegative(), skipped: z.int().nonnegative(), not_reported: z.int().nonnegative() }),
           outsideSelectedImpact: z.int().nonnegative(),
           next: z.array(z.object({ path: z.string(), outcome: z.enum(["failed", "skipped", "not_reported"]) })).max(3)
         }).optional()
      })).min(1).max(4)
    })
  }),
  z.object({
    workflow: z.literal("diagnose"), snapshotId: z.string(), workspace: workflowWorkspace,
    report: z.union([diagnosisReport, z.object({reports: z.array(diagnosisReport).min(2).max(4), processTrace:processTraceSchema.optional()})])
  }),
  z.object({
    workflow: z.literal("files"), snapshotId: z.string(), workspace: workflowWorkspace,
    report: z.union([compactFileInventoryReport, z.object({
      selection: z.enum(["resolved", "choose_candidate", "no_match"]),
      candidates: z.array(z.looseObject({ id: z.string(), name: z.string(), reason: z.string() })),
      impact: z.looseObject({
        generation: z.string(), revision: z.string(), profile: z.array(z.string()),
        completeness: z.enum(["complete", "incomplete"]), graphCompleteness: z.enum(["complete", "incomplete"]),
        traversalTruncated: z.boolean(), verificationStrategy: fileVerificationStrategy,
        freshness: z.enum(["fresh", "stale", "unknown"]), gaps: z.array(z.string()),
        totalConsumers: z.int(), totalTests: z.int(), totalFrontier: z.int(),
        bounds: z.object({maxDepth: z.int(), maxEntities: z.int(), depth: z.int(), entities: z.int(), omittedSeeds: z.int()}),
        search: z.object({expanded: z.boolean(), seeds: z.int(), changes: workspaceChangeScope.optional(),
          initialBounds: z.object({maxDepth:z.int(),maxEntities:z.int(),depthStops:z.int(),entityStops:z.int(),omittedSeeds:z.int()})}),
        catalogEvidence: z.object({receiptCount: z.int(), examples: z.array(z.object({id:z.string(),name:z.string()}))}),
        graphCoverage: z.object({
          observedCalls: z.object({pairs:z.int(),examples:z.array(z.object({
            path:z.string(),line:z.int(),column:z.int(),profile:z.string(),target:z.string(),detail:z.string()
          })).max(3)}).optional(),
          typeMember: memberCoverage.optional(),
          implementedSignatures: z.object({total: z.int(),
            signatures: z.array(memberCoverage.extend({locator: z.string()})).max(3)}).optional(),
          unknownRelations: z.int(), parseFailures: z.int(),
          unknownImpactInputs: z.int(), staleEvidence: z.int(), blockingReasons: z.array(z.string()) }),
        frontier: z.object({
          distinctNeighbors: z.int(), stops: z.array(workflowFrontierStop), examplesByLimit: z.object({
            depth: workflowFrontierStop.optional(), entities: workflowFrontierStop.optional()
          }),
          continuation: z.object({workflow:z.object({kind: z.literal("diagnose"), cursor: z.string().nullable()}),maxDepth:z.int(),maxNodes:z.int()}).nullable()
        }),
        siteAnalysis: z.object({
          mode: z.enum(["sites","deep"]), generation: z.string(),
          scope: z.literal("selected_indexed_files"), closedWorld: z.literal(false),
          filesExamined: z.array(z.string()).max(24), sourceFilesOpened: z.array(z.string()).max(24),
          unopenedImpactFiles: z.int().nonnegative(), unopenedDependencyFiles: z.int().nonnegative(),
          checks: z.int().nonnegative(), withheldSites: z.int().nonnegative(),
          siteOffset: z.int().nonnegative(), nextSiteOffset: z.int().positive().nullable(),
          sites: z.array(z.object({
            path: z.string(), line:z.int().nullable(), column:z.int().optional(), profile:z.string().optional(),
            kind: z.enum(["call","reference","database","http","input"]), reason:z.string(),
            diagnosticCode: z.int().positive().optional(), extractorId: z.string().optional(),
            targets: z.array(z.object({
              id:z.string().optional(), name:z.string(), path:z.string().optional(),
              evidence:z.enum(["confirmed","may","observed","signature","scoped_candidate"])
            })).max(8).optional(),
            valueOrigins: z.array(z.object({address:z.string(),path:z.string(),line:z.int()})).max(16).optional()
          })).max(96)
        }).optional(),
        sourceVerification: z.object({
          kind: z.literal("postgres_routine_text"), evidence: z.literal("lexical"), fileScope: z.string(),
          eligibleFiles: z.int(), uncheckedFiles: z.int(), additionalFiles: z.int(),
          matches: z.array(z.object({ path: z.string(), inGraphFiles: z.boolean(), matchingLines: z.int(), sites: z.array(z.object({
            line: z.int(), spelling: z.enum(["signature", "qualified_name", "identifier"])
          })) }))
        }).optional(),
        page: fileInventoryPage,
        files: z.array(z.object({
          path: z.string(), onlyViaAggregateSchema: z.boolean(), directRelations: z.array(z.string()), onConfirmedTestChain: z.boolean(), isTest: z.boolean(), verifyFirst: z.boolean(),
          httpContractTest: z.literal(true).optional(), ...fileReadSites
        }))
      }).nullable()
    })])
  }),
  z.object({
    workflow: z.literal("review"), snapshotId: z.string(), workspace: workflowWorkspace,
    report: z.looseObject({ base: z.string(), head: z.string(), total: z.int(), truncated: z.boolean(),
      changes: z.array(z.looseObject({ status: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
      impactDelta: z.looseObject({ partial: z.boolean() }) })
  }),
  z.object({
    workflow: z.literal("release"), snapshotId: z.string(), workspace: workflowWorkspace,
    report: z.looseObject({ verdict: z.enum(["verified", "unverified", "blocked"]), reason: z.string(),
      checks: z.array(z.looseObject({ check: z.string(), status: z.string() })),
      runtime: z.looseObject({ verified: z.boolean(), correlationId: z.string().nullable() }) })
  })
]);

export const atlasImpactOutputSchema = resultSchema(
  z.union([workflowOutput,z.object({
    summary: z.object({ affectedEntities: z.int(), affectedFiles: z.int(), evidenceLocations: z.int(), entitiesWithoutFile: z.int(),
      fileExamples: z.array(z.string()) }),
    symbolSearch: z.object({ provider: z.literal("needle3"), status: z.literal("suggested"), description: z.string(),
      scope: z.string(), searched: z.int(), candidates: z.array(z.object({
        id: z.string(), name: z.string(), path: z.string(), similarity: z.number(), nameMatch: z.literal(true).optional()
      })) }).optional(),
    changedEntities: z.array(z.string()),
    impactedEntities: z.array(z.string()),
    traversedEdges: z.array(atlasGraphEdgeSchema),
    traversal: traversalSchema,
    scope: scopeSchema,
    completeness: completenessSchema
  })])
);

export const atlasExplainOutputSchema = resultSchema(
  z.object({
    entity: atlasGraphEntitySchema,
    incoming: z.array(atlasGraphEdgeSchema),
    outgoing: z.array(atlasGraphEdgeSchema),
    traversal: traversalSchema,
    scope: scopeSchema,
    completeness: completenessSchema
  })
);

const activeReachabilitySchema = z.object({
  schemaVersion: z.literal("impact-atlas.active-reachability.v1"),
  classification: z.enum([
    "ACTIVE_ENTRY_REACHABLE",
    "ACTIVE_MEMBER_REACHABLE",
    "EXPORTED_BUT_UNPROVEN",
    "DORMANT_OR_ORPHAN",
    "TEST_ONLY",
    "GENERATED",
    "UNKNOWN"
  ]),
  certainty: z.enum(["confirmed", "may", "unknown"]),
  rootEntityIds: z.array(z.string()).max(32),
  rootEntityIdsTruncated: z.boolean(),
  sourceTruthClass: z.literal("SOURCE_STATIC_DERIVATION"),
  runtimeExecutionClaimed: z.literal(false)
});

const pathEndpointCandidateSchema = z.object({
  entityId: z.string(),
  identity: z.string(),
  kind: entityKindSchema,
  name: z.string(),
  path: z.string().optional(),
  activeReachability: activeReachabilitySchema
});

const applicationDatabasePathContractSchema = z.object({
  schemaVersion: z.literal("impact-atlas.application-database-path.v1"),
  status: z.enum([
    "PATH_MATCHED",
    "PATH_PARTIAL_WITH_EXACT_MISSING_HOP",
    "PATH_UNSUPPORTED_WITH_EXACT_REASON",
    "PATH_AMBIGUOUS_WITH_CANDIDATES"
  ]),
  requestedStart: z.string(),
  requestedEnd: z.string(),
  start: pathEndpointCandidateSchema.optional(),
  end: pathEndpointCandidateSchema.optional(),
  candidates: z.array(pathEndpointCandidateSchema).max(32),
  orderedNodes: z.array(pathEndpointCandidateSchema),
  orderedEdges: z.array(z.object({
    edgeId: z.string(),
    source: z.string(),
    target: z.string(),
    relation: relationKindSchema,
    direction: z.enum(["forward", "reverse"]),
    certainty: z.enum(["confirmed", "may", "unknown"]),
    evidenceIdentities: z.array(z.string())
  })),
  direction: z.enum(["forward", "reverse"]),
  certainty: z.enum(["confirmed", "may", "unknown"]),
  evidenceIdentity: z.string(),
  activeReachabilityClass: z.enum([
    "ACTIVE_ENTRY_REACHABLE",
    "ACTIVE_MEMBER_REACHABLE",
    "EXPORTED_BUT_UNPROVEN",
    "DORMANT_OR_ORPHAN",
    "TEST_ONLY",
    "GENERATED",
    "UNKNOWN"
  ]),
  queryBounds: z.object({
    maxDepth: z.number().int().nonnegative(),
    maxResults: z.number().int().positive(),
    stateBudget: z.number().int().positive()
  }),
  truncation: z.object({
    truncated: z.boolean(),
    reason: z.enum(["NONE", "DEPTH_LIMIT", "STATE_BUDGET", "NODE_LIMIT"])
  }),
  frontier: z.array(z.object({
    entityId: z.string(),
    depth: z.number().int().nonnegative(),
    candidateEdgeIds: z.array(z.string()).max(32)
  })),
  exactStopReason: z.string(),
  runtimeExecutionClaimed: z.literal(false)
});

export const atlasPathOutputSchema = resultSchema(
  z.object({
    from: z.string(),
    to: z.string(),
    found: z.boolean(),
    entities: z.array(z.string()),
    edges: z.array(atlasGraphEdgeSchema),
    traversal: traversalSchema,
    scope: scopeSchema,
    completeness: completenessSchema,
    receipt: z.object({
      status: z.enum(["matched", "no_match", "bounded"]),
      missingStep: z.object({
        kind: z.enum(["source", "required_intermediate", "required_relation", "target"]),
        value: z.string(),
        afterEntityId: z.string().optional()
      }).optional()
    }).optional(),
    pathContract: applicationDatabasePathContractSchema
  })
);

export const atlasRefreshOutputSchema = resultSchema(z.union([
  z.object({ snapshotId: z.string(), contextCheck: z.object({ acknowledged: z.int().positive(), mapPinned: z.literal(true).optional() }) }),
  z.object({
    published: z.literal(true),
    inputCoverage: inputCoverageSchema.optional(),
    snapshotId: z.string(),
    scope: scopeSchema,
    completeness: completenessSchema,
    statistics: statisticsSchema,
    calibration: calibrationStatusSummarySchema.optional(),
    databaseReferenceDiagnostics:
      databaseReferenceDiagnosticsSchema.optional(),
    refreshProvenance: refreshProvenanceSchema
  }),
  z.object({
    snapshotId: z.string(),
    testTrace: z.object({state:z.enum(["recorded","removed"]), pairs:z.int(), confidence:z.literal("observed")})
  }),
  z.object({
    snapshotId: z.string(),
    sourceLink: z.union([
      z.object({ state: z.enum(["recorded", "already_indexed"]), source: z.string(), target: z.string(),
        testPath: z.string(), targetPath: z.string(), readLine: z.int().positive() }),
      z.object({ state: z.literal("unverified"), reason: z.enum(["source_or_target_unavailable", "exact_file_read_unproven"]) })
    ])
  })
]));
