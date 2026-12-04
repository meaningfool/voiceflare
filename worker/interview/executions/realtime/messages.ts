/**
 * What Realtime's drivers deliver to the inbox and what Carry out sends them, after package 7's
 * Realtime kit (`worker/providers/openaiRealtime/`). Two drivers:
 *
 * - call: creates the OpenAI Realtime call the browser joins, with the session its first view
 *   sets up; opens its side connection; hangs the exact call up to release it
 *   (`openaiRealtimeDriver.ts`, `callHangup.ts`).
 * - side: the call's side connection. It sends OpenAI's client events and delivers its server
 *   events, in the shapes package 7 sends (`providerCommands.ts`) and reads (`receipts.ts`,
 *   `providerEvents.ts`). On the WebRTC call, `output_audio_buffer.stopped` is the output played
 *   at the browser, `output_audio_buffer.cleared` its audio cleared, and
 *   `conversation.item.truncated` an item of its output cut short at what had played.
 *
 * The provider keeps the conversation: no request carries history.
 *
 * The side driver reads OpenAI's usage of each response and of each participant transcription
 * through package 7's decoders (`usage.ts`: `normalizeRealtimeUsage`,
 * `normalizeTranscriptionUsage`), so a message carries its usage as read. A command it cannot
 * send, because no side connection is open (as after a restart, when package 7's kit answers
 * `sideband_unavailable`), comes back as `side.unavailable` under the command's event id.
 *
 * Piece: executions/realtime
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */

import type { UsageReading } from "../contract/usage.ts";

/** OpenAI's turn detection, as package 7's `TurnDetection` (`providerCommands.ts`). */
export type TurnDetection = Readonly<{
  type: string;
  eagerness: string;
  create_response: boolean;
  interrupt_response: boolean;
}>;

/** A tool as OpenAI receives it: package 7's `PreparedTool`, with its parameters. */
export type ProviderTool = Readonly<{
  type: "function";
  name: string;
  description: string;
  parameters: Readonly<{
    type: "object";
    properties: Readonly<Record<never, never>>;
    additionalProperties: false;
  }>;
}>;

/** What the session holds of a view: the instructions, the tools, the turn detection. */
export type SessionConfig = Readonly<{
  instructions: string;
  tools: readonly ProviderTool[];
  /** Null once input is closed: no turn detection, no automatic reply. */
  turnDetection: TurnDetection | null;
}>;

export type SessionUpdate = Readonly<{
  type: "session.update";
  event_id: string;
  session: Readonly<{
    type: "realtime";
    instructions?: string;
    tools?: readonly ProviderTool[];
    tool_choice?: "auto" | "none";
    audio: Readonly<{ input: Readonly<{ turn_detection: TurnDetection | null }> }>;
  }>;
}>;

/** A reply the Performer asks for, tagged with the procedure that asked (package 7's metadata). */
export type TrackedResponse = Readonly<{
  type: "response.create";
  event_id: string;
  response: Readonly<{ metadata: Readonly<{ runtime_operation_id: string }> }>;
}>;

/**
 * The closing reply: its own instructions, a fresh context with no history, no tools and the
 * lowest reasoning, in the default conversation (package 7's `AudioResponseCommand`).
 */
export type ClosingResponse = Readonly<{
  type: "response.create";
  event_id: string;
  response: Readonly<{
    output_modalities: readonly ["audio"];
    instructions: string;
    input: readonly [];
    conversation: "auto";
    reasoning: Readonly<{ effort: "minimal" }>;
    tools: readonly [];
    tool_choice: "none";
    metadata: Readonly<{ runtime_operation_id: string }>;
  }>;
}>;

export type ClientEvent =
  | SessionUpdate
  | TrackedResponse
  | ClosingResponse
  | Readonly<{ type: "response.cancel"; event_id: string; response_id: string }>
  | Readonly<{
      type: "conversation.item.create";
      event_id: string;
      item: Readonly<{ type: "function_call_output"; call_id: string; output: string }>;
    }>
  /** Removes an input item from OpenAI's conversation: an ignored commit's (D9). */
  | Readonly<{ type: "conversation.item.delete"; event_id: string; item_id: string }>
  | Readonly<{ type: "input_audio_buffer.commit"; event_id: string }>
  | Readonly<{ type: "input_audio_buffer.clear"; event_id: string }>
  | Readonly<{ type: "output_audio_buffer.clear"; event_id: string }>;

