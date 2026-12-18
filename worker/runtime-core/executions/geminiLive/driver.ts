/**
 * Gemini Live's driver: Gemini's session and the page's media between them
 * (`docs/plans/m2-ws-media-gemini-live.md`).
 *
 * - Gemini's session (`worker/providers/geminiLive/connection.ts`) opens with the first view's
 *   setup. Its frames become the driver's messages (`messages.ts`), in arrival order; each
 *   frame is decoded once.
 * - The page's attachment is the Run's media session (`worker/media/mediaSession.ts`): the
 *   participant's audio it hands over goes to Gemini once the Run is live (`listen`), and no longer
 *   once input closed; the page's `output.played` it reports is a diagnostic only.
 * - Gemini numbers nothing, so the driver numbers its model turns: a turn opens with the first
 *   thing Gemini sends of it and closes with its `turnComplete`. A turn's audio goes to the page
 *   only in the output Carry out opened for it (`open_output`); outputs never overlap. The media
 *   session's playhead says where each frame plays, and the turn's end reports where its audio
 *   ends, which Carry out times the output's `PlaybackEnd` by. A cancelled output's later audio is
 *   dropped, and the playhead stops at the cut.
 * - The session is ready once Gemini's setup completed and the page attached, whichever comes
 *   last: before both, no audio can flow.
 * - Ending's operations are the driver's own work, answered at once. The release closes the media
 *   session, which tells the page how the media ends, and closes Gemini's session at once: Stop
 *   never waits for Gemini.
 *
 * Drivers decide nothing and never sequence.
 *
 * Piece: executions/geminiLive
 * Implements: none
 * I/O: Gemini Live's session, and the page's media attachment through the media session.
 */
import { Effect, Redacted } from "effect";
import { geminiOutputTokens, geminiTurnUsage } from "../../../providers/geminiLive/usage.ts";
import {
  audioMessage,
  promptMessage,
  setupMessage,
  toolResponseMessage,
  toolsOffMessage,
  toolsOnMessage,
  type GeminiEvent,
  type GeminiSetupRequest,
  type GeminiTurnSettings,
  type GeminiUsage,
} from "../../../providers/geminiLive/wire.ts";
import type {
  GeminiLink,
  GeminiLiveConnection,
  GeminiOpening,
} from "../../../providers/geminiLive/connection.ts";
import { mediaSession, type AttachmentSocket } from "../../../media/mediaSession.ts";
import type { RuntimeEndingStrategy } from "../../../shared/contracts/runtimeEnding.ts";
import { pcm16DurationMs, wsMediaOutputFormat } from "../../../shared/contracts/wsMedia.ts";
import type { UsageReading } from "../contract/usage.ts";
import type { GeminiLiveCommand, GeminiLiveRaw, SessionSetup } from "./messages.ts";

/** What the driver tells the Run, and reads of it. */
export type DriverPort = Readonly<{
  /** A message from a socket's callback: it re-enters the pass loop. */
  deliver: (raw: GeminiLiveRaw) => void;
  /** A message from inside a pass's commands: it waits for the passes already running. */
  queue: (raw: GeminiLiveRaw) => void;
  /** The host's clock. */
  now: () => number;
  /** Calls `tick` once, `delayMs` from now on the host's clock: the media session's pacing. */
  after: (delayMs: number, tick: () => void) => void;
  /** How the page's media ends, as the Run's `runtime.ending` says. */
  strategy: () => RuntimeEndingStrategy;
  /** Diagnostics: a Gemini frame's kinds and events, the turn it belongs to. */
  observeFrame: (kinds: readonly string[], events: readonly string[], turn: number | null) => void;
  /** Diagnostics: a turn's audio once it ended. */
  observeTurn: (turn: number, audioMs: number, chunkCount: number, outputId: string | null) => void;
  /** Diagnostics: the page said an output played, this long after the playhead's end. */
  observePlayed: (outputId: string, driftMs: number | null) => void;
  /** Diagnostics: Gemini's session ended without the Run asking. */
  observeLost: (code: string, reason: string) => void;
}>;

