import {
  findParameterReferences,
  getEffectSchemaDecodedParameters,
  getParameterAnnotation,
  getParameterName,
  isOpenType,
  readEffectSchemaScope,
} from "../shared.mjs";

export const requireDeclaredBoundaryRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require open runtime input to be decoded once at its trust boundary, by an Effect Schema decode.",
    },
    messages: {
      rawInputParameter:
        "Parameter `{{parameter}}` handles open runtime data outside a declared decode. Improve the internal type, or move validation to the real ingress and decode it there once with an Effect Schema decodeUnknown* call.",
    },
  },
  create(context) {
    let scope = readEffectSchemaScope({ body: [] });
    const checkFunction = (node) => checkParameters(node, scope, context);

    return {
      Program(node) {
        scope = readEffectSchemaScope(node);
      },
      ArrowFunctionExpression: checkFunction,
      FunctionDeclaration: checkFunction,
      FunctionExpression: checkFunction,
    };
  },
};

function checkParameters(node, scope, context) {
  const decoded = getEffectSchemaDecodedParameters(node, scope, context.sourceCode);

  for (const parameter of node.params ?? []) {
    if (!isOpenType(getParameterAnnotation(parameter)?.typeAnnotation)) {
      continue;
    }

    const parameterName = getParameterName(parameter, context.sourceCode);

    if (decoded.includes(parameter) || findParameterReferences(node, parameterName).length === 0) {
      continue;
    }

    context.report({
      node: parameter.typeAnnotation?.typeAnnotation ?? parameter,
      messageId: "rawInputParameter",
      data: { parameter: parameterName },
    });
  }
}
