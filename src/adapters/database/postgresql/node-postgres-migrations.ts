import path from "node:path";
import ts from "typescript";
import type { AtlasGraphExtensionContext } from "../../../core/application/atlas-graph-extension.js";
import { moduleKey } from "../../../core/application/graph-keys.js";
import type { EntityId, Evidence, SourceLocation } from "../../../core/domain/index.js";
import { bindLocalSource, importsFunction, localInitializer, locationOf, nodesOf } from "../../../core/extraction/local-node-source.js";
import { normalizeWorkspaceRelativePath } from "../../../core/workspace/bounded-workspace-file.js";
import type { PostgresMigrationDiscoveryInput, PostgresMigrationDiscoveryOptions } from "./postgres-migration-types.js";
import { discoverPostgresMigrations } from "./postgres-migration-discovery.js";
import { migrationSetIdentityHash } from "./postgres-source-intent-reducer.js";
import type { SupabaseProjectDiscovery } from "./supabase-project-types.js";

const fsPromises = ["node:fs/promises", "fs/promises"];
const sourcePath = /\.[cm]?[jt]sx?$/iu;
export const NODE_POSTGRES_MIGRATION_LINK_VERSION = "0.2.0";
const extractorId = "node-postgres-migration-link";

interface MigrationExecutionSite {
  readonly invocation: SourceLocation;
  readonly sqlArgument: SourceLocation;
}
interface NodePostgresMigrationProject extends SupabaseProjectDiscovery {
  readonly executionSites: readonly MigrationExecutionSite[];
}

function isPgParameter(checker: ts.TypeChecker, expression: ts.Expression): boolean {
  if (!ts.isIdentifier(expression)) return false;
  const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
  const type = declaration && ts.isParameter(declaration) ? declaration.type : undefined;
  if (!type || !ts.isTypeReferenceNode(type)) return false;
  const name = type.typeName;
  if (ts.isIdentifier(name)) return ["Client", "PoolClient"].some(member => importsFunction(checker, name, ["pg"], member));
  if (!ts.isIdentifier(name.left) || !["Client", "PoolClient"].includes(name.right.text)) return false;
  let node: ts.Node | undefined = checker.getSymbolAtLocation(name.left)?.declarations?.[0];
  if (!node || (!ts.isImportClause(node) && !ts.isNamespaceImport(node))) return false;
  while (node && !ts.isImportDeclaration(node)) node = node.parent;
  return !!node && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "pg";
}

function unbox(expression: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression)) expression = expression.expression;
  return expression;
}

function migrationDirectory(checker: ts.TypeChecker, expression: ts.Expression): string | undefined {
  const sorted = unbox(localInitializer(checker, unbox(expression)));
  if (!ts.isCallExpression(sorted) || !ts.isPropertyAccessExpression(sorted.expression) ||
      sorted.expression.name.text !== "sort" || sorted.arguments.length > 0) return undefined;
  let reading = unbox(sorted.expression.expression);
  if (ts.isCallExpression(reading) && ts.isPropertyAccessExpression(reading.expression) && reading.expression.name.text === "filter") {
    const filter = reading.arguments[0];
    if (!filter || !ts.isArrowFunction(filter) || ts.isBlock(filter.body) || filter.parameters.length !== 1) return undefined;
    const predicate = unbox(filter.body);
    if (!ts.isCallExpression(predicate) || !ts.isPropertyAccessExpression(predicate.expression) ||
        predicate.expression.name.text !== "endsWith" || !ts.isIdentifier(predicate.expression.expression) ||
        checker.getSymbolAtLocation(predicate.expression.expression) !== checker.getSymbolAtLocation(filter.parameters[0]!.name) ||
        predicate.arguments.length !== 1 || !ts.isStringLiteralLike(predicate.arguments[0]!) ||
        predicate.arguments[0]!.text !== ".sql") return undefined;
    reading = unbox(reading.expression.expression);
  }
  if (!ts.isCallExpression(reading) || !importsFunction(checker, reading.expression, fsPromises, "readdir") ||
      reading.arguments.length !== 1 || !ts.isStringLiteralLike(reading.arguments[0]!)) return undefined;
  return normalizeWorkspaceRelativePath(reading.arguments[0]!.text);
}

