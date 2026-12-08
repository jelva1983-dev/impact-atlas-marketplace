import {
  compareCodePoints,
  type DatabaseJsonValue
} from "./canonical-database-json.js";
import type { DatabaseCatalogObject } from "./database-ir.js";

function semanticValue(object: DatabaseCatalogObject): DatabaseJsonValue {
  return {
    attributes: object.attributes,
    dialectDetail: object.dialectDetail ?? null,
    references: object.references.map((reference) => ({
      relation: reference.relation,
      targetKey: reference.targetKey
    }))
  };
}

function isRecord(
  value: DatabaseJsonValue
): value is Readonly<Record<string, DatabaseJsonValue>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function appendPaths(
  before: DatabaseJsonValue,
  after: DatabaseJsonValue,
  path: string,
  output: string[],
  limits: {
    readonly maximumPaths: number;
    readonly maximumDepth: number;
    readonly maximumNodes: number;
  },
  state: { nodes: number },
  depth: number
): boolean {
  state.nodes += 1;
  if (
    output.length >= limits.maximumPaths ||
    state.nodes > limits.maximumNodes ||
    depth > limits.maximumDepth
  ) {
    if (output.length < limits.maximumPaths) {
      output.push(path);
    }
    return true;
  }
  if (
    (before === null || typeof before !== "object") &&
    (after === null || typeof after !== "object")
  ) {
    if (Object.is(before, after)) {
      return false;
    }
    output.push(path);
    return false;
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    if (!Array.isArray(before) || !Array.isArray(after)) {
      output.push(path);
      return false;
    }
    if (before.length !== after.length) {
      output.push(path);
      return false;
    }
    let truncated = false;
    for (let index = 0; index < before.length; index += 1) {
      truncated =
        appendPaths(
          before[index] as DatabaseJsonValue,
          after[index] as DatabaseJsonValue,
          `${path}/${index}`,
          output,
          limits,
          state,
          depth + 1
        ) || truncated;
      if (truncated && (
        output.length >= limits.maximumPaths ||
        state.nodes > limits.maximumNodes
      )) {
        break;
      }
    }
    return truncated;
  }
  const beforeRecord = isRecord(before) ? before : undefined;
  const afterRecord = isRecord(after) ? after : undefined;
  if (beforeRecord === undefined || afterRecord === undefined) {
    output.push(path);
    return false;
  }
  const keys = [...new Set([
    ...Object.keys(beforeRecord),
    ...Object.keys(afterRecord)
  ])].sort(compareCodePoints);
  let truncated = false;
  for (const key of keys) {
    if (
      output.length >= limits.maximumPaths ||
      state.nodes > limits.maximumNodes
    ) {
      truncated = true;
      break;
    }
    const oldValue = beforeRecord[key];
    const newValue = afterRecord[key];
    const escapedKey = key.replaceAll("~", "~0").replaceAll("/", "~1");
    const childPath = `${path}/${escapedKey}`;
    if (oldValue === undefined || newValue === undefined) {
      output.push(childPath);
    } else {
      truncated =
        appendPaths(
          oldValue,
          newValue,
          childPath,
          output,
          limits,
          state,
          depth + 1
        ) ||
        truncated;
    }
  }
  return truncated;
}

export function changedDatabaseObjectPaths(
  before: DatabaseCatalogObject,
  after: DatabaseCatalogObject,
  maximumPaths: number,
  maximumDepth: number,
  maximumNodes: number
): { readonly paths: readonly string[]; readonly truncated: boolean } {
  const paths: string[] = [];
  const truncated = appendPaths(
    semanticValue(before),
    semanticValue(after),
    "",
    paths,
    { maximumPaths, maximumDepth, maximumNodes },
    { nodes: 0 },
    0
  );
  return { paths, truncated };
}
