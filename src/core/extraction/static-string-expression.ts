import ts from "typescript";

/** Reads strings and same-file const bindings without evaluating code or coercing values. */
export function createStaticStringReader(
  source: ts.SourceFile,
  unwrap: (value: ts.Expression) => ts.Expression
): (expression: ts.Expression, maximumLength: number) => string | undefined {
  let checker: ts.TypeChecker | undefined;
  const initializer = (node: ts.Identifier): ts.Expression | undefined => {
    for (let scope: ts.Node | undefined = node.parent; scope !== undefined; scope = scope.parent) {
      if (ts.isWithStatement(scope)) return undefined;
    }
    if (checker === undefined) {
      const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: true, types: [] };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = (name) => name === source.fileName ? source : undefined;
      host.fileExists = (name) => name === source.fileName;
      host.readFile = () => undefined;
      checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
    }
    const symbol = checker.getSymbolAtLocation(node);
    const declaration = symbol?.valueDeclaration;
    return declaration !== undefined && symbol?.declarations?.length === 1 &&
      ts.isVariableDeclaration(declaration) && declaration.getSourceFile() === source &&
      ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) &&
      declaration.end <= node.getStart(source) ? declaration.initializer : undefined;
  };
  return (expression, maximumLength) => {
    let remaining = 128;
    const read = (input: ts.Expression, depth: number): string | undefined => {
      if (--remaining < 0 || depth > 12) return undefined;
      const node = unwrap(input);
      if (ts.isIdentifier(node)) {
        const value = initializer(node);
        return value === undefined ? undefined : read(value, depth + 1);
      }
      if (ts.isStringLiteralLike(node)) {
        return node.text.length <= maximumLength ? node.text : undefined;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = read(node.left, depth + 1);
        const right = left === undefined ? undefined : read(node.right, depth + 1);
        return left !== undefined && right !== undefined && left.length + right.length <= maximumLength
          ? left + right : undefined;
      }
      if (!ts.isTemplateExpression(node)) return undefined;
      let text = node.head.text;
      for (const span of node.templateSpans) {
        const value = read(span.expression, depth + 1);
        if (value === undefined || text.length + value.length + span.literal.text.length > maximumLength) {
          return undefined;
        }
        text += value + span.literal.text;
      }
      return text;
    };
    return read(expression, 0);
  };
}
