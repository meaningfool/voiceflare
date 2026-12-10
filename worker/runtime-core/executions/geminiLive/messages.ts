/**
 * What Gemini Live's driver delivers to the inbox and what Carry out sends it (`driver.ts`). The
 * driver holds the Run's two sockets: Gemini's `BidiGenerateContent` session and the page's
 * `ws-media-v1` attachment (`worker/shared/contracts/wsMedia.ts`). Audio never enters the inbox:
 * the page's frames go to Gemini, once the Run is live, and a reply's frames go to the page, in the
 * output Carry out opened for its model turn, as they arrive. Only what Gemini says besides, and
 * where its audio stands, becomes a message:
 *
 * - Gemini numbers nothing: the driver numbers its model turns, from the first thing Gemini sends
 *   of a turn to its `turnComplete`, and every message of a turn names it.
 * - Where a reply's audio stands is the driver's playhead, per Run: each frame plays from
 *   `max(playhead, written at)` for its own length. A turn's first frame reports when it starts
 *   playing, and a transcript delta how much of the turn's audio came before it.
 * - A turn's end names how much audio it had and when the playhead says it ends playing, with
 *   Gemini's account of the turn, read through the provider's decoder.
 * - Gemini's cut of a turn (`interrupted`) names when it came, so its text is trimmed to what
 *   had played then.
 * - Each Ending operation Carry out sends is answered at once (`ending.answered`): its work is the
 *   driver's own, on the sockets it holds, which are gone after a restart.
 *
 * Piece: executions/geminiLive
 * Implements: none
 */
import type { UsageReading } from "../contract/usage.ts";

/** The session a Run's first view sets up: Gemini's instructions. Its tools follow (`tools_on`). */
export type SessionSetup = Readonly<{ instructions: string }>;

export type GeminiLiveCommand =
  /** Opens Gemini's session with the first view's setup (E0). */
  | Readonly<{ op: "setup"; setup: SessionSetup }>
  /** The Run went live: the page's audio goes to Gemini from now on. */
  | Readonly<{ op: "listen"; on: boolean }>
  /** A user turn of text that Gemini answers: the opening's, or the farewell's request. */
  | Readonly<{ op: "prompt"; text: string; purpose: "reply" | "farewell" }>
  /** Gives Gemini's session the view's tools, once the opening is over; never an empty list. */
  | Readonly<{
      op: "tools_on";
      tools: readonly Readonly<{ name: string; description: string }>[];
    }>
  /** Removes every tool from Gemini's session, mid-call. */
  | Readonly<{ op: "tools_off" }>
  /** A tool call's fixed answer. */
  | Readonly<{ op: "tool_answer"; callId: string; name: string }>
  /** The page plays model turn `turn`'s audio as this output, from now on. */
  | Readonly<{ op: "open_output"; outputId: string; turn: number }>
  /** The output's audio is all sent: the page lets it play to its end. */
  | Readonly<{ op: "end_output"; outputId: string }>
  /** The page clears the output at once, and none of its later audio is sent. */
  | Readonly<{ op: "cancel_output"; outputId: string }>
  /** One of Ending's operations, which the driver carries out and answers at once. */
  | Readonly<{
      op: "ending";
      directiveId: string;
      operation:
        | "cancel_reply"
        | "stop_output"
        | "settle_last_answer"
        | "discard_later_input"
        | "release_session";
      outputId: string | null;
    }>;

export type GeminiLiveRaw =
  /** Gemini's setup completed and the page attached, whichever came last. */
  | Readonly<{ type: "session.ready"; sessionId: string }>
  /** Gemini's session ended without the Run asking: a close, a `goAway`, a refused upgrade. */
  | Readonly<{ type: "session.lost"; code: string }>
  /** Gemini heard the participant start speaking (`ACTIVITY_START`). */
  | Readonly<{ type: "input.started" }>
  /** Gemini took the participant's turn as ended (`ACTIVITY_END`). */
  | Readonly<{ type: "input.ended" }>
  /** Gemini's transcript of the participant's turn. */
  | Readonly<{ type: "input.transcript"; text: string }>
  /** The first thing Gemini sent of model turn `turn`. */
  | Readonly<{ type: "model.turn"; turn: number }>
  /** The turn's first audio frame was written: it starts playing at `startsAt`. */
  | Readonly<{ type: "model.audio"; turn: number; startsAt: number }>
  /** A delta of the turn's transcript, after `audioMs` of the turn's audio. */
  | Readonly<{ type: "model.transcript"; turn: number; text: string; audioMs: number }>
  | Readonly<{ type: "model.tool_call"; turn: number; callId: string; name: string }>
  /** Gemini cut the turn at `at`. */
  | Readonly<{ type: "model.interrupted"; turn: number; at: number }>
  /**
   * The turn ended: its audio, `audioMs` long, ends playing at `playbackEndsAt`, null when it had
   * none the page played; Gemini's account of it, and its output tokens.
   */
  | Readonly<{
      type: "model.turn_complete";
      turn: number;
      audioMs: number;
      playbackEndsAt: number | null;
      usage: UsageReading;
      outputTokens: number | null;
    }>
  /** The driver carried out one of Ending's operations. */
  | Readonly<{ type: "ending.answered"; directiveId: string }>;
