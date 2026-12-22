import { describe, expect, it } from "vitest";
import { answerTurnsOver, liveFailuresOf, type TimelineEntry } from "./lab.ts";

// What the suite reads of a Run before its judgments: whether the page still leaves an answer
// turn, which decides when the ordered-steps scenarios stop answering and read the Run's record,
// and the failures Runtime heard live, which say in the report why a Run failed.

const entry = (phase: string | null, farewell: string | null = null): TimelineEntry => ({
  atUnixMs: 1_000,
  phase,
  conversation: null,
  farewell,
});

describe("whether an answer turn is left", () => {
  it("is while the Run starts and is live, before any closing", () => {
    expect(answerTurnsOver([entry("starting"), entry("live")])).toBe(false);
  });

  it.each([
    ["the closing, which switches the microphone off for good", [entry("live", "Goodbye.")]],
    ["the end", [entry("live"), entry("ended")]],
    // A Run that failed mid-step asks nothing more: the scenario reads its record at once.
    ["the Run's failure", [entry("live"), entry("ending"), entry("failed")]],
  ])("is not once the page showed %s", (_case, timeline) => {
    expect(answerTurnsOver(timeline)).toBe(true);
  });
});

describe("the failures Runtime heard live", () => {
  /** A row of the Run's log, its payload the JSON text Runtime records. */
  const row = (seq: number, kind: string, payload: string) => ({
    seq,
    at: 1_000 + seq,
    kind,
    version: 1,
    payload,
  });

  it("are the live degradations, in order, each its error text, with a code that names another", () => {
    expect(
      liveFailuresOf([
        row(1, "conversation.transition", JSON.stringify({ from: "live", to: "ending" })),
        row(
          2,
          "runtime.live_degraded",
          JSON.stringify({
            source: "cascade_execution",
            errorText: "decision_model_timeout",
            degradationKind: "provider_lost",
          }),
        ),
        row(
          3,
          "runtime.live_degraded",
          JSON.stringify({
            source: "provider",
            errorText: "the stream closed",
            code: "4001",
            degradationKind: "stream_lost",
          }),
        ),
        row(
          4,
          "runtime.live_degraded",
          JSON.stringify({
            source: "provider",
            errorText: "rate_limited",
            code: "rate_limited",
            degradationKind: "refusal",
          }),
        ),
      ]),
    ).toEqual(["decision_model_timeout", "the stream closed (4001)", "rate_limited"]);
  });

  it("are none for a Run that heard none", () => {
    expect(
      liveFailuresOf([row(1, "conversation.decision", JSON.stringify({ step: "talks" }))]),
    ).toEqual([]);
  });
});
