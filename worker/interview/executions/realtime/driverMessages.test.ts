import assert from "node:assert/strict";
import { Option } from "effect";
import { test } from "vitest";
import { sideMessageReader } from "./driverMessages.ts";

const read = sideMessageReader({
  speechToSpeech: "<speech model>",
  speechToText: "<transcription model>",
});

test("D15 · Realtime · the side driver keeps the id OpenAI gives each server event it reads, and null for one it cannot read", () => {
  const done = {
    type: "response.done",
    response: { id: "resp-1", status: "completed" },
  };

  const ids = [
    { ...done, event_id: "evt-9" },
    { ...done, event_id: " evt-9 " },
    done,
    { ...done, event_id: 7 },
    { type: "output_audio_buffer.started", response_id: "resp-1", event_id: "evt-10" },
    { type: "input_audio_buffer.cleared", event_id: "evt-11" },
  ].map((event) => {
    const raw = read(event);

    return Option.isSome(raw) && "event_id" in raw.value ? raw.value.event_id : "unread";
  });

  assert.deepEqual(ids, ["evt-9", "evt-9", null, null, "evt-10", "evt-11"]);
});

test("D22 · Realtime · the side driver reads a speech start's event id, so Translate can tell a start that arrives again, and still delivers a start whose id it cannot read", () => {
  const start = {
    type: "input_audio_buffer.speech_started",
    item_id: "item-1",
  };

  const outcomes = [
    { ...start, event_id: "evt-1" },
    { ...start, event_id: " evt-1 " },
    start,
    { ...start, event_id: 42 },
    { ...start, event_id: " " },
    { type: "input_audio_buffer.speech_started", event_id: "evt-1" },
  ].map((event) => {
    const raw = read(event);

    return Option.getOrNull(raw);
  });

  const delivered = {
    type: "input_audio_buffer.speech_started",
    item_id: "item-1",
  };

  // As package 7 reads a provider event id (`asOptionalIdentifier`): trimmed, and absent unless
  // it is a non-blank string. A start without its item is not one Translate can read.
  assert.deepEqual(outcomes, [
    { ...delivered, event_id: "evt-1" },
    { ...delivered, event_id: "evt-1" },
    { ...delivered, event_id: null },
    { ...delivered, event_id: null },
    { ...delivered, event_id: null },
    null,
  ]);
});
