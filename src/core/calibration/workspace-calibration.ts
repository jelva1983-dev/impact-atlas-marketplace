import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import type { AtlasIndex } from "../application/atlas-engine.js";
import type {
  AnalysisScope,
  DependencyEdge,
  EntityId,
  Evidence,
  GraphEntity,
  ProjectGraph,
  RelationConfidence,
  RelationKind,
  SnapshotId
} from "../domain/index.js";
import { sha256, stableId } from "../infrastructure/hash.js";
import type { GitWorkspaceSnapshot, WorkspaceInput } from "../workspace/git-workspace.js";
import {
  CALIBRATION_CAPABILITY_POLICY_VERSION,
  CALIBRATION_COMPLETENESS_POLICY_VERSION,
  CALIBRATION_DRIFT_POLICY_VERSION,
  CALIBRATION_ELIGIBILITY_POLICY_VERSION,
  CALIBRATION_EVIDENCE_WEIGHTS,
  CALIBRATION_GOLDEN_PATH_POLICY_VERSION,
  CALIBRATION_LIMITS,
  CALIBRATION_MODULE_POLICY,
  CALIBRATION_PROJECTION_LIMITS,
  CALIBRATION_MODULE_POLICY_VERSION,
  CALIBRATION_PROFILE_POLICY_VERSION,
  CALIBRATION_SCHEMA_VERSION,
  CALIBRATION_STATUS_SCHEMA_VERSION,
  CALIBRATION_SEED_POLICY_VERSION,
  type CalibrationCapabilityId,
  type CalibrationCapabilityResult,
  type CalibrationCapabilityStatus,
  type CalibrationComponentVersion,
  type CalibrationDriftObservation,
  type CalibrationEntityEligibility,
  type CalibrationEvidenceCategory,
  type CalibrationEvidenceReference,
  type CalibrationGoldenPath,
  type CalibrationIdentity,
  type CalibrationLifecycleState,
  type CalibrationModuleQuality,
  type CalibrationModuleCandidate,
  type CalibrationModuleMembership,
  type CalibrationProfileRecommendation,
  type CalibrationReferenceExpectation,
  type CalibrationReferenceRecall,
  type CalibrationScopeKind,
  type CalibrationSeed,
  type CalibrationStatusSummary,
  type CalibrationExecutionReceipt,
  type CalibrationPhaseName,
  type CalibrationPhaseReceipt,
  type CalibrationTestMapping,
  type ModuleMembershipClassification,
  type ModuleEligibilityClass,
  type ModuleMembershipEvidence,
  type RepositoryTechnologyObservation,
  type ScopedCompletenessBoundary,
  type ScopedCompletenessProjection,
  type SeedRepairReceipt,
  type WorkspaceCalibration
} from "./calibration-domain.js";
import {
  calibrationSemanticRecordBytes,
  createCalibrationSemanticDigests
} from "./calibration-record-storage.js";

const MAX_PACKAGE_BYTES = 1024 * 1024;
const MODULE_TRAVERSAL_DEPTH = CALIBRATION_MODULE_POLICY.traversalDepth;
const MODULE_TRAVERSAL_ENTITIES = CALIBRATION_MODULE_POLICY.traversalEntities;
const MODULE_MEMBERSHIP_THRESHOLD = CALIBRATION_MODULE_POLICY.membershipThreshold;
const MODULE_PROPAGATION_THRESHOLD = CALIBRATION_MODULE_POLICY.propagationThreshold;
const MODULE_AMBIGUITY_DELTA = CALIBRATION_MODULE_POLICY.ambiguityDelta;
const GOLDEN_PATH_DEPTH = CALIBRATION_MODULE_POLICY.goldenPathDepth;

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedUnique(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort(compareCodePoints));
}

function boundedText(value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (Buffer.byteLength(normalized, "utf8") <= CALIBRATION_LIMITS.reasonBytes) {
    return normalized;
  }
  let result = "";
  for (const character of normalized) {
    if (
      Buffer.byteLength(`${result}${character}…`, "utf8") >
      CALIBRATION_LIMITS.reasonBytes
    ) {
      break;
    }
    result += character;
  }
  return `${result}…`;
}

function entityPath(entity: GraphEntity): string | undefined {
  const value = entity.attributes.path;
  return typeof value === "string" ? value.replaceAll("\\", "/") : undefined;
}

function evidenceReference(
  category: CalibrationEvidenceReference["category"],
  subject: string,
  detail: string,
  options: {
    readonly path?: string | undefined;
    readonly entityId?: EntityId | undefined;
    readonly relation?: RelationKind | undefined;
  } = {}
): CalibrationEvidenceReference {
  const material = JSON.stringify({ category, subject, detail, ...options });
  return Object.freeze({
    evidenceId: stableId("calibration-evidence", material),
    category,
    subject: boundedText(subject),
    detail: boundedText(detail),
    ...(options.path === undefined ? {} : { path: options.path }),
    ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
    ...(options.relation === undefined ? {} : { relation: options.relation })
  });
}

function technology(
  category: RepositoryTechnologyObservation["category"],
  name: string,
  status: RepositoryTechnologyObservation["status"],
  confidence: RelationConfidence,
  evidence: readonly CalibrationEvidenceReference[]
): RepositoryTechnologyObservation {
  return Object.freeze({
    technologyId: stableId("technology", `${category}|${name}`),
    category,
    name,
    status,
    confidence,
    evidence: Object.freeze(evidence.slice(0, CALIBRATION_LIMITS.evidencePerItem))
  });
}

interface PackageManifest {
  readonly path: string;
  readonly value: Readonly<Record<string, unknown>>;
}

const EXCLUDED_WORKSPACE_ENTRYPOINT_SEGMENTS = new Set([
  ".git",
  ".next",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
  "vendor"
]);

function isWorkspaceOwnedManifest(relativePath: string): boolean {
  const segments = relativePath.split("/").slice(0, -1);
  return !segments.some((segment) => EXCLUDED_WORKSPACE_ENTRYPOINT_SEGMENTS.has(segment));
}

