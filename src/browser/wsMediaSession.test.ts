// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { CaptureFramer } from "./pcm";
import { FakeWsMedia } from "./testing/fakeWsMedia";
import { afterPromises, ManualClock } from "./testing/manualClock";
import { WsMediaSession } from "./wsMediaSession";

/** A session on the page's media in memory, its timers on a clock the test moves. */
function harness(interruption: "allowed" | "not_allowed") {
  const media = new FakeWsMedia();
  const time = new ManualClock();
  const settled: string[] = [];
  const disposed: string[] = [];

  const session = new WsMediaSession({
    interruption,
    ports: media.ports,
    clock: time.clock,
    onPlaybackSettled: () => settled.push("settled"),
    onDisposed: () => disposed.push("disposed"),
  });

  return {
    session,
    time,
    settled,
    disposed,
    microphone: media.microphone,
    attachment: media.attachment,
    audio: media.audio,
    media,
  };
}

/** A live session: prepared, attached and permitted to start. */
async function live(interruption: "allowed" | "not_allowed") {
  const parts = harness(interruption);
  await parts.session.prepare();
  await parts.session.attach("ws://lab.test/_api/runtime/runs/run-1/media", "A".repeat(43));
  parts.session.setStartupDisposition("succeeded");

  return parts;
}

describe("the page's ws-media-v1 session", () => {
  it("offers the Run's attachment token as a subprotocol beside ws-media-v1, and keeps it out of the URL", async () => {
    const { media } = await live("allowed");

    expect(media.socketUrls).toEqual(["ws://lab.test/_api/runtime/runs/run-1/media"]);
    expect(media.socketProtocols).toEqual([["ws-media-v1", `ws-media-token.${"A".repeat(43)}`]]);
  });

  it("asks for arraybuffer frames, sends each captured frame once attached, and goes live with its microphone on", async () => {
    const { session, attachment, audio, microphone } = await live("not_allowed");

    expect(attachment.binaryType).toBe("arraybuffer");
    expect(session.liveReady).toBe(true);
    expect(microphone.track.enabled).toBe(true);
    audio.frame(new ArrayBuffer(640));
    expect(attachment.sent).toEqual([640]);
  });

  it("not allowed: switches the microphone off while an output plays here, and back on once it drained, saying it played", async () => {
    const { attachment, audio, microphone, time } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    expect(microphone.track.enabled).toBe(false);
    attachment.audio(1);
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "reply-1", chunkCount: 2 });

    // Its two seconds play back to back, from just after it started.
    expect(audio.played.map(({ at }) => at)).toEqual([0.06, 1.06]);
    time.advance(2_000);
    expect(microphone.track.enabled).toBe(false);
    time.advance(100);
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
    const { attachment, audio, microphone, time } = await live("not_allowed");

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
    // The reply drained, as the session's clock says: the farewell still plays.
    time.advance(1_100);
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
    const { attachment, audio, settled, time } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "closing" });
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "closing", chunkCount: 1 });
    attachment.control({ type: "media.ending", strategy: "graceful_agent_completion" });
    attachment.dropped();

    expect(audio.inPage).toBe(true);
    expect(audio.played[0]?.stopped).toBe(false);
    time.advance(1_100);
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

describe("the session's clock", () => {
  it("cancels a cancelled output's drain on its clock, so it never reports that output played", async () => {
    const { attachment, time } = await live("not_allowed");

    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "reply-1", chunkCount: 1 });
    expect(time.pending).toBe(1);
    attachment.control({ type: "output.cancelled", outputId: "reply-1" });

    expect(time.pending).toBe(0);
    time.advance(5_000);
    expect(attachment.sent).toEqual([]);
  });

  it("retries the media-ready report every 500 ms on its clock, until Lab takes it", async () => {
    const { session, time } = await live("not_allowed");
    const answers = [false, false, true];
    const reports: number[] = [];

    session.setMediaReadyTransport(() => {
      reports.push(time.clock.now());

      return Promise.resolve(answers.shift() ?? false);
    });
    await time.advanceAsync(5_000);

    expect(reports).toEqual([0, 500, 1_000]);
    // Taken: neither a retry nor the readiness deadline is left on the clock.
    expect(time.pending).toBe(0);
  });

  it("stops retrying the media-ready report at its 15 s bound", async () => {
    const { session, time } = await live("not_allowed");
    let reports = 0;

    session.setMediaReadyTransport(() => {
      reports += 1;

      return Promise.resolve(false);
    });
    await time.advanceAsync(15_000);
    const bounded = reports;
    await time.advanceAsync(5_000);

    // Its reports at 0 to 14.5 s: the bound falls due before the retry set for the same moment.
    expect(bounded).toBe(30);
    expect(reports).toBe(bounded);
    expect(time.pending).toBe(0);
  });

  it("disposes itself 25 s after an Ending on its clock, closing the attachment and the audio", async () => {
    const { session, attachment, audio, disposed, time } = await live("not_allowed");

    session.beginEnding("graceful_agent_completion");
    time.advance(24_999);
    expect(disposed).toEqual([]);
    time.advance(1);

    expect(disposed).toEqual(["disposed"]);
    expect(attachment.closed).toEqual({ code: 1000, reason: "participation_ended" });
    expect(audio.closed).toBe(true);
    expect(time.pending).toBe(0);
  });

  it("leaves no timer on its clock once disposed", async () => {
    const { session, attachment, time } = await live("not_allowed");

    session.setMediaReadyTransport(() => Promise.resolve(false));
    attachment.control({ type: "output.started", outputId: "reply-1" });
    attachment.audio(1);
    attachment.control({ type: "output.ended", outputId: "reply-1", chunkCount: 1 });
    session.beginEnding("graceful_agent_completion");
    // The Ending ended the readiness's bound: the report in flight's timeout, the output's drain
    // and the cleanup are left.
    expect(time.pending).toBe(3);
    session.dispose();
    // The report in flight settles, aborted, and its timeout with it.
    await afterPromises();

    expect(time.pending).toBe(0);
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
