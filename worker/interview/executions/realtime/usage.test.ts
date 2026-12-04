import assert from "node:assert/strict";
import { test } from "vitest";
import { normalizeProviderRuntimeObservation } from "../../../providers/openaiRealtime/providerEvents.ts";
import {
  normalizeRealtimeUsage,
  normalizeTranscriptionUsage,
} from "../../../providers/openaiRealtime/usage.ts";
import {
  applyRuntimeUsageEvidence,
  createRuntimeUsageAccounting,
  sealRuntimeUsage,
  type ConversationUsageEvidence,
} from "../../../runtime/runtimeUsage.ts";
import { questionsDesign } from "../../designs/questions/design.ts";
import { sealUsage } from "../../record/usage.ts";
import { sample } from "../../designs/api/inputSamples.testing.ts";
import { claim, repeated } from "../../run/claims.testing.ts";
import {
  feed,
  goLive,
  label,
  onRealtime,
  recorded,
  releaseCommands,
} from "../../run/realtime.testing.ts";
import type { RealtimeRaw } from "./messages.ts";

const models = { speechToSpeech: "<speech model>", speechToText: "<transcription model>" };

/** OpenAI's usage of one response, as package 7's usage tests write it. */
const responseUsage = {
  total_tokens: 25,
  input_tokens: 20,
  output_tokens: 5,
  input_token_details: {
    text_tokens: 10,
    audio_tokens: 10,
    image_tokens: 0,
    cached_tokens: 7,
    cached_tokens_details: { text_tokens: 3, audio_tokens: 4, image_tokens: 0 },
  },
  output_token_details: { text_tokens: 2, audio_tokens: 3 },
};

/** OpenAI's usage of one participant transcription, as package 7's usage tests write it. */
const transcriptionUsage = {
  type: "tokens",
  total_tokens: 7,
  input_tokens: 5,
  output_tokens: 2,
  input_token_details: { audio_tokens: 5, text_tokens: 0 },
};

/** The OpenAI server events these tests send, in the shapes OpenAI sends them. */
type OpenAiEvent =
  | Readonly<{
      type: "response.created";
      response: Readonly<{ id: string; metadata?: Readonly<{ runtime_operation_id: string }> }>;
    }>
  | Readonly<{
      type: "response.done";
      response: Readonly<{
        id: string;
        status: "completed";
        output: readonly [];
        usage: object;
      }>;
    }>
  | Readonly<{
      type: "input_audio_buffer.speech_started" | "input_audio_buffer.committed";
      item_id: string;
    }>
  | Readonly<{
      type: "conversation.item.input_audio_transcription.completed";
      item_id: string;
      content_index: number;
      transcript: string;
      usage: object;
    }>
  | Readonly<{
      type: "conversation.item.input_audio_transcription.failed";
      item_id: string;
      error: Readonly<{ code: string }>;
    }>;

/**
 * What the side driver delivers for an OpenAI server event: its fields, with its usage read by
 * package 7's decoders.
 */
function delivered(event: OpenAiEvent): RealtimeRaw {
  switch (event.type) {
    case "response.created":
      return {
        type: "response.created",
        response: { id: event.response.id, metadata: event.response.metadata ?? null },
      };
    case "response.done":
      return {
        type: "response.done",
        response: {
          id: event.response.id,
          status: event.response.status,
          usage: normalizeRealtimeUsage(event.response.usage, models),
        },
      };
    case "input_audio_buffer.speech_started":
      return { type: event.type, item_id: event.item_id, event_id: null };
    case "input_audio_buffer.committed":
      return { type: event.type, item_id: event.item_id };
    case "conversation.item.input_audio_transcription.completed":
      return {
        type: event.type,
        item_id: event.item_id,
        content_index: event.content_index,
        transcript: event.transcript,
        usage: normalizeTranscriptionUsage(event.usage, models),
      };
    case "conversation.item.input_audio_transcription.failed":
      return { type: event.type, item_id: event.item_id };
  }
}

/** The usage of the same OpenAI events, through package 7's provider events and accounting. */
function package7Usage(events: readonly OpenAiEvent[]) {
  const evidence = events.flatMap((event, index): ConversationUsageEvidence[] => {
    const observation = normalizeProviderRuntimeObservation(
      JSON.stringify(event),
      index + 1,
      false,
      0,
      models,
    );

    return observation !== null && "usage" in observation ? [...(observation.usage ?? [])] : [];
  });

  return sealRuntimeUsage(applyRuntimeUsageEvidence(createRuntimeUsageAccounting(), evidence));
}

/**
 * A Run goes live and OpenAI's events are delivered to it. OpenAI starts the replies in them on
 * its own, so nothing more goes out; each pass that changed the Lifecycle or the Record writes.
 */
function liveWith(events: readonly OpenAiEvent[], writes: readonly string[]) {
  const sim = onRealtime(questionsDesign, sample("questions-interview-input/v1"));
  const claims = claim(sim, label);
  goLive(sim);
  claims.commands(["call create", "respond reply-1.3"]);
  claims.writes(["start", "execution_connected", "browser_audio_ready"]);
  feed(sim, events.map(delivered));
  claims.commands([]);
  claims.writes(writes);

  return { sim, claims };
}

/** The usage the Record keeps for the same events, delivered to a live Run. */
function recordedUsage(events: readonly OpenAiEvent[], writes: readonly string[]) {
  return sealUsage(liveWith(events, writes).sim.stored().record.usage);
}