function safePackageManifest(input: WorkspaceInput): PackageManifest | undefined {
  if (
    input.state !== "present"
    || path.posix.basename(input.path) !== "package.json"
    || !isWorkspaceOwnedManifest(input.path)
  ) {
    return undefined;
  }
  try {
    if (statSync(input.absolutePath).size > MAX_PACKAGE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(input.absolutePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    return { path: input.path, value: parsed as Readonly<Record<string, unknown>> };
  } catch {
    return undefined;
  }
}

function packageNames(manifests: readonly PackageManifest[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const manifest of manifests) {
    for (const key of ["dependencies", "devDependencies", "peerDependencies"] as const) {
      const section = manifest.value[key];
      if (typeof section !== "object" || section === null || Array.isArray(section)) {
        continue;
      }
      for (const name of Object.keys(section)) names.add(name);
    }
  }
  return names;
}

function pathEvidence(
  workspace: GitWorkspaceSnapshot,
  predicate: (pathValue: string) => boolean,
  subject: string,
  detail: string
): CalibrationEvidenceReference | undefined {
  const input = workspace.inputs.find((item) =>
    item.state === "present" && predicate(item.path)
  );
  return input === undefined
    ? undefined
    : evidenceReference("technology", subject, detail, { path: input.path });
}

export function detectRepositoryTechnologies(
  index: Pick<AtlasIndex, "graph" | "scope" | "workspace">
): readonly RepositoryTechnologyObservation[] {
  const manifests = index.workspace.inputs
    .map(safePackageManifest)
    .filter((item): item is PackageManifest => item !== undefined);
  const packages = packageNames(manifests);
  const paths = index.workspace.inputs
    .filter((item) => item.state === "present")
    .map((item) => item.path);
  const observations: RepositoryTechnologyObservation[] = [];
  const add = (value: RepositoryTechnologyObservation | undefined): void => {
    if (value !== undefined && observations.length < CALIBRATION_LIMITS.technologies) {
      observations.push(value);
    }
  };
  const tsPath = paths.find((value) => /\.(?:[cm]?ts|tsx)$/iu.test(value));
  if (tsPath !== undefined) {
    add(technology("language", "TypeScript", "detected", "confirmed", [
      evidenceReference("technology", "TypeScript", "A bounded workspace input has a TypeScript extension.", { path: tsPath })
    ]));
  }
  const jsPath = paths.find((value) => /\.(?:[cm]?js|jsx)$/iu.test(value));
  if (jsPath !== undefined) {
    add(technology("language", "JavaScript", "detected", "confirmed", [
      evidenceReference("technology", "JavaScript", "A bounded workspace input has a JavaScript extension.", { path: jsPath })
    ]));
  }
  const route = index.graph.entities.find((entity) => entity.kind === "route");
  const serverAction = index.graph.entities.find((entity) =>
    entity.kind === "api_operation" && entity.attributes.entryKind === "nextjs_server_action"
  );
  const nodeEvidence = route === undefined && serverAction === undefined
    ? pathEvidence(index.workspace, (value) => /(?:^|\/)package\.json$/u.test(value), "Node.js", "A Node package manifest is present.")
    : evidenceReference("technology", "Node.js", "A server route or Server Action is indexed.", {
        entityId: (route ?? serverAction)?.id
      });
  if (nodeEvidence !== undefined) {
    add(technology("runtime", "Node.js", "detected", "confirmed", [nodeEvidence]));
  }
  const reactEvidence = packages.has("react")
    ? evidenceReference("technology", "React", "A package manifest declares React.", {
        path: manifests.find((item) => {
          const text = JSON.stringify(item.value);
          return text.includes('"react"');
        })?.path
      })
    : pathEvidence(index.workspace, (value) => /\.tsx$/iu.test(value), "React", "A TSX source input is present; framework identity remains possible.");
  if (reactEvidence !== undefined) {
    add(technology("framework", "React", packages.has("react") ? "detected" : "possible", packages.has("react") ? "confirmed" : "may", [reactEvidence]));
  }
  if (packages.has("next") || route !== undefined || serverAction !== undefined) {
    add(technology("framework", "Next.js", "detected", "confirmed", [
      route === undefined
        ? evidenceReference("technology", "Next.js", "A package manifest declares Next.js.")
        : evidenceReference("technology", "Next.js", "A Next.js route handler is indexed.", { entityId: route.id, path: entityPath(route) })
    ]));
  }
  const browserEvidence = pathEvidence(
    index.workspace,
    (value) => /(?:^|\/)(?:service-worker|sw)\.[cm]?[jt]s$/iu.test(value) || /(?:^|\/)manifest(?:\.webmanifest|\.json)$/iu.test(value),
    "Browser",
    "A service-worker or web-manifest input is present."
  ) ?? (reactEvidence === undefined ? undefined : evidenceReference("technology", "Browser", "React source is evidence for a browser-capable profile."));
  if (browserEvidence !== undefined) {
    add(technology("runtime", "Browser", "detected", "confirmed", [browserEvidence]));
  }
  const edgeEvidence = pathEvidence(
    index.workspace,
    (value) => /(?:^|\/)middleware\.[cm]?[jt]s$/iu.test(value),
    "Edge",
    "A middleware entrypoint is present; exact runtime still requires adapter evidence."
  ) ?? (index.graph.entities.find((entity) => entity.attributes.runtime === "edge") === undefined
    ? undefined
    : evidenceReference("technology", "Edge", "An indexed entrypoint declares the Edge runtime."));
  if (edgeEvidence !== undefined) {
    add(technology("runtime", "Edge", "detected", "confirmed", [edgeEvidence]));
  }
  const databaseObject = index.graph.entities.find((entity) => entity.kind === "database_object");
  const supabasePath = paths.find((value) => /(?:^|\/)supabase\/(?:config\.toml|migrations\/[^/]+\.sql)$/iu.test(value));
  if (packages.has("@supabase/supabase-js") || supabasePath !== undefined) {
    add(technology("database", "Supabase", "detected", "confirmed", [
      evidenceReference("technology", "Supabase", "Supabase package or project layout evidence is present.", {
        ...(supabasePath === undefined ? {} : { path: supabasePath })
      })
    ]));
  }
  if (databaseObject !== undefined || paths.some((value) => /(?:^|\/)migrations\/[^/]+\.sql$/iu.test(value))) {
    add(technology("database", "PostgreSQL", databaseObject === undefined ? "possible" : "detected", databaseObject === undefined ? "may" : "confirmed", [
      databaseObject === undefined
        ? evidenceReference("technology", "PostgreSQL", "A SQL migration layout is present; dialect remains possible.")
        : evidenceReference("technology", "PostgreSQL", "A PostgreSQL-family database object is indexed.", { entityId: databaseObject.id })
    ]));
  }
  const tests = index.graph.entities.find((entity) => entity.kind === "test");
  if (tests !== undefined) {
    add(technology("testing", "Test sources", "detected", "confirmed", [
      evidenceReference("technology", "Tests", "A test entity is indexed.", { entityId: tests.id, path: entityPath(tests) })
    ]));
  }
  if (manifests.length > 1 || manifests.some((item) => item.value.workspaces !== undefined)) {
    add(technology("workspace", "Monorepo", "detected", "confirmed", [
      evidenceReference("technology", "Monorepo", "Multiple package manifests or an explicit workspaces field is present.")
    ]));
  }
  const unsupportedExtensions = sortedUnique(paths.flatMap((value) => {
    const match = /\.(py|go|rs|java|cs|rb|php|swift|kt|kts|cpp|cc|c|h)$/iu.exec(value);
    return match?.[1] === undefined ? [] : [`.${match[1].toLowerCase()}`];
  }));
  if (unsupportedExtensions.length > 0) {
    add(technology("unsupported_input", `Unsupported source extensions: ${unsupportedExtensions.join(", ")}`, "unsupported", "confirmed", [
      evidenceReference("technology", "Unsupported language inputs", "No installed semantic extractor claims these source extensions.")
    ]));
  }
  return Object.freeze(observations.sort((left, right) =>
    compareCodePoints(`${left.category}\0${left.name}`, `${right.category}\0${right.name}`)
  ));
}

function hasTechnology(
  technologies: readonly RepositoryTechnologyObservation[],
  name: string
): boolean {
  return technologies.some((item) => item.name === name && item.status !== "unsupported");
}

function capabilityEvidence(
  subject: string,
  detail: string,
  entity?: GraphEntity
): readonly CalibrationEvidenceReference[] {
  return [evidenceReference("capability", subject, detail, entity === undefined
    ? {}
    : { entityId: entity.id, path: entityPath(entity) })];
}

export function buildCapabilityMatrix(
  index: Pick<AtlasIndex, "graph" | "scope">,
  technologies: readonly RepositoryTechnologyObservation[],
  profileId: string
): readonly CalibrationCapabilityResult[] {
  const results: CalibrationCapabilityResult[] = [];
  const ts = hasTechnology(technologies, "TypeScript") || hasTechnology(technologies, "JavaScript");
  const next = hasTechnology(technologies, "Next.js");
  const browser = hasTechnology(technologies, "Browser");
  const edge = hasTechnology(technologies, "Edge");
  const database = hasTechnology(technologies, "PostgreSQL") || hasTechnology(technologies, "Supabase");
  const unsupportedOnly = !ts && technologies.some((item) => item.category === "unsupported_input");
  const extractor = index.scope.extractors.find((item) => item.extractorId === "typescript-ast") ?? index.scope.extractors[0];
  const componentId = extractor?.extractorId ?? "workspace-calibration";
  const componentVersion = extractor?.extractorVersion ?? CALIBRATION_CAPABILITY_POLICY_VERSION;
  const add = (
    capabilityId: CalibrationCapabilityId,
    status: CalibrationCapabilityStatus,
    reason: string,
    options: { readonly componentId?: string | undefined; readonly componentVersion?: string | undefined; readonly entity?: GraphEntity | undefined; readonly intersects?: boolean | undefined } = {}
  ): void => {
    results.push(Object.freeze({
      capabilityId,
      status,
      reason: boundedText(reason),
      evidence: capabilityEvidence(capabilityId, reason, options.entity),
      componentId: options.componentId ?? componentId,
      componentVersion: options.componentVersion ?? componentVersion,
      profileId,
      intersectsRequestedScope: options.intersects ?? status === "failed"
    }));
  };
  add("file_discovery", "supported", "Git-backed bounded file discovery and identities are available.", { componentId: "git-workspace", componentVersion: "1" });
  const parsingStatus: CalibrationCapabilityStatus = index.scope.extractors.some((item) => item.status === "failed")
    ? "failed"
    // Lexical workspace links do not supply a language parser.
    : index.scope.parseFailures.length > 0 || index.scope.extractors.some((item) =>
        item.status === "partial" && item.extractorId !== "static-workspace-inputs")
      ? "partial"
      : ts
        ? "supported"
        : unsupportedOnly
          ? "unsupported"
          : "not_applicable";
  add("parsing", parsingStatus, parsingStatus === "supported"
    ? "Installed TypeScript/JavaScript parsing completed for the selected generation."
    : parsingStatus === "partial"
      ? "Parsing is bounded by failures or partial extractor coverage in the selected generation."
      : parsingStatus === "failed"
        ? "An extractor reported a fatal parsing capability failure."
        : parsingStatus === "unsupported"
          ? "No installed semantic parser claims the detected source language."
          : "No applicable supported source language was detected.", { intersects: parsingStatus === "failed" || parsingStatus === "partial" });
  for (const capabilityId of ["file_identity", "symbol_identity", "imports", "exports", "calls"] as const) {
    add(capabilityId, ts ? "supported" : unsupportedOnly ? "unsupported" : "not_applicable", ts
      ? `The TypeScript/JavaScript graph supplies ${capabilityId.replaceAll("_", " ")}.`
      : "No installed extractor supplies this semantic capability for the detected inputs.");
  }
  const routeEntity = index.graph.entities.find((entity) => entity.kind === "route");
  const actionEntity = index.graph.entities.find((entity) => entity.kind === "api_operation" && entity.attributes.entryKind === "nextjs_server_action");
  add("routes", !next ? "not_applicable" : routeEntity === undefined ? "partial" : "supported", !next
    ? "No Next.js route capability is applicable."
    : routeEntity === undefined
      ? "Next.js is detected but no supported route entity was produced for this profile."
      : "Exact Next.js route-handler entities are indexed.", { entity: routeEntity });
  add("server_actions", !next ? "not_applicable" : actionEntity === undefined ? "partial" : "supported", !next
    ? "No Next.js Server Action capability is applicable."
    : actionEntity === undefined
      ? "Next.js is detected but no supported Server Action entity was produced for this profile."
      : "Exact Next.js Server Action entities are indexed.", { entity: actionEntity });
  add("route_handlers", !next ? "not_applicable" : routeEntity === undefined ? "partial" : "supported", routeEntity === undefined
    ? "No supported route-handler entity is available for this profile."
    : "Exact route-handler exports are linked to route entities.", { entity: routeEntity });
  add("browser_boundaries", browser ? "partial" : "not_applicable", browser
    ? "Browser relevance is detected, but complete browser runtime semantics are not installed."
    : "No browser boundary is applicable.");
  add("node_boundaries", hasTechnology(technologies, "Node.js") ? "partial" : "not_applicable", hasTechnology(technologies, "Node.js")
    ? "Node relevance is detected; static boundaries are available but runtime behavior is not observed."
    : "No Node boundary is applicable.");
  add("edge_boundaries", edge ? "partial" : "not_applicable", edge
    ? "Edge relevance is detected, but complete Edge runtime semantics are not installed."
    : "No Edge boundary is applicable.");
  const databaseObjects = index.graph.entities.filter((entity) => entity.kind === "database_object");
  const queries = index.graph.entities.filter((entity) => entity.kind === "query");
  const hasObject = (kind: string): GraphEntity | undefined => databaseObjects.find((entity) => entity.attributes.objectKind === kind);
  add("database_relations", !database ? "not_applicable" : databaseObjects.length === 0 ? "partial" : "supported", databaseObjects.length === 0
    ? "Database technology is detected without a projected relation catalog."
    : "Static database relation identities are projected into the graph.", { entity: databaseObjects[0] });
  const rpc = queries.find((entity) => entity.attributes.apiName === "rpc" || entity.attributes.apiClass === "rpc");
  add("rpc_calls", !database ? "not_applicable" : rpc === undefined ? "partial" : "supported", rpc === undefined
    ? "No exact RPC call linkage is present for this generation."
    : "An exact application RPC call is linked into the graph.", { entity: rpc });
  const objectCapabilities: readonly [CalibrationCapabilityId, string][] = [
    ["database_functions", "function"], ["tables", "table"], ["views", "view"],
    ["materialized_views", "materialized_view"], ["policies", "policy"],
    ["rls", "row_level_security"], ["triggers", "trigger"]
  ];
  for (const [capabilityId, kind] of objectCapabilities) {
    const entity = hasObject(kind);
    add(capabilityId, !database ? "not_applicable" : "partial", !database
      ? "No database capability is applicable."
      : entity === undefined
        ? `Static PostgreSQL analysis did not produce a ${kind} object for this generation; broader grammar remains partial.`
        : `Static source intent includes ${kind} identities, while deployed/runtime equivalence remains unchecked.`, { entity, componentId: "postgres-source-intent-reducer", componentVersion: index.scope.extractors.find((item) => item.extractorId.includes("postgres"))?.extractorVersion ?? "partial-static-v1" });
  }
  const migrationPath = index.scope.skippedInputs.find((item) => /(?:^|\/)migrations\/[^/]+\.sql$/iu.test(item.path));
  add("migrations", !database ? "not_applicable" : "partial", !database
    ? "No migration capability is applicable."
    : migrationPath === undefined
      ? "Database source intent is present; migration coverage remains bounded by the installed reducer."
      : "Migration inputs are detected and statically reduced; execution and deployed history are not checked.");
  add("dynamic_sql", !database ? "not_applicable" : "partial", !database
    ? "No dynamic SQL boundary is applicable."
    : "Dynamic SQL is conservatively partial and is never guessed from opaque expressions.");
  const generated = index.graph.entities.find((entity) => entity.kind === "generated_artifact") ?? index.graph.entities.find((entity) => /(?:^|\/)(?:generated|types)\.[^/]+$/iu.test(entityPath(entity) ?? ""));
  add("generated_contracts", generated === undefined ? "not_applicable" : "partial", generated === undefined
    ? "No generated contract artifact is indexed."
    : "Generated contract source is identified, but generator/runtime equivalence is not fully reconstructed.", { entity: generated });
  const test = index.graph.entities.find((entity) => entity.kind === "test");
  add("tests", test === undefined ? "not_applicable" : "supported", test === undefined
    ? "No test entity is indexed."
    : "Direct test entities and supported static test links are indexed.", { entity: test });
  add("runtime_evidence", "not_checked", "No runtime instrumentation, browser observation, live database inspection, or network probe was performed.", { componentId: "runtime-observation", componentVersion: "not-installed" });
  return Object.freeze(results.sort((left, right) => compareCodePoints(left.capabilityId, right.capabilityId)));
}

interface ModuleAnchor {
  readonly moduleId: string;
  readonly key: string;
  readonly label: string;
  readonly entity: GraphEntity;
  readonly category: "explicit_route" | "explicit_entrypoint" | "server_action";
}

function routeModuleSegment(entity: GraphEntity): string | undefined {
  const template = typeof entity.attributes.internalTemplate === "string"
    ? entity.attributes.internalTemplate
    : entity.name.replace(/^[A-Z]+\s+/u, "");
  const segments = template.split("/").filter((segment) =>
    segment !== "" && !/^\[.*\]$/u.test(segment)
  );
  const withoutTransport = segments[0]?.toLowerCase() === "api" ? segments.slice(1) : segments;
  return withoutTransport[0];
}

function collectExportTargets(value: unknown, result: string[], depth = 0): void {
  if (result.length >= 32 || depth > 4) return;
  if (typeof value === "string") {
    result.push(value);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, result, depth + 1);
    return;
  }
  for (const key of Object.keys(value).sort(compareCodePoints)) {
    collectExportTargets((value as Record<string, unknown>)[key], result, depth + 1);
  }
}

function entrypointAnchors(index: Pick<AtlasIndex, "graph" | "workspace">): readonly ModuleAnchor[] {
  const entitiesByPath = new Map(index.graph.entities.flatMap((entity) => {
    const value = entityPath(entity);
    return entity.kind === "file" && value !== undefined ? [[value, entity] as const] : [];
  }));
  const anchors: ModuleAnchor[] = [];
  for (const manifest of index.workspace.inputs.map(safePackageManifest).filter((item): item is PackageManifest => item !== undefined)) {
    const base = path.posix.dirname(manifest.path) === "." ? "" : path.posix.dirname(manifest.path);
    const targets: string[] = [];
    for (const key of ["main", "module", "browser", "bin", "exports"] as const) {
      collectExportTargets(manifest.value[key], targets);
    }
    for (const target of sortedUnique(targets)) {
      const normalized = path.posix.normalize(path.posix.join(base, target.replace(/^\.\//u, "")));
      const entity = entitiesByPath.get(normalized);
      if (entity === undefined) continue;
      const packageName = typeof manifest.value.name === "string" && manifest.value.name.trim() !== ""
        ? manifest.value.name
        : manifest.path;
      const key = `entrypoint:${manifest.path}:${normalized}`;
      anchors.push({
        moduleId: stableId("calibration-module", key),
        key,
        label: packageName,
        entity,
        category: "explicit_entrypoint"
      });
    }
  }
  return anchors;
}

function moduleAnchors(index: Pick<AtlasIndex, "graph" | "workspace">): readonly ModuleAnchor[] {
  const anchors: ModuleAnchor[] = [];
  for (const entity of index.graph.entities.filter((item) =>
    item.kind === "route" && !generatedOrDependency(item) && !legacyArchive(item)
  )) {
    const segment = routeModuleSegment(entity);
    if (segment === undefined) continue;
    const key = `route:${segment}`;
    anchors.push({
      moduleId: stableId("calibration-module", key),
      key,
      label: segment,
      entity,
      category: "explicit_route"
    });
  }
  for (const anchor of entrypointAnchors(index)) anchors.push(anchor);
  if (anchors.length === 0) {
    for (const entity of index.graph.entities.filter((item) =>
      item.kind === "api_operation" && item.attributes.entryKind === "nextjs_server_action" &&
      !generatedOrDependency(item) && !legacyArchive(item)
    ).slice(0, 32)) {
      const key = `operation:${entity.id}`;
      anchors.push({
        moduleId: stableId("calibration-module", key),
        key,
        label: entity.name,
        entity,
        category: "server_action"
      });
    }
  }
  const deduplicated = new Map<string, ModuleAnchor>();
  for (const anchor of anchors.sort((left, right) => compareCodePoints(`${left.key}\0${left.entity.id}`, `${right.key}\0${right.entity.id}`))) {
    const existing = deduplicated.get(`${anchor.moduleId}\0${anchor.entity.id}`);
    if (existing === undefined) deduplicated.set(`${anchor.moduleId}\0${anchor.entity.id}`, anchor);
  }
  const grouped = new Map<string, ModuleAnchor[]>();
  for (const anchor of deduplicated.values()) {
    const values = grouped.get(anchor.moduleId) ?? [];
    values.push(anchor);
    grouped.set(anchor.moduleId, values);
  }
  const selectedModuleIds = new Set([...grouped.entries()]
    .sort((left, right) => compareCodePoints(
      `${left[1][0]?.key ?? ""}\0${left[0]}`,
      `${right[1][0]?.key ?? ""}\0${right[0]}`
    ))
    .slice(0, CALIBRATION_LIMITS.modules)
    .map(([moduleId]) => moduleId));
  return Object.freeze([...deduplicated.values()].filter((anchor) =>
    selectedModuleIds.has(anchor.moduleId)
  ));
}

function edgeCategory(
  edge: DependencyEdge,
  source: GraphEntity,
  target: GraphEntity
): CalibrationEvidenceCategory {
  if (edge.relation === "imports") return "exact_import";
  if (edge.relation === "exports") return "exact_export";
  if (edge.relation === "tests") return "test";
  if (["reads", "writes", "executes", "migrates", "applies_to", "grants_on"].includes(edge.relation)) return "database_usage";
  if (edge.relation === "exposes") {
    if (source.attributes.entryKind === "nextjs_server_action" || target.attributes.entryKind === "nextjs_server_action") return "server_action";
    return "route_handler";
  }
  if (edge.relation === "calls" || edge.relation === "may_call" || edge.relation === "observed_call") return "call";
  if (edge.relation === "contains") {
    const sourcePath = entityPath(source);
    return sourcePath !== undefined && sourcePath === entityPath(target)
      ? "exact_file"
      : "directory_support";
  }
  return edge.relation === "references" ? "outbound_dependency" : "inbound_consumer";
}

const IMPORTED_SYMBOL_CONTAINMENT_POLICY =
  "ORIGIN_BOUND_ONE_CONTINUATION_IMPORTED_SYMBOL_WINDOW_V1" as const;
const IMPORTED_SYMBOL_PROOF_CACHE_KEYS = 2_048;
const IMPORTED_SYMBOL_PROOF_ALTERNATIVES = 8;

interface IndexedEdgeLocation {
  readonly edge: DependencyEdge;
  readonly locationId: string;
  readonly qualified: boolean;
}

interface BoundedEdgeLocations {
  readonly values: IndexedEdgeLocation[];
  overflow: boolean;
}

interface DefiningModules {
  readonly moduleIds: EntityId[];
  overflow: boolean;
}

interface ImportedSymbolEvidenceIndex {
  readonly entityById: ReadonlyMap<EntityId, GraphEntity>;
  readonly edgeLocations: ReadonlyMap<string, BoundedEdgeLocations>;
  readonly definingModulesBySymbol: ReadonlyMap<EntityId, DefiningModules>;
  readonly containsByPair: ReadonlyMap<string, BoundedEdgeLocations>;
  readonly symbolImportPairs: ReadonlySet<string>;
  readonly symbolImportsByPair: ReadonlyMap<string, BoundedEdgeLocations>;
  readonly moduleImportsByPair: ReadonlyMap<string, BoundedEdgeLocations>;
  readonly moduleImportsBySourceLocation: ReadonlyMap<string, BoundedEdgeLocations>;
  readonly exportsByPair: ReadonlyMap<string, BoundedEdgeLocations>;
}

interface ImportedSymbolProofBase {
  readonly sourceModuleId: EntityId;
  readonly targetSymbolId: EntityId;
  readonly definingModuleId: EntityId;
  readonly originModuleId: EntityId;
  readonly bindingEdgeId: string;
  readonly bindingLocationId: string;
  readonly originEdgeId: string;
  readonly originLocationId: string;
  readonly continuationEdgeId?: string | undefined;
  readonly continuationLocationId?: string | undefined;
  readonly exportEdgeId?: string | undefined;
  readonly exportLocationId?: string | undefined;
  readonly definitionEdgeId: string;
  readonly definitionLocationId: string;
  readonly continuationCount: 0 | 1;
}

interface ImportedSymbolProof {
  readonly digest: string;
  readonly explanation: string;
}

interface ImportedSymbolProofCacheEntry {
  readonly alternatives: readonly ImportedSymbolProofBase[];
  readonly exhausted: boolean;
}

type ImportedSymbolProofResult =
  | { readonly state: "not_applicable" }
  | { readonly state: "failed"; readonly exhausted: boolean }
  | { readonly state: "passed"; readonly proof: ImportedSymbolProof };

function containmentPairKey(sourceId: EntityId, targetId: EntityId): string {
  return `${sourceId}\0${targetId}`;
}

function normalizedSourceLocationIdentity(
  location: Evidence["location"],
  cache?: Map<string, string> | undefined
): string | undefined {
  if (location === undefined ||
      !Number.isSafeInteger(location.startLine) || location.startLine < 1 ||
      !Number.isSafeInteger(location.startColumn) || location.startColumn < 1 ||
      (location.endLine !== undefined &&
        (!Number.isSafeInteger(location.endLine) || location.endLine < location.startLine)) ||
      (location.endColumn !== undefined &&
        (!Number.isSafeInteger(location.endColumn) || location.endColumn < 1))) {
    return undefined;
  }
  const slashPath = location.path.replaceAll("\\", "/");
  const normalizedPath = path.posix.normalize(slashPath);
  if (normalizedPath.length === 0 || normalizedPath === "." ||
      normalizedPath.startsWith("/") || normalizedPath === ".." ||
      normalizedPath.startsWith("../") || /^[A-Za-z]:\//u.test(normalizedPath) ||
      /[\u0000-\u001f\u007f]/u.test(normalizedPath)) {
    return undefined;
  }
  const canonical = JSON.stringify([
    normalizedPath,
    location.startLine,
    location.startColumn,
    location.endLine ?? null,
    location.endColumn ?? null
  ]);
  const prior = cache?.get(canonical);
  if (prior !== undefined) return prior;
  const identity = `location:${sha256(canonical)}`;
  cache?.set(canonical, identity);
  return identity;
}

function evidenceQualifiesForImportedSymbolProof(
  evidence: Evidence,
  profileId: string,
  revision: string
): boolean {
  return evidence.profile === profileId &&
    evidence.revision === revision &&
    evidence.stale === false &&
    evidence.kind === "resolved" &&
    evidence.confidence === "confirmed" &&
    evidence.provenance === "static_source";
}

function indexedEdgeLocationKey(value: IndexedEdgeLocation): string {
  return `${value.edge.id}\0${value.locationId}`;
}

function addBoundedEdgeLocation(
  target: Map<string, BoundedEdgeLocations>,
  key: string,
  value: IndexedEdgeLocation
): void {
  let bucket = target.get(key);
  if (bucket === undefined) {
    bucket = { values: [], overflow: false };
    target.set(key, bucket);
  }
  const identity = indexedEdgeLocationKey(value);
  const existingIndex = bucket.values.findIndex((item) =>
    indexedEdgeLocationKey(item) === identity
  );
  if (existingIndex >= 0) {
    if (value.qualified && !bucket.values[existingIndex]!.qualified) {
      bucket.values[existingIndex] = value;
    }
    return;
  }
  bucket.values.push(value);
  bucket.values.sort((left, right) => compareCodePoints(
    indexedEdgeLocationKey(left), indexedEdgeLocationKey(right)
  ));
  if (bucket.values.length > IMPORTED_SYMBOL_PROOF_ALTERNATIVES) {
    bucket.overflow = true;
    bucket.values.length = IMPORTED_SYMBOL_PROOF_ALTERNATIVES;
  }
}

function addDefiningModule(
  target: Map<EntityId, DefiningModules>,
  symbolId: EntityId,
  moduleId: EntityId
): void {
  let value = target.get(symbolId);
  if (value === undefined) {
    value = { moduleIds: [], overflow: false };
    target.set(symbolId, value);
  }
  if (value.moduleIds.includes(moduleId)) return;
  value.moduleIds.push(moduleId);
  value.moduleIds.sort(compareCodePoints);
  if (value.moduleIds.length > 2) {
    value.overflow = true;
    value.moduleIds.length = 2;
  }
}

function buildImportedSymbolEvidenceIndex(
  graph: ProjectGraph,
  workspace: GitWorkspaceSnapshot,
  profileId: string
): ImportedSymbolEvidenceIndex {
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const edgeLocations = new Map<string, BoundedEdgeLocations>();
  const definingModulesBySymbol = new Map<EntityId, DefiningModules>();
  const containsByPair = new Map<string, BoundedEdgeLocations>();
  const symbolImportPairs = new Set<string>();
  const symbolImportsByPair = new Map<string, BoundedEdgeLocations>();
  const moduleImportsByPair = new Map<string, BoundedEdgeLocations>();
  const moduleImportsBySourceLocation = new Map<string, BoundedEdgeLocations>();
  const exportsByPair = new Map<string, BoundedEdgeLocations>();
  const locationIdentityCache = new Map<string, string>();

  const hasImportedSymbol = graph.edges.some((edge) =>
    edge.relation === "imports" &&
    entityById.get(edge.source)?.kind === "module" &&
    entityById.get(edge.target)?.kind === "symbol"
  );
  if (!hasImportedSymbol) {
    return {
      entityById,
      edgeLocations,
      definingModulesBySymbol,
      containsByPair,
      symbolImportPairs,
      symbolImportsByPair,
      moduleImportsByPair,
      moduleImportsBySourceLocation,
      exportsByPair
    };
  }

  for (const edge of graph.edges) {
    const source = entityById.get(edge.source);
    const target = entityById.get(edge.target);
    if (source === undefined || target === undefined) continue;
    const localLocations = new Map<string, IndexedEdgeLocation>();
    for (const evidence of edge.evidence) {
      const locationId = normalizedSourceLocationIdentity(
        evidence.location,
        locationIdentityCache
      );
      if (locationId === undefined) continue;
      const qualified = source.snapshotId === graph.snapshotId &&
        target.snapshotId === graph.snapshotId &&
        evidenceQualifiesForImportedSymbolProof(
          evidence,
          profileId,
          workspace.identity.revision
        );
      const prior = localLocations.get(locationId);
      if (prior === undefined || (qualified && !prior.qualified)) {
        localLocations.set(locationId, { edge, locationId, qualified });
      }
    }
    for (const fact of [...localLocations.values()].sort((left, right) =>
      compareCodePoints(indexedEdgeLocationKey(left), indexedEdgeLocationKey(right)))) {
      addBoundedEdgeLocation(edgeLocations, edge.id, fact);
    }

    const samePathDefinition = edge.relation === "contains" &&
      source.kind === "module" && target.kind === "symbol" &&
      entityPath(source) !== undefined && entityPath(source) === entityPath(target);
    if (samePathDefinition) {
      addDefiningModule(definingModulesBySymbol, target.id, source.id);
      for (const fact of localLocations.values()) {
        addBoundedEdgeLocation(
          containsByPair,
          containmentPairKey(source.id, target.id),
          fact
        );
      }
    }
    if (edge.relation === "imports" && source.kind === "module" && target.kind === "symbol") {
      const key = containmentPairKey(source.id, target.id);
      symbolImportPairs.add(key);
      for (const fact of localLocations.values()) {
        addBoundedEdgeLocation(symbolImportsByPair, key, fact);
      }
    }
    if (edge.relation === "imports" && source.kind === "module" && target.kind === "module") {
      const pairKey = containmentPairKey(source.id, target.id);
      for (const fact of localLocations.values()) {
        addBoundedEdgeLocation(moduleImportsByPair, pairKey, fact);
        addBoundedEdgeLocation(
          moduleImportsBySourceLocation,
          `${source.id}\0${fact.locationId}`,
          fact
        );
      }
    }
    if (edge.relation === "exports" && source.kind === "symbol" && target.kind === "module") {
      const key = containmentPairKey(source.id, target.id);
      for (const fact of localLocations.values()) {
        addBoundedEdgeLocation(exportsByPair, key, fact);
      }
    }
  }

  return {
    entityById,
    edgeLocations,
    definingModulesBySymbol,
    containsByPair,
    symbolImportPairs,
    symbolImportsByPair,
    moduleImportsByPair,
    moduleImportsBySourceLocation,
    exportsByPair
  };
}

function importedSymbolProofBaseKey(value: ImportedSymbolProofBase): string {
  return [
    value.sourceModuleId,
    value.targetSymbolId,
    value.definingModuleId,
    value.originModuleId,
    value.bindingEdgeId,
    value.bindingLocationId,
    value.originEdgeId,
    value.originLocationId,
    value.continuationEdgeId ?? "",
    value.continuationLocationId ?? "",
    value.exportEdgeId ?? "",
    value.exportLocationId ?? "",
    value.definitionEdgeId,
    value.definitionLocationId,
    String(value.continuationCount)
  ].join("\0");
}

function importedSymbolProofBaseAlternatives(
  index: ImportedSymbolEvidenceIndex,
  sourceModuleId: EntityId,
  targetSymbolId: EntityId,
  graph: ProjectGraph
): { readonly alternatives: readonly ImportedSymbolProofBase[]; readonly exhausted: boolean } {
  const source = index.entityById.get(sourceModuleId);
  const target = index.entityById.get(targetSymbolId);
  if (source?.kind !== "module" || target?.kind !== "symbol" ||
      source.snapshotId !== graph.snapshotId || target.snapshotId !== graph.snapshotId) {
    return { alternatives: [], exhausted: false };
  }
  const defining = index.definingModulesBySymbol.get(targetSymbolId);
  if (defining === undefined || defining.overflow || defining.moduleIds.length !== 1) {
    return { alternatives: [], exhausted: false };
  }
  const definingModuleId = defining.moduleIds[0]!;
  const definingModule = index.entityById.get(definingModuleId);
  const definitionFacts = index.containsByPair.get(
    containmentPairKey(definingModuleId, targetSymbolId)
  );
  const bindingFacts = index.symbolImportsByPair.get(
    containmentPairKey(sourceModuleId, targetSymbolId)
  );
  if (definingModule?.kind !== "module" || definingModule.snapshotId !== graph.snapshotId ||
      definitionFacts === undefined || bindingFacts === undefined) {
    return { alternatives: [], exhausted: false };
  }
  // A module that itself re-exports T is already a continuation module. It
  // cannot restart a fresh origin window when traversal later reaches it.
  // This keeps the proof origin-bound without adding path state to the queue.
  if ((index.exportsByPair.get(
    containmentPairKey(targetSymbolId, sourceModuleId)
  )?.values.length ?? 0) > 0) {
    return { alternatives: [], exhausted: false };
  }
  if (definitionFacts.overflow || bindingFacts.overflow) {
    return { alternatives: [], exhausted: true };
  }
  const alternatives = new Map<string, ImportedSymbolProofBase>();
  let exhausted = false;
  const addAlternative = (value: ImportedSymbolProofBase): void => {
    const key = importedSymbolProofBaseKey(value);
    if (alternatives.has(key)) return;
    alternatives.set(key, value);
    if (alternatives.size > IMPORTED_SYMBOL_PROOF_ALTERNATIVES) exhausted = true;
  };

  for (const binding of bindingFacts.values.filter((item) => item.qualified)) {
    const origins = index.moduleImportsBySourceLocation.get(
      `${sourceModuleId}\0${binding.locationId}`
    );
    if (origins?.overflow === true) return { alternatives: [], exhausted: true };
    const originModuleIds = sortedUnique((origins?.values ?? []).map((item) =>
      item.edge.target
    )) as readonly EntityId[];
    if (originModuleIds.length !== 1) continue;
    const originModuleId = originModuleIds[0]!;
    const originModule = index.entityById.get(originModuleId);
    if (originModule?.kind !== "module" || originModule.snapshotId !== graph.snapshotId ||
        sourceModuleId === originModuleId || sourceModuleId === definingModuleId) {
      continue;
    }
    const qualifiedOrigins = (origins?.values ?? []).filter((item) =>
      item.qualified && item.edge.target === originModuleId
    );
    for (const origin of qualifiedOrigins) {
      for (const definition of definitionFacts.values.filter((item) => item.qualified)) {
        if (originModuleId === definingModuleId) {
          addAlternative({
            sourceModuleId,
            targetSymbolId,
            definingModuleId,
            originModuleId,
            bindingEdgeId: binding.edge.id,
            bindingLocationId: binding.locationId,
            originEdgeId: origin.edge.id,
            originLocationId: origin.locationId,
            definitionEdgeId: definition.edge.id,
            definitionLocationId: definition.locationId,
            continuationCount: 0
          });
          continue;
        }
        const continuations = index.moduleImportsByPair.get(
          containmentPairKey(originModuleId, definingModuleId)
        );
        const exports = index.exportsByPair.get(
          containmentPairKey(targetSymbolId, originModuleId)
        );
        if (continuations?.overflow === true || exports?.overflow === true) {
          return { alternatives: [], exhausted: true };
        }
        for (const continuation of (continuations?.values ?? []).filter((item) =>
          item.qualified
        )) {
          for (const corroboratingExport of (exports?.values ?? []).filter((item) =>
            item.qualified && item.locationId === continuation.locationId
          )) {
            addAlternative({
              sourceModuleId,
              targetSymbolId,
              definingModuleId,
              originModuleId,
              bindingEdgeId: binding.edge.id,
              bindingLocationId: binding.locationId,
              originEdgeId: origin.edge.id,
              originLocationId: origin.locationId,
              continuationEdgeId: continuation.edge.id,
              continuationLocationId: continuation.locationId,
              exportEdgeId: corroboratingExport.edge.id,
              exportLocationId: corroboratingExport.locationId,
              definitionEdgeId: definition.edge.id,
              definitionLocationId: definition.locationId,
              continuationCount: 1
            });
            if (exhausted) return { alternatives: [], exhausted: true };
          }
        }
      }
    }
  }
  if (exhausted) return { alternatives: [], exhausted: true };
  return {
    alternatives: Object.freeze([...alternatives.values()].sort((left, right) =>
      compareCodePoints(importedSymbolProofBaseKey(left), importedSymbolProofBaseKey(right)))),
    exhausted: false
  };
}

function canonicalImportedSymbolProof(
  graph: ProjectGraph,
  profileId: string,
  candidate: IndexedEdgeLocation,
  base: ImportedSymbolProofBase
): ImportedSymbolProof {
  const tuple = [
    IMPORTED_SYMBOL_CONTAINMENT_POLICY,
    profileId,
    graph.snapshotId,
    base.sourceModuleId,
    base.targetSymbolId,
    base.definingModuleId,
    base.originModuleId,
    candidate.edge.id,
    candidate.locationId,
    base.bindingEdgeId,
    base.bindingLocationId,
    base.originEdgeId,
    base.originLocationId,
    base.continuationEdgeId ?? null,
    base.continuationLocationId ?? null,
    base.exportEdgeId ?? null,
    base.exportLocationId ?? null,
    base.definitionEdgeId,
    base.definitionLocationId,
    base.continuationCount
  ] as const;
  const digest = sha256(JSON.stringify(tuple));
  const entityIds = sortedUnique([
    base.sourceModuleId,
    base.targetSymbolId,
    base.definingModuleId,
    base.originModuleId
  ]);
  const edgeIds = sortedUnique([
    candidate.edge.id,
    base.bindingEdgeId,
    base.originEdgeId,
    ...(base.continuationEdgeId === undefined ? [] : [base.continuationEdgeId]),
    ...(base.exportEdgeId === undefined ? [] : [base.exportEdgeId]),
    base.definitionEdgeId
  ]);
  return {
    digest,
    explanation: `${IMPORTED_SYMBOL_CONTAINMENT_POLICY}; continuation=${base.continuationCount}; entities=${entityIds.join(",")}; edges=${edgeIds.join(",")}.`
  };
}

function evaluateImportedSymbolContainment(
  index: ImportedSymbolEvidenceIndex,
  cache: Map<string, ImportedSymbolProofCacheEntry>,
  graph: ProjectGraph,
  profileId: string,
  current: GraphEntity,
  step: AdjacencyStep,
  targetModuleEligible: boolean
): ImportedSymbolProofResult {
  if (step.target.kind !== "symbol") return { state: "not_applicable" };

  let sourceModuleIds: readonly EntityId[];
  let sourceContainmentExhausted = false;
  if (current.kind === "module") {
    sourceModuleIds = [current.id];
  } else if (current.kind === "symbol") {
    const sourceDefinition = index.definingModulesBySymbol.get(current.id);
    sourceModuleIds = sourceDefinition?.moduleIds ?? [];
    sourceContainmentExhausted = sourceDefinition?.overflow ?? false;
  } else {
    return { state: "not_applicable" };
  }
  const hasImportedBinding = sourceModuleIds.some((sourceModuleId) =>
    index.symbolImportPairs.has(containmentPairKey(sourceModuleId, step.target.id))
  );
  if (!hasImportedBinding) return { state: "not_applicable" };
  if (sourceContainmentExhausted || sourceModuleIds.length !== 1) {
    return { state: "failed", exhausted: sourceContainmentExhausted };
  }
  const sourceModuleId = sourceModuleIds[0]!;
  const sourceModule = index.entityById.get(sourceModuleId);
  if (sourceModule?.kind !== "module" ||
      sourceModule.snapshotId !== graph.snapshotId ||
      current.snapshotId !== graph.snapshotId ||
      step.target.snapshotId !== graph.snapshotId ||
      !targetModuleEligible) {
    return { state: "failed", exhausted: false };
  }
  if (current.kind === "symbol") {
    const sourceContainment = index.containsByPair.get(
      containmentPairKey(sourceModuleId, current.id)
    );
    if (sourceContainment?.overflow === true) {
      return { state: "failed", exhausted: true };
    }
    if (!sourceContainment?.values.some((item) => item.qualified)) {
      return { state: "failed", exhausted: false };
    }
  }

  const allowedCandidate =
    (step.edge.relation === "calls" && step.direction === "forward" && step.category === "call") ||
    (step.edge.relation === "imports" && step.direction === "forward" && step.category === "exact_import") ||
    (step.edge.relation === "exports" && step.direction === "reverse" && step.category === "exact_export");
  if (!allowedCandidate) {
    return { state: "failed", exhausted: false };
  }
  const candidateLocations = index.edgeLocations.get(step.edge.id);
  if (candidateLocations?.overflow === true) {
    return { state: "failed", exhausted: true };
  }
  const qualifiedCandidates = (candidateLocations?.values ?? []).filter((item) =>
    item.qualified
  );
  if (qualifiedCandidates.length === 0) {
    return { state: "failed", exhausted: false };
  }

  const cacheKey = [graph.snapshotId, profileId, sourceModuleId, step.target.id].join("\0");
  let cached = cache.get(cacheKey);
  if (cached === undefined) {
    if (cache.size >= IMPORTED_SYMBOL_PROOF_CACHE_KEYS) {
      return { state: "failed", exhausted: true };
    }
    cached = importedSymbolProofBaseAlternatives(
      index,
      sourceModuleId,
      step.target.id,
      graph
    );
    cache.set(cacheKey, cached);
  }
  if (cached.exhausted) return { state: "failed", exhausted: true };

  const candidateProofs = new Map<string, {
    readonly candidate: IndexedEdgeLocation;
    readonly base: ImportedSymbolProofBase;
  }>();
  for (const candidate of qualifiedCandidates) {
    for (const base of cached.alternatives) {
      if (step.edge.relation === "imports" &&
          (candidate.edge.id !== base.bindingEdgeId ||
            candidate.locationId !== base.bindingLocationId)) {
        continue;
      }
      const baseEdges = [
        base.bindingEdgeId,
        base.originEdgeId,
        ...(base.continuationEdgeId === undefined ? [] : [base.continuationEdgeId]),
        ...(base.exportEdgeId === undefined ? [] : [base.exportEdgeId]),
        base.definitionEdgeId
      ];
      if (new Set(baseEdges).size !== baseEdges.length) continue;
      if (candidate.edge.id !== base.bindingEdgeId || step.edge.relation !== "imports") {
        if (baseEdges.includes(candidate.edge.id)) continue;
      }
      const key = `${candidate.edge.id}\0${candidate.locationId}\0${importedSymbolProofBaseKey(base)}`;
      candidateProofs.set(key, { candidate, base });
      if (candidateProofs.size > IMPORTED_SYMBOL_PROOF_ALTERNATIVES) {
        return { state: "failed", exhausted: true };
      }
    }
  }
  const selected = [...candidateProofs.entries()].sort((left, right) =>
    compareCodePoints(left[0], right[0])
  )[0]?.[1];
  if (selected === undefined) return { state: "failed", exhausted: false };
  return {
    state: "passed",
    proof: canonicalImportedSymbolProof(
      graph,
      profileId,
      selected.candidate,
      selected.base
    )
  };
}

interface AdjacencyStep {
  readonly target: GraphEntity;
  readonly edge: DependencyEdge;
  readonly category: CalibrationEvidenceCategory;
  readonly direction: "forward" | "reverse";
}

interface MembershipScore {
  readonly score: number;
  readonly evidenceIds: readonly string[];
  readonly categories: readonly CalibrationEvidenceCategory[];
}

interface ModuleDiscoveryResult {
  readonly modules: readonly CalibrationModuleCandidate[];
  readonly membershipEvidence: readonly ModuleMembershipEvidence[];
  readonly memberships: readonly CalibrationModuleMembership[];
  readonly allMemberships: readonly CalibrationModuleMembership[];
  readonly membershipCounts: Readonly<Record<ModuleMembershipClassification, number>>;
  readonly scoreByEntity: ReadonlyMap<EntityId, ReadonlyMap<string, MembershipScore>>;
  readonly eligibility: readonly CalibrationEntityEligibility[];
  readonly eligibilityCounts: Readonly<Record<ModuleEligibilityClass, number>>;
  readonly moduleQuality: CalibrationModuleQuality;
  readonly truncated: boolean;
}

function legacyArchive(entity: GraphEntity): boolean {
  return /(?:^|\/)(?:legacy|archive|archived|deprecated)(?:\/|$)/iu.test(entityPath(entity) ?? "");
}

function generatedOrDependency(entity: GraphEntity): boolean {
  if (entity.kind === "generated_artifact") return true;
  const value = (entityPath(entity) ?? "").replaceAll("\\", "/").toLowerCase();
  return value.split("/").some((segment) =>
    EXCLUDED_WORKSPACE_ENTRYPOINT_SEGMENTS.has(segment)
  );
}

function testOnly(entity: GraphEntity): boolean {
  if (entity.kind === "test") return true;
  const value = (entityPath(entity) ?? "").replaceAll("\\", "/");
  return /(?:^|\/)(?:__tests__|test|tests|spec|specs)(?:\/|$)|\.(?:spec|test)\.[^.]+$/iu.test(value);
}

function eligibilityClass(entity: GraphEntity): ModuleEligibilityClass {
  if (generatedOrDependency(entity)) return "generated";
  if (legacyArchive(entity)) return "archive_legacy";
  if (testOnly(entity)) return "test_only";
  if (
    entity.kind === "route"
  ) return "module_anchor";
  if (["external_service", "queue"].includes(entity.kind)) return "shared_platform";
  if (["migration", "environment", "repository"].includes(entity.kind)) {
    return entity.kind === "migration" ? "technical_internal" : "non_module_eligible";
  }
  if (["file", "symbol", "api_operation", "query", "database_object", "job"].includes(entity.kind)) {
    return "module_member";
  }
  return "non_module_eligible";
}

export function classifyModuleEligibility(
  graph: ProjectGraph,
  profileId: string
): readonly CalibrationEntityEligibility[] {
  return Object.freeze([...graph.entities]
    .sort((left, right) => compareCodePoints(left.id, right.id))
    .map((entity): CalibrationEntityEligibility => {
      const classification = eligibilityClass(entity);
      const moduleEligible = ["module_anchor", "module_member", "shared_platform"].includes(classification);
      const pathValue = entityPath(entity);
      const category: CalibrationEvidenceCategory = entity.kind === "route"
        ? "explicit_route"
        : pathValue === undefined ? "inbound_consumer" : "exact_file";
      const evidence = Object.freeze([evidenceReference(
        category,
        `${profileId}|${graph.snapshotId}|${entity.id}|${classification}`,
        `Entity kind ${entity.kind} and workspace provenance deterministically classify it as ${classification}.`,
        {
          ...(pathValue === undefined ? {} : { path: pathValue }),
          entityId: entity.id
        }
      )]);
      return Object.freeze({
        entityId: entity.id,
        eligibilityClass: classification,
        moduleEligible,
        reason: boundedText(`Generic kind, path provenance, and entrypoint evidence classify this entity as ${classification}.`),
        evidence,
        profileId,
        generation: graph.snapshotId
      });
    }));
}

export function discoverCalibrationModules(
  graph: ProjectGraph,
  workspace: GitWorkspaceSnapshot,
  profileId: string
): ModuleDiscoveryResult {
  const index = { graph, workspace };
  const anchors = moduleAnchors(index);
  const eligibility = classifyModuleEligibility(graph, profileId);
  const eligibilityByEntity = new Map(eligibility.map((item) => [item.entityId, item]));
  const eligibilityCounts: Record<ModuleEligibilityClass, number> = {
    module_anchor: 0, module_member: 0, shared_platform: 0,
    technical_internal: 0, generated: 0, test_only: 0,
    archive_legacy: 0, non_module_eligible: 0
  };
  for (const item of eligibility) eligibilityCounts[item.eligibilityClass] += 1;
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const importedSymbolEvidence = buildImportedSymbolEvidenceIndex(
    graph,
    workspace,
    profileId
  );
  const importedSymbolProofCache = new Map<string, ImportedSymbolProofCacheEntry>();
  let containmentTruncated = false;
  const adjacency = new Map<EntityId, AdjacencyStep[]>();
  for (const edge of graph.edges) {
    if (!edge.evidence.some((item) => item.profile === profileId)) continue;
    const source = entityById.get(edge.source);
    const target = entityById.get(edge.target);
    if (source === undefined || target === undefined) continue;
    const category = edgeCategory(edge, source, target);
    const forward = adjacency.get(source.id) ?? [];
    forward.push({ target, edge, category, direction: "forward" });
    adjacency.set(source.id, forward);
    const reverse = adjacency.get(target.id) ?? [];
    reverse.push({ target: source, edge, category, direction: "reverse" });
    adjacency.set(target.id, reverse);
  }
  for (const steps of adjacency.values()) {
    steps.sort((left, right) => compareCodePoints(`${left.category}\0${left.edge.id}\0${left.target.id}`, `${right.category}\0${right.edge.id}\0${right.target.id}`));
  }
  const scoreMaps = new Map<EntityId, Map<string, MembershipScore>>();
  const allEvidence = new Map<string, ModuleMembershipEvidence>();
  const addScore = (
    entity: GraphEntity,
    anchor: ModuleAnchor,
    category: CalibrationEvidenceCategory,
    score: number,
    explanation: string,
    importedSymbolProof?: ImportedSymbolProof | undefined
  ): boolean => {
    const evidenceId = stableId("module-evidence", [
      profileId,
      graph.snapshotId,
      entity.id,
      anchor.moduleId,
      category,
      score,
      ...(importedSymbolProof === undefined
        ? []
        : [IMPORTED_SYMBOL_CONTAINMENT_POLICY, importedSymbolProof.digest])
    ].join("|"));
    const byModule = scoreMaps.get(entity.id) ?? new Map<string, MembershipScore>();
    const prior = byModule.get(anchor.moduleId);
    if (prior !== undefined && prior.score >= score) return false;
    const evidenceIds = sortedUnique([...(prior?.evidenceIds ?? []), evidenceId]);
    const categories = sortedUnique([...(prior?.categories ?? []), category]) as readonly CalibrationEvidenceCategory[];
    byModule.set(anchor.moduleId, { score, evidenceIds, categories });
    scoreMaps.set(entity.id, byModule);
    allEvidence.set(evidenceId, Object.freeze({
      evidenceId,
      sourceEntityId: entity.id,
      moduleId: anchor.moduleId,
      category,
      weight: score,
      confidence: category === "directory_support" ? "may" : "confirmed",
      profileId,
      generation: graph.snapshotId,
      explanation: boundedText(importedSymbolProof?.explanation ?? explanation)
    }));
    return true;
  };
  const anchorsByModule = new Map<string, ModuleAnchor[]>();
  for (const anchor of anchors) {
    const values = anchorsByModule.get(anchor.moduleId) ?? [];
    values.push(anchor);
    anchorsByModule.set(anchor.moduleId, values);
    addScore(anchor.entity, anchor, anchor.category, CALIBRATION_EVIDENCE_WEIGHTS[anchor.category], `Module anchor from ${anchor.category.replaceAll("_", " ")}.`);
  }
  for (const moduleAnchors of anchorsByModule.values()) {
    for (const anchor of moduleAnchors.slice(0, CALIBRATION_MODULE_POLICY.traversalAnchorsPerModule)) {
      const anchorWeight = CALIBRATION_EVIDENCE_WEIGHTS[anchor.category];
    const queue: Array<{ readonly entity: GraphEntity; readonly score: number; readonly depth: number }> = [{ entity: anchor.entity, score: anchorWeight, depth: 0 }];
    const visited = new Map<EntityId, number>([[anchor.entity.id, anchorWeight]]);
    while (queue.length > 0 && visited.size < MODULE_TRAVERSAL_ENTITIES) {
      const current = queue.shift();
      if (current === undefined || current.depth >= MODULE_TRAVERSAL_DEPTH) continue;
      for (const step of adjacency.get(current.entity.id) ?? []) {
        const weight = Math.min(CALIBRATION_EVIDENCE_WEIGHTS[step.category], current.score - 5);
        if (weight < MODULE_PROPAGATION_THRESHOLD) continue;
        const containment = evaluateImportedSymbolContainment(
          importedSymbolEvidence,
          importedSymbolProofCache,
          graph,
          profileId,
          current.entity,
          step,
          eligibilityByEntity.get(step.target.id)?.moduleEligible === true
        );
        if (containment.state === "failed") {
          if (containment.exhausted) containmentTruncated = true;
          continue;
        }
        const prior = visited.get(step.target.id) ?? -1;
        if (prior >= weight) continue;
        visited.set(step.target.id, weight);
        addScore(
          step.target,
          anchor,
          step.category,
          weight,
          `Deterministic ${step.category.replaceAll("_", " ")} evidence through ${step.edge.relation}.`,
          containment.state === "passed" ? containment.proof : undefined
        );
        queue.push({ entity: step.target, score: weight, depth: current.depth + 1 });
      }
    }
    }
  }
  const memberships: CalibrationModuleMembership[] = [];
  const counts: Record<ModuleMembershipClassification, number> = {
    core: 0, shared: 0, cross_module: 0, ambiguous: 0, unclassified: 0,
    legacy_archive: 0, technical_internal: 0, generated: 0, test_only: 0,
    non_module_eligible: 0
  };
  for (const entity of [...graph.entities].sort((left, right) => compareCodePoints(left.id, right.id))) {
    const eligibilityDecision = eligibilityByEntity.get(entity.id);
    const scores = (eligibilityDecision?.moduleEligible === true ? [...(scoreMaps.get(entity.id)?.entries() ?? [])] : [])
      .filter(([, value]) => value.score >= MODULE_MEMBERSHIP_THRESHOLD)
      .sort((left, right) => right[1].score - left[1].score || compareCodePoints(left[0], right[0]));
    let classification: ModuleMembershipClassification;
    if (eligibilityDecision?.eligibilityClass === "archive_legacy") classification = "legacy_archive";
    else if (eligibilityDecision?.eligibilityClass === "technical_internal") classification = "technical_internal";
    else if (eligibilityDecision?.eligibilityClass === "generated") classification = "generated";
    else if (eligibilityDecision?.eligibilityClass === "test_only") classification = "test_only";
    else if (eligibilityDecision?.moduleEligible !== true) classification = "non_module_eligible";
    else if (scores.length === 0) classification = "unclassified";
    else if (scores.length === 1) classification = "core";
    else if (["file", "module", "symbol", "external_service", "generated_artifact"].includes(entity.kind)) {
      classification = Math.abs(scores[0]![1].score - scores[1]![1].score) <= MODULE_AMBIGUITY_DELTA
        ? "ambiguous"
        : "shared";
    } else classification = "cross_module";
    counts[classification] += 1;
    memberships.push(Object.freeze({
      entityId: entity.id,
      moduleIds: Object.freeze(scores.map(([moduleId]) => moduleId)),
      classification,
      evidenceIds: Object.freeze(sortedUnique(scores.flatMap(([, value]) => value.evidenceIds)).slice(0, CALIBRATION_LIMITS.evidencePerItem))
    }));
  }
  const moduleCandidates = [...new Map(anchors.map((anchor) => [anchor.moduleId, anchor])).values()]
    .map((anchor): CalibrationModuleCandidate => {
      const moduleAnchors = anchors.filter((item) => item.moduleId === anchor.moduleId);
      const categories = sortedUnique(moduleAnchors.map((item) => item.category)) as readonly CalibrationEvidenceCategory[];
      const entityCount = memberships.filter((item) => item.moduleIds.includes(anchor.moduleId)).length;
      const moduleEvidenceCategories = sortedUnique([
        ...categories,
        ...[...allEvidence.values()]
          .filter((item) => item.moduleId === anchor.moduleId)
          .map((item) => item.category)
      ]) as readonly CalibrationEvidenceCategory[];
      const structuralCategories = new Set<CalibrationEvidenceCategory>(categories);
      for (const moduleAnchor of moduleAnchors) {
        for (const firstStep of adjacency.get(moduleAnchor.entity.id) ?? []) {
          structuralCategories.add(firstStep.category);
          if (!["exact_file", "route_handler", "server_action"].includes(firstStep.category)) continue;
          for (const secondStep of adjacency.get(firstStep.target.id) ?? []) {
            structuralCategories.add(secondStep.category);
          }
        }
      }
      const layers = new Set([...structuralCategories].map((category) =>
        ["explicit_route", "route_handler"].includes(category) ? "presentation" :
          ["server_action", "call", "exact_import", "exact_export"].includes(category) ? "application" :
            category === "database_usage" ? "data" :
              category === "test" ? "test" : "support"
      ));
      const hasDomainBoundary = structuralCategories.has("server_action") ||
        structuralCategories.has("database_usage") || structuralCategories.has("test");
      const routeOnly = moduleAnchors.length === 1 &&
        moduleAnchors.every((item) => item.category === "explicit_route") &&
        !hasDomainBoundary;
      const candidateClass: CalibrationModuleCandidate["candidateClass"] = routeOnly
        ? "technical_endpoint"
        : layers.size >= CALIBRATION_MODULE_POLICY.multiLayerThreshold
          ? "domain_module"
          : moduleEvidenceCategories.includes("shared_service")
            ? "shared_platform"
            : "ambiguous_cluster";
      return Object.freeze({
        moduleId: anchor.moduleId,
        key: anchor.key,
        label: anchor.label,
        anchorEntityIds: Object.freeze(sortedUnique(moduleAnchors.map((item) => item.entity.id)) as readonly EntityId[]),
        evidenceCategories: Object.freeze(moduleEvidenceCategories),
        entityCount,
        seedCount: 0,
        profileId,
        generation: graph.snapshotId,
        candidateClass,
        confidence: routeOnly ? "may" : layers.size >= CALIBRATION_MODULE_POLICY.multiLayerThreshold ? "confirmed" : "unknown",
        evidenceLayerCount: layers.size,
        routeOnly
      });
    })
    .sort((left, right) => compareCodePoints(`${left.key}\0${left.moduleId}`, `${right.key}\0${right.moduleId}`));
  const evidenceValues = [...allEvidence.values()].sort((left, right) => compareCodePoints(left.evidenceId, right.evidenceId));
  const membershipValues = memberships.sort((left, right) => compareCodePoints(`${left.classification}\0${left.entityId}`, `${right.classification}\0${right.entityId}`));
  const moduleEligibleEntities = counts.core + counts.shared + counts.cross_module + counts.ambiguous + counts.unclassified;
  const anchorIds = new Set(eligibility.filter((item) => item.eligibilityClass === "module_anchor").map((item) => item.entityId));
  const anchorMemberships = memberships.filter((item) => anchorIds.has(item.entityId));
  const moduleQuality: CalibrationModuleQuality = Object.freeze({
    moduleEligibleEntities,
    classifiedEligibleEntities: counts.core + counts.shared + counts.cross_module,
    unclassifiedEligibleEntities: counts.unclassified,
    ambiguousEligibleEntities: counts.ambiguous,
    moduleEligibleAnchors: anchorMemberships.length,
    classifiedEligibleAnchors: anchorMemberships.filter((item) => ["core", "shared", "cross_module"].includes(item.classification)).length,
    unclassifiedEligibleAnchors: anchorMemberships.filter((item) => item.classification === "unclassified").length,
    ambiguousEligibleAnchors: anchorMemberships.filter((item) => item.classification === "ambiguous").length,
    nonEligibleEntities: graph.entities.length - moduleEligibleEntities,
    sharedPlatformEntities: eligibilityCounts.shared_platform + counts.shared,
    crossModuleEntities: counts.cross_module,
    routeOnlyCandidates: moduleCandidates.filter((item) => item.routeOnly).length,
    multiLayerCandidates: moduleCandidates.filter((item) => item.evidenceLayerCount >= CALIBRATION_MODULE_POLICY.multiLayerThreshold).length,
    evidenceCategoryCoverage: new Set(moduleCandidates.flatMap((item) => item.evidenceCategories)).size
  });
  return {
    modules: Object.freeze(moduleCandidates),
    membershipEvidence: Object.freeze(evidenceValues.slice(0, CALIBRATION_PROJECTION_LIMITS.membershipEvidence)),
    memberships: Object.freeze(membershipValues.slice(0, CALIBRATION_PROJECTION_LIMITS.memberships)),
    allMemberships: Object.freeze(membershipValues),
    membershipCounts: Object.freeze(counts),
    scoreByEntity: scoreMaps,
    eligibility,
    eligibilityCounts: Object.freeze(eligibilityCounts),
    moduleQuality,
    truncated: containmentTruncated || evidenceValues.length > CALIBRATION_PROJECTION_LIMITS.membershipEvidence || membershipValues.length > CALIBRATION_PROJECTION_LIMITS.memberships || anchors.length > CALIBRATION_LIMITS.modules
  };
}

function normalizedReferenceTokens(value: string): readonly string[] {
  return Object.freeze(value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((item) => item.length >= 2));
}

export function evaluateCalibrationReferenceRecall(
  modules: readonly CalibrationModuleCandidate[],
  expectations: readonly CalibrationReferenceExpectation[]
): CalibrationReferenceRecall {
  const moduleMatches = new Map<string, string[]>();
  const provisional = [...expectations].sort((left, right) => compareCodePoints(left.areaId, right.areaId)).map((expectation) => {
    const aliases = expectation.aliases.flatMap(normalizedReferenceTokens);
    const matches = modules.filter((module) => {
      const moduleTokens = new Set(normalizedReferenceTokens(`${module.label} ${module.key}`));
      return aliases.some((alias) => moduleTokens.has(alias));
    });
    for (const module of matches) {
      const areas = moduleMatches.get(module.moduleId) ?? [];
      areas.push(expectation.areaId);
      moduleMatches.set(module.moduleId, areas);
    }
    const status = matches.length === 0
      ? "missing" as const
      : matches.every((module) => module.candidateClass === "ambiguous_cluster")
        ? "ambiguous" as const
        : matches.some((module) => module.routeOnly)
          ? "partially_detected" as const
          : "detected" as const;
    return {
      areaId: expectation.areaId,
      status,
      moduleIds: Object.freeze(matches.map((module) => module.moduleId).sort(compareCodePoints)),
      evidence: Object.freeze(matches.flatMap((module) => module.evidenceCategories.map((category) => `${module.moduleId}:${category}`)).sort(compareCodePoints))
    };
  });
  const results = provisional.map((result) => {
    if (result.status === "missing" || result.status === "ambiguous") return Object.freeze(result);
    const merged = result.moduleIds.some((moduleId) => (moduleMatches.get(moduleId)?.length ?? 0) > 1);
    return Object.freeze({ ...result, status: merged ? "merged" as const : result.status });
  });
  const represented = results.filter((item) => ["detected", "partially_detected", "merged"].includes(item.status)).length;
  return Object.freeze({
    results: Object.freeze(results),
    represented,
    total: results.length,
    recall: results.length === 0 ? 1 : represented / results.length
  });
}

function locatorForEntity(entity: GraphEntity, graph: ProjectGraph): string {
  const entityPathValue = entityPath(entity);
  if (entity.kind === "file" && entityPathValue !== undefined) return entityPathValue;
  if (entity.kind === "symbol" && entityPathValue !== undefined && entity.attributes.exported === true) return `${entityPathValue}#${entity.name}`;
  if (["route", "database_object", "test"].includes(entity.kind) && graph.entities.filter((item) => item.name === entity.name).length === 1) return entity.name;
  return entity.id;
}

function resolveCalibrationLocator(graph: ProjectGraph, locator: string): GraphEntity | undefined {
  const exact = graph.entities.find((entity) => entity.id === locator);
  if (exact !== undefined) return exact;
  const normalized = locator.replaceAll("\\", "/").replace(/^\.\//u, "");
  const hash = normalized.lastIndexOf("#");
  if (hash > 0) {
    const symbolPath = normalized.slice(0, hash);
    const name = normalized.slice(hash + 1);
    const matches = graph.entities.filter((entity) => entity.kind === "symbol" && entity.name === name && entityPath(entity) === symbolPath && entity.attributes.exported === true);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const files = graph.entities.filter((entity) => entity.kind === "file" && entityPath(entity) === normalized);
  if (files.length === 1) return files[0];
  const names = graph.entities.filter((entity) => entity.name === locator);
  return names.length === 1 ? names[0] : undefined;
}

export function validateCalibrationSeed(graph: ProjectGraph, seed: CalibrationSeed): CalibrationSeed {
  const resolved = resolveCalibrationLocator(graph, seed.locator);
  const valid = resolved !== undefined && (seed.stableEntityId === undefined || resolved.id === seed.stableEntityId);
  return Object.freeze({
    ...seed,
    validationStatus: valid ? "valid" : "missing",
    driftStatus: valid ? "current" : "missing"
  });
}

export function repairCalibrationSeed(
  graph: ProjectGraph,
  rejectedLocator: string,
  candidates: readonly string[]
): SeedRepairReceipt {
  const errors: string[] = [];
  const normalized = sortedUnique(candidates.map((candidate) => candidate.replaceAll("\\", "/").replace(/^\.\//u, "")))
    .filter((candidate) => candidate !== rejectedLocator)
    .filter((candidate) => !path.posix.isAbsolute(candidate) && !path.win32.isAbsolute(candidate) && !candidate.endsWith("/"))
    .slice(0, 3);
  for (let index = 0; index < normalized.length; index += 1) {
    const candidate = normalized[index]!;
    if (resolveCalibrationLocator(graph, candidate) !== undefined) {
      return Object.freeze({
        rejectedLocator,
        status: "CALLER_INPUT_ERROR_REPAIRED",
        repairedLocator: candidate,
        attempts: index + 1,
        errors: Object.freeze(errors)
      });
    }
    errors.push(boundedText(`No indexed entity matches "${candidate}".`));
  }
  return Object.freeze({
    rejectedLocator,
    status: "ENTITY_SEED_RESOLUTION_FAILED",
    attempts: normalized.length,
    errors: Object.freeze(errors)
  });
}

export function proposeCanonicalSeeds(
  graph: ProjectGraph,
  modules: readonly CalibrationModuleCandidate[],
  discovery: Pick<ModuleDiscoveryResult, "scoreByEntity" | "membershipEvidence">,
  profileId: string,
  revision: string
): readonly CalibrationSeed[] {
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const evidenceByEntityModule = new Map<string, readonly string[]>();
  for (const item of discovery.membershipEvidence) {
    const key = `${item.sourceEntityId}\0${item.moduleId}`;
    evidenceByEntityModule.set(key, sortedUnique([...(evidenceByEntityModule.get(key) ?? []), item.evidenceId]));
  }
  const kindPriority = new Map<GraphEntity["kind"], number>([
    ["route", 0], ["api_operation", 1], ["file", 2], ["symbol", 3],
    ["database_object", 4], ["migration", 5], ["test", 6], ["query", 7]
  ]);
  const seeds: CalibrationSeed[] = [];
  for (const module of modules) {
    const candidates = graph.entities
      .filter((entity) => (discovery.scoreByEntity.get(entity.id)?.get(module.moduleId)?.score ?? 0) >= MODULE_MEMBERSHIP_THRESHOLD)
      .filter((entity) => kindPriority.has(entity.kind))
      .sort((left, right) =>
        (kindPriority.get(left.kind) ?? 99) - (kindPriority.get(right.kind) ?? 99) ||
        (discovery.scoreByEntity.get(right.id)?.get(module.moduleId)?.score ?? 0) -
          (discovery.scoreByEntity.get(left.id)?.get(module.moduleId)?.score ?? 0) ||
        compareCodePoints(`${entityPath(left) ?? left.name}\0${left.id}`, `${entityPath(right) ?? right.name}\0${right.id}`)
      );
    const selected: GraphEntity[] = [];
    for (const anchorId of module.anchorEntityIds) {
      const anchor = entityById.get(anchorId);
      if (anchor !== undefined) selected.push(anchor);
    }
    for (const candidate of candidates) {
      const maximumForKind = candidate.kind === "symbol" ? 2 : 1;
      if (
        !selected.some((item) => item.id === candidate.id) &&
        selected.filter((item) => item.kind === candidate.kind).length <
          maximumForKind
      ) selected.push(candidate);
      if (selected.length >= 8) break;
    }
    for (const entity of selected) {
      const locator = locatorForEntity(entity, graph);
      const relation: CalibrationSeed["relation"] = entity.kind === "test"
        ? "test"
        : module.anchorEntityIds.includes(entity.id)
          ? "anchor"
          : entity.kind === "database_object" || entity.kind === "query"
            ? "dependency"
            : "member";
      const create = (candidateLocator: string): CalibrationSeed => validateCalibrationSeed(graph, Object.freeze({
        seedId: stableId("calibration-seed", `${profileId}|${module.moduleId}|${entity.id}|${candidateLocator}`),
        locator: candidateLocator,
        stableEntityId: entity.id,
        entityType: entity.kind,
        moduleId: module.moduleId,
        relation,
        reason: boundedText(`Concrete ${entity.kind} seed selected from deterministic module evidence.`),
        evidenceIds: Object.freeze((evidenceByEntityModule.get(`${entity.id}\0${module.moduleId}`) ?? []).slice(0, CALIBRATION_LIMITS.evidencePerItem)),
        validationStatus: "not_checked",
        profileId,
        generation: graph.snapshotId,
        lastValidatedRevision: revision,
        driftStatus: "current"
      }));
      seeds.push(create(locator));
      if (locator !== entity.id) seeds.push(create(entity.id));
      if (seeds.length >= CALIBRATION_LIMITS.seeds) break;
    }
    if (seeds.length >= CALIBRATION_LIMITS.seeds) break;
  }
  return Object.freeze(seeds.sort((left, right) => compareCodePoints(`${left.moduleId}\0${left.entityType}\0${left.locator}`, `${right.moduleId}\0${right.entityType}\0${right.locator}`)));
}

function recommendationEvidence(
  technologies: readonly RepositoryTechnologyObservation[],
  names: readonly string[],
  fallback: string
): readonly CalibrationEvidenceReference[] {
  const values = technologies.filter((item) => names.includes(item.name)).flatMap((item) => item.evidence);
  return Object.freeze((values.length === 0 ? [evidenceReference("technology", "Profile", fallback)] : values).slice(0, CALIBRATION_LIMITS.evidencePerItem));
}

export function recommendCalibrationProfiles(
  index: Pick<AtlasIndex, "graph" | "scope" | "completeness" | "workspace">,
  technologies: readonly RepositoryTechnologyObservation[]
): readonly CalibrationProfileRecommendation[] {
  const recommendations = new Map<string, { reason: string; confidence: RelationConfidence; evidence: readonly CalibrationEvidenceReference[] }>();
  const add = (profileId: string, reason: string, confidence: RelationConfidence, evidence: readonly CalibrationEvidenceReference[]): void => {
    recommendations.set(profileId, { reason, confidence, evidence });
  };
  const node = hasTechnology(technologies, "Node.js") || hasTechnology(technologies, "PostgreSQL") || hasTechnology(technologies, "Supabase");
  const browser = hasTechnology(technologies, "Browser") || hasTechnology(technologies, "React");
  const edge = hasTechnology(technologies, "Edge");
  if (node) add("node:development", "Server, database, migration, route-handler, or Server Action evidence makes Node development relevant.", "confirmed", recommendationEvidence(technologies, ["Node.js", "PostgreSQL", "Supabase", "Next.js"], "Node evidence"));
  if (browser) add("browser:development", "React, PWA, service-worker, or browser source evidence makes a browser profile relevant.", "confirmed", recommendationEvidence(technologies, ["Browser", "React"], "Browser evidence"));
  if (edge) add("edge:development", "Middleware or explicit Edge runtime evidence makes an Edge profile relevant.", "confirmed", recommendationEvidence(technologies, ["Edge"], "Edge evidence"));
  const test = index.graph.entities.find((entity) => entity.kind === "test");
  if (test !== undefined) {
    const target = node ? "node:test" : browser ? "browser:test" : "node:test";
    add(target, "Indexed test entities make a test profile relevant without creating that generation automatically.", "confirmed", [evidenceReference("technology", "Test profile", "A test entity is indexed.", { entityId: test.id, path: entityPath(test) })]);
  }
  const productionEvidence = index.workspace.inputs.find((input) =>
    input.state === "present" && /(?:^|\/)(?:vercel\.json|next\.config\.[cm]?[jt]s|Dockerfile|.*\.production\.[^/]+)$/iu.test(input.path)
  );
  if (productionEvidence !== undefined) {
    const target = edge ? "edge:production" : node ? "node:production" : browser ? "browser:production" : undefined;
    if (target !== undefined) add(target, "Production-specific configuration makes a production profile relevant.", "confirmed", [evidenceReference("technology", "Production profile", "A production-specific configuration input is present.", { path: productionEvidence.path })]);
  }
  for (const profileId of index.scope.profiles) {
    if (!recommendations.has(profileId)) add(profileId, "The profile was explicitly selected for the current generation.", "confirmed", [evidenceReference("technology", "Selected profile", "The current immutable generation includes this profile.")]);
  }
  return Object.freeze([...recommendations.entries()].sort((left, right) => compareCodePoints(left[0], right[0])).slice(0, CALIBRATION_LIMITS.profileRecommendations).map(([profileId, value]) => {
    const available = index.scope.profiles.includes(profileId);
    return Object.freeze({
      profileId,
      reason: boundedText(value.reason),
      confidence: value.confidence,
      evidence: Object.freeze(value.evidence.slice(0, CALIBRATION_LIMITS.evidencePerItem)),
      generationAvailability: available
        ? Object.freeze({
            state: "available" as const,
            checked: "checked" as const,
            generation: index.graph.snapshotId,
            freshness: index.scope.overlayFreshness,
            completeness: index.completeness.state
          })
        : Object.freeze({ state: "unavailable" as const, checked: "not_checked" as const })
    });
  }));
}

function capabilityAppliesToEntities(
  capability: CalibrationCapabilityResult,
  entities: readonly GraphEntity[]
): boolean {
  const kinds = new Set(entities.map((entity) => entity.kind));
  if (["database_relations", "rpc_calls", "database_functions", "tables", "views", "materialized_views", "policies", "rls", "triggers", "migrations", "dynamic_sql"].includes(capability.capabilityId)) {
    return kinds.has("database_object") || kinds.has("query") || kinds.has("migration");
  }
  if (["routes", "route_handlers"].includes(capability.capabilityId)) return kinds.has("route");
  if (capability.capabilityId === "server_actions") return kinds.has("api_operation");
  if (capability.capabilityId === "tests") return kinds.has("test");
  return entities.length > 0;
}

export function projectScopedCompleteness(
  index: Pick<AtlasIndex, "graph" | "scope" | "completeness">,
  modules: readonly CalibrationModuleCandidate[],
  memberships: readonly CalibrationModuleMembership[],
  capabilities: readonly CalibrationCapabilityResult[],
  profileId: string
): readonly ScopedCompletenessProjection[] {
  const entityById = new Map(index.graph.entities.map((entity) => [entity.id, entity]));
  const projections: ScopedCompletenessProjection[] = [];
  const build = (
    scopeId: string,
    scopeKind: CalibrationScopeKind,
    entityIds: readonly EntityId[]
  ): ScopedCompletenessProjection => {
    const entities = entityIds.map((id) => entityById.get(id)).filter((item): item is GraphEntity => item !== undefined);
    const entityIdSet = new Set(entityIds);
    const paths = new Set(entities.map(entityPath).filter((item): item is string => item !== undefined));
    const boundaries: ScopedCompletenessBoundary[] = [];
    for (const failure of index.scope.parseFailures.filter((item) => scopeKind === "repository" || paths.has(item.path))) {
      boundaries.push({ code: "parse_failure", subject: failure.path, detail: failure.message, evidenceIds: [] });
    }
    for (const skipped of index.scope.skippedInputs.filter((item) => scopeKind === "repository" || paths.has(item.path))) {
      boundaries.push({ code: "skipped_input", subject: skipped.path, detail: skipped.reason, evidenceIds: [] });
    }
    for (const capability of capabilities) {
      if (
        ["partial", "unsupported", "failed", "not_checked"].includes(capability.status) &&
        (scopeKind === "repository" || capabilityAppliesToEntities(capability, entities))
      ) {
        boundaries.push({
          code: capability.componentId.includes("reducer")
            ? capability.status === "failed" ? "failed_reducer" : "partial_reducer"
            : capability.componentId.includes("link")
              ? capability.status === "failed" ? "failed_linkage" : "partial_linkage"
              : capability.capabilityId === "dynamic_sql"
                ? "dynamic_boundary"
                : "unsupported_capability",
          subject: capability.capabilityId,
          detail: capability.reason,
          evidenceIds: capability.evidence.map((item) => item.evidenceId)
        });
      }
    }
    const stale = index.graph.edges.filter((edge) =>
      entityIdSet.has(edge.source) || entityIdSet.has(edge.target)
    ).reduce((total, edge) => total + edge.evidence.filter((item) => item.stale).length, 0);
    if (stale > 0) boundaries.push({ code: "stale_evidence", subject: scopeId, detail: `${stale} intersecting evidence record(s) are stale.`, evidenceIds: [] });
    if (scopeKind === "repository" && index.scope.unknownRelations > 0) boundaries.push({ code: "unknown_relation", subject: scopeId, detail: `${index.scope.unknownRelations} global relation(s) remain unresolved.`, evidenceIds: [] });
    if (index.scope.truncated) boundaries.push({ code: "truncated_traversal", subject: scopeId, detail: "The generation or calibration projection reached a configured bound.", evidenceIds: [] });
    const unique = [...new Map(boundaries.map((item) => [`${item.code}\0${item.subject}\0${item.detail}`, item])).values()]
      .sort((left, right) => compareCodePoints(`${left.code}\0${left.subject}`, `${right.code}\0${right.subject}`))
      .slice(0, 64);
    const irrelevant = scopeKind === "repository" ? 0 : index.scope.parseFailures.length + index.scope.skippedInputs.length - unique.filter((item) => item.code === "parse_failure" || item.code === "skipped_input").length + index.scope.unknownRelations;
    const coverageFor = (ids: readonly CalibrationCapabilityId[]): "complete" | "partial" | "not_checked" => {
      const relevant = capabilities.filter((item) => ids.includes(item.capabilityId));
      if (relevant.length === 0 || relevant.every((item) => ["not_checked", "not_applicable"].includes(item.status))) return "not_checked";
      return relevant.every((item) => item.status === "supported" || item.status === "not_applicable") ? "complete" : "partial";
    };
    return Object.freeze({
      scopeId,
      scopeKind,
      profileId,
      entityIds: Object.freeze([...entityIds].sort(compareCodePoints).slice(0, 256)),
      state: unique.length === 0 ? "complete" : "incomplete",
      boundaries: Object.freeze(unique),
      irrelevantGlobalBoundaryCount: Math.max(0, irrelevant),
      conclusion: unique.length === 0
        ? "No recorded incomplete boundary intersects this scope; unrelated global boundaries were excluded."
        : `This scope intersects ${unique.length} explicit incomplete boundary record(s).`,
      coverage: Object.freeze({
        application: coverageFor(["parsing", "imports", "exports", "calls", "routes", "server_actions", "route_handlers"]),
        browser: coverageFor(["browser_boundaries"]),
        database: coverageFor(["database_relations", "rpc_calls", "database_functions", "tables", "views", "policies", "rls", "triggers", "migrations", "dynamic_sql"]),
        runtime: coverageFor(["runtime_evidence"]),
        recommendedProfilesUnchecked: 0
      })
    });
  };
  projections.push(build(`repository:${profileId}`, "repository", index.graph.entities.map((entity) => entity.id)));
  for (const module of modules) {
    const entityIds = memberships.filter((membership) => membership.moduleIds.includes(module.moduleId)).map((membership) => membership.entityId);
    projections.push(build(module.moduleId, "module", entityIds));
    if (projections.length >= CALIBRATION_LIMITS.scopedCompleteness) break;
  }
  return Object.freeze(projections);
}

function directedAdjacency(graph: ProjectGraph, profileId: string): ReadonlyMap<EntityId, readonly { readonly target: EntityId; readonly edge: DependencyEdge }[]> {
  const map = new Map<EntityId, Array<{ target: EntityId; edge: DependencyEdge }>>();
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  for (const edge of graph.edges) {
    if (!edge.evidence.some((item) => item.profile === profileId)) continue;
    if (edge.relation === "contains" && entityById.get(edge.target)?.kind !== "query") continue;
    const values = map.get(edge.source) ?? [];
    values.push({ target: edge.target, edge });
    map.set(edge.source, values);
  }
  for (const values of map.values()) values.sort((left, right) => compareCodePoints(`${left.edge.relation}\0${left.edge.id}`, `${right.edge.relation}\0${right.edge.id}`));
  return map;
}

function goldenPathFeatures(
  path: CalibrationGoldenPath,
  entityById: ReadonlyMap<EntityId, GraphEntity>
): readonly string[] {
  const entities = path.entityIds.map((id) => entityById.get(id)).filter((item): item is GraphEntity => item !== undefined);
  const terminal = path.expectedTerminalEntityId === undefined
    ? undefined
    : entityById.get(path.expectedTerminalEntityId);
  const kinds = new Set(entities.map((entity) => entity.kind));
  return sortedUnique([
    `direction:${path.direction}`,
    ...(path.moduleIds.length > 1 ? ["cross_module"] : []),
    ...(path.requiredEdges.includes("grants_on") ||
      entities.some((entity) => entity.kind === "database_object" && entity.attributes.objectKind === "policy")
      ? ["authorization"] : []),
    ...(kinds.has("database_object") ? ["database"] : []),
    ...(entities[0]?.kind === "route" && kinds.has("api_operation") ? ["route_to_action"] : []),
    ...(path.direction === "forward" && kinds.has("api_operation") && kinds.has("database_object")
      ? ["action_to_database"] : []),
    ...(path.direction === "reverse" && kinds.has("api_operation") && kinds.has("database_object")
      ? ["reverse_database_consumer"] : []),
    ...(terminal !== undefined && ["external_service", "generated_artifact"].includes(terminal.kind)
      ? ["external_boundary"] : []),
    ...(path.linkedTestEntityIds.length > 0 ? ["linked_test"] : [])
  ]);
}

export function proposeGoldenPaths(
  identity: CalibrationIdentity,
  graph: ProjectGraph,
  modules: readonly CalibrationModuleCandidate[],
  memberships: readonly CalibrationModuleMembership[]
): readonly CalibrationGoldenPath[] {
  const entityById = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const membershipByEntity = new Map(memberships.map((item) => [item.entityId, item]));
  const moduleByEntity = new Map(memberships.map((item) => [
    item.entityId,
    ["core", "cross_module"].includes(item.classification) ? item.moduleIds : []
  ]));
  const adjacency = directedAdjacency(graph, identity.profileId);
  const paths: CalibrationGoldenPath[] = [];
  const sources = [...new Map([
    ...modules.flatMap((module) => module.anchorEntityIds).map((id) => entityById.get(id)),
    ...graph.entities.filter((entity) =>
      entity.kind === "api_operation" && entity.attributes.entryKind === "nextjs_server_action"
    ).sort((left, right) => compareCodePoints(left.id, right.id)).slice(0, CALIBRATION_LIMITS.modules)
  ].filter((item): item is GraphEntity => item !== undefined).map((item) => [item.id, item])).values()];
  for (const source of sources.sort((left, right) => compareCodePoints(left.id, right.id))) {
    const queue: Array<{ id: EntityId; entities: EntityId[]; edges: DependencyEdge[] }> = [{ id: source.id, entities: [source.id], edges: [] }];
    const visited = new Set<EntityId>([source.id]);
    const found = new Map<string, { id: EntityId; entities: EntityId[]; edges: DependencyEdge[] }>();
    while (queue.length > 0 && visited.size < MODULE_TRAVERSAL_ENTITIES) {
      const current = queue.shift();
      if (current === undefined || current.edges.length >= GOLDEN_PATH_DEPTH) continue;
      for (const step of adjacency.get(current.id) ?? []) {
        if (visited.has(step.target)) continue;
        visited.add(step.target);
        const next = { id: step.target, entities: [...current.entities, step.target], edges: [...current.edges, step.edge] };
        const target = entityById.get(step.target);
        const nextModuleIds = sortedUnique(next.entities.flatMap((id) => moduleByEntity.get(id) ?? []));
        const crossesModule = next.entities.some((id) =>
          membershipByEntity.get(id)?.classification === "cross_module"
        );
        const featureKeys = [
          ...(target?.kind === "database_object" ? ["database"] : []),
          ...(target?.kind === "external_service" || target?.kind === "generated_artifact" ? ["external"] : []),
          ...(next.edges.some((edge) => edge.relation === "grants_on") ||
            next.entities.some((id) => entityById.get(id)?.kind === "database_object" &&
              entityById.get(id)?.attributes.objectKind === "policy") ||
            (target?.kind === "database_object" && target.attributes.objectKind === "policy") ? ["authorization"] : []),
          ...(crossesModule && nextModuleIds.length > 1 ? ["cross_module"] : [])
        ];
        for (const feature of featureKeys) {
          const prior = found.get(feature);
          const uncertainty = next.edges.filter((edge) =>
            !edge.evidence.some((item) => item.profile === identity.profileId &&
              !item.stale && item.confidence === "confirmed" &&
              ["static_source", "replayed_schema"].includes(item.provenance))
          ).length;
          const priorUncertainty = prior?.edges.filter((edge) =>
            !edge.evidence.some((item) => item.profile === identity.profileId &&
              !item.stale && item.confidence === "confirmed" &&
              ["static_source", "replayed_schema"].includes(item.provenance))
          ).length ?? Number.POSITIVE_INFINITY;
          if (uncertainty < priorUncertainty) found.set(feature, next);
        }
        queue.push(next);
      }
    }
    for (const candidate of new Map([...found.values()].map((item) => [
      `${item.id}\0${item.edges.map((edge) => edge.id).join(",")}`,
      item
    ])).values()) {
      const linkedTests = graph.edges.filter((edge) => edge.relation === "tests" && candidate.entities.includes(edge.target)).map((edge) => edge.source);
      const forward: CalibrationGoldenPath = Object.freeze({
        pathId: stableId("golden-path", `${identity.profileId}|${source.id}|${candidate.id}|${candidate.edges.map((edge) => edge.id).join(",")}`),
        workspaceIdentity: identity,
        moduleIds: Object.freeze(sortedUnique([
          ...modules.filter((module) => module.anchorEntityIds.includes(source.id)).map((module) => module.moduleId),
          ...candidate.entities.flatMap((id) => moduleByEntity.get(id) ?? [])
        ])),
        sourceEntityId: source.id,
        expectedIntermediateEntityClasses: Object.freeze(candidate.entities.slice(1, -1).map((id) => entityById.get(id)?.kind).filter((item): item is GraphEntity["kind"] => item !== undefined)),
        expectedTerminalEntityId: candidate.id,
        direction: "forward",
        profileId: identity.profileId,
        requiredEdges: Object.freeze(sortedUnique(candidate.edges.map((edge) => edge.relation)) as readonly RelationKind[]),
        optionalEdges: Object.freeze([]),
        uncertaintyBoundaries: Object.freeze(candidate.edges.flatMap((edge) => edge.evidence.some((item) => item.confidence !== "confirmed") ? [`edge:${edge.id}`] : [])),
        linkedTestEntityIds: Object.freeze(sortedUnique(linkedTests) as readonly EntityId[]),
        validationState: "proposed",
        driftState: "not_checked",
        entityIds: Object.freeze(candidate.entities),
        edgeIds: Object.freeze(candidate.edges.map((edge) => edge.id)),
        validationEvidenceIds: Object.freeze([])
      });
      paths.push(forward, Object.freeze({
        ...forward,
        pathId: stableId("golden-path", `${identity.profileId}|reverse|${candidate.id}|${source.id}|${candidate.edges.map((edge) => edge.id).join(",")}`),
        sourceEntityId: candidate.id,
        expectedTerminalEntityId: source.id,
        expectedIntermediateEntityClasses: Object.freeze([...forward.expectedIntermediateEntityClasses].reverse()),
        direction: "reverse",
        entityIds: Object.freeze([...candidate.entities].reverse()),
        edgeIds: Object.freeze(candidate.edges.map((edge) => edge.id).reverse())
      }));
    }
  }
  const boundaryEdges = graph.edges.filter((item) =>
    item.evidence.some((evidence) => evidence.profile === identity.profileId) &&
    (item.relation === "grants_on" ||
      (item.relation === "applies_to" && [entityById.get(item.source), entityById.get(item.target)].some((entity) =>
        entity?.kind === "database_object" && entity.attributes.objectKind === "policy"
      )) ||
      (item.relation === "exposes" && entityById.get(item.target)?.kind === "api_operation"))
  ).sort((left, right) => {
    const confirmed = (edge: DependencyEdge): number => edge.evidence.some((item) =>
      item.profile === identity.profileId && !item.stale && item.confidence === "confirmed" &&
      ["static_source", "replayed_schema"].includes(item.provenance)
    ) ? 1 : 0;
    return confirmed(right) - confirmed(left) || compareCodePoints(left.id, right.id);
  });
  const selectedBoundaryEdges = [
    ...boundaryEdges.filter((item) => item.relation === "grants_on" || item.relation === "applies_to").slice(0, CALIBRATION_LIMITS.goldenPaths),
    ...boundaryEdges.filter((item) => item.relation === "exposes").slice(0, CALIBRATION_LIMITS.goldenPaths)
  ];
  for (const edge of selectedBoundaryEdges) {
    const source = entityById.get(edge.source);
    const target = entityById.get(edge.target);
    if (source === undefined || target === undefined) continue;
    const linkedTests = graph.edges.filter((item) =>
      item.relation === "tests" && [source.id, target.id].includes(item.target)
    ).map((item) => item.source);
    const forward: CalibrationGoldenPath = Object.freeze({
      pathId: stableId("golden-path", `${identity.profileId}|boundary|${edge.id}`),
      workspaceIdentity: identity,
      moduleIds: Object.freeze(sortedUnique([
        ...(moduleByEntity.get(source.id) ?? []), ...(moduleByEntity.get(target.id) ?? [])
      ])),
      sourceEntityId: source.id,
      expectedIntermediateEntityClasses: Object.freeze([]),
      expectedTerminalEntityId: target.id,
      direction: "forward",
      profileId: identity.profileId,
      requiredEdges: Object.freeze([edge.relation]),
      optionalEdges: Object.freeze([]),
      uncertaintyBoundaries: Object.freeze(edge.evidence.some((item) => item.confidence !== "confirmed") ? [`edge:${edge.id}`] : []),
      linkedTestEntityIds: Object.freeze(sortedUnique(linkedTests) as readonly EntityId[]),
      validationState: "proposed",
      driftState: "not_checked",
      entityIds: Object.freeze([source.id, target.id]),
      edgeIds: Object.freeze([edge.id]),
      validationEvidenceIds: Object.freeze([])
    });
    paths.push(forward, Object.freeze({
      ...forward,
      pathId: stableId("golden-path", `${identity.profileId}|boundary-reverse|${edge.id}`),
      sourceEntityId: target.id,
      expectedTerminalEntityId: source.id,
      direction: "reverse",
      entityIds: Object.freeze([target.id, source.id])
    }));
  }
  const remaining = [...new Map(paths.map((item) => [item.pathId, item])).values()];
  const selected: CalibrationGoldenPath[] = [];
  const coveredFeatures = new Set<string>();
  const coveredModules = new Set<string>();
  while (selected.length < CALIBRATION_LIMITS.goldenPaths && remaining.length > 0) {
    remaining.sort((left, right) => {
      const leftNewFeatures = goldenPathFeatures(left, entityById).filter((item) => !coveredFeatures.has(item)).length;
      const rightNewFeatures = goldenPathFeatures(right, entityById).filter((item) => !coveredFeatures.has(item)).length;
      const leftNewModules = left.moduleIds.filter((item) => !coveredModules.has(item)).length;
      const rightNewModules = right.moduleIds.filter((item) => !coveredModules.has(item)).length;
      return rightNewFeatures - leftNewFeatures ||
        left.uncertaintyBoundaries.length - right.uncertaintyBoundaries.length ||
        rightNewModules - leftNewModules || compareCodePoints(left.pathId, right.pathId);
    });
    const next = remaining.shift();
    if (next === undefined) break;
    selected.push(next);
    for (const feature of goldenPathFeatures(next, entityById)) coveredFeatures.add(feature);
    for (const moduleId of next.moduleIds) coveredModules.add(moduleId);
  }
  return Object.freeze(selected.sort((left, right) => compareCodePoints(left.pathId, right.pathId)));
}

function pathCompleteness(
  index: Pick<AtlasIndex, "graph" | "scope">,
  path: CalibrationGoldenPath
): ScopedCompletenessProjection {
  const entityById = new Map(index.graph.entities.map((entity) => [entity.id, entity]));
  const paths = new Set(path.entityIds.map((id) => entityById.get(id)).filter((item): item is GraphEntity => item !== undefined).map(entityPath).filter((item): item is string => item !== undefined));
  const boundaries: ScopedCompletenessBoundary[] = [];
  for (const failure of index.scope.parseFailures.filter((item) => paths.has(item.path))) {
    boundaries.push({ code: "parse_failure", subject: failure.path, detail: failure.message, evidenceIds: [] });
  }
  for (const skipped of index.scope.skippedInputs.filter((item) => paths.has(item.path))) {
    boundaries.push({ code: "skipped_input", subject: skipped.path, detail: skipped.reason, evidenceIds: [] });
  }
  for (const edgeId of path.edgeIds) {
    const edge = index.graph.edges.find((item) => item.id === edgeId);
    if (edge?.evidence.some((item) => item.stale) === true) {
      boundaries.push({ code: "stale_evidence", subject: edgeId, detail: "A required path edge has stale evidence.", evidenceIds: [] });
    }
  }
  for (const boundary of path.uncertaintyBoundaries) {
    boundaries.push({ code: "unresolved_frontier", subject: boundary, detail: "A required path edge is not confirmed by current source evidence.", evidenceIds: [] });
  }
  const unique = [...new Map(boundaries.map((item) => [`${item.code}\0${item.subject}`, item])).values()]
    .sort((left, right) => compareCodePoints(`${left.code}\0${left.subject}`, `${right.code}\0${right.subject}`));
  return Object.freeze({
    scopeId: `golden-path:${path.pathId}`,
    scopeKind: "impact_closure",
    profileId: path.profileId,
    entityIds: Object.freeze(path.entityIds.slice(0, 256)),
    state: unique.length === 0 ? "complete" : "incomplete",
    boundaries: Object.freeze(unique),
    irrelevantGlobalBoundaryCount: Math.max(0, index.scope.parseFailures.length + index.scope.skippedInputs.length - unique.length + index.scope.unknownRelations),
    conclusion: unique.length === 0
      ? "Every required path entity and edge is current; unrelated global incompleteness is reported separately."
      : `The path intersects ${unique.length} explicit incomplete boundary record(s).`,
    coverage: Object.freeze({
      application: "complete",
      browser: "not_checked",
      database: path.entityIds.some((id) => entityById.get(id)?.kind === "database_object") ? "partial" : "not_checked",
      runtime: "not_checked",
      recommendedProfilesUnchecked: 0
    })
  });
}

export function validateGoldenPaths(
  index: Pick<AtlasIndex, "graph" | "scope">,
  proposed: readonly CalibrationGoldenPath[],
  maximum = 8
): readonly CalibrationGoldenPath[] {
  const entityById = new Map(index.graph.entities.map((entity) => [entity.id, entity]));
  const edgeById = new Map(index.graph.edges.map((edge) => [edge.id, edge]));
  const selected = new Set<string>();
  const coveredModules = new Set<string>();
  const coveredFeatures = new Set<string>();
  const features = (path: CalibrationGoldenPath): readonly string[] =>
    goldenPathFeatures(path, entityById);
  const remaining = [...proposed];
  while (selected.size < maximum && remaining.length > 0) {
    remaining.sort((left, right) => {
      const leftNewModules = left.moduleIds.filter((id) => !coveredModules.has(id)).length;
      const rightNewModules = right.moduleIds.filter((id) => !coveredModules.has(id)).length;
      const leftNewFeatures = features(left).filter((item) => !coveredFeatures.has(item)).length;
      const rightNewFeatures = features(right).filter((item) => !coveredFeatures.has(item)).length;
      return rightNewFeatures - leftNewFeatures ||
        left.uncertaintyBoundaries.length - right.uncertaintyBoundaries.length ||
        rightNewModules - leftNewModules || compareCodePoints(left.pathId, right.pathId);
    });
    const path = remaining.shift();
    if (path === undefined) break;
    selected.add(path.pathId);
    for (const moduleId of path.moduleIds) coveredModules.add(moduleId);
    for (const feature of features(path)) coveredFeatures.add(feature);
  }
  return Object.freeze([...proposed].sort((left, right) => compareCodePoints(left.pathId, right.pathId)).map((path) => {
    if (!selected.has(path.pathId)) return path;
    const completeness = pathCompleteness(index, path);
    const entitiesResolve = path.entityIds.every((id) => entityById.has(id));
    const edges = path.edgeIds.map((id) => edgeById.get(id));
    const edgesResolve = edges.every((edge): edge is DependencyEdge => edge !== undefined);
    let directionValid = edgesResolve && path.entityIds.length === edges.length + 1;
    if (directionValid) {
      for (let offset = 0; offset < edges.length; offset += 1) {
        const edge = edges[offset]!;
        const from = path.entityIds[offset]!;
        const to = path.entityIds[offset + 1]!;
        directionValid &&= path.direction === "forward"
          ? edge.source === from && edge.target === to
          : edge.target === from && edge.source === to;
      }
    }
    if (!entitiesResolve || !edgesResolve || !directionValid) {
      return Object.freeze({
        ...path,
        validationState: "failed" as const,
        driftState: entitiesResolve ? "current" as const : "missing" as const,
        completeness,
        failureReason: boundedText(!entitiesResolve ? "One or more required entities no longer resolve." : "Required edge identity or direction is invalid.")
      });
    }
    const evidenceIds: string[] = [];
    const sourceBacked = edges.every((edge) => edge!.evidence.some((item) => {
      const valid = item.profile === path.profileId && !item.stale && item.confidence === "confirmed" &&
        ["static_source", "replayed_schema"].includes(item.provenance);
      if (valid) evidenceIds.push(stableId("golden-path-evidence", `${path.pathId}|${edge!.id}|${item.extractorId}|${item.extractorVersion}`));
      return valid;
    }));
    if (!sourceBacked || completeness.state !== "complete") {
      return Object.freeze({
        ...path,
        completeness,
        failureReason: boundedText(sourceBacked
          ? "Path-specific completeness contains an unresolved boundary."
          : "At least one critical edge lacks current confirmed source evidence.")
      });
    }
    return Object.freeze({
      ...path,
      validationState: "validated" as const,
      driftState: "current" as const,
      lastSuccessfulGeneration: index.graph.snapshotId,
      validationEvidenceIds: Object.freeze(sortedUnique(evidenceIds)),
      completeness
    });
  }));
}

function buildTestMappings(
  graph: ProjectGraph,
  memberships: readonly CalibrationModuleMembership[],
  profileId: string
): readonly CalibrationTestMapping[] {
  const moduleByEntity = new Map(memberships.map((item) => [item.entityId, item.moduleIds]));
  const values: CalibrationTestMapping[] = [];
  for (const edge of graph.edges.filter((item) => item.relation === "tests").sort((left, right) => compareCodePoints(left.id, right.id))) {
    values.push(Object.freeze({
      mappingId: stableId("test-mapping", `${profileId}|${edge.source}|${edge.target}`),
      testEntityId: edge.source,
      targetEntityIds: Object.freeze([edge.target]),
      moduleIds: Object.freeze(sortedUnique(moduleByEntity.get(edge.target) ?? [])),
      profileId,
      generation: graph.snapshotId,
      driftStatus: "current"
    }));
    if (values.length >= CALIBRATION_PROJECTION_LIMITS.testMappings) break;
  }
  return Object.freeze(values);
}

function componentRole(componentId: string): CalibrationComponentVersion["role"] {
  const normalized = componentId.toLowerCase();
  if (normalized.includes("reducer")) return "reducer";
  if (normalized.includes("link")) return "linkage";
  return "extractor";
}

function componentVersions(scope: AnalysisScope): readonly CalibrationComponentVersion[] {
  const values: CalibrationComponentVersion[] = scope.extractors.map((item) => ({
    componentId: item.extractorId,
    componentVersion: item.extractorVersion,
    role: componentRole(item.extractorId)
  }));
  values.push(
    { componentId: "workspace-calibration-capabilities", componentVersion: CALIBRATION_CAPABILITY_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-modules", componentVersion: CALIBRATION_MODULE_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-eligibility", componentVersion: CALIBRATION_ELIGIBILITY_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-seeds", componentVersion: CALIBRATION_SEED_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-profiles", componentVersion: CALIBRATION_PROFILE_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-completeness", componentVersion: CALIBRATION_COMPLETENESS_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-golden-paths", componentVersion: CALIBRATION_GOLDEN_PATH_POLICY_VERSION, role: "policy" },
    { componentId: "workspace-calibration-drift", componentVersion: CALIBRATION_DRIFT_POLICY_VERSION, role: "policy" }
  );
  return Object.freeze([...new Map(values.map((item) => [`${item.role}\0${item.componentId}`, item])).values()].sort((left, right) => compareCodePoints(`${left.role}\0${left.componentId}`, `${right.role}\0${right.componentId}`)));
}

function semanticSet(values: readonly string[]): string {
  return JSON.stringify(sortedUnique(values));
}

export function detectCalibrationDrift(
  previous: WorkspaceCalibration | undefined,
  current: {
    readonly identity: CalibrationIdentity;
    readonly graph: ProjectGraph;
    readonly modules: readonly CalibrationModuleCandidate[];
    readonly memberships: readonly CalibrationModuleMembership[];
    readonly seeds: readonly CalibrationSeed[];
    readonly profileRecommendations: readonly CalibrationProfileRecommendation[];
    readonly testMappings: readonly CalibrationTestMapping[];
    readonly goldenPaths: readonly CalibrationGoldenPath[];
    readonly componentVersions: readonly CalibrationComponentVersion[];
  }
): readonly CalibrationDriftObservation[] {
  if (previous === undefined) return Object.freeze([]);
  const observations: CalibrationDriftObservation[] = [];
  const add = (area: CalibrationDriftObservation["area"], reason: CalibrationDriftObservation["reason"], scope: string, evidenceIds: readonly string[] = []): void => {
    observations.push(Object.freeze({
      driftId: stableId("calibration-drift", `${current.identity.profileId}|${current.graph.snapshotId}|${area}|${reason}|${scope}`),
      area,
      reason,
      previousGeneration: previous.validationReceipt.generation,
      currentGeneration: current.graph.snapshotId,
      requiredRecalibrationScope: boundedText(scope),
      evidenceIds: Object.freeze(evidenceIds.slice(0, CALIBRATION_LIMITS.evidencePerItem))
    }));
  };
  if (previous.identity.schemaVersion !== current.identity.schemaVersion) add("schema", "calibration_schema_changed", "entire calibration identity");
  const currentIds = new Set(current.graph.entities.map((entity) => entity.id));
  const currentPaths = new Set(current.graph.entities.map(entityPath).filter((item): item is string => item !== undefined));
  for (const seed of previous.seeds) {
    if (seed.stableEntityId !== undefined && !currentIds.has(seed.stableEntityId)) add("seeds", "stable_entity_missing", `seed:${seed.seedId}`, seed.evidenceIds);
    else if (seed.entityType === "file" && !currentPaths.has(seed.locator)) add("seeds", "seed_deleted", `seed:${seed.seedId}`, seed.evidenceIds);
  }
  if (semanticSet(previous.modules.flatMap((module) => module.anchorEntityIds.map((id) => `${module.moduleId}:${id}`))) !== semanticSet(current.modules.flatMap((module) => module.anchorEntityIds.map((id) => `${module.moduleId}:${id}`)))) add("module_evidence", "route_changed", "module anchors");
  if (semanticSet(previous.memberships.map((item) => `${item.entityId}:${item.classification}:${item.moduleIds.join(",")}`)) !== semanticSet(current.memberships.map((item) => `${item.entityId}:${item.classification}:${item.moduleIds.join(",")}`))) add("module_membership", "module_membership_changed", "changed membership evidence");
  if (semanticSet(previous.profileRecommendations.map((item) => item.profileId)) !== semanticSet(current.profileRecommendations.map((item) => item.profileId))) add("profile_recommendations", "profile_evidence_changed", "profile recommendations");
  if (semanticSet(previous.testMappings.map((item) => `${item.testEntityId}:${item.targetEntityIds.join(",")}`)) !== semanticSet(current.testMappings.map((item) => `${item.testEntityId}:${item.targetEntityIds.join(",")}`))) add("test_mappings", "test_mapping_changed", "test mappings");
  for (const goldenPath of previous.goldenPaths) {
    if (!currentIds.has(goldenPath.sourceEntityId) || (goldenPath.expectedTerminalEntityId !== undefined && !currentIds.has(goldenPath.expectedTerminalEntityId))) add("golden_paths", "golden_path_unresolved", `golden-path:${goldenPath.pathId}`);
  }
  const previousVersions = new Map(previous.validationReceipt.componentVersions.map((item) => [`${item.role}\0${item.componentId}`, item.componentVersion]));
  for (const component of current.componentVersions) {
    const prior = previousVersions.get(`${component.role}\0${component.componentId}`);
    if (prior !== undefined && prior !== component.componentVersion) {
      if (component.role === "policy") {
        const policyAreas: Readonly<Record<string, readonly CalibrationDriftObservation["area"][]>> = {
          "workspace-calibration-capabilities": ["capabilities"],
          "workspace-calibration-modules": ["module_evidence", "module_membership"],
          "workspace-calibration-eligibility": ["module_eligibility", "module_membership"],
          "workspace-calibration-seeds": ["seeds"],
          "workspace-calibration-profiles": ["profile_recommendations"],
          "workspace-calibration-completeness": ["scoped_completeness"],
          "workspace-calibration-golden-paths": ["golden_paths"]
        };
        for (const area of policyAreas[component.componentId] ?? []) {
          add(area, "policy_version_changed", `${component.componentId}:${prior}->${component.componentVersion}`);
        }
      } else {
        add(component.role === "reducer" ? "reducer_versions" : component.role === "linkage" ? "linkage_versions" : "extractor_versions", component.role === "reducer" ? "reducer_version_changed" : component.role === "linkage" ? "linkage_version_changed" : "extractor_version_changed", `${component.componentId}:${prior}->${component.componentVersion}`);
      }
    }
  }
  return Object.freeze(observations.slice(0, CALIBRATION_LIMITS.driftObservations));
}

function lifecycleFor(
  capabilities: readonly CalibrationCapabilityResult[],
  membershipCounts: Readonly<Record<ModuleMembershipClassification, number>>,
  drift: readonly CalibrationDriftObservation[],
  usableEntityCount: number
): CalibrationLifecycleState {
  if (drift.some((item) => item.area === "schema")) return "incompatible";
  if (drift.length > 0) return "stale";
  if (usableEntityCount === 0 && capabilities.some((item) => item.status === "failed" && item.intersectsRequestedScope)) return "blocked";
  if (capabilities.every((item) => item.status === "unsupported" || item.status === "not_applicable")) return "unsupported";
  if (capabilities.some((item) => ["partial", "unsupported", "failed", "not_checked"].includes(item.status)) || membershipCounts.unclassified > 0 || membershipCounts.ambiguous > 0) return "partially_calibrated";
  return "calibrated";
}

function calibrationEvidenceDigest(
  index: Pick<AtlasIndex, "graph" | "scope" | "workspace">,
  profileId: string
): string {
  return sha256(JSON.stringify({
    workspaceInputs: index.workspace.inputs.map((item) => [item.path, item.state, item.contentHash]).sort(),
    entities: [...index.graph.entities].sort((left, right) => compareCodePoints(left.id, right.id)).map((entity) => ({
      id: entity.id, kind: entity.kind, name: entity.name, attributes: entity.attributes
    })),
    edges: [...index.graph.edges].filter((edge) => edge.evidence.some((item) => item.profile === profileId)).sort((left, right) => compareCodePoints(left.id, right.id)).map((edge) => ({
      id: edge.id, source: edge.source, target: edge.target, relation: edge.relation,
      evidence: edge.evidence.filter((item) => item.profile === profileId).map((item) => ({
        kind: item.kind, confidence: item.confidence, extractorId: item.extractorId,
        extractorVersion: item.extractorVersion, profile: item.profile,
        provenance: item.provenance, stale: item.stale, location: item.location
      }))
    })),
    extractors: index.scope.extractors.map((item) => [item.extractorId, item.extractorVersion, item.status]).sort()
  }));
}

export interface CalibrationBuildOptions {
  readonly clock?: () => number;
  readonly goldenPathValidationLimit?: number;
}

export interface CalibrationBuildResult {
  readonly calibrations: readonly WorkspaceCalibration[];
  readonly eligibility: readonly CalibrationEntityEligibility[];
  readonly execution: CalibrationExecutionReceipt;
}

export function calibrationPoliciesCurrent(
  calibration: WorkspaceCalibration,
  generation: SnapshotId
): boolean {
  return calibration.identity.schemaVersion === CALIBRATION_SCHEMA_VERSION &&
    calibration.validationReceipt.generation === generation &&
    calibration.validationReceipt.driftStatus === "current" &&
    ["calibrated", "partially_calibrated"].includes(calibration.lifecycleState) &&
    calibration.policyVersions.capability === CALIBRATION_CAPABILITY_POLICY_VERSION &&
    calibration.policyVersions.modules === CALIBRATION_MODULE_POLICY_VERSION &&
    calibration.policyVersions.eligibility === CALIBRATION_ELIGIBILITY_POLICY_VERSION &&
    calibration.policyVersions.seeds === CALIBRATION_SEED_POLICY_VERSION &&
    calibration.policyVersions.profiles === CALIBRATION_PROFILE_POLICY_VERSION &&
    calibration.policyVersions.completeness === CALIBRATION_COMPLETENESS_POLICY_VERSION &&
    calibration.policyVersions.goldenPaths === CALIBRATION_GOLDEN_PATH_POLICY_VERSION &&
    calibration.policyVersions.drift === CALIBRATION_DRIFT_POLICY_VERSION;
}

/**
 * Reuses already-persisted calibration records for the exact same immutable
 * graph generation. This deliberately avoids recomputing the evidence digest;
 * any identity, component, policy, profile, or freshness mismatch fails closed
 * so the caller can run the normal calibration builder instead.
 */
export function reuseWorkspaceCalibrationsDetailed(
  index: Pick<AtlasIndex, "graph" | "scope" | "completeness" | "workspace">,
  previous: readonly WorkspaceCalibration[],
  options: Pick<CalibrationBuildOptions, "clock"> = {}
): CalibrationBuildResult | undefined {
  const clock = options.clock ?? (() => performance.now());
  const started = clock();
  if (previous.length !== index.scope.profiles.length) return undefined;
  const byProfile = new Map(previous.map((item) => [
    item.identity.profileId,
    item
  ]));
  if (byProfile.size !== previous.length) return undefined;
  const expectedComponents = componentVersions(index.scope);
  const expectedComponentVersions = new Map(expectedComponents.map((item) => [
    `${item.role}\0${item.componentId}`,
    item.componentVersion
  ]));
  const calibrations: WorkspaceCalibration[] = [];
  for (const profileId of index.scope.profiles) {
    const calibration = byProfile.get(profileId);
    if (
      calibration === undefined ||
      !calibrationPoliciesCurrent(calibration, index.graph.snapshotId) ||
      calibration.identity.projectId !== index.scope.projectId ||
      calibration.identity.worktreeId !== index.scope.worktreeId ||
      calibration.validationReceipt.calibrationIdentity.projectId !==
        index.scope.projectId ||
      calibration.validationReceipt.calibrationIdentity.worktreeId !==
        index.scope.worktreeId ||
      calibration.validationReceipt.calibrationIdentity.profileId !==
        profileId ||
      calibration.validationReceipt.revision !== index.scope.revision ||
      calibration.validationReceipt.overlayId !== index.scope.overlayId ||
      calibration.validationReceipt.stagedOverlayId !==
        index.scope.stagedOverlayId ||
      calibration.validationReceipt.unstagedOverlayId !==
        index.scope.unstagedOverlayId ||
      calibration.validationReceipt.componentVersions.length !==
        expectedComponents.length ||
      !calibration.validationReceipt.componentVersions.every((item) =>
        expectedComponentVersions.get(`${item.role}\0${item.componentId}`) ===
          item.componentVersion
      )
    ) {
      return undefined;
    }
    calibrations.push(calibration);
  }

  const phase = (
    name: CalibrationPhaseName,
    version: string,
    counts: Readonly<Record<string, number>>
  ): CalibrationPhaseReceipt => Object.freeze({
    phase: name,
    durationMs: 0,
    state: "reused",
    inputGeneration: index.graph.snapshotId,
    versionDigest: sha256(version),
    counts: Object.freeze({ ...counts }),
    failureStatus: "ok"
  });
  const phases: CalibrationPhaseReceipt[] = [];
  for (const calibration of calibrations) {
    phases.push(
      phase("capability_derivation", CALIBRATION_CAPABILITY_POLICY_VERSION, {
        technologies: calibration.technologies.length,
        capabilities: calibration.capabilities.length
      }),
      phase(
        "module_discovery",
        `${CALIBRATION_MODULE_POLICY_VERSION}|${CALIBRATION_ELIGIBILITY_POLICY_VERSION}`,
        {
          modules: calibration.modules.length,
          eligible: calibration.moduleQuality.moduleEligibleEntities,
          memberships: calibration.memberships.length
        }
      ),
      phase("seed_proposal", CALIBRATION_SEED_POLICY_VERSION, {
        seeds: calibration.seeds.length
      }),
      phase("seed_validation", CALIBRATION_SEED_POLICY_VERSION, {
        valid: calibration.seeds.filter((seed) =>
          seed.validationStatus === "valid"
        ).length
      }),
      phase("profile_recommendation", CALIBRATION_PROFILE_POLICY_VERSION, {
        recommendations: calibration.profileRecommendations.length
      }),
      phase("scoped_completeness", CALIBRATION_COMPLETENESS_POLICY_VERSION, {
        scopes: calibration.scopedCompleteness.length
      }),
      phase(
        "golden_path_proposal_validation",
        CALIBRATION_GOLDEN_PATH_POLICY_VERSION,
        {
          proposed: calibration.goldenPaths.filter((item) =>
            item.validationState === "proposed"
          ).length,
          validated: calibration.goldenPaths.filter((item) =>
            item.validationState === "validated"
          ).length,
          failed: calibration.goldenPaths.filter((item) =>
            item.validationState === "failed"
          ).length
        }
      ),
      phase("drift_evaluation", CALIBRATION_DRIFT_POLICY_VERSION, {
        observed: calibration.validationReceipt.observedDrift.length,
        unresolved: calibration.drift.length
      })
    );
  }
  const totalDurationMs = Math.max(
    0,
    Math.round((clock() - started) * 1_000) / 1_000
  );
  phases.push(Object.freeze({
    ...phase(
      "total",
      `${CALIBRATION_SCHEMA_VERSION}|${CALIBRATION_DRIFT_POLICY_VERSION}`,
      { profiles: calibrations.length }
    ),
    durationMs: totalDurationMs
  }));
  return Object.freeze({
    calibrations: Object.freeze(calibrations),
    eligibility: Object.freeze(calibrations
      .flatMap((calibration) => calibration.eligibility)
      .sort((left, right) => compareCodePoints(
        `${left.profileId}\0${left.entityId}`,
        `${right.profileId}\0${right.entityId}`
      ))),
    execution: Object.freeze({
      mode: "warm",
      phases: Object.freeze(phases),
      totalDurationMs,
      semanticDigest: sha256(JSON.stringify(calibrations
        .map((item) => item.semanticDigest)
        .sort(compareCodePoints))),
      reusedSections: Object.freeze([
        "capabilities",
        "drift",
        "golden_paths",
        "modules",
        "profiles",
        "scoped_completeness",
        "seeds"
      ]),
      recomputedSections: Object.freeze([]),
      skippedSections: Object.freeze([])
    })
  });
}

export function buildWorkspaceCalibrationsDetailed(
  index: Pick<AtlasIndex, "graph" | "scope" | "completeness" | "workspace">,
  previous: readonly WorkspaceCalibration[] = [],
  options: CalibrationBuildOptions = {}
): CalibrationBuildResult {
  const clock = options.clock ?? (() => performance.now());
  const totalStarted = clock();
  const phases: CalibrationPhaseReceipt[] = [];
  const reusedSections = new Set<string>();
  const recomputedSections = new Set<string>();
  const skippedSections = new Set<string>();
  const recordPhase = (
    phase: CalibrationPhaseName,
    state: CalibrationPhaseReceipt["state"],
    generation: SnapshotId,
    version: string,
    started: number,
    counts: Readonly<Record<string, number>>
  ): void => {
    phases.push(Object.freeze({
      phase,
      durationMs: Math.max(0, Math.round((clock() - started) * 1_000) / 1_000),
      state,
      inputGeneration: generation,
      versionDigest: sha256(version),
      counts: Object.freeze({ ...counts }),
      failureStatus: "ok"
    }));
  };
  const calibrations: WorkspaceCalibration[] = [];
  const allEligibility: CalibrationEntityEligibility[] = [];
  for (const profileId of index.scope.profiles) {
    const identity: CalibrationIdentity = Object.freeze({
      projectId: index.scope.projectId,
      worktreeId: index.scope.worktreeId,
      profileId,
      schemaVersion: CALIBRATION_SCHEMA_VERSION
    });
    const prior = previous.find((item) => item.identity.projectId === identity.projectId && item.identity.worktreeId === identity.worktreeId && item.identity.profileId === identity.profileId && item.identity.schemaVersion === identity.schemaVersion);
    const versions = componentVersions(index.scope);
    const priorComponentVersions = new Map((prior?.validationReceipt.componentVersions ?? []).filter((item) => item.role !== "policy").map((item) => [`${item.role}\0${item.componentId}`, item.componentVersion]));
    const componentEvidenceCurrent = prior === undefined || versions.filter((item) => item.role !== "policy").every((item) =>
      priorComponentVersions.get(`${item.role}\0${item.componentId}`) === item.componentVersion
    );
    const evidenceDigest = calibrationEvidenceDigest(index, profileId);
    const sameEvidence = prior?.evidenceDigest === evidenceDigest && componentEvidenceCurrent;
    const samePolicies = prior !== undefined &&
      prior.policyVersions.capability === CALIBRATION_CAPABILITY_POLICY_VERSION &&
      prior.policyVersions.modules === CALIBRATION_MODULE_POLICY_VERSION &&
      prior.policyVersions.eligibility === CALIBRATION_ELIGIBILITY_POLICY_VERSION &&
      prior.policyVersions.seeds === CALIBRATION_SEED_POLICY_VERSION &&
      prior.policyVersions.profiles === CALIBRATION_PROFILE_POLICY_VERSION &&
      prior.policyVersions.completeness === CALIBRATION_COMPLETENESS_POLICY_VERSION &&
      prior.policyVersions.goldenPaths === CALIBRATION_GOLDEN_PATH_POLICY_VERSION &&
      prior.policyVersions.drift === CALIBRATION_DRIFT_POLICY_VERSION;

    const capabilityStarted = clock();
    const technologies = sameEvidence && samePolicies && prior !== undefined
      ? prior.technologies
      : detectRepositoryTechnologies(index);
    const capabilities = sameEvidence && prior !== undefined && prior.policyVersions.capability === CALIBRATION_CAPABILITY_POLICY_VERSION
      ? prior.capabilities
      : buildCapabilityMatrix(index, technologies, profileId);
    const capabilityState = capabilities === prior?.capabilities ? "reused" as const : "recomputed" as const;
    (capabilityState === "reused" ? reusedSections : recomputedSections).add("capabilities");
    recordPhase("capability_derivation", capabilityState, index.graph.snapshotId, CALIBRATION_CAPABILITY_POLICY_VERSION, capabilityStarted, { technologies: technologies.length, capabilities: capabilities.length });

    const moduleStarted = clock();
    const canReuseModules = sameEvidence && prior !== undefined &&
      prior.policyVersions.modules === CALIBRATION_MODULE_POLICY_VERSION &&
      prior.policyVersions.eligibility === CALIBRATION_ELIGIBILITY_POLICY_VERSION;
    const discovery = canReuseModules ? undefined : discoverCalibrationModules(index.graph, index.workspace, profileId);
    const modulesBase = discovery?.modules ?? prior?.modules ?? [];
    const memberships = discovery?.memberships ?? prior?.memberships ?? [];
    const derivationMemberships = discovery?.allMemberships ?? memberships;
    const membershipEvidence = discovery?.membershipEvidence ?? prior?.membershipEvidence ?? [];
    const membershipCounts = discovery?.membershipCounts ?? prior?.membershipCounts ?? {
      core: 0, shared: 0, cross_module: 0, ambiguous: 0, unclassified: 0,
      legacy_archive: 0, technical_internal: 0, generated: 0, test_only: 0,
      non_module_eligible: 0
    };
    const requiresEligibilityPersistence = discovery !== undefined || prior?.validationReceipt.generation !== index.graph.snapshotId;
    const completeEligibility = discovery?.eligibility ?? (requiresEligibilityPersistence
      ? classifyModuleEligibility(index.graph, profileId)
      : prior?.eligibility ?? []);
    if (requiresEligibilityPersistence) {
      for (const decision of completeEligibility) allEligibility.push(decision);
    }
    const eligibility = completeEligibility.slice(0, CALIBRATION_LIMITS.eligibilityProjection);
    const eligibilityCounts = discovery?.eligibilityCounts ?? prior?.eligibilityCounts ?? {
      module_anchor: 0, module_member: 0, shared_platform: 0, technical_internal: 0,
      generated: 0, test_only: 0, archive_legacy: 0, non_module_eligible: 0
    };
    const moduleQuality = discovery?.moduleQuality ?? prior?.moduleQuality ?? {
      moduleEligibleEntities: 0, classifiedEligibleEntities: 0,
      unclassifiedEligibleEntities: 0, ambiguousEligibleEntities: 0,
      moduleEligibleAnchors: 0, classifiedEligibleAnchors: 0,
      unclassifiedEligibleAnchors: 0, ambiguousEligibleAnchors: 0,
      nonEligibleEntities: index.graph.entities.length, sharedPlatformEntities: 0,
      crossModuleEntities: 0, routeOnlyCandidates: 0, multiLayerCandidates: 0,
      evidenceCategoryCoverage: 0
    };
    const moduleState = canReuseModules ? "reused" as const : "recomputed" as const;
    (moduleState === "reused" ? reusedSections : recomputedSections).add("modules");
    recordPhase("module_discovery", moduleState, index.graph.snapshotId, `${CALIBRATION_MODULE_POLICY_VERSION}|${CALIBRATION_ELIGIBILITY_POLICY_VERSION}`, moduleStarted, { modules: modulesBase.length, eligible: moduleQuality.moduleEligibleEntities, memberships: memberships.length });

    const seedProposalStarted = clock();
    const canReuseSeeds = canReuseModules && prior !== undefined && prior.policyVersions.seeds === CALIBRATION_SEED_POLICY_VERSION;
    const seeds = canReuseSeeds
      ? prior.seeds
      : proposeCanonicalSeeds(index.graph, modulesBase, discovery ?? discoverCalibrationModules(index.graph, index.workspace, profileId), profileId, index.scope.revision);
    (canReuseSeeds ? reusedSections : recomputedSections).add("seeds");
    recordPhase("seed_proposal", canReuseSeeds ? "reused" : "recomputed", index.graph.snapshotId, CALIBRATION_SEED_POLICY_VERSION, seedProposalStarted, { seeds: seeds.length });
    const seedValidationStarted = clock();
    const validatedSeeds = canReuseSeeds ? seeds : Object.freeze(seeds.map((seed) => validateCalibrationSeed(index.graph, seed)));
    recordPhase("seed_validation", canReuseSeeds ? "reused" : "recomputed", index.graph.snapshotId, CALIBRATION_SEED_POLICY_VERSION, seedValidationStarted, { valid: validatedSeeds.filter((seed) => seed.validationStatus === "valid").length });
    const seedCount = new Map<string, number>();
    for (const seed of validatedSeeds) seedCount.set(seed.moduleId, (seedCount.get(seed.moduleId) ?? 0) + 1);
    const modules = modulesBase.map((module) => Object.freeze({ ...module, seedCount: seedCount.get(module.moduleId) ?? 0 }));

    const profileStarted = clock();
    const canReuseProfiles = sameEvidence && prior !== undefined && prior.policyVersions.profiles === CALIBRATION_PROFILE_POLICY_VERSION;
    const recommendations = canReuseProfiles ? prior.profileRecommendations : recommendCalibrationProfiles(index, technologies);
    (canReuseProfiles ? reusedSections : recomputedSections).add("profiles");
    recordPhase("profile_recommendation", canReuseProfiles ? "reused" : "recomputed", index.graph.snapshotId, CALIBRATION_PROFILE_POLICY_VERSION, profileStarted, { recommendations: recommendations.length });

    const completenessStarted = clock();
    const canReuseCompleteness = canReuseModules && sameEvidence && prior !== undefined && prior.policyVersions.completeness === CALIBRATION_COMPLETENESS_POLICY_VERSION;
    const scopedCompleteness = canReuseCompleteness ? prior.scopedCompleteness : projectScopedCompleteness(index, modules, derivationMemberships, capabilities, profileId);
    (canReuseCompleteness ? reusedSections : recomputedSections).add("scoped_completeness");
    recordPhase("scoped_completeness", canReuseCompleteness ? "reused" : "recomputed", index.graph.snapshotId, CALIBRATION_COMPLETENESS_POLICY_VERSION, completenessStarted, { scopes: scopedCompleteness.length });

    const testMappings = canReuseModules && sameEvidence && prior !== undefined
      ? prior.testMappings
      : buildTestMappings(index.graph, derivationMemberships, profileId);
    const pathStarted = clock();
    const canReusePaths = canReuseModules && sameEvidence && prior !== undefined && prior.policyVersions.goldenPaths === CALIBRATION_GOLDEN_PATH_POLICY_VERSION;
    const goldenPaths = canReusePaths
      ? prior.goldenPaths
      : validateGoldenPaths(index, proposeGoldenPaths(identity, index.graph, modules, derivationMemberships), options.goldenPathValidationLimit ?? 8);
    (canReusePaths ? reusedSections : recomputedSections).add("golden_paths");
    recordPhase("golden_path_proposal_validation", canReusePaths ? "reused" : "recomputed", index.graph.snapshotId, CALIBRATION_GOLDEN_PATH_POLICY_VERSION, pathStarted, { proposed: goldenPaths.filter((item) => item.validationState === "proposed").length, validated: goldenPaths.filter((item) => item.validationState === "validated").length, failed: goldenPaths.filter((item) => item.validationState === "failed").length });

    const driftStarted = clock();
    const observedDrift = detectCalibrationDrift(prior, {
      identity, graph: index.graph, modules, memberships,
      seeds: validatedSeeds, profileRecommendations: recommendations, testMappings, goldenPaths,
      componentVersions: versions
    });
    const drift: readonly CalibrationDriftObservation[] = Object.freeze([]);
    recomputedSections.add("drift");
    recordPhase("drift_evaluation", "recomputed", index.graph.snapshotId, CALIBRATION_DRIFT_POLICY_VERSION, driftStarted, { observed: observedDrift.length, unresolved: drift.length });
    const lifecycleState = lifecycleFor(capabilities, membershipCounts, drift, index.graph.entities.length);
    const generatedAtSequence = Date.parse(index.scope.generatedAt) * 1_000 +
      Number.parseInt(index.graph.snapshotId.slice(-3), 16);
    const validationSequence = Math.max(
      (prior?.validationReceipt.validationSequence ?? 0) + 1,
      Number.isSafeInteger(generatedAtSequence) && generatedAtSequence > 0
        ? generatedAtSequence
        : 1
    );
    const evidenceIds = sortedUnique([
      ...technologies.flatMap((item) => item.evidence.map((evidence) => evidence.evidenceId)),
      ...capabilities.flatMap((item) => item.evidence.map((evidence) => evidence.evidenceId)),
      ...membershipEvidence.map((item) => item.evidenceId),
      ...validatedSeeds.flatMap((item) => item.evidenceIds)
    ]).slice(0, 2_048);
    const driftStatus = drift.some((item) => item.area === "schema")
      ? "incompatible" as const
      : drift.length > 0
        ? "selectively_stale" as const
        : "current" as const;
    const receipt = Object.freeze({
      receiptId: stableId("calibration-receipt", `${identity.projectId}|${identity.worktreeId}|${identity.profileId}|${identity.schemaVersion}|${index.graph.snapshotId}|${validationSequence}`),
      calibrationIdentity: identity,
      validationSequence,
      validatedAt: index.scope.generatedAt,
      generation: index.graph.snapshotId,
      revision: index.scope.revision,
      overlayId: index.scope.overlayId,
      stagedOverlayId: index.scope.stagedOverlayId,
      unstagedOverlayId: index.scope.unstagedOverlayId,
      componentVersions: versions,
      driftStatus,
      evidenceIds: Object.freeze(evidenceIds.slice(0, CALIBRATION_LIMITS.receiptEvidence)),
      observedDrift,
      recalibratedAreas: Object.freeze(sortedUnique(observedDrift.map((item) => item.area)) as readonly CalibrationDriftObservation["area"][])
    });
    const withoutDigest: Omit<WorkspaceCalibration, "semanticDigest" | "validationReceipt"> = {
      identity,
      lifecycleState,
      policyVersions: Object.freeze({
        capability: CALIBRATION_CAPABILITY_POLICY_VERSION,
        modules: CALIBRATION_MODULE_POLICY_VERSION,
        eligibility: CALIBRATION_ELIGIBILITY_POLICY_VERSION,
        seeds: CALIBRATION_SEED_POLICY_VERSION,
        profiles: CALIBRATION_PROFILE_POLICY_VERSION,
        completeness: CALIBRATION_COMPLETENESS_POLICY_VERSION,
        goldenPaths: CALIBRATION_GOLDEN_PATH_POLICY_VERSION,
        drift: CALIBRATION_DRIFT_POLICY_VERSION
      }),
      technologies,
      capabilities,
      modules: Object.freeze(modules),
      membershipEvidence,
      memberships,
      eligibility: Object.freeze(eligibility),
      eligibilityCounts: Object.freeze(eligibilityCounts),
      moduleQuality: Object.freeze(moduleQuality),
      membershipCounts,
      seeds: validatedSeeds,
      profileRecommendations: recommendations,
      scopedCompleteness,
      goldenPaths,
      testMappings,
      drift,
      evidenceDigest,
      truncated: (discovery?.truncated ?? prior?.truncated ?? false) || validatedSeeds.length >= CALIBRATION_LIMITS.seeds || goldenPaths.length >= CALIBRATION_LIMITS.goldenPaths || completeEligibility.length > CALIBRATION_LIMITS.eligibilityProjection
    };
    const provisional = Object.freeze({
      ...withoutDigest,
      validationReceipt: receipt,
      semanticDigest: ""
    });
    const digests = createCalibrationSemanticDigests(provisional);
    calibrations.push(Object.freeze({ ...provisional, ...digests }));
  }
  const totalDurationMs = Math.max(0, Math.round((clock() - totalStarted) * 1_000) / 1_000);
  const combinedDigest = sha256(JSON.stringify(calibrations.map((item) => item.semanticDigest).sort(compareCodePoints)));
  phases.push(Object.freeze({
    phase: "total", durationMs: totalDurationMs,
    state: previous.length === 0 ? "recomputed" : recomputedSections.size === 1 && recomputedSections.has("drift") ? "reused" : "recomputed",
    inputGeneration: index.graph.snapshotId,
    versionDigest: sha256(`${CALIBRATION_SCHEMA_VERSION}|${CALIBRATION_DRIFT_POLICY_VERSION}`),
    counts: Object.freeze({ profiles: calibrations.length }), failureStatus: "ok"
  }));
  const mode: CalibrationExecutionReceipt["mode"] = previous.length === 0 ? "cold" : recomputedSections.size === 1 && recomputedSections.has("drift") ? "warm" : "selective";
  return Object.freeze({
    calibrations: Object.freeze(calibrations),
    eligibility: Object.freeze(allEligibility.sort((left, right) => compareCodePoints(`${left.profileId}\0${left.entityId}`, `${right.profileId}\0${right.entityId}`))),
    execution: Object.freeze({
      mode,
      phases: Object.freeze(phases),
      totalDurationMs,
      semanticDigest: combinedDigest,
      reusedSections: sortedUnique([...reusedSections]),
      recomputedSections: sortedUnique([...recomputedSections]),
      skippedSections: sortedUnique([...skippedSections])
    })
  });
}

export function buildWorkspaceCalibrations(
  index: Pick<AtlasIndex, "graph" | "scope" | "completeness" | "workspace">,
  previous: readonly WorkspaceCalibration[] = [],
  options: CalibrationBuildOptions = {}
): readonly WorkspaceCalibration[] {
  return buildWorkspaceCalibrationsDetailed(index, previous, options).calibrations;
}

export function calibrationStatusSummary(
  calibrations: readonly WorkspaceCalibration[],
  execution?: CalibrationExecutionReceipt
): CalibrationStatusSummary {
  return Object.freeze({
    schemaVersion: CALIBRATION_STATUS_SCHEMA_VERSION,
    semanticSchemaVersion: CALIBRATION_SCHEMA_VERSION,
    profiles: Object.freeze([...calibrations].sort((left, right) => compareCodePoints(left.identity.profileId, right.identity.profileId)).map((calibration) => {
      const capabilities: Record<CalibrationCapabilityStatus, number> = {
        supported: 0, partial: 0, unsupported: 0, failed: 0,
        not_applicable: 0, not_checked: 0
      };
      for (const item of calibration.capabilities) capabilities[item.status] += 1;
      const pathCounts = {
        proposed: calibration.goldenPaths.filter((item) => item.validationState === "proposed").length,
        validated: calibration.goldenPaths.filter((item) => item.validationState === "validated").length,
        failed: calibration.goldenPaths.filter((item) => item.validationState === "failed").length
      };
      const completeness = { complete: 0, incomplete: 0, not_checked: 0 };
      for (const item of calibration.scopedCompleteness) completeness[item.state] += 1;
      const availableGenerations = sortedUnique([
        calibration.validationReceipt.generation,
        ...calibration.profileRecommendations.flatMap((item) =>
          item.generationAvailability.generation === undefined ? [] : [item.generationAvailability.generation]
        )
      ]);
      return Object.freeze({
        profileId: calibration.identity.profileId,
        lifecycleState: calibration.lifecycleState,
        generation: calibration.validationReceipt.generation,
        validationSequence: calibration.validationReceipt.validationSequence,
        driftStatus: calibration.validationReceipt.driftStatus,
        technologies: calibration.technologies.length,
        capabilities: Object.freeze(capabilities),
        modules: calibration.modules.length,
        seeds: calibration.seeds.length,
        recommendedProfiles: Object.freeze(calibration.profileRecommendations.map((item) => item.profileId)),
        unclassifiedEntities: calibration.membershipCounts.unclassified,
        ambiguousEntities: calibration.membershipCounts.ambiguous,
        sharedEntities: calibration.membershipCounts.shared,
        crossModuleEntities: calibration.membershipCounts.cross_module,
        truncated: calibration.truncated,
        moduleQuality: calibration.moduleQuality,
        proposedPaths: pathCounts.proposed,
        validatedPaths: pathCounts.validated,
        failedPaths: pathCounts.failed,
        availableGenerations: Object.freeze(availableGenerations),
        scopedCompleteness: Object.freeze(completeness),
        semanticDigest: calibration.semanticDigest,
        recordBytes: calibrationSemanticRecordBytes(calibration),
        ...(execution === undefined ? {} : {
          reuse: Object.freeze({
            mode: execution.mode,
            reusedSections: execution.reusedSections.length,
            recomputedSections: execution.recomputedSections.length,
            skippedSections: execution.skippedSections.length
          })
        })
      });
    }))
  });
}
