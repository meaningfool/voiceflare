/**
 * The Run's media session over `ws-media-v1`: the page's attachment is a server-side WebSocket in
 * memory, and the clock is the test's. What the page hears is read back with the wire's own
 * decoder.
 */
import { describe, expect, it } from "vitest";
import { outputPlayedText, readObjectControl } from "../shared/contracts/wsMedia.ts";
import { mediaSession, type AttachmentSocket } from "./mediaSession.ts";

type Listener = (event: MessageEvent) => void;

/** What the page got: each control message decoded, and each audio frame by its size. */
type Heard = ReturnType<typeof readObjectControl> | number;

/** The page's attachment in memory: what the session sent it, and a way to send it frames. */
function page() {
  const sent: Heard[] = [];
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
    accepted: () => accepted,
    closedWith: () => closedWith,
    frame: (data: ArrayBuffer | string) => onMessage?.(new MessageEvent("message", { data })),
  };
}

/** A second of 24 kHz PCM16. */
const second = () => new Uint8Array(48_000);

function session() {
  let now = 10_000;
  const input: number[] = [];
  const played: (readonly [string, number | null])[] = [];

  const media = mediaSession({
    now: () => now,
    input: (pcm) => input.push(pcm.byteLength),
    played: (outputId, driftMs) => played.push([outputId, driftMs]),
  });

  const attachment = page();
  media.attach(attachment.socket);

  return {
    media,
    attachment,
    input,
    played,
    at: (ms: number) => {
      now = ms;
    },
  };
}

describe("the Run's media session over ws-media-v1", () => {
  it("accepts one attachment, reading its binary frames as ArrayBuffer", () => {
    const { media, attachment } = session();

    expect(attachment.accepted()).toBe("arraybuffer");
    expect(media.attach(page().socket)).toBe(false);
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

    expect(attachment.sent).toEqual([
      { type: "output.started", outputId: "reply-1" },
      48_000,
      48_000,
      { type: "output.ended", outputId: "reply-1", chunkCount: 2 },
      { type: "output.started", outputId: "reply-2" },
      48_000,
    ]);
  });

  it("refuses an output while another with audio is unsettled, and lets one with none be followed", () => {
    const { media, attachment } = session();
    media.openOutput("finish");
    expect(media.openOutput("farewell")).toBe(true);
    media.sendAudio("farewell", second());
    expect(media.openOutput("reply-3")).toBe(false);
    expect(media.sendAudio("reply-3", second())).toBeNull();
    expect(media.endOutput("farewell")).toBe(11_000);

    expect(attachment.sent).toEqual([
      { type: "output.started", outputId: "finish" },
      { type: "output.started", outputId: "farewell" },
      48_000,
      { type: "output.ended", outputId: "farewell", chunkCount: 1 },
    ]);
  });

  it("cuts an output: the page clears it, its later audio is dropped, and the playhead stops at the cut", () => {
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

    expect(attachment.sent).toEqual([
      { type: "output.started", outputId: "reply-1" },
      48_000,
      48_000,
      { type: "output.cancelled", outputId: "reply-1" },
      { type: "output.started", outputId: "reply-2" },
      48_000,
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
    const { media, attachment } = session();
    media.openOutput("reply-1");
    media.sendAudio("reply-1", second());
    media.failOutput("reply-1", "speech_output_failed");

    expect(media.sendAudio("reply-1", second())).toBeNull();
    expect(media.openOutput("reply-2")).toBe(true);
    expect(attachment.sent).toEqual([
      { type: "output.started", outputId: "reply-1" },
      48_000,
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

  it("closes with media.ending as its last control frame, then hears and sends nothing more", () => {
    const { media, attachment, input, played } = session();
    media.markLive();
    media.openOutput("farewell");
    media.close("graceful_agent_completion");

    expect(attachment.sent).toEqual([
      { type: "output.started", outputId: "farewell" },
      { type: "media.ending", strategy: "graceful_agent_completion" },
    ]);
    expect(attachment.closedWith()).toBe(1000);
    attachment.frame(new ArrayBuffer(640));
    attachment.frame(outputPlayedText("farewell"));
    expect(media.sendAudio("farewell", second())).toBeNull();
    expect(media.attach(page().socket)).toBe(false);
    expect([input, played]).toEqual([[], []]);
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
      input: () => undefined,
      played: () => undefined,
    });

    expect(media.openOutput("reply-1")).toBe(true);
    expect(media.sendAudio("reply-1", second())).toBeNull();
    expect(media.endOutput("reply-1")).toBeNull();
  });
});
