import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatReport, redactFiles, type ScenarioResult } from "./report.ts";

// The Voice workflow uploads the suite's evidence and posts its report on a public pull request:
// neither may carry OpenAI's key, and the report must show every scenario, run or not.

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
      "client secret ek_0123456789abcdefghijkl in a finding",
    );
    await writeFile(join(nested, "capture.webm"), key);

    await redactFiles(folder, [key]);

    expect(await readFile(join(nested, "evidence.json"), "utf8")).toBe(
      '{"error":"bad key [redacted]"}',
    );
    expect(await readFile(join(folder, "report.md"), "utf8")).toBe(
      "client secret [redacted] in a finding",
    );
    expect(await readFile(join(nested, "capture.webm"), "utf8")).toBe(key);
  });
});

describe("the report", () => {
  it("lists every scenario in order, with a reason for each that did not run, known gaps apart", () => {
    const results = new Map<string, ScenarioResult>([
      [
        "stop-mid-speech",
        {
          id: "stop-mid-speech",
          status: "failed",
          finding: "settled as a|b\nthen more",
          durationMs: 90_000,
        },
      ],
      [
        "interruption-allowed",
        { id: "interruption-allowed", status: "passed", finding: "cut", durationMs: 12_000 },
      ],
      [
        "leaked-speech-ignored",
        {
          id: "leaked-speech-ignored",
          status: "failed",
          finding: "audio stopped",
          durationMs: 12_000,
        },
      ],
    ]);

    expect(formatReport(results, (id) => `no result for ${id}`)).toBe(
      [
        "### Live voice suite: 1 of 7 scenarios passed",
        "",
        "| Scenario | Result | Finding |",
        "| --- | --- | --- |",
        "| 1. Normal finish without a farewell (Original) | not run | no result for finish-without-farewell |",
        "| 1. Normal finish with a farewell (Goodbye) | not run | no result for finish-with-farewell |",
        "| 2. Participant Stop mid-speech | **failed** (1.5 min) | settled as a\\|b then more |",
        "| 3. Time limit without a farewell (Original) | not run | no result for time-limit-without-farewell |",
        "| 3. Time limit with a farewell (Goodbye) | not run | no result for time-limit-with-farewell |",
        "| 4. Interruption allowed cuts the interviewer | passed (0.2 min) | cut |",
        "| 4. Interruption not allowed keeps the microphone off while the interviewer speaks | not run | no result for interruption-not-allowed |",
        "",
        "Known gaps, outside the default run and the count (`VOICE_KNOWN_GAPS=1` runs them):",
        "",
        "| Scenario | Result | Finding |",
        "| --- | --- | --- |",
        "| 4. Interruption not allowed ignores leaked speech (known gap #10) | **failed** (0.2 min) | audio stopped |",
        "",
      ].join("\n"),
    );
  });
});
