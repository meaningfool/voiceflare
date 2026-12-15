import { describe, expect, it } from "vitest";
import type { GeminiLiveRaw } from "../../executions/geminiLive/messages.ts";
import { geminiLiveFirstAudio } from "./geminiLiveFirstAudio.ts";

// The messages Gemini Live's driver delivers for a model turn, in its order: only the turn's
// first audio frame marks its first audio, not the turn's start, which comes before any audio,
// nor its words or its end.
const modelTurn = (turn: number): readonly GeminiLiveRaw[] => [
  { type: "model.turn", turn },
  { type: "model.transcript", turn, text: "<words>", audioMs: 0 },
  { type: "model.audio", turn, startsAt: 12_000 },
  { type: "model.transcript", turn, text: " <more>", audioMs: 480 },
  {
    type: "model.turn_complete",
    turn,
    audioMs: 960,
    playbackEndsAt: 12_960,
    usage: { status: "invalid" },
    outputTokens: null,
  },
];

describe("a Gemini Live reply's first audio, for the Run's turn timing", () => {
  it("is the driver's model.audio, named by its model turn, and no other message of the turn", () => {
    expect(modelTurn(2).map(geminiLiveFirstAudio)).toEqual([null, null, "turn:2", null, null]);
  });

  it("names each model turn apart", () => {
    expect(
      [...modelTurn(1), ...modelTurn(3)].flatMap((raw) => geminiLiveFirstAudio(raw) ?? []),
    ).toEqual(["turn:1", "turn:3"]);
  });

  it("is none of the participant's or the session's messages, nor a turn's cut", () => {
    const others: readonly GeminiLiveRaw[] = [
      { type: "session.ready", sessionId: "session-1" },
      { type: "input.started" },
      { type: "input.ended" },
      { type: "input.transcript", text: "<answer>" },
      { type: "model.interrupted", turn: 2, at: 12_400 },
    ];

    expect(others.map(geminiLiveFirstAudio)).toEqual([null, null, null, null, null]);
  });
});
