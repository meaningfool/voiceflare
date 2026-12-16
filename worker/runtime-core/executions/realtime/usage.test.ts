import { expect, test } from "vitest";
import {
  normalizeRealtimeUsage,
  normalizeTranscriptionUsage,
} from "../../../providers/openaiRealtime/usage.ts";
import { sealUsage } from "../../record/usage.ts";
import { claim, repeated, type Claims } from "../../run/claims.testing.ts";
import {
  feed,
  goLive,
  label,
  onSteps,
  recorded,
  releaseCommands,
} from "../../run/realtime.testing.ts";
import type { RealtimeRaw } from "./messages.ts";

const models = {
  speechToSpeech: "<speech model>",
  speechToText: "<transcription model>",
};

/** OpenAI's usage of one response. */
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

/** OpenAI's usage of one participant transcription. */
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
      response: Readonly<{
        id: string;
        metadata?: Readonly<{ runtime_operation_id: string }>;
      }>;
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
 * OpenAI's usage decoders.
 */
function delivered(event: OpenAiEvent): RealtimeRaw {
  switch (event.type) {
    case "response.created":
      return {
        type: "response.created",
        response: {
          id: event.response.id,
          metadata: event.response.metadata ?? null,
        },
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

/** Claims what the Run sent since the last claims, commands and writes, and returns it. */
function sent(claims: Claims) {
  return { commands: claims.commands(), writes: claims.writes() };
}

/**
 * A Run goes live and OpenAI's events are delivered to it. Returns what the Run sent as it went
 * live and as the events came, for the test to compare with `liveWithSent`.
 */
function liveWith(events: readonly OpenAiEvent[]) {
  const sim = onSteps();
  const claims = claim(sim, label);
  goLive(sim);
  const live = sent(claims);
  feed(sim, events.map(delivered));

  return { sim, claims, sent: { live, fed: sent(claims) } };
}

/**
 * What `liveWith` sends: the call and the opening asked for as the Run goes live. OpenAI starts
 * the replies in the events on its own, so nothing more goes out; each pass that changed the
 * Lifecycle or the Record writes, as `writes`.
 */
function liveWithSent(writes: readonly string[]) {
  return {
    live: {
      commands: ["call create", "respond reply-1.3"],
      writes: ["start", "execution_connected", "browser_audio_ready"],
    },
    fed: { commands: [], writes },
  };
}

/** What the Run sent, and the usage the Record keeps, for the same events delivered live. */
function recordedUsage(events: readonly OpenAiEvent[]) {
  const live = liveWith(events);

  return { sent: live.sent, usage: sealUsage(live.sim.stored().record.usage) };
}

const answered: readonly OpenAiEvent[] = [
  {
    type: "response.created",
    response: { id: "resp-1", metadata: { runtime_operation_id: "reply-1" } },
  },
  {
    type: "response.done",
    response: {
      id: "resp-1",
      status: "completed",
      output: [],
      usage: responseUsage,
    },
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
    response: {
      id: "resp-2",
      status: "completed",
      output: [],
      usage: responseUsage,
    },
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

/** The usage `answered` reports: both responses' and the answer's transcription's, summed. */
const answeredObservations = [
  ["speech_to_speech", "<speech model>", "cached_input_audio", 8],
  ["speech_to_speech", "<speech model>", "cached_input_text", 6],
  ["speech_to_speech", "<speech model>", "output_audio", 6],
  ["speech_to_speech", "<speech model>", "output_text", 4],
  ["speech_to_speech", "<speech model>", "uncached_input_audio", 12],
  ["speech_to_speech", "<speech model>", "uncached_input_text", 14],
  ["speech_to_text", "<transcription model>", "input_audio", 5],
  ["speech_to_text", "<transcription model>", "output_text", 2],
].map(([componentRole, model, measure, quantity]) => ({
  componentRole,
  provider: "openai",
  model,
  measure,
  unit: "token",
  quantity,
}));

test("D29 · Realtime · each response and each participant transcription reports its usage, summed by component, model and measure", () => {
  expect(recordedUsage(answered)).toStrictEqual({
    sent: liveWithSent(answeredWrites),
    usage: { completeness: "complete", observations: answeredObservations },
  });
});

test("D29 · Realtime · a failed transcription, a usage OpenAI's decoder refuses and a reply that never ended each add no usage and leave the usage incomplete", () => {
  const cases: readonly Readonly<{
    added: readonly OpenAiEvent[];
    writes: readonly string[];
  }>[] = [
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
          response: {
            id: "resp-3",
            status: "completed",
            output: [],
            usage: { total_tokens: 1 },
          },
        },
      ],
      writes: [...repeated("usage_reported", 2), "output_ended"],
    },
    {
      added: [{ type: "response.created", response: { id: "resp-4" } }],
      writes: ["usage_reported"],
    },
  ];

  const usage = cases.map(({ added }) => recordedUsage([...answered, ...added]));

  expect(usage).toStrictEqual(
    cases.map(({ writes }) => ({
      sent: liveWithSent([...answeredWrites, ...writes]),
      usage: { completeness: "incomplete", observations: answeredObservations },
    })),
  );
});

test("D29 · Realtime · a session that closes while live, or a restart, may leave usage unreported: the usage is incomplete", () => {
  const { sim: closed, claims: closedClaims, sent: closedSent } = liveWith(answered);
  expect(closedSent).toStrictEqual(liveWithSent(answeredWrites));
  feed(closed, recorded.sessionClosed());
  expect(closedClaims.commands()).toEqual(releaseCommands);
  // The close reports first that what was still unreported is unknown.
  expect(closedClaims.writes()).toEqual(["usage_reported", "connection_lost"]);
  const { sim: restarted, claims: restartedClaims, sent: restartedSent } = liveWith(answered);
  expect(restartedSent).toStrictEqual(liveWithSent(answeredWrites));
  restarted.restart();
  expect(restartedClaims.commands()).toEqual(releaseCommands);
  expect(restartedClaims.writes()).toEqual(["restart"]);

  expect(
    [closed, restarted].map((sim) => sealUsage(sim.stored().record.usage).completeness),
  ).toStrictEqual(["incomplete", "incomplete"]);
});

test("D29 · Realtime · each reply's end gives its output OpenAI's output tokens of it, text and audio together, and none when the decoder refuses OpenAI's account", () => {
  const refused: readonly OpenAiEvent[] = [
    { type: "response.created", response: { id: "resp-3" } },
    {
      type: "response.done",
      response: {
        id: "resp-3",
        status: "completed",
        output: [],
        usage: { total_tokens: 1 },
      },
    },
  ];

  const { sim, sent: arranged } = liveWith([...answered, ...refused]);
  expect(arranged).toStrictEqual(
    liveWithSent([...answeredWrites, ...repeated("usage_reported", 2), "output_ended"]),
  );

  // The reply the Run asked for keeps its own output id; OpenAI's own replies are their responses.
  expect(
    sim.stored().record.replies.map(({ outputId, outputTokens }) => [outputId, outputTokens]),
  ).toStrictEqual([
    ["reply-1", 5],
    ["resp-2", 5],
    ["resp-3", null],
  ]);
});
