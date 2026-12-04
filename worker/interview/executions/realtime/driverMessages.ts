/**
 * The side driver's reading of OpenAI's server events: each event the side connection delivers
 * becomes the raw message Translate reads (`messages.ts`), or nothing when Translate has no use
 * for it. The usage OpenAI reports with a response's end and with a participant transcription is
 * read through package 7's decoders (`worker/providers/openaiRealtime/usage.ts`), naming the
 * models the Run's settings chose. The driver decides nothing (R9): it only reads.
 *
 * Every message keeps the id OpenAI gave its server event (`event_id`), or null when it gave none
 * readable, so a pass's record can name the event it handled (`docs/plans/runtime-diagnostics.md`).
 *
 * OpenAI adds fields to its events independently of EventPulse, so the reading is tolerant of
 * fields it does not need and refuses only an event whose needed fields are missing or wrong.
 *
 * Piece: executions/realtime
 * Implements: none
 * I/O: reads the OpenAI side connection's server events.
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */
import { Effect, Option, Schema } from "effect";
import {
  normalizeRealtimeUsage,
  normalizeTranscriptionUsage,
  type RealtimeUsageModels,
} from "../../../providers/openaiRealtime/usage.ts";
import type { RealtimeRaw, ServerMessage, TurnDetection } from "./messages.ts";

const text = Schema.String;
const id = Schema.NonEmptyString;

/**
 * OpenAI's id for the server event. An event without a readable one is still read, as package 7
 * reads a provider event id (`asOptionalIdentifier`): trimmed, and absent unless it is a non-blank
 * string.
 */
const eventId = Schema.optionalKey(
  Schema.Trim.check(Schema.isNonEmpty()).pipe(Schema.catchDecoding(() => Effect.succeedNone)),
);

/**
 * One of OpenAI's server events, with its id. Its other fields are ignored: the decode reads only
 * the fields it declares.
 */
const server = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.Struct({ ...fields, event_id: eventId });

const turnDetection = Schema.optional(
  Schema.NullOr(
    Schema.Struct({
      type: text,
      eagerness: Schema.optional(text),
      create_response: Schema.optional(Schema.Boolean),
      interrupt_response: Schema.optional(Schema.Boolean),
    }),
  ),
);

const serverEvent = Schema.Union([
  server({
    type: Schema.Literal("session.updated"),
    session: Schema.Struct({
      instructions: Schema.optional(text),
      audio: Schema.optional(
        Schema.Struct({ input: Schema.optional(Schema.Struct({ turn_detection: turnDetection })) }),
      ),
    }),
  }),
  server({
    type: Schema.Literal("input_audio_buffer.speech_started"),
    item_id: id,
  }),
  server({ type: Schema.Literal("input_audio_buffer.speech_stopped"), item_id: id }),
  server({ type: Schema.Literal("input_audio_buffer.committed"), item_id: id }),
  server({ type: Schema.Literal("input_audio_buffer.cleared") }),
  server({
    type: Schema.Literal("conversation.item.input_audio_transcription.completed"),
    item_id: id,
    content_index: Schema.optional(Schema.Int),
    transcript: text,
    usage: Schema.optional(Schema.Unknown),
  }),
  server({
    type: Schema.Literal("conversation.item.input_audio_transcription.failed"),
    item_id: id,
  }),
  server({
    type: Schema.Literal("response.created"),
    response: Schema.Struct({
      id,
      metadata: Schema.optional(
        Schema.NullOr(Schema.Struct({ runtime_operation_id: Schema.optional(id) })),
      ),
    }),
  }),
  server({
    type: Schema.Literal("response.function_call_arguments.done"),
    response_id: id,
    call_id: id,
    name: id,
    arguments: text,
  }),
  server({
    type: Schema.Literal("response.output_audio_transcript.delta"),
    response_id: id,
    delta: text,
  }),
  server({
    type: Schema.Literal("response.output_audio_transcript.done"),
    response_id: id,
    transcript: text,
  }),
  server({
    type: Schema.Literal("response.done"),
    response: Schema.Struct({
      id,
      status: Schema.Literals(["completed", "cancelled", "failed", "incomplete"]),
      usage: Schema.optional(Schema.Unknown),
    }),
  }),
  server({ type: Schema.Literal("output_audio_buffer.started"), response_id: id }),
  server({ type: Schema.Literal("output_audio_buffer.stopped"), response_id: id }),
  server({ type: Schema.Literal("output_audio_buffer.cleared"), response_id: Schema.optional(id) }),
  server({
    type: Schema.Literal("response.output_item.added"),
    response_id: id,
    item: Schema.Struct({ id }),
  }),
  server({
    type: Schema.Literal("conversation.item.truncated"),
    item_id: id,
    // Translate needs only the item: a truncation whose end it cannot read still cuts it.
    audio_end_ms: Schema.optionalKey(
      Schema.Finite.pipe(Schema.catchDecoding(() => Effect.succeedNone)),
    ),
  }),
  server({
    type: Schema.Literal("error"),
    error: Schema.Struct({
      event_id: Schema.optional(Schema.NullOr(id)),
      code: Schema.optional(text),
    }),
  }),
  server({ type: Schema.Literal("session.closed") }),
  server({ type: Schema.Literal("realtime.session.closed") }),
]);