function declaredDirectories(sources: readonly { readonly path: string; readonly content: string }[]): ReadonlyMap<string, MigrationExecutionSite[]> {
  const directories = new Map<string, MigrationExecutionSite[]>();
  const manifests = new Set(sources.filter(source => path.posix.basename(source.path) === "package.json")
    .map(source => path.posix.dirname(source.path)));
  for (const source of sources) {
    if (!sourcePath.test(source.path) || !/["']pg["']/u.test(source.content) ||
        !/\breaddir\b/u.test(source.content) || !/\breadFile\b/u.test(source.content)) continue;
    const { file, checker } = bindLocalSource(source.path, source.content);
    for (const node of nodesOf(file)) {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) ||
          node.expression.name.text !== "query" || !isPgParameter(checker, node.expression.expression) ||
          !node.arguments[0]) continue;
      const read = unbox(localInitializer(checker, unbox(node.arguments[0])));
      if (!ts.isCallExpression(read) || !importsFunction(checker, read.expression, fsPromises, "readFile") || !read.arguments[0]) continue;
      const filename = unbox(read.arguments[0]);
      if (!ts.isBinaryExpression(filename) || filename.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
          !ts.isStringLiteralLike(filename.left) || !filename.left.text.endsWith("/") || !ts.isIdentifier(filename.right)) continue;
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isFunctionLike(parent)) break;
        if (!ts.isForOfStatement(parent) || !ts.isVariableDeclarationList(parent.initializer)) continue;
        const entry = parent.initializer.declarations[0];
        if (!entry || !ts.isIdentifier(entry.name) || checker.getSymbolAtLocation(entry.name) !== checker.getSymbolAtLocation(filename.right)) continue;
        const directory = migrationDirectory(checker, parent.expression);
        if (directory === undefined || directory === "" ||
            normalizeWorkspaceRelativePath(filename.left.text.slice(0, -1)) !== directory) break;
        let packageDir = path.posix.dirname(source.path);
        while (packageDir !== "." && !manifests.has(packageDir)) packageDir = path.posix.dirname(packageDir);
        // A nested package may be started from its own cwd. Determine which
        // admitted migration directory actually exists before accepting it.
        const candidates = [...new Set([directory, path.posix.join(packageDir, directory)])]
          .filter(candidate => sources.some(entry => path.posix.dirname(entry.path) === candidate && entry.path.endsWith(".sql")));
        const onlyDirectory = candidates.length === 1 ? candidates[0] : undefined;
        if (onlyDirectory !== undefined) {
          const sites = directories.get(onlyDirectory) ?? [];
          sites.push({ invocation: locationOf(node), sqlArgument: locationOf(unbox(node.arguments[0])) });
          directories.set(onlyDirectory, sites);
        }
        break;
      }
    }
  }
  return directories;
}

export function discoverNodePostgresMigrations(
  inputs: readonly PostgresMigrationDiscoveryInput[],
  sources: readonly { readonly path: string; readonly content: string }[],
  options: PostgresMigrationDiscoveryOptions,
  alreadyClaimed: ReadonlySet<string>
): NodePostgresMigrationProject[] {
  // Supply path-only SQL entries so the detector never needs to scan SQL text
  // to guess whether a JavaScript loader actually selects those files.
  const sourcePaths = [...sources, ...inputs.filter(input => input.state === "present" && input.path.endsWith(".sql"))
    .map(input => ({ path: input.path, content: "" }))];
  const projects: NodePostgresMigrationProject[] = [];
  const directories = declaredDirectories(sourcePaths);
  for (const directory of [...directories.keys()].sort()) {
    const migrations = inputs.filter(input => path.posix.dirname(input.path) === directory &&
      input.path.endsWith(".sql") && !alreadyClaimed.has(input.path))
      .sort((left, right) => left.path < right.path ? -1 : left.path === right.path ? 0 : 1);
    if (migrations.length === 0) continue;
    const result = discoverPostgresMigrations(migrations, { ...options, explicitPostgresPaths: migrations.map(input => input.path) });
    const byPath = new Map(result.migrations.map(analysis => [analysis.path, analysis]));
    const descriptors = migrations.filter(input => input.state === "present").map((input, index) => {
      const analysis = byPath.get(input.path);
      return { path: input.path, name: path.posix.basename(input.path), ordinal: index + 1,
        version: String(index + 1).padStart(6, "0"), contentHash: input.contentHash,
        ...(analysis === undefined ? {} : { analysis }) };
    });
    projects.push({
      rootPath: directory,
      dialect: "postgresql",
      executionSites: directories.get(directory) ?? [],
      migrations: descriptors,
      migrationSetHash: migrationSetIdentityHash(directory, descriptors),
      migrationSetStatus: result.complete ? "static_snapshot_verified" : "candidate",
      driftStatus: "not_checked", issues: [], postgresIssues: result.issues, complete: result.complete
    });
  }
  return projects;
}

