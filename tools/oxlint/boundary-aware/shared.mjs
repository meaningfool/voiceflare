const functionNodeTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);

export function unwrapExpression(node) {
  let current = node ?? null;
  while (
    current !== null &&
    (current.type === "ChainExpression" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSInstantiationExpression" ||
      current.type === "TSSatisfiesExpression")
  ) {
    current = current.expression;
  }
  return current;
}

export function isFunctionNode(node) {
  return node !== null && functionNodeTypes.has(node.type);
}

export function getParameterAnnotation(parameter) {
  if (parameter === null || parameter === undefined) return null;
  if (parameter.type === "TSParameterProperty") {
    return getParameterAnnotation(parameter.parameter);
  }
  if (parameter.type === "RestElement") {
    return parameter.typeAnnotation ?? getParameterAnnotation(parameter.argument);
  }
  if (parameter.type === "AssignmentPattern") {
    return parameter.typeAnnotation ?? getParameterAnnotation(parameter.left);
  }
  return parameter.typeAnnotation ?? null;
}

export function getParameterName(parameter, sourceCode) {
  if (parameter?.type === "TSParameterProperty") {
    return getParameterName(parameter.parameter, sourceCode);
  }
  if (parameter?.type === "AssignmentPattern") {
    return getParameterName(parameter.left, sourceCode);
  }
  if (parameter?.type === "RestElement") {
    return getParameterName(parameter.argument, sourceCode);
  }
  if (parameter?.type === "Identifier") return parameter.name;
  return sourceCode.getText(parameter).replace(/\s*:\s*(?:unknown|any)\s*$/u, "");
}

export function getFunctionReturnType(node) {
  return node.returnType?.typeAnnotation ?? null;
}

export function collectReturnStatements(functionNode) {
  const returns = [];
  const seen = new Set();
  if (functionNode.body?.type !== "BlockStatement") {
    return functionNode.body === undefined ? returns : [{ expression: functionNode.body }];
  }
  visit(functionNode.body, functionNode, returns, seen);
  return returns;
}

function visit(node, rootFunction, returns, seen) {
  if (node === null || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (node.type === "ReturnStatement") {
    returns.push(node);
    return;
  }
  if (node !== rootFunction && isFunctionNode(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "tokens" || key === "comments" || key === "loc") {
      continue;
    }
    if (Array.isArray(value)) {
      for (const child of value) visit(child, rootFunction, returns, seen);
    } else {
      visit(value, rootFunction, returns, seen);
    }
  }
}

export function isOpenType(node, aliases = new Map(), resolving = new Set()) {
  const type = unwrapType(node);
  if (type === null) return false;
  if (
    type.type === "TSAnyKeyword" ||
    type.type === "TSUnknownKeyword" ||
    type.type === "TSObjectKeyword"
  ) {
    return true;
  }
  if (type.type === "TSUnionType" || type.type === "TSIntersectionType") {
    return type.types.some((member) => isOpenType(member, aliases, resolving));
  }
  if (type.type === "TSTypeReference") {
    const name = getStaticTypeName(type.typeName);
    if (name === "Record" && type.typeArguments?.params.length === 2) {
      return (
        isUnrestrictedRecordKey(type.typeArguments.params[0]) ||
        isOpenDictionaryValue(type.typeArguments.params[1], aliases, resolving)
      );
    }
    if (name === "Readonly" && type.typeArguments?.params.length === 1) {
      return isOpenType(type.typeArguments.params[0], aliases, resolving);
    }
    if (
      (name === "AdapterResult" || name === "Array" || name === "ReadonlyArray") &&
      type.typeArguments?.params.length === 1
    ) {
      return isOpenType(type.typeArguments.params[0], aliases, resolving);
    }
    if (name !== null && aliases.has(name) && !resolving.has(name)) {
      const next = new Set(resolving);
      next.add(name);
      return isOpenType(aliases.get(name), aliases, next);
    }
    return false;
  }
  if (type.type === "TSTypeLiteral") {
    if (type.members.length === 0) return true;
    return type.members.some((member) => member.type === "TSIndexSignature");
  }
  if (type.type === "TSMappedType") {
    return isOpenType(type.typeAnnotation, aliases, resolving);
  }
  return false;
}

export function isOpenExpression(node, aliases = new Map()) {
  if (
    node?.type === "TSAsExpression" ||
    node?.type === "TSTypeAssertion" ||
    node?.type === "TSSatisfiesExpression"
  ) {
    return isOpenType(node.typeAnnotation, aliases);
  }
  return false;
}

function isUnrestrictedRecordKey(node) {
  const type = unwrapType(node);
  if (type === null) return false;
  if (
    type.type === "TSStringKeyword" ||
    type.type === "TSNumberKeyword" ||
    type.type === "TSSymbolKeyword"
  ) {
    return true;
  }
  if (type.type === "TSUnionType") {
    return type.types.some(isUnrestrictedRecordKey);
  }
  return false;
}

function isOpenDictionaryValue(node, aliases, resolving) {
  const type = unwrapType(node);
  if (type === null) return false;
  return (
    type.type === "TSAnyKeyword" ||
    type.type === "TSUnknownKeyword" ||
    type.type === "TSObjectKeyword" ||
    isOpenType(type, aliases, resolving)
  );
}

function unwrapType(node) {
  let current = node ?? null;
  while (
    current !== null &&
    (current.type === "TSParenthesizedType" || current.type === "TSReadonlyType")
  ) {
    current = current.typeAnnotation ?? null;
  }
  return current;
}

function getStaticTypeName(node) {
  return node?.type === "Identifier" ? node.name : null;
}

/**
 * The identifiers in a function's body named like a parameter: in its own body only, or with
 * `nested`, also in the nested functions that do not declare a parameter of that name.
 */
export function findParameterReferences(functionNode, parameterName, { nested = false } = {}) {
  const references = [];
  visitReferences(functionNode.body);
  return references;

  function visitReferences(node) {
    if (node === null || typeof node !== "object") return;
    if (
      node !== functionNode.body &&
      isFunctionNode(node) &&
      (!nested || declaresParameter(node, parameterName))
    ) {
      return;
    }
    if (node.type === "Identifier" && node.name === parameterName) {
      references.push(node);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent" || key === "tokens" || key === "comments" || key === "loc") {
        continue;
      }
      if (Array.isArray(value)) {
        for (const child of value) visitReferences(child);
      } else {
        visitReferences(value);
      }
    }
  }
}