type ServerEvent = typeof serverEvent.Type;

const decodeServerEvent = Schema.decodeUnknownOption(serverEvent);

/**
 * The side connection's reader for one Run: each server event, as package 7's decoder parsed it
 * (`parseRealtimeEvent`), read into Translate's raw message, naming the models the Run's settings
 * chose; none for a message Translate has no use for, which the driver skips.
 */
export function sideMessageReader(models: RealtimeUsageModels) {
  return (event: unknown): Option.Option<RealtimeRaw> =>
    Option.map(decodeServerEvent(event), (read) => ({
      ...toRaw(read, models),
      event_id: read.event_id ?? null,
    }));
}

/** The turn detection a session reports, OpenAI's defaults filled in; null when it has none. */
function turnDetectionOf(value: (typeof turnDetection)["Type"]): TurnDetection | null {
  return value === null || value === undefined
    ? null
    : {
        type: value.type,
        eagerness: value.eagerness ?? "auto",
        create_response: value.create_response ?? false,
        interrupt_response: value.interrupt_response ?? false,
      };
}

function toRaw(event: ServerEvent, models: RealtimeUsageModels): ServerMessage {
  switch (event.type) {
    case "session.updated": {
      const audio = {
        input: { turn_detection: turnDetectionOf(event.session.audio?.input?.turn_detection) },
      };

      return {
        type: "session.updated",
        session:
          event.session.instructions === undefined
            ? { audio }
            : { instructions: event.session.instructions, audio },
      };
    }

    case "input_audio_buffer.speech_started":
      return { type: event.type, item_id: event.item_id, event_id: event.event_id ?? null };
    case "input_audio_buffer.speech_stopped":
    case "input_audio_buffer.committed":
      return { type: event.type, item_id: event.item_id };
    case "input_audio_buffer.cleared":
      return { type: event.type };
    case "conversation.item.input_audio_transcription.completed":
      return {
        type: event.type,
        item_id: event.item_id,
        content_index: event.content_index ?? null,
        transcript: event.transcript,
        usage: normalizeTranscriptionUsage(event.usage, models),
      };
    case "conversation.item.input_audio_transcription.failed":
      return { type: event.type, item_id: event.item_id };
    case "response.created": {
      const operationId = event.response.metadata?.runtime_operation_id;

      return {
        type: event.type,
        response: {
          id: event.response.id,
          metadata: operationId === undefined ? null : { runtime_operation_id: operationId },
        },
      };
    }

    case "response.function_call_arguments.done":
      return {
        type: event.type,
        response_id: event.response_id,
        call_id: event.call_id,
        name: event.name,
        arguments: event.arguments,
      };
    case "response.output_audio_transcript.delta":
      return { type: event.type, response_id: event.response_id, delta: event.delta };
    case "response.output_audio_transcript.done":
      return { type: event.type, response_id: event.response_id, transcript: event.transcript };
    case "response.done":
      return {
        type: event.type,
        response: {
          id: event.response.id,
          status: event.response.status,
          usage: normalizeRealtimeUsage(event.response.usage, models),
        },
      };
    case "output_audio_buffer.started":
    case "output_audio_buffer.stopped":
      return { type: event.type, response_id: event.response_id };
    case "output_audio_buffer.cleared":
      return { type: event.type, response_id: event.response_id ?? null };
    case "response.output_item.added":
      return { type: event.type, response_id: event.response_id, item_id: event.item.id };
    case "conversation.item.truncated":
      return { type: event.type, item_id: event.item_id, audio_end_ms: event.audio_end_ms ?? null };
    case "error":
      return {
        type: "error",
        error: { event_id: event.error.event_id ?? null, code: event.error.code ?? "unknown" },
      };
    case "session.closed":
    case "realtime.session.closed":
      return { type: "session.closed" };
  }
}
