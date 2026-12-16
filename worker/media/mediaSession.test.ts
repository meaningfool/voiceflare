/**
 * The Run's media session over `ws-media-v1`: the page's attachment is a server-side WebSocket in
 * memory, and the clock and its timers are the test's. What the page hears is read back with the
 * wire's own decoder, and when.
 */
import { describe, expect, it } from "vitest";
import { outputPlayedText, readObjectControl } from "../shared/contracts/wsMedia.ts";
import { mediaSession, type AttachmentSocket } from "./mediaSession.ts";

/** The cushion of audio, in ms, each burst leaves at once: the page's jitter buffer's worth. */
const pacingCushionMs = 60;

type Listener = (event: MessageEvent) => void;

/** What the page got: each control message decoded, and each audio frame by its size. */
type Heard = ReturnType<typeof readObjectControl> | number;

/** The page's attachment in memory: what the session sent it, and when, and a way to send it frames. */
function page(clock: () => number) {
  const sent: Heard[] = [];
  const times: number[] = [];
  let onMessage: Listener | null = null;
  let accepted: string | null = null;
  let closedWith: number | null = null;

  const socket: AttachmentSocket = {
    binaryType: "blob",
    accept: () => {
      accepted = socket.binaryType;
    },
    send: (data) => {
      sent.push(typeof data === "string" ? readObjectControl(data) : data.byteLength);
      times.push(clock());
    },
    close: (code) => {
      closedWith = code ?? null;
    },
    addEventListener: (_type, listener) => {
      onMessage = listener;
    },
  };

  return {
    socket,
    sent,
    times,
    accepted: () => accepted,
    closedWith: () => closedWith,
    frame: (data: ArrayBuffer | string) => onMessage?.(new MessageEvent("message", { data })),
  };
}

/** A second of 24 kHz PCM16: fifty 20 ms frames of 960 bytes. */
const second = () => new Uint8Array(48_000);

/** What the page heard, each run of audio frames as their count. */
function summary(sent: readonly Heard[]): readonly (Heard | { frames: number })[] {
  const summarized: (Heard | { frames: number })[] = [];

  for (const heard of sent) {
    const last = summarized.at(-1);

    if (typeof heard !== "number") summarized.push(heard);
    else if (typeof last === "object" && last !== null && "frames" in last) last.frames += 1;
    else summarized.push({ frames: 1 });
  }

  return summarized;
}

function session() {
  let now = 10_000;
  const timers: { at: number; tick: () => void }[] = [];
  const input: number[] = [];
  const played: (readonly [string, number | null])[] = [];

  const media = mediaSession({
    now: () => now,
    after: (delayMs, tick) => timers.push({ at: now + delayMs, tick }),
    input: (pcm) => input.push(pcm.byteLength),
    played: (outputId, driftMs) => played.push([outputId, driftMs]),
  });

  const attachment = page(() => now);
  media.attach(attachment.socket);

  return {
    media,
    attachment,
    input,
    played,
    /** The clock moves to `ms`, each timer due by then firing at its own time, in order. */
    at: (ms: number) => {
      for (;;) {
        timers.sort((left, right) => left.at - right.at);
        const [due] = timers;

        if (due === undefined || due.at > ms) break;
        timers.shift();
        now = Math.max(now, due.at);
        due.tick();
      }

      now = ms;
    },
  };
}

