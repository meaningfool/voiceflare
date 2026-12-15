import { describe, expect, it } from "vitest";
import type { RealtimeRaw } from "../../executions/realtime/messages.ts";
import { realtimeFirstAudio } from "./realtimeFirstAudio.ts";

// The messages a Realtime reply brings, in OpenAI's order: only the start of its audio marks
// its first audio, not its creation, which comes before any audio, nor its words or its end.
const reply: readonly RealtimeRaw[] = [
  { type: "response.created", response: { id: "resp-1", metadata: null } },
  { type: "response.output_item.added", response_id: "resp-1", item_id: "item-9" },
  { type: "response.output_audio_transcript.delta", response_id: "resp-1", delta: "<words>" },
  { type: "output_audio_buffer.started", response_id: "resp-1", event_id: "event_4" },
  { type: "response.output_audio_transcript.done", response_id: "resp-1", transcript: "<words>" },
  { type: "output_audio_buffer.stopped", response_id: "resp-1" },
  { type: "output_audio_buffer.cleared", response_id: "resp-1" },
];

describe("a Realtime reply's first audio, for the Run's turn timing", () => {
  it("is OpenAI's output_audio_buffer.started, named by its reply's response id, and no other message of the reply", () => {
    expect(reply.map(realtimeFirstAudio)).toEqual([null, null, null, "resp-1", null, null, null]);
  });

  it("is none of the call's own messages, nor the participant's", () => {
    const others: readonly RealtimeRaw[] = [
      { type: "call.connected", callId: "rtc_1" },
      { type: "call.lost" },
      { type: "side.error" },
      { type: "input_audio_buffer.committed", item_id: "item-1" },
    ];

    expect(others.map(realtimeFirstAudio)).toEqual([null, null, null, null]);
  });
});
