/**
 * Gemini Live's driver: the Run's two sockets and the media between them, concrete to Gemini Live
 * for now (`docs/plans/m2-ws-media-gemini-live.md`).
 *
 * - Gemini's session (`worker/providers/geminiLive/connection.ts`) opens with the first view's
 *   setup. Its frames become the driver's messages (`messages.ts`), in arrival order (R1); each
 *   frame is decoded once.
 * - The page's attachment (`ws-media-v1`, `worker/shared/contracts/wsMedia.ts`) is one WebSocket
 *   per Run, accepted once. Its binary frames are the participant's 16 kHz PCM: they go to Gemini
 *   only once the Run is live (`listen`), and are dropped before. Its text frames are the page's
 *   `output.played`, a diagnostic only: it never ends a wait.
 * - Gemini numbers nothing, so the driver numbers its model turns: a turn opens with the first
 *   thing Gemini sends of it and closes with its `turnComplete`. A turn's audio goes to the page
 *   only in the output Carry out opened for it (`open_output`); outputs never overlap. Each frame
 *   written plays from `max(playhead, written at)` for its own length: the playhead the turn's end
 *   reports, which Carry out times the output's `PlaybackEnd` by. A cancelled output's later
 *   audio is dropped, and the playhead stops at the cut.
 * - The session is ready once Gemini's setup completed and the page attached, whichever comes
 *   last: before both, no audio can flow.
 * - Ending's operations are the driver's own work, answered at once. The release sends the page
 *   `media.ending` with how the media ends, then closes the attachment, and closes Gemini's
 *   session at once: Stop never waits for Gemini.
 *
 * Drivers decide nothing and never sequence (R9).
 *
 * Piece: executions/geminiLive
 * Implements: R1, R9
 * I/O: Gemini Live's session and the page's media attachment.
 */
