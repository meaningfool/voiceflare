import {
  collectReturnStatements,
  getEffectSchemaDecodedParameters,
  getFunctionReturnType,
  isEffectSchemaDecodeApplication,
  isOpenExpression,
  isOpenType,
  readEffectSchemaScope,
} from "../shared.mjs";

// The containers an Effect Schema decode returns its owned value in.
const decodeResultTypes = new Set(["Effect", "Exit", "Option", "Promise", "Result"]);

export const noRawBoundaryDataEscapeRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Prevent open results and assertion laundering from escaping Effect Schema decodes.",
    },
    messages: {
      openDecodedOutput:
        "This Effect Schema decode's owned value escapes as an open value. Return the decoded type without any, unknown, unrestricted records, or assertion laundering.",
    },
  },
  create(context) {
    let typeAliases = new Map();
    let scope = readEffectSchemaScope({ body: [] });
    const checkFunction = (node) => checkDecodingFunction(node, scope, typeAliases, context);

    return {
      ArrowFunctionExpression: checkFunction,
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
      Program(node) {
        scope = readEffectSchemaScope(node);
        typeAliases = new Map(
          node.body
            .filter(
              (statement) =>
                statement.type === "TSTypeAliasDeclaration" &&
                statement.id?.type === "Identifier",
            )
            .map((statement) => [statement.id.name, statement.typeAnnotation]),
        );
      },
      CallExpression(node) {
        if (!isEffectSchemaDecodeApplication(node, scope)) return;
        const assertion = enclosingAssertion(node);
        if (assertion !== null && isOpenExpression(assertion, typeAliases)) {
          context.report({ node: assertion, messageId: "openDecodedOutput" });
        }
      },
    };
  },
};

// A function that reads an open parameter only through Effect Schema decodes is a trust-boundary
// decoder: what it returns is the owned value, so it must not escape as an open value.
function checkDecodingFunction(node, scope, typeAliases, context) {
  if (getEffectSchemaDecodedParameters(node, scope, context.sourceCode).length === 0) return;

  const returnType = getFunctionReturnType(node);
  if (isOpenType(unwrapDecodeResultType(returnType), typeAliases)) {
    context.report({ node: returnType, messageId: "openDecodedOutput" });
  }

  // An assertion directly around a decode is reported where the decode is.
  const aroundDecode = (assertion) =>
    isEffectSchemaDecodeApplication(skipResultWrappers(assertion.expression), scope);

  for (const returned of collectReturnStatements(node)) {
    const expression = returned.argument ?? returned.expression ?? returned;
    if (containsOpenAssertion(expression, typeAliases, new Set(), aroundDecode)) {
      context.report({ node: expression, messageId: "openDecodedOutput" });
    }
  }
}

const resultWrappers = new Set(["AwaitExpression", "ParenthesizedExpression", "YieldExpression"]);

// A decode's result seen through parentheses, `await` and `yield*`.
function skipResultWrappers(node) {
  let current = node;
  while (resultWrappers.has(current?.type)) current = current.argument ?? current.expression;
  return current;
}

// `Effect.Effect<A, E>`, `Promise<A>` and the other decode results hold the owned value as `A`.
function unwrapDecodeResultType(type) {
  if (type?.type !== "TSTypeReference") return type;
  const name =
    type.typeName?.type === "TSQualifiedName" ? type.typeName.right?.name : type.typeName?.name;
  const owned = type.typeArguments?.params?.[0];
  return decodeResultTypes.has(name) && owned !== undefined ? owned : type;
}

// The type assertion a decode's result is wrapped in, through parentheses, `await` and `yield*`.
function enclosingAssertion(node) {
  let current = node.parent;
  while (resultWrappers.has(current?.type)) current = current.parent;
  return current?.type === "TSAsExpression" ||
    current?.type === "TSTypeAssertion" ||
    current?.type === "TSSatisfiesExpression"
    ? current
    : null;
}

function containsOpenAssertion(node, aliases, seen = new Set(), reported = () => false) {
  if (node === null || typeof node !== "object" || seen.has(node)) return false;
  seen.add(node);
  if (isOpenExpression(node, aliases) && !reported(node)) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "tokens" || key === "comments" || key === "loc") {
      continue;
    }
    if (Array.isArray(value)) {
      if (value.some((child) => containsOpenAssertion(child, aliases, seen, reported))) {
        return true;
      }
    } else if (containsOpenAssertion(value, aliases, seen, reported)) {
      return true;
    }
  }
  return false;
}
