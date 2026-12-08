import path from "node:path";
import ts from "typescript";
import {
  isAdmittedPostgresIdentifier,
  isRedactedPostgresRelation,
  isSecretLikePostgresIdentifier,
  matchesPostgresRelationName,
  redactedPostgresIdentifier
} from "./postgres-redacted-identifiers.js";
import { createStaticStringReader } from "../../../core/extraction/static-string-expression.js";
import { assigned, visitBounded } from "../../../core/extraction/typescript-callable-values.js";
import { finiteObjectShapes } from "../../../core/extraction/typescript-object-shapes.js";

import {
  canonicalDatabaseJson,
  compareCodePoints,
  freezeDatabaseValue,
  type DatabaseJsonValue
} from "../../../core/database/canonical-database-json.js";
import {
  createApplicationDatabaseReferenceAnalysis,
  type ApplicationDatabaseReferenceAnalysis,
  type UnboundApplicationDatabaseReferenceAnalysis
} from "../../../core/database/application-database-reference.js";
import type {
  DatabaseCatalogObject
} from "../../../core/database/database-ir.js";
import type { AnalysisProfile, SourceLocation } from
  "../../../core/domain/index.js";
import { sha256, stableId } from "../../../core/infrastructure/hash.js";
import { applicationQueryAppliesToProfile } from
  "../../../core/extraction/application-query-profile.js";
import {
  parsePostgrestSelectReferences
} from "./postgrest-select-reference-parser.js";
import {
  SUPABASE_JS_APPLICATION_CAPABILITIES,
  SUPABASE_JS_APPLICATION_LINKAGE_ID,
  SUPABASE_JS_APPLICATION_LINKAGE_VERSION,
  type SupabaseApplicationCallFact,
  type SupabaseApplicationCapability,
  type SupabaseApplicationCoverage,
  type SupabaseApplicationDiagnostic,
  type SupabaseApplicationDatabaseReferenceFact,
  type SupabaseApplicationDatabaseReferenceTerminalState,
  type SupabaseApplicationLinkageInput,
  type SupabaseApplicationLinkageLimits,
  type SupabaseApplicationLinkageResult,
  type SupabaseApplicationOperation,
  type SupabaseApplicationSource,
  type SupabaseAuthEvidence,
  type SupabaseClientFact,
  type SupabaseCredentialClass,
  type SupabaseDerivedContext,
  type SupabasePackageFamily,
  type SupabaseRuntimeSurface,
  type SupabaseSecurityControlReference
} from "./supabase-js-application-linkage-types.js";

export type * from "./supabase-js-application-linkage-types.js";

const DEFAULT_LIMITS = {
  maxPackages: 64,
  maxFactories: 2_000,
  maxWrappers: 5_000,
  maxWrapperDepth: 8,
  maxClients: 10_000,
  maxAliases: 20_000,
  maxCalls: 25_000,
  maxDatabaseReferences: 25_000,
  maxChainLength: 32,
  maxTargets: 50_000,
  maxSelectBytes: 32_768,
  maxSelectTokens: 8_192,
  maxSelectDepth: 12,
  maxSelectRelations: 256,
  maxRpcCandidates: 128,
  maxEvidence: 16,
  maxDiagnostics: 2_000,
  maxLinks: 50_000,
  maxSerializedBytes: 32 * 1024 * 1024,
  maxAggregateWork: 500_000
} as const;
type ResolvedLimits = Required<SupabaseApplicationLinkageLimits>;
const HARD_MULTIPLIER = 4;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/u;
const SECRET_LIKE = /(?:api[_-]?key|credential|jwt[_-]?secret|password|private[_-]?key|secret[_-]?key|token)/iu;

interface ImportBinding {
  readonly specifier: string;
  readonly imported: string;
  readonly namespace: boolean;
}

interface ExportBinding {
  readonly local: string;
  readonly specifier?: string;
}

interface FunctionBinding {
  readonly name: string;
  readonly node: ts.FunctionLikeDeclaration;
  readonly parameters: readonly string[];
  readonly parameterNodes: readonly ts.ParameterDeclaration[];
  readonly returns: readonly ts.Expression[];
}

type TypeBinding = ts.TypeAliasDeclaration | ts.InterfaceDeclaration;

interface ModuleState {
  readonly source: SupabaseApplicationSource;
  readonly sourceFile: ts.SourceFile;
  readonly moduleId: string;
  readonly imports: ReadonlyMap<string, ImportBinding>;
  readonly literalImportBindings: ReadonlyMap<string, ReadonlyMap<ts.VariableDeclaration, ImportBinding>>;
  readonly exports: ReadonlyMap<string, ExportBinding>;
  readonly variables: ReadonlyMap<string, ts.Expression>;
  readonly functions: ReadonlyMap<string, FunctionBinding>;
  readonly types: ReadonlyMap<string, TypeBinding>;
  readonly useClient: boolean;
  readonly serverOnly: boolean;
}

interface PackageVersion {
  readonly major: number | null;
  readonly status: "known" | "unknown" | "conflicting";
}

interface PackageScan {
  readonly versions: ReadonlyMap<SupabasePackageFamily, PackageVersion>;
  readonly work: number;
  readonly truncated: boolean;
}

interface FactoryProvenance {
  readonly packageFamily: SupabasePackageFamily;
  readonly factory: string;
  readonly legacy: boolean;
  readonly version: PackageVersion;
}

interface ClientResolution {
  readonly fact: SupabaseClientFact;
  readonly sourceComplete: boolean;
  readonly factoryCall?: ts.CallExpression;
}

interface ExpressionReference {
  readonly module: ModuleState;
  readonly expression: ts.Expression;
  readonly propertyPath?: readonly string[];
}

interface ResolutionEnvironment {
  readonly values: ReadonlyMap<string, ExpressionReference>;
  readonly chain: readonly string[];
}

interface ChainStep {
  readonly name: string;
  readonly arguments: readonly ts.Expression[];
  readonly call: ts.CallExpression;
}

interface EnclosingParameter {
  readonly module: ModuleState;
  readonly functionName: string;
  readonly parameterName: string;
  readonly parameterIndex: number;
  readonly parameter: ts.ParameterDeclaration;
  readonly propertyPath: readonly string[];
}

interface CallerFact {
  readonly module: ModuleState;
  readonly call: ts.CallExpression;
}

interface AnalysisState {
  readonly input: SupabaseApplicationLinkageInput;
  readonly limits: ResolvedLimits;
  readonly modules: ReadonlyMap<string, ModuleState>;
  readonly packages: ReadonlyMap<SupabasePackageFamily, PackageVersion>;
  readonly coverage: Map<SupabaseApplicationCapability, SupabaseApplicationCoverage["status"]>;
  readonly clients: Map<string, SupabaseClientFact>;
  readonly clientResolutions: Map<string, ClientResolution | null>;
  readonly parameterClients: Map<string, ClientResolution | null>;
  readonly callersByFunction: Map<string, CallerFact[]>;
  readonly moduleResolutions: ReadonlyMap<string, string>;
  readonly calls: SupabaseApplicationCallFact[];
  readonly databaseReferences: SupabaseApplicationDatabaseReferenceFact[];
  readonly diagnostics: SupabaseApplicationDiagnostic[];
  work: number;
  factories: number;
  wrappers: number;
  aliases: number;
  targets: number;
  links: number;
  truncated: boolean;
}

const FACTORIES: Readonly<Record<SupabasePackageFamily, ReadonlySet<string>>> = {
  "@supabase/supabase-js": new Set(["createClient"]),
  "@supabase/ssr": new Set(["createBrowserClient", "createServerClient"]),
  "@supabase/auth-helpers-nextjs": new Set([
    "createClientComponentClient",
    "createMiddlewareClient",
    "createPagesBrowserClient",
    "createPagesServerClient",
    "createRouteHandlerClient",
    "createServerActionClient",
    "createServerComponentClient"
  ])
};

function resolveLimits(
  requested: SupabaseApplicationLinkageLimits | undefined
): ResolvedLimits {
  const result = {} as Record<keyof ResolvedLimits, number>;
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ResolvedLimits)[]) {
    const fallback = DEFAULT_LIMITS[key];
    const value = requested?.[key] ?? fallback;
    const hardMaximum = key === "maxAggregateWork"
      ? 20_000_000
      : key === "maxLinks"
        ? 1_000_000
        : key === "maxSerializedBytes"
          ? 256 * 1024 * 1024
          : fallback * HARD_MULTIPLIER;
    if (
      !Number.isSafeInteger(value) ||
      value <= 0 ||
      value > hardMaximum
    ) {
      throw new TypeError("Supabase application-linkage limits are invalid.");
    }
    result[key] = value;
  }
  return result as ResolvedLimits;
}

function degrade(
  state: AnalysisState,
  capabilities: readonly SupabaseApplicationCapability[],
  status: SupabaseApplicationCoverage["status"] = "partial"
): void {
  const rank = { supported: 0, partial: 1, unsupported: 2, failed: 3 } as const;
  for (const capability of capabilities) {
    const prior = state.coverage.get(capability) ?? "failed";
    if (rank[status] > rank[prior]) {
      state.coverage.set(capability, status);
    }
  }
}

function applyCatalogTypeCoverage(state: AnalysisState): void {
  const upstream = new Map(state.input.catalog.coverage.map((entry) => [
    entry.subject,
    entry.status
  ]));
  const propagate = (
    subject: string,
    capabilities: readonly SupabaseApplicationCapability[]
  ): void => {
    const status = upstream.get(subject) ?? "failed";
    if (status !== "supported") {
      degrade(state, capabilities, status);
    }
  };
  propagate("source_intent.columns", [
    "catalog_linkage",
    "nested_select_dependencies"
  ]);
  propagate("source_intent.functions", [
    "catalog_linkage",
    "rpc_resolution"
  ]);
  propagate("source_intent.enum_labels", [
    "final_application_linkage_summary"
  ]);
  propagate("source_intent.types", [
    "final_application_linkage_summary"
  ]);
  propagate("source_intent.type_dependencies", [
    "catalog_linkage"
  ]);
}

function consume(
  state: AnalysisState,
  amount: number,
  capabilities: readonly SupabaseApplicationCapability[]
): boolean {
  state.work += amount;
  if (state.work <= state.limits.maxAggregateWork) {
    return true;
  }
  state.truncated = true;
  degrade(state, capabilities, "failed");
  addDiagnostic(
    state,
    "SUPABASE_APPLICATION_WORK_LIMIT",
    "AGGREGATE_WORK_LIMIT",
    "error"
  );
  return false;
}

function addDiagnostic(
  state: AnalysisState,
  code: string,
  reasonCode: string,
  severity: SupabaseApplicationDiagnostic["severity"],
  callId?: string
): void {
  if (state.diagnostics.length >= state.limits.maxDiagnostics) {
    state.truncated = true;
    degrade(state, ["final_application_linkage_summary"], "failed");
    return;
  }
  if (!state.diagnostics.some((entry) =>
    entry.code === code &&
    entry.reasonCode === reasonCode &&
    entry.callId === callId
  )) {
    state.diagnostics.push({
      code,
      reasonCode,
      severity,
      ...(callId === undefined ? {} : { callId })
    });
  }
}

function markTruncated(
  state: AnalysisState,
  capabilities: readonly SupabaseApplicationCapability[],
  code: string,
  reasonCode: string
): void {
  state.truncated = true;
  degrade(state, capabilities, "failed");
  addDiagnostic(state, code, reasonCode, "error");
}

function moduleId(value: string): string {
  return stableId("supabase-module", value);
}

function symbolId(module: ModuleState, value: string): string {
  return stableId("supabase-symbol", `${module.source.path}\u0000${value}`);
}

function safeLocation(module: ModuleState, node: ts.Node): SourceLocation {
  const start = module.sourceFile.getLineAndCharacterOfPosition(
    node.getStart(module.sourceFile)
  );
  const end = module.sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    path: module.source.path,
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1
  };
}

