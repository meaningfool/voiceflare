// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WsMediaObjectControl } from "../../../../worker/shared/contracts/wsMedia.ts";
import { FakeMicrophone } from "../../../browser/testing/fakeBrowserMedia";
import { CaptureFramer } from "./pcm";
import { WsMediaSession, type WsMediaAudio, type WsMediaPorts } from "./wsMediaSession";

type Listener = (event: Event) => void;

/** The Run's media attachment in memory: what the page sent, and frames the object sends it. */
class FakeAttachment {
  binaryType: BinaryType = "blob";
  readyState = 0;
  readonly sent: (string | number)[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  send(data: string | ArrayBuffer): void {
    this.sent.push(typeof data === "string" ? data : data.byteLength);
  }

  close(): void {
    this.readyState = 3;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", new Event("open"));
  }

  control(message: WsMediaObjectControl): void {
    this.emit("message", new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  audio(seconds: number): void {
    const data = new ArrayBuffer(Math.round(seconds * 24_000) * 2);
    this.emit("message", new MessageEvent("message", { data }));
  }

  dropped(): void {
    this.readyState = 3;
    this.emit("close", new Event("close"));
  }
}

/** The page's audio in memory, on a clock the test moves: what plays, and when it stops. */
class FakeAudio {
  time = 0;
  inPage = true;
  readonly played: { at: number; seconds: number; stopped: boolean }[] = [];
  frame: (pcm: ArrayBuffer) => void = () => undefined;

  readonly audio: WsMediaAudio = {
    now: () => this.time,
    play: (samples, at) => {
      const entry = { at, seconds: samples.length / 24_000, stopped: false };
      this.played.push(entry);

      return {
        seconds: entry.seconds,
        stop: () => {
          entry.stopped = true;
        },
      };
    },
    remove: () => {
      this.inPage = false;
    },
    close: () => undefined,
  };
}

function harness(interruption: "allowed" | "not_allowed") {
  const microphone = new FakeMicrophone();
  const attachment = new FakeAttachment();
  const audio = new FakeAudio();
  const settled: string[] = [];

  const ports: WsMediaPorts = {
    getUserMedia: () => Promise.resolve(microphone),
    openAudio: (_stream, frame) => {
      audio.frame = frame;

      return Promise.resolve(audio.audio);
    },
    openSocket: () => attachment,
  };

  const session = new WsMediaSession({
    interruption,
    ports,
    onPlaybackSettled: () => settled.push("settled"),
  });

  return { session, microphone, attachment, audio, settled };
}

/** A live session: prepared, attached and permitted to start. */
async function live(interruption: "allowed" | "not_allowed") {
  const parts = harness(interruption);
  await parts.session.prepare();
  const attached = parts.session.attach("ws://lab.test/_api/runtime/runs/run-1/media");
  parts.attachment.open();
  await attached;
  parts.session.setStartupDisposition("succeeded");

  return parts;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the page's ws-media-v1 session", () => {
  it("asks for arraybuffer frames, sends each captured frame once attached, and goes live with its microphone on", async () => {
    const { session, attachment, audio, microphone } = await live("not_allowed");

    expect(attachment.binaryType).toBe("arraybuffer");
    expect(session.liveReady).toBe(true);
    expect(microphone.track.enabled).toBe(true);
    audio.frame(new ArrayBuffer(640));
    expect(attachment.sent).toEqual([640]);
  });

  it("not allowed: switches the microphone off while an output plays here, and back on once it drained, saying it played", async () => {
    vi.useFakeTimers();
    const { attachment, audio, microphone } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    expect(microphone.track.enabled).toBe(false);
    attachment.audio(1);
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "reply-1", chunkCount: 2 });

    // Its two seconds play back to back, from just after it started.
    expect(audio.played.map(({ at }) => at)).toEqual([0.06, 1.06]);
    vi.advanceTimersByTime(2_000);
    expect(microphone.track.enabled).toBe(false);
    vi.advanceTimersByTime(100);
    expect(microphone.track.enabled).toBe(true);
    expect(attachment.sent).toEqual([
      JSON.stringify({ type: "output.played", outputId: "reply-1" }),
    ]);
  });

  it("allowed: keeps the microphone on while the agent speaks", async () => {
    const { attachment, microphone } = await live("allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    expect(microphone.track.enabled).toBe(true);
  });

  it("clears a cancelled output at once and drops its later audio", async () => {
    const { attachment, audio, microphone } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    attachment.control({ type: "output.cancelled", outputId: "reply-1" });
    attachment.audio(1);

    expect(audio.played).toEqual([{ at: 0.06, seconds: 1, stopped: true }]);
    expect(microphone.track.enabled).toBe(true);
  });

  it("lets an ended output play out its tail when the next starts, and plays the next after it", async () => {
    vi.useFakeTimers();
    const { attachment, audio, microphone } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "reply-1", chunkCount: 1 });
    // The page's clock moves on to the reply's last 60 ms, its jitter tail, as the farewell starts.
    audio.time = 1;
    attachment.control({ type: "output.started", outputId: "closing" });
    attachment.audio(1);

    expect(audio.played).toEqual([
      { at: 0.06, seconds: 1, stopped: false },
      { at: 1.06, seconds: 1, stopped: false },
    ]);
    expect(microphone.track.enabled).toBe(false);
    // The reply drained, as the page's timer for it says: the farewell still plays.
    vi.advanceTimersByTime(1_100);
    expect(attachment.sent).toEqual([
      JSON.stringify({ type: "output.played", outputId: "reply-1" }),
    ]);
    expect(microphone.track.enabled).toBe(false);

    // A Stop still silences both.
    attachment.control({ type: "output.cancelled", outputId: "closing" });
    expect(audio.played.map(({ stopped }) => stopped)).toEqual([false, true]);
  });