/** The output whose audio the page plays now, and the turn it plays. */
type Playing = Readonly<{ outputId: string; turn: number }>;

export type GeminiLiveDriver = Readonly<{
  /** Opens Gemini's session with the setup, bounded by `deadlineAt`. */
  open(
    setup: SessionSetup,
    settings: Readonly<{
      voiceName: string;
      languageCode: string;
      turns: GeminiTurnSettings;
    }>,
    apiKey: Redacted.Redacted<string>,
    deadlineAt: number,
  ): Effect.Effect<GeminiOpening>;
  /** Accepts the page's attachment; false when one was already attached. */
  attach(socket: AttachmentSocket): boolean;
  /** Carries out one of Carry out's commands; `open`'s setup is sent by `open`. */
  command(command: GeminiLiveCommand): void;
  /** What remains of the Run's media closes: both sockets, with no message to the Run. */
  close(): void;
}>;

/** The page's audio frames after `listen` goes on; nothing before. */
export function geminiLiveDriver(
  connection: GeminiLiveConnection,
  port: DriverPort,
  sessionId: () => string,
): GeminiLiveDriver {
  let link: GeminiLink | null = null;
  let attached = false;
  let setupComplete = false;
  let ready = false;
  /** Whether the participant's audio goes to Gemini once the media session hands it over. */
  let listening = false;
  let closed = false;

  let turn = 0;
  let turnOpen = false;
  /** The turn's audio received, played or not, in milliseconds. */
  let turnAudioMs = 0;
  /** Whether the turn's audio was written to the page. */
  let turnWritten = false;
  let turnChunks = 0;
  /** Where the turn's audio written ends playing, by the playhead. */
  let turnEndsAt = 0;
  let playing: Playing | null = null;

  const send = (message: Parameters<GeminiLink["send"]>[0]) => link?.send(message) ?? false;

  const media = mediaSession({
    now: port.now,
    after: port.after,
    // Once input closed, the participant's audio is dropped.
    input: (pcm) => {
      if (listening && !closed) send(audioMessage(pcm));
    },
    played: port.observePlayed,
  });

  const becomeReady = () => {
    if (ready || !setupComplete || !attached) return;
    ready = true;
    port.deliver({ type: "session.ready", sessionId: sessionId() });
  };

  const openTurn = () => {
    if (turnOpen) return;
    turn += 1;
    turnOpen = true;
    turnAudioMs = 0;
    turnWritten = false;
    turnChunks = 0;
    port.deliver({ type: "model.turn", turn });
  };

  const writeAudio = (pcm: Uint8Array) => {
    turnAudioMs += pcm16DurationMs(pcm.byteLength, wsMediaOutputFormat.sampleRateHz);

    if (playing === null || playing.turn !== turn) return;
    const written = media.sendAudio(playing.outputId, pcm);

    if (written === null) return;
    turnChunks += 1;
    turnEndsAt = written.endsAt;

    if (!turnWritten) {
      turnWritten = true;
      port.deliver({ type: "model.audio", turn, startsAt: written.startsAt });
    }
  };

  const completeTurn = (usage: GeminiUsage | null) => {
    if (!turnOpen) openTurn();
    turnOpen = false;
    const current = playing !== null && playing.turn === turn ? playing : null;
    port.observeTurn(turn, turnAudioMs, turnChunks, current?.outputId ?? null);

    const reading: UsageReading =
      usage === null
        ? { status: "invalid" }
        : { status: "valid", observations: geminiTurnUsage(usage) };

    port.deliver({
      type: "model.turn_complete",
      turn,
      audioMs: turnAudioMs,
      playbackEndsAt: turnWritten ? turnEndsAt : null,
      usage: reading,
      outputTokens: geminiOutputTokens(usage),
    });
  };

  const lose = (code: string, reason: string) => {
    if (closed) return;
    port.observeLost(code, reason);
    port.deliver({ type: "session.lost", code });
  };

  const frame = (events: readonly GeminiEvent[], kinds: readonly string[]) => {
    if (closed) return;
    const named = events.filter((event) => event.kind !== "audio").map((event) => event.kind);

    if (named.length > 0) port.observeFrame(kinds, named, turnOpen ? turn : null);

    for (const event of events) {
      if (closed) return;

      switch (event.kind) {
        case "setup_complete":
          setupComplete = true;
          becomeReady();
          break;
        case "activity_start":
          port.deliver({ type: "input.started" });
          break;
        case "activity_end":
          port.deliver({ type: "input.ended" });
          break;
        case "input_transcript":
          port.deliver({ type: "input.transcript", text: event.text });
          break;
        case "output_transcript":
          openTurn();
          port.deliver({ type: "model.transcript", turn, text: event.text, audioMs: turnAudioMs });
          break;
        case "audio":
          openTurn();
          writeAudio(event.pcm);
          break;
        case "tool_call":
          openTurn();
          port.deliver({ type: "model.tool_call", turn, callId: event.id, name: event.name });
          break;
        case "interrupted":
          if (turnOpen) port.deliver({ type: "model.interrupted", turn, at: port.now() });
          break;
        case "generation_complete":
          break;
        case "turn_complete":
          completeTurn(event.usage);
          break;
        case "go_away":
          lose("gemini_go_away", "");
          break;
      }
    }
  };

  /** The output no longer plays its turn's audio: it ended, or it was cut. */
  const settle = (outputId: string) => {
    if (playing?.outputId === outputId) playing = null;
  };

  /** Both sockets close; the page hears how the media ends when the Run released it. */
  const shut = (strategy?: RuntimeEndingStrategy) => {
    if (closed) return;
    closed = true;
    listening = false;
    playing = null;
    media.close(strategy);
    link?.close();
  };

  return {
    open: (setup, settings, apiKey, deadlineAt) => {
      const request: GeminiSetupRequest = {
        instructions: setup.instructions,
        voiceName: settings.voiceName,
        languageCode: settings.languageCode,
        turns: settings.turns,
      };

      return Effect.map(
        connection.open({
          apiKey,
          deadlineAt,
          listener: {
            frame,
            lost: (code, reason) => lose(`gemini_closed_${String(code)}`, reason),
          },
        }),
        (opening) => {
          if (!opening.ok) return opening;

          // A Run that closed while the session opened needs none.
          if (closed) {
            opening.link.close();

            return opening;
          }

          link = opening.link;
          link.send(setupMessage(request));

          return opening;
        },
      );
    },
    attach: (socket) => {
      if (closed || !media.attach(socket)) return false;
      attached = true;
      becomeReady();

      return true;
    },
    command: (command) => {
      switch (command.op) {
        case "setup":
          return;
        case "listen":
          listening = command.on && !closed;

          if (listening) media.markLive();

          return;
        case "prompt":
          send(promptMessage(command.text));
          return;
        case "tools_on":
          send(toolsOnMessage(command.tools));
          return;
        case "tools_off":
          send(toolsOffMessage);
          return;
        case "tool_answer":
          send(toolResponseMessage(command.callId, command.name));
          return;
        case "open_output":
          if (media.openOutput(command.outputId))
            playing = { outputId: command.outputId, turn: command.turn };

          return;
        case "end_output":
          settle(command.outputId);
          media.endOutput(command.outputId);
          return;
        case "cancel_output":
          settle(command.outputId);
          media.cancelOutput(command.outputId);
          return;
        case "ending":
          if (command.operation === "discard_later_input") listening = false;

          if (command.operation === "release_session") shut(port.strategy());
          port.queue({ type: "ending.answered", directiveId: command.directiveId });
          return;
      }
    },
    close: () => shut(),
  };
}