function scriptKind(value: string): ts.ScriptKind {
  const extension = path.posix.extname(value).toLowerCase();
  if (extension === ".tsx") return ts.ScriptKind.TSX;
  if (extension === ".jsx") return ts.ScriptKind.JSX;
  if ([".js", ".mjs", ".cjs"].includes(extension)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function nullishExpression(expression: ts.Expression): boolean {
  const value = unwrap(expression);
  return value.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(value) && value.text === "undefined") ||
    ts.isVoidExpression(value);
}

function bindingPath(
  binding: ts.BindingName,
  name: string
): readonly string[] | undefined {
  if (ts.isIdentifier(binding)) {
    return binding.text === name ? [] : undefined;
  }
  if (!ts.isObjectBindingPattern(binding)) return undefined;
  for (const element of binding.elements) {
    const nested = bindingPath(element.name, name);
    if (nested === undefined) continue;
    if (element.dotDotDotToken !== undefined) return nested;
    const property = element.propertyName;
    const key = property !== undefined &&
      (ts.isIdentifier(property) || ts.isStringLiteralLike(property))
      ? property.text
      : ts.isIdentifier(element.name)
        ? element.name.text
        : undefined;
    return key === undefined ? undefined : [key, ...nested];
  }
  return undefined;
}

function bindParameterReferences(
  values: Map<string, ExpressionReference>,
  module: ModuleState,
  binding: ts.BindingName,
  argument: ts.Expression,
  propertyPath: readonly string[] = []
): void {
  if (ts.isIdentifier(binding)) {
    values.set(binding.text, {
      module,
      expression: argument,
      ...(propertyPath.length === 0 ? {} : { propertyPath })
    });
    return;
  }
  if (!ts.isObjectBindingPattern(binding)) return;
  for (const element of binding.elements) {
    const property = element.propertyName;
    const key = property !== undefined &&
      (ts.isIdentifier(property) || ts.isStringLiteralLike(property))
      ? property.text
      : ts.isIdentifier(element.name)
        ? element.name.text
        : undefined;
    const nextPath = element.dotDotDotToken !== undefined || key === undefined
      ? propertyPath
      : [...propertyPath, key];
    bindParameterReferences(
      values,
      module,
      element.name,
      argument,
      nextPath
    );
  }
}

function lexicalInitializer(
  identifier: ts.Identifier,
  rejectOtherBindings = false
): {
  readonly found: boolean;
  readonly initializer?: ts.Expression;
  readonly propertyPath?: readonly string[];
  readonly type?: ts.TypeNode;
  readonly declaration?: ts.VariableDeclaration;
} {
  let current: ts.Node = identifier;
  while (current.parent !== undefined) {
    const container = current.parent;
    if (rejectOtherBindings && (
      ts.isFunctionLike(container) || ts.isCaseBlock(container) ||
      (ts.isCatchClause(container) && container.variableDeclaration !== undefined &&
        bindingPath(container.variableDeclaration.name, identifier.text) !== undefined) ||
      ((ts.isForStatement(container) || ts.isForInStatement(container) || ts.isForOfStatement(container)) &&
        container.initializer !== undefined && ts.isVariableDeclarationList(container.initializer) &&
        container.initializer.declarations.some((declaration) =>
          bindingPath(declaration.name, identifier.text) !== undefined))
    )) return { found: true };
    if (ts.isBlock(container) || ts.isSourceFile(container)) {
      if (rejectOtherBindings && container.statements.some((statement) =>
        (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
        statement.name?.text === identifier.text
      )) return { found: true };
      const declarations = container.statements.flatMap((statement) =>
        ts.isVariableStatement(statement)
          ? statement.declarationList.declarations.flatMap((declaration) => {
              const propertyPath = bindingPath(
                declaration.name,
                identifier.text
              );
              return propertyPath === undefined
                ? []
                : [{ declaration, propertyPath }];
            })
          : []
      );
      if (declarations.length > 0) {
        const preceding = declarations
          .filter(({ declaration }) =>
            declaration.getStart() < identifier.getStart()
          )
          .at(-1);
        return preceding?.declaration.initializer === undefined
          ? { found: true }
          : {
              found: true,
              declaration: preceding.declaration,
              initializer: preceding.declaration.initializer,
              propertyPath: preceding.propertyPath,
              ...(preceding.declaration.type === undefined
                ? {}
                : { type: preceding.declaration.type })
            };
      }
    }
    current = container;
  }
  return { found: false };
}

function returnedExpressions(
  node: ts.FunctionLikeDeclaration
): readonly ts.Expression[] {
  if (node.body === undefined) return [];
  if (!ts.isBlock(node.body)) return [node.body];
  const returned: ts.Expression[] = [];
  const visit = (current: ts.Node): void => {
    if (current !== node.body && ts.isFunctionLike(current)) return;
    if (ts.isReturnStatement(current)) {
      if (current.expression !== undefined) returned.push(current.expression);
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node.body);
  return returned.sort((left, right) => left.getStart() - right.getStart());
}

function functionName(
  declaration: ts.VariableDeclaration
): string | undefined {
  return ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
}

function collectLiteralImports(sourceFile: ts.SourceFile): ModuleState["literalImportBindings"] {
  const bindings = new Map<string, Map<ts.VariableDeclaration, ImportBinding>>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined &&
        ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)) {
      let awaitImport = node.initializer;
      while (ts.isParenthesizedExpression(awaitImport)) awaitImport = awaitImport.expression;
      if (ts.isAwaitExpression(awaitImport)) {
        const call = unwrap(awaitImport.expression);
        const specifier = ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword &&
          call.arguments.length === 1 && ts.isStringLiteralLike(call.arguments[0]!)
          ? call.arguments[0].text : undefined;
        if (specifier !== undefined) {
          const add = (local: string, imported: string, namespace: boolean): void => {
            const declarations = bindings.get(local) ?? new Map<ts.VariableDeclaration, ImportBinding>();
            declarations.set(node, { specifier, imported, namespace });
            bindings.set(local, declarations);
          };
          if (ts.isIdentifier(node.name)) add(node.name.text, "*", true);
          else if (ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
              if (element.initializer !== undefined || element.dotDotDotToken !== undefined ||
                  !ts.isIdentifier(element.name)) continue;
              const imported = element.propertyName === undefined ? element.name.text : typeMemberName(element.propertyName);
              if (imported !== undefined) add(element.name.text, imported, false);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  if (/\bimport\s*\(/u.test(sourceFile.text)) visit(sourceFile);
  return bindings;
}

function literalImportAt(module: ModuleState, value: ts.Expression): ImportBinding | undefined {
  const base = ts.isPropertyAccessExpression(value) ? value.expression : value;
  if (!ts.isIdentifier(base)) return undefined;
  const matching = module.literalImportBindings.get(base.text);
  if (matching === undefined) return undefined;
  const declaration = lexicalInitializer(base, true).declaration;
  const binding = declaration === undefined ? undefined : matching.get(declaration);
  if (binding === undefined) return undefined;
  if (ts.isPropertyAccessExpression(value)) {
    return binding.namespace && ts.isIdentifier(value.name)
      ? { ...binding, imported: value.name.text, namespace: false } : undefined;
  }
  return binding.namespace ? undefined : binding;
}

function parseModule(source: SupabaseApplicationSource): ModuleState {
  const normalizedPath = source.path.replaceAll("\\", "/");
  if (
    normalizedPath.startsWith("/") ||
    normalizedPath.split("/").includes("..")
  ) {
    throw new TypeError("Supabase application source path is not admitted.");
  }
  const sourceFile = ts.createSourceFile(
    normalizedPath,
    source.content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(normalizedPath)
  );
  const imports = new Map<string, ImportBinding>();
  const exports = new Map<string, ExportBinding>();
  const variables = new Map<string, ts.Expression>();
  const functions = new Map<string, FunctionBinding>();
  const types = new Map<string, TypeBinding>();
  let useClient = false;
  let serverOnly = false;
  for (const statement of sourceFile.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isStringLiteral(statement.expression) &&
      statement.expression.text === "use client"
    ) {
      useClient = true;
    }
    if (ts.isImportDeclaration(statement) &&
      ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const specifier = statement.moduleSpecifier.text;
      serverOnly ||= specifier === "server-only";
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          imports.set(element.name.text, {
            specifier,
            imported: element.propertyName?.text ?? element.name.text,
            namespace: false
          });
        }
      } else if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        imports.set(bindings.name.text, {
          specifier,
          imported: "*",
          namespace: true
        });
      }
    } else if (ts.isExportDeclaration(statement) &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)) {
      const specifier =
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : undefined;
      for (const element of statement.exportClause.elements) {
        exports.set(element.name.text, {
          local: element.propertyName?.text ?? element.name.text,
          ...(specifier === undefined ? {} : { specifier })
        });
      }
    } else if (
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined
    ) {
      const name = statement.name.text;
      const returns = returnedExpressions(statement);
      functions.set(name, {
        name,
        node: statement,
        parameters: statement.parameters.map((parameter) =>
          ts.isIdentifier(parameter.name) ? parameter.name.text : ""
        ),
        parameterNodes: [...statement.parameters],
        returns
      });
      if (statement.modifiers?.some((item) =>
        item.kind === ts.SyntaxKind.ExportKeyword
      )) {
        exports.set(name, { local: name });
      }
    } else if (ts.isVariableStatement(statement)) {
      const exported = statement.modifiers?.some((item) =>
        item.kind === ts.SyntaxKind.ExportKeyword
      ) ?? false;
      for (const declaration of statement.declarationList.declarations) {
        const name = functionName(declaration);
        if (name === undefined || declaration.initializer === undefined) {
          continue;
        }
        variables.set(name, declaration.initializer);
        const initial = unwrap(declaration.initializer);
        if (ts.isArrowFunction(initial) || ts.isFunctionExpression(initial)) {
          const returns = returnedExpressions(initial);
          functions.set(name, {
            name,
            node: initial,
            parameters: initial.parameters.map((parameter) =>
              ts.isIdentifier(parameter.name) ? parameter.name.text : ""
            ),
            parameterNodes: [...initial.parameters],
            returns
          });
        }
        if (exported) exports.set(name, { local: name });
      }
    } else if (
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    ) {
      types.set(statement.name.text, statement);
      if (statement.modifiers?.some((item) =>
        item.kind === ts.SyntaxKind.ExportKeyword
      )) {
        exports.set(statement.name.text, { local: statement.name.text });
      }
    }
  }
  return {
    source,
    sourceFile,
    moduleId: moduleId(normalizedPath),
    imports,
    literalImportBindings: collectLiteralImports(sourceFile),
    exports,
    variables,
    functions,
    types,
    useClient,
    serverOnly
  };
}

function resolveLocalModule(
  state: Pick<AnalysisState, "modules" | "moduleResolutions">,
  from: string,
  specifier: string
): ModuleState | undefined {
  const admitted = state.moduleResolutions.get(
    `${from}\u0000${specifier}`
  );
  if (admitted !== undefined) return state.modules.get(admitted);
  if (!specifier.startsWith(".")) return undefined;
  const base = path.posix.normalize(
    path.posix.join(path.posix.dirname(from), specifier)
  );
  const candidates = [
    base,
    ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
      .map((extension) => `${base}${extension}`),
    ...[".ts", ".tsx", ".js", ".jsx"].map((extension) =>
      `${base}/index${extension}`
    )
  ];
  return candidates.map((candidate) => state.modules.get(candidate))
    .find((candidate) => candidate !== undefined);
}

function packageMajor(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = value.match(/(?:^|[^\d])(\d+)(?:\.|$)/u);
  return match === null ? undefined : Number(match[1]);
}

function packageVersions(
  sources: readonly SupabaseApplicationSource[],
  limits: ResolvedLimits
): PackageScan {
  const found = new Map<SupabasePackageFamily, Set<number>>();
  const unknown = new Set<SupabasePackageFamily>();
  let packageOccurrences = 0;
  let work = 0;
  let truncated = false;
  for (const family of Object.keys(FACTORIES) as SupabasePackageFamily[]) {
    found.set(family, new Set());
  }
  for (const source of sources.filter((entry) =>
    /(?:^|\/)package(?:-lock)?\.json$/u.test(entry.path)
  )) {
    if (truncated) break;
    if (
      Buffer.byteLength(source.content, "utf8") >
      limits.maxSerializedBytes
    ) {
      truncated = true;
      break;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(source.content);
    } catch {
      continue;
    }
    const visit = (value: unknown, key?: string, depth = 0): void => {
      work += 1;
      if (
        truncated ||
        work > limits.maxAggregateWork ||
        depth > 8 ||
        value === null
      ) {
        truncated ||= work > limits.maxAggregateWork;
        return;
      }
      if (key !== undefined && key in FACTORIES) {
        packageOccurrences += 1;
        if (packageOccurrences > limits.maxPackages) {
          truncated = true;
          return;
        }
        const family = key as SupabasePackageFamily;
        const version = packageMajor(
          typeof value === "string"
            ? value
            : (value as Record<string, unknown>).version
        );
        if (version === undefined) unknown.add(family);
        else found.get(family)?.add(version);
      }
      if (typeof value !== "object") return;
      for (const [childKey, child] of Object.entries(
        value as Record<string, unknown>
      )) {
        if (truncated) break;
        const normalizedKey = childKey.startsWith("node_modules/")
          ? childKey.slice("node_modules/".length)
          : childKey;
        visit(child, normalizedKey, depth + 1);
      }
    };
    visit(parsed);
  }
  const versions = new Map(
    (Object.keys(FACTORIES) as SupabasePackageFamily[]).map((family) => {
      const majors = found.get(family) ?? new Set();
      return [family, {
        major: majors.size === 1 ? [...majors][0] as number : null,
        status: majors.size > 1
          ? "conflicting" as const
          : majors.size === 1 && !unknown.has(family)
            ? "known" as const
            : "unknown" as const
      }];
    })
  );
  return { versions, work, truncated };
}

function supportedVersion(
  provenance: FactoryProvenance
): boolean {
  if (provenance.version.status !== "known") return false;
  if (provenance.packageFamily === "@supabase/supabase-js") {
    return provenance.version.major === 2;
  }
  if (provenance.packageFamily === "@supabase/ssr") {
    return provenance.version.major === 0 ||
      provenance.version.major === 1;
  }
  return provenance.version.major === 0;
}

function factoryFromImport(
  state: AnalysisState,
  module: ModuleState,
  expression: ts.Expression
): FactoryProvenance | undefined {
  const value = unwrap(expression);
  const literal = literalImportAt(module, value);
  if (literal !== undefined) {
    if (!Object.hasOwn(FACTORIES, literal.specifier)) return undefined;
    const family = literal.specifier as SupabasePackageFamily;
    return FACTORIES[family].has(literal.imported) ? countedFactory(state, family, literal.imported) : undefined;
  }
  if (
    ts.isPropertyAccessExpression(value) &&
    ts.isIdentifier(value.expression)
  ) {
    if (lexicallyShadowed(module, value.expression)) return undefined;
    const binding = module.imports.get(value.expression.text);
    if (
      binding?.namespace === true &&
      binding.specifier in FACTORIES &&
      FACTORIES[binding.specifier as SupabasePackageFamily].has(
        value.name.text
      )
    ) {
      const family = binding.specifier as SupabasePackageFamily;
      return countedFactory(state, family, value.name.text);
    }
  }
  if (!ts.isIdentifier(value)) return undefined;
  if (lexicallyShadowed(module, value)) return undefined;
  const resolved = factoryForSymbol(
    state,
    module,
    value.text,
    0,
    new Set()
  );
  return resolved === undefined
    ? undefined
    : countedFactory(state, resolved.family, resolved.name);
}

function directlyDeclares(
  statements: ts.NodeArray<ts.Statement>,
  name: string
): boolean {
  return statements.some((statement) => {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name?.text === name
    ) {
      return true;
    }
    return ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some((declaration) =>
        bindingPath(declaration.name, name) !== undefined
      );
  });
}

