import ts from "typescript";

const queryApiNames = new Set([
  "$executeRaw",
  "$executeRawUnsafe",
  "$queryRaw",
  "$queryRawUnsafe",
  "execute",
  "executeRaw",
  "query",
  "queryRaw"
]);

export interface RecognizedQueryApi {
  readonly apiName: string;
  readonly receiverName?: string;
}

export function recognizedQueryApi(
  expression: ts.Expression
): RecognizedQueryApi | undefined {
  if (ts.isPropertyAccessExpression(expression)) {
    if (!queryApiNames.has(expression.name.text)) {
      return undefined;
    }
    return {
      apiName: expression.name.text,
      ...(ts.isIdentifier(expression.expression)
        ? { receiverName: expression.expression.text }
        : {})
    };
  }
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression !== undefined &&
    ts.isStringLiteralLike(expression.argumentExpression) &&
    queryApiNames.has(expression.argumentExpression.text)
  ) {
    return {
      apiName: expression.argumentExpression.text,
      ...(ts.isIdentifier(expression.expression)
        ? { receiverName: expression.expression.text }
        : {})
    };
  }
  return undefined;
}
