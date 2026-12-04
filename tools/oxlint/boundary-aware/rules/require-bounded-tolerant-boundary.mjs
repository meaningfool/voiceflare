import {
  getEffectSchemaDecoderSchema,
  getEffectSchemaUnionMembers,
  isConstrainingEffectSchema,
  readEffectSchemaScope,
} from "../shared.mjs";

export const requireBoundedTolerantBoundaryRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require a tolerant decode, an Effect Schema Union decode, to list only constraining variants, so it fails on anything else.",
    },
    messages: {
      boundedUnionRequired:
        "A tolerant Effect Schema decode requires one or more variants, each a constraining schema. A Union member such as Unknown, Any or Json lets raw data through undecoded instead of failing.",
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
        if (decoded !== undefined) checkEffectSchemaUnion(decoded, node, scope, context);
      },
    };
  },
};

function checkEffectSchemaUnion(schema, decoder, scope, context) {
  const members = getEffectSchemaUnionMembers(schema, scope);
  if (members === null) return;
  if (members.length === 0) {
    context.report({ node: schema ?? decoder, messageId: "boundedUnionRequired" });
    return;
  }
  for (const member of members) {
    if (member !== null && isConstrainingEffectSchema(member, scope)) continue;
    context.report({ node: member ?? schema, messageId: "boundedUnionRequired" });
  }
}
