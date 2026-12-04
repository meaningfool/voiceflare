import { getEffectSchemaExport, readEffectSchemaScope, returnsConstantBoolean } from "../shared.mjs";

export const noConstantDeclareGuardRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Refuse an Effect Schema declare whose guard returns a constant boolean: it certifies raw data as owned without decoding it.",
    },
    messages: {
      checkingGuardRequired:
        "Schema.declare guards must check the value; a constant guard certifies raw data as owned without decoding it.",
    },
  },
  create(context) {
    let scope = readEffectSchemaScope({ body: [] });

    return {
      Program(node) {
        scope = readEffectSchemaScope(node);
      },
      CallExpression(node) {
        if (getEffectSchemaExport(node.callee, scope) !== "declare") return;
        const guard = node.arguments?.[0];
        if (!returnsConstantBoolean(guard)) return;
        context.report({ node: guard, messageId: "checkingGuardRequired" });
      },
    };
  },
};