function lexicallyShadowed(
  module: ModuleState,
  identifier: ts.Identifier
): boolean {
  if (!module.imports.has(identifier.text)) return false;
  let current: ts.Node | undefined = identifier.parent;
  while (current !== undefined) {
    if (current === module.sourceFile) {
      return directlyDeclares(module.sourceFile.statements, identifier.text);
    }
    if (
      ts.isFunctionLike(current) &&
      current.parameters.some((parameter) =>
        ts.isIdentifier(parameter.name) &&
        parameter.name.text === identifier.text
      )
    ) {
      return true;
    }
    if (
      ts.isBlock(current) &&
      directlyDeclares(current.statements, identifier.text)
    ) {
      return true;
    }
    if (
      ts.isCatchClause(current) &&
      current.variableDeclaration !== undefined &&
      ts.isIdentifier(current.variableDeclaration.name) &&
      current.variableDeclaration.name.text === identifier.text
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

function countedFactory(
  state: AnalysisState,
  family: SupabasePackageFamily,
  importedName: string
): FactoryProvenance | undefined {
  if (!FACTORIES[family].has(importedName)) return undefined;
  state.factories += 1;
  if (state.factories > state.limits.maxFactories) {
    markTruncated(
      state,
      ["factory_provenance"],
      "SUPABASE_APPLICATION_FACTORY_LIMIT",
      "FACTORY_LIMIT"
    );
    return undefined;
  }
  return {
    packageFamily: family,
    factory: importedName,
    legacy: family === "@supabase/auth-helpers-nextjs",
    version: state.packages.get(family) ?? {
      major: null,
      status: "unknown"
    }
  };
}

function factoryForSymbol(
  state: AnalysisState,
  module: ModuleState,
  name: string,
  depth: number,
  seen: Set<string>
): { readonly family: SupabasePackageFamily; readonly name: string } |
undefined {
  if (depth > state.limits.maxWrapperDepth) {
    degrade(state, ["wrapper_propagation"]);
    addDiagnostic(
      state,
      "SUPABASE_APPLICATION_WRAPPER_DEPTH_FRONTIER",
      "WRAPPER_DEPTH_FRONTIER",
      "warning"
    );
    return undefined;
  }
  const key = `${module.source.path}\u0000${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const imported = module.imports.get(name);
  if (imported !== undefined) {
    if (
      imported.specifier in FACTORIES &&
      FACTORIES[imported.specifier as SupabasePackageFamily].has(
        imported.imported
      )
    ) {
      return {
        family: imported.specifier as SupabasePackageFamily,
        name: imported.imported
      };
    }
    const target = resolveLocalModule(
      state,
      module.source.path,
      imported.specifier
    );
    if (target !== undefined) {
      const exported = target.exports.get(imported.imported);
      if (exported?.specifier !== undefined &&
        exported.specifier in FACTORIES) {
        return {
          family: exported.specifier as SupabasePackageFamily,
          name: exported.local
        };
      }
      return factoryForSymbol(
        state,
        target,
        exported?.local ?? imported.imported,
        depth + 1,
        seen
      );
    }
  }
  const exported = module.exports.get(name);
  if (exported?.specifier !== undefined && exported.specifier in FACTORIES) {
    return {
      family: exported.specifier as SupabasePackageFamily,
      name: exported.local
    };
  }
  if (exported !== undefined) {
    return factoryForSymbol(
      state,
      module,
      exported.local,
      depth + 1,
      seen
    );
  }
  return undefined;
}

function resolveExportedSymbol(
  state: AnalysisState,
  module: ModuleState,
  exported: string,
  depth: number,
  seen: Set<string>
): { readonly module: ModuleState; readonly name: string } | undefined {
  if (depth > state.limits.maxWrapperDepth) {
    degrade(state, ["wrapper_propagation"]);
    addDiagnostic(
      state,
      "SUPABASE_APPLICATION_WRAPPER_DEPTH_FRONTIER",
      "WRAPPER_DEPTH_FRONTIER",
      "warning"
    );
    return undefined;
  }
  const key = `${module.source.path}\u0000${exported}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const binding = module.exports.get(exported);
  if (binding === undefined) {
    return module.variables.has(exported) ||
      module.functions.has(exported) ||
      module.types.has(exported)
      ? { module, name: exported }
      : undefined;
  }
  if (binding.specifier === undefined) {
    return { module, name: binding.local };
  }
  const target = resolveLocalModule(
    state,
    module.source.path,
    binding.specifier
  );
  return target === undefined
    ? undefined
    : resolveExportedSymbol(state, target, binding.local, depth + 1, seen);
}

function resolveImportedSymbol(
  state: AnalysisState,
  module: ModuleState,
  name: string,
  depth: number
): { readonly module: ModuleState; readonly name: string } | undefined {
  const binding = module.imports.get(name);
  if (binding === undefined) {
    return undefined;
  }
  const target = resolveLocalModule(
    state,
    module.source.path,
    binding.specifier
  );
  return target === undefined
    ? undefined
    : resolveExportedSymbol(
      state,
      target,
      binding.imported,
      depth + 1,
      new Set()
    );
}

function typeMemberName(node: ts.PropertyName): string | undefined {
  return ts.isIdentifier(node) || ts.isStringLiteralLike(node)
    ? node.text
    : undefined;
}

function callableBinding(
  state: AnalysisState,
  module: ModuleState,
  expression: ts.Expression,
  _depth: number
): { readonly module: ModuleState; readonly binding: FunctionBinding } |
undefined {
  const callable = callableSymbol(state, module, expression);
  const binding = callable?.module.functions.get(callable.name);
  return callable === undefined || binding === undefined ? undefined : { module: callable.module, binding };
}

function unanimousExpressionFamily(
  expressions: readonly ts.Expression[],
  resolveFamily: (expression: ts.Expression) =>
    SupabasePackageFamily | undefined
): SupabasePackageFamily | undefined {
  const substantive = expressions.filter((expression) =>
    !nullishExpression(expression)
  );
  if (substantive.length === 0) return undefined;
  const families = substantive.map(resolveFamily);
  return families.every((family) =>
    family !== undefined && family === families[0]
  ) ? families[0] : undefined;
}

function factoryFamilyFromExpression(
  state: AnalysisState,
  module: ModuleState,
  expression: ts.Expression,
  depth: number,
  seen: Set<string>
): SupabasePackageFamily | undefined {
  if (depth > state.limits.maxWrapperDepth) return undefined;
  const value = unwrap(expression);
  if (ts.isCallExpression(value)) {
    const callee = unwrap(value.expression);
    if (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression)
    ) {
      const imported = module.imports.get(callee.expression.text);
      if (
        imported?.namespace === true &&
        imported.specifier in FACTORIES &&
        FACTORIES[imported.specifier as SupabasePackageFamily].has(
          callee.name.text
        )
      ) return imported.specifier as SupabasePackageFamily;
    }
    if (ts.isIdentifier(callee)) {
      const exact = lexicallyShadowed(module, callee)
        ? undefined
        : factoryForSymbol(
          state,
          module,
          callee.text,
          0,
          new Set()
        );
      if (exact !== undefined) return exact.family;
    }
    const callable = callableBinding(state, module, callee, depth);
    if (callable !== undefined && callable.binding.returns.length > 0) {
      const key = `${callable.module.source.path}\u0000${callable.binding.name}`;
      if (seen.has(key)) return undefined;
      const next = new Set(seen);
      next.add(key);
      return unanimousExpressionFamily(
        callable.binding.returns,
        (returned) => factoryFamilyFromExpression(
          state,
          callable.module,
          returned,
          depth + 1,
          next
        )
      );
    }
    return undefined;
  }
  if (ts.isIdentifier(value)) {
    const exact = lexicallyShadowed(module, value)
      ? undefined
      : factoryForSymbol(
        state,
        module,
        value.text,
        0,
        new Set()
      );
    if (exact !== undefined) return exact.family;
    const initializer = lexicalInitializer(value).initializer ??
      module.variables.get(value.text);
    if (initializer !== undefined) {
      return factoryFamilyFromExpression(
        state,
        module,
        initializer,
        depth + 1,
        seen
      );
    }
    const imported = resolveImportedSymbol(state, module, value.text, 0);
    const importedInitializer = imported?.module.variables.get(
      imported.name
    );
    if (imported !== undefined && importedInitializer !== undefined) {
      return factoryFamilyFromExpression(
        state,
        imported.module,
        importedInitializer,
        depth + 1,
        seen
      );
    }
  }
  return undefined;
}

function typeQueryClientFamily(
  state: AnalysisState,
  module: ModuleState,
  query: ts.TypeQueryNode,
  propertyPath: readonly string[],
  depth: number,
  seen: Set<string>
): SupabasePackageFamily | undefined {
  if (!ts.isIdentifier(query.exprName)) return undefined;
  if (propertyPath.length === 0) {
    const expression = query.exprName as unknown as ts.Expression;
    const family = factoryFamilyFromExpression(
      state,
      module,
      expression,
      0,
      seen
    );
    if (family !== undefined) return family;
  }
  const imported = resolveImportedSymbol(
    state,
    module,
    query.exprName.text,
    0
  );
  const targetModule = imported?.module ?? module;
  const targetName = imported?.name ?? query.exprName.text;
  const binding = targetModule.functions.get(targetName);
  if (binding?.node.type !== undefined) {
    const family = typeNodeClientFamily(
      state,
      targetModule,
      binding.node.type,
      propertyPath,
      depth + 1,
      seen
    );
    if (family !== undefined) return family;
  }
  return binding === undefined
    ? undefined
    : unanimousExpressionFamily(
      binding.returns,
      (returned) => expressionClientFamily(
        state,
        targetModule,
        returned,
        propertyPath,
        depth + 1,
        seen
      )
    );
}

function typeBindingClientFamily(
  state: AnalysisState,
  module: ModuleState,
  binding: TypeBinding,
  propertyPath: readonly string[],
  depth: number,
  seen: Set<string>
): SupabasePackageFamily | undefined {
  if (ts.isTypeAliasDeclaration(binding)) {
    return typeNodeClientFamily(
      state,
      module,
      binding.type,
      propertyPath,
      depth + 1,
      seen
    );
  }
  if (propertyPath.length > 0) {
    const [head, ...tail] = propertyPath;
    for (const member of binding.members) {
      if (
        ts.isPropertySignature(member) &&
        member.type !== undefined &&
        typeMemberName(member.name) === head
      ) {
        return typeNodeClientFamily(
          state,
          module,
          member.type,
          tail,
          depth + 1,
          seen
        );
      }
    }
  }
  const inherited = binding.heritageClauses?.flatMap((clause) =>
    clause.types) ?? [];
  const families = inherited.flatMap((heritage) => {
    const family = typeNodeClientFamily(
      state,
      module,
      heritage,
      propertyPath,
      depth + 1,
      seen
    );
    return family === undefined ? [] : [family];
  });
  return new Set(families).size === 1 ? families[0] : undefined;
}

function typeNodePropertyPresence(
  state: AnalysisState,
  module: ModuleState,
  node: ts.TypeNode,
  propertyPath: readonly string[],
  depth: number,
  seen: Set<string>
): "present" | "absent" | "unknown" {
  if (propertyPath.length === 0) return "present";
  if (depth > state.limits.maxWrapperDepth * 2) return "unknown";
  if (ts.isParenthesizedTypeNode(node) || ts.isTypeOperatorNode(node)) {
    return typeNodePropertyPresence(
      state,
      module,
      node.type,
      propertyPath,
      depth + 1,
      seen
    );
  }
  if (ts.isTypeLiteralNode(node)) {
    const [head, ...tail] = propertyPath;
    const member = node.members.find((entry) =>
      ts.isPropertySignature(entry) && typeMemberName(entry.name) === head
    );
    if (member === undefined || !ts.isPropertySignature(member)) {
      return "absent";
    }
    return tail.length === 0
      ? "present"
      : member.type === undefined
        ? "unknown"
        : typeNodePropertyPresence(
          state,
          module,
          member.type,
          tail,
          depth + 1,
          seen
        );
  }
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    const presences = node.types.map((entry) => typeNodePropertyPresence(
      state,
      module,
      entry,
      propertyPath,
      depth + 1,
      seen
    ));
    if (presences.every((entry) => entry === "absent")) return "absent";
    return presences.some((entry) => entry === "present")
      ? "present"
      : "unknown";
  }
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) {
    return "unknown";
  }
  const name = node.typeName.text;
  const transparent = new Set([
    "Awaited", "Omit", "Partial", "Pick", "Promise", "Readonly", "Required"
  ]);
  if (transparent.has(name) && node.typeArguments?.[0] !== undefined) {
    return typeNodePropertyPresence(
      state,
      module,
      node.typeArguments[0],
      propertyPath,
      depth + 1,
      seen
    );
  }
  const resolved = resolveImportedSymbol(state, module, name, 0);
  const targetModule = resolved?.module ?? module;
  const targetName = resolved?.name ?? name;
  const key = `${targetModule.source.path}\u0000property:${targetName}\u0000` +
    propertyPath.join(".");
  if (seen.has(key)) return "unknown";
  const binding = targetModule.types.get(targetName);
  if (binding === undefined) return "unknown";
  const next = new Set(seen);
  next.add(key);
  if (ts.isTypeAliasDeclaration(binding)) {
    return typeNodePropertyPresence(
      state,
      targetModule,
      binding.type,
      propertyPath,
      depth + 1,
      next
    );
  }
  const [head, ...tail] = propertyPath;
  const member = binding.members.find((entry) =>
    ts.isPropertySignature(entry) && typeMemberName(entry.name) === head
  );
  if (member !== undefined && ts.isPropertySignature(member)) {
    return tail.length === 0
      ? "present"
      : member.type === undefined
        ? "unknown"
        : typeNodePropertyPresence(
          state,
          targetModule,
          member.type,
          tail,
          depth + 1,
          next
        );
  }
  return binding.heritageClauses === undefined ? "absent" : "unknown";
}

function typeNodeClientFamily(
  state: AnalysisState,
  module: ModuleState,
  node: ts.TypeNode,
  propertyPath: readonly string[],
  depth: number,
  seen: Set<string>
): SupabasePackageFamily | undefined {
  if (depth > state.limits.maxWrapperDepth * 2) return undefined;
  if (ts.isParenthesizedTypeNode(node) || ts.isTypeOperatorNode(node)) {
    return typeNodeClientFamily(
      state,
      module,
      node.type,
      propertyPath,
      depth + 1,
      seen
    );
  }
  if (ts.isUnionTypeNode(node)) {
    const substantive = node.types.filter((entry) =>
      entry.kind !== ts.SyntaxKind.UndefinedKeyword &&
      entry.kind !== ts.SyntaxKind.NullKeyword &&
      !(
        ts.isLiteralTypeNode(entry) &&
        entry.literal.kind === ts.SyntaxKind.NullKeyword
      )
    );
    const candidates = substantive.map((entry) => ({
      family: typeNodeClientFamily(
        state,
        module,
        entry,
        propertyPath,
        depth + 1,
        seen
      ),
      presence: typeNodePropertyPresence(
        state,
        module,
        entry,
        propertyPath,
        depth + 1,
        seen
      )
    }));
    const relevant = candidates.filter((entry) =>
      entry.presence !== "absent"
    );
    return relevant.length > 0 && relevant.every((entry) =>
      entry.family !== undefined && entry.family === relevant[0]?.family
    ) ? relevant[0]?.family : undefined;
  }
  if (ts.isIntersectionTypeNode(node)) {
    const families = node.types.flatMap((entry) => {
      const family = typeNodeClientFamily(
        state,
        module,
        entry,
        propertyPath,
        depth + 1,
        seen
      );
      return family === undefined ? [] : [family];
    });
    return new Set(families).size === 1 ? families[0] : undefined;
  }
  if (ts.isTypeLiteralNode(node)) {
    if (propertyPath.length === 0) return undefined;
    const [head, ...tail] = propertyPath;
    for (const member of node.members) {
      if (
        ts.isPropertySignature(member) &&
        member.type !== undefined &&
        typeMemberName(member.name) === head
      ) {
        return typeNodeClientFamily(
          state,
          module,
          member.type,
          tail,
          depth + 1,
          seen
        );
      }
    }
    return undefined;
  }
  if (ts.isTypeQueryNode(node)) {
    return typeQueryClientFamily(
      state,
      module,
      node,
      propertyPath,
      depth + 1,
      seen
    );
  }
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) {
    return undefined;
  }
  const name = node.typeName.text;
  const imported = module.imports.get(name);
  if (
    propertyPath.length === 0 &&
    imported?.specifier === "@supabase/supabase-js" &&
    imported.imported === "SupabaseClient"
  ) return "@supabase/supabase-js";
  const transparent = new Set([
    "Awaited", "Omit", "Partial", "Pick", "Promise", "Readonly", "Required"
  ]);
  if (transparent.has(name) && node.typeArguments?.[0] !== undefined) {
    return typeNodeClientFamily(
      state,
      module,
      node.typeArguments[0],
      propertyPath,
      depth + 1,
      seen
    );
  }
  if (name === "ReturnType" && node.typeArguments?.[0] !== undefined) {
    return typeNodeClientFamily(
      state,
      module,
      node.typeArguments[0],
      propertyPath,
      depth + 1,
      seen
    );
  }
  const resolved = resolveImportedSymbol(state, module, name, 0);
  const targetModule = resolved?.module ?? module;
  const targetName = resolved?.name ?? name;
  const key = `${targetModule.source.path}\u0000type:${targetName}\u0000` +
    propertyPath.join(".");
  if (seen.has(key)) return undefined;
  const binding = targetModule.types.get(targetName);
  if (binding === undefined) return undefined;
  const next = new Set(seen);
  next.add(key);
  return typeBindingClientFamily(
    state,
    targetModule,
    binding,
    propertyPath,
    depth + 1,
    next
  );
}

function objectLiteralProperty(
  object: ts.ObjectLiteralExpression,
  name: string
): readonly ts.Expression[] {
  const values: ts.Expression[] = [];
  for (const property of object.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      typeMemberName(property.name) === name
    ) values.push(property.initializer);
    else if (
      ts.isShorthandPropertyAssignment(property) &&
      property.name.text === name
    ) values.push(property.name);
    else if (ts.isSpreadAssignment(property)) values.push(property.expression);
  }
  return values;
}

function exactImportedCallable(
  module: ModuleState,
  expression: ts.Expression,
  specifier: string,
  importedName: string
): boolean {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) {
    const binding = module.imports.get(value.text);
    return !lexicallyShadowed(module, value) &&
      binding?.specifier === specifier &&
      binding.imported === importedName &&
      !binding.namespace;
  }
  if (
    ts.isPropertyAccessExpression(value) &&
    ts.isIdentifier(value.expression)
  ) {
    const binding = module.imports.get(value.expression.text);
    return binding?.specifier === specifier &&
      binding.namespace &&
      value.name.text === importedName;
  }
  return false;
}

function recognizedReactContextType(
  module: ModuleState,
  call: ts.CallExpression
): ts.TypeNode | undefined {
  if (
    !exactImportedCallable(module, call.expression, "react", "useContext") ||
    call.arguments.length !== 1
  ) return undefined;
  const context = unwrap(call.arguments[0] as ts.Expression);
  if (!ts.isIdentifier(context)) return undefined;
  const declaration = lexicalInitializer(context);
  const initializer = declaration.initializer ??
    module.variables.get(context.text);
  if (initializer === undefined) return undefined;
  const value = unwrap(initializer);
  return ts.isCallExpression(value) &&
      exactImportedCallable(module, value.expression, "react", "createContext")
    ? value.typeArguments?.[0]
    : undefined;
}

function expressionClientFamily(
  state: AnalysisState,
  module: ModuleState,
  expression: ts.Expression,
  propertyPath: readonly string[],
  depth: number,
  seen: Set<string>
): SupabasePackageFamily | undefined {
  if (depth > state.limits.maxWrapperDepth * 2) return undefined;
  if (ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)) {
    const asserted = typeNodeClientFamily(
      state,
      module,
      expression.type,
      propertyPath,
      depth + 1,
      seen
    );
    if (asserted !== undefined) return asserted;
  }
  const value = unwrap(expression);
  if (ts.isPropertyAccessExpression(value)) {
    return expressionClientFamily(
      state,
      module,
      value.expression,
      [value.name.text, ...propertyPath],
      depth + 1,
      seen
    );
  }
  if (ts.isObjectLiteralExpression(value)) {
    if (propertyPath.length === 0) return undefined;
    const [head, ...tail] = propertyPath;
    const families = objectLiteralProperty(value, head as string).flatMap(
      (candidate) => {
        const family = ts.isSpreadAssignment(candidate.parent)
          ? expressionClientFamily(
            state,
            module,
            candidate,
            propertyPath,
            depth + 1,
            seen
          )
          : expressionClientFamily(
            state,
            module,
            candidate,
            tail,
            depth + 1,
            seen
          );
        return family === undefined ? [] : [family];
      }
    );
    return new Set(families).size === 1 ? families.at(-1) : undefined;
  }
  if (ts.isConditionalExpression(value)) {
    return unanimousExpressionFamily(
      [value.whenTrue, value.whenFalse],
      (candidate) => expressionClientFamily(
          state,
          module,
          candidate,
          propertyPath,
          depth + 1,
          seen
        )
    );
  }
  if (
    ts.isBinaryExpression(value) &&
    (
      value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      value.operatorToken.kind === ts.SyntaxKind.BarBarToken
    )
  ) {
    return unanimousExpressionFamily(
      [value.left, value.right],
      (candidate) => expressionClientFamily(
          state,
          module,
          candidate,
          propertyPath,
          depth + 1,
          seen
        )
    );
  }
  if (ts.isCallExpression(value)) {
    const contextType = recognizedReactContextType(module, value);
    if (contextType !== undefined) {
      const family = typeNodeClientFamily(
        state,
        module,
        contextType,
        propertyPath,
        depth + 1,
        seen
      );
      if (family !== undefined) return family;
    }
    if (propertyPath.length === 0) {
      const direct = factoryFamilyFromExpression(
        state,
        module,
        value,
        0,
        seen
      );
      if (direct !== undefined) return direct;
    }
    const callable = callableBinding(
      state,
      module,
      value.expression,
      depth
    );
    if (callable?.binding.node.type !== undefined) {
      const family = typeNodeClientFamily(
        state,
        callable.module,
        callable.binding.node.type,
        propertyPath,
        depth + 1,
        seen
      );
      if (family !== undefined) return family;
    }
    return callable === undefined
      ? undefined
      : unanimousExpressionFamily(
        callable.binding.returns,
        (returned) => expressionClientFamily(
          state,
          callable.module,
          returned,
          propertyPath,
          depth + 1,
          seen
        )
      );
  }
  if (!ts.isIdentifier(value)) return undefined;
  const lexical = lexicalInitializer(value);
  const combinedPath = [
    ...(lexical.propertyPath ?? []),
    ...propertyPath
  ];
  if (lexical.type !== undefined) {
    const family = typeNodeClientFamily(
      state,
      module,
      lexical.type,
      combinedPath,
      depth + 1,
      seen
    );
    if (family !== undefined) return family;
  }
  const initializer = lexical.initializer ?? module.variables.get(value.text);
  if (initializer !== undefined) {
    return expressionClientFamily(
      state,
      module,
      initializer,
      combinedPath,
      depth + 1,
      seen
    );
  }
  const parameter = enclosingParameter(module, value, value.text);
  if (parameter?.parameter.type !== undefined) {
    const family = typeNodeClientFamily(
      state,
      module,
      parameter.parameter.type,
      [...parameter.propertyPath, ...propertyPath],
      depth + 1,
      seen
    );
    if (family !== undefined) return family;
  }
  const imported = resolveImportedSymbol(state, module, value.text, 0);
  const importedInitializer = imported?.module.variables.get(imported.name);
  return imported === undefined || importedInitializer === undefined
    ? undefined
    : expressionClientFamily(
      state,
      imported.module,
      importedInitializer,
      propertyPath,
      depth + 1,
      seen
    );
}

