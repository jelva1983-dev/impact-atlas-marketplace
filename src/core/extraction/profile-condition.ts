import ts from "typescript";

import type {
  BuildMode,
  RuntimeTarget
} from "../domain/index.js";

export interface ProfileConstraint {
  readonly expression: string;
  readonly modes?: readonly BuildMode[];
  readonly targets?: readonly RuntimeTarget[];
}

const allModes: readonly BuildMode[] = [
  "development",
  "test",
  "production"
];
const allTargets: readonly RuntimeTarget[] = ["node", "browser", "edge"];

function propertyChain(node: ts.Expression): {
  readonly key: string;
  readonly root: ts.Identifier;
} | undefined {
  if (ts.isIdentifier(node)) {
    return { key: node.text, root: node };
  }
  if (ts.isPropertyAccessExpression(node)) {
    const parent = propertyChain(node.expression);
    return parent === undefined ? undefined : { key: `${parent.key}.${node.name.text}`, root: parent.root };
  }
  return undefined;
}

function equalityParts(
  expression: ts.Expression
): { readonly key: string; readonly root: ts.Identifier; readonly value: string } | undefined {
  if (
    !ts.isBinaryExpression(expression) ||
    (expression.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken &&
      expression.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken)
  ) {
    return undefined;
  }

  if (ts.isStringLiteralLike(expression.right)) {
    const property = propertyChain(expression.left);
    return property === undefined
      ? undefined
      : { ...property, value: expression.right.text };
  }
  if (ts.isStringLiteralLike(expression.left)) {
    const property = propertyChain(expression.right);
    return property === undefined
      ? undefined
      : { ...property, value: expression.left.text };
  }
  return undefined;
}

function constraintFor(
  expression: ts.Expression,
  checker?: ts.TypeChecker,
  conservativeWindow = false
): Omit<ProfileConstraint, "expression"> | undefined {
  if ((checker || conservativeWindow) && ts.isBinaryExpression(expression)) {
    const [test, value] = ts.isTypeOfExpression(expression.left)
      ? [expression.left, expression.right] : [expression.right, expression.left];
    if (ts.isTypeOfExpression(test) && ts.isIdentifier(test.expression) &&
        test.expression.text === "window" && checker?.getSymbolAtLocation(test.expression) === undefined &&
        ts.isStringLiteralLike(value) && value.text === "undefined") {
      switch (expression.operatorToken.kind) {
        case ts.SyntaxKind.ExclamationEqualsToken:
        case ts.SyntaxKind.ExclamationEqualsEqualsToken:
          return { targets: ["browser"] };
        case ts.SyntaxKind.EqualsEqualsToken:
        case ts.SyntaxKind.EqualsEqualsEqualsToken:
          return { targets: ["node", "edge"] };
      }
    }
  }
  const equality = equalityParts(expression);
  if (checker && equality?.root.text === "process" &&
      checker.getSymbolAtLocation(equality.root) !== undefined) return undefined;
  if (equality?.key === "process.env.NODE_ENV") {
    return allModes.includes(equality.value as BuildMode)
      ? { modes: [equality.value as BuildMode] }
      : undefined;
  }
  if (equality?.key === "process.env.NEXT_RUNTIME") {
    const target =
      equality.value === "nodejs" ? "node" : equality.value;
    return allTargets.includes(target as RuntimeTarget)
      ? { targets: [target as RuntimeTarget] }
      : undefined;
  }
  return undefined;
}

function complement(
  constraint: Omit<ProfileConstraint, "expression">
): Omit<ProfileConstraint, "expression"> {
  if (constraint.modes !== undefined) {
    return {
      modes: allModes.filter((mode) => !constraint.modes?.includes(mode))
    };
  }
  if (constraint.targets !== undefined) {
    return {
      targets: allTargets.filter(
        (target) => !constraint.targets?.includes(target)
      )
    };
  }
  return constraint;
}

function contains(container: ts.Node, node: ts.Node): boolean {
  return node.pos >= container.pos && node.end <= container.end;
}

function intersect<T>(
  first: readonly T[] | undefined,
  second: readonly T[] | undefined
): readonly T[] | undefined {
  return first && second ? first.filter((item) => second.includes(item)) : first ?? second;
}

export function extractProfileConstraint(
  node: ts.Node,
  checker?: ts.TypeChecker,
  conservativeWindow = false
): ProfileConstraint | undefined {
  let current: ts.Node | undefined = node.parent;
  let combined: ProfileConstraint | undefined;
  while (current !== undefined) {
    if (ts.isIfStatement(current) || ts.isConditionalExpression(current)) {
      const [expression, thenBranch, elseBranch] = ts.isIfStatement(current)
        ? [current.expression, current.thenStatement, current.elseStatement]
        : [current.condition, current.whenTrue, current.whenFalse];
      const base = constraintFor(expression, checker, conservativeWindow);
      if (base !== undefined) {
        const inThen = contains(thenBranch, node);
        const inElse = elseBranch !== undefined && contains(elseBranch, node);
        if (inThen || inElse) {
          const branch = inElse ? complement(base) : base;
          const condition = inElse ? `NOT (${expression.getText()})` : expression.getText();
          const modes = intersect(branch.modes, combined?.modes);
          const targets = intersect(branch.targets, combined?.targets);
          combined = {
            expression: combined === undefined ? condition : `(${condition}) AND (${combined.expression})`,
            ...(modes === undefined ? {} : { modes }),
            ...(targets === undefined ? {} : { targets })
          };
        }
      }
    }
    current = current.parent;
  }
  return combined;
}