export function contributeNodePostgresMigrationLinks(
  { builder, workspace, profiles, databaseObjects }: AtlasGraphExtensionContext,
  projects: readonly NodePostgresMigrationProject[]
): void {
  const nodeProfiles = profiles.filter(profile => profile.target === "node");
  if (projects.length === 0 || nodeProfiles.length === 0) return;
  const identity = workspace.identity;
  const evidence = (location: SourceLocation, detail: string): Evidence[] => nodeProfiles.map(profile => ({
    kind: "inferred", confidence: "may", profile: profile.id, revision: identity.revision,
    extractorId, extractorVersion: NODE_POSTGRES_MIGRATION_LINK_VERSION,
    location, detail, provenance: "static_source", sourceTruthClass: "SOURCE_STATIC_DERIVATION",
    validFrom: identity.generatedAt, stale: false
  }));
  const objectsByMigration = new Map<string, Array<{ id: EntityId; location: SourceLocation }>>();
  for (const { object, entity, catalog } of databaseObjects) {
    if (catalog.layer !== "source_intent" || catalog.adapter.dialect !== "postgresql") continue;
    for (const item of object.evidence) {
      if (!item.location || item.stale || item.confidence !== "confirmed") continue;
      const entries = objectsByMigration.get(item.location.path) ?? [];
      entries.push({ id: entity.id, location: item.location });
      objectsByMigration.set(item.location.path, entries);
    }
  }
  const existingMigrations = new Map([...builder.entitiesOfKind("migration")].flatMap(entity =>
    typeof entity.attributes.path === "string" ? [[entity.attributes.path, entity] as const] : []));
  const argumentKey = (file: unknown, line: unknown, column: unknown) => JSON.stringify([file, line, column]);
  const querySites = new Map<string, Array<{ id: EntityId; profile: string }>>();
  for (const entity of builder.entitiesOfKind("query")) {
    const { apiName, dynamicReason, path, startLine, startColumn, profileId } = entity.attributes;
    if (apiName !== "query" || dynamicReason !== "nonliteral" || typeof profileId !== "string") continue;
    const key = argumentKey(path, startLine, startColumn);
    const sites = querySites.get(key) ?? [];
    sites.push({ id: entity.id, profile: profileId });
    querySites.set(key, sites);
  }
  for (const project of projects) {
    const sources = project.executionSites.flatMap(site => {
      const { invocation, sqlArgument } = site;
      const module = builder.findEntityByKey(moduleKey(identity.projectId, invocation.path));
      const queries = querySites.get(argumentKey(sqlArgument.path, sqlArgument.startLine, sqlArgument.startColumn));
      return module ? [{ module, invocation, queries }] : [];
    });
    if (sources.length === 0) continue;
    for (const file of project.migrations) {
      const migration = existingMigrations.get(file.path) ?? builder.addEntity({
        key: [identity.projectId, extractorId, file.path].join(":"),
        kind: "migration", name: file.path,
        attributes: { path: file.path, contentHash: file.contentHash, sourceTruthClass: "SOURCE_MIGRATION" }
      });
      for (const source of sources) {
        const witness = evidence(source.invocation, "A Node PostgreSQL loader reads and submits migration files selected by this workspace-relative directory.");
        builder.addEdge({ source: source.module.id, target: migration.id, relation: "executes",
          evidence: witness });
        for (const query of source.queries ?? []) {
          const matching = witness.filter(item => item.profile === query.profile);
          if (matching.length > 0) builder.addEdge({
            source: query.id, target: migration.id, relation: "executes", evidence: matching
          });
        }
      }
      for (const target of objectsByMigration.get(file.path) ?? []) {
        builder.addEdge({ source: migration.id, target: target.id, relation: "migrates",
          evidence: evidence(target.location, "The PostgreSQL source catalog traces this object to the indexed migration.") });
      }
    }
  }
}