function literalText(reference: ExpressionReference | undefined):
string | undefined {
  if (reference === undefined) return undefined;
  const value = unwrap(reference.expression);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

function objectProperty(
  reference: ExpressionReference | undefined,
  names: readonly string[]
): ExpressionReference | undefined {
  if (reference === undefined) return undefined;
  let expression = unwrap(reference.expression);
  let module = reference.module;
  for (const name of names) {
    if (!ts.isObjectLiteralExpression(expression)) return undefined;
    const property = expression.properties.find((entry) =>
      ts.isPropertyAssignment(entry) &&
      (
        (ts.isIdentifier(entry.name) && entry.name.text === name) ||
        (ts.isStringLiteralLike(entry.name) && entry.name.text === name)
      )
    );
    if (property === undefined || !ts.isPropertyAssignment(property)) {
      return undefined;
    }
    expression = unwrap(property.initializer);
  }
  return { module, expression };
}

function resolveReference(
  module: ModuleState,
  expression: ts.Expression | undefined,
  environment: ResolutionEnvironment
): ExpressionReference | undefined {
  if (expression === undefined) return undefined;
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) {
    return environment.values.get(value.text) ?? { module, expression: value };
  }
  return { module, expression: value };
}

function credentialClass(
  reference: ExpressionReference | undefined,
  accessToken: boolean
): SupabaseCredentialClass {
  if (accessToken) return "explicit_access_token_source";
  if (reference === undefined) return "unresolved";
  const value = unwrap(reference.expression);
  if (ts.isStringLiteralLike(value)) {
    if (value.text.startsWith("sb_publishable_")) {
      return "publishable_or_legacy_anon";
    }
    if (value.text.startsWith("sb_secret_")) {
      return "secret_or_legacy_service_role";
    }
    return "custom_or_unknown";
  }
  const property = propertyPath(value);
  if (property !== undefined && property.root === "process" &&
    property.parts[0] === "env") {
    const name = property.parts.at(-1) ?? "";
    if (/^(?:NEXT_PUBLIC_)?SUPABASE_(?:PUBLISHABLE|ANON)_KEY$/u.test(name)) {
      return "publishable_or_legacy_anon";
    }
    if (/^SUPABASE_(?:SECRET|SERVICE_ROLE)_KEY$/u.test(name)) {
      return "secret_or_legacy_service_role";
    }
    return "custom_or_unknown";
  }
  return "unresolved";
}

function propertyPath(
  expression: ts.Expression
): { readonly root: string; readonly parts: readonly string[] } | undefined {
  const parts: string[] = [];
  let current = unwrap(expression);
  while (ts.isPropertyAccessExpression(current)) {
    parts.unshift(current.name.text);
    current = unwrap(current.expression);
  }
  return ts.isIdentifier(current)
    ? { root: current.text, parts }
    : undefined;
}

function runtimeSurface(
  factory: string,
  module: ModuleState,
  profile: AnalysisProfile
): SupabaseRuntimeSurface {
  if (
    factory === "createBrowserClient" ||
    factory === "createClientComponentClient" ||
    factory === "createPagesBrowserClient"
  ) {
    return "browser";
  }
  if (
    factory === "createServerClient" ||
    factory === "createServerComponentClient" ||
    factory === "createRouteHandlerClient" ||
    factory === "createServerActionClient" ||
    factory === "createMiddlewareClient" ||
    factory === "createPagesServerClient"
  ) {
    return profile.target === "edge" ? "edge" : "server";
  }
  if (module.useClient) return "browser";
  if (module.serverOnly) return "server";
  return profile.target === "browser"
    ? "browser"
    : profile.target === "edge"
      ? "edge"
      : "shared_or_isomorphic";
}

function deriveContext(
  runtime: SupabaseRuntimeSurface,
  credential: SupabaseCredentialClass,
  auth: SupabaseAuthEvidence
): SupabaseDerivedContext {
  if (credential === "secret_or_legacy_service_role") {
    if (runtime === "edge") return "edge_admin_source";
    if (runtime === "server") return "server_admin_source";
    return "unknown";
  }
  if (runtime === "browser") {
    return auth === "user_verification_requested"
      ? "browser_user_verification_requested"
      : "browser";
  }
  if (runtime === "server") {
    if (auth === "session_capable") return "server_session_capable";
    if (auth === "explicit_access_token_configured") {
      return "server_access_token_source";
    }
    return "server_public";
  }
  if (runtime === "edge") {
    if (auth === "session_capable") return "edge_session_capable";
    if (auth === "explicit_access_token_configured") {
      return "edge_access_token_source";
    }
    return "unknown";
  }
  return "unknown";
}

function compatibleRuntime(
  runtime: SupabaseRuntimeSurface,
  profile: AnalysisProfile
): boolean {
  return runtime === "shared_or_isomorphic" ||
    runtime === "unknown" ||
    runtime === profile.target ||
    (runtime === "server" && profile.target === "node");
}

function clientFromFactory(
  state: AnalysisState,
  module: ModuleState,
  call: ts.CallExpression,
  provenance: FactoryProvenance,
  profile: AnalysisProfile,
  environment: ResolutionEnvironment,
  symbolName: string
): ClientResolution {
  const options = resolveReference(
    module,
    provenance.legacy ? call.arguments[0] : call.arguments[2],
    environment
  );
  const accessToken = objectProperty(options, ["accessToken"]) !== undefined ||
    objectProperty(options, ["global", "headers", "Authorization"]) !==
      undefined;
  const credential = provenance.legacy
    ? "unresolved"
    : credentialClass(
      resolveReference(module, call.arguments[1], environment),
      accessToken
    );
  const runtime = runtimeSurface(provenance.factory, module, profile);
  const cookieEvidence = objectProperty(options, ["cookies"]) !== undefined ||
    provenance.factory === "createServerComponentClient" ||
    provenance.factory === "createRouteHandlerClient" ||
    provenance.factory === "createServerActionClient" ||
    provenance.factory === "createMiddlewareClient" ||
    provenance.factory === "createPagesServerClient";
  const auth: SupabaseAuthEvidence = accessToken
    ? "explicit_access_token_configured"
    : (
      provenance.factory === "createBrowserClient" ||
      provenance.factory === "createClientComponentClient" ||
      provenance.factory === "createPagesBrowserClient" ||
      cookieEvidence
    )
      ? "session_capable"
      : "none";
  const schema = literalText(objectProperty(options, ["db", "schema"]));
  const versionComplete = supportedVersion(provenance);
  const runtimeComplete = compatibleRuntime(runtime, profile);
  const wrapperDepth = environment.chain.length;
  const location = safeLocation(module, call);
  const clientId = stableId(
    "supabase-client",
    canonicalDatabaseJson({
      extractorVersion: SUPABASE_JS_APPLICATION_LINKAGE_VERSION,
      factory: provenance.factory,
      moduleId: module.moduleId,
      profileId: profile.id,
      startColumn: location.startColumn,
      startLine: location.startLine,
      wrapperChain: environment.chain
    })
  );
  const fact: SupabaseClientFact = {
    clientId,
    moduleId: module.moduleId,
    symbolId: symbolId(module, symbolName),
    profileId: profile.id,
    packageFamily: provenance.packageFamily,
    packageMajor: provenance.version.major,
    packageVersionStatus: provenance.version.status,
    factory: provenance.factory,
    legacy: provenance.legacy,
    wrapperDepth,
    wrapperChain: environment.chain,
    runtimeSurface: runtime,
    credentialClass: credential,
    authenticationEvidence: auth,
    derivedContext: deriveContext(runtime, credential, auth),
    defaultSchema: schema ?? (versionComplete ? "public" : null),
    complete: versionComplete && runtimeComplete &&
      wrapperDepth <= state.limits.maxWrapperDepth
  };
  if (!versionComplete) {
    degrade(state, ["package_version", "factory_provenance"]);
  }
  if (!runtimeComplete) {
    degrade(state, ["runtime_surface"]);
    addDiagnostic(
      state,
      "SUPABASE_RUNTIME_PROFILE_CONFLICT",
      "FACTORY_PROFILE_CONFLICT",
      "warning"
    );
  }
  if (
    runtime === "browser" &&
    credential === "secret_or_legacy_service_role"
  ) {
    degrade(state, ["credential_classification"]);
    addDiagnostic(
      state,
      "SUPABASE_ADMIN_CREDENTIAL_IN_BROWSER",
      "ADMIN_CREDENTIAL_BROWSER_SURFACE",
      "error"
    );
  }
  if (
    credential === "unresolved" ||
    credential === "custom_or_unknown"
  ) {
    degrade(state, ["credential_classification"]);
  }
  state.clients.set(clientId, fact);
  return { fact, sourceComplete: fact.complete, factoryCall: call };
}

function clientFromTypedProvenance(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  family: SupabasePackageFamily,
  symbolName: string,
  provenanceClass: "typed_parameter" | "context_property" | "typed_alias"
): ClientResolution {
  const version = state.packages.get(family) ?? {
    major: null,
    status: "unknown" as const
  };
  const provenance: FactoryProvenance = {
    packageFamily: family,
    factory: provenanceClass,
    legacy: family === "@supabase/auth-helpers-nextjs",
    version
  };
  const runtime = runtimeSurface(provenanceClass, module, profile);
  const symbol = symbolId(module, symbolName);
  const clientId = stableId(
    "supabase-typed-client",
    canonicalDatabaseJson({
      family,
      moduleId: module.moduleId,
      profileId: profile.id,
      provenanceClass,
      symbol
    })
  );
  const fact: SupabaseClientFact = {
    clientId,
    moduleId: module.moduleId,
    symbolId: symbol,
    profileId: profile.id,
    packageFamily: family,
    packageMajor: version.major,
    packageVersionStatus: version.status,
    factory: provenanceClass,
    legacy: provenance.legacy,
    wrapperDepth: 1,
    wrapperChain: [symbol],
    runtimeSurface: runtime,
    credentialClass: "unresolved",
    authenticationEvidence: "none",
    derivedContext: deriveContext(runtime, "unresolved", "none"),
    // A type can identify the SDK without identifying its configured schema.
    defaultSchema: null,
    complete: false
  };
  state.clients.set(clientId, fact);
  degrade(state, [
    "credential_classification",
    "authentication_evidence"
  ]);
  return { fact, sourceComplete: false };
}

function mergeClientResolutions(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  symbolName: string,
  resolutions: readonly ClientResolution[]
): ClientResolution | undefined {
  const first = resolutions[0];
  if (first === undefined) return undefined;
  if (resolutions.length === 1) return first;
  const same = <T>(select: (item: ClientResolution) => T): boolean =>
    resolutions.every((item) => select(item) === select(first));
  const packageFamily: SupabaseClientFact["packageFamily"] =
    same((item) => item.fact.packageFamily)
      ? first.fact.packageFamily
      : "multiple_recognized_supabase_families";
  const contextComplete =
    same((item) => item.fact.packageFamily) &&
    same((item) => item.fact.packageMajor) &&
    same((item) => item.fact.packageVersionStatus) &&
    same((item) => item.fact.runtimeSurface) &&
    same((item) => item.fact.credentialClass) &&
    same((item) => item.fact.authenticationEvidence) &&
    same((item) => item.fact.derivedContext) &&
    same((item) => item.fact.defaultSchema);
  if (!contextComplete) {
    degrade(state, [
      "runtime_surface",
      "credential_classification",
      "authentication_evidence"
    ]);
  }
  const symbol = symbolId(module, symbolName);
  const fact: SupabaseClientFact = {
    clientId: stableId(
      "supabase-branch-client",
      canonicalDatabaseJson({
        clients: resolutions.map((item) => item.fact.clientId).sort(),
        moduleId: module.moduleId,
        profileId: profile.id,
        symbol
      })
    ),
    moduleId: module.moduleId,
    symbolId: symbol,
    profileId: profile.id,
    packageFamily,
    packageMajor: same((item) => item.fact.packageMajor)
      ? first.fact.packageMajor
      : null,
    packageVersionStatus:
      same((item) => item.fact.packageVersionStatus)
        ? first.fact.packageVersionStatus
        : "conflicting",
    factory: "recognized_branch_union",
    legacy: resolutions.every((item) => item.fact.legacy),
    wrapperDepth: Math.max(...resolutions.map((item) =>
      item.fact.wrapperDepth
    )) + 1,
    wrapperChain: [symbol],
    runtimeSurface: contextComplete &&
        same((item) => item.fact.runtimeSurface)
      ? first.fact.runtimeSurface
      : "unknown",
    credentialClass: same((item) => item.fact.credentialClass)
      ? first.fact.credentialClass
      : "unresolved",
    authenticationEvidence:
      contextComplete && same((item) => item.fact.authenticationEvidence)
        ? first.fact.authenticationEvidence
        : "unknown",
    derivedContext: contextComplete &&
        same((item) => item.fact.derivedContext)
      ? first.fact.derivedContext
      : "unknown",
    defaultSchema: same((item) => item.fact.defaultSchema)
      ? first.fact.defaultSchema
      : null,
    complete: contextComplete && resolutions.every((item) =>
      item.fact.complete && item.sourceComplete
    )
  };
  state.clients.set(fact.clientId, fact);
  return { fact, sourceComplete: fact.complete };
}

