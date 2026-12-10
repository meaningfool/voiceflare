import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { runtimeNames, selectExecutions } from "./scenarios.ts";

if (!process.env.TEST_LAB_ORIGIN || !process.env.TEST_RUNTIME_ORIGIN)
  throw new Error("Run pnpm test:voice, whose runner starts Lab and Runtime.");

// The suite declares its tests on the executions VOICE_EXECUTION selects (./voice.pw.ts); an
// unknown name fails here, before any test.
selectExecutions(process.env.VOICE_EXECUTION);

/** Whether the known gaps' tests run too. */
const knownGaps = process.env.VOICE_KNOWN_GAPS === "1";

const results = (path: string) =>
  fileURLToPath(new URL(`../../test-results/voice/${path}`, import.meta.url));

// The live voice suite (./voice.pw.ts), one project per Runtime the runner starts (./run.ts): each
// test's Runtime tag selects its project, whichever its execution. A known gap's test, tagged
// @known-gap, fails until its issue is fixed: it runs only with VOICE_KNOWN_GAPS=1. Each test runs
// once, one at a time: a Run is a paid call whose timing the scenario sets. Traces, screenshots and
// videos are off; each test keeps its own evidence, the page's recorded audio among it.
export default defineConfig({
  testDir: ".",
  testMatch: /voice\.pw\.ts/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  reporter: [["list"], ["./reporter.ts", { directory: results("results") }]],
  use: { trace: "off", screenshot: "off", video: "off" },
  projects: runtimeNames.map((name) => ({
    name,
    grep: new RegExp(`@${name}\\b`),
    ...(knownGaps ? {} : { grepInvert: /@known-gap\b/ }),
    outputDir: results(name),
  })),
});
