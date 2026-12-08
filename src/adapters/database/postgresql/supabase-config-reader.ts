import { realpathSync } from "node:fs";
import path from "node:path";

import { parse, type TomlTable } from "smol-toml";

import { sha256 } from "../../../core/infrastructure/hash.js";
import {
  normalizeWorkspaceRelativePath,
  readBoundedWorkspaceUtf8,
  type WorkspaceSnapshotInput
} from "../../../core/workspace/bounded-workspace-file.js";
import {
  DEFAULT_MAX_SUPABASE_CONFIG_BYTES,
  DEFAULT_MAX_SUPABASE_CONFIG_ENTRIES,
  HARD_MAX_SUPABASE_CONFIG_BYTES,
  HARD_MAX_SUPABASE_CONFIG_ENTRIES,
  type SupabaseProjectIssue,
  type SupabaseStaticConfig
} from "./supabase-project-types.js";

interface ConfigReadOptions {
  readonly root: string;
  readonly maxConfigBytes?: number;
  readonly maxConfigEntries?: number;
}

export interface SupabaseConfigReadResult {
  readonly config?: SupabaseStaticConfig;
  readonly issues: readonly SupabaseProjectIssue[];
}

function issue(
  code: SupabaseProjectIssue["code"],
  pathValue: string,
  message: string,
  severity: SupabaseProjectIssue["severity"] = "error"
): SupabaseProjectIssue {
  return { code, severity, message, path: pathValue };
}

function failure(
  entry: SupabaseProjectIssue
): SupabaseConfigReadResult {
  return Object.freeze({
    issues: Object.freeze([entry])
  });
}

function boundedLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
  name: string,
  pathValue: string
): number | SupabaseProjectIssue {
  const selected = value ?? fallback;
  return Number.isSafeInteger(selected) &&
    selected > 0 &&
    selected <= hardMaximum
    ? selected
    : issue(
        "invalid_limit",
        pathValue,
        `${name} must be a positive safe integer no greater than ${hardMaximum}.`
      );
}

function table(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function safeStringArray(
  value: unknown,
  pathValue: string,
  label: string,
  issues: SupabaseProjectIssue[]
): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.some((entry) =>
      typeof entry !== "string" ||
      entry.length === 0 ||
      entry.length > 512 ||
      entry.includes("\0")
    )
  ) {
    issues.push(
      issue(
        "config_invalid_shape",
        pathValue,
        `${label} must be a bounded array of non-empty strings.`
      )
    );
    return [];
  }
  return [...new Set(value)].sort();
}

function safeSchemaPaths(
  value: unknown,
  pathValue: string,
  issues: SupabaseProjectIssue[]
): number {
  const paths = safeStringArray(
    value,
    pathValue,
    "Declarative schema paths",
    issues
  );
  let admitted = 0;
  for (const entry of paths) {
    const normalized = normalizeWorkspaceRelativePath(entry);
    if (
      normalized === undefined ||
      normalized.includes(":") ||
      normalized.length > 512
    ) {
      issues.push(
        issue(
          "config_invalid_shape",
          pathValue,
          "A declarative schema path is not safely workspace-relative."
        )
      );
      continue;
    }
    admitted += 1;
  }
  return admitted;
}

function safeApiSchemas(
  value: unknown,
  pathValue: string,
  issues: SupabaseProjectIssue[]
): readonly string[] {
  const schemas = safeStringArray(
    value,
    pathValue,
    "Configured API schemas",
    issues
  );
  const admitted = schemas.filter((schema) =>
    /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/u.test(schema)
  );
  if (admitted.length !== schemas.length) {
    issues.push(
      issue(
        "config_invalid_shape",
        pathValue,
        "A configured API schema is not a safe unquoted PostgreSQL identifier."
      )
    );
  }
  return admitted;
}

