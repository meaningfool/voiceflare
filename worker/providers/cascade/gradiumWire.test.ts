/**
 * Gradium's speech-to-text and text-to-speech messages, read and written as their wires carry
 * them: each stream's setup, the audio, the words, the steps Cascade's turn rule reads, a flush's
 * answer, the spoken words' timestamps, the stream's end and an error.
 */
import { describe, expect, it } from "vitest";
import {
  gradiumAudio,
  gradiumRecognitionSetup,
  gradiumSynthesisSetup,
  gradiumTurnRule,
  readGradiumRecognitionMessage,
  readGradiumSynthesisMessage,
  wholeWordsEnd,
} from "./gradiumWire.ts";
import { gradiumSpeechInputRecommended } from "./settings.ts";

describe("Gradium's speech-to-text messages", () => {
  it("sets up a stream with 16 kHz PCM, the Run's language and the delay", () => {
    expect(
      gradiumRecognitionSetup({ ...gradiumSpeechInputRecommended, delayInFrames: 24 }, "fr"),
    ).toEqual({
      type: "setup",
      model_name: "default",
      input_format: "pcm_16000",
      json_config: { language: "fr", delay_in_frames: 24 },
    });
  });

  it("sends each frame of audio as base64", () => {
    expect(gradiumAudio(new Uint8Array([0, 1, 255, 128]))).toEqual({
      type: "audio",
      audio: btoa(String.fromCharCode(0, 1, 255, 128)),
    });
  });

  it("reads ready, words, steps, a flush's answer and the stream's end", () => {
    expect(
      readGradiumRecognitionMessage(JSON.stringify({ type: "ready", request_id: "r" })),
    ).toEqual({
      kind: "ready",
    });
    expect(
      readGradiumRecognitionMessage(
        JSON.stringify({ type: "text", text: "Hello", start_s: 0.5, stream_id: 0 }),
      ),
    ).toEqual({ kind: "text", text: "Hello" });
    expect(
      readGradiumRecognitionMessage(
        JSON.stringify({
          type: "step",
          vad: [
            { horizon_s: 0.5, inactivity_prob: 0.1 },
            { horizon_s: 2.0, inactivity_prob: 0.8 },
          ],
          step_idx: 4,
        }),
      ),
    ).toEqual({
      kind: "step",
      inactivity: new Map([
        [0.5, 0.1],
        [2, 0.8],
      ]),
    });
    // `vad`, the step's former name.
    expect(readGradiumRecognitionMessage(JSON.stringify({ type: "vad", vad: [] }))).toEqual({
      kind: "step",
      inactivity: new Map(),
    });
    expect(readGradiumRecognitionMessage(JSON.stringify({ type: "flushed", flush_id: 3 }))).toEqual(
      {
        kind: "flushed",
        flushId: 3,
      },
    );
    expect(readGradiumRecognitionMessage(JSON.stringify({ type: "end_of_stream" }))).toEqual({
      kind: "finished",
    });
  });

  it("names Gradium's error by its code, passes over the types it does not read and refuses a bad shape", () => {
    expect(
      readGradiumRecognitionMessage(
        JSON.stringify({ type: "error", message: "Bad key", code: 1008 }),
      ),
    ).toEqual({ kind: "error", code: "gradium_stt_error_1008" });
    expect(readGradiumRecognitionMessage(JSON.stringify({ type: "error", message: "?" }))).toEqual({
      kind: "error",
      code: "gradium_stt_error",
    });

    for (const ignored of [
      { type: "end_text", stop_s: 1.2 },
      { type: "log", level: "warning", message: "unused key" },
    ])
      expect(readGradiumRecognitionMessage(JSON.stringify(ignored))).toEqual({ kind: "ignored" });

    for (const unreadable of [
      "{",
      JSON.stringify({ text: "no type" }),
      JSON.stringify({ type: "text" }),
      JSON.stringify({ type: "flushed", flush_id: "1" }),
      JSON.stringify({ type: "step", vad: [{ horizon_s: 2, inactivity_prob: 1.5 }] }),
    ])
      expect(readGradiumRecognitionMessage(unreadable)).toEqual({
        kind: "error",
        code: "gradium_stt_message_unreadable",
      });
  });
});

