import { Option } from "effect";
import { expect, test } from "vitest";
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
    {
      type: "output_audio_buffer.started",
      response_id: "resp-1",
      event_id: "evt-10",
    },
    { type: "input_audio_buffer.cleared", event_id: "evt-11" },
  ].map((event) => {
    const raw = read(event);

    return Option.isSome(raw) && "event_id" in raw.value ? raw.value.event_id : "unread";
  });

  expect(ids).toStrictEqual(["evt-9", "evt-9", null, null, "evt-10", "evt-11"]);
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

  // As the provider's event readers read an event id (`asOptionalIdentifier`): trimmed, and absent unless
  // it is a non-blank string. A start without its item is not one Translate can read.
  expect(outcomes).toStrictEqual([
    { ...delivered, event_id: "evt-1" },
    { ...delivered, event_id: "evt-1" },
    { ...delivered, event_id: null },
    { ...delivered, event_id: null },
    { ...delivered, event_id: null },
    null,
  ]);
});

test("#10 · X3 · Realtime · the side driver reads OpenAI's truncation of a reply's item and the items it adds to a response, so Translate can name the output OpenAI cut", () => {
  const outcomes = [
    // As voice run 47372052765 observed them.
    {
      type: "conversation.item.truncated",
      event_id: "evt-1",
      item_id: "item-1",
      content_index: 0,
      audio_end_ms: 4340,
    },
    // The end of what played is not needed to cut the output: one it cannot read is none.
    { type: "conversation.item.truncated", item_id: "item-1" },
    {
      type: "conversation.item.truncated",
      item_id: "item-1",
      audio_end_ms: "4340",
    },
    {
      type: "response.output_item.added",
      event_id: "evt-2",
      response_id: "resp-1",
      output_index: 0,
      item: {
        id: "item-1",
        type: "message",
        role: "assistant",
        status: "in_progress",
      },
    },
    {
      type: "output_audio_buffer.cleared",
      event_id: "evt-3",
      response_id: "resp-1",
    },
    {
      type: "output_audio_buffer.cleared",
      event_id: "evt-4",
      response_id: null,
    },
    { type: "output_audio_buffer.cleared", event_id: "evt-5" },
    // Without the item, neither names the output it belongs to.
    { type: "conversation.item.truncated", audio_end_ms: 4340 },
    {
      type: "response.output_item.added",
      response_id: "resp-1",
      item: { type: "message" },
    },
  ].map((event) => Option.getOrNull(read(event)));

  expect(outcomes).toStrictEqual([
    {
      type: "conversation.item.truncated",
      item_id: "item-1",
      audio_end_ms: 4340,
      event_id: "evt-1",
    },
    {
      type: "conversation.item.truncated",
      item_id: "item-1",
      audio_end_ms: null,
      event_id: null,
    },
    {
      type: "conversation.item.truncated",
      item_id: "item-1",
      audio_end_ms: null,
      event_id: null,
    },
    {
      type: "response.output_item.added",
      response_id: "resp-1",
      item_id: "item-1",
      event_id: "evt-2",
    },
    {
      type: "output_audio_buffer.cleared",
      response_id: "resp-1",
      event_id: "evt-3",
    },
    {
      type: "output_audio_buffer.cleared",
      response_id: null,
      event_id: "evt-4",
    },
    {
      type: "output_audio_buffer.cleared",
      response_id: null,
      event_id: "evt-5",
    },
    null,
    null,
  ]);
});