export type RealtimeCommand =
  /** Creates the call with the session its first view sets up (E0). */
  | Readonly<{ driver: "call"; op: "create"; session: SessionConfig }>
  /** Hangs the exact call up; with no call id, abandons a call still being created. */
  | Readonly<{ driver: "call"; op: "hang_up"; callId: string | null }>
  | Readonly<{ driver: "side"; event: ClientEvent }>;

export type ResponseStatus = "completed" | "cancelled" | "failed" | "incomplete";

/** How a hang-up went, as the call driver reports it. */
export type HangupStatus = "ok" | "failed" | "uncertain";

/**
 * OpenAI's id for the server event a message was read from, so a pass's record names the event it
 * handled: the side driver keeps it for every server event it reads, null when OpenAI named none.
 * A message no server event carried, as a reply the Gate supplies, has none.
 */
type FromOpenAi = Readonly<{ event_id?: string | null }>;

/** A message the side driver read from one of OpenAI's server events. */
export type ServerMessage =
  | Readonly<{ type: "session.closed" }>
  | Readonly<{
      type: "session.updated";
      session: Readonly<{
        instructions?: string;
        audio: Readonly<{ input: Readonly<{ turn_detection: TurnDetection | null }> }>;
      }>;
    }>
  | Readonly<{
      type: "input_audio_buffer.speech_started";
      item_id: string;
      /** OpenAI's id for this server event; null when it names none. */
      event_id: string | null;
    }>
  | Readonly<{ type: "input_audio_buffer.speech_stopped"; item_id: string }>
  | Readonly<{ type: "input_audio_buffer.committed"; item_id: string }>
  | Readonly<{ type: "input_audio_buffer.cleared" }>
  | Readonly<{
      type: "conversation.item.input_audio_transcription.completed";
      item_id: string;
      content_index: number | null;
      transcript: string;
      usage: UsageReading;
    }>
  | Readonly<{ type: "conversation.item.input_audio_transcription.failed"; item_id: string }>
  | Readonly<{
      type: "response.created";
      response: Readonly<{
        id: string;
        metadata: Readonly<{ runtime_operation_id: string }> | null;
      }>;
    }>
  | Readonly<{
      type: "response.function_call_arguments.done";
      response_id: string;
      call_id: string;
      name: string;
      arguments: string;
    }>
  | Readonly<{ type: "response.output_audio_transcript.delta"; response_id: string; delta: string }>
  | Readonly<{
      type: "response.output_audio_transcript.done";
      response_id: string;
      transcript: string;
    }>
  | Readonly<{
      type: "response.done";
      response: Readonly<{ id: string; status: ResponseStatus; usage: UsageReading }>;
    }>
  | Readonly<{ type: "output_audio_buffer.started"; response_id: string }>
  | Readonly<{ type: "output_audio_buffer.stopped"; response_id: string }>
  | Readonly<{ type: "output_audio_buffer.cleared"; response_id: string | null }>
  /** An item of a reply's output: the item OpenAI truncates when it cuts the reply's audio. */
  | Readonly<{ type: "response.output_item.added"; response_id: string; item_id: string }>
  /**
   * OpenAI truncated an item's audio at `audio_end_ms`, how much of it had played; null when it
   * named none. On the WebRTC call it does so as it clears the audio playing on hearing speech,
   * even with `interrupt_response` off.
   */
  | Readonly<{
      type: "conversation.item.truncated";
      item_id: string;
      audio_end_ms: number | null;
    }>
  | Readonly<{ type: "error"; error: Readonly<{ event_id: string | null; code: string }> }>;

export type RealtimeRaw =
  | Readonly<{ type: "call.connected"; callId: string }>
  | Readonly<{ type: "call.hung_up"; status: HangupStatus; timedOut: boolean }>
  /** The side connection ended for good. */
  | Readonly<{ type: "call.lost" }>
  /**
   * The side connection raised an error event. It is still open: it carries events until it
   * closes, and only its close ends it.
   */
  | Readonly<{ type: "side.error" }>
  | (ServerMessage & FromOpenAi)
  /** The side driver could not send this command: no side connection is open. */
  | Readonly<{ type: "side.unavailable"; event_id: string }>;