function projectedBoolean(
  value: unknown,
  pathValue: string,
  label: string,
  issues: SupabaseProjectIssue[]
): boolean | undefined {
  if (value === undefined || typeof value === "boolean") {
    return value;
  }
  issues.push(
    issue("config_invalid_shape", pathValue, `${label} must be boolean.`)
  );
  return undefined;
}

function projectedMajorVersion(
  value: unknown,
  pathValue: string,
  issues: SupabaseProjectIssue[]
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 10 &&
    value <= 99
  ) {
    return value;
  }
  issues.push(
    issue(
      "config_invalid_shape",
      pathValue,
      "Database major version must be an integer between 10 and 99."
    )
  );
  return undefined;
}

function secretLikeKey(key: string): boolean {
  return /(?:^|_)(?:access_?key|api_?key|credential|jwt_?secret|pass|password|private_?key|root_?key|secret|secrets|secret_?key|service_?role_?key|token|vault)(?:$|_)/iu
    .test(key);
}

function credentialBearingUrl(value: string): boolean {
  return /:\/\/[^/\s@]+@/u.test(value) ||
    /[?&](?:api_?key|password|secret|token)=/iu.test(value);
}

function suspiciousLiteralValue(value: string): boolean {
  return value.includes("ATLAS_SECRET_CANARY") ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/u.test(value) ||
    /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value) ||
    /^(?:sb_secret_|service_role_|sk_live_|sk_test_)/u.test(value);
}

function inspectValues(
  parsed: TomlTable,
  maximumEntries: number
): {
  readonly environmentReferenceCount: number;
  readonly quarantinedLiteralCount: number;
  readonly limitExceeded: boolean;
} {
  type PendingValue = {
    readonly key: string;
    readonly value: unknown;
    readonly sensitiveContext: boolean;
  };
  const initial = Object.entries(parsed);
  let limitExceeded = initial.length > maximumEntries;
  const stack: PendingValue[] = initial
    .slice(0, maximumEntries)
    .map(([key, value]) => ({
    key,
    value,
    sensitiveContext: secretLikeKey(key)
  }));
  let inspected = 0;
  let environmentReferenceCount = 0;
  let quarantinedLiteralCount = 0;
  const enqueue = (pending: PendingValue): void => {
    if (inspected + stack.length >= maximumEntries) {
      limitExceeded = true;
      return;
    }
    stack.push(pending);
  };

  while (stack.length > 0 && inspected < maximumEntries) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    inspected += 1;
    if (typeof current.value === "string") {
      if (/^env\([A-Za-z_][A-Za-z0-9_]*\)$/u.test(current.value)) {
        environmentReferenceCount += 1;
      } else if (/^encrypted:.+/u.test(current.value)) {
        continue;
      } else if (
        current.value.length > 0 &&
        (
          current.sensitiveContext ||
          credentialBearingUrl(current.value) ||
          suspiciousLiteralValue(current.value)
        )
      ) {
        quarantinedLiteralCount += 1;
      }
      continue;
    }
    if (Array.isArray(current.value)) {
      for (const entry of current.value) {
        enqueue({
          key: current.key,
          value: entry,
          sensitiveContext: current.sensitiveContext
        });
      }
      continue;
    }
    const nested = table(current.value);
    if (nested !== undefined) {
      for (const [key, value] of Object.entries(nested)) {
        enqueue({
          key,
          value,
          sensitiveContext:
            current.sensitiveContext || secretLikeKey(key)
        });
      }
    }
  }
  return {
    environmentReferenceCount,
    quarantinedLiteralCount,
    limitExceeded: limitExceeded || stack.length > 0
  };
}

