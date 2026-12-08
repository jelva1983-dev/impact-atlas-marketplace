import path from "node:path";

import ts from "typescript";

import type { SourceLocation } from "../../core/domain/index.js";
import { normalizeWorkspaceRelativePath } from
  "../../core/workspace/bounded-workspace-file.js";
import type {
  NextjsLinkageSource,
  NextjsProjectFact,
  NextjsRuntime
} from "./nextjs-route-action-test-linkage-types.js";

const SUPPORTED_NEXT_MAJORS = new Set([14, 15, 16]);
const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"];
const ROUTE_FILE = /^route\.(?:ts|js)$/u;

export interface FunctionModel {
  readonly path: string;
  readonly name: string;
  readonly async: boolean;
  readonly inline: boolean;
  readonly functionDirective: boolean;
  readonly mutated: boolean;
  readonly location: SourceLocation;
}

interface ExportSpec {
  readonly exportedName: string;
  readonly localName: string;
  readonly moduleSpecifier?: string;
}

interface ImportSpec {
  readonly importedName: string;
  readonly moduleSpecifier: string;
}

export interface ModuleModel {
  readonly source: NextjsLinkageSource;
  readonly sourceFile: ts.SourceFile;
  readonly functions: ReadonlyMap<string, FunctionModel>;
  readonly inlineActions: readonly FunctionModel[];
  readonly exports: ReadonlyMap<string, readonly ExportSpec[]>;
  readonly imports: ReadonlyMap<string, ImportSpec>;
  readonly fileUseServer: boolean;
  readonly fileUseClient: boolean;
  readonly runtime: NextjsRuntime;
}

export interface ResolvedExport {
  readonly model: FunctionModel;
  readonly exportedName: string;
}

export interface RouteCandidate {
  readonly project: NextjsProjectFact;
  readonly appRoot: string;
  readonly module: ModuleModel;
  readonly template?: string;
  readonly issue?:
    | "PRIVATE_SEGMENT"
    | "INTERCEPTING_SEGMENT"
    | "PARALLEL_SEGMENT"
    | "INVALID_TEMPLATE";
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function normalizedSourcePath(value: string): string | undefined {
  return normalizeWorkspaceRelativePath(value);
}

function scriptKind(value: string): ts.ScriptKind {
  switch (path.posix.extname(value).toLowerCase()) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function location(sourceFile: ts.SourceFile, node: ts.Node): SourceLocation {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    path: sourceFile.fileName,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function modifiers(node: ts.Node): readonly ts.Modifier[] {
  return ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return modifiers(node).some((modifier) => modifier.kind === kind);
}

function directiveSet(statements: readonly ts.Statement[]): ReadonlySet<string> {
  const result = new Set<string>();
  for (const statement of statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isStringLiteral(statement.expression)
    ) {
      break;
    }
    result.add(statement.expression.text);
  }
  return result;
}

function firstUseServerDirective(
  body: ts.ConciseBody | undefined
): boolean {
  return body !== undefined &&
    ts.isBlock(body) &&
    body.statements[0] !== undefined &&
    ts.isExpressionStatement(body.statements[0]) &&
    ts.isStringLiteral(body.statements[0].expression) &&
    body.statements[0].expression.text === "use server";
}

function functionModel(
  sourceFile: ts.SourceFile,
  node: ts.FunctionLikeDeclaration,
  name: string,
  inline: boolean
): FunctionModel {
  return {
    path: sourceFile.fileName,
    name,
    async: hasModifier(node, ts.SyntaxKind.AsyncKeyword),
    inline,
    functionDirective: firstUseServerDirective(node.body),
    mutated: false,
    location: location(sourceFile, node)
  };
}

function addExport(
  exports: Map<string, ExportSpec[]>,
  spec: ExportSpec
): void {
  const entries = exports.get(spec.exportedName) ?? [];
  exports.set(spec.exportedName, [...entries, spec]);
}

function staticRuntime(
  statement: ts.VariableStatement
): NextjsRuntime | undefined {
  if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword)) return undefined;
  for (const declaration of statement.declarationList.declarations) {
    if (
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === "runtime" &&
      declaration.initializer !== undefined &&
      ts.isStringLiteralLike(declaration.initializer) &&
      (declaration.initializer.text === "nodejs" ||
        declaration.initializer.text === "edge")
    ) {
      return declaration.initializer.text;
    }
  }
  return undefined;
}

