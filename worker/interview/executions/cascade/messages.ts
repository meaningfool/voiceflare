/**
 * What Cascade's drivers deliver to the inbox and what Carry out sends them. Four drivers, after
 * package 7's Cascade kit (`worker/providers/cascade/adapters.ts`, `mediaSession.ts`):
 *
 * - session: opens the browser's media attachment and the provider connections, and releases
 *   them; it reports the browser closing its attachment before the release. Without the Run's
 *   session, as after a restart, no command reaches a provider: the session driver reports each
 *   such command unavailable, as package 7's kit answers `cascade_session_unavailable`;
 * - speech input: Soniox real-time STT on the participant's audio stream, with turn detection
 *   (final tokens as the provider gave them, `<end>` as the turn's end, `<fin>` as a
 *   finalization's settlement). It reports speech started with the first words an opportunity
 *   recognized, before them. It listens for one opportunity at a time, which the browser takes
 *   once the output it follows has played, or at once when it follows none, as package 7's media
 *   session (`input.listening`): it reports the opportunity open, and the audio it forwarded once
 *   it closed, at the turn's end, a settlement or a discard, before the words it closed on;
 * - model: OpenAI Responses, one streamed response per request: text, the end of each output
 *   item the model completed, completed tool calls, the model's account of its tokens, its end,
 *   or its failure;
 * - output: Soniox TTS streaming into the media attachment: delivery started (first audio at
 *   the browser), delivery stopped (the explicit end delivered, with when its playback ends),
 *   cleared (the browser stopped it), failed; and, once it is done with an output however it
 *   ended, the text it gave synthesis and the audio it delivered, before it reports that end.
 *
 * Each driver reports an operation's usage before the operation's end, as package 7's turn
 * taking settles it, so the Record has it before the end can close the Run.
 *
 * Usage messages name the provider and model that served the work, as package 7's Cascade
 * services do (`usage` of each provider service, `worker/providers/cascade/adapters.ts`).
 *
 * Model requests carry the execution's own history as text turns, as package 7's do; no
 * provider stores the conversation.
 *
 * Piece: executions/cascade
 * Implements: none
 * Plan: ../../../../docs/plans/runtime-target-design.md#vocabulary
 */
import type { ToolOffer } from "../../capabilities/toolCalls.ts";

/** One turn of the conversation as the model reads it: text the execution kept. */
export type HistoryTurn = Readonly<{ role: "interviewer" | "participant"; text: string }>;

/** One language-model request: the view's instructions and tools, and the history. */
export type ModelRequest = Readonly<{
  history: readonly HistoryTurn[];
  instructions: string;
  tools: readonly ToolOffer[];
  toolChoice: "auto";
}>;

/** How a release went, as the session driver reports it. */
export type ReleaseStatus = "ok" | "failed" | "uncertain";

export type CascadeRaw =
  | Readonly<{ driver: "session"; type: "connected"; sessionId: string }>
  | Readonly<{ driver: "session"; type: "released"; status: ReleaseStatus; timedOut: boolean }>
  | Readonly<{ driver: "session"; type: "closed" }>
  /** The browser closed its media attachment before the session was released. */
  | Readonly<{ driver: "session"; type: "detached" }>
  /** No session holds this command's provider work: it reached no provider. */
  | Readonly<{ driver: "session"; type: "unavailable"; command: CascadeCommand }>
  | Readonly<{ driver: "speech_input"; type: "speech_started" }>
  | Readonly<{ driver: "speech_input"; type: "transcript"; text: string; final: boolean }>
  | Readonly<{ driver: "speech_input"; type: "turn_ended" }>
  | Readonly<{ driver: "speech_input"; type: "finalized" }>
  | Readonly<{ driver: "speech_input"; type: "discarded" }>
  | Readonly<{ driver: "speech_input"; type: "failed"; code: string }>
  | Readonly<{ driver: "speech_input"; type: "listening"; opportunityId: string }>
  /** The opportunity closed: the participant audio it forwarded to speech input. */
  | Readonly<{
      driver: "speech_input";
      type: "usage";
      opportunityId: string;
      provider: string;
      model: string;
      audioMs: number;
    }>
  | Readonly<{ driver: "model"; type: "text"; responseId: string; text: string }>
  /** The model completed one output item of the response: text after it starts another. */
  | Readonly<{ driver: "model"; type: "item_ended"; responseId: string }>
  | Readonly<{
      driver: "model";
      type: "tool_call";
      responseId: string;
      callId: string;
      name: string;
      arguments: string;
    }>
  /** The model's account of a response's tokens. */
  | Readonly<{
      driver: "model";
      type: "usage";
      responseId: string;
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
    }>
  | Readonly<{ driver: "model"; type: "completed"; responseId: string }>
  | Readonly<{ driver: "model"; type: "failed"; responseId: string; code: string }>
  | Readonly<{ driver: "output"; type: "delivery_started"; outputId: string }>
  | Readonly<{
      driver: "output";
      type: "delivery_stopped";
      outputId: string;
      /** When its audio finishes playing in the browser, which plays each chunk as it arrives. */
      playbackEndsAt: number;
    }>
  | Readonly<{ driver: "output"; type: "cleared"; outputId: string | null }>
  | Readonly<{ driver: "output"; type: "failed"; outputId: string; code: string }>
  /** Done with an output: the characters synthesis was given and the audio delivered for it. */
  | Readonly<{
      driver: "output";
      type: "usage";
      outputId: string;
      provider: string;
      model: string;
      characters: number;
      audioMs: number;
    }>;

export type CascadeCommand =
  | Readonly<{ driver: "session"; op: "open" }>
  /** Releases the session; with no session id, abandons a connection still being made. */
  | Readonly<{ driver: "session"; op: "release"; sessionId: string | null }>
  /** Settles the audio heard so far: its text, then `finalized`. */
  | Readonly<{ driver: "speech_input"; op: "finalize" }>
  | Readonly<{ driver: "speech_input"; op: "discard" }>
  /**
   * Opens one listening opportunity, which the browser takes once `afterOutputId` played, or at
   * once with none.
   */
  | Readonly<{
      driver: "speech_input";
      op: "listen";
      opportunityId: string;
      afterOutputId: string | null;
    }>
  | Readonly<{ driver: "model"; op: "respond"; responseId: string; request: ModelRequest }>
  | Readonly<{ driver: "model"; op: "cancel"; responseId: string }>
  | Readonly<{ driver: "output"; op: "synthesize"; outputId: string; text: string }>
  | Readonly<{ driver: "output"; op: "finish"; outputId: string }>
  /** Stops synthesis and clears the output in the browser. */
  | Readonly<{ driver: "output"; op: "cancel"; outputId: string }>
  /** Stops a delivered output the browser is still playing; with no id, whatever plays. */
  | Readonly<{ driver: "output"; op: "stop"; outputId: string | null }>;