const answered: readonly OpenAiEvent[] = [
  {
    type: "response.created",
    response: { id: "resp-1", metadata: { runtime_operation_id: "reply-1" } },
  },
  {
    type: "response.done",
    response: { id: "resp-1", status: "completed", output: [], usage: responseUsage },
  },
  { type: "input_audio_buffer.speech_started", item_id: "item-1" },
  { type: "input_audio_buffer.committed", item_id: "item-1" },
  {
    type: "conversation.item.input_audio_transcription.completed",
    item_id: "item-1",
    content_index: 0,
    transcript: "<answer>",
    usage: transcriptionUsage,
  },
  { type: "response.created", response: { id: "resp-2" } },
  {
    type: "response.done",
    response: { id: "resp-2", status: "completed", output: [], usage: responseUsage },
  },
];

/**
 * The writes `answered` makes: each response and the answer's item report their usage when they
 * start and when they settle, beside each reply's end and the answer's turn and text.
 */
const answeredWrites = [
  ...repeated("usage_reported", 2),
  "output_ended",
  "participant_started_speaking",
  "usage_reported",
  "participant_turn_ended",
  "usage_reported",
  "participant_text_final",
  ...repeated("usage_reported", 2),
  "output_ended",
];

test("D29 · Realtime · each response and each participant transcription reports its usage, and for the same OpenAI events the usage equals package 7's", () => {
  const usage = recordedUsage(answered, answeredWrites);

  assert.deepEqual(usage, package7Usage(answered));
  assert.equal(usage.completeness, "complete");
  assert.deepEqual(
    usage.observations.map(({ componentRole, measure, quantity }) => [
      componentRole,
      measure,
      quantity,
    ]),
    [
      ["speech_to_speech", "cached_input_audio", 8],
      ["speech_to_speech", "cached_input_text", 6],
      ["speech_to_speech", "output_audio", 6],
      ["speech_to_speech", "output_text", 4],
      ["speech_to_speech", "uncached_input_audio", 12],
      ["speech_to_speech", "uncached_input_text", 14],
      ["speech_to_text", "input_audio", 5],
      ["speech_to_text", "output_text", 2],
    ],
  );
});

test("D29 · Realtime · a failed transcription, a usage OpenAI's decoder refuses and a reply that never ended each leave the usage incomplete, as package 7's", () => {
  const cases: readonly Readonly<{ added: readonly OpenAiEvent[]; writes: readonly string[] }>[] = [
    {
      added: [
        { type: "input_audio_buffer.committed", item_id: "item-2" },
        {
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "item-2",
          error: { code: "x" },
        },
      ],
      writes: [
        "usage_reported",
        "participant_turn_ended",
        "usage_reported",
        "participant_text_final",
      ],
    },
    {
      added: [
        { type: "response.created", response: { id: "resp-3" } },
        {
          type: "response.done",
          response: { id: "resp-3", status: "completed", output: [], usage: { total_tokens: 1 } },
        },
      ],
      writes: [...repeated("usage_reported", 2), "output_ended"],
    },
    {
      added: [{ type: "response.created", response: { id: "resp-4" } }],
      writes: ["usage_reported"],
    },
  ];

  const events = cases.map(({ added }) => [...answered, ...added]);

  const usage = cases.map(({ added, writes }) =>
    recordedUsage([...answered, ...added], [...answeredWrites, ...writes]),
  );

  assert.deepEqual(usage, events.map(package7Usage));
  assert.deepEqual(
    usage.map(({ completeness }) => completeness),
    ["incomplete", "incomplete", "incomplete"],
  );
});

test("D29 · Realtime · a session that closes while live, or a restart, may leave usage unreported: the usage is incomplete", () => {
  const { sim: closed, claims: closedClaims } = liveWith(answered, answeredWrites);
  feed(closed, recorded.sessionClosed());
  closedClaims.commands(releaseCommands);
  // The close reports first that what was still unreported is unknown.
  closedClaims.writes(["usage_reported", "connection_lost"]);
  const { sim: restarted, claims: restartedClaims } = liveWith(answered, answeredWrites);
  restarted.restart();
  restartedClaims.commands(releaseCommands);
  restartedClaims.writes(["restart"]);

  assert.deepEqual(
    [closed, restarted].map((sim) => sealUsage(sim.stored().record.usage).completeness),
    ["incomplete", "incomplete"],
  );
});

test("D29 · Realtime · each reply's end gives its output OpenAI's output tokens of it, text and audio together, and none when the decoder refuses OpenAI's account", () => {
  const refused: readonly OpenAiEvent[] = [
    { type: "response.created", response: { id: "resp-3" } },
    {
      type: "response.done",
      response: { id: "resp-3", status: "completed", output: [], usage: { total_tokens: 1 } },
    },
  ];

  const { sim } = liveWith(
    [...answered, ...refused],
    [...answeredWrites, ...repeated("usage_reported", 2), "output_ended"],
  );

  // The reply the Run asked for keeps its own output id; OpenAI's own replies are their responses.
  assert.deepEqual(
    sim.stored().record.replies.map(({ outputId, outputTokens }) => [outputId, outputTokens]),
    [
      ["reply-1", 5],
      ["resp-2", 5],
      ["resp-3", null],
    ],
  );
});