import { Effect } from "effect";
import { geminiOutputTokens, geminiTurnUsage } from "../../../providers/geminiLive/usage.ts";
import {
  audioMessage,
  promptMessage,
  setupMessage,
  toolResponseMessage,
  toolsOffMessage,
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
import type { RuntimeEndingStrategy } from "../../../shared/contracts/runtimeEnding.ts";
import {
  mediaEnding,
  objectControlText,
  pcm16DurationMs,
  readPageControl,
  wsMediaOutputFormat,
  type WsMediaObjectControl,
} from "../../../shared/contracts/wsMedia.ts";
import type { UsageReading } from "../contract/usage.ts";
import type { GeminiLiveCommand, GeminiLiveRaw, SessionSetup } from "./messages.ts";

/** The page's attachment, as far as the driver uses it: a server-side WebSocket, accepted. */
export type AttachmentSocket = {
  binaryType: string;
  readonly readyState: number;
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
};

/** What the driver tells the Run, and reads of it. */
export type DriverPort = Readonly<{
  /** A message from a socket's callback: it re-enters the pass loop. */
  deliver: (raw: GeminiLiveRaw) => void;
  /** A message from inside a pass's commands: it waits for the passes already running. */
  queue: (raw: GeminiLiveRaw) => void;
  /** The host's clock. */
  now: () => number;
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

/** The output whose audio the page plays now. */
type Slot = {
  outputId: string;
  turn: number;
  chunkCount: number;
};

export type GeminiLiveDriver = Readonly<{
  /** Opens Gemini's session with the setup, bounded by `deadlineAt`. */
  open(
    setup: SessionSetup,
    settings: Readonly<{
      voiceName: string;
      languageCode: "en-US" | "fr-FR";
      turns: GeminiTurnSettings;
    }>,
    apiKey: string,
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
  let attachment: AttachmentSocket | null = null;
  let setupComplete = false;
  let ready = false;
  let listening = false;
  let closed = false;

  let turn = 0;
  let turnOpen = false;
  /** The turn's audio received, played or not, in milliseconds. */
  let turnAudioMs = 0;
  /** Whether the turn's audio was written to the page. */
  let turnWritten = false;
  let turnChunks = 0;
  let playhead = 0;
  let slot: Slot | null = null;
  /** Outputs the page was told of and not cancelled: a cancel still clears them. */
  const shown = new Set<string>();
  /** When each output's audio ends playing, by the playhead, for the page's `output.played`. */
  const endsAt = new Map<string, number>();

  const toPage = (control: WsMediaObjectControl) => {
    if (attachment === null) return;

    try {
      attachment.send(objectControlText(control));
    } catch {
      // A page that went has nothing more to hear.
    }
  };

  const becomeReady = () => {
    if (ready || !setupComplete || attachment === null) return;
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
    const durationMs = pcm16DurationMs(pcm.byteLength, wsMediaOutputFormat.sampleRateHz);
    turnAudioMs += durationMs;
    const current = slot;

    if (current === null || current.turn !== turn || attachment === null) return;
    const now = port.now();
    const startsAt = Math.max(playhead, now);
    playhead = startsAt + durationMs;
    current.chunkCount += 1;
    turnChunks += 1;
    endsAt.set(current.outputId, playhead);

    try {
      attachment.send(pcm.slice().buffer);
    } catch {
      // A page that went has nothing more to hear.
    }

    if (!turnWritten) {
      turnWritten = true;
      port.deliver({ type: "model.audio", turn, startsAt });
    }
  };

  const completeTurn = (usage: GeminiUsage | null) => {
    if (!turnOpen) openTurn();
    turnOpen = false;
    const current = slot !== null && slot.turn === turn ? slot : null;
    port.observeTurn(turn, turnAudioMs, turnChunks, current?.outputId ?? null);

    const reading: UsageReading =
      usage === null
        ? { status: "invalid" }
        : { status: "valid", observations: geminiTurnUsage(usage) };

    port.deliver({
      type: "model.turn_complete",
      turn,
      audioMs: turnAudioMs,
      playbackEndsAt: turnWritten ? playhead : null,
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

  const send = (message: Parameters<GeminiLink["send"]>[0]) => link?.send(message) ?? false;

  const cancel = (outputId: string) => {
    if (slot?.outputId === outputId) slot = null;

    if (!shown.delete(outputId)) return;
    // The page clears it at once; what was left of it never plays.
    playhead = Math.min(playhead, port.now());
    toPage({ type: "output.cancelled", outputId });
  };

  const release = () => {
    if (closed) return;
    closed = true;
    listening = false;
    slot = null;
    toPage(mediaEnding(port.strategy()));

    try {
      attachment?.close(1000, "run_ended");
    } catch {
      // A page that went has nothing more to hear.
    }

    link?.close();
  };

  return {
    open: (setup, settings, apiKey, deadlineAt) => {
      const request: GeminiSetupRequest = {
        instructions: setup.instructions,
        tools: setup.tools,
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
      if (attachment !== null || closed) return false;
      // Before `accept()`: workerd hands binary frames over as `Blob` otherwise.
      socket.binaryType = "arraybuffer";
      socket.accept();
      attachment = socket;
      socket.addEventListener("message", (event) => {
        if (closed) return;
        const data: unknown = event.data;

        if (typeof data === "string") {
          const control = readPageControl(data);

          if (control !== null) {
            const end = endsAt.get(control.outputId);
            port.observePlayed(control.outputId, end === undefined ? null : port.now() - end);
          }

          return;
        }

        // Before the Run is live, and once input closed, the participant's audio is dropped.
        if (!listening || !(data instanceof ArrayBuffer)) return;
        send(audioMessage(new Uint8Array(data)));
      });
      socket.addEventListener("close", () => {
        listening = false;
      });
      becomeReady();

      return true;
    },
    command: (command) => {
      switch (command.op) {
        case "setup":
          return;
        case "listen":
          listening = command.on && !closed;
          return;
        case "prompt":
          send(promptMessage(command.text));
          return;
        case "tools_off":
          send(toolsOffMessage);
          return;
        case "tool_answer":
          send(toolResponseMessage(command.callId, command.name));
          return;
        case "open_output":
          slot = { outputId: command.outputId, turn: command.turn, chunkCount: 0 };
          shown.add(command.outputId);
          toPage({ type: "output.started", outputId: command.outputId });
          return;
        case "end_output": {
          const chunkCount = slot?.outputId === command.outputId ? slot.chunkCount : 0;

          if (slot?.outputId === command.outputId) slot = null;

          if (shown.has(command.outputId))
            toPage({ type: "output.ended", outputId: command.outputId, chunkCount });

          return;
        }

        case "cancel_output":
          cancel(command.outputId);
          return;
        case "ending":
          if (command.operation === "discard_later_input") listening = false;

          if (command.operation === "release_session") release();
          port.queue({ type: "ending.answered", directiveId: command.directiveId });
          return;
      }
    },
    close: () => {
      if (closed) return;
      closed = true;
      listening = false;
      slot = null;

      try {
        attachment?.close(1000, "run_ended");
      } catch {
        // A page that went has nothing more to hear.
      }

      link?.close();
    },
  };
}
