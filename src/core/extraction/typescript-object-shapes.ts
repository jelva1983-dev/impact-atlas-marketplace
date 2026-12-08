import ts from "typescript";
import { unwrapCallExpression as unwrap } from "./typescript-callable-values.js";

const maxBranches = 16;
const maxFields = 64;

/** Enumerates only own data properties of finite, fresh object literals. */
export function finiteObjectShapes(expression: ts.Expression, depth = 0):
  readonly ReadonlyMap<string, ts.Expression>[] | undefined {
  if (depth >= 8) return undefined;
  const value = unwrap(expression);
  if (ts.isConditionalExpression(value)) {
    const yes = finiteObjectShapes(value.whenTrue, depth + 1);
    const no = finiteObjectShapes(value.whenFalse, depth + 1);
    return yes && no && yes.length + no.length <= maxBranches ? [...yes, ...no] : undefined;
  }
  if (!ts.isObjectLiteralExpression(value) || value.properties.length > maxFields) return undefined;
  let alternatives = [new Map<string, ts.Expression>()];
  for (const property of value.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = finiteObjectShapes(property.expression, depth + 1);
      if (!spread || spread.length * alternatives.length > maxBranches) return undefined;
      alternatives = alternatives.flatMap(base => spread.map(extra => new Map([...base, ...extra])));
    } else {
      const name = property.name;
      if ((!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) ||
        (!ts.isIdentifier(name) && !ts.isStringLiteralLike(name)) || name.text === "__proto__")
        return undefined;
      const initializer = ts.isPropertyAssignment(property) ? property.initializer : property.name;
      for (const shape of alternatives) shape.set(name.text, initializer);
    }
    if (alternatives.some(shape => shape.size > maxFields)) return undefined;
  }
  return alternatives;
}
