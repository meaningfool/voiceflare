// `pnpm test:voice`: the paid live voice suite (./voice.pw.ts) on OpenAI Realtime. It builds Lab's
// page, then runs the stack (alchemy.run.ts) under `alchemy dev` once per Runtime the scenarios
// need (./scenarios.ts), one after the other on stages of their own, with OpenAI's key, and runs
// that Runtime's scenarios in the browser audio testkit's Chromium. WebRTC needs outbound UDP.
// It then writes test-results/voice/report.md, each scenario's result and finding, and removes
// the key from every text file under test-results/voice. Arguments go to Playwright. A known gap's
// test runs only with VOICE_KNOWN_GAPS=1.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLabPage, startStack } from "../../scripts/dev/lab.ts";
import { bin, OwnedProcesses, runOwning, waitForWorker } from "../../scripts/dev/processes.ts";
import { freePort } from "../freePort.ts";
import { readDevVars, savedKeys } from "../../scripts/dev/providerKeys.ts";
import { runtimeSecretNames } from "../../stack/environment.ts";
import { formatReport, readResults, redact, redactFiles } from "./report.ts";
import { isKnownGap, runtimeNames, runtimes, scenarios, type RuntimeName } from "./scenarios.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, "test-results/voice");
const owned = new OwnedProcesses(root);

/** OpenAI's key: the environment's, else the one `pnpm dev` saved in `.dev.vars`. */
const openAiKey =
  process.env.OPENAI_API_KEY ||
  savedKeys(readDevVars(root), ["OPENAI_API_KEY"]).get("OPENAI_API_KEY");

/** Whether the known gaps' tests run too (./playwright.config.ts). */
const knownGaps = process.env.VOICE_KNOWN_GAPS === "1";

/** The environment without any provider key: the tests and the browser need none. */
const keyless = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !(runtimeSecretNames as readonly string[]).includes(name),
  ),
);

/** Runs `name`'s scenarios on a stack of their own, which is stopped after them. */
async function runOn(name: RuntimeName, labPort: number, key: string): Promise<number> {
  const stack = await startStack(owned, `voice-${name}`, {
    realtimeStandIn: false,
    ...runtimes[name],
    labPort,
    secrets: { OPENAI_API_KEY: key },
  });

  try {
    await waitForWorker(stack.urls.lab, "lab", stack.exited);

    return await owned.start(
      bin(root, "playwright"),
      [
        "test",
        "--config",
        "tests/voice/playwright.config.ts",
        "--project",
        name,
        "--pass-with-no-tests",
        ...process.argv.slice(2),
      ],
      { ...keyless, TEST_LAB_ORIGIN: stack.urls.lab, TEST_RUNTIME_ORIGIN: stack.urls.runtime },
    );
  } finally {
    await stack.stop();
  }
}

runOwning(owned, async () => {
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const notRun = new Map<RuntimeName, string>();
  let code = 0;

  if (openAiKey === undefined || openAiKey === "") {
    for (const name of runtimeNames) notRun.set(name, "OPENAI_API_KEY is not set");
    code = 1;
  } else {
    const labPort = await freePort();
    await buildLabPage(owned, `http://localhost:${labPort}`);

    for (const name of runtimeNames) {
      let exit = 1;

      try {
        exit = await runOn(name, labPort, openAiKey);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        notRun.set(name, `the ${name} Runtime did not run: ${reason}`);
      }

      if (exit !== 0) {
        code = exit;

        if (!notRun.has(name))
          notRun.set(name, "no result: not selected, or Playwright stopped before it");
      }
    }
  }

  const secrets = openAiKey === undefined ? [] : [openAiKey];

  const report = redact(
    formatReport(await readResults(join(output, "results")), (id) => {
      const scenario = scenarios.find((candidate) => candidate.id === id);
      const reason = scenario === undefined ? undefined : notRun.get(scenario.runtime);

      if (reason !== undefined) return reason;

      return scenario !== undefined && isKnownGap(scenario) && !knownGaps
        ? "outside the default run"
        : "not selected";
    }),
    secrets,
  );

  await writeFile(join(output, "report.md"), report);
  await redactFiles(output, secrets);
  console.log(`\n${report}`);

  return code;
});
