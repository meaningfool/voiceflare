import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

// The Lab page, built for Lab's Worker to serve (`pnpm build`, stack/lab.ts), and the unit and
// platform suites (`pnpm test:run`). The stack's harness tests have their own configuration
// (stack/vitest.config.ts).

// The unit and platform tests; the stack's harness tests are not among them.
const testFiles = "{src,worker,scripts,tooling,tests,stack}/**/*.{test,spec}.?(c|m)[jt]s?(x)";

export default defineConfig(() => {
  const isVitest = process.env.VITEST === "true";
  const sourceAlias = fileURLToPath(new URL("./src", import.meta.url));
  const domTests = isVitest ? domTestFiles() : [];

  const alias = isVitest
    ? {
        "@": sourceAlias,
        "cloudflare:workers": fileURLToPath(
          new URL("./worker/runtime/cloudflareWorkersTestShim.ts", import.meta.url),
        ),
      }
    : { "@": sourceAlias };

  return {
    // The page reads no `.env` file of the checkout.
    envDir: false as const,
    resolve: { alias },
    plugins: [react(), tailwindcss(), labMarkdownPlugin()],
    build: { outDir: "dist/lab/client" },
    test: {
      // Each test starts with the original of every spied method and every stubbed global.
      restoreMocks: true,
      unstubGlobals: true,
      // DOM tests, which ask for happy-dom, run with the DOM setup; every other test runs in Node
      // without it.
      projects: [
        {
          extends: true,
          test: {
            name: "dom",
            environment: "happy-dom",
            setupFiles: ["./src/test/domTestSetup.ts"],
            include: domTests,
          },
        },
        {
          extends: true,
          test: {
            name: "node",
            environment: "node",
            include: [testFiles],
            exclude: ["stack/**/*.harness.test.ts", ...domTests],
          },
        },
      ],
    },
  };
});

/**
 * The DOM tests: those whose first line asks for happy-dom (`// @vitest-environment happy-dom`).
 */
function domTestFiles(): string[] {
  const root = fileURLToPath(new URL(".", import.meta.url));

  return globSync("{src,worker,scripts,tooling,tests,stack}/**/*.{test,spec}.{ts,tsx}", {
    cwd: root,
  })
    .filter((file) =>
      readFileSync(join(root, file), "utf8").startsWith("// @vitest-environment happy-dom\n"),
    )
    .toSorted();
}

/**
 * Lab's Markdown, such as its content folder's prompts, imports as its text, as Lab's Worker's
 * Text module rule makes it (stack/lab.ts).
 */
function labMarkdownPlugin(): Plugin {
  return {
    name: "lab-markdown",
    load(id) {
      return id.endsWith(".md")
        ? `export default ${JSON.stringify(readFileSync(id, "utf8"))};`
        : null;
    },
  };
}
