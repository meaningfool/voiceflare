/**
 * Lint rules for the runtime's core under `worker/runtime-core/` (Invariant 2). The fence in
 * `.oxlintrc.json` turns `no-module-mutable-state` on outside `host/` and the execution drivers,
 * and `edge-imports` on in them. Both find the core by its path, wherever it sits: at the
 * repository's root or mirrored under an application's vendored folder.
 */
import { defineRule, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

/** A `let` or `var` at module scope is state a pure stage could read or write between passes. */
const noModuleMutableStateRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `let` and `var` declarations at module scope.",
    },
    messages: {
      moduleState:
        "`{{kind}}` at module scope is mutable module state. The core is pure (Invariant 2): keep state in the values a stage receives and returns, or use `const`.",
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

/** The core's folder, found by name in a file's path, whatever folder it is mirrored under. */
const coreFolder = "/worker/runtime-core/";

/** `segments` with each `.` dropped and each `name/..` pair resolved; leading `..` stay. */
function resolved(segments: readonly string[]): string[] {
  const kept: string[] = [];

  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." && kept.length > 0 && kept.at(-1) !== "..") kept.pop();
    else kept.push(segment);
  }

  return kept;
}

/**
 * What a relative import in `file` reaches once it leaves the core, as a path from the core's
 * parent folder (`worker/`), or `null` when it never climbs out of the core or the file is not in
 * it. An import that climbs out and back in, such as `../../runtime-core/…`, counts as leaving it.
 */
function outsideTarget(file: string, specifier: string): string | null {
  // A path relative to the folder linted, such as `worker/runtime-core/host/store.ts`, names the
  // core at its start: a leading `/` lets `coreFolder` find it there too.
  const separated = file.replaceAll("\\", "/");
  const importer = separated.startsWith("/") ? separated : `/${separated}`;
  const core = importer.lastIndexOf(coreFolder);
  if (core === -1) return null;

  // The importing file's folders from `worker/`: `runtime-core` and those below it.
  const folders = importer
    .slice(core + "/worker/".length)
    .split("/")
    .slice(0, -1);
  // A bundler's query, such as `?url`, names no other file.
  const path = resolved((specifier.split("?", 1)[0] ?? specifier).split("/"));
  const named = path.findIndex((segment) => segment !== "..");
  const climbs = named === -1 ? path.length : named;

  if (climbs < folders.length) return null;
  return resolved([...folders, ...path]).join("/");
}

/** Whether `target` is one of `allowed`: a folder (ending in `/`) holding it, or that file. */
const allows = (allowed: readonly string[], target: string) =>
  !target.startsWith("../") &&
  allowed.some((entry) => (entry.endsWith("/") ? target.startsWith(entry) : target === entry));

/**
 * Outside the core, its I/O edges, `host/` and the execution drivers, import only what the policy
 * allows them, by path from the core's parent folder (`worker/`): the provider connections, the
 * media session, `worker/shared/` and Runtime's delivery code. The rule resolves each relative
 * import from the importing file, so one list serves `host/`, `host/executions/` and the drivers,
 * at any depth and under any prefix. Imports inside the core and of packages are other rules'.
 */
const edgeImportsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Allow the core's I/O edges to import, from outside the core, only the listed paths.",
    },
    schema: [
      {
        type: "object",
        properties: { allow: { type: "array", items: { type: "string" } } },
        required: ["allow"],
        additionalProperties: false,
      },
    ],
    messages: {
      outside:
        "From outside worker/runtime-core/, host/ and the execution drivers import only the provider connections, the media session, worker/shared/ and Runtime's delivery code ({{allowed}}); `{{specifier}}` reaches `{{target}}` (Invariant 2).",
    },
  },
  create(context) {
    const [options] = context.options;
    const allowed: readonly string[] =
      typeof options === "object" &&
      options !== null &&
      "allow" in options &&
      Array.isArray(options.allow)
        ? options.allow.filter((entry): entry is string => typeof entry === "string")
        : [];

    const check = (node: ESTree.Node, source: ESTree.Node | null | undefined) => {
      if (source?.type !== "Literal" || typeof source.value !== "string") return;
      const specifier = source.value;
      if (!/^\.\.?(?:\/|$)/u.test(specifier)) return;

      const target = outsideTarget(context.filename, specifier);

      if (target !== null && !allows(allowed, target))
        context.report({
          node,
          messageId: "outside",
          data: {
            allowed: allowed.join(", "),
            specifier,
            target: target.startsWith("../") ? "a path outside worker/" : `worker/${target}`,
          },
        });
    };

    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      ImportExpression: (node) => check(node, node.source),
    };
  },
});

const runtimeCorePlugin = eslintCompatPlugin({
  meta: { name: "runtime-core" },
  rules: {
    "no-module-mutable-state": noModuleMutableStateRule,
    "edge-imports": edgeImportsRule,
  },
});

export default runtimeCorePlugin;