function resolveClientExpression(
  state: AnalysisState,
  module: ModuleState,
  expression: ts.Expression,
  profile: AnalysisProfile,
  environment: ResolutionEnvironment,
  depth: number,
  symbolName: string,
  seen: Set<string>
): ClientResolution | undefined {
  if (depth > state.limits.maxWrapperDepth) {
    degrade(state, ["wrapper_propagation"]);
    addDiagnostic(
      state,
      "SUPABASE_APPLICATION_WRAPPER_DEPTH_FRONTIER",
      "WRAPPER_DEPTH_FRONTIER",
      "warning"
    );
    return undefined;
  }
  if (!consume(state, 1, ["wrapper_propagation"])) return undefined;
  const typedFamily = expressionClientFamily(
    state,
    module,
    expression,
    [],
    0,
    new Set()
  );
  const value = unwrap(expression);
  const branches = ts.isConditionalExpression(value)
    ? [value.whenTrue, value.whenFalse]
    : ts.isBinaryExpression(value) &&
        (
          value.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          value.operatorToken.kind === ts.SyntaxKind.BarBarToken
        )
      ? [value.left, value.right]
      : undefined;
  if (branches !== undefined) {
    const substantive = branches.filter((branch) =>
      !nullishExpression(branch)
    );
    const resolutions = substantive.map((branch) =>
      resolveClientExpression(
        state,
        module,
        branch,
        profile,
        environment,
        depth + 1,
        symbolName,
        new Set(seen)
      )
    );
    if (
      resolutions.length > 0 &&
      resolutions.every((item) => item !== undefined)
    ) {
      return mergeClientResolutions(
        state,
        module,
        profile,
        symbolName,
        resolutions as ClientResolution[]
      );
    }
  }
  if (ts.isPropertyAccessExpression(value) && typedFamily !== undefined) {
    return clientFromTypedProvenance(
      state,
      module,
      profile,
      typedFamily,
      symbolName,
      "context_property"
    );
  }
  if (ts.isIdentifier(value)) {
    const environmental = environment.values.get(value.text);
    if (environmental !== undefined) {
      if ((environmental.propertyPath?.length ?? 0) > 0) {
        const family = expressionClientFamily(
          state,
          environmental.module,
          environmental.expression,
          environmental.propertyPath ?? [],
          depth + 1,
          new Set()
        );
        return family === undefined
          ? undefined
          : clientFromTypedProvenance(
            state,
            module,
            profile,
            family,
            symbolName,
            "context_property"
          );
      }
      return resolveClientExpression(
        state,
        environmental.module,
        environmental.expression,
        profile,
        environment,
        depth + 1,
        symbolName,
        seen
      );
    }
    const lexical = lexicalInitializer(value);
    if (
      lexical.found &&
      lexical.initializer === undefined &&
      typedFamily === undefined
    ) return undefined;
    const parameter = enclosingParameter(module, value, value.text);
    const resolutionKey = environment.values.size === 0
      ? [
          module.source.path,
          lexical.initializer?.getStart() ?? (
            parameter === undefined
              ? `module:${value.text}`
              : `parameter:${parameter.functionName}:` +
                parameter.parameterIndex
          ),
          profile.id
        ].join("\u0000")
      : undefined;
    if (
      resolutionKey !== undefined &&
      state.clientResolutions.has(resolutionKey)
    ) {
      return state.clientResolutions.get(resolutionKey) ?? undefined;
    }
    const cacheKey = `${module.source.path}\u0000${value.text}\u0000${profile.id}`;
    if (seen.has(cacheKey)) return undefined;
    seen.add(cacheKey);
    const initializer = lexical.initializer ?? module.variables.get(value.text);
    if (initializer !== undefined) {
      state.aliases += 1;
      if (state.aliases > state.limits.maxAliases) {
        markTruncated(
          state,
          ["wrapper_propagation"],
          "SUPABASE_APPLICATION_ALIAS_LIMIT",
          "ALIAS_LIMIT"
        );
        return undefined;
      }
      const resolved = resolveClientExpression(
        state,
        module,
        initializer,
        profile,
        {
          values: environment.values,
          chain: [...environment.chain, symbolId(module, value.text)]
        },
        depth + 1,
        value.text,
        seen
      );
      const finalResolution = resolved ?? (typedFamily === undefined
        ? undefined
        : clientFromTypedProvenance(
          state,
          module,
          profile,
          typedFamily,
          symbolName,
          "typed_alias"
        ));
      if (resolutionKey !== undefined) {
        state.clientResolutions.set(resolutionKey, finalResolution ?? null);
      }
      return finalResolution;
    }
    const imported = resolveImportedSymbol(state, module, value.text, 0);
    if (imported !== undefined) {
      const importedInitializer = imported.module.variables.get(imported.name);
      if (importedInitializer !== undefined) {
        const resolved = resolveClientExpression(
          state,
          imported.module,
          importedInitializer,
          profile,
          {
            values: environment.values,
            chain: [
              ...environment.chain,
              symbolId(imported.module, imported.name)
            ]
          },
          depth + 1,
          imported.name,
          seen
        );
        const finalResolution = resolved ?? (typedFamily === undefined
          ? undefined
          : clientFromTypedProvenance(
            state,
            module,
            profile,
            typedFamily,
            symbolName,
            "typed_alias"
          ));
        if (resolutionKey !== undefined) {
          state.clientResolutions.set(
            resolutionKey,
            finalResolution ?? null
          );
        }
        return finalResolution;
      }
    }
    if (parameter !== undefined) {
      const propagated = parameterClient(state, parameter, profile);
      if (propagated !== undefined) {
        if (resolutionKey !== undefined) {
          state.clientResolutions.set(resolutionKey, propagated);
        }
        return propagated;
      }
    }
    const finalResolution = typedFamily === undefined
      ? undefined
      : clientFromTypedProvenance(
        state,
        module,
        profile,
        typedFamily,
        symbolName,
        lexical.found ? "typed_alias" : "typed_parameter"
      );
    if (resolutionKey !== undefined) {
      state.clientResolutions.set(resolutionKey, finalResolution ?? null);
    }
    return finalResolution;
  }
  if (!ts.isCallExpression(value)) {
    return typedFamily === undefined
      ? undefined
      : clientFromTypedProvenance(
        state,
        module,
        profile,
        typedFamily,
        symbolName,
        "typed_alias"
      );
  }
  const factory = factoryFromImport(state, module, value.expression);
  if (factory !== undefined) {
    return clientFromFactory(
      state,
      module,
      value,
      factory,
      profile,
      environment,
      symbolName
    );
  }
  const callable = callableSymbol(state, module, value.expression);
  const callableModule = callable?.module ?? module;
  const callableName = callable?.name;
  const wrapper = callableName === undefined ? undefined : callableModule.functions.get(callableName);
  if (wrapper === undefined || wrapper.returns.length === 0) {
    return typedFamily === undefined
      ? undefined
      : clientFromTypedProvenance(
        state,
        module,
        profile,
        typedFamily,
        symbolName,
        "typed_alias"
      );
  }
  state.wrappers += 1;
  if (state.wrappers > state.limits.maxWrappers) {
    markTruncated(
      state,
      ["wrapper_propagation"],
      "SUPABASE_APPLICATION_WRAPPER_LIMIT",
      "WRAPPER_LIMIT"
    );
    return undefined;
  }
  const values = new Map<string, ExpressionReference>();
  wrapper.parameterNodes.forEach((parameter, index) => {
    const argument = value.arguments[index];
    if (argument !== undefined) {
      bindParameterReferences(
        values,
        module,
        parameter.name,
        argument
      );
    }
  });
  const substantiveReturns = wrapper.returns.filter((returned) =>
    !nullishExpression(returned)
  );
  const branchEnvironment = {
    values,
    chain: [
      ...environment.chain,
      symbolId(callableModule, wrapper.name)
    ]
  };
  const resolutions = substantiveReturns.map((returned) =>
    resolveClientExpression(
      state,
      callableModule,
      returned,
      profile,
      branchEnvironment,
      depth + 1,
      wrapper.name,
      new Set(seen)
    )
  );
  if (
    resolutions.length === 0 ||
    resolutions.some((item) => item === undefined)
  ) {
    return typedFamily === undefined
      ? undefined
      : clientFromTypedProvenance(
        state,
        module,
        profile,
        typedFamily,
        symbolName,
        "typed_alias"
      );
  }
  return mergeClientResolutions(
    state,
    callableModule,
    profile,
    wrapper.name,
    resolutions as ClientResolution[]
  );
}

function enclosingParameter(
  module: ModuleState,
  node: ts.Node,
  name: string
): EnclosingParameter | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (ts.isFunctionDeclaration(current) && current.name !== undefined) {
      const index = current.parameters.findIndex((parameter) =>
        bindingPath(parameter.name, name) !== undefined
      );
      if (index !== -1) {
        const parameter = current.parameters[index] as ts.ParameterDeclaration;
        return {
          module,
          functionName: current.name.text,
          parameterName: name,
          parameterIndex: index,
          parameter,
          propertyPath: bindingPath(
            parameter.name,
            name
          ) ?? []
        };
      }
    }
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      const index = current.parameters.findIndex((parameter) =>
        bindingPath(parameter.name, name) !== undefined
      );
      if (index !== -1) {
        const parameter = current.parameters[index] as ts.ParameterDeclaration;
        return {
          module,
          functionName: current.parent.name.text,
          parameterName: name,
          parameterIndex: index,
          parameter,
          propertyPath: bindingPath(
            parameter.name,
            name
          ) ?? []
        };
      }
    }
    current = current.parent;
  }
  return undefined;
}

function callableSymbol(
  state: AnalysisState,
  module: ModuleState,
  expression: ts.Expression
): { readonly module: ModuleState; readonly name: string } | undefined {
  const value = unwrap(expression);
  const literal = literalImportAt(module, value);
  if (literal !== undefined) {
    const target = resolveLocalModule(state, module.source.path, literal.specifier);
    return target?.exports.has(literal.imported)
      ? resolveExportedSymbol(state, target, literal.imported, 0, new Set()) : undefined;
  }
  if (!ts.isIdentifier(value)) return undefined;
  return resolveImportedSymbol(state, module, value.text, 0) ?? (
    module.functions.has(value.text)
      ? { module, name: value.text }
      : undefined
  );
}

function callableKey(module: ModuleState, name: string): string {
  return `${module.source.path}\u0000${name}`;
}

function indexCallers(state: AnalysisState): void {
  for (const module of state.modules.values()) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (!consume(state, 1, ["wrapper_propagation"])) return;
        const callable = callableSymbol(state, module, node.expression);
        if (callable !== undefined) {
          const key = callableKey(callable.module, callable.name);
          const callers = state.callersByFunction.get(key) ?? [];
          callers.push({ module, call: node });
          state.callersByFunction.set(key, callers);
        }
      }
      if (!state.truncated) ts.forEachChild(node, visit);
    };
    visit(module.sourceFile);
  }
}

function parameterClient(
  state: AnalysisState,
  parameter: EnclosingParameter,
  profile: AnalysisProfile
): ClientResolution | undefined {
  const cacheKey = [
    parameter.module.source.path,
    parameter.functionName,
    parameter.parameterIndex,
    profile.id
  ].join("\u0000");
  if (state.parameterClients.has(cacheKey)) {
    return state.parameterClients.get(cacheKey) ?? undefined;
  }
  state.parameterClients.set(cacheKey, null);
  const typedFallback = (): ClientResolution | undefined => {
    if (parameter.parameter.type === undefined) return undefined;
    const family = typeNodeClientFamily(
      state,
      parameter.module,
      parameter.parameter.type,
      parameter.propertyPath,
      0,
      new Set()
    );
    if (family === undefined) return undefined;
    return clientFromTypedProvenance(
      state,
      parameter.module,
      profile,
      family,
      `${parameter.functionName}.${parameter.parameterName}`,
      parameter.propertyPath.length === 0
        ? "typed_parameter"
        : "context_property"
    );
  };
  const resolved: ClientResolution[] = [];
  let unresolvedCaller = false;
  const callers = state.callersByFunction.get(callableKey(
    parameter.module,
    parameter.functionName
  )) ?? [];
  for (const caller of callers) {
    const argument = caller.call.arguments[parameter.parameterIndex];
    if (argument === undefined) {
      unresolvedCaller = true;
    } else {
      const family = parameter.propertyPath.length === 0
        ? undefined
        : expressionClientFamily(
          state,
          caller.module,
          argument,
          parameter.propertyPath,
          0,
          new Set()
        );
      const client = family === undefined
        ? resolveClientExpression(
          state,
          caller.module,
          argument,
          profile,
          { values: new Map(), chain: [] },
          0,
          parameter.parameterName,
          new Set()
        )
        : clientFromTypedProvenance(
          state,
          parameter.module,
          profile,
          family,
          `${parameter.functionName}.${parameter.parameterName}`,
          "context_property"
        );
      if (client !== undefined) resolved.push(client);
      else unresolvedCaller = true;
    }
  }
  if (resolved.length === 0 || unresolvedCaller) {
    const typed = typedFallback();
    state.parameterClients.set(cacheKey, typed ?? null);
    return typed;
  }
  const contextKey = (client: ClientResolution): string =>
    canonicalDatabaseJson({
      credentialClass: client.fact.credentialClass,
      defaultSchema: client.fact.defaultSchema,
      derivedContext: client.fact.derivedContext,
      factory: client.fact.factory,
      packageFamily: client.fact.packageFamily,
      runtimeSurface: client.fact.runtimeSurface
    });
  if (new Set(resolved.map(contextKey)).size !== 1) {
    degrade(state, ["wrapper_propagation", "runtime_surface"]);
    addDiagnostic(
      state,
      "SUPABASE_PARAMETER_CONTEXT_CONFLICT",
      "CONFLICTING_PARAMETER_CALLERS",
      "warning"
    );
    const merged = mergeClientResolutions(
      state,
      parameter.module,
      profile,
      `${parameter.functionName}.${parameter.parameterName}`,
      resolved
    );
    state.parameterClients.set(cacheKey, merged ?? null);
    return merged;
  }
  const first = resolved[0] as ClientResolution;
  const parameterSymbol = symbolId(
    parameter.module,
    `${parameter.functionName}.${parameter.parameterName}`
  );
  const fact: SupabaseClientFact = {
    ...first.fact,
    clientId: stableId(
      "supabase-parameter-client",
      `${first.fact.clientId}\u0000${parameterSymbol}\u0000${profile.id}`
    ),
    moduleId: parameter.module.moduleId,
    symbolId: parameterSymbol,
    wrapperDepth: first.fact.wrapperDepth + 1,
    wrapperChain: [...first.fact.wrapperChain, parameterSymbol],
    complete: first.fact.complete && resolved.every((entry) =>
      entry.fact.complete
    )
  };
  state.clients.set(fact.clientId, fact);
  const result = {
    fact,
    sourceComplete: fact.complete,
    ...(first.factoryCall === undefined
      ? {}
      : { factoryCall: first.factoryCall })
  };
  state.parameterClients.set(cacheKey, result);
  return result;
}

const boundRpcNames = new WeakMap<ts.SourceFile, Set<string>>();
function hasRpcBinding(name: ts.Identifier): boolean {
  const file = name.getSourceFile();
  let names = boundRpcNames.get(file);
  if (!names) {
    const found = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        const init = unwrap(node.initializer);
        if (
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === "bind" &&
          ts.isPropertyAccessExpression(init.expression.expression) &&
          init.expression.expression.name.text === "rpc"
        )
          found.add(node.name.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    names = found;
    boundRpcNames.set(file, names);
  }
  return names.has(name.text);
}

function boundRpcChain(call: ts.CallExpression): ReturnType<typeof callChain> {
  const name = unwrap(call.expression);
  if (!ts.isIdentifier(name) || !hasRpcBinding(name)) return undefined;
  const local = lexicalInitializer(name, true);
  if (
    !local.declaration ||
    !local.initializer ||
    !(local.declaration.parent.flags & ts.NodeFlags.Const)
  )
    return undefined;
  const init = unwrap(local.initializer);
  if (!ts.isCallExpression(init) || init.arguments.length !== 1)
    return undefined;
  const bind = unwrap(init.expression);
  if (!ts.isPropertyAccessExpression(bind) || bind.name.text !== "bind")
    return undefined;
  const method = unwrap(bind.expression);
  if (!ts.isPropertyAccessExpression(method) || method.name.text !== "rpc")
    return undefined;
  const receiver = unwrap(method.expression);
  const argument = unwrap(init.arguments[0]!);
  if (
    !ts.isIdentifier(receiver) ||
    !ts.isIdentifier(argument) ||
    receiver.text !== argument.text
  )
    return undefined;
  return {
    root: receiver,
    steps: [{ name: "rpc", arguments: call.arguments, call }],
  };
}

// Admit a forwarded argument only when the function reads its original parameter.
const rpcParameterWrites = new WeakMap<
  ts.FunctionLikeDeclaration,
  Set<string>
>();
function forwardedRpcParameter(
  module: ModuleState,
  value: ts.Expression | undefined,
) {
  if (!value || !ts.isIdentifier(value)) return undefined;
  const param = enclosingParameter(module, value, value.text);
  if (
    !param ||
    param.propertyPath.length ||
    !ts.isIdentifier(param.parameter.name)
  )
    return undefined;
  const owner = module.functions.get(param.functionName)?.node;
  if (owner !== param.parameter.parent || !owner.body) return undefined;
  let writes = rpcParameterWrites.get(owner);
  if (!writes) {
    const modified = new Set<string>();
    const inspect = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      )
        modified.add(node.left.getText());
      if (
        ts.isVariableDeclaration(node) ||
        (ts.isParameter(node) && node.parent !== owner)
      ) {
        modified.add(node.name.getText());
      }
      if (
        (ts.isPrefixUnaryExpression(node) ||
          ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken)
      )
        modified.add(node.operand.getText());
      ts.forEachChild(node, inspect);
    };
    inspect(owner.body);
    writes = modified;
    rpcParameterWrites.set(owner, writes);
  }
  return writes.has(value.text) ? undefined : param;
}

function callChain(
  call: ts.CallExpression,
  maximum: number
): { readonly root: ts.Expression; readonly steps: readonly ChainStep[] } |
undefined {
  const steps: ChainStep[] = [];
  let current: ts.Expression = call;
  while (ts.isCallExpression(current)) {
    const callee = unwrap(current.expression);
    if (!ts.isPropertyAccessExpression(callee)) break;
    steps.unshift({
      name: callee.name.text,
      arguments: current.arguments,
      call: current
    });
    current = unwrap(callee.expression);
    if (steps.length > maximum) return undefined;
  }
  return steps.length === 0 ? undefined : { root: current, steps };
}

function authCall(
  call: ts.CallExpression
): { readonly root: ts.Expression; readonly evidence: SupabaseAuthEvidence;
  readonly apiName: string } | undefined {
  const pathValue = propertyPath(call.expression);
  if (pathValue === undefined) return undefined;
  if (
    pathValue.parts.length === 2 &&
    pathValue.parts[0] === "auth" &&
    pathValue.parts[1] === "getUser"
  ) {
    return {
      root: ts.factory.createIdentifier(pathValue.root),
      evidence: "user_verification_requested",
      apiName: "auth.getUser"
    };
  }
  if (
    pathValue.parts.length === 2 &&
    pathValue.parts[0] === "auth" &&
    pathValue.parts[1] === "getSession"
  ) {
    return {
      root: ts.factory.createIdentifier(pathValue.root),
      evidence: "session_storage_read",
      apiName: "auth.getSession"
    };
  }
  if (
    pathValue.parts.length >= 3 &&
    pathValue.parts[0] === "auth" &&
    pathValue.parts[1] === "admin"
  ) {
    return {
      root: ts.factory.createIdentifier(pathValue.root),
      evidence: "auth_admin_operation",
      apiName: "auth.admin"
    };
  }
  return undefined;
}

type DatabaseTargetToken =
  | { readonly state: "static"; readonly value: string }
  | { readonly state: "dynamic" }
  | { readonly state: "excluded"; readonly reason: string };

const targetStringReaders = new WeakMap<ts.SourceFile, ReturnType<typeof createStaticStringReader>>();

