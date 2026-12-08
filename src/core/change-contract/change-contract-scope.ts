import { normalizeWorkspaceRelativePath } from "../workspace/bounded-workspace-file.js";
import {
  CAPABILITY_CODES,
  SCOPE_OPERATIONS,
  SCOPE_SELECTOR_KINDS,
  type CapabilityCode,
  type ChangeContractActionV1,
  type ChangeContractScopeV1,
  type ScopeOperation,
  type ScopeSelectorV1
} from "./change-contract-domain.js";

function compareCodePoints(left: string, right: string): number {
  const leftIterator = left[Symbol.iterator]();
  const rightIterator = right[Symbol.iterator]();
  while (true) {
    const leftNext = leftIterator.next();
    const rightNext = rightIterator.next();
    if (leftNext.done || rightNext.done) {
      return leftNext.done === rightNext.done ? 0 : leftNext.done ? -1 : 1;
    }
    const compared =
      (leftNext.value.codePointAt(0) ?? 0) -
      (rightNext.value.codePointAt(0) ?? 0);
    if (compared !== 0) {
      return compared;
    }
  }
}

function compareRanks<T extends string>(
  left: T,
  right: T,
  vocabulary: readonly T[]
): number {
  return vocabulary.indexOf(left) - vocabulary.indexOf(right);
}

function compareOperations(
  left: readonly ScopeOperation[],
  right: readonly ScopeOperation[]
): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftValue = left[index];
    const rightValue = right[index];
    if (leftValue === undefined || rightValue === undefined) {
      continue;
    }
    const compared = compareRanks(leftValue, rightValue, SCOPE_OPERATIONS);
    if (compared !== 0) {
      return compared;
    }
  }
  return left.length - right.length;
}

export function compareScopeSelectorsV1(
  left: ScopeSelectorV1,
  right: ScopeSelectorV1
): number {
  const kind = compareRanks(left.kind, right.kind, SCOPE_SELECTOR_KINDS);
  if (kind !== 0) {
    return kind;
  }
  if (left.path === null || right.path === null) {
    if (left.path !== right.path) {
      return left.path === null ? -1 : 1;
    }
  } else {
    const path = compareCodePoints(left.path, right.path);
    if (path !== 0) {
      return path;
    }
  }
  const operations = compareOperations(left.operations, right.operations);
  return operations || compareCodePoints(left.selectorId, right.selectorId);
}

function pathIsWithinDirectory(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

function selectorMatchesPath(selector: ScopeSelectorV1, path: string): boolean {
  if (selector.kind === "repository") {
    return true;
  }
  if (selector.path === null) {
    return false;
  }
  return selector.kind === "file"
    ? path === selector.path
    : pathIsWithinDirectory(path, selector.path);
}

function exclusionCoversSelector(
  exclusion: ScopeSelectorV1,
  included: ScopeSelectorV1
): boolean {
  if (exclusion.kind === "repository") {
    return true;
  }
  if (included.kind === "repository" || exclusion.path === null || included.path === null) {
    return false;
  }
  if (included.kind === "file") {
    return exclusion.kind === "file"
      ? exclusion.path === included.path
      : pathIsWithinDirectory(included.path, exclusion.path);
  }
  return (
    exclusion.kind === "directory" &&
    pathIsWithinDirectory(included.path, exclusion.path)
  );
}

export function effectiveScopeOperationsV1(
  scope: ChangeContractScopeV1
): readonly ScopeOperation[] {
  const effective = new Set<ScopeOperation>();
  for (const included of scope.included) {
    for (const operation of included.operations) {
      const whollyExcluded = scope.excluded.some(
        (excluded) =>
          excluded.operations.includes(operation) &&
          exclusionCoversSelector(excluded, included)
      );
      if (!whollyExcluded) {
        effective.add(operation);
      }
    }
  }
  return Object.freeze(
    SCOPE_OPERATIONS.filter((operation) => effective.has(operation))
  );
}

export function deriveRequiredFilesystemCapabilitiesV1(
  scope: ChangeContractScopeV1
): readonly CapabilityCode[] {
  const operations = effectiveScopeOperationsV1(scope);
  const required = new Set<CapabilityCode>();
  if (operations.includes("read")) {
    required.add("filesystem_read");
  }
  if (
    operations.some((operation) =>
      operation === "create" ||
      operation === "modify" ||
      operation === "delete" ||
      operation === "rename"
    )
  ) {
    required.add("filesystem_write");
  }
  return Object.freeze(
    CAPABILITY_CODES.filter((capability) => required.has(capability))
  );
}

function operationAtPathIsInScope(
  scope: ChangeContractScopeV1,
  operation: ScopeOperation,
  path: string
): boolean {
  const normalized = normalizeWorkspaceRelativePath(path);
  if (normalized === undefined || normalized !== path) {
    return false;
  }
  const included = scope.included.some(
    (selector) =>
      selector.operations.includes(operation) &&
      selectorMatchesPath(selector, path)
  );
  if (!included) {
    return false;
  }
  return !scope.excluded.some(
    (selector) =>
      selector.operations.includes(operation) &&
      selectorMatchesPath(selector, path)
  );
}

export function isChangeContractActionInScopeV1(
  scope: ChangeContractScopeV1,
  action: ChangeContractActionV1
): boolean {
  if (action.operation === "rename") {
    return (
      operationAtPathIsInScope(scope, "rename", action.sourcePath) &&
      operationAtPathIsInScope(scope, "rename", action.destinationPath)
    );
  }
  return operationAtPathIsInScope(scope, action.operation, action.path);
}