function declaresParameter(functionNode, name) {
  return (functionNode.params ?? []).some((parameter) => {
    let binding = parameter.type === "TSParameterProperty" ? parameter.parameter : parameter;
    if (binding?.type === "AssignmentPattern") binding = binding.left;
    if (binding?.type === "RestElement") binding = binding.argument;
    return binding?.type === "Identifier" && binding.name === name;
  });
}

// A property name, `value.raw` or `{ raw: value }`, names no binding.
function isPropertyName(identifier) {
  const parent = identifier.parent;
  return (
    (parent?.type === "MemberExpression" && !parent.computed && parent.property === identifier) ||
    (parent?.type === "Property" &&
      !parent.computed &&
      !parent.shorthand &&
      parent.key === identifier)
  );
}

// Effect Schema decodes (alchemy-migration plan, decision 3a): raw data becomes an owned value
// once, at a trust boundary, through an Effect Schema `decodeUnknown*` call. The rules know Effect
// Schema only by its imports from `effect` or `effect/Schema`, so another schema language, or a
// lookalike `Schema` from any other module, is not a decode.

const effectSchemaDecoders = new Set([
  "decodeUnknownEffect",
  "decodeUnknownExit",
  "decodeUnknownOption",
  "decodeUnknownPromise",
  "decodeUnknownResult",
  "decodeUnknownSync",
]);

// Schemas that accept raw data without narrowing it to an owned value.
const openEffectSchemas = new Set([
  "Any",
  "Json",
  "JsonObject",
  "ObjectKeyword",
  "Unknown",
  "UnknownFromJsonString",
]);

// Schemas that are open when their first argument is.
const wrappingEffectSchemas = new Set([
  "Array",
  "NonEmptyArray",
  "NullOr",
  "NullishOr",
  "UndefinedOr",
  "fromJsonString",
]);

/** A file's Effect Schema imports and its module-level `const` bindings. */
export function readEffectSchemaScope(program) {
  const namespaces = new Set();
  const named = new Map();
  const constants = new Map();

  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      if (statement.importKind !== "type") readEffectSchemaImport(statement, namespaces, named);
      continue;
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id?.type === "Identifier" && declarator.init) {
        constants.set(declarator.id.name, declarator.init);
      }
    }
  }

  return { namespaces, named, constants };
}

function readEffectSchemaImport(statement, namespaces, named) {
  const source = statement.source?.value;
  for (const specifier of statement.specifiers ?? []) {
    if (specifier.importKind === "type") continue;
    const local = specifier.local?.name;
    if (source === "effect" && specifier.type === "ImportSpecifier") {
      if (importedName(specifier) === "Schema") namespaces.add(local);
    } else if (source === "effect/Schema") {
      if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(local);
      if (specifier.type === "ImportSpecifier") named.set(local, importedName(specifier));
    }
  }
}

function importedName(specifier) {
  const imported = specifier.imported;
  return imported?.type === "Identifier" ? imported.name : imported?.value;
}

/** The Effect Schema export a reference names, such as `Unknown` for `Schema.Unknown`. */
export function getEffectSchemaExport(node, scope) {
  const expression = unwrapExpression(node);
  if (expression?.type === "Identifier") return scope.named.get(expression.name) ?? null;
  if (
    expression?.type === "MemberExpression" &&
    !expression.computed &&
    expression.object?.type === "Identifier" &&
    scope.namespaces.has(expression.object.name) &&
    expression.property?.type === "Identifier"
  ) {
    return expression.property.name;
  }
  return null;
}

