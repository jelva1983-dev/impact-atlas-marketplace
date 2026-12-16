import { recordSite } from "./relation-sites.js";
import type {
  AnalysisProfile,
  DependencyEdge,
  Evidence,
  GraphEntity,
  ProjectGraph,
  RelationDiagnosticFacets,
  RelationDiagnosticPrimaryReason
} from "../domain/index.js";
import {
  externalPackageName,
  type CallFact,
  type DeclarationFact,
  type ExportFact,
  type ImportFact,
  type TypeScriptFileFacts
} from "../extraction/typescript-extractor.js";
import {
  createTypeScriptProjectResolver,
  isJsonModulePath,
  type TypeScriptProjectResolver
} from "../extraction/typescript-project-resolver.js";
import { readBoundedWorkspaceUtf8 } from "../workspace/bounded-workspace-file.js";
import { createTypeScriptProjectCallResolver } from "../extraction/typescript-project-call-resolver.js";
import { declarationPackages } from "../extraction/typescript-declaration-catalog.js";
import { EXTERNAL_MEMBER_REFERENCE, MEMBER_CALL_REFERENCE } from "../domain/evidence.js";
import { createTypeScriptModuleSideEffects } from "../extraction/typescript-module-side-effects.js";
import { builtinVitestMatchers, knownPackageExports } from "../extraction/typescript-package-contracts.js";
import { createWasmGraphContributor } from "./typescript-wasm-graph.js";
import {
  GraphEntityConflictError,
  InMemoryGraphBuilder,
  type AddEdgeInput
} from "../graph/in-memory-graph.js";
import type { GitWorkspaceSnapshot, WorkspaceInput } from "../workspace/git-workspace.js";
import { externalKey, fileKey, moduleKey, sourceInvocationKey, symbolKey } from "./graph-keys.js";
import { selectAnalysisGraphBuilder } from "./project-graph-assembler.js";
import {
  matchingImportProfiles,
  typescriptGraphEvidence
} from "./typescript-graph-evidence.js";
import {
  addTestedImport,
  addTypeScriptTestEntity,
  configuredTestPaths,
  createJestGlobalMatcher,
  SOURCE_FILE_READ_TEST_CONDITION
} from "./typescript-test-contributor.js";
import type {
  RelationDiagnosticAccumulator
} from "./relation-diagnostic-accumulator.js";

export interface TypeScriptGraphBuildResult {
  readonly graph: ProjectGraph;
  readonly unknownRelations: number;
  readonly recoveredUnsupportedCalls: ReadonlyMap<string, number>;
  readonly nonSqlDispatchSites: ReadonlySet<string>;
  readonly jsonModulePaths: readonly string[];
}

export interface TypeScriptGraphBuildOptions {
  readonly analysisContextId?: string;
  readonly builder?: InMemoryGraphBuilder;
  readonly additionalSnapshotKeys?: readonly string[];
  readonly relationDiagnostics?: RelationDiagnosticAccumulator;
  readonly sqlDispatchCandidates?: ReadonlySet<string>;
}

interface BuildContext {
  readonly jsonKeys: ReadonlyMap<string, ReadonlySet<string>>;
  readonly builder: InMemoryGraphBuilder;
  readonly workspace: GitWorkspaceSnapshot;
  readonly profiles: readonly AnalysisProfile[];
  readonly inputByPath: ReadonlyMap<string, WorkspaceInput>;
  readonly moduleResolver: TypeScriptProjectResolver;
  readonly affectedByModuleSideEffects: (changed: readonly string[]) => Set<string>;
  readonly isInStaticCycle: (path: string) => boolean;
  readonly unsafeResourceReaders: ReadonlySet<string>;
  readonly unsafeWasmReaders: ReadonlySet<string>;
  readonly unsafeWasmUrlReaders: ReadonlySet<string>;
  readonly fileEntities: Map<string, GraphEntity>;
  readonly moduleEntities: Map<string, GraphEntity>;
  readonly testEntities: Map<string, GraphEntity>;
  readonly symbolEntities: Map<string, GraphEntity>;
  readonly symbolDeclarations: Map<string, readonly DeclarationFact[]>;
  readonly classMembers: Map<string, GraphEntity>;
  readonly objectMembers: Map<string, GraphEntity>;
  readonly exportMaps: Map<string, Map<string, GraphEntity>>;
  readonly commonJsExports: Map<string, Map<string, GraphEntity>>;
  readonly commonJsEsmNames: Map<string, Map<string, GraphEntity>>;
  readonly commonJsValues: Map<string, GraphEntity>;
  readonly nodeGuardedCommonJs: Set<string>;
  readonly commonJsWrites: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;
  readonly commonJsParentEffects: ReadonlySet<string>;
  readonly typeExportMaps: Map<string, Map<string, GraphEntity>>;
  readonly ambiguousValueExports: Map<string, Set<string>>;
  readonly ambiguousTypeExports: Map<string, Set<string>>;
  readonly ambiguousImportBindings: Map<string, Set<string>>;
  readonly relationDiagnostics?: RelationDiagnosticAccumulator;
}

const TYPESCRIPT_GRAPH_BUILDER_PRODUCER_VERSION = "4";

function classMemberKey(filePath: string, owner: string, name: string, isStatic: boolean): string {
  return `${filePath}\u0000${owner}\u0000${isStatic ? "static" : "instance"}\u0000${name}`;
}

function objectMemberKey(filePath: string, owner: string, name: string): string {
  return `${filePath}\u0000${owner}\u0000${name}`;
}

function commonJsMemberCanChange(context: BuildContext, provider: string, consumer: string, name?: string): boolean {
  if (context.commonJsParentEffects.has(provider)) return true;
  const properties = context.commonJsWrites.get(provider);
  return properties?.get("*")?.has(consumer) === true ||
    (name !== undefined && properties?.get(name)?.has(consumer) === true);
}

function commonJsMutationScope(
  facts: readonly TypeScriptFileFacts[], inputs: ReadonlyMap<string, WorkspaceInput>, modules: TypeScriptProjectResolver,
  affected: (changed: readonly string[]) => Set<string>
): ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>> {
  const written = new Map<string, Map<string, Set<string>>>();
  for (const file of facts) {
    const input = inputs.get(file.path);
    if (!input) continue;
    for (const write of file.commonJsWrites ?? []) {
      const provider = modules.resolve(write.moduleSpecifier, input, true, write.requireBase)?.workspacePath;
      if (!provider) continue;
      let properties = written.get(provider);
      if (!properties) written.set(provider, properties = new Map());
      let paths = properties.get(write.member);
      if (!paths) properties.set(write.member, paths = new Set());
      paths.add(file.path);
    }
  }
  return new Map([...written].map(([provider, members]) => [provider,
    new Map([...members].map(([name, files]) => [name, affected([...files])]))]));
}

function hasAmbiguousNamespaceMember(context: BuildContext, root: GraphEntity | undefined, call: CallFact): boolean {
  const ambiguity = call.typeReference ? context.ambiguousTypeExports : context.ambiguousValueExports;
  if (ambiguity.size === 0) return false;
  const exports = call.typeReference ? context.typeExportMaps : context.exportMaps;
  let namespace = root;
  for (const name of call.memberPath ?? []) {
    if (namespace?.kind !== "module" || typeof namespace.attributes.path !== "string") return false;
    const file = namespace.attributes.path;
    if (ambiguity.get(file)?.has(name)) return true;
    namespace = exports.get(file)?.get(name);
  }
  return false;
}

const TYPESCRIPT_DIAGNOSTIC_BASE_FACETS = Object.freeze({
  originClass: "workspace_input",
  languageFileFamily: "typescript_javascript",
  supportedBoundaryClass: "declared_supported",
  completenessImpact: "blocks_complete",
  boundsState: "within_bounds"
} as const);

