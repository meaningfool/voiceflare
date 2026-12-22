import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatReport, readResults, redactFiles, type ScenarioResult } from "./report.ts";

// A run's evidence is uploaded and its report posted on a public pull request: neither may carry
// a provider's key, OpenAI's, Google's, Soniox's, Cerebras's or Gradium's, and the report must
// show every scenario of each selected execution, run or not, and the providers Cascade ran on.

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
    await writeFile(
      join(folder, "cascade.log"),
      "Soniox key snx_ab12_0123456789abcdef.ghij-klmn_op, Cerebras key csk-0123456789abcdefghij0123, Gradium key gd_0123456789abcdefGHIJ_kl-m.n and TypeSafe key apikey_0123456789abcdefGHIJ_0123456789abcdef0123 refused",
    );
    await writeFile(join(nested, "capture.webm"), key);

    await redactFiles(folder, [key]);

    expect(await readFile(join(nested, "evidence.json"), "utf8")).toBe(
      '{"error":"bad key [redacted]"}',
    );
    expect(await readFile(join(folder, "report.md"), "utf8")).toBe(
      "client secret [redacted] and Google key [redacted] in a finding",
    );
    expect(await readFile(join(folder, "cascade.log"), "utf8")).toBe(
      "Soniox key [redacted], Cerebras key [redacted], Gradium key [redacted] and TypeSafe key [redacted] refused",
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
      ].join("\n"),
    );
  });

  it("names the providers Cascade ran on, its defaults unless the run chose others", () => {
    const notRun = () => "not selected";
    const heading = (report: string) => report.split("\n")[0];

    // Cascade also runs ordered steps' two scenarios, its own.
    expect(heading(formatReport(new Map(), ["cascade"], notRun))).toBe(
      "### Live voice suite on `cascade` (soniox/cerebras/soniox, decision model cerebras): 0 of 8 scenarios passed",
    );
    expect(
      heading(
        formatReport(new Map(), ["cascade"], notRun, {
          speechInput: "gradium",
          languageModel: "cerebras",
          decisionModel: "openai",
          speechOutput: "gradium",
        }),
      ),
    ).toBe(
      "### Live voice suite on `cascade` (gradium/cerebras/gradium, decision model openai): 0 of 8 scenarios passed",
    );
  });

  it("lists and counts ordered steps' scenarios on Cascade alone, never on Realtime or Gemini Live", () => {
    const notRun = () => "not selected";
    const rows = (execution: "realtime" | "gemini-live" | "cascade") =>
      formatReport(new Map(), [execution], notRun)
        .split("\n")
        .filter((line) => line.startsWith("| 5."));

    expect(rows("realtime")).toEqual([]);
    expect(rows("gemini-live")).toEqual([]);
    expect(rows("cascade")).toEqual([
      "| 5. Ordered steps move on step by step, with no leaked words | not run | not selected |",
      "| 5. Ordered steps stop early when the participant asks | not run | not selected |",
    ]);
    expect(formatReport(new Map(), ["gemini-live"], notRun).split("\n")[0]).toBe(
      "### Live voice suite on `gemini-live`: 0 of 6 scenarios passed",
    );
  });
});
