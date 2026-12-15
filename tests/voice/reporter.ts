// A Playwright reporter that writes each scenario's result, for the runner's report (./run.ts):
// its execution, Playwright's status for the test, its finding, or its first error when it has
// none, and the latency of each turn its Run timed, when the test read Runtime's diagnostics.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { decodeTurnLatencies, turnLatenciesAnnotation, type ScenarioResult } from "./report.ts";
import { scenarioOfTags } from "./scenarios.ts";

export default class ScenarioResults implements Reporter {
  readonly #directory: string;

  constructor(options: Readonly<{ directory: string }>) {
    this.#directory = options.directory;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const tagged = scenarioOfTags(test.tags);

    if (tagged === undefined) return;
    const { execution, scenario } = tagged;
    const finding = result.annotations.findLast((annotation) => annotation.type === "finding");
    const error = result.errors[0]?.message?.split("\n").find((line) => line.trim() !== "");

    const latencies = result.annotations.findLast(
      (annotation) => annotation.type === turnLatenciesAnnotation,
    )?.description;

    const record: ScenarioResult = {
      execution,
      id: scenario.id,
      status: result.status,
      finding: finding?.description ?? error ?? "",
      durationMs: result.duration,
      ...(latencies === undefined ? {} : { turnLatenciesMs: decodeTurnLatencies(latencies) }),
    };

    mkdirSync(this.#directory, { recursive: true });
    writeFileSync(
      join(this.#directory, `${execution}-${scenario.id}.json`),
      `${JSON.stringify(record)}\n`,
    );
  }

  printsToStdio(): boolean {
    return false;
  }
}
