// The suite's results: each scenario's result as the reporter (./reporter.ts) writes it, the
// Markdown report the runner (./run.ts) writes from them, and the redaction of every key from the
// run's evidence, which the Voice workflow uploads and posts.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Schema } from "effect";
import {
  cascadeProvidersName,
  isKnownGap,
  scenariosOf,
  selectCascadeProviders,
  type CascadeProviders,
  type ExecutionId,
  type Scenario,
  type ScenarioId,
} from "./scenarios.ts";

const ScenarioResult = Schema.Struct({
  execution: Schema.String,
  id: Schema.String,
  status: Schema.Literals(["passed", "failed", "timedOut", "skipped", "interrupted"]),
  finding: Schema.String,
  durationMs: Schema.Finite,
});

/** A scenario's result on an execution: Playwright's status for its test, and its finding. */
export type ScenarioResult = typeof ScenarioResult.Type;

/** Where a scenario's result on an execution is kept among a run's results. */
const resultKey = (execution: string, id: string) => `${execution}/${id}`;

const decodeScenarioResult = Schema.decodeUnknownSync(Schema.fromJsonString(ScenarioResult));

const statusLabels: Readonly<Record<ScenarioResult["status"], string>> = {
  passed: "passed",
  failed: "**failed**",
  timedOut: "**timed out**",
  skipped: "skipped",
  interrupted: "**interrupted**",
};

/** Text in one line of a table cell. */
const cell = (text: string) =>
  stripVTControlCharacters(text).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();

const header = ["| Scenario | Result | Finding |", "| --- | --- | --- |"];

/**
 * The report: for each execution the run selected, in the suite's order, one row per scenario it
 * runs, every execution's and those scoped to it, such as ordered steps' on Cascade alone, with
 * its result and finding, and the known gaps apart, outside the count; a scenario scoped to
 * another execution is neither listed nor counted. Cascade's names the providers it ran on, its
 * decision model's included, its defaults unless the run chose others. A scenario without a result
 * did not run, for the reason `notRun` gives, if any.
 */
export function formatReport(
  results: ReadonlyMap<string, ScenarioResult>,
  selected: readonly ExecutionId[],
  notRun: (execution: ExecutionId, id: ScenarioId) => string,
  cascade: CascadeProviders = selectCascadeProviders({}),
): string {
  return selected
    .map((execution) => formatExecution(results, execution, notRun, cascade))
    .join("\n");
}

/** The report's part for one execution. */
function formatExecution(
  results: ReadonlyMap<string, ScenarioResult>,
  execution: ExecutionId,
  notRun: (execution: ExecutionId, id: ScenarioId) => string,
  cascade: CascadeProviders,
): string {
  const resultOf = (scenario: Scenario) => results.get(resultKey(execution, scenario.id));

  const row = (scenario: Scenario) => {
    const result = resultOf(scenario);

    if (result === undefined)
      return `| ${scenario.title} | not run | ${cell(notRun(execution, scenario.id))} |`;

    const minutes = (result.durationMs / 60_000).toFixed(1);

    return `| ${scenario.title} | ${statusLabels[result.status]} (${minutes} min) | ${cell(result.finding)} |`;
  };

  const runs = scenariosOf(execution);
  const checked = runs.filter((scenario) => !isKnownGap(scenario));
  const gaps = runs.filter(isKnownGap);
  const passed = checked.filter((scenario) => resultOf(scenario)?.status === "passed");

  return [
    `### Live voice suite on \`${execution}\`${execution === "cascade" ? ` (${cascadeProvidersName(cascade)})` : ""}: ${passed.length} of ${checked.length} scenarios passed`,
    "",
    ...header,
    ...checked.map(row),
    "",
    ...(gaps.length === 0
      ? []
      : [
          "Known gaps, outside the default run and the count (`VOICE_KNOWN_GAPS=1` runs them):",
          "",
          ...header,
          ...gaps.map(row),
          "",
        ]),
  ].join("\n");
}

/**
 * Key-shaped text: OpenAI's API keys and ephemeral client secrets, Google's API keys, Soniox's API
 * keys, Cerebras's, Gradium's and TypeSafe's, whose keys start `apikey_`, then two runs of letters
 * and digits joined by `_`.
 */
const keyShapes = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bek_[A-Za-z0-9_-]{16,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\bsnx_[A-Za-z0-9._-]{16,}/g,
  /\bcsk-[A-Za-z0-9]{16,}/g,
  /\bgd_[A-Za-z0-9._-]{16,}/g,
  /\bapikey_[A-Za-z0-9]{16,}_[A-Za-z0-9]{16,}/g,
];

/** `text` with every secret in `secrets`, and anything shaped like a key, replaced. */
export function redact(text: string, secrets: readonly string[]): string {
  let redacted = text;

  for (const secret of secrets)
    if (secret.length >= 8) redacted = redacted.replaceAll(secret, "[redacted]");

  for (const shape of keyShapes) redacted = redacted.replace(shape, "[redacted]");

  return redacted;
}

/** The text files a run leaves; recordings and images hold no text to redact. */
const textExtensions = new Set([".json", ".jsonl", ".md", ".txt", ".log", ".html", ".csv", ""]);

/** Redacts every text file under `directory`, in place. */
export async function redactFiles(directory: string, secrets: readonly string[]): Promise<void> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    () => [],
  );

  for (const entry of entries) {
    if (!entry.isFile() || !textExtensions.has(extname(entry.name))) continue;
    const path = join(entry.parentPath, entry.name);
    const text = await readFile(path, "utf8");
    const redacted = redact(text, secrets);

    if (redacted !== text) await writeFile(path, redacted);
  }
}

/** The results the reporter wrote to `directory`, by execution and scenario. */
export async function readResults(directory: string): Promise<Map<string, ScenarioResult>> {
  const results = new Map<string, ScenarioResult>();
  const names = await readdir(directory).catch(() => []);

  for (const name of names.filter((candidate) => candidate.endsWith(".json"))) {
    const result = decodeScenarioResult(await readFile(join(directory, name), "utf8"));
    results.set(resultKey(result.execution, result.id), result);
  }

  return results;
}
