// The suite's results: each scenario's result as the reporter (./reporter.ts) writes it, the
// Markdown report the runner (./run.ts) writes from them, with each execution's turn latency, and
// the redaction of every key from the run's evidence, which the Voice workflow uploads and posts.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Schema } from "effect";
import {
  isKnownGap,
  scenariosOf,
  type ExecutionId,
  type Scenario,
  type ScenarioId,
} from "./scenarios.ts";

/** The latency of each turn a Run timed, in ms, as Runtime's `run.turn_timing` records it. */
const TurnLatencies = Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));

/**
 * The annotation that carries a scenario's turn latencies from its test (./voice.pw.ts) to the
 * reporter, as JSON.
 */
export const turnLatenciesAnnotation = "turn-latencies";

/** A scenario's turn latencies, from its annotation's JSON. */
export const decodeTurnLatencies = Schema.decodeUnknownSync(Schema.fromJsonString(TurnLatencies));

const ScenarioResult = Schema.Struct({
  execution: Schema.String,
  id: Schema.String,
  status: Schema.Literals(["passed", "failed", "timedOut", "skipped", "interrupted"]),
  finding: Schema.String,
  durationMs: Schema.Finite,
  /**
   * The latency of each turn the scenario's Run timed; absent for a scenario that ended before it
   * read Runtime's diagnostics.
   */
  turnLatenciesMs: Schema.optional(TurnLatencies),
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
 * The execution's turn latency in one line: the median and the longest of every latency its
 * scenarios' Runs timed, and how many; the median is the middle one, or the rounded mean of the
 * two middle ones for an even count. `n/a` when no turn was timed.
 */
function latencyLine(latencies: readonly number[]): string {
  const label = "Turn latency (turn-end to first audio):";
  const sorted = [...latencies].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  const max = sorted.at(-1);

  if (upper === undefined || max === undefined) return `${label} n/a (0 turns)`;
  const lower = sorted.length % 2 === 0 ? (sorted[middle - 1] ?? upper) : upper;
  const turns = sorted.length === 1 ? "1 turn" : `${sorted.length} turns`;

  return `${label} median ${Math.round((lower + upper) / 2)} ms, max ${max} ms (${turns})`;
}

/**
 * The report: for each execution the run selected, in the suite's order, one row per scenario
 * with its result and finding, then one line of the execution's turn latency, across every
 * scenario of it that ran, and the known gaps apart, outside the count. A scenario without a
 * result did not run, for the reason `notRun` gives, if any.
 */
export function formatReport(
  results: ReadonlyMap<string, ScenarioResult>,
  selected: readonly ExecutionId[],
  notRun: (execution: ExecutionId, id: ScenarioId) => string,
): string {
  return selected.map((execution) => formatExecution(results, execution, notRun)).join("\n");
}

/** The report's part for one execution. */
function formatExecution(
  results: ReadonlyMap<string, ScenarioResult>,
  execution: ExecutionId,
  notRun: (execution: ExecutionId, id: ScenarioId) => string,
): string {
  const resultOf = (scenario: Scenario) => results.get(resultKey(execution, scenario.id));

  const row = (scenario: Scenario) => {
    const result = resultOf(scenario);

    if (result === undefined)
      return `| ${scenario.title} | not run | ${cell(notRun(execution, scenario.id))} |`;

    const minutes = (result.durationMs / 60_000).toFixed(1);

    return `| ${scenario.title} | ${statusLabels[result.status]} (${minutes} min) | ${cell(result.finding)} |`;
  };

  const checked = scenariosOf(execution).filter((scenario) => !isKnownGap(scenario));
  const gaps = scenariosOf(execution).filter(isKnownGap);
  const passed = checked.filter((scenario) => resultOf(scenario)?.status === "passed");

  const latencies = scenariosOf(execution).flatMap(
    (scenario) => resultOf(scenario)?.turnLatenciesMs ?? [],
  );

  return [
    `### Live voice suite on \`${execution}\`: ${passed.length} of ${checked.length} scenarios passed`,
    "",
    ...header,
    ...checked.map(row),
    "",
    latencyLine(latencies),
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

/** Key-shaped text: OpenAI's API keys and ephemeral client secrets, and Google's API keys. */
const keyShapes = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bek_[A-Za-z0-9_-]{16,}/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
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
