import ts from "typescript";
import { bindingAt, factoryReturns, localConstInitializedBeforeUse, visitBounded } from "./typescript-callable-values.js";

type BinaryFamily = "dataview" | "typedarray";
type BuiltinFamily = "array" | "string" | "regexp" | "date" | "map" | "set" | "promise" | "number" | BinaryFamily;
type RuntimeMemberProof = "syntactic" | "declared" | "factory";

interface FamilyProof {
  readonly family: BuiltinFamily;
  readonly proof: RuntimeMemberProof;
  readonly primitive?: true;
  readonly awaited?: FamilyProof;
  readonly binaryConstructor?: string;
}

const methods: Record<BuiltinFamily, ReadonlySet<string>> = {
  array: new Set(["at", "concat", "entries", "every", "fill", "filter", "find", "findIndex",
    "findLast", "findLastIndex", "flat", "flatMap", "forEach", "includes", "indexOf", "join",
    "keys", "lastIndexOf", "map", "pop", "push", "reduce", "reduceRight", "reverse", "shift",
    "slice", "some", "sort", "splice", "toReversed", "toSorted", "toSpliced", "unshift", "values", "with"]),
  string: new Set(["at", "charAt", "charCodeAt", "codePointAt", "concat", "endsWith", "includes",
    "indexOf", "lastIndexOf", "localeCompare", "match", "matchAll", "normalize", "padEnd",
    "padStart", "repeat", "replace", "replaceAll", "search", "slice", "split", "startsWith",
    "substring", "toLocaleLowerCase", "toLocaleUpperCase", "toLowerCase", "toUpperCase",
    "trim", "trimEnd", "trimStart"]),
  regexp: new Set(["exec", "test"]),
  date: new Set(["getDate", "getDay", "getFullYear", "getHours", "getMilliseconds", "getMinutes",
    "getMonth", "getSeconds", "getTime", "getTimezoneOffset", "getUTCDate", "getUTCFullYear",
    "getUTCMonth", "toISOString", "toJSON", "toLocaleDateString", "toLocaleString", "toUTCString"]),
  map: new Set(["clear", "delete", "entries", "forEach", "get", "has", "keys", "set", "values"]),
  set: new Set(["add", "clear", "delete", "entries", "forEach", "has", "keys", "values"]),
  promise: new Set(["catch", "finally", "then"]),
  number: new Set(["toExponential", "toFixed", "toLocaleString", "toPrecision", "toString", "valueOf"]),
  dataview: new Set([
    "getBigInt64", "getBigUint64", "getFloat32", "getFloat64", "getInt8", "getInt16", "getInt32",
    "getUint8", "getUint16", "getUint32", "setBigInt64", "setBigUint64", "setFloat32",
    "setFloat64", "setInt8", "setInt16", "setInt32", "setUint8", "setUint16", "setUint32"
  ]),
  typedarray: new Set([
    "at", "copyWithin", "entries", "every", "fill", "filter", "find", "findIndex", "findLast",
    "findLastIndex", "forEach", "includes", "indexOf", "join", "keys", "lastIndexOf", "map",
    "reduce", "reduceRight", "reverse", "set", "slice", "some", "sort", "subarray",
    "toLocaleString", "toString", "values"
  ])
};

export const runtimeArrayMethods = methods.array;

const typedArrayConstructors = new Set([
  "BigInt64Array", "BigUint64Array", "Float32Array", "Float64Array", "Int8Array", "Int16Array",
  "Int32Array", "Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array"
]);

export function binaryRuntimeFamily(name: string): BinaryFamily | undefined {
  if (name === "DataView") return "dataview";
  if (typedArrayConstructors.has(name)) return "typedarray";
  return undefined;
}

const arrayReturns = new Set(["concat", "fill", "filter", "flat", "flatMap", "map", "reverse", "slice", "sort",
  "splice", "toReversed", "toSorted", "toSpliced", "with"]);
const arrayNumberReturns = new Set(["indexOf", "lastIndexOf", "findIndex", "findLastIndex", "push", "unshift"]);
const stringNumberReturns = new Set(["indexOf", "lastIndexOf", "search", "localeCompare", "charCodeAt"]);
const stringDelegateMethods = new Set(["replace", "replaceAll", "search"]);
const stringReturns = new Set(["charAt", "concat", "normalize", "padEnd", "padStart", "repeat",
  "replace", "replaceAll", "slice", "substring", "toLocaleLowerCase", "toLocaleUpperCase",
  "toLowerCase", "toUpperCase", "trim", "trimEnd", "trimStart"]);
