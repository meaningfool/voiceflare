// `pnpm test:voice`: the paid live voice suite (./voice.pw.ts) on the executions `VOICE_EXECUTION`
// selects (./scenarios.ts), OpenAI Realtime, `realtime`, when it names none. Cascade runs on Soniox,
// Cerebras and Soniox, with Cerebras's decision model for ordered steps, unless `CASCADE_STT`
// (soniox or gradium), `CASCADE_LLM` (cerebras or openai), `CASCADE_DECISION_MODEL` (cerebras,
// openai or typesafe) or `CASCADE_TTS` (soniox or gradium) names another provider for its part, for
// a manual spot-check: the run binds the chosen providers' keys, and Playwright gets the choice,
// which the page's Cascade panel then makes, or ordered steps' direct Start names, with the
// reasoning effort `CASCADE_REASONING_EFFORT` names, if any, in place of the model's recommended
// one, and, on TypeSafe's Jev, the threshold `CASCADE_DECISION_THRESHOLD` names, if any, in place
// of its recommended 0.5. It builds Lab's page,
// then runs the stack (alchemy.run.ts) under `alchemy dev` once per Runtime the scenarios need,
// one after the other on stages of their own, with the selected executions' provider keys, and
// runs that Runtime's scenarios in the browser audio testkit's Chromium. WebRTC needs outbound
// UDP. It then writes test-results/voice/report.md, each execution's scenarios with their result
// and finding, and removes the keys from every text file under test-results/voice. Arguments go to
// Playwright. A known gap's test runs only with VOICE_KNOWN_GAPS=1.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLabPage, startStack } from "../../scripts/dev/lab.ts";
import { bin, OwnedProcesses, runOwning, waitForWorker } from "../../scripts/dev/processes.ts";
import { freePort } from "../freePort.ts";
import { readDevVars, savedKeys } from "../../scripts/dev/providerKeys.ts";
import { runtimeSecretNames } from "../../stack/environment.ts";
import { formatReport, readResults, redact, redactFiles } from "./report.ts";
import {
  executionKeys,
  isKnownGap,
  runtimeNames,
  runtimes,
  scenarios,
  selectCascadeProviders,
  selectDecisionThreshold,
  selectExecutions,
  type RuntimeName,
} from "./scenarios.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, "test-results/voice");
const owned = new OwnedProcesses(root);

/** The executions the run selects; an unknown name fails before anything starts. */
const selected = selectExecutions(process.env.VOICE_EXECUTION);

/** Cascade's providers in the run; an unknown name fails before anything starts. */
const cascade = selectCascadeProviders(process.env);

// A threshold that is no number from 0 to 1, or one for a decision model other than TypeSafe's Jev,
// fails before anything starts; Playwright reads it again from the same environment.
selectDecisionThreshold(process.env, cascade);

/** The provider keys the selected executions name, Cascade's those of its providers. */
const keyNames = [...new Set(selected.flatMap((execution) => executionKeys(execution, cascade)))];

/**
 * Each key: the environment's, else the one `pnpm dev` saved in `.dev.vars`; empty when neither
 * has it.
 */
const saved = savedKeys(readDevVars(root), keyNames);
const keys = new Map(keyNames.map((name) => [name, process.env[name] || saved.get(name) || ""]));
const missing = keyNames.filter((name) => keys.get(name) === "");

/** Whether the known gaps' tests run too (./playwright.config.ts). */
const knownGaps = process.env.VOICE_KNOWN_GAPS === "1";

/** The environment without any provider key: the tests and the browser need none. */
const keyless = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !(runtimeSecretNames as readonly string[]).includes(name),
  ),
);

/** Runs `name`'s scenarios on a stack of their own, which is stopped after them. */
async function runOn(name: RuntimeName, labPort: number): Promise<number> {
  const stack = await startStack(owned, `voice-${name}`, {
    realtimeStandIn: false,
    ...runtimes[name],
    labPort,
    secrets: Object.fromEntries(keys),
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
      {
        ...keyless,
        TEST_LAB_ORIGIN: stack.urls.lab,
        TEST_RUNTIME_ORIGIN: stack.urls.runtime,
        // Cascade's providers, which the page's panel chooses, and the decision model ordered
        // steps' scenarios start on.
        CASCADE_STT: cascade.speechInput,
        CASCADE_LLM: cascade.languageModel,
        CASCADE_DECISION_MODEL: cascade.decisionModel,
        CASCADE_TTS: cascade.speechOutput,
      },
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

  if (missing.length > 0) {
    const reason = `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set`;

    for (const name of runtimeNames) notRun.set(name, reason);
    code = 1;
  } else {
    const labPort = await freePort();
    await buildLabPage(owned, `http://localhost:${labPort}`);

    for (const name of runtimeNames) {
      let exit = 1;

      try {
        exit = await runOn(name, labPort);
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

  const secrets = [...keys.values()].filter((key) => key !== "");

  const report = redact(
    formatReport(
      await readResults(join(output, "results")),
      selected,
      (_execution, id) => {
        const scenario = scenarios.find((candidate) => candidate.id === id);
        const reason = scenario === undefined ? undefined : notRun.get(scenario.runtime);

        if (reason !== undefined) return reason;

        return scenario !== undefined && isKnownGap(scenario) && !knownGaps
          ? "outside the default run"
          : "not selected";
      },
      cascade,
    ),
    secrets,
  );

  await writeFile(join(output, "report.md"), report);
  await redactFiles(output, secrets);
  console.log(`\n${report}`);

  return code;
});