describe("Cascade's turn rule on Gradium", () => {
  const inactivity = (probability: number, horizon = 2) => new Map([[horizon, probability]]);

  it("holds once the horizon's probability exceeds the threshold on enough steps in a row", () => {
    const rule = gradiumTurnRule({ turnHorizon: 2, turnThreshold: 0.5, turnSteps: 3 });

    expect([0.6, 0.7, 0.9, 0.95].map((probability) => rule.step(inactivity(probability)))).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });

  it("starts the count again at a step at or under the threshold, or without its horizon", () => {
    const rule = gradiumTurnRule({ turnHorizon: 2, turnThreshold: 0.5, turnSteps: 2 });

    expect(
      [
        inactivity(0.9),
        inactivity(0.5),
        inactivity(0.9),
        inactivity(0.9, 1),
        inactivity(0.9),
        inactivity(0.9),
      ].map((step) => rule.step(step)),
    ).toEqual([false, false, false, false, false, true]);
  });
});

describe("Gradium's text-to-speech messages", () => {
  it("sets up a stream with the voice's id in Gradium's catalog and 24 kHz PCM", () => {
    expect(
      gradiumSynthesisSetup({ provider: "gradium", model: "default", voice: "Everly" }),
    ).toEqual({
      type: "setup",
      model_name: "default",
      voice_id: "vjFyp2BcCyTlUmYb",
      output_format: "pcm_24000",
    });
    expect(
      gradiumSynthesisSetup({ provider: "gradium", model: "default", voice: "Manon" }),
    ).toEqual({
      type: "setup",
      model_name: "default",
      voice_id: "p1fSBpcmVWngBqVd",
      output_format: "pcm_24000",
    });
  });

  it("reads audio, the words Gradium spoke with when each starts and stops, and the end", () => {
    expect(
      readGradiumSynthesisMessage(
        JSON.stringify({
          type: "audio",
          audio: btoa("\u0001\u0002\u0003"),
          start_s: 0,
          stop_s: 0.04,
        }),
      ),
    ).toEqual({ kind: "audio", pcm: new Uint8Array([1, 2, 3]) });
    expect(
      readGradiumSynthesisMessage(
        JSON.stringify({ type: "text", text: " Hello, ", start_s: 0.2, stop_s: 0.6 }),
      ),
    ).toEqual({ kind: "spoken", word: { text: "Hello,", startMs: 200, endMs: 600 } });
    expect(
      readGradiumSynthesisMessage(
        JSON.stringify({ type: "text", text: " ", start_s: 0.6, stop_s: 0.7 }),
      ),
    ).toEqual({ kind: "spoken", word: null });
    expect(readGradiumSynthesisMessage(JSON.stringify({ type: "ready" }))).toEqual({
      kind: "ready",
    });
    expect(readGradiumSynthesisMessage(JSON.stringify({ type: "end_of_stream" }))).toEqual({
      kind: "finished",
    });
  });

  it("names Gradium's error by its code, passes over the types it does not read and refuses a bad shape", () => {
    expect(readGradiumSynthesisMessage(JSON.stringify({ type: "error", code: 1011 }))).toEqual({
      kind: "error",
      code: "gradium_tts_error_1011",
    });
    expect(readGradiumSynthesisMessage(JSON.stringify({ type: "log", message: "x" }))).toEqual({
      kind: "ignored",
    });

    for (const unreadable of [
      JSON.stringify({ type: "audio", audio: "not base64!" }),
      // Words without their timestamps cannot trim a cut reply.
      JSON.stringify({ type: "text", text: "Hello" }),
      JSON.stringify({ type: "text", text: "Hello", start_s: "0.2", stop_s: 0.6 }),
    ])
      expect(readGradiumSynthesisMessage(unreadable)).toEqual({
        kind: "error",
        code: "gradium_tts_message_unreadable",
      });
  });

  it("cuts the text received so far after its last space, so that only whole words are sent", () => {
    expect(wholeWordsEnd("Hello wor")).toBe(6);
    expect(wholeWordsEnd("Hello world ")).toBe(12);
    expect(wholeWordsEnd("Hello")).toBe(0);
    expect(wholeWordsEnd("")).toBe(0);
  });
});
