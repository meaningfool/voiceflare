/**
 * Test support: fakes of Realtime's drivers. The real ones create and hang up the OpenAI call and hold its side
 * connection, send each command as its provider operation and deliver what comes back to the
 * inbox as raw messages; turn detection is OpenAI's. They decide nothing and never sequence
 * (R9). These fakes build the message sequences package 7's side connection delivers,
 * in the shapes its receipts and provider events read (`worker/providers/openaiRealtime/
 * receipts.ts`, `providerEvents.ts`), which tests feed to the inbox.
 *
 * Piece: executions/realtime (test support)
 * Implements: none
 * I/O: the real drivers own the OpenAI call, its hang-up and its side connection; these fakes
 * only build the messages those drivers deliver.
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */
import type { UsageReading } from "../contract/usage.ts";
import type { HangupStatus, RealtimeRaw, ResponseStatus, SessionUpdate } from "./messages.ts";

/** OpenAI's account of an operation, read by package 7's decoder: none used, by default. */
export const noUsage: UsageReading = { status: "valid", observations: [] };

/** The call driver: the call exists and its side connection is open. */
export function connected(callId: string): readonly RealtimeRaw[] {
  return [{ type: "call.connected", callId }];
}

export function hungUp(status: HangupStatus = "ok", timedOut = false): readonly RealtimeRaw[] {
  return [{ type: "call.hung_up", status, timedOut }];
}

/** OpenAI's acknowledgement of a session update: the session as it now is. */
export function sessionUpdated(update: SessionUpdate): readonly RealtimeRaw[] {
  const { instructions, audio } = update.session;

  return [
    {
      type: "session.updated",
      session: instructions === undefined ? { audio } : { instructions, audio },
    },
  ];
}

/** A reply OpenAI created: tagged with the procedure that asked, or untagged when it started it. */
export function responseCreated(
  responseId: string,
  operationId: string | null,
): readonly RealtimeRaw[] {
  return [
    {
      type: "response.created",
      response: {
        id: responseId,
        metadata: operationId === null ? null : { runtime_operation_id: operationId },
      },
    },
  ];
}

/** A reply's words as its transcript streams, and its audio starting at the browser. */
export function speaking(responseId: string, words: readonly string[]): readonly RealtimeRaw[] {
  return [
    ...words.map((delta): RealtimeRaw => ({
      type: "response.output_audio_transcript.delta",
      response_id: responseId,
      delta,
    })),
    { type: "output_audio_buffer.started", response_id: responseId },
  ];
}

/** A reply's transcript complete and its end. */
export function responseDone(
  responseId: string,
  transcript: string | null,
  status: ResponseStatus = "completed",
  usage: UsageReading = noUsage,
): readonly RealtimeRaw[] {
  return [
    ...(transcript === null
      ? []
      : [
          {
            type: "response.output_audio_transcript.done",
            response_id: responseId,
            transcript,
          } as const,
        ]),
    { type: "response.done", response: { id: responseId, status, usage } },
  ];
}

export function functionCall(
  responseId: string,
  callId: string,
  name: string,
): readonly RealtimeRaw[] {
  return [
    {
      type: "response.function_call_arguments.done",
      response_id: responseId,
      call_id: callId,
      name,
      arguments: "{}",
    },
  ];
}

/** The reply's audio has played to its end at the browser. */
export function played(responseId: string): readonly RealtimeRaw[] {
  return [{ type: "output_audio_buffer.stopped", response_id: responseId }];
}

export function cleared(responseId: string | null): readonly RealtimeRaw[] {
  return [{ type: "output_audio_buffer.cleared", response_id: responseId }];
}

/** The participant starts speaking: OpenAI's turn detection admits an input item. */
export function speechStarted(
  itemId: string,
  eventId: string | null = null,
): readonly RealtimeRaw[] {
  return [{ type: "input_audio_buffer.speech_started", item_id: itemId, event_id: eventId }];
}

/** The participant stops speaking and OpenAI commits the item; its transcript comes later. */
export function turnCommitted(itemId: string): readonly RealtimeRaw[] {
  return [
    { type: "input_audio_buffer.speech_stopped", item_id: itemId },
    { type: "input_audio_buffer.committed", item_id: itemId },
  ];
}

export function committed(itemId: string): readonly RealtimeRaw[] {
  return [{ type: "input_audio_buffer.committed", item_id: itemId }];
}

export function transcribed(
  itemId: string,
  transcript: string,
  usage: UsageReading = noUsage,
): readonly RealtimeRaw[] {
  return [
    {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: 0,
      transcript,
      usage,
    },
  ];
}

export function transcriptionFailed(itemId: string): readonly RealtimeRaw[] {
  return [{ type: "conversation.item.input_audio_transcription.failed", item_id: itemId }];
}

export function inputCleared(): readonly RealtimeRaw[] {
  return [{ type: "input_audio_buffer.cleared" }];
}

/** OpenAI refused a command, naming its event id. */
export function providerError(eventId: string, code: string): readonly RealtimeRaw[] {
  return [{ type: "error", error: { event_id: eventId, code } }];
}

export function sessionClosed(): readonly RealtimeRaw[] {
  return [{ type: "session.closed" }];
}

/** The side connection ended for good. */
export function sideLost(): readonly RealtimeRaw[] {
  return [{ type: "call.lost" }];
}

/** The side driver could not send the command with this event id: no side connection is open. */
export function sideUnavailable(eventId: string): readonly RealtimeRaw[] {
  return [{ type: "side.unavailable", event_id: eventId }];
}
