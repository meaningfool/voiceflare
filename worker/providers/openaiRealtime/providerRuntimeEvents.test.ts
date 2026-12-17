import { describe, expect, it } from "vitest";

import { compactRealtimeEventPayload } from "./providerRuntimeEvents.ts";

describe("Cloudflare sideband Runtime Events", () => {
  it("records reported response output tokens with the response identity", () => {
    const payload = compactRealtimeEventPayload({
      type: "response.done",
      response: { id: "resp_42", usage: { output_tokens: 87 } },
    });

    expect(payload).toMatchObject({ responseId: "resp_42", response: { outputTokens: 87 } });
    expect(JSON.stringify(payload)).not.toContain("input_tokens");
    // The payload's JSON, as the Run's log keeps it.
    expect(
      JSON.parse(
        JSON.stringify(
          compactRealtimeEventPayload({
            type: "response.done",
            response: { id: "resp_43", usage: { output_tokens: -1 } },
          }),
        ),
      ),
    ).not.toHaveProperty("response.outputTokens");
  });
  it("omits transcript and audio deltas from Runtime Event diagnostics", () => {
    expect(
      compactRealtimeEventPayload({
        type: "conversation.item.input_audio_transcription.delta",
        item_id: "item_participant_1",
        delta: "The hallway track",
      }),
    ).toEqual({
      providerEventType: "conversation.item.input_audio_transcription.delta",
      itemId: "item_participant_1",
    });

    expect(
      compactRealtimeEventPayload({
        type: "response.audio.delta",
        item_id: "item_agent_1",
        delta: "base64-audio-secret-sk-test",
      }),
    ).toEqual({
      providerEventType: "response.audio.delta",
      itemId: "item_agent_1",
    });
  });

  it("keeps compact provider session summaries inside Runtime Event payloads", () => {
    expect(
      compactRealtimeEventPayload({
        type: "session.updated",
        session: {
          model: "gpt-realtime-2",
          reasoning: {
            effort: "medium",
          },
          audio: {
            input: {
              noise_reduction: {
                type: "far_field",
              },
              turn_detection: {
                type: "server_vad",
                threshold: 0.65,
                create_response: true,
                interrupt_response: false,
              },
              transcription: { model: "gpt-4o-mini-transcribe", language: "fr", prompt: "hint" },
            },
            output: {
              voice: "marin",
            },
          },
        },
      }),
    ).toEqual({
      providerEventType: "session.updated",
      session: {
        model: "gpt-realtime-2",
        voice: "marin",
        reasoningEffort: "medium",
        inputNoiseReduction: {
          type: "far_field",
        },
        turnDetection: {
          type: "server_vad",
          threshold: 0.65,
          createResponse: true,
          interruptResponse: false,
        },
        transcription: { model: "gpt-4o-mini-transcribe", language: "fr" },
      },
    });
  });

  it("keeps where in the input audio OpenAI heard speech start and stop", () => {
    expect(
      compactRealtimeEventPayload({
        type: "input_audio_buffer.speech_started",
        event_id: "event_1",
        item_id: "item_1",
        audio_start_ms: 1_240,
      }),
    ).toEqual({
      providerEventType: "input_audio_buffer.speech_started",
      eventId: "event_1",
      itemId: "item_1",
      audioStartMs: 1_240,
    });
    expect(
      compactRealtimeEventPayload({
        type: "input_audio_buffer.speech_stopped",
        item_id: "item_1",
        audio_end_ms: 3_900,
      }),
    ).toEqual({
      providerEventType: "input_audio_buffer.speech_stopped",
      itemId: "item_1",
      audioEndMs: 3_900,
    });
  });

  it("redacts secret-looking values and omits HTTP-shaped request data", () => {
    const secret = `sk-${"fake-Key_0".repeat(4)}`;

    const payloadJson = JSON.stringify(
      compactRealtimeEventPayload({
        type: "error",
        request: {
          headers: {
            Authorization: `Bearer ${secret}`,
          },
        },
        error: {
          type: "server_error",
          code: "provider_failed",
          message: `OpenAI key ${secret} failed a task-based check in week_1`,
          stack: "stack trace",
        },
      }),
    );

    expect(payloadJson).toContain("OpenAI key sk-redacted failed a task-based check in week_1");
    expect(payloadJson).not.toContain(secret);
    expect(payloadJson).not.toContain("Authorization");
    expect(payloadJson).not.toContain("stack trace");
  });

  it("redacts a key that an error's message is cut in the middle of", () => {
    const before = "x".repeat(484);

    const payload = compactRealtimeEventPayload({
      type: "error",
      error: { message: `${before} sk-${"fake-Key_0".repeat(4)} was refused` },
    });

    expect(payload.error?.message).toBe(`${before} sk-redacted ...`);
  });
});