export function parseModules(
  sources: readonly NextjsLinkageSource[]
): ReadonlyMap<string, ModuleModel> {
  const modules = new Map<string, ModuleModel>();
  for (const source of sources) {
    const normalized = normalizedSourcePath(source.path);
    if (
      normalized === undefined ||
      !SCRIPT_EXTENSIONS.includes(path.posix.extname(normalized).toLowerCase())
    ) {
      continue;
    }
    const normalizedSource = { ...source, path: normalized };
    const sourceFile = ts.createSourceFile(
      normalized,
      source.content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind(normalized)
    );
    const functions = new Map<string, FunctionModel>();
    const inlineActions: FunctionModel[] = [];
    const exports = new Map<string, ExportSpec[]>();
    const imports = new Map<string, ImportSpec>();
    const mutatedNames = new Set<string>();
    let runtime: NextjsRuntime = "unknown";

    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) &&
        ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const moduleSpecifier = statement.moduleSpecifier.text;
        const clause = statement.importClause;
        if (clause?.name !== undefined) {
          imports.set(clause.name.text, {
            importedName: "default",
            moduleSpecifier
          });
        }
        if (
          clause?.namedBindings !== undefined &&
          ts.isNamedImports(clause.namedBindings)
        ) {
          for (const element of clause.namedBindings.elements) {
            imports.set(element.name.text, {
              importedName: element.propertyName?.text ?? element.name.text,
              moduleSpecifier
            });
          }
        }
      }

      if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
        const name = statement.name.text;
        functions.set(name, functionModel(sourceFile, statement, name, false));
        if (hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
          !hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
          addExport(exports, { exportedName: name, localName: name });
        }
      }

      if (ts.isVariableStatement(statement)) {
        runtime = staticRuntime(statement) ?? runtime;
        for (const declaration of statement.declarationList.declarations) {
          if (
            !ts.isIdentifier(declaration.name) ||
            declaration.initializer === undefined ||
            (
              !ts.isArrowFunction(declaration.initializer) &&
              !ts.isFunctionExpression(declaration.initializer)
            )
          ) {
            continue;
          }
          const name = declaration.name.text;
          functions.set(
            name,
            functionModel(sourceFile, declaration.initializer, name, false)
          );
          if (hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
            !hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) {
            addExport(exports, { exportedName: name, localName: name });
          }
        }
      }

      if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause)
      ) {
        const moduleSpecifier =
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined;
        for (const element of statement.exportClause.elements) {
          addExport(exports, {
            exportedName: element.name.text,
            localName: element.propertyName?.text ?? element.name.text,
            ...(moduleSpecifier === undefined ? {} : { moduleSpecifier })
          });
        }
      }
    }

    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        ts.isIdentifier(node.left)
      ) {
        mutatedNames.add(node.left.text);
      } else if (
        (
          ts.isPrefixUnaryExpression(node) ||
          ts.isPostfixUnaryExpression(node)
        ) &&
        (
          node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken
        ) &&
        ts.isIdentifier(node.operand)
      ) {
        mutatedNames.add(node.operand.text);
      }
      let model: FunctionModel | undefined;
      if (
        ts.isFunctionDeclaration(node) &&
        node.name !== undefined &&
        node.parent !== sourceFile
      ) {
        model = functionModel(sourceFile, node, node.name.text, true);
      } else if (
        (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
        ts.isVariableDeclaration(node.parent) &&
        ts.isIdentifier(node.parent.name) &&
        node.parent.parent.parent.parent !== sourceFile
      ) {
        model = functionModel(sourceFile, node, node.parent.name.text, true);
      }
      if (model?.functionDirective === true) inlineActions.push(model);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    for (const [name, model] of functions) {
      if (mutatedNames.has(name)) {
        functions.set(name, { ...model, mutated: true });
      }
    }
    const normalizedInlineActions = inlineActions.map((model) =>
      mutatedNames.has(model.name) ? { ...model, mutated: true } : model
    );
    if (mutatedNames.has("runtime")) runtime = "unknown";
    const fileDirectives = directiveSet(sourceFile.statements);
    modules.set(normalized, {
      source: normalizedSource,
      sourceFile,
      functions,
      inlineActions: normalizedInlineActions.sort((left, right) =>
        left.location.startLine - right.location.startLine
      ),
      exports,
      imports,
      fileUseServer: fileDirectives.has("use server"),
      fileUseClient: fileDirectives.has("use client"),
      runtime
    });
  }
  return modules;
}

