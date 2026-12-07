/**
 * Lint rules for voiceflare's tests that stock plugins do not express. `.oxlintrc.json` turns
 * each on for the files it names; files that broke a rule when it became one are frozen there, one
 * override per file, and `scripts/lint-freezes.test.ts` holds each to its exact count.
 */
import { defineRule, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

/** The name a property is written with, if it is a plain name or a string. */
function keyName(property: Readonly<{ computed: boolean; key: ESTree.Node }>): string | undefined {
  if (property.computed) return undefined;
  if (property.key.type === "Identifier") return property.key.name;
  return property.key.type === "Literal" && typeof property.key.value === "string"
    ? property.key.value
    : undefined;
}

/** `expression` without the type assertions and non-null assertions around it. */
function unwrapped(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;

  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ParenthesizedExpression"
  )
    current = current.expression;

  return current;
}

/** Inline code that esbuild bundles from `stdin` is text: no type checker or linter reads it. */
const noInlineBundleSourceRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow esbuild `stdin.contents`, inline code no checker reads." },
    messages: {
      inlineSource:
        "esbuild's `stdin.contents` is code that tsc, oxlint and effect-tsgo never read. Put it in a typed module and bundle that module from `entryPoints`.",
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (keyName(node) !== "contents") return;
        const object = node.parent;
        const owner = object.type === "ObjectExpression" ? object.parent : undefined;

        if (owner?.type === "Property" && keyName(owner) === "stdin")
          context.report({ node, messageId: "inlineSource" });
      },
    };
  },
});

/** Cloudflare's platform types: a Durable Object's state, its storage and the D1 bindings. */
const platformBinding = /^(?:DurableObject[A-Za-z]*|D1[A-Za-z]*|SqlStorage[A-Za-z]*)$/u;

/** A test that casts a hand-made object to a platform binding is a fake of the platform. */
const noPlatformBindingCastRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow casting a value to a Durable Object or D1 binding type in tests.",
    },
    messages: {
      bindingCast:
        "Casting to `{{name}}` makes a hand-made object pass for Cloudflare's platform, which it only partly imitates. Run the code on the real platform (workerd, through the platform tests or the stack), or give it a narrower seam it can be tested through.",
    },
  },
  createOnce(context) {
    return {
      TSTypeReference(node) {
        const name =
          node.typeName.type === "TSQualifiedName"
            ? node.typeName.right.name
            : node.typeName.type === "Identifier"
              ? node.typeName.name
              : undefined;

        if (name === undefined || !platformBinding.test(name)) return;

        // Only a type the value is cast to counts, not one it is declared with.
        for (let child: ESTree.Node = node, parent = node.parent; ;) {
          if (
            (parent.type === "TSAsExpression" || parent.type === "TSTypeAssertion") &&
            parent.typeAnnotation === child
          ) {
            context.report({ node, messageId: "bindingCast", data: { name } });
            return;
          }

          if (!parent.type.startsWith("TS") || parent.parent === null) return;
          child = parent;
          parent = parent.parent;
        }
      },
    };
  },
});

/** The `expect(…)` call a matcher call asserts on, and whether `.not` negates it. */
function assertion(
  matcher: ESTree.CallExpression,
): { subject: ESTree.Expression | undefined; negated: boolean; name: string } | undefined {
  const callee = matcher.callee;
  if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") return undefined;
  const name = callee.property.name;
  let negated = false;

  for (let object = callee.object; ;) {
    if (object.type === "CallExpression") {
      const target = object.callee;
      const isExpect =
        (target.type === "Identifier" && target.name === "expect") ||
        (target.type === "MemberExpression" &&
          target.object.type === "Identifier" &&
          target.object.name === "expect" &&
          target.property.type === "Identifier" &&
          target.property.name === "soft");

      if (!isExpect) return undefined;
      const [subject] = object.arguments;

      return {
        subject: subject === undefined || subject.type === "SpreadElement" ? undefined : subject,
        negated,
        name,
      };
    }

    if (object.type !== "MemberExpression" || object.property.type !== "Identifier")
      return undefined;
    if (object.property.name === "not") negated = true;
    else if (object.property.name !== "resolves" && object.property.name !== "rejects")
      return undefined;
    object = object.object;
  }
}

