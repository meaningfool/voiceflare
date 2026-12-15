import { describe, expect, it } from "vitest";
import type { Phase } from "../lifecycle/phases.ts";
import type { RecordFact } from "../record/record.ts";
import type { RouteKey } from "../run/events.ts";
import { createTurnTimer, type TurnTimer } from "./turnTiming.ts";

// The turn timing as the host feeds it, one pass at a time, with what each pass handled, filed
// and left: the Run's phase after it, and the output whose first audio its driver message marks.
// The Realtime Runs through the host (host.platform.test.ts) show the same rules end to end.

type Pass = Readonly<{
  at: number;
  phase?: Phase;
  event?: RouteKey | null;
  fact?: RecordFact | null;
  firstOutput?: string | null;
}>;

/** Feeds the passes in order, and keeps each timing they complete. */
function timed(timer: TurnTimer, passes: readonly Pass[]) {
  return passes.flatMap((pass) => {
    const timing = timer.pass({
      at: pass.at,
      phase: pass.phase ?? "live",
      event: pass.event ?? null,
      fact: pass.fact ?? null,
      firstOutput: pass.firstOutput ?? null,
    });

    return timing === null ? [] : [timing];
  });
}

/** A participant turn's end, as the pass that filed its commit shows it. */
const turnEnded = (at: number, commitId: string, ignored = false, phase: Phase = "live"): Pass => ({
  at,
  phase,
  event: "participant_turn_ended",
  fact: { kind: "participant_commit", commitId, step: "conversation", ignored },
});

/** A pass whose driver message marks an output's first audio. */
const firstAudio = (at: number, outputId: string, phase: Phase = "live"): Pass => ({
  at,
  phase,
  firstOutput: outputId,
});

describe("the Run's turn timing", () => {
  it("times a live turn that counted from its end to the first audio of the reply that followed, with ids, its step and times only", () => {
    expect(
      timed(createTurnTimer(), [turnEnded(10_000, "item-1"), firstAudio(10_620, "resp-1")]),
    ).toEqual([
      {
        commitId: "item-1",
        outputId: "resp-1",
        step: "conversation",
        turnEndedAt: 10_000,
        firstOutputAt: 10_620,
        latencyMs: 620,
      },
    ]);
  });

  it("times nothing for the opening reply, which follows no turn", () => {
    expect(timed(createTurnTimer(), [firstAudio(1_000, "resp-opening")])).toEqual([]);
  });

  it("never times a commit the Run ignored, as leaked speech it does not allow", () => {
    expect(
      timed(createTurnTimer(), [turnEnded(5_000, "item-leak", true), firstAudio(5_400, "resp-2")]),
    ).toEqual([]);
  });

  it("times turns back to back from the latest, once: a later first audio with no turn since times nothing", () => {
    expect(
      timed(createTurnTimer(), [
        turnEnded(10_000, "item-1"),
        turnEnded(12_000, "item-2"),
        firstAudio(12_300, "resp-1"),
        firstAudio(14_000, "resp-2"),
      ]),
    ).toEqual([
      expect.objectContaining({ commitId: "item-2", outputId: "resp-1", latencyMs: 300 }),
    ]);
  });

  it("an ignored commit after a turn that counted leaves that turn waiting", () => {
    expect(
      timed(createTurnTimer(), [
        turnEnded(10_000, "item-1"),
        turnEnded(10_500, "item-leak", true),
        firstAudio(10_900, "resp-1"),
      ]),
    ).toEqual([
      expect.objectContaining({ commitId: "item-1", turnEndedAt: 10_000, latencyMs: 900 }),
    ]);
  });

  it("never times a closing's farewell: leaving live clears the turn waiting, and audio outside live times nothing", () => {
    expect(
      timed(createTurnTimer(), [
        turnEnded(10_000, "item-1"),
        // The agent's `finish`: the Run moves into its closing.
        { at: 10_200, phase: "closing", event: "tool_call" },
        firstAudio(10_900, "resp-farewell", "closing"),
      ]),
    ).toEqual([]);
    expect(
      timed(createTurnTimer(), [
        turnEnded(10_000, "item-1"),
        firstAudio(10_900, "resp-farewell", "closing"),
        firstAudio(11_000, "resp-late", "live"),
      ]),
    ).toEqual([]);
  });

  it("never counts a turn that ends once the Run is no longer live", () => {
    expect(
      timed(createTurnTimer(), [
        turnEnded(10_000, "item-1", false, "closing"),
        firstAudio(10_400, "resp-1", "live"),
      ]),
    ).toEqual([]);
  });

  it("only a commit filed at a participant turn's end counts", () => {
    expect(
      timed(createTurnTimer(), [
        {
          at: 10_000,
          event: "participant_text_final",
          fact: {
            kind: "participant_text",
            commitId: "item-1",
            step: "conversation",
            text: "<answer>",
            ignored: false,
          },
        },
        firstAudio(10_400, "resp-1"),
      ]),
    ).toEqual([]);
  });

  it("a timer made after a restart has no turn waiting: it times nothing across the restart", () => {
    const before = createTurnTimer();
    expect(timed(before, [turnEnded(10_000, "item-1")])).toEqual([]);
    expect(timed(createTurnTimer(), [firstAudio(10_400, "resp-1")])).toEqual([]);
  });

  it("never times a latency below 0, should a first audio be handled at an earlier time", () => {
    expect(
      timed(createTurnTimer(), [turnEnded(10_000, "item-1"), firstAudio(9_990, "resp-1")]),
    ).toEqual([
      expect.objectContaining({ turnEndedAt: 10_000, firstOutputAt: 9_990, latencyMs: 0 }),
    ]);
  });
});
