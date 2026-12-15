import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeTurnLatencies,
  formatReport,
  readResults,
  redactFiles,
  type ScenarioResult,
} from "./report.ts";

// The Voice workflow uploads the suite's evidence and posts its report on a public pull request:
// neither may carry OpenAI's or Google's key, and the report must show every scenario of each selected
// execution, run or not.

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true })));
});

describe("the evidence of a run", () => {
  it("keeps no key in any text file, and leaves recordings as they are", async () => {
    const folder = await mkdtemp(join(tmpdir(), "voice-evidence-"));
    folders.push(folder);
    // A key of no known shape: only its value identifies it.
    const key = "voice-test-secret-0123456789";
    const nested = join(folder, "gate", "stop-mid-speech");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "evidence.json"), `{"error":"bad key ${key}"}`);
    await writeFile(
      join(folder, "report.md"),
      "client secret ek_0123456789abcdefghijkl and Google key AIzaSyA0123456789abcdefghijklmnop in a finding",
    );
    await writeFile(join(nested, "capture.webm"), key);

    await redactFiles(folder, [key]);

    expect(await readFile(join(nested, "evidence.json"), "utf8")).toBe(
      '{"error":"bad key [redacted]"}',
    );
    expect(await readFile(join(folder, "report.md"), "utf8")).toBe(
      "client secret [redacted] and Google key [redacted] in a finding",
    );
    expect(await readFile(join(nested, "capture.webm"), "utf8")).toBe(key);
  });
});

describe("the report", () => {
  it("lists every scenario of the selected execution in order, with a reason for each that did not run; with no known gap, all count", async () => {
    const folder = await mkdtemp(join(tmpdir(), "voice-results-"));
    folders.push(folder);
    const results: readonly ScenarioResult[] = [
      {
        execution: "realtime",
        id: "stop-mid-speech",
        status: "failed",
        finding: "settled as a|b\nthen more",
        durationMs: 90_000,
      },
      {
        execution: "realtime",
        id: "interruption-allowed",
        status: "passed",
        finding: "cut",
        durationMs: 12_000,
      },
      {
        execution: "realtime",
        id: "leaked-speech-ignored",
        status: "failed",
        finding: "audio stopped",
        durationMs: 12_000,
      },
      // Another execution's result counts for none of the selected execution's scenarios.
      {
        execution: "elsewhere",
        id: "finish-with-farewell",
        status: "passed",
        finding: "finished",
        durationMs: 30_000,
      },
    ];

    for (const result of results)
      await writeFile(
        join(folder, `${result.execution}-${result.id}.json`),
        `${JSON.stringify(result)}\n`,
      );

    const report = formatReport(
      await readResults(folder),
      ["realtime"],
      (execution, id) => `no result for ${id} on ${execution}`,
    );

    expect(report).toBe(
      [
        "### Live voice suite on `realtime`: 1 of 6 scenarios passed",
        "",
        "| Scenario | Result | Finding |",
        "| --- | --- | --- |",
        "| 1. Normal finish with a farewell | not run | no result for finish-with-farewell on realtime |",
        "| 2. Participant Stop mid-speech | **failed** (1.5 min) | settled as a\\|b then more |",
        "| 2. Participant Stop while the agent speaks | not run | no result for stop-while-agent-speaks on realtime |",
        "| 3. Time limit with a farewell | not run | no result for time-limit-with-farewell on realtime |",
        "| 4. Interruption allowed cuts the agent | passed (0.2 min) | cut |",
        "| 4. Interruption not allowed ignores leaked speech | **failed** (0.2 min) | audio stopped |",
        "",
        "Turn latency (turn-end to first audio): n/a (0 turns)",
        "",
      ].join("\n"),
    );
  });

  it("gives each selected execution one line of turn latency, the median and the longest across its scenarios' timed turns, under its table; a scenario that ended before Runtime's diagnostics were read counts no turn", async () => {
    const folder = await mkdtemp(join(tmpdir(), "voice-latency-"));
    folders.push(folder);

    // As the reporter writes them: the latencies its tests annotated, or none.
    const results: readonly ScenarioResult[] = [
      {
        execution: "realtime",
        id: "finish-with-farewell",
        status: "passed",
        finding: "finished",
        durationMs: 30_000,
        turnLatenciesMs: decodeTurnLatencies("[940,300]"),
      },
      {
        execution: "realtime",
        id: "interruption-allowed",
        status: "failed",
        finding: "not cut",
        durationMs: 12_000,
        turnLatenciesMs: [620, 500],
      },
      {
        execution: "realtime",
        id: "stop-mid-speech",
        status: "failed",
        finding: "the page never went live",
        durationMs: 60_000,
      },
      {
        execution: "gemini-live",
        id: "hesitation-not-allowed",
        status: "passed",
        finding: "one turn",
        durationMs: 30_000,
        turnLatenciesMs: [711],
      },
      {
        execution: "gemini-live",
        id: "stop-mid-speech",
        status: "passed",
        finding: "stopped",
        durationMs: 30_000,
        turnLatenciesMs: [],
      },
      // Another execution's turns count for none of the selected executions.
      {
        execution: "elsewhere",
        id: "finish-with-farewell",
        status: "passed",
        finding: "finished",
        durationMs: 30_000,
        turnLatenciesMs: [5_000],
      },
    ];

    for (const result of results)
      await writeFile(
        join(folder, `${result.execution}-${result.id}.json`),
        `${JSON.stringify(result)}\n`,
      );

    const report = formatReport(
      await readResults(folder),
      ["realtime", "gemini-live"],
      () => "not run",
    );

    const lines = report.split("\n");

    expect(lines.filter((line) => line.startsWith("Turn latency"))).toEqual([
      "Turn latency (turn-end to first audio): median 560 ms, max 940 ms (4 turns)",
      "Turn latency (turn-end to first audio): median 711 ms, max 711 ms (1 turn)",
    ]);
    // The line follows the execution's table, which keeps its three columns.
    const realtimeLine = lines.indexOf(
      "Turn latency (turn-end to first audio): median 560 ms, max 940 ms (4 turns)",
    );
    expect(lines.slice(realtimeLine - 2, realtimeLine + 2)).toEqual([
      "| 4. Interruption not allowed ignores leaked speech | not run | not run |",
      "",
      "Turn latency (turn-end to first audio): median 560 ms, max 940 ms (4 turns)",
      "",
    ]);
    expect(
      new Set(lines.filter((line) => line.startsWith("|")).map((line) => line.split(" | ").length)),
    ).toEqual(new Set([3]));
  });

  it("reads a scenario's turn latencies from its annotation, and refuses a latency that is not a whole number of ms at or above 0", () => {
    expect(decodeTurnLatencies("[620,0,1200]")).toEqual([620, 0, 1_200]);
    expect(() => decodeTurnLatencies("[-1]")).toThrow();
    expect(() => decodeTurnLatencies("[12.5]")).toThrow();
  });
});