describe("the Run's media session over ws-media-v1", () => {
  it("accepts one attachment, reading its binary frames as ArrayBuffer", () => {
    const { media, attachment } = session();

    expect(attachment.accepted()).toBe("arraybuffer");
    expect(media.attach(page(() => 0).socket)).toBe(false);
  });

  it("drops the participant's audio until the Run is live, then hands each frame over", () => {
    const { media, attachment, input } = session();
    attachment.frame(new ArrayBuffer(640));
    expect(input).toEqual([]);

    media.markLive();
    attachment.frame(new ArrayBuffer(640));
    attachment.frame(new ArrayBuffer(640));
    expect(input).toEqual([640, 640]);
  });

  it("plays one output at a time, each frame from the playhead, and ends it at its PlaybackEnd", () => {
    const { media, attachment, at } = session();

    expect(media.openOutput("reply-1")).toBe(true);
    expect(media.sendAudio("reply-1", second())).toEqual({ startsAt: 10_000, endsAt: 11_000 });
    at(10_200);
    // Sent faster than real time: the frame plays once the one before it ended.
    expect(media.sendAudio("reply-1", second())).toEqual({ startsAt: 11_000, endsAt: 12_000 });
    expect(media.endOutput("reply-1")).toBe(12_000);
    // Once ended, the output holds no slot: its later audio is not sent.
    expect(media.sendAudio("reply-1", second())).toBeNull();
    at(13_000);
    expect(media.openOutput("reply-2")).toBe(true);
    // Once the playhead is behind, a frame plays from now.
    expect(media.sendAudio("reply-2", second())).toEqual({ startsAt: 13_000, endsAt: 14_000 });
    at(14_000);

    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: 100 },
      { type: "output.ended", outputId: "reply-1", chunkCount: 100 },
      { type: "output.started", outputId: "reply-2" },
      { frames: 50 },
    ]);
  });

  it("paces the audio at real time: a cushion of frames at once, then a 20 ms frame every 20 ms", () => {
    const { media, attachment, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.sendAudio("reply-1", second());
    media.endOutput("reply-1");

    // The cushion leaves at once: the frames that start playing within it.
    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: pacingCushionMs / 20 + 1 },
    ]);
    at(10_500);
    expect(attachment.sent.filter((heard) => heard === 960)).toHaveLength(29);
    // Each frame leaves the cushion before it starts playing, by the playhead.
    expect(attachment.times.slice(1, 30)).toEqual(
      Array.from({ length: 29 }, (_, frame) => 10_000 + Math.max(0, frame * 20 - pacingCushionMs)),
    );
    at(12_000);
    expect(summary(attachment.sent).at(-1)).toEqual({
      type: "output.ended",
      outputId: "reply-1",
      chunkCount: 100,
    });
    // The output ended after its last frame left: nothing more is due.
    expect(attachment.times.at(-1)).toBe(10_000 + 1980 - pacingCushionMs);
  });

  it("starts the next output only after the queued frames of the one before it", () => {
    const { media, attachment, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.endOutput("reply-1");
    expect(media.openOutput("farewell")).toBe(true);
    media.sendAudio("farewell", second());
    at(10_100);
    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: 9 },
    ]);

    at(12_000);
    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: 50 },
      { type: "output.ended", outputId: "reply-1", chunkCount: 50 },
      { type: "output.started", outputId: "farewell" },
      { frames: 50 },
    ]);
  });

  it("refuses an output while another with audio is unsettled, and lets one with none be followed", () => {
    const { media, attachment, at } = session();
    media.openOutput("finish");
    expect(media.openOutput("farewell")).toBe(true);
    media.sendAudio("farewell", second());
    expect(media.openOutput("reply-3")).toBe(false);
    expect(media.sendAudio("reply-3", second())).toBeNull();
    expect(media.endOutput("farewell")).toBe(11_000);
    at(11_000);

    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "finish" },
      { type: "output.started", outputId: "farewell" },
      { frames: 50 },
      { type: "output.ended", outputId: "farewell", chunkCount: 50 },
    ]);
  });

  it("cuts an output: the page clears it, its queued and later audio is dropped, and the playhead stops at the cut", () => {
    const { media, attachment, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.sendAudio("reply-1", second());
    at(10_400);

    expect(media.cancelOutput("reply-1")).toBe(400);
    expect(media.sendAudio("reply-1", second())).toBeNull();
    // Cut once only: the page heard it.
    expect(media.cancelOutput("reply-1")).toBe(400);
    media.openOutput("reply-2");
    expect(media.sendAudio("reply-2", second())).toEqual({ startsAt: 10_400, endsAt: 11_400 });
    at(11_400);

    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      // The frames that left before the cut: those starting by its time and the cushion after it.
      { frames: (400 + pacingCushionMs) / 20 + 1 },
      { type: "output.cancelled", outputId: "reply-1" },
      { type: "output.started", outputId: "reply-2" },
      { frames: 50 },
    ]);
  });

  it("cuts an output the page was not told of yet: it hears nothing of it", () => {
    const { media, attachment, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.endOutput("reply-1");
    media.openOutput("reply-2");
    media.sendAudio("reply-2", second());
    media.cancelOutput("reply-2");
    at(12_000);

    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: 50 },
      { type: "output.ended", outputId: "reply-1", chunkCount: 50 },
    ]);
  });

  it("reports a cut output's played time up to its end, and none for an output with no audio", () => {
    const { media, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.endOutput("reply-1");
    at(15_000);
    expect(media.cancelOutput("reply-1")).toBe(1_000);

    media.openOutput("reply-2");
    expect(media.cancelOutput("reply-2")).toBe(0);
  });

  it("fails an output: the page clears it with the failure's code, and its later audio is dropped", () => {
    const { media, attachment, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.failOutput("reply-1", "speech_output_failed");
    at(11_000);

    expect(media.sendAudio("reply-1", second())).toBeNull();
    expect(media.openOutput("reply-2")).toBe(true);
    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: pacingCushionMs / 20 + 1 },
      { type: "output.failed", outputId: "reply-1", code: "speech_output_failed" },
      { type: "output.started", outputId: "reply-2" },
    ]);
  });

  it("reports the page's output.played with its drift from the playhead's end, a diagnostic only", () => {
    const { media, attachment, played, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.endOutput("reply-1");
    at(11_150);
    attachment.frame(outputPlayedText("reply-1"));
    attachment.frame(outputPlayedText("never-sent"));
    attachment.frame("not a control message");

    expect(played).toEqual([
      ["reply-1", 150],
      ["never-sent", null],
    ]);
  });

  it("closes gracefully: what is queued goes first, then media.ending, and it hears and sends nothing more", () => {
    const { media, attachment, input, played, at } = session();
    media.markLive();
    media.openOutput("farewell");
    media.sendAudio("farewell", second());
    media.endOutput("farewell");
    media.close("graceful_agent_completion");

    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "farewell" },
      { frames: 50 },
      { type: "output.ended", outputId: "farewell", chunkCount: 50 },
      { type: "media.ending", strategy: "graceful_agent_completion" },
    ]);
    expect(attachment.closedWith()).toBe(1000);
    at(12_000);
    attachment.frame(new ArrayBuffer(640));
    attachment.frame(outputPlayedText("farewell"));
    expect(media.sendAudio("farewell", second())).toBeNull();
    expect(media.attach(page(() => 0).socket)).toBe(false);
    expect([input, played, attachment.sent.length]).toEqual([[], [], 53]);
  });

  it("closes on a hard stop: what is queued is dropped, and media.ending says so", () => {
    const { media, attachment, at } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.close("hard_stop");
    at(12_000);

    expect(summary(attachment.sent)).toEqual([
      { type: "output.started", outputId: "reply-1" },
      { frames: pacingCushionMs / 20 + 1 },
      { type: "media.ending", strategy: "hard_stop" },
    ]);
  });

  it("closes with no strategy announcing none, which the page reads as a hard stop", () => {
    const { media, attachment } = session();
    media.close();

    expect(attachment.sent).toEqual([]);
    expect(attachment.closedWith()).toBe(1000);
  });

  it("sends a page that has not attached nothing, and writes none of its audio", () => {
    const media = mediaSession({
      now: () => 0,
      after: () => undefined,
      input: () => undefined,
      played: () => undefined,
    });

    expect(media.openOutput("reply-1")).toBe(true);
    expect(media.sendAudio("reply-1", second())).toBeNull();
    expect(media.endOutput("reply-1")).toBeNull();
  });
});