/** Whether `matcher` checks against an empty value: `[]` or `{}` for equality, 0 for a length. */
function isAgainstEmpty(matcher: string, argument: ESTree.Argument | undefined): boolean {
  if (matcher === "toHaveLength") return argument?.type === "Literal" && argument.value === 0;
  if (matcher !== "toEqual" && matcher !== "toStrictEqual") return false;
  if (argument?.type === "ArrayExpression") return argument.elements.length === 0;
  return argument?.type === "ObjectExpression" && argument.properties.length === 0;
}

/** A negative assertion that also passes when the value it checks is missing or wrong. */
const noWeakNegativeAssertionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow negative assertions that pass on any value but one, such as `.not.toEqual([])`.",
    },
    messages: {
      notEmpty:
        "`.not.{{name}}(…)` against an empty value passes for any other value, wrong ones included. Assert the exact value expected, such as the one failure the injected fault causes.",
      optionalNegative:
        "A negative assertion on an optional chain also passes when the chain stops at `undefined`, as when the read failed or the object is missing. Assert that the value is there and what it is.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const found = assertion(node);
        if (found === undefined) return;
        const subject = found.subject === undefined ? undefined : unwrapped(found.subject);

        if (found.negated && isAgainstEmpty(found.name, node.arguments[0])) {
          context.report({ node, messageId: "notEmpty", data: { name: found.name } });
          return;
        }

        const optionalNegative =
          (found.negated && subject?.type === "ChainExpression") ||
          (subject?.type === "BinaryExpression" &&
            (subject.operator === "!==" || subject.operator === "!=") &&
            (unwrapped(subject.left).type === "ChainExpression" ||
              unwrapped(subject.right).type === "ChainExpression"));

        if (optionalNegative) context.report({ node, messageId: "optionalNegative" });
      },
    };
  },
});

/** `import.meta.url`. */
function isModuleUrl(argument: ESTree.Argument | undefined): boolean {
  return (
    argument?.type === "MemberExpression" &&
    argument.object.type === "MetaProperty" &&
    argument.object.meta.name === "import" &&
    argument.property.type === "Identifier" &&
    argument.property.name === "url"
  );
}

/** A file URL's `pathname` is percent-encoded, and not a path on Windows. */
const noUrlPathnamePathRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow a module-relative file URL's `pathname` as a file path." },
    messages: {
      pathname:
        "A file URL's `pathname` keeps its percent-encoding (a space is `%20`) and is no path on Windows. Use `fileURLToPath(new URL(…, import.meta.url))` from `node:url`.",
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        if (node.computed || node.property.type !== "Identifier") return;
        if (node.property.name !== "pathname") return;
        const url = unwrapped(node.object);

        if (url.type !== "NewExpression" || url.callee.type !== "Identifier") return;
        if (url.callee.name !== "URL") return;
        const [first, second] = url.arguments;

        if (isModuleUrl(second) || (second === undefined && isModuleUrl(first)))
          context.report({ node, messageId: "pathname" });
      },
    };
  },
});

/** A retried test that passes is a flaky test reported as a passing one. */
const noTestRetriesRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Disallow retrying tests in test code and test configurations." },
    messages: {
      retry:
        "Do not retry tests: a test that passes on its second try is a flake reported as a pass. Wait on the event the test depends on instead.",
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        // A setting written in an object, not one read out of it.
        if (node.parent.type !== "ObjectExpression") return;
        const name = keyName(node);
        if (name !== "retry" && name !== "retries") return;
        const value = node.value;

        if (value.type !== "Literal" || value.value !== 0)
          context.report({ node, messageId: "retry" });
      },
    };
  },
});

const testPolicyPlugin = eslintCompatPlugin({
  meta: { name: "test-policy" },
  rules: {
    "no-inline-bundle-source": noInlineBundleSourceRule,
    "no-platform-binding-cast": noPlatformBindingCastRule,
    "no-weak-negative-assertion": noWeakNegativeAssertionRule,
    "no-url-pathname-path": noUrlPathnamePathRule,
    "no-test-retries": noTestRetriesRule,
  },
});

export default testPolicyPlugin;
