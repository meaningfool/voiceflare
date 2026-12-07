// The harness tests of the Alchemy stack (`pnpm test:stack`), apart from the unit and platform
// suites of `vite.config.ts`: each test file runs the stack's Workers locally.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { isTextModule, textModuleSource } from "./textModules.ts";

export default defineConfig({
  plugins: [
    {
      name: "voiceflare-stack-text-modules",
      load: (id) => (isTextModule(id) ? textModuleSource(id) : null),
    },
  ],
  test: {
    root: fileURLToPath(new URL("..", import.meta.url)),
    include: ["stack/**/*.harness.test.ts"],
    setupFiles: ["stack/harness.setup.ts"],
    // One file at a time: each file's sidecar takes the free local ports from 1337 up, so a file
    // running alongside could take a port another file's stopped Worker freed, as a Worker took the
    // stopped Runtime's while the restart test checked it no longer answered (#1316). Vitest lets
    // VITEST_MAX_WORKERS override this, so `pnpm test:stack` sets it to 1 as well.
    fileParallelism: false,
  },
});
