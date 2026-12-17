import { RuleTester } from "oxlint/plugins-dev";
import { expect, it } from "vitest";
import runtimeCorePlugin from "../tools/oxlint/runtime-core/index.ts";

/**
 * `runtime-core/edge-imports` in oxlint's own rule tester, in this process, on files named by a
 * path relative to the folder linted (`cwd: "."`), as a runner may name them, rather than by an
 * absolute one as `scripts/runtime-core-lint.test.ts` lints them.
 */
const tester = new RuleTester({ cwd: "." });

const edgeImports = runtimeCorePlugin.rules["edge-imports"];

if (edgeImports === undefined) throw new Error("the runtime-core plugin has no edge-imports rule");

const options = [{ allow: ["shared/"] }];

const outside = (target: string) => ({
  messageId: "outside",
  data: { allowed: "shared/", specifier: "../../lab/labRuns.ts", target },
});

it("holds host/ to its allowed imports where the linted file's path is relative, at the root and mirrored", () => {
  expect(() =>
    tester.run("edge-imports", edgeImports, {
      valid: [
        {
          filename: "worker/runtime-core/host/store.ts",
          code: 'import type { RuntimeStart } from "../../shared/contracts/runtimeStart.ts";',
          options,
        },
        {
          filename: "worker/runtime-core/host/store.ts",
          code: 'import { lifecycle } from "../lifecycle/lifecycle.ts";',
          options,
        },
      ],
      invalid: [
        {
          filename: "worker/runtime-core/host/store.ts",
          code: 'import { labRuns } from "../../lab/labRuns.ts";',
          options,
          errors: [outside("worker/lab/labRuns.ts")],
        },
        {
          filename: "vendor/voiceflare/worker/runtime-core/host/store.ts",
          code: 'import { labRuns } from "../../lab/labRuns.ts";',
          options,
          errors: [outside("worker/lab/labRuns.ts")],
        },
      ],
    }),
  ).not.toThrow();
});
