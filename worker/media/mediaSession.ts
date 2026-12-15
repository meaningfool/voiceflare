/**
 * The Run's media session over `ws-media-v1` (`worker/shared/contracts/wsMedia.ts`,
 * `docs/plans/ws-media-v1.md`): the page's one media WebSocket, as every execution that carries
 * the Run's audio through the object uses it, Gemini Live and Cascade. It holds no provider and no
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
 * - The page gets the agent's audio at 1x real-time speed, whatever pace the provider sends it at:
 *   each output's PCM is cut into 20 ms frames, and each frame leaves a short cushion before the
 *   playhead says it starts playing, so the first frames of a burst leave at once and the rest
 *   every 20 ms. The control messages keep their place among the frames, so the page hears an
 *   output end after its last frame and the next output start after that. A cut or a failure
 *   clears what is still queued of its output at once, and so does a close that is not graceful;
 *   a graceful close sends what is queued first.
 * - `close` announces how the media ends with `media.ending`, the last control frame, then closes
 *   the attachment. A close with no strategy announces none, which the page reads as `hard_stop`.
 *
 * Piece: media
 * I/O: the page's media attachment, and the host's timers through its port.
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

/** What the session tells the execution, and its clock and timers. */
export type MediaSessionPort = Readonly<{
  /** The host's clock. */
  now: () => number;
  /** Calls `tick` once, `delayMs` from now on the host's clock. */
  after: (delayMs: number, tick: () => void) => void;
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

/** What waits to go to the page, in order: a control message, or a frame and when it plays. */
type Queued =
  | Readonly<{ kind: "control"; outputId: string; control: WsMediaObjectControl }>
  | Readonly<{ kind: "audio"; outputId: string; pcm: Uint8Array; startsAt: number }>;

/** The length of each frame the page gets: 20 ms of 24 kHz PCM16, mono. */
const frameBytes = (wsMediaOutputFormat.sampleRateHz / 1000) * 20 * 2;

/**
 * How long before the playhead says a frame starts playing it leaves for the page: the cushion a
 * burst primes, so that a WebSocket's jitter does not starve the page's playback.
 */
export const pacingCushionMs = 60;

/** The participant's audio after `markLive`; nothing before. */
export function mediaSession(port: MediaSessionPort) {
  let attachment: AttachmentSocket | null = null;
  let live = false;
  let closed = false;
  let playhead = 0;
  let slot: Slot | null = null;
  /** Outputs the page was told of, or will be once their turn comes, and not cut. */
  const shown = new Set<string>();
  /** Outputs whose `output.started` the page got. */
  const started = new Set<string>();
  /** Where each output's audio plays, for its cut and the page's `output.played`. */
  const spans = new Map<string, Span>();
  /** What waits to go to the page, in the order it goes. */
  let queue: Queued[] = [];
  /** Whether a tick is due to send the next frame. */
  let ticking = false;

  const send = (data: string | ArrayBuffer) => {
    if (attachment === null) return;

    try {
      attachment.send(data);
    } catch {
      // A page that went has nothing more to hear.
    }
  };

  const deliver = (entry: Queued) => {
    if (entry.kind === "audio") return send(entry.pcm.slice().buffer);

    if (entry.control.type === "output.started") started.add(entry.outputId);
    send(objectControlText(entry.control));
  };

  /** Sends what is due: control messages at once, each frame a cushion before it plays. */
  const pump = () => {
    if (closed) return;
    const now = port.now();

    while (queue.length > 0) {
      const [head] = queue;

      if (head === undefined || (head.kind === "audio" && head.startsAt - pacingCushionMs > now))
        break;
      queue.shift();
      deliver(head);
    }

    const [next] = queue;

    if (next === undefined || ticking) return;
    ticking = true;
    const delayMs = next.kind === "audio" ? Math.max(0, next.startsAt - pacingCushionMs - now) : 0;
    port.after(delayMs, () => {
      ticking = false;
      pump();
    });
  };

  const enqueue = (entry: Queued) => {
    queue.push(entry);
    pump();
  };

  /** The output stops where it got: the page clears what is left of it, and it never plays. */
  const cut = (outputId: string, control: WsMediaObjectControl) => {
    if (slot?.outputId === outputId) slot = null;

    if (!shown.delete(outputId)) return;
    playhead = Math.min(playhead, port.now());
    queue = queue.filter((entry) => entry.outputId !== outputId);

    // A page never told the output started hears nothing of it.
    if (started.delete(outputId)) send(objectControlText(control));
    pump();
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
      enqueue({ kind: "control", outputId, control: { type: "output.started", outputId } });

      return true;
    },
    /**
     * Writes a stretch of the output's 24 kHz PCM for the page, in 20 ms frames paced at real time,
     * and says where it plays; null, sending nothing, when the output does not hold the slot or no
     * page is attached.
     */
    sendAudio(outputId: string, pcm: Uint8Array): Written | null {
      if (slot?.outputId !== outputId || attachment === null || closed) return null;
      const startsAt = Math.max(playhead, port.now());
      let at = startsAt;

      for (let offset = 0; offset < pcm.byteLength; offset += frameBytes) {
        const frame = pcm.subarray(offset, Math.min(pcm.byteLength, offset + frameBytes));
        queue.push({ kind: "audio", outputId, pcm: frame, startsAt: at });
        slot.chunkCount += 1;
        at += pcm16DurationMs(frame.byteLength, wsMediaOutputFormat.sampleRateHz);
      }

      playhead = startsAt + pcm16DurationMs(pcm.byteLength, wsMediaOutputFormat.sampleRateHz);
      const span = spans.get(outputId);

      if (span === undefined) spans.set(outputId, { startsAt, endsAt: playhead });
      else span.endsAt = playhead;
      pump();

      return { startsAt, endsAt: playhead };
    },
    /**
     * All of the output's audio was written: the page hears how many frames it had, once the last
     * of them left. Returns when it ends playing by the playhead (`PlaybackEnd`), null when none of
     * it was written.
     */
    endOutput(outputId: string): number | null {
      const chunkCount = slot?.outputId === outputId ? slot.chunkCount : 0;

      if (slot?.outputId === outputId) slot = null;

      if (shown.has(outputId))
        enqueue({
          kind: "control",
          outputId,
          control: { type: "output.ended", outputId, chunkCount },
        });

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
     * attachment closes. A graceful ending sends what is still queued first; with no strategy the
     * page hears none, and clears its playback at once.
     */
    close(strategy?: RuntimeEndingStrategy): void {
      if (closed) return;

      if (strategy === "graceful_agent_completion") for (const entry of queue) deliver(entry);
      queue = [];

      if (strategy !== undefined) send(objectControlText(mediaEnding(strategy)));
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