function resolveModulePath(
  fromPath: string,
  moduleSpecifier: string,
  modules: ReadonlyMap<string, ModuleModel>
): string | undefined {
  if (!moduleSpecifier.startsWith(".")) return undefined;
  const raw = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromPath), moduleSpecifier)
  );
  const extension = path.posix.extname(raw);
  const base = [".js", ".mjs"].includes(extension)
    ? raw.slice(0, -extension.length)
    : raw;
  return [
    raw,
    ...SCRIPT_EXTENSIONS.map((candidate) => `${base}${candidate}`),
    ...SCRIPT_EXTENSIONS.map((candidate) => `${base}/index${candidate}`)
  ].find((candidate) => modules.has(candidate));
}

export function resolveExport(
  modules: ReadonlyMap<string, ModuleModel>,
  modulePath: string,
  exportedName: string,
  maxDepth: number,
  seen = new Set<string>()
): ResolvedExport | undefined {
  if (maxDepth < 0) return undefined;
  const key = `${modulePath}\u0000${exportedName}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const module = modules.get(modulePath);
  const specs = module?.exports.get(exportedName);
  if (module === undefined || specs === undefined || specs.length !== 1) {
    return undefined;
  }
  const spec = specs[0] as ExportSpec;
  if (spec.moduleSpecifier !== undefined) {
    const target = resolveModulePath(modulePath, spec.moduleSpecifier, modules);
    return target === undefined
      ? undefined
      : resolveExport(modules, target, spec.localName, maxDepth - 1, seen);
  }
  const local = module.functions.get(spec.localName);
  if (local !== undefined) return { model: local, exportedName };
  const imported = module.imports.get(spec.localName);
  if (imported === undefined) return undefined;
  const target = resolveModulePath(
    modulePath,
    imported.moduleSpecifier,
    modules
  );
  return target === undefined
    ? undefined
    : resolveExport(
      modules,
      target,
      imported.importedName,
      maxDepth - 1,
      seen
    );
}

export function resolveImportedFunction(
  modules: ReadonlyMap<string, ModuleModel>,
  modulePath: string,
  localName: string,
  maxDepth: number
): ResolvedExport | undefined {
  const imported = modules.get(modulePath)?.imports.get(localName);
  if (imported === undefined) return undefined;
  const target = resolveModulePath(
    modulePath,
    imported.moduleSpecifier,
    modules
  );
  return target === undefined
    ? undefined
    : resolveExport(
      modules,
      target,
      imported.importedName,
      maxDepth
    );
}

function majorFrom(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/^[~^<>=\s]*v?([0-9]+)(?:\.|$)/u);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

function json(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function rootFor(packagePath: string): string {
  const root = path.posix.dirname(packagePath);
  return root === "." ? "" : root;
}

function under(root: string, value: string): boolean {
  return root === "" || value === root || value.startsWith(`${root}/`);
}

export function discoverNextProjects(
  sources: readonly NextjsLinkageSource[]
): readonly NextjsProjectFact[] {
  const normalizedSources = sources.flatMap((source) => {
    const normalized = normalizedSourcePath(source.path);
    return normalized === undefined ? [] : [{ ...source, path: normalized }];
  });
  const locks = new Map(
    normalizedSources
      .filter((source) => path.posix.basename(source.path) === "package-lock.json")
      .map((source) => [rootFor(source.path), source])
  );
  const projects: NextjsProjectFact[] = [];
  for (const source of normalizedSources) {
    if (path.posix.basename(source.path) !== "package.json") continue;
    const packageJson = json(source.content);
    if (packageJson === undefined) continue;
    const dependencyRecords = [
      record(packageJson.dependencies),
      record(packageJson.devDependencies),
      record(packageJson.peerDependencies)
    ].filter((entry): entry is Record<string, unknown> => entry !== undefined);
    const declarations = dependencyRecords
      .map((entry) => entry.next)
      .filter((entry) => entry !== undefined);
    if (declarations.length === 0) continue;
    const root = rootFor(source.path);
    const declaredMajors = new Set(
      declarations.map(majorFrom).filter((entry): entry is number =>
        entry !== undefined
      )
    );
    const lock = locks.get(root);
    const lockJson = lock === undefined ? undefined : json(lock.content);
    const packages = record(lockJson?.packages);
    const lockedMajors = new Set<number>();
    if (packages !== undefined) {
      for (const [packagePath, metadata] of Object.entries(packages)) {
        if (packagePath === "node_modules/next") {
          const major = majorFrom(record(metadata)?.version);
          if (major !== undefined) lockedMajors.add(major);
        }
      }
    }
    const allMajors = new Set([...declaredMajors, ...lockedMajors]);
    const packageMajor = lockedMajors.size === 1
      ? [...lockedMajors][0] as number
      : null;
    const packageVersionStatus =
      allMajors.size > 1 || lockedMajors.size > 1
        ? "conflicting" as const
        : packageMajor === null
          ? "unknown" as const
          : SUPPORTED_NEXT_MAJORS.has(packageMajor)
            ? "known" as const
            : "unsupported" as const;
    const appRoots = [
      root === "" ? "app" : `${root}/app`,
      root === "" ? "src/app" : `${root}/src/app`
    ].filter((candidate) =>
      normalizedSources.some((entry) => entry.path.startsWith(`${candidate}/`))
    );
    const hasConfig = normalizedSources.some((entry) =>
      under(root, entry.path) &&
      path.posix.dirname(entry.path) === (root === "" ? "." : root) &&
      /^next\.config\.(?:js|mjs|cjs|ts)$/u.test(path.posix.basename(entry.path))
    );
    projects.push({
      projectId: `${root === "" ? "root" : root}:next`,
      root,
      packageFamily: "next",
      packageMajor,
      packageVersionStatus,
      appRoots: [...new Set(appRoots)].sort(compare),
      routeConfigStatus: hasConfig
        ? "unknown_config_present"
        : "default_only"
    });
  }
  return projects.sort((left, right) => compare(left.projectId, right.projectId));
}

export interface TestFrameworkRootFact {
  readonly root: string;
  readonly supported: boolean;
}

export function discoverTestFrameworkRoots(
  sources: readonly NextjsLinkageSource[]
): readonly TestFrameworkRootFact[] {
  const packageNames = new Set([
    "vitest", "jest", "@playwright/test", "cypress"
  ]);
  const locks = sources.flatMap((source) => {
    const normalized = normalizedSourcePath(source.path);
    return normalized !== undefined &&
      path.posix.basename(normalized) === "package-lock.json"
      ? [{ ...source, path: normalized, root: rootFor(normalized) }]
      : [];
  }).sort((left, right) => compare(left.root, right.root));
  return locks.map((source) => {
    const packages = record(json(source.content)?.packages);
    return {
      root: source.root,
      supported: packages !== undefined && Object.keys(packages).some((entry) =>
        [...packageNames].some((name) => entry === `node_modules/${name}`)
      )
    };
  });
}

function routeTemplate(
  appRoot: string,
  routePath: string,
  maxSegments: number,
  maxBytes: number
): Pick<RouteCandidate, "template" | "issue"> {
  const relative = path.posix.relative(appRoot, path.posix.dirname(routePath));
  const segments = relative === "." ? [] : relative.split("/");
  if (segments.length > maxSegments) return { issue: "INVALID_TEMPLATE" };
  const output: string[] = [];
  for (const segment of segments) {
    if (/^\(.+\)$/u.test(segment)) continue;
    if (segment.startsWith("_")) return { issue: "PRIVATE_SEGMENT" };
    if (segment.startsWith("@")) return { issue: "PARALLEL_SEGMENT" };
    if (/^\(\.{1,3}\)/u.test(segment)) {
      return { issue: "INTERCEPTING_SEGMENT" };
    }
    if (
      !/^(?:[\p{L}\p{N}._-]+|\[[\p{L}\p{N}_-]+\]|\[\.\.\.[\p{L}\p{N}_-]+\]|\[\[\.\.\.[\p{L}\p{N}_-]+\]\])$/u
        .test(segment)
    ) {
      return { issue: "INVALID_TEMPLATE" };
    }
    output.push(segment);
  }
  const template = `/${output.join("/")}`;
  return Buffer.byteLength(template, "utf8") <= maxBytes
    ? { template }
    : { issue: "INVALID_TEMPLATE" };
}

export function routeCandidates(
  projects: readonly NextjsProjectFact[],
  modules: ReadonlyMap<string, ModuleModel>,
  maxSegments: number,
  maxBytes: number
): readonly RouteCandidate[] {
  const candidates: RouteCandidate[] = [];
  for (const project of projects) {
    for (const appRoot of project.appRoots) {
      for (const module of modules.values()) {
        if (
          module.source.path.startsWith(`${appRoot}/`) &&
          ROUTE_FILE.test(path.posix.basename(module.source.path))
        ) {
          candidates.push({
            project,
            appRoot,
            module,
            ...routeTemplate(
              appRoot,
              module.source.path,
              maxSegments,
              maxBytes
            )
          });
        }
      }
    }
  }
  return candidates.sort((left, right) =>
    compare(left.module.source.path, right.module.source.path)
  );
}