function databaseTargetToken(
  expression: ts.Expression | undefined
): DatabaseTargetToken {
  if (expression === undefined) {
    return { state: "excluded", reason: "missing_target_argument" };
  }
  const value = unwrap(expression);
  const source = value.getSourceFile();
  let reader = targetStringReaders.get(source);
  if (reader === undefined) {
    reader = createStaticStringReader(source, unwrap);
    targetStringReaders.set(source, reader);
  }
  const name = ts.isStringLiteralLike(value) ? value.text : reader(value, 256);
  if (name === undefined) return { state: "dynamic" };
  const admitted = (isAdmittedPostgresIdentifier(name) || isRedactedPostgresRelation(name)) &&
    !/[\u0000-\u001F\u007F]/u.test(name)
    ? name
    : undefined;
  return admitted === undefined
    ? { state: "excluded", reason: "invalid_static_identifier" }
    : { state: "static", value: admitted };
}

function nestedChainReceiver(call: ts.CallExpression): boolean {
  const property = call.parent;
  return ts.isPropertyAccessExpression(property) &&
    property.expression === call &&
    ts.isCallExpression(property.parent) &&
    property.parent.expression === property;
}

function catalogMatches(
  objects: readonly DatabaseCatalogObject[],
  schema: string,
  name: string,
  kinds: readonly string[]
): readonly DatabaseCatalogObject[] {
  const matches = objects.filter((object) =>
    kinds.includes(object.kind) &&
    object.identity.namespace.length === 1 &&
    object.identity.namespace[0] === schema &&
    matchesPostgresRelationName(object.identity.name, name)
  );
  const concrete = matches.filter((object) =>
    !object.kind.endsWith("_frontier")
  );
  return concrete.length > 0 ? concrete : matches;
}

function hasCatalogRelationEvidence(
  state: AnalysisState,
  source: DatabaseCatalogObject,
  target: DatabaseCatalogObject
): boolean {
  return source.references.some((reference) =>
    reference.targetKey === target.identityKey
  ) || state.input.catalog.objects.some((object) => {
    const targets = new Set(object.references.map((reference) =>
      reference.targetKey
    ));
    return targets.has(source.identityKey) && targets.has(target.identityKey);
  });
}

function securityFactId(object: DatabaseCatalogObject): string {
  return stableId("dbsecurityfact", canonicalDatabaseJson({
    identity: object.identity as unknown as DatabaseJsonValue,
    kind: object.kind
  }));
}

function controlsFor(
  state: AnalysisState,
  operation: SupabaseApplicationOperation,
  object: DatabaseCatalogObject | undefined
): SupabaseSecurityControlReference {
  const capabilities = operation === "read"
    ? [
      "data_api_configuration",
      "exposed_schemas",
      "schema_privileges",
      "object_privileges",
      "row_level_security",
      "policy_applicability",
      ...(object?.kind === "view" ? ["view_security"] : [])
    ]
    : operation === "execute"
      ? [
        "data_api_configuration",
        "exposed_schemas",
        "schema_privileges",
        "routine_execute_privileges",
        "routine_security",
        "dependency_visibility",
        "ownership"
      ]
      : operation === "auth_sensitive"
        ? ["role_attributes", "final_security_summary"]
        : [
          "data_api_configuration",
          "exposed_schemas",
          "schema_privileges",
          "object_privileges",
          "row_level_security",
          "policy_applicability"
        ];
  const coverage = new Map(
    state.input.securityAnalysis.analysisCoverage.map((entry) => [
      entry.capabilityId,
      entry.status
    ])
  );
  let complete = capabilities.every((capability) =>
    coverage.get(capability) === "supported"
  );
  if (!complete) degrade(state, ["security_control_linkage"]);
  const factId = object === undefined ? undefined : securityFactId(object);
  const matchingFindings = factId === undefined
    ? []
    : state.input.securityAnalysis.findings.filter((finding) =>
      finding.affectedObjectId === factId &&
      finding.requiredCapabilities.some((capability) =>
        capabilities.includes(capability)
      )
    ).map((finding) => finding.findingId);
  if (matchingFindings.length > state.limits.maxEvidence) {
    complete = false;
    degrade(state, ["security_control_linkage"]);
    addDiagnostic(
      state,
      "SUPABASE_SECURITY_EVIDENCE_LIMIT",
      "SECURITY_FINDING_EVIDENCE_LIMIT",
      "warning"
    );
  }
  const findings = matchingFindings.slice(0, state.limits.maxEvidence);
  return {
    securityAnalysisId: state.input.securityAnalysis.analysisId,
    capabilityIds: [...new Set(capabilities)].sort(compareCodePoints),
    findingIds: [...new Set(findings)].sort(compareCodePoints),
    complete
  };
}

function targetFor(
  state: AnalysisState,
  schema: string | undefined,
  name: string | undefined,
  kinds: readonly string[],
  operation: SupabaseApplicationOperation,
  namedArgumentSets?: readonly (readonly string[])[]
): {
  readonly target: SupabaseApplicationCallFact["target"];
  readonly object?: DatabaseCatalogObject;
} {
  if (schema === undefined || name === undefined) {
    degrade(state, [
      "schema_resolution",
      kinds.includes("function") ? "rpc_resolution" : "relation_target_resolution",
      "catalog_linkage"
    ]);
    return {
      target: {
        candidateObjectIds: [],
        ...(schema === undefined
          ? {}
          : { schemaId: stableId("dbschema", schema) }),
        confidence: "unknown"
      }
    };
  }
  let matches = catalogMatches(
    state.input.catalog.objects,
    schema,
    name,
    kinds
  );
  let sameOverload = true;
  if (namedArgumentSets !== undefined && kinds.includes("function")) {
    const overloads = namedArgumentSets.map(namedArguments => matches.filter(candidate => {
      const supplied = new Set(namedArguments);
      const all = candidate.attributes.argumentNames;
      const required = candidate.attributes.requiredArgumentNames;
      if (!Array.isArray(all) || (!all.length && !Array.isArray(required)))
        return true;
      return (
        namedArguments.every((name) => all.includes(name)) &&
        (!Array.isArray(required) ||
          required.every(
            (name) => typeof name === "string" && supplied.has(name),
          ))
      );
    }));
    const possible = new Set(overloads.flat());
    matches = matches.filter(candidate => possible.has(candidate));
    sameOverload = overloads.every(candidates => candidates.length === 1 && candidates[0] === matches[0]);
  }
  const candidatesBeforeLimit = matches.length;
  if (matches.length > state.limits.maxRpcCandidates &&
    kinds.includes("function")) {
    markTruncated(
      state,
      ["rpc_resolution"],
      "SUPABASE_APPLICATION_RPC_CANDIDATE_LIMIT",
      "RPC_CANDIDATE_LIMIT"
    );
    matches = matches.slice(0, state.limits.maxRpcCandidates);
  }
  const object = candidatesBeforeLimit === 1 && sameOverload ? matches[0] : undefined;
  if (object === undefined) {
    degrade(state, [
      kinds.includes("function") ? "rpc_resolution" : "relation_target_resolution",
      "catalog_linkage"
    ]);
  }
  state.targets += matches.length;
  if (state.targets > state.limits.maxTargets) {
    markTruncated(
      state,
      ["catalog_linkage"],
      "SUPABASE_APPLICATION_TARGET_LIMIT",
      "TARGET_LIMIT"
    );
  }
  return {
    target: {
      ...(object === undefined ? {} : {
        objectId: object.id,
        objectKind: object.kind
      }),
      candidateObjectIds: matches.map((item) => item.id)
        .sort(compareCodePoints),
      schemaId: stableId("dbschema", schema),
      ...(kinds.includes("function")
        ? { routineId: stableId("dbroutine", `${schema}\u0000${name}`) }
        : { relationId: stableId("dbrelation", `${schema}\u0000${name}`) }),
      confidence: object === undefined
        ? matches.length > 0 ? "may" : "unknown"
        : operation === "auth_sensitive"
          ? "unknown"
          : object.attributes.existenceConfidence === "may"
            ? "may"
            : "confirmed"
    },
    ...(object === undefined ? {} : { object })
  };
}

interface RpcArgumentEvidence {
  readonly observedArgumentCount?: number;
  readonly argumentShape: "absent" | "static_object" | "dynamic";
  readonly argumentNames: readonly string[];
  readonly argumentValueKinds: readonly string[];
  readonly argumentSets?: readonly (readonly string[])[];
}

function safeArgumentValueKind(expression: ts.Expression): string {
  const value = unwrap(expression);
  if (ts.isStringLiteralLike(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
    return "string";
  }
  if (ts.isNumericLiteral(value)) return "number";
  if (value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword) {
    return "boolean";
  }
  if (value.kind === ts.SyntaxKind.NullKeyword) return "null";
  if (ts.isIdentifier(value)) return "identifier";
  if (ts.isArrayLiteralExpression(value)) return "array";
  if (ts.isObjectLiteralExpression(value)) return "object";
  if (ts.isCallExpression(value)) return "call_expression";
  if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
    return "member_expression";
  }
  return "expression";
}

function rpcArgumentEvidence(expression: ts.Expression | undefined): RpcArgumentEvidence {
  if (expression === undefined) {
    return {
      observedArgumentCount: 0,
      argumentShape: "absent",
      argumentNames: [],
      argumentValueKinds: [],
      argumentSets: [[]]
    };
  }
  const shapes = finiteObjectShapes(expression);
  if (!shapes || shapes.some(shape => [...shape.keys()].some(key => !IDENTIFIER.test(key) || SECRET_LIKE.test(key)))) {
    return { argumentShape: "dynamic", argumentNames: [], argumentValueKinds: [] };
  }
  const argumentSets = shapes.map(shape => [...shape.keys()]);
  if (shapes.length !== 1)
    return { argumentShape: "dynamic", argumentNames: [], argumentValueKinds: [], argumentSets };
  const names = argumentSets[0]!;
  const kinds = [...shapes[0]!.values()].map(safeArgumentValueKind);
  return {
    observedArgumentCount: names.length,
    argumentShape: "static_object",
    argumentNames: names,
    argumentValueKinds: kinds,
    argumentSets
  };
}

function staticObjectKeys(
  expression: ts.Expression | undefined,
  depth = 0
): readonly string[] {
  if (expression === undefined || depth > 8) return [];
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) {
    const lexical = lexicalInitializer(value);
    return lexical.initializer === undefined
      ? []
      : staticObjectKeys(lexical.initializer, depth + 1);
  }
  if (ts.isArrayLiteralExpression(value)) {
    return [...new Set(value.elements.flatMap((element) =>
      ts.isSpreadElement(element)
        ? staticObjectKeys(element.expression, depth + 1)
        : staticObjectKeys(element, depth + 1)
    ))].sort(compareCodePoints);
  }
  if (!ts.isObjectLiteralExpression(value)) return [];
  const names: string[] = [];
  for (const property of value.properties) {
    if (ts.isSpreadAssignment(property)) {
      names.push(...staticObjectKeys(property.expression, depth + 1));
      continue;
    }
    if (
      ts.isPropertyAssignment(property) ||
      ts.isShorthandPropertyAssignment(property) ||
      ts.isMethodDeclaration(property)
    ) {
      const name = property.name;
      if (
        (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) &&
        IDENTIFIER.test(name.text) &&
        !SECRET_LIKE.test(name.text)
      ) names.push(name.text);
    }
  }
  return [...new Set(names)].sort(compareCodePoints);
}

function staticQueryFieldNames(
  steps: readonly ChainStep[]
): readonly string[] {
  const names: string[] = [];
  const fieldArgumentMethods = new Set([
    "eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is",
    "in", "contains", "containedBy", "range", "textSearch", "filter",
    "not", "order"
  ]);
  for (const step of steps) {
    const first = step.arguments[0] === undefined
      ? undefined
      : unwrap(step.arguments[0]);
    if (
      step.name === "select" &&
      first !== undefined &&
      ts.isStringLiteralLike(first)
    ) {
      names.push(...first.text.match(/[A-Za-z_][A-Za-z0-9_]*/gu) ?? []);
    } else if (
      fieldArgumentMethods.has(step.name) &&
      first !== undefined &&
      ts.isStringLiteralLike(first) &&
      IDENTIFIER.test(first.text)
    ) {
      names.push(first.text);
    } else if (["insert", "update", "upsert", "match"].includes(step.name)) {
      names.push(...staticObjectKeys(step.arguments[0]));
    }
  }
  return [...new Set(names.filter((name) => !SECRET_LIKE.test(name)))]
    .sort(compareCodePoints);
}

function admittedQueryFieldNames(
  state: AnalysisState,
  schema: string | undefined,
  table: string | undefined,
  steps: readonly ChainStep[]
): readonly string[] {
  if (schema === undefined || table === undefined) return [];
  const admitted = new Set(state.input.generatedColumnContracts
    ?.filter((contract) =>
      contract.schema === schema && contract.table === table
    )
    .flatMap((contract) => contract.columns) ?? []);
  return staticQueryFieldNames(steps).filter((name) => admitted.has(name));
}