  it("cuts an output that never ended when the next starts", async () => {
    const { attachment, audio } = await live("allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    attachment.control({ type: "output.started", outputId: "reply-2" });

    expect(audio.played).toEqual([{ at: 0.06, seconds: 1, stopped: true }]);
  });

  it("Stop silences the page at once: its playback leaves the page and its microphone stops", async () => {
    const { session, attachment, audio, microphone } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    session.beginEnding("hard_stop");

    expect(audio.inPage).toBe(false);
    expect(audio.played.every(({ stopped }) => stopped)).toBe(true);
    expect(microphone.track.readyState).toBe("ended");
  });

  it("a graceful ending lets what the page received finish playing, then settles", async () => {
    vi.useFakeTimers();
    const { attachment, audio, settled } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "closing" });
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "closing", chunkCount: 1 });
    attachment.control({ type: "media.ending", strategy: "graceful_agent_completion" });
    attachment.dropped();

    expect(audio.inPage).toBe(true);
    expect(audio.played[0]?.stopped).toBe(false);
    vi.advanceTimersByTime(1_100);
    expect(settled).toEqual(["settled"]);
  });

  it("an attachment that closes with no strategy known is a hard stop", async () => {
    const { attachment, audio } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    attachment.dropped();

    expect(audio.inPage).toBe(false);
  });
});

describe("the capture's framing", () => {
  it("resamples 48 kHz to 16 kHz and cuts 20 ms frames of PCM16 LE", () => {
    const framer = new CaptureFramer(48_000);
    const block = new Float32Array(960).fill(0.5);
    const frames = framer.push(block);

    expect(frames.map((frame) => frame.byteLength)).toEqual([640]);
    expect(new DataView(frames[0] ?? new ArrayBuffer(2)).getInt16(0, true)).toBe(16_384);
  });

  it("carries the samples between blocks, so that 128-sample blocks make whole frames", () => {
    const framer = new CaptureFramer(48_000);
    const frames = Array.from({ length: 30 }, () => framer.push(new Float32Array(128))).flat();

    // 30 blocks of 128 samples at 48 kHz are 80 ms: four 20 ms frames.
    expect(frames.length).toBe(4);
  });
});