const dateStringReturns = new Set(["toISOString", "toLocaleDateString", "toLocaleString", "toUTCString"]);
const constructors = new Map<string, BuiltinFamily>([
  ["Array", "array"], ["Date", "date"], ["Map", "map"], ["Set", "set"],
  ["RegExp", "regexp"], ["Promise", "promise"]
]);

function returnedFamily(family: BuiltinFamily, member: string): BuiltinFamily | undefined {
  if (family === "date" && dateStringReturns.has(member)) return "string";
  if (family === "date" && methods.date.has(member) && member.startsWith("get")) return "number";
  if (family === "array" && arrayReturns.has(member)) return "array";
  if (family === "array" && arrayNumberReturns.has(member)) return "number";
  if (family === "string" && stringNumberReturns.has(member)) return "number";
  if (family === "array" && member === "join") return "string";
  if (family === "string" && stringReturns.has(member)) return "string";
  if (family === "string" && member === "split") return "array";
  if (family === "map" && member === "set") return "map";
  if (family === "set" && member === "add") return "set";
  if (family === "promise" && methods.promise.has(member)) return "promise";
  if (family === "number" && member !== "valueOf" && methods.number.has(member)) return "string";
  return undefined;
}

export function createRuntimeMemberResolver(
  checker: ts.TypeChecker,
  unwrap: (node: ts.Expression) => ts.Expression,
  memberOf: (node: ts.Expression) => { readonly receiver: ts.Expression; readonly name: string } | undefined,
  replaced: (receiver: ts.Expression, family: BuiltinFamily, name: string, binaryConstructor?: string) => boolean,
  staticReplaced: (owner: string, member: string) => boolean,
  binaryConstruction: (constructor: ts.Expression) => string | undefined,
  safeFactory: (callee: ts.Expression) => boolean,
  safePromiseConstruction: () => boolean
): (receiver: ts.Expression, member: string) => RuntimeMemberProof | undefined {
  const cache = new WeakMap<ts.Expression, FamilyProof>();
  const returnSites = new WeakMap<Parameters<typeof factoryReturns>[0], ReturnType<typeof factoryReturns>>();
  const unshadowed = (node: ts.Expression): node is ts.Identifier =>
    ts.isIdentifier(node) && checker.getSymbolAtLocation(node) === undefined;
  const declaredFamily = (type: ts.TypeNode | undefined, depth = 0): BuiltinFamily | undefined => {
    if (type === undefined || depth >= 8) return undefined;
    if (type.kind === ts.SyntaxKind.StringKeyword ||
        (ts.isLiteralTypeNode(type) && ts.isStringLiteralLike(type.literal))) return "string";
    if (type.kind === ts.SyntaxKind.NumberKeyword ||
        (ts.isLiteralTypeNode(type) && ts.isNumericLiteral(type.literal))) return "number";
    if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) return "array";
    if (ts.isParenthesizedTypeNode(type)) return declaredFamily(type.type, depth + 1);
    if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)
      return declaredFamily(type.type, depth + 1);
    if (ts.isUnionTypeNode(type)) {
      const present = type.types.filter((member) =>
        member.kind !== ts.SyntaxKind.UndefinedKeyword &&
        !(ts.isLiteralTypeNode(member) && member.literal.kind === ts.SyntaxKind.NullKeyword)
      );
      const family = declaredFamily(present[0], depth + 1);
      return family !== undefined && present.every((member) => declaredFamily(member, depth + 1) === family)
        ? family : undefined;
    }
    if (!ts.isTypeReferenceNode(type) || !ts.isIdentifier(type.typeName)) return undefined;
    const symbol = checker.getSymbolAtLocation(type.typeName);
    if (symbol !== undefined) {
      const alias = symbol.declarations?.find(ts.isTypeAliasDeclaration);
      return alias === undefined || alias.typeParameters !== undefined
        ? undefined : declaredFamily(alias.type, depth + 1);
    }
    if (type.typeName.text === "ReadonlyArray") return "array";
    if (type.typeName.text === "ReadonlyMap") return "map";
    if (type.typeName.text === "ReadonlySet") return "set";
    return constructors.get(type.typeName.text);
  };
  const fromDeclared = (type: ts.TypeNode | undefined): FamilyProof | undefined => {
    const family = declaredFamily(type);
    if (family === undefined) return undefined;
    const argument = family === "promise" && type !== undefined && ts.isTypeReferenceNode(type)
      ? declaredFamily(type.typeArguments?.[0]) : undefined;
    return {
      family, proof: "declared",
      ...(argument === undefined ? {} : { awaited: { family: argument, proof: "declared" } })
    };
  };
  const declarationType = (declaration: ts.Declaration | undefined): ts.TypeNode | undefined =>
    declaration !== undefined && (ts.isVariableDeclaration(declaration) || ts.isParameter(declaration) ||
      ts.isPropertySignature(declaration) || ts.isPropertyDeclaration(declaration) || ts.isGetAccessor(declaration))
      ? declaration.type : undefined;
  const common = (left: FamilyProof | undefined, right: FamilyProof | undefined): FamilyProof | undefined =>
    left !== undefined && left.family === right?.family && left.binaryConstructor === right.binaryConstructor
      && ((left.proof !== "factory" && right.proof !== "factory") || (left.primitive && right.primitive))
      ? {
          family: left.family,
          proof: left.proof === "factory" || right.proof === "factory" ? "factory" :
            left.proof === "declared" || right.proof === "declared" ? "declared" : "syntactic",
          ...(left.primitive && right.primitive ? { primitive: true as const } : {}),
          ...(left.binaryConstructor === undefined ? {} : { binaryConstructor: left.binaryConstructor })
        }
      : undefined;
  const localCallable = (callee: ts.Expression) => {
    const symbol = ts.isIdentifier(callee) ? checker.getSymbolAtLocation(callee) :
      ts.isPropertyAccessExpression(callee) ? checker.getSymbolAtLocation(callee.name) : undefined;
    const declaration = symbol?.valueDeclaration;
    if (symbol?.declarations?.length !== 1 || declaration === undefined) return undefined;
    if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return declaration;
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined &&
        ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) {
      const initializer = unwrap(declaration.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) return initializer;
    }
    return undefined;
  };
  function uniformFactoryResult(
    factory: Parameters<typeof factoryReturns>[0],
    callee: ts.Identifier,
    depth: number
  ): FamilyProof | undefined {
    if (!ts.isArrowFunction(factory) && factory.asteriskToken) return undefined;
    let returns = returnSites.get(factory);
    if (returns === undefined) {
      returns = factoryReturns(factory);
      returnSites.set(factory, returns);
    }
    if (!returns.complete || returns.values.length === 0) return undefined;
    let result: FamilyProof | undefined;
    for (const expression of returns.values) {
      const candidate = infer(expression, depth + 1);
      if (candidate?.proof !== "syntactic") return undefined;
      const initialized = visitBounded(expression, node => {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return "skip";
        if (!ts.isIdentifier(node)) return;
        const declaration = bindingAt(checker, node)?.valueDeclaration;
        if (declaration !== undefined && ts.isVariableDeclaration(declaration) &&
            ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) &&
            !localConstInitializedBeforeUse(declaration, node) && !localConstInitializedBeforeUse(declaration, callee)) {
          return "stop";
        }
      }, 1024);
      if (!initialized) return undefined;
      const source = unwrap(expression);
      // A returned mutable object can carry a replaced method. Admit literals
      // that allocate a new object at the return site.
      if (!candidate.primitive &&
          !(candidate.family === "array" && ts.isArrayLiteralExpression(source)) &&
          !(candidate.family === "regexp" && ts.isRegularExpressionLiteral(source))) return undefined;
      result = result === undefined ? candidate : common(result, candidate);
      if (result === undefined) return undefined;
    }
    return result === undefined ? undefined : { ...result, proof: "factory" };
  }

  function fulfilledPrimitive(promise: ts.NewExpression, depth: number): FamilyProof | undefined {
    if (!safePromiseConstruction() || depth >= 8 || promise.arguments?.length !== 1) return undefined;
    const executor = unwrap(promise.arguments[0]!);
    if (!ts.isArrowFunction(executor) && !ts.isFunctionExpression(executor)) return undefined;
    const parameter = executor.parameters[0];
    if (!parameter || !ts.isIdentifier(parameter.name) || parameter.dotDotDotToken || parameter.initializer) return undefined;
    const settle = bindingAt(checker, parameter.name);
    if (settle === undefined || settle.declarations?.length !== 1) return undefined;
    let result: FamilyProof | undefined;
    const closed = visitBounded(executor.body, node => {
      if (!ts.isIdentifier(node) || node.text !== settle.name || bindingAt(checker, node) !== settle) return;
      const call = node.parent;
      if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 1) return "stop";
      const input = call.arguments[0]!;
      let candidate = infer(input, depth + 1);
      if (!candidate?.primitive && ts.isIdentifier(input)) {
        const declaration = bindingAt(checker, input)?.valueDeclaration;
        if (declaration && ts.isVariableDeclaration(declaration)) {
          const flags = checker.getTypeAtLocation(input).flags;
          if (flags & ts.TypeFlags.StringLike) candidate = { family: "string", proof: "declared", primitive: true };
          if (flags & ts.TypeFlags.NumberLike) candidate = { family: "number", proof: "declared", primitive: true };
        }
      }
      if (!candidate?.primitive) return "stop";
      result = result === undefined ? candidate : common(result, candidate);
      if (result === undefined) return "stop";
    }, 4096);
    return closed ? result : undefined;
  }
  // Only inspect elements of temporary collections. A named array could have
  // been changed, exposed to another function or given a custom iterator.
  function fromTemporaryElement(expression: ts.Expression, index: number | undefined, depth: number, iteration = false): FamilyProof | undefined {
    if (depth >= 8) return undefined;
    const value = unwrap(expression);
    if (iteration && replaced(value,"array","[Symbol.iterator]")) return undefined;
    if (ts.isArrayLiteralExpression(value)) {
      if (!value.elements.length || value.elements.length > 256 || value.elements.some(ts.isSpreadElement)) return undefined;
      const elements = index === undefined ? value.elements : value.elements.slice(index,index + 1);
      const first = elements[0];
      if (first === undefined || ts.isOmittedExpression(first)) return undefined;
      const proof = infer(first,depth + 1);
      if (proof?.family !== "string" && proof?.family !== "number") return undefined;
      const uniform = elements.every(element => {
        if (ts.isOmittedExpression(element)) return false;
        const item = infer(element, depth + 1);
        return item?.family === proof.family && item.proof !== "factory";
      });
      return uniform ? {family:proof.family,proof:"declared"} : undefined;
    }
    if (!ts.isCallExpression(value)) return undefined;
    const operation = memberOf(unwrap(value.expression));
    if (!operation) return undefined;
    const receiver = unwrap(operation.receiver);
    if (unshadowed(receiver) && receiver.text === "Object" && operation.name === "keys" &&
        !staticReplaced(receiver.text,operation.name)) return {family:"string",proof:"declared"};
    if (operation.name === "split" && ts.isStringLiteralLike(value.arguments[0] ?? value)) {
      const origin = infer(receiver, depth + 1);
      if (origin?.family === "string" && origin.proof !== "factory" && !replaced(receiver, "string", "split"))
        return {family:"string",proof:"declared"};
    }
    return undefined;
  }
  function infer(input: ts.Expression, depth: number): FamilyProof | undefined {
    if (depth >= 8) return undefined;
    if (ts.isParenthesizedExpression(input) || ts.isNonNullExpression(input) ||
        ts.isSatisfiesExpression(input)) return infer(input.expression, depth + 1);
    if (ts.isAsExpression(input) || ts.isTypeAssertionExpression(input)) {
      return fromDeclared(input.type) ?? infer(input.expression, depth + 1);
    }
    const node = unwrap(input);
    const cached = cache.get(node);
    if (cached !== undefined) return cached;
    const nested = (value: ts.Expression) => infer(value, depth + 1);
    let family: BuiltinFamily | undefined;
    let primitive = false;
    let resolved: FamilyProof | undefined;
    if (ts.isArrayLiteralExpression(node)) family = "array";
    else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isTypeOfExpression(node)) {
      family = "string";
      primitive = true;
    } else if (ts.isNumericLiteral(node)) {
      family = "number";
      primitive = true;
    } else if (ts.isRegularExpressionLiteral(node)) family = "regexp";
    else if (ts.isNewExpression(node)) {
      const callee = unwrap(node.expression);
      const binaryConstructor = binaryConstruction(callee);
      const binary = binaryConstructor === undefined ? undefined : binaryRuntimeFamily(binaryConstructor);
      // These objects have overridable methods. Keep the runtime edge inferred,
      // even when the instance originated at a known constructor.
      if (binary !== undefined && binaryConstructor !== undefined)
        resolved = { family: binary, proof: "declared", binaryConstructor };
      else if (unshadowed(callee)) {
        family = constructors.get(callee.text);
        const awaited = callee.text === "Promise" ? fulfilledPrimitive(node, depth) : undefined;
        if (awaited !== undefined) {
          resolved = { family: "promise", proof: "syntactic", awaited };
          family = undefined;
        }
      }
    } else if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
      if (declaration !== undefined && ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) {
        const initializer = declaration.initializer === undefined ? undefined : nested(declaration.initializer);
        // A named mutable return can acquire an own method before its later use.
        if (initializer?.proof !== "factory" ||
            (initializer.primitive && localConstInitializedBeforeUse(declaration, node))) resolved = initializer;
        resolved ??= fromDeclared(declaration.type);
      }
      if (resolved === undefined && declaration && ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) &&
          ts.isForOfStatement(declaration.parent.parent)) {
        resolved = fromTemporaryElement(declaration.parent.parent.expression,undefined,depth + 1,true);
      }
      if (resolved === undefined && declaration && ts.isBindingElement(declaration) &&
          !declaration.dotDotDotToken && declaration.initializer === undefined && ts.isArrayBindingPattern(declaration.parent)) {
        const binding = declaration.parent.parent;
        if (ts.isVariableDeclaration(binding) && binding.initializer && ts.isVariableDeclarationList(binding.parent) &&
            (binding.parent.flags & ts.NodeFlags.Const) && declaration.parent.elements.every(e =>
              ts.isOmittedExpression(e) || e.dotDotDotToken === undefined)) {
          resolved = fromTemporaryElement(binding.initializer,declaration.parent.elements.indexOf(declaration),depth + 1,true);
        }
      }
      resolved ??= fromDeclared(declarationType(declaration));
    } else if (ts.isConditionalExpression(node)) {
      resolved = common(nested(node.whenTrue), nested(node.whenFalse));
    } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      resolved = common(nested(node.left), nested(node.right));
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = nested(node.left), right = nested(node.right);
      const factoryOperand = left?.proof === "factory" || right?.proof === "factory";
      if (factoryOperand && (!left?.primitive || !right?.primitive)) return undefined;
      if (left?.family === "string" || right?.family === "string")
        resolved = { family: "string", proof: factoryOperand ? "factory" :
          left?.proof === "declared" || right?.proof === "declared" ? "declared" : "syntactic",
          ...((left?.family === "string" && left.primitive) || (right?.family === "string" && right.primitive)
            ? { primitive: true as const } : {}) };
      else if (left?.family === "number" && right?.family === "number") resolved = common(left,right);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      resolved = nested(node.right);
    } else if (ts.isAwaitExpression(node)) {
      const awaiting = nested(node.expression);
      const value = awaiting?.family === "promise" ? awaiting.awaited : awaiting;
      // A newly allocated object may still inherit a user-defined then method.
      if (value?.proof !== "factory" || value.primitive) resolved = value;
    } else if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const member = memberOf(callee);
      if (member !== undefined) {
        const receiver = unwrap(member.receiver);
        if (unshadowed(receiver) && !staticReplaced(receiver.text, member.name)) {
          if (receiver.text === "Array" && ["from", "of"].includes(member.name)) family = "array";
          else if (receiver.text === "Object" && ["entries", "keys", "values"].includes(member.name)) family = "array";
          else if (receiver.text === "Promise") {
            if (member.name === "resolve") {
              const value = node.arguments[0] === undefined ? undefined : nested(node.arguments[0]);
              const awaited = value?.family === "promise" ? value.awaited : value;
              resolved = { family: "promise", proof: "syntactic",
                ...(awaited === undefined || awaited.proof === "factory" ? {} : { awaited }) };
            } else if (member.name === "all" || member.name === "allSettled") {
              resolved = { family: "promise", proof: "syntactic", awaited: { family: "array", proof: "syntactic" } };
            } else if (["any", "race", "reject"].includes(member.name)) {
              family = "promise";
            }
          }
        }
        if (family === undefined) {
          const parent = nested(receiver);
          const [separator, limit] = node.arguments;
          const literalSplit = parent?.primitive && parent.family === "string" && member.name === "split" &&
            (separator === undefined || ts.isStringLiteralLike(separator)) &&
            (limit === undefined || ts.isNumericLiteral(limit)) && node.arguments.length <= 2;
          const returned = parent === undefined || (parent.proof === "factory" && !literalSplit) ||
            replaced(receiver, parent.family, member.name, parent.binaryConstructor)
            ? undefined : returnedFamily(parent.family, member.name);
          if (returned !== undefined && parent !== undefined) {
            const primitiveResult = (returned === "string" || returned === "number") &&
              !(parent.family === "string" && stringDelegateMethods.has(member.name));
            resolved = { family: returned, proof: parent.proof,
              ...(primitiveResult ? { primitive: true as const } : {}) };
          }
        }
      }
      if (family === undefined && resolved === undefined) {
        if (unshadowed(callee)) {
          if (callee.text === "String" || callee.text === "Date") {
            family = "string";
            primitive = true;
          } else if (["Number", "parseFloat", "parseInt"].includes(callee.text)) {
            family = "number";
            primitive = true;
          } else if (callee.text === "Array") family = "array";
          else if (callee.text === "RegExp") family = "regexp";
        }
        const callable = family === undefined ? localCallable(callee) : undefined;
        if (callable !== undefined) {
          resolved = fromDeclared(callable.type);
          const body = callable.body;
          const onlyStatement = body !== undefined && ts.isBlock(body) && body.statements.length === 1
            ? body.statements[0] : undefined;
          const result = body !== undefined && !ts.isBlock(body) ? body :
            onlyStatement !== undefined && ts.isReturnStatement(onlyStatement) ? onlyStatement.expression : undefined;
          let returned = resolved === undefined && result !== undefined ? nested(result) : undefined;
          if (resolved === undefined && (result === undefined || returned?.proof === "factory")) {
            const stable = ts.isIdentifier(callee) && safeFactory(callee) &&
              (ts.isArrowFunction(callable) || !callable.asteriskToken);
            returned = stable ? returned ?? uniformFactoryResult(callable, callee, depth) : undefined;
          }
          if (callable.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
            const awaited = returned?.family === "promise" ? returned.awaited : returned;
            resolved ??= { family: "promise", proof: "declared", ...(awaited === undefined ? {} : { awaited }) };
          } else if (returned !== undefined) {
            resolved = returned.proof === "factory" ? returned : { ...returned, proof: "declared" };
          }
        }
      }
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (ts.isElementAccessExpression(node) && ts.isNumericLiteral(node.argumentExpression)) {
        const index = Number(node.argumentExpression.text);
        if (Number.isSafeInteger(index) && index >= 0)
          resolved = fromTemporaryElement(node.expression,index,depth + 1);
      }
      const member = memberOf(node);
      const symbol = member === undefined ? undefined :
        checker.getPropertyOfType(checker.getTypeAtLocation(member.receiver), member.name);
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      resolved ??= fromDeclared(declarationType(declaration));
      if (resolved === undefined && declaration !== undefined && ts.isPropertyAssignment(declaration)) {
        const value = nested(declaration.initializer);
        if (value !== undefined && value.proof !== "factory") resolved = {
          family: value.family, proof: "declared",
          ...(value.binaryConstructor === undefined ? {} : { binaryConstructor: value.binaryConstructor })
        };
      }
    }
    // A depth cutoff is contextual, so only cache proven values.
    if (family !== undefined) resolved = { family, proof: "syntactic", ...(primitive ? { primitive: true } : {}) };
    if (resolved !== undefined) cache.set(node, resolved);
    return resolved;
  }
  return (receiver, member) => {
    const result = infer(receiver, 0);
    return result !== undefined && methods[result.family].has(member) &&
      !replaced(unwrap(receiver), result.family, member, result.binaryConstructor) ? result.proof : undefined;
  };
}