function ownerSymbol(
  node: ts.Node,
  module: ModuleState
): string | undefined {
  let current: ts.Node | undefined = node.parent;
  while (current !== undefined) {
    if (ts.isFunctionDeclaration(current) && current.name !== undefined) {
      return symbolId(module, current.name.text);
    }
    if (
      (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
      ts.isVariableDeclaration(current.parent) &&
      ts.isIdentifier(current.parent.name)
    ) {
      return symbolId(module, current.parent.name.text);
    }
    current = current.parent;
  }
  return undefined;
}

function recordDatabaseReference(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  client: ClientResolution,
  node: ts.CallExpression,
  apiName: "from" | "rpc",
  operation: SupabaseApplicationOperation | "references",
  targetKind: "relation" | "routine",
  schemaToken: DatabaseTargetToken,
  schemaExplicit: boolean,
  nameToken: DatabaseTargetToken,
  target: ReturnType<typeof targetFor>,
  argumentEvidence?: RpcArgumentEvidence,
  fieldNames: readonly string[] = [],
  callerWitness?: SourceLocation
): SupabaseApplicationDatabaseReferenceFact | undefined {
  if (state.databaseReferences.length >= state.limits.maxDatabaseReferences) {
    markTruncated(
      state,
      ["catalog_linkage", "final_application_linkage_summary"],
      "SUPABASE_APPLICATION_DATABASE_REFERENCE_LIMIT",
      "DATABASE_REFERENCE_LIMIT"
    );
    return undefined;
  }
  const location = safeLocation(module, node);
  const excluded = [schemaToken, nameToken].find((token) =>
    token.state === "excluded"
  ) as Extract<DatabaseTargetToken, { readonly state: "excluded" }> |
    undefined;
  const dynamic = schemaToken.state === "dynamic" ||
    nameToken.state === "dynamic";
  const uniqueExactRelationCandidate =
    targetKind === "relation" &&
    schemaToken.state === "static" &&
    nameToken.state === "static" &&
    target.target.confidence === "may" &&
    target.target.objectId !== undefined &&
    target.target.candidateObjectIds.length === 1;
  const terminalState: SupabaseApplicationDatabaseReferenceTerminalState =
    excluded !== undefined
      ? "EXCLUDED_WITH_REASON"
      : dynamic
        ? "EXPLICIT_DYNAMIC_UNSUPPORTED"
        : target.target.objectId !== undefined &&
            (target.target.confidence === "confirmed" ||
              uniqueExactRelationCandidate || callerWitness !== undefined)
          ? "LINKED"
          : "STATIC_UNRESOLVED";
  const schema = schemaToken.state === "static"
    ? schemaToken.value
    : undefined;
  const name = nameToken.state === "static" ? nameToken.value : undefined;
  const catalogName = target.object?.identity.name;
  const opaqueName = targetKind !== "relation" || name === undefined
    ? undefined
    : catalogName !== undefined && isRedactedPostgresRelation(catalogName)
      ? catalogName
      : redactedPostgresIdentifier(name, "relation");
  const publicName = opaqueName ?? name;
  const visibleFields = opaqueName === undefined
    ? fieldNames
    : fieldNames.filter((field) => !isSecretLikePostgresIdentifier(field));
  const referenceId = stableId(
    "supabase-application-database-reference",
    canonicalDatabaseJson({
      apiName,
      clientId: client.fact.clientId,
      moduleId: module.moduleId,
      operation,
      profileId: profile.id,
      schema: schema ?? null,
      name: name ?? null,
      startColumn: location.startColumn,
      startLine: location.startLine,
      targetKind,
      terminalState,
      observedArgumentCount: argumentEvidence?.observedArgumentCount ?? null,
      argumentShape: argumentEvidence?.argumentShape ?? null,
      argumentNames: argumentEvidence?.argumentNames ?? [],
      argumentValueKinds: argumentEvidence?.argumentValueKinds ?? [],
      ...(callerWitness === undefined ? {} : { callerWitness: callerWitness as unknown as DatabaseJsonValue }),
      fieldNames
    })
  );
  const owner = ownerSymbol(node, module);
  const reference: SupabaseApplicationDatabaseReferenceFact = {
    referenceId,
    ...(callerWitness === undefined ? {} : { callerWitness }),
    clientId: client.fact.clientId,
    moduleId: module.moduleId,
    path: module.source.path,
    ...(owner === undefined
      ? {}
      : { ownerSymbolId: owner }),
    profileId: profile.id,
    apiName,
    operation,
    targetKind,
    ...(schema === undefined ? {} : { schema }),
    ...(schemaExplicit && schema !== undefined && IDENTIFIER.test(schema) &&
      !isSecretLikePostgresIdentifier(schema) ? { explicitSchema: schema } : {}),
    ...(publicName === undefined ? {} : { name: publicName }),
    ...(argumentEvidence?.observedArgumentCount === undefined
      ? {}
      : { observedArgumentCount: argumentEvidence.observedArgumentCount }),
    ...(argumentEvidence === undefined
      ? {}
      : {
          argumentShape: argumentEvidence.argumentShape,
          argumentNames: argumentEvidence.argumentNames,
          argumentValueKinds: argumentEvidence.argumentValueKinds
        }),
    ...(visibleFields.length === 0 ? {} : { fieldNames: visibleFields }),
    location,
    target: target.target,
    terminalState,
    ...(excluded === undefined ? {} : { exclusionReason: excluded.reason }),
    sourceIntentOnly: true
  };
  state.databaseReferences.push(reference);
  if (terminalState === "EXPLICIT_DYNAMIC_UNSUPPORTED") {
    addDiagnostic(
      state,
      "SUPABASE_DYNAMIC_DATABASE_TARGET",
      "DYNAMIC_DATABASE_TARGET",
      "warning",
      referenceId
    );
  } else if (terminalState === "STATIC_UNRESOLVED") {
    addDiagnostic(
      state,
      "SUPABASE_STATIC_DATABASE_TARGET_UNRESOLVED",
      "STATIC_DATABASE_TARGET_UNRESOLVED",
      "warning",
      referenceId
    );
  } else if (terminalState === "EXCLUDED_WITH_REASON") {
    addDiagnostic(
      state,
      "SUPABASE_DATABASE_TARGET_EXCLUDED",
      excluded?.reason ?? "TARGET_EXCLUDED",
      "warning",
      referenceId
    );
  }
  return reference;
}

function addCall(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  client: ClientResolution,
  node: ts.CallExpression,
  apiName: string,
  operation: SupabaseApplicationOperation,
  readBack: boolean,
  authEvidence: SupabaseAuthEvidence,
  target: ReturnType<typeof targetFor>,
  dependencyObjectIds: readonly string[],
  databaseReferenceId?: string
): void {
  if (state.calls.length >= state.limits.maxCalls) {
    markTruncated(
      state,
      ["operation_classification"],
      "SUPABASE_APPLICATION_CALL_LIMIT",
      "CALL_LIMIT"
    );
    return;
  }
  const location = safeLocation(module, node);
  const callId = stableId(
    "supabase-application-call",
    canonicalDatabaseJson({
      apiName,
      clientId: client.fact.clientId,
      moduleId: module.moduleId,
      operation,
      profileId: profile.id,
      readBack,
      startColumn: location.startColumn,
      startLine: location.startLine
    })
  );
  const derived = deriveContext(
    client.fact.runtimeSurface,
    client.fact.credentialClass,
    authEvidence === "none"
      ? client.fact.authenticationEvidence
      : authEvidence
  );
  const controls = controlsFor(state, operation, target.object);
  if (
    authEvidence === "auth_admin_operation" &&
    client.fact.credentialClass !== "secret_or_legacy_service_role"
  ) {
    addDiagnostic(
      state,
      "SUPABASE_UNPROVEN_ADMIN_CALL",
      "ADMIN_CALL_WITHOUT_PROVEN_ADMIN_CREDENTIAL",
      "warning",
      callId
    );
    degrade(state, ["auth_sensitive_calls", "authentication_evidence"]);
  }
  if (
    authEvidence === "session_storage_read" &&
    (
      derived === "server_session_capable" ||
      derived === "edge_session_capable"
    )
  ) {
    addDiagnostic(
      state,
      "SUPABASE_SESSION_READ_NOT_USER_VERIFICATION",
      "GET_SESSION_NOT_AUTHENTICATION_PROOF",
      "warning",
      callId
    );
  }
  const owner = ownerSymbol(node, module);
  state.calls.push({
    callId,
    clientId: client.fact.clientId,
    moduleId: module.moduleId,
    path: module.source.path,
    ...(owner === undefined ? {} : { ownerSymbolId: owner }),
    profileId: profile.id,
    apiName,
    operation,
    readBack,
    authEvidence,
    derivedContext: derived,
    location,
    target: target.target,
    dependencyObjectIds: [...new Set(dependencyObjectIds)]
      .sort(compareCodePoints),
    controls,
    sourceIntentOnly: true,
    ...(databaseReferenceId === undefined ? {} : { databaseReferenceId })
  });
  state.links += (target.target.objectId === undefined ? 0 : 1) +
    dependencyObjectIds.length;
  if (state.links > state.limits.maxLinks) {
    markTruncated(
      state,
      ["catalog_linkage"],
      "SUPABASE_APPLICATION_LINK_LIMIT",
      "LINK_LIMIT"
    );
  }
}

const postgrestOperations = new Set(["select", "insert", "update", "upsert", "delete"]);
const postgrestBuilderMethods = new Set([
  "abortSignal", "containedBy", "contains", "csv", "eq", "filter", "gt", "gte",
  "ilike", "ilikeAllOf", "ilikeAnyOf", "in", "is", "like", "likeAllOf", "likeAnyOf",
  "limit", "lt", "lte", "match", "maybeSingle", "neq", "not", "or", "order",
  "overlaps", "range", "rangeAdjacent", "rangeGt", "rangeGte", "rangeLt", "rangeLte",
  "returns", "select", "single", "textSearch", "throwOnError", "then"
]);
const storageBucketMethods = new Set([
  "copy", "createSignedUploadUrl", "createSignedUrl", "createSignedUrls", "download",
  "exists", "getPublicUrl", "info", "list", "move", "remove", "update",
  "upload", "uploadToSignedUrl"
]);

function emitStorageCallTargets(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  client: ClientResolution,
  steps: readonly ChainStep[]
): void {
  const emit = state.input.onExternalCallTarget;
  const packageName = client.fact.packageFamily;
  if (emit === undefined || packageName === "multiple_recognized_supabase_families") return;
  const [from, operation] = steps;
  if (from === undefined) return;
  emit({ calleeName: from.name, location: safeLocation(module, from.call),
    profileId: profile.id, packageName });
  if (operation !== undefined && storageBucketMethods.has(operation.name)) {
    emit({ calleeName: operation.name, location: safeLocation(module, operation.call),
      profileId: profile.id, packageName });
  }
}

function emitPostgrestCallTargets(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  client: ClientResolution,
  steps: readonly ChainStep[],
  fromIndex: number,
  rpcIndex: number
): void {
  const emit = state.input.onExternalCallTarget;
  const packageName = client.fact.packageFamily;
  if (emit === undefined || packageName === "multiple_recognized_supabase_families") return;
  const start = rpcIndex === -1 ? fromIndex : rpcIndex;
  if (start > 1 || (start === 1 && steps[0]?.name !== "schema")) return;
  let builder = rpcIndex !== -1;
  for (const step of steps.slice(start + 1)) {
    if (!(builder ? postgrestBuilderMethods : postgrestOperations).has(step.name)) break;
    builder = true;
    emit({ calleeName: step.name, location: safeLocation(module, step.call),
      profileId: profile.id, packageName });
    if (step.name === "then") break;
  }
}

function knownFallbackCaller(
  state: AnalysisState,
  module: ModuleState,
  receiver: ts.Identifier,
  profile: AnalysisProfile
): {client: ClientResolution; witness: SourceLocation} | undefined {
  const { declaration, initializer } = lexicalInitializer(receiver, true);
  if (!declaration || !initializer || !ts.isIdentifier(declaration.name) ||
      !(declaration.parent.flags & ts.NodeFlags.Const)) return undefined;
  const branch = unwrap(initializer);
  if (!ts.isBinaryExpression(branch) ||
      branch.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken ||
      !ts.isPropertyAccessExpression(branch.left) || branch.left.questionDotToken ||
      !ts.isIdentifier(branch.left.expression)) return undefined;
  // Restrict the witness to a parameter of the immediate callable. Aliases
  // or writes before the initializer could otherwise change the property.
  let owner: ts.Node | undefined = declaration.parent;
  while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
  if (!owner || !(ts.isFunctionDeclaration(owner) || ts.isArrowFunction(owner) ||
      ts.isFunctionExpression(owner)) || !owner.body) return undefined;
  const input = branch.left.expression;
  const key = branch.left.name.text;
  if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  const position = owner.parameters.findIndex(parameter => ts.isIdentifier(parameter.name) &&
    parameter.name.text === input.text && !parameter.dotDotDotToken);
  const callable = ts.isFunctionDeclaration(owner) ? owner.name :
    ts.isVariableDeclaration(owner.parent) && ts.isIdentifier(owner.parent.name) ? owner.parent.name : undefined;
  if (position < 0 || !callable) return undefined;
  const stop = branch.getStart();
  let unsafe = false;
  const scanned = visitBounded(owner.body, node => {
    if (node.getStart() >= stop) return "skip";
    if (!ts.isIdentifier(node) || node.text !== input.text) return;
    const use = node.parent;
    if (ts.isPropertyAccessExpression(use) && use.expression === node &&
        !assigned(use) && !ts.isDeleteExpression(use.parent) &&
        (!ts.isCallExpression(use.parent) || use.parent.expression !== use)) return;
    unsafe = true;
    return "stop";
  }, 4_096);
  if (!scanned || unsafe) return undefined;
  for (const caller of state.callersByFunction.get(callableKey(module, callable.text)) ?? []) {
    if (!consume(state, 1, ["wrapper_propagation"])) break;
    const callee = unwrap(caller.call.expression);
    if (!ts.isIdentifier(callee) || !caller.module.imports.has(callee.text) || lexicallyShadowed(caller.module, callee) ||
        !applicationQueryAppliesToProfile(caller.call, profile)) continue;
    const actual = caller.call.arguments[position];
    if (!actual || caller.call.arguments.some(ts.isSpreadElement)) continue;
    const shapes = finiteObjectShapes(actual);
    if (!shapes || !shapes.every(shape => !shape.has(key))) continue;
    const client = resolveClientExpression(state, module, branch.right, profile,
      { values: new Map(), chain: [] }, 0, receiver.text, new Set());
    if (client?.fact.defaultSchema != null) {
      return { client, witness: safeLocation(caller.module, caller.call) };
    }
  }
  return undefined;
}

function inspectDatabaseCall(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  call: ts.CallExpression
): void {
  if (nestedChainReceiver(call)) return;
  const chain = callChain(call, state.limits.maxChainLength) ?? boundRpcChain(call);
  if (chain === undefined) return;
  const fromIndex = chain.steps.findIndex((step) => step.name === "from");
  const rpcIndex = chain.steps.findIndex((step) => step.name === "rpc");
  if (fromIndex === -1 && rpcIndex === -1) return;
  const storage = fromIndex === 0 && rpcIndex === -1 &&
    ts.isPropertyAccessExpression(chain.root) && chain.root.name.text === "storage";
  const clientRoot = storage && ts.isPropertyAccessExpression(chain.root)
    ? unwrap(chain.root.expression) : chain.root;
  const parameter = ts.isIdentifier(clientRoot)
    ? enclosingParameter(module, call, clientRoot.text)
    : undefined;
  const resolvedClient = parameter === undefined
    ? resolveClientExpression(
      state,
      module,
      clientRoot,
      profile,
      { values: new Map(), chain: [] },
      0,
      ts.isIdentifier(clientRoot) ? clientRoot.text : "client",
      new Set()
    )
    : parameterClient(state, parameter, profile);
  const rpcSite = rpcIndex === -1 ? undefined : chain.steps[rpcIndex];
  const fallback = rpcSite !== undefined && resolvedClient?.fact.defaultSchema == null &&
      rpcArgumentEvidence(rpcSite.arguments[1]).argumentSets !== undefined && ts.isIdentifier(clientRoot)
    ? knownFallbackCaller(state, module, clientRoot, profile) : undefined;
  const client = fallback?.client ?? resolvedClient;
  if (client === undefined) {
    if (storage) return;
    degrade(state, ["factory_provenance", "wrapper_propagation"]);
    return;
  }
  if (state.clients.size > state.limits.maxClients) {
    markTruncated(
      state,
      ["wrapper_propagation"],
      "SUPABASE_APPLICATION_CLIENT_LIMIT",
      "CLIENT_LIMIT"
    );
    return;
  }
  if (storage) {
    emitStorageCallTargets(state, module, profile, client, chain.steps);
    return;
  }
  emitPostgrestCallTargets(state, module, profile, client, chain.steps, fromIndex, rpcIndex);
  const schemaStep = chain.steps.find((step) => step.name === "schema");
  const schemaToken: DatabaseTargetToken = schemaStep === undefined
    ? client.fact.defaultSchema === null
      ? { state: "excluded", reason: "default_schema_unresolved" }
      : { state: "static", value: client.fact.defaultSchema }
    : databaseTargetToken(schemaStep.arguments[0]);
  const schema = schemaToken.state === "static"
    ? schemaToken.value
    : undefined;
  if (schema === undefined) degrade(state, ["schema_resolution"]);

  if (rpcIndex !== -1) {
    const rpc = chain.steps[rpcIndex] as ChainStep;
    const record = (
      site: ModuleState,
      node: ts.CallExpression,
      nameArg: ts.Expression | undefined,
      args: ts.Expression | undefined,
    ): void => {
      const nameToken = databaseTargetToken(nameArg);
      const name = nameToken.state === "static" ? nameToken.value : undefined;
      const evidence = rpcArgumentEvidence(args);
      const selected = targetFor(
        state,
        schema,
        name,
        ["function", "procedure"],
        "execute",
        evidence.argumentSets,
      );
      const target = fallback && selected.target.objectId !== undefined
        ? { ...selected, target: { ...selected.target, confidence: "may" as const } }
        : selected;
      const reference = recordDatabaseReference(
        state,
        site,
        profile,
        client,
        node,
        "rpc",
        "execute",
        "routine",
        schemaToken,
        schemaStep !== undefined,
        nameToken,
        target,
        evidence, [], fallback?.witness,
      );
      addCall(
        state,
        site,
        profile,
        client,
        node,
        "rpc",
        "execute",
        false,
        "none",
        target,
        [],
        reference?.referenceId,
      );
    };
    record(module, rpc.call, rpc.arguments[0], rpc.arguments[1]);
    const nameParam = forwardedRpcParameter(module, rpc.arguments[0]);
    if (nameParam) {
      const argsParam = forwardedRpcParameter(module, rpc.arguments[1]);
      const callers =
        state.callersByFunction.get(
          callableKey(module, nameParam.functionName),
        ) ?? [];
      for (const caller of callers) {
        if (!consume(state, 1, ["wrapper_propagation"])) break;
        const callee = unwrap(caller.call.expression);
        if (
          !ts.isIdentifier(callee) ||
          lexicallyShadowed(caller.module, callee) ||
          !applicationQueryAppliesToProfile(caller.call, profile)
        )
          continue;
        let scope: ts.Node | undefined = callee.parent;
        let shadowed = false;
        while (scope && !ts.isSourceFile(scope)) {
          if (
            (ts.isFunctionLike(scope) &&
              scope.parameters.some(
                (p) => bindingPath(p.name, callee.text) !== undefined,
              )) ||
            (ts.isBlock(scope) &&
              directlyDeclares(scope.statements, callee.text))
          ) {
            shadowed = true;
            break;
          }
          scope = scope.parent;
        }
        if (shadowed) continue;
        const nameArg = caller.call.arguments[nameParam.parameterIndex];
        if (databaseTargetToken(nameArg).state !== "static") continue;
        const args =
          argsParam?.functionName === nameParam.functionName
            ? caller.call.arguments[argsParam.parameterIndex]
            : rpc.arguments[1];
        record(caller.module, caller.call, nameArg, args);
      }
    }
    return;
  }

  const from = chain.steps[fromIndex] as ChainStep;
  const nameToken = databaseTargetToken(from.arguments[0]);
  const name = nameToken.state === "static" ? nameToken.value : undefined;
  const operationSteps = chain.steps.slice(fromIndex + 1).filter((step) =>
    postgrestOperations.has(step.name)
  );
  const hasMutation = operationSteps.some((step) =>
    ["insert", "update", "upsert", "delete"].includes(step.name)
  );
  const referenceOperation: SupabaseApplicationOperation | "references" =
    hasMutation
      ? "update"
      : operationSteps.some((step) => step.name === "select")
        ? "read"
        : "references";
  const target = targetFor(
    state,
    schema,
    name,
    ["table", "view", "materialized_view", "relation_frontier"],
    referenceOperation === "references" ? "read" : referenceOperation
  );
  const reference = recordDatabaseReference(
    state,
    module,
    profile,
    client,
    from.call,
    "from",
    referenceOperation,
    "relation",
    schemaToken,
    schemaStep !== undefined,
    nameToken,
    target,
    undefined,
    admittedQueryFieldNames(
      state,
      schema,
      name,
      chain.steps.slice(fromIndex + 1)
    )
  );
  if (operationSteps.length === 0) return;
  for (const step of operationSteps) {
    const operations: SupabaseApplicationOperation[] =
      step.name === "upsert"
        ? ["insert", "update"]
        : step.name === "select"
          ? ["read"]
          : [step.name as SupabaseApplicationOperation];
    for (const operation of operations) {
      const dependencies: string[] = [];
      if (step.name === "select") {
        const selectLiteral = step.arguments[0];
        if (
          selectLiteral !== undefined &&
          ts.isStringLiteralLike(unwrap(selectLiteral))
        ) {
          const parsed = parsePostgrestSelectReferences(
            (unwrap(selectLiteral) as ts.StringLiteralLike).text,
            {
              maxBytes: state.limits.maxSelectBytes,
              maxTokens: state.limits.maxSelectTokens,
              maxDepth: state.limits.maxSelectDepth,
              maxRelations: state.limits.maxSelectRelations
            }
          );
          if (!parsed.complete) {
            degrade(state, ["nested_select_dependencies"]);
            state.truncated ||= parsed.truncated;
          }
          for (const reference of parsed.references) {
            const dependency = targetFor(
              state,
              reference.schema ?? schema,
              reference.relation,
              ["table", "view", "materialized_view", "relation_frontier"],
              "read"
            );
            if (
              reference.foreignKey !== undefined &&
              dependency.object !== undefined &&
              target.object !== undefined &&
              !hasCatalogRelationEvidence(
                state,
                target.object,
                dependency.object
              )
            ) {
              degrade(state, ["nested_select_dependencies"]);
              continue;
            }
            if (dependency.object !== undefined) {
              dependencies.push(dependency.object.id);
            }
          }
        } else if (selectLiteral !== undefined) {
          degrade(state, ["nested_select_dependencies"]);
        }
      }
      addCall(
        state,
        module,
        profile,
        client,
        step.call,
        step.name,
        operation,
        step.name === "select" && hasMutation,
        "none",
        target,
        dependencies,
        reference?.referenceId
      );
    }
  }
}

function inspectAuthCall(
  state: AnalysisState,
  module: ModuleState,
  profile: AnalysisProfile,
  call: ts.CallExpression
): void {
  const auth = authCall(call);
  if (auth === undefined) return;
  const client = resolveClientExpression(
    state,
    module,
    auth.root,
    profile,
    { values: new Map(), chain: [] },
    0,
    ts.isIdentifier(auth.root) ? auth.root.text : "client",
    new Set()
  );
  if (client === undefined) return;
  addCall(
    state,
    module,
    profile,
    client,
    call,
    auth.apiName,
    "auth_sensitive",
    false,
    auth.evidence,
    targetFor(state, undefined, undefined, [], "auth_sensitive"),
    []
  );
}

function validateIdentity(input: SupabaseApplicationLinkageInput): void {
  const context = input.catalog.context;
  const security = input.securityAnalysis;
  if (
    input.catalog.layer !== "source_intent" ||
    context.kind !== "workspace" ||
    canonicalDatabaseJson(
      context as unknown as DatabaseJsonValue
    ) !== canonicalDatabaseJson(
      input.workspace as unknown as DatabaseJsonValue
    ) ||
    canonicalDatabaseJson(
      security.identity.workspace as unknown as DatabaseJsonValue
    ) !== canonicalDatabaseJson(
      input.workspace as unknown as DatabaseJsonValue
    ) ||
    security.identity.adapter.adapterId !== input.catalog.adapter.adapterId ||
    security.sourceKind !== "source_intent" ||
    input.profiles.length === 0 ||
    input.profiles.some((profile) =>
      !input.workspace.profiles.includes(profile.id)
    )
  ) {
    throw new TypeError(
      "Supabase application linkage rejected a stale or inconsistent handoff."
    );
  }
  if ((input.generatedColumnContracts ?? []).some((contract) => !isSupabaseColumnContractAdmitted(contract))) {
    throw new TypeError("Generated column contracts are not admitted.");
  }
}

export function isSupabaseColumnContractAdmitted(
  contract: NonNullable<SupabaseApplicationLinkageInput["generatedColumnContracts"]>[number]
): boolean {
  return IDENTIFIER.test(contract.schema) && IDENTIFIER.test(contract.table) &&
    contract.columns.length <= 10_000 && contract.columns.every((column) => IDENTIFIER.test(column));
}

function validateModuleResolutions(
  input: SupabaseApplicationLinkageInput
): void {
  const sourcePaths = new Set(input.sources.map((source) => source.path));
  const targetsByKey = new Map<string, string>();
  for (const entry of input.moduleResolutions ?? []) {
    const paths = [entry.containingPath, entry.workspacePath];
    if (
      entry.moduleSpecifier.length === 0 ||
      entry.moduleSpecifier.includes("\u0000") ||
      paths.some((value) =>
        value.length === 0 ||
        value.includes("\u0000") ||
        value.includes("\\") ||
        path.posix.isAbsolute(value) ||
        value.split("/").includes("..") ||
        !sourcePaths.has(value)
      )
    ) {
      throw new TypeError(
        "Supabase application module resolution is not admitted."
      );
    }
    const key = `${entry.containingPath}\u0000${entry.moduleSpecifier}`;
    const existing = targetsByKey.get(key);
    if (existing !== undefined && existing !== entry.workspacePath) {
      throw new TypeError(
        "Supabase application module resolution is ambiguous."
      );
    }
    targetsByKey.set(key, entry.workspacePath);
  }
}

function coverageResult(
  state: AnalysisState
): readonly SupabaseApplicationCoverage[] {
  if (
    state.truncated ||
    [...state.coverage.entries()].some(([capability, status]) =>
      capability !== "final_application_linkage_summary" &&
      status !== "supported"
    )
  ) {
    degrade(state, ["final_application_linkage_summary"]);
  }
  return SUPABASE_JS_APPLICATION_CAPABILITIES.map((capabilityId) => {
    const status = state.coverage.get(capabilityId) ?? "failed";
    return {
      capabilityId,
      status,
      reasonCode: status === "supported"
        ? "ANALYSIS_COMPLETE"
        : state.truncated
          ? "ANALYSIS_TRUNCATED"
          : "ANALYSIS_INCOMPLETE"
    };
  });
}

function buildResult(
  state: AnalysisState,
  clients: readonly SupabaseClientFact[],
  calls: readonly SupabaseApplicationCallFact[],
  databaseReferences: readonly SupabaseApplicationDatabaseReferenceFact[]
): SupabaseApplicationLinkageResult {
  const coverage = coverageResult(state);
  const diagnostics = [...state.diagnostics].sort((left, right) =>
    compareCodePoints(
      `${left.code}\u0000${left.reasonCode}\u0000${left.callId ?? ""}`,
      `${right.code}\u0000${right.reasonCode}\u0000${right.callId ?? ""}`
    )
  );
  const semantic: DatabaseJsonValue = {
    calls: calls as unknown as DatabaseJsonValue,
    clients: clients as unknown as DatabaseJsonValue,
    databaseReferences: databaseReferences as unknown as DatabaseJsonValue,
    coverage: coverage as unknown as DatabaseJsonValue,
    diagnostics: diagnostics as unknown as DatabaseJsonValue,
    identity: {
      catalogContentId: state.input.catalog.contentId,
      catalogId: state.input.catalog.id,
      extractorId: SUPABASE_JS_APPLICATION_LINKAGE_ID,
      extractorVersion: SUPABASE_JS_APPLICATION_LINKAGE_VERSION,
      securityAnalysisId: state.input.securityAnalysis.analysisId,
      workspace: state.input.workspace as unknown as DatabaseJsonValue
    },
    truncated: state.truncated,
    work: state.work
  };
  const analysisHash = sha256(canonicalDatabaseJson({
    domain: "impact-atlas.supabase-application-linkage.v2",
    semantic
  }));
  const incomplete = state.truncated ||
    coverage.some((entry) => entry.status !== "supported");
  return freezeDatabaseValue({
    formatVersion: 1,
    analysisId: stableId("supabase-application-analysis", analysisHash),
    analysisHash,
    generatedAt: state.input.catalog.generatedAt,
    sourceKind: "source_intent",
    limitation:
      "Static application source intent only; not runtime authentication, deployed credentials, request execution, RLS authorization, reachability, or production access.",
    identity: {
      workspace: state.input.workspace,
      catalogId: state.input.catalog.id,
      catalogContentId: state.input.catalog.contentId,
      securityAnalysisId: state.input.securityAnalysis.analysisId,
      extractorId: SUPABASE_JS_APPLICATION_LINKAGE_ID,
      extractorVersion: SUPABASE_JS_APPLICATION_LINKAGE_VERSION
    },
    coverage,
    clients,
    databaseReferences,
    calls,
    diagnostics,
    truncated: state.truncated,
    analyzedWork: state.work,
    conclusion: incomplete
      ? "withheld"
      : databaseReferences.length === 0
        ? "no_supported_calls"
        : "linked"
  } satisfies SupabaseApplicationLinkageResult);
}

export function analyzeSupabaseJsApplicationLinkage(
  input: SupabaseApplicationLinkageInput
): SupabaseApplicationLinkageResult {
  validateIdentity(input);
  validateModuleResolutions(input);
  const limits = resolveLimits(input.limits);
  const sourceModules = input.sources.filter((source) =>
    /\.(?:[cm]?[jt]sx?)$/iu.test(source.path)
  );
  const modules = new Map(
    sourceModules.map((source) => {
      const parsed = parseModule(source);
      return [parsed.source.path.replaceAll("\\", "/"), parsed];
    })
  );
  const packageScan = packageVersions(input.sources, limits);
  const coverage = new Map(
    SUPABASE_JS_APPLICATION_CAPABILITIES.map((capability) => [
      capability,
      "supported" as const
    ])
  );
  const state: AnalysisState = {
    input,
    limits,
    modules,
    packages: packageScan.versions,
    coverage,
    clients: new Map(),
    clientResolutions: new Map(),
    parameterClients: new Map(),
    callersByFunction: new Map(),
    moduleResolutions: new Map(
      (input.moduleResolutions ?? []).map((entry) => [
        `${entry.containingPath}\u0000${entry.moduleSpecifier}`,
        entry.workspacePath
      ])
    ),
    calls: [],
    databaseReferences: [],
    diagnostics: [],
    work: packageScan.work,
    factories: 0,
    wrappers: 0,
    aliases: 0,
    targets: 0,
    links: 0,
    truncated: packageScan.truncated
  };
  applyCatalogTypeCoverage(state);
  if (packageScan.truncated) {
    degrade(state, ["package_detection", "package_version"], "failed");
  }
  indexCallers(state);
  for (const module of modules.values()) {
    for (const profile of input.profiles) {
      const visit = (node: ts.Node): void => {
        if (!consume(state, 1, ["final_application_linkage_summary"])) return;
        if (
          ts.isCallExpression(node) &&
          applicationQueryAppliesToProfile(node, profile)
        ) {
          inspectDatabaseCall(state, module, profile, node);
          inspectAuthCall(state, module, profile, node);
        }
        if (!state.truncated) ts.forEachChild(node, visit);
      };
      visit(module.sourceFile);
    }
  }
  const clients = [...state.clients.values()].sort((left, right) =>
    compareCodePoints(left.clientId, right.clientId)
  );
  const calls = [...state.calls].sort((left, right) =>
    compareCodePoints(left.callId, right.callId)
  );
  const databaseReferences = [...state.databaseReferences].sort(
    (left, right) => compareCodePoints(left.referenceId, right.referenceId)
  );
  let result = buildResult(state, clients, calls, databaseReferences);
  if (
    Buffer.byteLength(
      canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
      "utf8"
    ) > limits.maxSerializedBytes
  ) {
    state.truncated = true;
    degrade(state, SUPABASE_JS_APPLICATION_CAPABILITIES, "failed");
    addDiagnostic(
      state,
      "SUPABASE_APPLICATION_SERIALIZED_LIMIT",
      "SERIALIZED_RESULT_LIMIT",
      "error"
    );
    result = buildResult(state, clients, calls, databaseReferences);
  }
  while (
    Buffer.byteLength(
      canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
      "utf8"
    ) > limits.maxSerializedBytes &&
    (calls.length > 0 || databaseReferences.length > 0 || clients.length > 0)
  ) {
    if (calls.length > 0) calls.pop();
    else if (databaseReferences.length > 0) databaseReferences.pop();
    else clients.pop();
    result = buildResult(state, clients, calls, databaseReferences);
  }
  if (
    Buffer.byteLength(
      canonicalDatabaseJson(result as unknown as DatabaseJsonValue),
      "utf8"
    ) > limits.maxSerializedBytes
  ) {
    throw new RangeError(
      "Supabase application-linkage result exceeds its safe serialized bound."
    );
  }
  return result;
}

export function projectSupabaseApplicationDatabaseReferences(
  result: SupabaseApplicationLinkageResult,
  bindCatalog?: true
): ApplicationDatabaseReferenceAnalysis;
export function projectSupabaseApplicationDatabaseReferences(
  result: SupabaseApplicationLinkageResult,
  bindCatalog: false
): UnboundApplicationDatabaseReferenceAnalysis;
export function projectSupabaseApplicationDatabaseReferences(
  result: SupabaseApplicationLinkageResult,
  bindCatalog = true
): ApplicationDatabaseReferenceAnalysis | UnboundApplicationDatabaseReferenceAnalysis {
  const callsByReference = new Map<string, SupabaseApplicationCallFact[]>();
  for (const call of result.calls) {
    if (call.databaseReferenceId === undefined) continue;
    const calls = callsByReference.get(call.databaseReferenceId);
    if (calls === undefined) callsByReference.set(call.databaseReferenceId, [call]);
    else calls.push(call);
  }
  const projection = {
    workspace: result.identity.workspace,
    sourceAnalysisId: bindCatalog ? result.analysisId : stableId(
      "supabase-unbound-application",
      canonicalDatabaseJson({
        workspace: result.identity.workspace as unknown as DatabaseJsonValue,
        extractorVersion: result.identity.extractorVersion
      })
    ),
    references: result.databaseReferences.map((reference):
      Omit<ApplicationDatabaseReferenceAnalysis["references"][number], "referenceId"> => {
      const calls = callsByReference.get(reference.referenceId) ?? [];
      const operation = reference.operation === "read"
        ? "reads" as const
        : reference.operation === "execute"
          ? "executes" as const
          : reference.operation === "references"
            ? "references" as const
            : "writes" as const;
      const terminalState = !bindCatalog && (reference.terminalState === "LINKED" ||
        reference.exclusionReason === "default_schema_unresolved")
        ? "STATIC_UNRESOLVED" : reference.terminalState;
      const exclusionReason = !bindCatalog && terminalState === "STATIC_UNRESOLVED"
        ? "catalog_association_unproven" : reference.exclusionReason;
      const schema = bindCatalog ? reference.schema : reference.explicitSchema;
      return {
        callId: bindCatalog ? reference.referenceId : stableId(
          "supabase-unbound-query",
          canonicalDatabaseJson({
            location: reference.location as unknown as DatabaseJsonValue,
            apiClass: reference.apiName,
            profileId: reference.profileId
          })
        ),
        path: reference.path,
        moduleId: reference.moduleId,
        ...(reference.ownerSymbolId === undefined
          ? {}
          : { ownerSymbolId: reference.ownerSymbolId }),
        profileId: reference.profileId,
        apiClass: reference.apiName,
        operation,
        contextClass: calls[0]?.derivedContext ?? "static_reference",
        location: reference.location,
        ...(!bindCatalog || reference.callerWitness === undefined ? {} : { callerWitness: reference.callerWitness }),
        targetKind: reference.targetKind,
        ...(schema === undefined
          ? {}
          : { targetSchema: schema }),
        ...(reference.name === undefined
          ? {}
          : { targetName: reference.name }),
        ...(reference.observedArgumentCount === undefined
          ? {}
          : { observedArgumentCount: reference.observedArgumentCount }),
        ...(reference.argumentShape === undefined
          ? {}
          : { argumentShape: reference.argumentShape }),
        ...(reference.argumentNames === undefined
          ? {}
          : { argumentNames: reference.argumentNames }),
        ...(reference.argumentValueKinds === undefined
          ? {}
          : { argumentValueKinds: reference.argumentValueKinds }),
        ...(!bindCatalog || reference.fieldNames === undefined
          ? {}
          : { fieldNames: reference.fieldNames }),
        terminalState,
        ...(exclusionReason === undefined
          ? {}
          : { exclusionReason }),
        ...(!bindCatalog || reference.terminalState !== "LINKED" ||
          reference.target.objectId === undefined
          ? {}
          : { targetObjectId: reference.target.objectId }),
        dependencyObjectIds: bindCatalog && reference.terminalState === "LINKED"
          ? [...new Set(calls.flatMap((call) => call.dependencyObjectIds))]
          : [],
        confidence: bindCatalog ? reference.target.confidence : "unknown",
        securityControlIds: bindCatalog ? [...new Set(calls.flatMap((call) => [
          ...call.controls.capabilityIds,
          ...call.controls.findingIds
        ]))] : []
      };
    }),
    truncated: result.truncated
  };
  return bindCatalog
    ? createApplicationDatabaseReferenceAnalysis({ ...projection, catalogId: result.identity.catalogId })
    : createApplicationDatabaseReferenceAnalysis(projection);
}
