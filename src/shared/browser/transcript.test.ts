import { describe, expect, it } from "vitest";

import { getInterviewTiming, getOrderedTranscriptTurns, type Transcript } from "./transcript";

describe("Transcript review helpers", () => {
  it("orders Transcript turns with the turn number and the caller's role labels", () => {
    const transcript: Transcript = {
      turns: [
        {
          role: "conversationAgent",
          text: "What stood out to you most about the event?",
        },
        {
          role: "participant",
          text: "The practical examples.",
        },
        {
          role: "conversationAgent",
          text: "What made those examples useful?",
        },
      ],
    };

    const turns = getOrderedTranscriptTurns(transcript, {
      participant: "Speaker",
      conversationAgent: "Agent",
    });

    expect(turns).toEqual([
      {
        role: "conversationAgent",
        text: "What stood out to you most about the event?",
        turnNumber: 1,
        roleLabel: "Agent",
      },
      {
        role: "participant",
        text: "The practical examples.",
        turnNumber: 2,
        roleLabel: "Speaker",
      },
      {
        role: "conversationAgent",
        text: "What made those examples useful?",
        turnNumber: 3,
        roleLabel: "Agent",
      },
    ]);
  });

  it("formats timing context for comparing ended Interviews", () => {
    const timing = getInterviewTiming({
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_273_000,
    });

    expect(timing.durationLabel).toBe("4m 33s");
    expect(timing.statusLabel).toBe("Ended");
  });

  it("keeps each turn's step and flags in order", () => {
    const turns = getOrderedTranscriptTurns(
      {
        turns: [
          { role: "conversationAgent", text: "Tell me", step: "conversation", cut: true },
          { role: "participant", text: "Leaked", step: "conversation", ignored: true },
        ],
      },
      { participant: "Speaker", conversationAgent: "Agent" },
    );

    expect(turns).toEqual([
      {
        role: "conversationAgent",
        text: "Tell me",
        step: "conversation",
        cut: true,
        turnNumber: 1,
        roleLabel: "Agent",
      },
      {
        role: "participant",
        text: "Leaked",
        step: "conversation",
        ignored: true,
        turnNumber: 2,
        roleLabel: "Speaker",
      },
    ]);
  });

  it("labels a Run its participant left as disconnected, and a failed one as failed", () => {
    const ended = { startedAt: 1_700_000_000_000, endedAt: 1_700_000_030_000 };

    expect(
      getInterviewTiming({ ...ended, outcome: "ended", endReason: "participant_disconnected" })
        .statusLabel,
    ).toBe("Disconnected");
    expect(
      getInterviewTiming({ ...ended, outcome: "failed", endReason: "runtime_failed" }).statusLabel,
    ).toBe("Failed");
  });

  it("labels in-progress Transcripts without requiring an end timestamp", () => {
    const interview = {
      startedAt: 1_700_000_000_000,
    };

    const timing = getInterviewTiming(interview);

    expect(timing.endedLabel).toBe("In progress");
    expect(timing.durationLabel).toBe("In progress");
    expect(timing.statusLabel).toBe("In Progress");
  });
});