export function readSupabaseConfig(
  input: WorkspaceSnapshotInput,
  options: ConfigReadOptions
): SupabaseConfigReadResult {
  const pathValue = input.path;
  const maxBytes = boundedLimit(
    options.maxConfigBytes,
    DEFAULT_MAX_SUPABASE_CONFIG_BYTES,
    HARD_MAX_SUPABASE_CONFIG_BYTES,
    "maxConfigBytes",
    pathValue
  );
  const maxEntries = boundedLimit(
    options.maxConfigEntries,
    DEFAULT_MAX_SUPABASE_CONFIG_ENTRIES,
    HARD_MAX_SUPABASE_CONFIG_ENTRIES,
    "maxConfigEntries",
    pathValue
  );
  const invalid = [maxBytes, maxEntries].find(
    (value): value is SupabaseProjectIssue => typeof value !== "number"
  );
  if (invalid !== undefined) {
    return failure(invalid);
  }
  const root = realpathSync.native(path.resolve(options.root));
  const read = readBoundedWorkspaceUtf8(
    input,
    root,
    maxBytes as number
  );
  if ("code" in read) {
    return failure(
      issue(
        "workspace_file_rejected",
        pathValue,
        `Supabase config was rejected safely (${read.code}).`
      )
    );
  }

  let parsed: TomlTable;
  try {
    parsed = parse(read.text, {
      integersAsBigInt: "asNeeded",
      maxDepth: 64
    });
  } catch {
    return failure(
      issue(
        "config_invalid",
        pathValue,
        "Supabase config is not valid supported TOML; source details were quarantined."
      )
    );
  }

  const issues: SupabaseProjectIssue[] = [];
  const inspected = inspectValues(parsed, maxEntries as number);
  if (inspected.limitExceeded) {
    issues.push(
      issue(
        "config_entry_limit",
        pathValue,
        `Supabase config exceeds the configured ${maxEntries} entry limit.`
      )
    );
  }
  if (inspected.quarantinedLiteralCount > 0) {
    issues.push(
      issue(
        "config_secret_literal",
        pathValue,
        "A credential-like literal was quarantined; use an unresolved env(...) reference."
      )
    );
  }
  if (inspected.limitExceeded || inspected.quarantinedLiteralCount > 0) {
    return Object.freeze({
      config: Object.freeze({
        path: pathValue,
        apiSchemasConfigured: false,
        configuredApiSchemas: Object.freeze([]),
        declarativeSchemaPathCount: 0,
        environmentReferenceCount: inspected.environmentReferenceCount,
        quarantinedLiteralCount: inspected.quarantinedLiteralCount
      }),
      issues: Object.freeze(issues)
    });
  }

  const api = table(parsed.api);
  const db = table(parsed.db);
  const migrations = table(db?.migrations);
  const projectId = parsed.project_id;
  if (projectId !== undefined && typeof projectId !== "string") {
    issues.push(
      issue(
        "config_invalid_shape",
        pathValue,
        "Supabase project identifier must be a string when present."
      )
    );
  }
  const databaseMajorVersion = projectedMajorVersion(
    db?.major_version,
    pathValue,
    issues
  );
  const apiEnabled = projectedBoolean(
    api?.enabled,
    pathValue,
    "API enabled",
    issues
  );

  const config: SupabaseStaticConfig = {
    path: pathValue,
    ...(typeof projectId === "string" && projectId.length > 0
      ? { projectIdFingerprint: sha256(projectId) }
      : {}),
    ...(databaseMajorVersion === undefined
      ? {}
      : { databaseMajorVersion }),
    ...(apiEnabled === undefined
      ? {}
      : { apiEnabled }),
    apiSchemasConfigured: api?.schemas !== undefined,
    configuredApiSchemas: Object.freeze(
      safeApiSchemas(api?.schemas, pathValue, issues)
    ),
    declarativeSchemaPathCount: safeSchemaPaths(
      migrations?.schema_paths,
      pathValue,
      issues
    ),
    environmentReferenceCount: inspected.environmentReferenceCount,
    quarantinedLiteralCount: inspected.quarantinedLiteralCount
  };
  return Object.freeze({
    config: Object.freeze(config),
    issues: Object.freeze(issues)
  });
}
