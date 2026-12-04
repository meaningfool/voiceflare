import {
  getEffectSchemaDecoderSchema,
  isConstrainingEffectSchema,
  readEffectSchemaScope,
} from "../shared.mjs";

export const requireConstrainingSchemaRule = {
  meta: {
    type: "problem",
    docs: {
      description: "Require Effect Schema decodes to use schemas that narrow raw input.",
    },
    messages: {
      constrainingEffectSchemaRequired:
        "An Effect Schema decode requires a constraining schema. Unknown, Any, ObjectKeyword, Json or an empty Struct, or a Record, array or nullable of one, does not establish an owned value.",
    },
  },
  create(context) {
    let scope = readEffectSchemaScope({ body: [] });

    return {
      Program(node) {
        scope = readEffectSchemaScope(node);
      },
      CallExpression(node) {
        const decoded = getEffectSchemaDecoderSchema(node, scope);
        if (decoded === undefined || isConstrainingEffectSchema(decoded, scope)) return;
        context.report({
          node: decoded ?? node,
          messageId: "constrainingEffectSchemaRequired",
        });
      },
    };
  },
};