function recordUnknownRelation(
  context: BuildContext,
  primaryReason: RelationDiagnosticPrimaryReason,
  facets: Pick<
    RelationDiagnosticFacets,
    "referenceFamily" | "resolutionOutcome" | "safeLocationClass"
  >,
  location?: CallFact["location"], callerId?: string, block?: string, candidates?: readonly string[]
): void {
  recordSite(context.builder, "typescript_graph_builder", primaryReason, location, callerId, block, candidates);
  context.relationDiagnostics?.admit({
    producerId: "typescript_graph_builder",
    producerVersion: TYPESCRIPT_GRAPH_BUILDER_PRODUCER_VERSION,
    primaryReasons: [primaryReason],
    facets: { ...TYPESCRIPT_DIAGNOSTIC_BASE_FACETS, ...facets },
    exemplarSafe: true
  });
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function declarationKey(declaration: DeclarationFact): string {
  const location = declaration.location;
  return JSON.stringify({
    declarationKind: declaration.declarationKind,
    exportedNames: [...declaration.exportedNames].sort(compareCodePoints),
    location: {
      path: location.path,
      startLine: location.startLine,
      startColumn: location.startColumn,
      endLine: location.endLine ?? null,
      endColumn: location.endColumn ?? null
    },
    name: declaration.name,
    symbolIdentity: declaration.symbolIdentity
  });
}

function groupedDeclarations(
  declarations: readonly DeclarationFact[]
): readonly (readonly DeclarationFact[])[] {
  const groups = new Map<string, DeclarationFact[]>();
  for (const declaration of declarations) {
    const group = groups.get(declaration.symbolIdentity) ?? [];
    group.push(declaration);
    groups.set(declaration.symbolIdentity, group);
  }
  return [...groups.values()]
    .map((group) => group.sort((left, right) =>
      compareCodePoints(declarationKey(left), declarationKey(right))))
    .sort((left, right) => compareCodePoints(
      declarationKey(left[0]!),
      declarationKey(right[0]!)
    ));
}

function evidenceFor(
  context: BuildContext,
  profiles: readonly AnalysisProfile[],
  location: Evidence["location"],
  options: {
    readonly confidence?: Evidence["confidence"];
    readonly detail?: string;
    readonly kind?: Evidence["kind"];
  } = {}
): readonly Evidence[] {
  return typescriptGraphEvidence(
    context.workspace,
    profiles,
    location,
    options
  );
}

function addStructure(
  context: BuildContext,
  inputs: readonly WorkspaceInput[],
  facts: readonly TypeScriptFileFacts[]
): number {
  const projectId = context.workspace.identity.projectId;
  let unknownRelations = 0;
  const testPaths = configuredTestPaths(context.workspace);

  for (const input of inputs) {
    const language = isJsonModulePath(input.path) ? "json" : "typescript-javascript";
    const file = context.builder.addEntity({
      key: fileKey(projectId, input.path),
      kind: "file",
      name: input.path,
      attributes: {
        path: input.path,
        inputKind: input.kind,
        contentHash: input.contentHash,
        language
      }
    });
    const module = context.builder.addEntity({
      key: moduleKey(projectId, input.path),
      kind: "module",
      name: input.path,
      attributes: { path: input.path, language }
    });
    context.fileEntities.set(input.path, file);
    context.moduleEntities.set(input.path, module);
    if (language === "json") context.exportMaps.set(input.path, new Map([["default", module]]));
    context.builder.addEdge({
      source: file.id,
      target: module.id,
      relation: "contains",
      evidence: evidenceFor(context, context.profiles, undefined)
    });
    const test = addTypeScriptTestEntity(
      context.builder,
      projectId,
      input,
      file,
      evidenceFor(context, context.profiles, undefined),
      testPaths.has(input.path)
    );
    if (test !== undefined) {
      context.testEntities.set(input.path, test);
    }
  }

  for (const fileFacts of facts) {
    const file = context.fileEntities.get(fileFacts.path);
    const module = context.moduleEntities.get(fileFacts.path);
    if (file === undefined || module === undefined) {
      continue;
    }
    const fileExports = new Map<string, GraphEntity>();
    context.exportMaps.set(fileFacts.path, fileExports);

    for (const declarations of groupedDeclarations(fileFacts.declarations)) {
      const declaration = declarations[0]!;
      if (declarations.some((item) => item.name !== declaration.name)) {
        throw new TypeError("A TypeScript symbol identity contains different names.");
      }
      const kindSet = new Set<DeclarationFact["declarationKind"]>();
      const exportedNameSet = new Set<string>();
      for (const item of declarations) {
        kindSet.add(item.declarationKind);
        for (const exportedName of item.exportedNames) {
          exportedNameSet.add(exportedName);
        }
      }
      const kinds = [...kindSet].sort(compareCodePoints);
      const exportedNames = [...exportedNameSet].sort(compareCodePoints);
      const graphSymbolKey = symbolKey(
        projectId,
        fileFacts.path,
        declaration.name
      );
      const existing = context.symbolEntities.get(
        `${fileFacts.path}#${declaration.name}`
      );
      if (existing !== undefined) {
        const priorDeclarations = context.symbolDeclarations.get(
          `${fileFacts.path}#${declaration.name}`
        ) ?? [];
        throw new GraphEntityConflictError(existing.id, [
          ...priorDeclarations,
          ...declarations
        ].map(
          (item) => ({
            declarationKind: item.declarationKind,
            location: item.location
          })
        ));
      }
      const symbol = context.builder.addEntity({
        key: graphSymbolKey,
        kind: "symbol",
        name: declaration.name,
        attributes: {
          path: fileFacts.path,
          declarationKind: kinds[0]!,
          ...(declarations.some(item => item.functionValue || item.declarationKind === "function" || item.declarationKind === "method")
            ? {startLine: declaration.location.startLine, startColumn: declaration.location.startColumn} : {}),
          ...(declarations.some(item => item.functionValue) ? {functionValue: true} : {}),
          declarationKinds: JSON.stringify(kinds),
          exported: exportedNames.length > 0,
          exportedNames: JSON.stringify(exportedNames),
          ...(declaration.objectMember?.typeOnly ? { typeMember: true } :
            declaration.objectMember === undefined ? {} : { objectLiteralMember: true }),
          ...(declaration.objectMember?.referenceOnly ? { objectLiteralReferenceOnly: true } : {}),
          ...(declaration.objectMember?.constructorAssignment ? { constructorDataMember: true } : {}),
          ...(declarations.some(item => item.nonCallable) &&
            declarations.every(item => item.nonCallable || ["interface", "type_alias"].includes(item.declarationKind))
            ? { nonCallable: true } : {}),
          ...(declaration.classMember?.inferredField ? { inferredClassField: true } : {})
        }
      });
      context.symbolEntities.set(
        `${fileFacts.path}#${declaration.name}`,
        symbol
      );
      context.symbolDeclarations.set(
        `${fileFacts.path}#${declaration.name}`,
        declarations
      );
      const classMember = declaration.classMember;
      if (classMember !== undefined && !classMember.computedSymbol) {
        context.classMembers.set(classMemberKey(
          fileFacts.path, classMember.owner, classMember.name, classMember.isStatic
        ), symbol);
      }
      if (declaration.objectMember !== undefined && !declaration.objectMember.classLiteral &&
          !declaration.objectMember.typeOnly) {
        context.objectMembers.set(objectMemberKey(
          fileFacts.path, declaration.objectMember.owner, declaration.objectMember.name
        ), symbol);
      }
      const declarationEvidence = declarations.flatMap((item) => evidenceFor(
        context,
        context.profiles,
        item.location
      ));
      for (const parent of [file, module]) {
        context.builder.addEdge({
          source: parent.id,
          target: symbol.id,
          relation: "contains",
          evidence: declarationEvidence
        });
      }
      for (const exportedName of exportedNames) {
        fileExports.set(exportedName, symbol);
        const exportEvidence: Evidence[] = [];
        for (const item of declarations) {
          if (!item.exportedNames.includes(exportedName)) continue;
          exportEvidence.push(...evidenceFor(
            context,
            context.profiles,
            item.location,
            { detail: `Exported as ${exportedName}.` }
          ));
        }
        context.builder.addEdge({
          source: symbol.id,
          target: module.id,
          relation: "exports",
          evidence: exportEvidence
        });
      }
    }

    for (const declaration of fileFacts.declarations) {
      const parentName = declaration.enumOwner ?? declaration.classMember?.owner ??
        (declaration.objectMember?.nested ? declaration.objectMember.owner : undefined);
      if (parentName === undefined) continue;
      const member = context.symbolEntities.get(`${fileFacts.path}#${declaration.name}`);
      const owner = context.symbolEntities.get(`${fileFacts.path}#${parentName}`);
      if (member === undefined || owner === undefined) continue;
      context.builder.addEdge({
        source: member.id, target: owner.id, relation: "references",
        evidence: evidenceFor(context, context.profiles, declaration.location)
      });
    }

    for (const exportFact of fileFacts.exports) {
      if (exportFact.moduleSpecifier !== undefined) {
        continue;
      }
      const local = context.symbolEntities.get(
        `${fileFacts.path}#${exportFact.localName}`
      );
      if (local === undefined) {
        recordUnknownRelation(context, "TS_LOCAL_EXPORT_SYMBOL_ABSENT", {
          referenceFamily: "export",
          resolutionOutcome: "symbol_absent",
          safeLocationClass: "export_site"
        }, exportFact.location);
        unknownRelations += 1;
        continue;
      }
      if (exportFact.commonJs === "module-value") {
        context.commonJsValues.set(fileFacts.path, local);
      } else if (exportFact.commonJs === "property") {
        let properties = context.commonJsExports.get(fileFacts.path);
        if (!properties) context.commonJsExports.set(fileFacts.path, properties = new Map());
        properties.set(exportFact.exportedName, local);
        if (exportFact.commonJsEsmName) {
          let names = context.commonJsEsmNames.get(fileFacts.path);
          if (!names) context.commonJsEsmNames.set(fileFacts.path, names = new Map());
          names.set(exportFact.exportedName, local);
          fileExports.set(exportFact.exportedName, local);
        }
      } else {
        fileExports.set(exportFact.exportedName, local);
      }
      context.builder.addEdge({
        source: local.id,
        target: module.id,
        relation: "exports",
        ...(exportFact.commonJs === undefined ? {} : {condition: exportFact.commonJsNodeGuard ? "commonjs && node" : "commonjs"}),
        evidence: evidenceFor(
          context,
          exportFact.commonJsNodeGuard ? context.profiles.filter(profile => profile.target === "node") : context.profiles,
          exportFact.location,
          { detail: exportFact.commonJsInitialObject ? "The initial CommonJS module value owns the named exports."
            : exportFact.commonJs === "module-value" ? "Assigned to the CommonJS module value."
            : `Exported as ${exportFact.exportedName}.` }
        )
      });
    }
  }
  return unknownRelations;
}

interface ReExport {
  readonly from: string;
  readonly to?: string;
  readonly externalExport?: GraphEntity;
  readonly namespaceTarget?: GraphEntity;
  readonly externalStar?: ReadonlyMap<string, { readonly target: GraphEntity; readonly typeOnly: boolean }>;
  readonly fact: ExportFact;
}

type ExportCandidates = Map<string, Map<string, GraphEntity>>;

function externalExportProfiles(profiles: readonly AnalysisProfile[], specifier: string): readonly AnalysisProfile[] {
  return specifier.startsWith("node:") ? profiles.filter(({ target }) => target === "node") : profiles;
}

function isStarReExport(fact: ExportFact): boolean {
  return fact.localName === "*" && fact.exportedName === "*";
}

function reExportCandidates(
  reExport: ReExport,
  exports: ReadonlyMap<string, ExportCandidates>,
  includeTypeOnly: boolean
): ExportCandidates {
  const direct = reExport.externalExport ?? reExport.namespaceTarget;
  if (direct !== undefined) {
    const target = direct;
    return new Map([[reExport.fact.exportedName, new Map([[target.id, target]])]]);
  }
  if (reExport.externalStar !== undefined) {
    return new Map([...reExport.externalStar].flatMap(([name, { target, typeOnly }]) =>
      includeTypeOnly || !typeOnly ? [[name, new Map([[target.id, target]])]] : []));
  }
  const target = reExport.to === undefined ? undefined : exports.get(reExport.to);
  if (target === undefined) return new Map();
  if (isStarReExport(reExport.fact)) {
    return new Map([...target].filter(([name]) => name !== "default"));
  }
  const matches = target.get(reExport.fact.localName);
  return matches === undefined
    ? new Map()
    : new Map([[reExport.fact.exportedName, matches]]);
}

function collectReExportCandidates(
  direct: ReadonlyMap<string, ReadonlyMap<string, GraphEntity>>,
  reExports: readonly ReExport[],
  includeTypeOnly: boolean,
) {
  const candidates = new Map<string, ExportCandidates>();
  const explicit = new Map<string, Set<string>>();
  for (const [file, exports] of direct) {
    const available = [...exports].filter(([, entity]) => includeTypeOnly || !isTypeDeclaration(entity));
    candidates.set(file, new Map(available.map(([name, target]) => [name, new Map([[target.id, target]])])));
    explicit.set(file, new Set(available.map(([name]) => name)));
  }
  const dependents = new Map<string, Set<ReExport>>();
  const pending = new Set<ReExport>();
  for (const reExport of reExports) {
    if (reExport.fact.typeOnly && !includeTypeOnly) continue;
    pending.add(reExport);
    if (!isStarReExport(reExport.fact)) explicit.get(reExport.from)?.add(reExport.fact.exportedName);
    if (reExport.to === undefined) continue;
    const consumers = dependents.get(reExport.to) ?? new Set();
    consumers.add(reExport);
    dependents.set(reExport.to, consumers);
  }
  // Two distinct candidates suffice to preserve ambiguity. Explicit names
  // reserve their slots before any wildcard is propagated.
  for (const reExport of pending) {
    pending.delete(reExport);
    const source = candidates.get(reExport.from);
    if (source === undefined) continue;
    let grew = false;
    for (const [name, targets] of reExportCandidates(reExport, candidates, includeTypeOnly)) {
      if (isStarReExport(reExport.fact) && explicit.get(reExport.from)?.has(name)) continue;
      const existing = source.get(name) ?? new Map<string, GraphEntity>();
      for (const [id, target] of targets) {
        if (existing.size >= 2) break;
        if (existing.has(id)) continue;
        existing.set(id, target);
        grew = true;
      }
      source.set(name, existing);
    }
    if (grew) for (const consumer of dependents.get(reExport.from) ?? []) pending.add(consumer);
  }
  return { candidates, explicit };
}

function isTypeDeclaration(entity: GraphEntity): boolean {
  const kinds = entity.attributes.declarationKinds;
  if (typeof kinds !== "string") return false;
  return /^\["(?:type_alias|interface)"(?:,"(?:type_alias|interface)")*\]$/u.test(kinds);
}

function externalExportBoundary(
  context: BuildContext, specifier: string, name: string, profiles: readonly AnalysisProfile[], location: ExportFact["location"],
): GraphEntity {
  const packageName = externalPackageName(specifier);
  const packageTarget = context.builder.addEntity({
    key: externalKey(context.workspace.identity.projectId, packageName),
    kind: "external_service",
    name: packageName,
    attributes: { packageName }
  });
  const boundary = context.builder.addEntity({
    key: JSON.stringify([context.workspace.identity.projectId, "external-export", specifier, name]),
    kind: "external_service",
    name: `${specifier}#${name}`,
    attributes: { packageName, moduleSpecifier: specifier, externalExportName: name }
  });
  context.builder.addEdge({
    source: boundary.id,
    target: packageTarget.id,
    relation: "references",
    evidence: evidenceFor(context, profiles, location, {
      kind: "inferred", confidence: "may",
      detail: "Source evidence selects this external boundary. Its implementation is unindexed."
    })
  });
  return boundary;
}

function addReExports(
  context: BuildContext,
  facts: readonly TypeScriptFileFacts[]
): number {
  const reExports: ReExport[] = [];
  for (const file of facts) {
    const input = context.inputByPath.get(file.path);
    if (input === undefined) continue;
    for (const fact of file.exports) {
      const specifier = fact.moduleSpecifier;
      if (specifier === undefined) continue;
      const resolution = context.moduleResolver.resolve(specifier, input);
      const target = resolution.workspacePath;
      const namespaceTarget = target === undefined ? undefined :
        fact.localName === "*" && !isStarReExport(fact) ? context.moduleEntities.get(target) :
        fact.localName === "default" && !fact.typeOnly ? context.commonJsValues.get(target) : undefined;
      let externalExport: GraphEntity | undefined;
      let externalStar: ReExport["externalStar"];
      const externalProfiles = fact.typeOnly ? context.profiles : externalExportProfiles(context.profiles, specifier);
      if (resolution.external && !isStarReExport(fact) && externalProfiles.length > 0) {
        externalExport = externalExportBoundary(context, specifier, fact.localName, externalProfiles, fact.location);
      } else if (resolution.external && isStarReExport(fact)) {
        const known = knownPackageExports(specifier);
        if (known !== undefined && known.size > 0 && externalProfiles.length > 0) {
          externalStar = new Map([...known].map(([name, typeOnly]) => [
            name, { target: externalExportBoundary(context, specifier, name, externalProfiles, fact.location), typeOnly }
          ]));
        }
      }
      const reExport: ReExport = {
        from: file.path,
        ...(target === undefined ? {} : { to: target }),
        ...(externalExport === undefined ? {} : { externalExport }),
        ...(namespaceTarget === undefined ? {} : { namespaceTarget }),
        ...(externalStar === undefined ? {} : { externalStar }),
        fact
      };
      reExports.push(reExport);
    }
  }

  const values = collectReExportCandidates(context.exportMaps, reExports, false);
  const types = collectReExportCandidates(context.exportMaps, reExports, true);
  let unknownRelations = 0;
  const reportedAmbiguity = new Set<string>();
  for (const [registry, maps, ambiguity] of [
    [values, context.exportMaps, context.ambiguousValueExports],
    [types, context.typeExportMaps, context.ambiguousTypeExports],
  ] as const) {
    for (const [file, exports] of registry.candidates) {
      const resolved = new Map<string, GraphEntity>();
      maps.set(file, resolved);
      for (const [name, targets] of exports) {
        if (targets.size === 1) {
          resolved.set(name, targets.values().next().value!);
        } else if (targets.size > 1) {
          const names = ambiguity.get(file) ?? new Set<string>();
          names.add(name);
          ambiguity.set(file, names);
          const key = JSON.stringify([file, name]);
          if (reportedAmbiguity.has(key)) continue;
          reportedAmbiguity.add(key);
          unknownRelations += 1;
          recordUnknownRelation(context, "TS_REEXPORT_REQUESTED_EXPORT_ABSENT", {
            referenceFamily: "re_export",
            resolutionOutcome: "unresolved",
            safeLocationClass: "re_export_site"
          });
        }
      }
    }
  }

  for (const reExport of reExports) {
    const module = context.moduleEntities.get(reExport.from);
    if (module === undefined) continue;
    const available = reExport.externalExport !== undefined || reExport.namespaceTarget !== undefined ||
      (reExport.to !== undefined && types.candidates.has(reExport.to));
    const typeMatches = reExportCandidates(reExport, types.candidates, true);
    if (!available || (!isStarReExport(reExport.fact) && typeMatches.size === 0)) {
      unknownRelations += 1;
      recordUnknownRelation(context, available
        ? "TS_REEXPORT_REQUESTED_EXPORT_ABSENT"
        : "TS_REEXPORT_TARGET_EXPORT_MAP_UNAVAILABLE", {
        referenceFamily: "re_export",
        resolutionOutcome: available ? "requested_export_absent" : "export_map_absent",
        safeLocationClass: "re_export_site"
      }, reExport.fact.location);
      if (reExport.externalStar === undefined) continue;
    }
    const valueMatches = reExport.fact.typeOnly ? new Map<string, Map<string, GraphEntity>>()
      : reExportCandidates(reExport, values.candidates, false);
    const valueExports = context.exportMaps.get(reExport.from);
    const typeExports = context.typeExportMaps.get(reExport.from);
    for (const [matches, registry, resolved, typeOnly] of [
      [valueMatches, values, valueExports, false], [typeMatches, types, typeExports, true],
    ] as const) {
      const byTarget = new Map<GraphEntity, string[]>();
      for (const [name, targets] of matches) {
        if (isStarReExport(reExport.fact) && registry.explicit.get(reExport.from)?.has(name)) continue;
        const target = resolved?.get(name);
        if (target === undefined || targets.size !== 1 || !targets.has(target.id)) continue;
        if (typeOnly && !reExport.fact.typeOnly && valueExports?.get(name)?.id === target.id &&
            valueMatches.get(name)?.has(target.id)) continue;
        const names = byTarget.get(target) ?? [];
        names.push(name);
        byTarget.set(target, names);
      }
      for (const [target, names] of byTarget) {
        const external = typeof target.attributes.moduleSpecifier === "string" && target.attributes.externalExportName !== undefined;
        const origin = target.attributes.path;
        const nodeCommonJs = !typeOnly && typeof origin === "string" &&
          (context.commonJsValues.get(origin)?.id === target.id || context.nodeGuardedCommonJs.has(origin));
        const profiles = external && !typeOnly
          ? externalExportProfiles(context.profiles, String(target.attributes.moduleSpecifier))
          : nodeCommonJs ? context.profiles.filter(profile => profile.target === "node") : context.profiles;
        context.builder.addEdge({
          source: target.id,
          target: module.id,
          relation: "exports",
          ...(typeOnly ? { condition: "type-only" } : {}),
          evidence: evidenceFor(context, profiles, reExport.fact.location, {
            ...(external ? { kind: "inferred" as const, confidence: "may" as const } : {}),
            detail: `Re-exported as ${names.sort(compareCodePoints).join(", ")}.`
          })
        });
      }
    }
  }
  return unknownRelations;
}

function importFactsFor(fileFacts: TypeScriptFileFacts): readonly ImportFact[] {
  return [
    ...fileFacts.imports,
    ...fileFacts.exports
      .filter(
        (item): item is typeof item & { readonly moduleSpecifier: string } =>
          item.moduleSpecifier !== undefined
      )
      .map((item) => ({
        moduleSpecifier: item.moduleSpecifier,
        bindings: [
          {
            localName: item.exportedName,
            importedName: item.localName,
            typeOnly: item.typeOnly
          }
        ],
        location: item.location,
        dynamic: false,
        typeOnly: item.typeOnly
      }))
  ];
}

interface GraphImportBinding {
  readonly target: GraphEntity;
  readonly externalImport?: { readonly specifier: string; readonly name: string };
  readonly evidence: readonly Evidence[];
  readonly condition?: string;
  readonly typeOnly?: boolean;
  readonly typeBinding?: GraphImportBinding;
  readonly commonJs?: true;
  readonly commonJsProperty?: true;
  readonly commonJsPath?: string;
  readonly commonJsName?: string;
  readonly commonJsEarlyRead?: true;
}

function isEarlier(left: ImportFact["location"], right: ExportFact["location"]): boolean {
  return left.startLine < right.startLine ||
    (left.startLine === right.startLine && (left.startColumn ?? 0) < (right.startColumn ?? 0));
}

function addImports(
  context: BuildContext,
  facts: readonly TypeScriptFileFacts[]
): {
  readonly bindings: ReadonlyMap<string, ReadonlyMap<string, GraphImportBinding>>;
  readonly unknownRelations: number;
} {
  const allBindings = new Map<string, Map<string, GraphImportBinding>>();
  let unknownRelations = 0;

  for (const fileFacts of facts) {
    const sourceFile = context.fileEntities.get(fileFacts.path);
    const sourceModule = context.moduleEntities.get(fileFacts.path);
    const sourceTest = context.testEntities.get(fileFacts.path);
    const sourceInput = context.inputByPath.get(fileFacts.path);
    if (
      sourceFile === undefined ||
      sourceModule === undefined ||
      sourceInput === undefined
    ) {
      continue;
    }
    const bindings = new Map<string, GraphImportBinding>();
    allBindings.set(fileFacts.path, bindings);

    for (const importFact of importFactsFor(fileFacts)) {
      const edgeProfiles = matchingImportProfiles(
        context.profiles,
        importFact
      );
      if (edgeProfiles.length === 0) {
        continue;
      }
      if (importFact.constantSpecifier === "module-initialization" && context.isInStaticCycle(fileFacts.path)) {
        recordUnknownRelation(context, "TS_IMPORT_TARGET_UNRESOLVED", {
          referenceFamily: "import",
          resolutionOutcome: "unresolved",
          safeLocationClass: "import_site"
        }, importFact.location);
        unknownRelations += 1;
        continue;
      }
      const resolution = context.moduleResolver.resolveImport(importFact, sourceInput);
      const emitted = resolution.emittedSourcePath !== undefined;
      const resolvedPath = resolution.workspacePath ?? resolution.emittedSourcePath;
      const targetFile =
        resolvedPath === undefined
          ? undefined
          : context.fileEntities.get(resolvedPath);
      const targetModule =
        resolvedPath === undefined
          ? undefined
          : context.moduleEntities.get(resolvedPath);
      const packageName = externalPackageName(importFact.moduleSpecifier);
      const external =
        resolvedPath === undefined && resolution.external
          ? context.builder.addEntity({
              key: externalKey(
                context.workspace.identity.projectId,
                packageName
              ),
              kind: "external_service",
              name: packageName,
              attributes: { packageName }
            })
          : undefined;
      const target = targetModule ?? external;
      if (target === undefined) {
        recordUnknownRelation(context, "TS_IMPORT_TARGET_UNRESOLVED", {
          referenceFamily: "import",
          resolutionOutcome: "target_absent",
          safeLocationClass: "import_site"
        }, importFact.location);
        unknownRelations += 1;
        continue;
      }
      const detail = emitted ? "The project compiler maps this output to one source. Build freshness is unverified." :
        importFact.finiteTemplate ? "Dynamic import selected from a finite set of workspace specifiers." :
        importFact.constantSpecifier ? "Dynamic import resolves a constant specifier after initialization." : importFact.dynamic
        ? "Resolvable dynamic literal import."
        : importFact.typeOnly
          ? `Type-only import resolved with ${resolution.configPath ?? "compiler defaults"}.`
          : `Import resolved with ${resolution.configPath ?? "compiler defaults"}.`;
      const evidence = evidenceFor(
        context,
        edgeProfiles,
        importFact.location,
        importFact.dynamic || emitted
          ? {
              confidence: "may",
              kind: "inferred",
              detail
            }
          : { detail }
      );
      const conditions = [
        importFact.profileConstraint?.expression,
        emitted ? "current-compiler-output" : undefined,
        importFact.dynamic ? "dynamic-import" : undefined,
        importFact.typeOnly ? "type-only" : undefined
      ].filter((item): item is string => item !== undefined);
      const condition = conditions.length === 0
        ? undefined
        : conditions.join(" && ");
      for (const source of [sourceFile, sourceModule]) {
        const edge: AddEdgeInput = {
          source: source.id,
          target: (source.kind === "file" ? targetFile : target)?.id ?? target.id,
          relation: "imports",
          evidence,
          ...(condition === undefined ? {} : { condition })
        };
        context.builder.addEdge(edge);
      }
      if (importFact.ownerName !== undefined) {
        const owner = context.symbolEntities.get(
          `${fileFacts.path}#${importFact.ownerName}`
        );
        const ownedTarget = targetFile ?? target;
        if (owner !== undefined && ownedTarget !== undefined) {
          const ownership = importFact.finiteTemplate ? "owned-finite-dynamic-import" :
            importFact.constantSpecifier ? "owned-constant-dynamic-import" : "owned-literal-dynamic-import";
          context.builder.addEdge({
            source: owner.id,
            target: ownedTarget.id,
            relation: "imports",
            evidence,
            condition: [condition, ownership]
              .filter((item): item is string => item !== undefined)
              .join(" && ")
          });
        }
      }
      addTestedImport(
        context.builder,
        sourceTest,
        target,
        evidence,
        condition
      );

      for (const binding of importFact.bindings) {
        if (external !== undefined) {
          bindings.set(binding.bindingKey ?? binding.localName, {
            ...(!importFact.dynamic && !importFact.commonJs && !binding.typeOnly && !binding.literalStar
              ? { externalImport: { specifier: importFact.moduleSpecifier, name: binding.importedName } } : {}),
            target: external, evidence, typeOnly: binding.typeOnly, ...(condition === undefined ? {} : { condition })
          });
        } else if (resolvedPath !== undefined) {
          const ambiguity = binding.typeOnly ? context.ambiguousTypeExports : context.ambiguousValueExports;
          const ambiguous = ambiguity.get(resolvedPath)?.has(binding.importedName);
          if (ambiguous) {
            const blocked = context.ambiguousImportBindings.get(fileFacts.path) ?? new Set<string>();
            blocked.add(binding.bindingKey ?? binding.localName);
            context.ambiguousImportBindings.set(fileFacts.path, blocked);
          }
          const commonJsProperty = importFact.commonJs && !binding.typeOnly
            ? context.commonJsExports.get(resolvedPath)?.get(binding.importedName) : undefined;
          const namespace = binding.importedName === "*" && !binding.literalStar;
          const earlySelfRead = importFact.commonJs && resolvedPath === fileFacts.path && importFact.ownerName === undefined &&
            fileFacts.exports.some(item => ((item.commonJs === "module-value" && !item.commonJsInitialObject) ||
              (!namespace && item.commonJs === "property" && item.exportedName === binding.importedName)) &&
              isEarlier(importFact.location, item.location));
          const directDefault = !importFact.dynamic && !importFact.commonJs && !binding.typeOnly && binding.importedName === "default"
            ? context.commonJsValues.get(resolvedPath) : undefined;
          const value = commonJsProperty ?? directDefault ?? context.exportMaps.get(resolvedPath)?.get(binding.importedName);
          const valuePath = typeof value?.attributes.path === "string" ? value.attributes.path : undefined;
          const commonJsDefault = valuePath !== undefined && !importFact.commonJs && !binding.typeOnly && value !== undefined &&
            context.commonJsValues.get(valuePath)?.id === value.id;
          const esmNames = !importFact.commonJs && !binding.typeOnly && valuePath !== undefined && !commonJsDefault
            ? [...(context.commonJsEsmNames.get(valuePath)?.entries() ?? [])].filter(([, member]) => member.id === value?.id)
            : [];
          const esmNamed = esmNames.length > 0;
          const type = context.typeExportMaps.get(resolvedPath)?.get(binding.importedName);
          const typeOnly = binding.typeOnly || (value === undefined && type !== undefined);
          const bound = ambiguous || (earlySelfRead && !namespace) ? undefined :
            namespace
              ? targetModule
              : importFact.commonJs && context.jsonKeys.has(resolvedPath)
                ? context.jsonKeys.get(resolvedPath)?.has(binding.importedName) ? targetModule : undefined
              : typeOnly ? type : value;
          const externalExport = bound?.attributes.externalExportName !== undefined;
          const guardedCommonJs = importFact.commonJs && context.nodeGuardedCommonJs.has(resolvedPath);
          const bindingProfiles = commonJsDefault || esmNamed || guardedCommonJs ? edgeProfiles.filter(profile => profile.target === "node") :
            externalExport && !typeOnly ? externalExportProfiles(edgeProfiles, String(bound?.attributes.moduleSpecifier)) : edgeProfiles;
          if (bound === undefined || bindingProfiles.length === 0) {
            if (earlySelfRead && targetModule !== undefined) {
              bindings.set(binding.bindingKey ?? binding.localName, {
                target: targetModule, evidence, typeOnly: false, commonJs: true, commonJsPath: resolvedPath, commonJsEarlyRead: true
              });
            }
            recordUnknownRelation(
              context,
              "TS_IMPORT_BINDING_EXPORT_ABSENT",
              {
                referenceFamily: "import",
                resolutionOutcome: "symbol_absent",
                safeLocationClass: "import_site"
              }, importFact.location
            );
            unknownRelations += 1;
          } else {
            const bindingEvidence = evidenceFor(
              context,
              bindingProfiles,
              importFact.location,
              {
                ...(emitted || importFact.dynamic || externalExport || commonJsProperty || esmNamed
                  ? { kind: "inferred" as const, confidence: "may" as const } : {}),
                detail:
                  `${typeOnly ? "Type-only i" : "I"}mported ` +
                  `${binding.importedName} as ${binding.localName}.`
              }
            );
            const bindingCondition = [
              condition,
              typeOnly && !importFact.typeOnly ? "type-only" : undefined,
              `import-binding:${binding.importedName}->${binding.localName}`
            ].filter((item): item is string => item !== undefined).join(" && ");
            const typeBinding = !typeOnly && type !== undefined && type.id !== bound.id
              ? {
                  target: type,
                  typeOnly: true,
                  condition: [bindingCondition, "type-only"].join(" && "),
                  evidence: evidenceFor(context, edgeProfiles, importFact.location, {
                    ...(!emitted && type.attributes.externalExportName === undefined ? {} : {
                      kind: "inferred" as const, confidence: "may" as const
                    }),
                    detail: `Imported ${binding.importedName} as ${binding.localName} in a type position.`
                  })
                }
              : undefined;
            bindings.set(binding.bindingKey ?? binding.localName, {
              target: bound,
              evidence: bindingEvidence,
              condition: bindingCondition,
              typeOnly,
              ...(typeBinding === undefined ? {} : { typeBinding }),
              ...(commonJsProperty !== undefined || esmNamed ? { commonJsProperty: true as const } : {}),
              ...(importFact.commonJs || commonJsDefault || esmNamed ? {
                commonJs: true as const, commonJsPath: esmNamed || commonJsDefault ? valuePath ?? resolvedPath : resolvedPath
              } : {}),
              ...(earlySelfRead ? {commonJsEarlyRead: true as const} : {}),
              ...(commonJsProperty !== undefined ? { commonJsName: binding.importedName } :
                esmNames.length === 1 ? { commonJsName: esmNames[0]![0] } : {})
            });
            for (const source of [
              sourceModule,
              ...(typeOnly ? [sourceFile] : [])
            ]) {
              context.builder.addEdge({
                source: source.id,
                target: bound.id,
                relation: "imports",
                evidence: bindingEvidence,
                condition: bindingCondition
              });
            }
            addTestedImport(
              context.builder,
              sourceTest,
              bound,
              bindingEvidence,
              bindingCondition
            );
          }
        }
      }
    }
  }
  return { bindings: allBindings, unknownRelations };
}

function resolveCallMembers(
  context: BuildContext,
  root: GraphEntity | undefined,
  call: CallFact,
  commonJs?: true
): GraphEntity | undefined {
  let current = root;
  for (const [index, member] of (call.memberPath ?? []).entries()) {
    if (current?.kind === "external_service") return call.typedReceiver ? undefined : current;
    if (current === undefined || typeof current.attributes.path !== "string") return undefined;
    if (current.attributes.language === "json") {
      // The access depends on the data file. Its values cannot be call targets.
      return call.relation === "references" ? current : undefined;
    }
    const filePath = current.attributes.path;
    if (current.kind === "module" && index !== call.instanceMember) {
      const direct = commonJs && index === 0 ? context.commonJsExports.get(filePath)?.get(member) : undefined;
      const esmDefault = !commonJs && member === "default" ? context.commonJsValues.get(filePath) : undefined;
      current = direct ?? esmDefault ?? context.exportMaps.get(filePath)?.get(member);
    } else if (current.kind === "symbol") {
      const moduleValue = context.commonJsValues.get(filePath)?.id === current.id
        ? context.commonJsExports.get(filePath)?.get(member) : undefined;
      // Reading a function's metadata depends on its declaration. It does
      // not invoke the function and must not mask an indexed static member.
      const metadata: GraphEntity | undefined = call.relation === "references" &&
        !call.typeReference && call.instanceMember === undefined && !call.bindingReassigned &&
        index + 1 === call.memberPath?.length && (member === "name" || member === "length") &&
        (current.attributes.declarationKind === "function" || current.attributes.declarationKind === "class")
        ? current : undefined;
      current = moduleValue ?? context.classMembers.get(classMemberKey(filePath, current.name, member, index !== call.instanceMember)) ??
        (call.instanceMember === undefined
          ? context.objectMembers.get(objectMemberKey(filePath, current.name, member))
          : undefined) ?? metadata;
    } else {
      return undefined;
    }
  }
  return call.relation !== "references" && current?.attributes.declarationKind === "property" ? undefined : current;
}

function callOccurrence(call: CallFact): string {
  const { startLine, startColumn, endLine, endColumn } = call.location;
  return JSON.stringify([call.callerName, startLine, startColumn, endLine, endColumn]);
}

function addCalls(
  context: BuildContext,
  facts: readonly TypeScriptFileFacts[],
  imports: ReadonlyMap<string, ReadonlyMap<string, GraphImportBinding>>,
  recoveredUnsupportedCalls: Map<string, number>,
  sqlDispatchCandidates: ReadonlySet<string>,
  nonSqlDispatchSites: Set<string>
): number {
  let unknownRelations = 0;
  const factsByPath = new Map(facts.map(file => [file.path, file]));
  const matchesJestGlobals = createJestGlobalMatcher(context.workspace);
  let unsafeVitestMatchers: ReadonlySet<string> | undefined;
  const addWasmTarget = createWasmGraphContributor(context.builder, context.workspace.identity.projectId,
    context.fileEntities, (profiles, location, detail) => evidenceFor(context, profiles, location, detail));
  const createResolver = (includeNodeContracts: boolean) => createTypeScriptProjectCallResolver(
    context.workspace.identity.root, context.inputByPath, facts, context.moduleResolver, includeNodeContracts,
    context.affectedByModuleSideEffects, context.unsafeResourceReaders, context.unsafeWasmReaders
  );
  const hasNodeContracts = context.profiles.some((profile) => profile.target === "node");
  const resolveProjectCall = createResolver(hasNodeContracts);
  // Keep types inferred through Node APIs out of non-Node evidence, including
  // return types that have passed through workspace wrapper functions.
  const resolveWithoutNode = hasNodeContracts && context.profiles.some((profile) => profile.target !== "node")
    ? createResolver(false)
    : resolveProjectCall;
  const recordNonSqlDispatch = (call: CallFact, profiles: readonly AnalysisProfile[], jestGlobals: boolean) => {
    if (sqlDispatchCandidates.size === 0 || call.relation === "references") return;
    for (const profile of profiles) {
      const key = sourceInvocationKey(call.location, profile.id);
      if (!sqlDispatchCandidates.has(key) || nonSqlDispatchSites.has(key)) continue;
      const resolver = profile.target === "node" ? resolveProjectCall : resolveWithoutNode;
      if (resolver.resolve(call, jestGlobals)?.nonSqlDispatch) nonSqlDispatchSites.add(key);
    }
  };
  const recordExternalMember = (caller: GraphEntity, target: GraphEntity, call: CallFact,
    profiles: readonly AnalysisProfile[], condition: string) => {
    const evidence = evidenceFor(context, profiles, call.location, {
      kind: "inferred", confidence: "may", detail: EXTERNAL_MEMBER_REFERENCE
    });
    context.builder.addEdge({
      source: caller.id, target: target.id, relation: "references", evidence,
      ...(condition ? {condition} : {})
    });
    addTestedImport(context.builder, context.testEntities.get(call.location.path), target, evidence, condition || undefined);
  };
  const blocks = new WeakMap<CallFact, string>();
  const possible = new WeakMap<CallFact, string[]>();
  const addProjectCall = (
    call: CallFact,
    caller: GraphEntity,
    profiles: readonly AnalysisProfile[],
    jestGlobals: boolean,
    binding?: GraphImportBinding,
    mode: "resolve" | "bound" | "signature" = "resolve",
    excludedTarget?: GraphEntity["id"]
  ): "complete" | "partial-wasm" | "partial-argument" | "unresolved" => {
    const conditions = [
      call.profileConstraint?.expression,
      binding?.condition?.includes("dynamic-import") || binding?.condition?.includes("current-compiler-output")
        ? binding.condition : undefined
    ].filter((item) => item !== undefined).join(" && ");
    let complete = true;
    let knownWasm = false;
    let knownArgument = false;
    const environments = resolveProjectCall === resolveWithoutNode
      ? [{ profiles, resolver: resolveProjectCall }]
      : [
          { profiles: profiles.filter((profile) => profile.target === "node"), resolver: resolveProjectCall },
          { profiles: profiles.filter((profile) => profile.target !== "node"), resolver: resolveWithoutNode }
        ];
    for (const environment of environments) {
      if (environment.profiles.length === 0) continue;
      const resolved = environment.resolver.resolve(call, jestGlobals, (member, unique) => {
        const signature = context.symbolEntities.get(`${member.path}#${member.name}`);
        if (!signature?.attributes.typeMember) return;
        context.builder.addEdge({
          source: caller.id, target: signature.id, relation: "references",
          evidence: evidenceFor(context, environment.profiles, call.location, {
            kind: unique ? "resolved" : "inferred", confidence: unique ? "confirmed" : "may",
            detail: MEMBER_CALL_REFERENCE
          }),
          ...(conditions === "" ? {} : { condition: conditions })
        });
      }, mode === "signature", reason => blocks.set(call, reason));
      if (resolved === undefined || mode === "signature" || (mode === "bound" && resolved.origin !== "bound")) {
        complete = false;
        continue;
      }
      if (!resolved.complete) complete = false;
      for (const candidate of resolved.targets) {
        if (candidate.kind === "wasm") {
          knownWasm = addWasmTarget(candidate, caller, environment.profiles, call.location, conditions) || knownWasm;
          continue;
        }
        if (candidate.kind === "symbol" && binding?.commonJsEarlyRead && candidate.path === binding.commonJsPath) {
          complete = false;
          continue;
        }
        const nodeGuarded = candidate.kind === "symbol" && candidate.path !== call.location.path &&
          context.nodeGuardedCommonJs.has(candidate.path);
        const matching = nodeGuarded || (candidate.kind === "runtime" && candidate.packageName === "runtime:node")
          ? environment.profiles.filter((profile) => profile.target === "node") : environment.profiles;
        if (matching.length < environment.profiles.length) complete = false;
        if (matching.length === 0) continue;
        if (candidate.kind === "symbol" && candidate.path !== call.location.path) {
          const provider = factsByPath.get(candidate.path);
          const hasCommonJsExports = provider?.exports.some(item => item.commonJs !== undefined);
          const reassignmentWithoutProof = call.bindingReassigned && resolved.origin === undefined && hasCommonJsExports;
          const synthetic = hasCommonJsExports && (candidate.name === "module.exports" ||
            candidate.name.startsWith("module.exports.") || candidate.name.startsWith("module.exports["));
          const importedThroughCommonJs = binding?.commonJsPath === candidate.path;
          const sourceInput = context.inputByPath.get(call.location.path);
          const imports = factsByPath.get(call.location.path)?.imports ?? [];
          const directlyRequired = synthetic && !importedThroughCommonJs && call.bindingKey === undefined &&
            sourceInput !== undefined && imports.some(item => item.commonJs &&
              context.moduleResolver.resolve(item.moduleSpecifier, sourceInput, true, item.requireBase)?.workspacePath === candidate.path);
          const exportedMember = binding?.commonJsName ?? call.memberPath?.[0] ??
            provider?.exports.find(item => item.commonJs === "property" && item.localName === candidate.name)?.exportedName;
          if (provider?.commonJsUninitializedExport || provider?.commonJsUnsafeProvider || reassignmentWithoutProof ||
              ((hasCommonJsExports || importedThroughCommonJs) &&
                commonJsMemberCanChange(context, candidate.path, call.location.path, exportedMember)) ||
              (synthetic && !importedThroughCommonJs && !directlyRequired)) {
            complete = false;
            continue;
          }
        }
        const target = candidate.kind === "symbol"
          ? context.symbolEntities.get(`${candidate.path}#${candidate.name}`)
          : candidate.kind === "package" && candidate.declaration
          ? externalExportBoundary(context, candidate.packageName, candidate.declaration, matching, call.location)
          : context.builder.addEntity({
              key: externalKey(context.workspace.identity.projectId, candidate.packageName),
              kind: "external_service",
              name: candidate.packageName,
              attributes: { packageName: candidate.packageName }
            });
        if (target === undefined || target.id === excludedTarget ||
            (call.relation !== "references" && target.attributes.objectLiteralReferenceOnly) ||
            (target.id === caller.id && call.relation === "references")) {
          complete = false;
          continue;
        }
        const ids = possible.get(call) ?? [];
        if (ids.length < 8) ids.push(target.id);
        possible.set(call, ids);
        if (resolved.origin === "argument" || resolved.origin === "local-method-argument" || resolved.origin === "computed-import" ||
            resolved.origin === "react-context" || resolved.origin === "jest-fixture") knownArgument = true;
        if (resolved.origin === "external-receiver") {
          recordExternalMember(caller, target, call, matching, conditions);
          continue;
        }
        const isWasm = candidate.kind === "runtime" && candidate.packageName === "runtime:webassembly";
        const detail = isWasm && resolved.origin === "wasm-table"
          ? "Source values reach a WebAssembly table lookup. The selected callable depends on the table contents."
          : isWasm && resolved.origin === "wasm-export"
            ? "Source values reach a WebAssembly instance export. The runtime implementation remains open."
          : resolved.origin === "computed-import"
            ? "A source-derived module specifier and export key identify this possible call target."
          : resolved.origin === "react-context"
            ? "An observed React provider or the context default can supply this callable."
          : resolved.origin === "jest-fixture"
            ? "A Jest fixture or its suite setup supplies this mock callable."
          : resolved.origin === "bound"
            ? "The invoked function originates from a standard bind call at its definition."
          : resolved.origin === "argument"
            ? "An indexed module passes this value to the imported function. Other callers can supply different implementations."
          : resolved.origin === "local-method-argument"
            ? "A traced argument of a local class method or its callback identifies this possible call target."
          : resolved.origin === "array"
          ? "Locally tracked array values identify a possible call target."
          : resolved.origin === "local" || (candidate.kind === "symbol" &&
            (resolved.origin === "wasm-table" || resolved.origin === "wasm-export"))
            ? "Local call arguments and return values identify a possible call target."
          : resolved.origin === "receiver-flow"
            ? "Bounded parameter or factory returns converge on one indexed member. Runtime dispatch is unverified."
          : resolved.origin === "factory-runtime"
            ? "All source returns from the bound factory identify a native receiver family."
          : candidate.kind === "symbol"
            ? "Project TypeScript types resolve this site to an indexed source declaration."
          : candidate.kind === "package"
            ? candidate.declaration
              ? "The compiler declaration matching the locked package version identifies this API."
              : "A supported package API contract identifies the callable or reference."
            : candidate.packageName === "runtime:node"
              ? "The Node.js profile and unshadowed process binding identify this runtime API."
              : "Project TypeScript types resolve this site to a compiler library declaration.";
        context.builder.addEdge({
          source: caller.id,
          target: target.id,
          relation: call.relation === "references" ? "references" : "may_call",
          evidence: evidenceFor(context, matching, call.location, { kind: "inferred", confidence: "may", detail }),
          ...(conditions === "" ? {} : { condition: conditions })
        });
      }
    }
    if (complete) return "complete";
    if (knownArgument) return "partial-argument";
    return knownWasm ? "partial-wasm" : "unresolved";
  };
  const recordOpenCall = (call: CallFact, caller: GraphEntity, coverage: "partial-argument" | "partial-wasm") => {
    const reason = coverage === "partial-argument" ? "TS_CALL_ARGUMENT_TARGET_SET_OPEN" : "TS_WASM_CALL_RUNTIME_DEPENDENT";
    recordUnknownRelation(context, reason, {
      referenceFamily: "call",
      resolutionOutcome: "unresolved",
      safeLocationClass: "call_site"
    }, call.location, caller.id, coverage === "partial-argument" ? "caller_value_open" : "runtime_dispatch", possible.get(call));
    unknownRelations += 1;
  };
  for (const fileFacts of facts) {
    const module = context.moduleEntities.get(fileFacts.path);
    if (module === undefined) {
      continue;
    }
    const local = new Map<string, GraphEntity>();
    for (const declaration of fileFacts.declarations) {
      const symbol = context.symbolEntities.get(
        `${fileFacts.path}#${declaration.name}`
      );
      if (symbol !== undefined) {
        local.set(declaration.name, symbol);
      }
    }
    const imported = imports.get(fileFacts.path);
    const partialCallSites = new Set(fileFacts.calls.filter((call) => call.inferredCallable).map(callOccurrence));
    const jestContext = fileFacts.calls.some((call) => call.jestGlobalCandidate) &&
      !fileFacts.imports.some((item) =>
        ["@playwright/test", "vitest", "node:test", "bun:test"].includes(item.moduleSpecifier)
      ) && matchesJestGlobals(fileFacts.path, fileFacts.calls.some(call => call.explicitJestApi === "namespace"));
    const usesJestGlobals = jestContext === "configured";
    for (const call of fileFacts.calls) {
      const profiles = matchingImportProfiles(context.profiles, call);
      recordNonSqlDispatch(call, profiles, usesJestGlobals);
      if (profiles.length === 0) continue;
      const caller =
        call.callerName === undefined ? module : local.get(call.callerName);
      const primaryBinding = call.unresolved ? undefined : imported?.get(
        call.bindingKey ?? call.calleeName
      );
      const binding = call.typeReference ? primaryBinding?.typeBinding ?? primaryBinding : primaryBinding;
      const typeOnlyInvocation = call.relation !== "references" && binding?.typeOnly === true && call.typedReceiver !== true;
      const ambiguousImport = context.ambiguousImportBindings.get(fileFacts.path)?.has(call.bindingKey ?? call.calleeName);
      let target = call.unresolved || call.bindingKey !== undefined
        ? undefined
        : local.get(call.calleeName);
      const ambiguousMember = hasAmbiguousNamespaceMember(context, binding?.target ?? target, call);
      const explicitJest = jestContext === "explicit" && call.explicitJestApi !== undefined;
      const globalName = call.jestGlobalCandidate ? /^\w+/u.exec(call.calleeName)?.[0] : undefined;
      const jestGlobal = globalName !== undefined && (usesJestGlobals || explicitJest) &&
        !fileFacts.modifiedJestGlobals?.some(name => name === "*" || name === globalName);
      const commonJsPath = binding?.commonJsPath;
      let commonJsTarget = binding?.commonJsProperty === true;
      if (call.externalCallPackage !== undefined) {
        const packageName = call.externalCallPackage;
        target = call.bindingKey === undefined
          ? context.builder.addEntity({
              key: externalKey(context.workspace.identity.projectId, packageName),
              kind: "external_service",
              name: packageName,
              attributes: { packageName }
            })
          : binding?.target.kind === "external_service" && binding.target.attributes.packageName === packageName
            ? binding.target : undefined;
        if (target && packageName === "vitest" && builtinVitestMatchers.has(call.calleeName)) {
          unsafeVitestMatchers ??= context.affectedByModuleSideEffects(facts.filter(file =>
            file.vitestMatchersMayChange || file.mockFactoryModified).map(file => file.path));
          if (unsafeVitestMatchers.has(fileFacts.path)) target = undefined;
        }
      } else if (jestGlobal || call.runtimeBoundary !== undefined) {
        const packageName = jestGlobal ? "jest" : call.runtimeBoundary === "console"
          ? "runtime:console"
          : "runtime:ecmascript";
        target = context.builder.addEntity({
          key: externalKey(context.workspace.identity.projectId, packageName),
          kind: "external_service",
          name: packageName,
          attributes: { packageName }
        });
      } else if (!call.unresolved && call.memberPath !== undefined) {
        target = resolveCallMembers(context, binding?.target ?? target, call, binding?.commonJs);
        commonJsTarget ||= commonJsPath !== undefined && call.memberPath[0] !== undefined &&
          context.commonJsExports.get(commonJsPath)?.has(call.memberPath[0]) === true;
      } else if (target === undefined && !call.unresolved && call.calleeName.includes(".")) {
        const [namespace, member] = call.calleeName.split(".", 2);
        const namespaceTarget =
          binding?.target ?? (namespace === undefined ? undefined : imported?.get(namespace)?.target);
        if (
          namespaceTarget?.kind === "module" &&
          member !== undefined &&
          typeof namespaceTarget.attributes.path === "string"
        ) {
          const commonJsMember = commonJsPath === undefined ? undefined :
            context.commonJsExports.get(commonJsPath)?.get(member);
          target = namespaceTarget.attributes.language === "json" && call.relation === "references" ? namespaceTarget :
            commonJsMember ?? context.exportMaps.get(namespaceTarget.attributes.path)?.get(member);
          commonJsTarget ||= commonJsMember !== undefined;
        } else if (namespaceTarget?.kind === "external_service") {
          target = namespaceTarget;
        }
      } else if (target === undefined) {
        target = binding?.target;
      }
      if (call.relation !== "references" && target?.kind === "module" && commonJsPath !== undefined &&
          call.memberPath === undefined && !call.calleeName.includes(".")) {
        const value = context.commonJsValues.get(commonJsPath);
        if (value !== undefined) {
          target = value;
          commonJsTarget = true;
        }
      }
      const targetPath = typeof target?.attributes.path === "string" ? target.attributes.path : undefined;
      const namespaceProvider = commonJsPath === undefined && targetPath !== undefined && binding?.target.kind === "module" &&
        ([...(context.commonJsEsmNames.get(targetPath)?.values() ?? [])].some(entity => entity.id === target?.id) ||
          (call.memberPath?.[0] === "default" && context.commonJsValues.has(targetPath)))
        ? targetPath : undefined;
      const evidenceProfiles = namespaceProvider === undefined ? profiles : profiles.filter(profile => profile.target === "node");
      commonJsTarget ||= namespaceProvider !== undefined;
      const commonJsName = binding?.commonJsName ?? call.memberPath?.at(-1) ??
        (call.calleeName.includes(".") ? call.calleeName.split(".", 2)[1] : undefined);
      const commonJsProvider = commonJsPath ?? namespaceProvider;
      const knownCommonJsEffect = commonJsProvider !== undefined &&
        commonJsMemberCanChange(context, commonJsProvider, fileFacts.path, commonJsName);
      const replacedCommonJsTarget = commonJsTarget &&
        (call.receiverMemberModified || call.bindingReassigned || knownCommonJsEffect || !evidenceProfiles.length)
        ? target?.id : undefined;
      if (replacedCommonJsTarget !== undefined || binding?.commonJsEarlyRead) {
        target = undefined;
        commonJsTarget = false;
      }
      const memberInvocation = (call.memberPath?.length ?? 0) > 0;
      const directNamespaceInvocation = call.relation !== "references" &&
        ((target?.kind === "module" && (binding?.commonJs !== true ||
            (commonJsPath !== undefined && context.commonJsExports.has(commonJsPath) && call.memberPath === undefined))) ||
          (!memberInvocation && target?.attributes.externalExportName === "*"));
      const nonCallableTarget = call.relation !== "references" && target?.attributes.nonCallable === true;
      if (memberInvocation && target?.attributes.externalExportName === "*") target = undefined;
      if (ambiguousImport || ambiguousMember || directNamespaceInvocation || nonCallableTarget ||
          (call.relation !== "references" && (target?.attributes.declarationKind === "property" ||
          target?.attributes.language === "json" || target?.attributes.objectLiteralReferenceOnly ||
          typeOnlyInvocation || (target !== undefined && isTypeDeclaration(target))))) target = undefined;
      if (caller && target && call.relation !== "references") {
        if (call.boundInvocationCandidate)
          addProjectCall(call, caller, profiles, usesJestGlobals, binding, "bound");
        else if (target.attributes.objectLiteralMember && memberInvocation)
          addProjectCall(call, caller, profiles, usesJestGlobals, binding, "signature");
        else if ((target.attributes.packageName === "typescript" && (call.memberPath?.length ?? 0) > 1) ||
            (memberInvocation && declarationPackages.has(String(target.attributes.packageName))))
          addProjectCall(call, caller, profiles, usesJestGlobals, binding);
      }
      if (caller !== undefined && target === undefined && !call.jestGlobalCandidate && !call.inferredCallable &&
          !typeOnlyInvocation && !ambiguousImport && !ambiguousMember && !directNamespaceInvocation && !nonCallableTarget) {
        const coverage = addProjectCall(call, caller, profiles, usesJestGlobals, binding, "resolve", replacedCommonJsTarget);
        if (coverage === "complete") continue;
        if (coverage !== "unresolved") {
          recordOpenCall(call, caller, coverage);
          continue;
        }
      }
      if (caller === undefined || target === undefined) {
        if (caller === undefined && target === undefined) {
          recordUnknownRelation(
            context,
            "TS_CALL_CALLER_AND_TARGET_ABSENT",
            {
              referenceFamily: "call",
              resolutionOutcome: "source_and_target_absent",
              safeLocationClass: "call_site"
            }, call.location
          );
        } else if (caller === undefined) {
          recordUnknownRelation(context, "TS_CALL_CALLER_ABSENT", {
            referenceFamily: "call",
            resolutionOutcome: "source_absent",
            safeLocationClass: "call_site"
          }, call.location);
        } else {
          recordUnknownRelation(context, "TS_CALL_TARGET_ABSENT", {
            referenceFamily: "call",
            resolutionOutcome: "target_absent",
            safeLocationClass: "call_site"
          }, call.location, caller.id, blocks.get(call) ?? (ambiguousImport || ambiguousMember ? "ambiguous_binding" :
            nonCallableTarget || typeOnlyInvocation ? "not_callable" : "unproved_target"), possible.get(call));
        }
        unknownRelations += 1;
        continue;
      }
      const mutableMember = target.attributes.objectLiteralMember === true;
      const inferredClassField = target.attributes.inferredClassField === true;
      const externalExport = target.attributes.externalExportName !== undefined;
      const originalEvidence = binding === undefined
        ? evidenceFor(context, evidenceProfiles, call.location, jestGlobal ? {
            kind: "inferred", confidence: "may",
            detail: explicitJest
              ? "The suite declares a built-in Jest environment and uses an unshadowed Jest namespace API."
              : "Unshadowed global or matcher in a file selected by the Jest configuration."
          } : undefined)
        : binding.evidence.filter((item) =>
          evidenceProfiles.some((profile) => profile.id === item.profile)
        ).map((item) => ({ ...item, location: call.location }));
      const evidence: readonly Evidence[] = mutableMember || inferredClassField || call.typedReceiver || call.runtimeDeclared || call.inferredCallable ||
        call.externalCallPackage !== undefined || externalExport || commonJsTarget
        ? originalEvidence.map((item) => ({
        ...item, kind: "inferred", confidence: "may",
        detail: commonJsTarget
          ? "A static CommonJS assignment identifies this export. Runtime mutations can change its value."
          : externalExport
          ? "The source selects a named external export whose implementation is unindexed."
          : call.externalCallPackage !== undefined
          ? "A known fluent API method is reached through a statically traced package binding."
          : call.inferredCallable
            ? "The callable is reachable through a source branch or a local function result."
          : call.promiseSettlement
            ? call.promiseSettlement === "either"
              ? "Both branches select resolving functions supplied by the standard Promise constructor."
              : "The standard Promise constructor supplies this executor parameter as its " + call.promiseSettlement + " function."
            : call.runtimeDeclared
               ? "A source value or type identifies this built-in receiver family."
            : call.typedReceiver
          ? "The receiver's declared class offers this method; the runtime implementation can differ."
          : inferredClassField
            ? "A source assignment on this identifies a possible instance field."
           : target.attributes.constructorDataMember === true
             ? "A constructor assignment identifies this data property."
            : "The object literal provides this member; properties can change at runtime."
      })) : originalEvidence;
      if (evidence.length === 0) continue;
      const condition = [
        explicitJest ? "executed by Jest with globals enabled" : undefined,
        call.profileConstraint?.expression,
        binding?.condition?.includes("dynamic-import") || binding?.condition?.includes("current-compiler-output")
          ? binding.condition : undefined
      ].filter((item) => item !== undefined).join(" && ");
      const importedClass = binding?.externalImport;
      if (importedClass && target.id === binding.target.id && call.relation !== "references" &&
          !call.typedReceiver && !call.bindingReassigned && !call.receiverMemberModified) {
        const position = importedClass.name === "*" ? 1 : 0;
        const name = position ? call.memberPath?.[0] : importedClass.name;
        const member = call.memberPath?.[position];
        if (call.instanceMember === position && call.memberPath?.length === position + 1 &&
            name && member && /^[\w$]+$/u.test(name) && /^[\w$]+$/u.test(member)) {
          const boundary = externalExportBoundary(context, importedClass.specifier,
            name + "." + member, evidenceProfiles, call.location);
          recordExternalMember(caller, boundary, call, evidenceProfiles, condition);
        }
      }
      context.builder.addEdge({
        source: caller.id,
        target: target.id,
        relation: call.relation ?? (jestGlobal || mutableMember || call.typedReceiver || call.runtimeDeclared || call.inferredCallable ||
          call.externalCallPackage !== undefined || externalExport || commonJsTarget ||
          binding?.condition?.includes("current-compiler-output") ? "may_call" : "calls"),
        evidence,
        ...(condition === "" ? {} : { condition })
      });
    }
    let recovered = 0;
    for (const call of fileFacts.unmodeledMemberCalls ?? []) {
      // A known branch is already represented. Its type does not resolve the other branch.
      const caller = call.callerName === undefined ? module : local.get(call.callerName);
      const open = (block: string) => recordSite(context.builder, "typescript_extractor",
        "TS_EXTRACT_CALL_CALLEE_UNSUPPORTED", call.location, caller?.id, block, possible.get(call));
      if (partialCallSites.has(callOccurrence(call))) { open("partial_branch"); continue; }
      const profiles = matchingImportProfiles(context.profiles, call);
      if (profiles.length === 0) { open("inactive_profile"); continue; }
      recordNonSqlDispatch(call, profiles, usesJestGlobals);

      if (caller === undefined) { open("missing_caller"); continue; }
      const coverage = addProjectCall(call, caller, profiles, usesJestGlobals);
      if (coverage === "unresolved") { open(blocks.get(call) ?? "unproved_target"); continue; }
      if (coverage !== "complete") recordOpenCall(call, caller, coverage);
      recovered += 1;
    }
    if (recovered > 0) recoveredUnsupportedCalls.set(fileFacts.path, recovered);
  }
  for (const resolver of new Set([resolveProjectCall, resolveWithoutNode])) {
    const profiles = context.profiles.filter(p =>
      (p.target === "node" ? resolveProjectCall : resolveWithoutNode) === resolver);
    resolver.implementations((method, signature, location) => {
      const source = context.symbolEntities.get(`${method.path}#${method.name}`);
      const target = context.symbolEntities.get(`${signature.path}#${signature.name}`);
      if (!source || !target?.attributes.typeMember) return;
      context.builder.addEdge({
        source: source.id, target: target.id, relation: "applies_to",
        evidence: evidenceFor(context, profiles, location, {
          kind: "resolved", confidence: "confirmed", detail: "An explicit implements clause binds this class method to this signature."
        })
      });
    });
  }
  return unknownRelations;
}

function addStaticFileReads(
  context: BuildContext,
  facts: readonly TypeScriptFileFacts[]
): void {
  const present = new Set(context.workspace.inputs.filter(input => input.state === "present").map(input => input.path));
  for (const fileFacts of facts) {
    const test = context.testEntities.get(fileFacts.path);
    const module = context.moduleEntities.get(fileFacts.path);
    for (const read of fileFacts.staticFileReads) {
      const moduleRelative = read.moduleRelative === true;
      if (moduleRelative && context.unsafeResourceReaders.has(fileFacts.path)) continue;
      if (read.wasm && context.unsafeWasmUrlReaders.has(fileFacts.path)) continue;
      const profiles = moduleRelative
        ? matchingImportProfiles(context.profiles, read).filter(profile => profile.target === "node")
        : context.profiles;
      if ((!moduleRelative && test === undefined) || (module === undefined && test === undefined) || !profiles.length) continue;
      if (!present.has(read.targetPath)) continue;
      const key = fileKey(context.workspace.identity.projectId, read.targetPath);
      let target = context.fileEntities.get(read.targetPath) ?? context.builder.findEntityByKey(key);
      if (!target) {
        // A literal file dependency is observable even when its contents have no analyzer.
        target = context.builder.addEntity({
          key,
          kind: "file", name: read.targetPath, attributes: { path: read.targetPath }
        });
        context.fileEntities.set(read.targetPath, target);
      }
      const evidence = evidenceFor(context, profiles, read.location, {
        kind: "inferred",
        confidence: read.viaArrayMap ? "may" : "confirmed",
        detail: moduleRelative
          ? "Node file read names this exact workspace path relative to its source module."
          : read.viaArrayMap
            ? "A literal array supplies this process.cwd()-relative test file path under standard Array.map behavior."
            : "Test reads this exact workspace file through a proven process.cwd()-relative literal path."
      });
      if (moduleRelative && module !== undefined) {
        context.builder.addEdge({ source: module.id, target: target.id, relation: "reads", evidence });
      }
      if (test !== undefined) {
        addTestedImport(context.builder, test, target, evidence, SOURCE_FILE_READ_TEST_CONDITION);
      }
    }
  }
}

export function buildTypeScriptGraph(
  workspace: GitWorkspaceSnapshot,
  profiles: readonly AnalysisProfile[],
  inputs: readonly WorkspaceInput[],
  facts: readonly TypeScriptFileFacts[],
  options: TypeScriptGraphBuildOptions = {}
): TypeScriptGraphBuildResult {
  const jsonInputs = new Map(workspace.inputs.filter((input) =>
    input.state === "present" && isJsonModulePath(input.path)).map((input) => [input.path, input]));
  const moduleResolver = createTypeScriptProjectResolver(workspace, [...inputs, ...jsonInputs.values()]);
  const inputByPath = new Map(inputs.map((input) => [input.path, input]));
  const { affectedPaths: affectedByModuleSideEffects, isInStaticCycle } = createTypeScriptModuleSideEffects(inputByPath, facts, moduleResolver);
  const inspectedJson = new Set<string>();
  const admittedJson: WorkspaceInput[] = [];
  const jsonKeys = new Map<string, Set<string>>();
  for (const file of facts) {
    const source = inputByPath.get(file.path);
    if (source === undefined || file.parseFailures.length > 0) continue;
    for (const fact of importFactsFor(file)) {
      if (matchingImportProfiles(profiles, fact).length === 0) continue;
      if (fact.constantSpecifier === "module-initialization" && isInStaticCycle(file.path)) continue;
      const target = moduleResolver.resolveImport(fact, source).workspacePath;
      const json = target === undefined ? undefined : jsonInputs.get(target);
      if (json === undefined || inspectedJson.has(json.path)) continue;
      inspectedJson.add(json.path);
      const read = readBoundedWorkspaceUtf8(json, workspace.identity.root, 2 * 1024 * 1024);
      if (!("buffer" in read)) continue;
      try {
        const value: unknown = JSON.parse(read.buffer.toString("utf8").replace(/^\uFEFF/u, ""));
        jsonKeys.set(json.path, new Set(value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.keys(value) : []));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        continue;
      }
      inputByPath.set(json.path, json);
      admittedJson.push(json);
    }
    for (const read of file.staticFileReads) {
      const json = read.parsedJson ? jsonInputs.get(read.targetPath) : undefined;
      if (json !== undefined) inputByPath.set(json.path, json);
    }
  }
  const wasmPaths = new Set(facts.flatMap(file =>
    file.staticFileReads.filter(read => read.wasm !== undefined).map(read => read.targetPath)));
  if (wasmPaths.size > 0) {
    for (const input of workspace.inputs) {
      if (input.state === "present" && wasmPaths.has(input.path)) inputByPath.set(input.path, input);
    }
  }
  const unsafeResourceReaders = affectedByModuleSideEffects(facts.some(file => file.staticFileReads.some(read => read.moduleRelative))
    ? facts.filter(file => file.resourceReadApisMayChange).map(file => file.path) : []);
  const unsafeWasmUrlReaders = affectedByModuleSideEffects(wasmPaths.size > 0
    ? facts.filter(file => file.workspaceWasmApiChanges?.url).map(file => file.path) : []);
  const unsafeWasmReaders = affectedByModuleSideEffects(wasmPaths.size > 0
    ? facts.filter(file => file.workspaceWasmApiChanges?.runtime || file.workspaceWasmApiChanges?.url).map(file => file.path)
    : []);
  const context: BuildContext = {
    builder: selectAnalysisGraphBuilder(
      workspace,
      profiles,
      options.analysisContextId,
      options.builder,
      options.additionalSnapshotKeys
    ),
    workspace,
    profiles,
    inputByPath,
    moduleResolver,
    affectedByModuleSideEffects,
    isInStaticCycle,
    unsafeResourceReaders,
    unsafeWasmReaders,
    unsafeWasmUrlReaders,
    jsonKeys,
    fileEntities: new Map(),
    moduleEntities: new Map(),
    testEntities: new Map(),
    symbolEntities: new Map(),
    symbolDeclarations: new Map(),
    classMembers: new Map(),
    objectMembers: new Map(),
    exportMaps: new Map(),
    commonJsExports: new Map(),
    commonJsEsmNames: new Map(),
    commonJsValues: new Map(),
    nodeGuardedCommonJs: new Set(facts.filter(file => file.commonJsNodeGuarded).map(file => file.path)),
    commonJsWrites: commonJsMutationScope(facts, inputByPath, moduleResolver, affectedByModuleSideEffects),
    commonJsParentEffects: affectedByModuleSideEffects(facts.filter(file => file.commonJsParentWrite).map(file => file.path)),
    typeExportMaps: new Map(),
    ambiguousValueExports: new Map(),
    ambiguousTypeExports: new Map(),
    ambiguousImportBindings: new Map(),
    ...(options.relationDiagnostics === undefined
      ? {}
      : { relationDiagnostics: options.relationDiagnostics })
  };
  let unknownRelations = addStructure(context, [...inputs, ...admittedJson], facts);
  unknownRelations += addReExports(context, facts);
  const imports = addImports(context, facts);
  unknownRelations += imports.unknownRelations;
  addStaticFileReads(context, facts);
  const recoveredUnsupportedCalls = new Map<string, number>();
  const nonSqlDispatchSites = new Set<string>();
  unknownRelations += addCalls(context, facts, imports.bindings, recoveredUnsupportedCalls,
    options.sqlDispatchCandidates ?? new Set(), nonSqlDispatchSites);
  return { graph: context.builder.build(), unknownRelations, recoveredUnsupportedCalls,
    nonSqlDispatchSites,
    jsonModulePaths: admittedJson.map((input) => input.path) };
}
