import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

// The Lab page, built for Lab's Worker to serve (`pnpm build`, stack/lab.ts), and the unit and
// platform suites (`pnpm test:run`). The stack's harness tests have their own configuration
// (stack/vitest.config.ts).
export default defineConfig(() => {
  const isVitest = process.env.VITEST === "true";
  const sourceAlias = fileURLToPath(new URL("./src", import.meta.url));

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
      setupFiles: ["./src/test/domTestSetup.ts"],
      projects: [
        {
          extends: true as const,
          test: {
            name: "all",
            include: ["{src,worker,scripts,tooling,tests}/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
          },
        },
        {
          // The Runtime's host tests once more with the Run's diagnostic log switched off: no Run
          // depends on it. The log's own tests keep it on.
          extends: true as const,
          test: {
            name: "runtime without diagnostic log",
            include: ["worker/runtime-core/host/*.platform.test.ts"],
            env: { EVENTPULSE_TEST_DIAGNOSTIC_LOG: "off" },
          },
        },
      ],
    },
  };
});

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
