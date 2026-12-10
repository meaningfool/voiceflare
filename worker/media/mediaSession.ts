/**
 * The Run's media session over `ws-media-v1` (`worker/shared/contracts/wsMedia.ts`,
 * `docs/plans/ws-media-v1.md`): the page's one media WebSocket, as every execution that carries
 * the Run's audio through the object uses it, Gemini Live first. It holds no provider and no
 * decision of its own: the execution's driver says when the Run is live and which output plays.
 *
 * - The attachment is one WebSocket per Run, accepted once, its binary frames read as
 *   `ArrayBuffer`. Its binary frames are the participant's 16 kHz PCM: they go to the execution
 *   only once the Run is live (`markLive`), and are dropped before. Its text frames are the page's
 *   `output.played`, a diagnostic only, with how long after the playhead's end it came: it never
 *   ends a wait.
 * - One output holds the slot at a time: `openOutput` tells the page it starts, `sendAudio` writes
 *   its 24 kHz PCM, and `endOutput` tells the page all of it was sent, `cancelOutput` that it is
 *   cut and `failOutput` that it failed. Outputs never overlap: an output that holds the slot with
 *   audio written refuses the next until it is settled. One given no audio holds nothing that could
 *   interleave, so the next output takes its slot, as the page starts it (`wsMediaSession.ts`).
 * - Each frame written plays from `max(playhead, written at)` for its own length: the playhead
 *   times an output's `PlaybackEnd`. A cut output's later audio is dropped, the playhead stops at
 *   the cut, and the cut reports how long the output had played by it.
 * - `close` announces how the media ends with `media.ending`, the last control frame, then closes
 *   the attachment. A close with no strategy announces none, which the page reads as `hard_stop`.
 *
 * Piece: media
 * I/O: the page's media attachment.
 */
import type { RuntimeEndingStrategy } from "../shared/contracts/runtimeEnding.ts";
import {
  mediaEnding,
  objectControlText,
  pcm16DurationMs,
  readPageControl,
  wsMediaOutputFormat,
  type WsMediaObjectControl,
} from "../shared/contracts/wsMedia.ts";

/** The page's attachment, as far as the session uses it: a server-side WebSocket, accepted. */
export type AttachmentSocket = {
  binaryType: string;
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
};

/** What the session tells the execution, and its clock. */
type MediaSessionPort = Readonly<{
  /** The host's clock. */
  now: () => number;
  /** One frame of the participant's 16 kHz PCM, once the Run is live. */
  input: (pcm: Uint8Array) => void;
  /** Diagnostics: the page said an output played, this long after the playhead's end. */
  played: (outputId: string, driftMs: number | null) => void;
}>;

/** Where a frame written plays by the playhead. */
type Written = Readonly<{ startsAt: number; endsAt: number }>;

/** The output whose audio the page plays now. */
type Slot = { outputId: string; chunkCount: number };

/** Where an output's audio plays by the playhead, from its first frame to the end of its last. */
type Span = { startsAt: number; endsAt: number };

/** The participant's audio after `markLive`; nothing before. */
export function mediaSession(port: MediaSessionPort) {
  let attachment: AttachmentSocket | null = null;
  let live = false;
  let closed = false;
  let playhead = 0;
  let slot: Slot | null = null;
  /** Outputs the page was told of and not cut: a cut still clears them. */
  const shown = new Set<string>();
  /** Where each output's audio plays, for its cut and the page's `output.played`. */
  const spans = new Map<string, Span>();

  const toPage = (control: WsMediaObjectControl) => {
    if (attachment === null) return;

    try {
      attachment.send(objectControlText(control));
    } catch {
      // A page that went has nothing more to hear.
    }
  };

  /** The output stops where it got: the page clears what is left of it, and it never plays. */
  const cut = (outputId: string, control: WsMediaObjectControl) => {
    if (slot?.outputId === outputId) slot = null;

    if (!shown.delete(outputId)) return;
    playhead = Math.min(playhead, port.now());
    toPage(control);
  };

  return {
    /** Accepts the page's attachment; false when one was already attached or the session closed. */
    attach(socket: AttachmentSocket): boolean {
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
            const span = spans.get(control.outputId);
            port.played(control.outputId, span === undefined ? null : port.now() - span.endsAt);
          }

          return;
        }

        // Before the Run is live, the participant's audio is dropped.
        if (!live || !(data instanceof ArrayBuffer)) return;
        port.input(new Uint8Array(data));
      });

      return true;
    },
    /** The Run is live: the participant's audio goes to the execution from now on. */
    markLive(): void {
      if (!closed) live = true;
    },
    /** The page starts playing the output; false, telling the page nothing, while one overlaps. */
    openOutput(outputId: string): boolean {
      if (slot !== null && slot.chunkCount > 0) return false;
      slot = { outputId, chunkCount: 0 };
      shown.add(outputId);
      toPage({ type: "output.started", outputId });

      return true;
    },
    /**
     * Writes a frame of the output's 24 kHz PCM to the page, and says where it plays; null, sending
     * nothing, when the output does not hold the slot or no page is attached.
     */
    sendAudio(outputId: string, pcm: Uint8Array): Written | null {
      if (slot?.outputId !== outputId || attachment === null) return null;
      const startsAt = Math.max(playhead, port.now());
      playhead = startsAt + pcm16DurationMs(pcm.byteLength, wsMediaOutputFormat.sampleRateHz);
      slot.chunkCount += 1;
      const span = spans.get(outputId);

      if (span === undefined) spans.set(outputId, { startsAt, endsAt: playhead });
      else span.endsAt = playhead;

      try {
        attachment.send(pcm.slice().buffer);
      } catch {
        // A page that went has nothing more to hear.
      }

      return { startsAt, endsAt: playhead };
    },
    /**
     * All of the output's audio was sent: the page hears how many frames it had. Returns when it
     * ends playing by the playhead (`PlaybackEnd`), null when none of it was written.
     */
    endOutput(outputId: string): number | null {
      const chunkCount = slot?.outputId === outputId ? slot.chunkCount : 0;

      if (slot?.outputId === outputId) slot = null;

      if (shown.has(outputId)) toPage({ type: "output.ended", outputId, chunkCount });

      return spans.get(outputId)?.endsAt ?? null;
    },
    /** The output failed: the page clears it, and none of its later audio plays. */
    failOutput(outputId: string, code: string): void {
      cut(outputId, { type: "output.failed", outputId, code });
    },
    /**
     * The output is cut: the page clears it, and none of its later audio plays. Returns how long it
     * had played by the playhead, in milliseconds.
     */
    cancelOutput(outputId: string): number {
      const span = spans.get(outputId);
      const now = port.now();

      const playedMs =
        span === undefined ? 0 : Math.max(0, Math.min(now, span.endsAt) - span.startsAt);

      cut(outputId, { type: "output.cancelled", outputId });

      return playedMs;
    },
    /**
     * The media ends: the page hears how, `media.ending` as the last control frame, and the
     * attachment closes. With no strategy the page hears none, and clears its playback at once.
     */
    close(strategy?: RuntimeEndingStrategy): void {
      if (closed) return;

      if (strategy !== undefined) toPage(mediaEnding(strategy));
      closed = true;
      live = false;
      slot = null;

      try {
        attachment?.close(1000, "run_ended");
      } catch {
        // A page that went has nothing more to hear.
      }
    },
  };
}