/** A module `const` followed to its value, through aliases; any other expression as it is. */
export function resolveConstant(node, scope) {
  let current = unwrapExpression(node);
  const seen = new Set();
  while (
    current?.type === "Identifier" &&
    scope.constants.has(current.name) &&
    !seen.has(current.name)
  ) {
    seen.add(current.name);
    current = unwrapExpression(scope.constants.get(current.name));
  }
  return current;
}

/**
 * The schema of an Effect Schema decoder, `Schema.decodeUnknownSync(schema)` or a module `const`
 * bound to one; undefined when the expression is not a decoder.
 */
export function getEffectSchemaDecoderSchema(node, scope) {
  const decoder = resolveConstant(node, scope);
  if (decoder?.type !== "CallExpression") return undefined;
  return effectSchemaDecoders.has(getEffectSchemaExport(decoder.callee, scope))
    ? (decoder.arguments?.[0] ?? null)
    : undefined;
}

/** Whether a call applies an Effect Schema decoder to raw input: `decoder(raw)`. */
export function isEffectSchemaDecodeApplication(node, scope) {
  return (
    node?.type === "CallExpression" &&
    getEffectSchemaDecoderSchema(node.callee, scope) !== undefined
  );
}

/**
 * The open parameters a function reads only as the raw input of Effect Schema decodes, in its body
 * and its nested functions, which makes the function a trust-boundary decoder for them.
 */
export function getEffectSchemaDecodedParameters(functionNode, scope, sourceCode) {
  return (functionNode.params ?? []).filter((parameter) => {
    if (!isOpenType(getParameterAnnotation(parameter)?.typeAnnotation)) return false;
    const references = findParameterReferences(
      functionNode,
      getParameterName(parameter, sourceCode),
      { nested: true },
    ).filter((reference) => !isPropertyName(reference));
    return (
      references.length > 0 &&
      references.every(
        (reference) =>
          isEffectSchemaDecodeApplication(reference.parent, scope) &&
          reference.parent.arguments[0] === reference,
      )
    );
  });
}

/**
 * Whether an Effect Schema narrows raw input to an owned value. `Unknown`, `Any`, the object
 * keyword, any JSON and an empty struct do not, nor does a record of their values or an array or
 * nullable wrapper of one. A schema the file does not define, such as an import or a class, counts
 * as narrowing: lint catches the recognizable patterns and review owns the rest.
 */
export function isConstrainingEffectSchema(node, scope) {
  const schema = resolveConstant(node, scope);
  if (schema === null || schema === undefined) return false;
  if (schema.type === "Identifier" && schema.name === "undefined") return false;

  const name = getEffectSchemaExport(schema, scope);
  if (name !== null) return !openEffectSchemas.has(name);
  if (schema.type !== "CallExpression") return true;

  const constructor = getEffectSchemaExport(schema.callee, scope);
  const [first, second] = schema.arguments ?? [];
  if (constructor === "Struct") {
    const fields = resolveConstant(first, scope);
    return !(fields?.type === "ObjectExpression" && fields.properties.length === 0);
  }
  if (constructor === "Record") return isConstrainingEffectSchema(second, scope);
  if (wrappingEffectSchemas.has(constructor)) return isConstrainingEffectSchema(first, scope);
  return true;
}

/**
 * The variants of a tolerant Effect Schema decode, `Schema.Union([...])`, looking through
 * `fromJsonString`; null when the schema is not a union.
 */
export function getEffectSchemaUnionMembers(node, scope) {
  const schema = resolveConstant(node, scope);
  if (schema?.type !== "CallExpression") return null;
  const constructor = getEffectSchemaExport(schema.callee, scope);
  if (constructor === "fromJsonString") {
    return getEffectSchemaUnionMembers(schema.arguments?.[0], scope);
  }
  if (constructor !== "Union") return null;
  const members = resolveConstant(schema.arguments?.[0], scope);
  return members?.type === "ArrayExpression" ? members.elements : (schema.arguments ?? []);
}

/**
 * Whether a function only returns a constant boolean, as `() => true` or
 * `function () { return false; }` do. Used as a guard or a converter, it certifies its input
 * without checking it.
 */
export function returnsConstantBoolean(node) {
  const fn = unwrapExpression(node);
  if (fn?.type !== "ArrowFunctionExpression" && fn?.type !== "FunctionExpression") return false;
  if (fn.body?.type !== "BlockStatement") return isBooleanLiteral(unwrapExpression(fn.body));
  const [statement] = fn.body.body;
  return (
    fn.body.body.length === 1 &&
    statement.type === "ReturnStatement" &&
    isBooleanLiteral(unwrapExpression(statement.argument))
  );
}

function isBooleanLiteral(node) {
  return node?.type === "Literal" && typeof node.value === "boolean";
}
