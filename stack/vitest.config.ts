// The harness tests of the Alchemy stack (`pnpm test:stack`), apart from the unit and platform
// suites of `vite.config.ts`: each runs the stack's Workers locally, with no `pnpm build` first.
//
// - `steady`: the steady-state tests share one stage, which the global setup starts once and
//   destroys after the last of them (stack/harness.globalSetup.ts). Their files run alongside each
//   other, each on Runs of its own, by their run ids; none starts Workers of its own.
// - `restart`: the restart test stops and starts its Workers on a stage of its own, once the steady
//   tests are done (`groupOrder`). Each Worker takes the free local ports from 1337 up, so a Worker
//   starting alongside could take a port the stopped Runtime freed while the test checks that it no
//   longer answers (#1316); after the steady tests, the restart test's are the only Workers that
//   start.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { isTextModule, textModuleSource } from "./textModules.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

const plugins = [
  {
    name: "voiceflare-stack-text-modules",
    load: (id: string) => (isTextModule(id) ? textModuleSource(id) : null),
  },
];

export default defineConfig({
  test: {
    root,
    // Three steady files at once, whatever the machine's processors: they wait on the stage. The
    // fourth, ordered steps', starts once the first is done, and ends a few seconds after Cascade's:
    // its decision model that never answers waits out the Run's 3 s.
    maxWorkers: 3,
    projects: [
      {
        plugins,
        test: {
          name: "steady",
          root,
          include: ["stack/**/*.harness.test.ts"],
          exclude: ["stack/restart.harness.test.ts"],
          globalSetup: ["stack/harness.globalSetup.ts"],
          sequence: { groupOrder: 0 },
        },
      },
      {
        plugins,
        test: {
          name: "restart",
          root,
          include: ["stack/restart.harness.test.ts"],
          setupFiles: ["stack/harness.setup.ts"],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
