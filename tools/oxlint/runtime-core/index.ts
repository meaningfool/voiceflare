/**
 * Lint rules for the runtime target's pure core under `worker/runtime-core/` (R3). The fence in
 * `.oxlintrc.json` turns them on outside `host/` and the execution drivers.
 *
 * Plan: ../../../docs/plans/runtime-target-design.md#code-structure
 */
import { defineRule, eslintCompatPlugin } from "@oxlint/plugins";

/** A `let` or `var` at module scope is state a pure stage could read or write between passes. */
const noModuleMutableStateRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `let` and `var` declarations at module scope.",
    },
    messages: {
      moduleState:
        "`{{kind}}` at module scope is mutable module state. The core is pure (R3): keep state in the values a stage receives and returns, or use `const`.",
    },
  },
  createOnce(context) {
    return {
      VariableDeclaration(node) {
        if (node.kind !== "let" && node.kind !== "var") return;
        const parent = node.parent;

        const atModuleScope =
          parent.type === "Program" ||
          (parent.type === "ExportNamedDeclaration" && parent.parent.type === "Program");

        if (atModuleScope)
          context.report({ node, messageId: "moduleState", data: { kind: node.kind } });
      },
    };
  },
});

const runtimeCorePlugin = eslintCompatPlugin({
  meta: { name: "runtime-core" },
  rules: { "no-module-mutable-state": noModuleMutableStateRule },
});

export default runtimeCorePlugin;
