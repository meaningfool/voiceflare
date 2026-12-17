/**
 * Gemini Live's driver between its two sockets: the page's attachment, a server-side WebSocket in
 * memory that the driver's media session holds, and Gemini's session, through a connection in memory that hands the driver Gemini's
 * events and keeps what the driver sends. The clock is the test's.
 */
import { Effect, Redacted } from "effect";
import { describe, expect, it } from "vitest";
import type { GeminiLiveConnection } from "../../../providers/geminiLive/connection.ts";

type GeminiListener = Parameters<GeminiLiveConnection["open"]>[0]["listener"];
import type { GeminiClientMessage, GeminiEvent } from "../../../providers/geminiLive/wire.ts";
import type { AttachmentSocket } from "../../../media/mediaSession.ts";
import { geminiLiveDriver } from "./driver.ts";
import type { GeminiLiveRaw } from "./messages.ts";

type Listener = (event: MessageEvent) => void;

/** The page's attachment in memory: what the driver sent it, and a way to send it frames. */
function page() {
  const sent: (string | number)[] = [];
  let onMessage: Listener | null = null;
  let closedWith: number | null = null;

  const socket: AttachmentSocket = {
    binaryType: "blob",
    accept: () => undefined,
    send: (data) => {
      sent.push(typeof data === "string" ? data : data.byteLength);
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
    closedWith: () => closedWith,
    frame: (data: ArrayBuffer | string) => onMessage?.(new MessageEvent("message", { data })),
  };
}

/** Gemini's session in memory: what the driver sent, and Gemini's events to hand it. */
function gemini() {
  const sent: GeminiClientMessage[] = [];
  let listener: GeminiListener | null = null;
  let closed = false;

  const connection: GeminiLiveConnection = {
    open: (input) =>
      Effect.sync(() => {
        listener = input.listener;

        return {
          ok: true as const,
          link: {
            send: (message) => {
              sent.push(message);

              return true;
            },
            close: () => {
              closed = true;
            },
          },
        };
      }),
    modelVersion: () => Effect.succeed("test"),
  };

  return {
    connection,
    sent,
    closed: () => closed,
    events: (...events: readonly GeminiEvent[]) => listener?.frame(events, ["serverContent"]),
  };
}

const settings = {
  voiceName: "Kore",
  languageCode: "en-US" as const,
  turns: {
    activityHandling: "NO_INTERRUPTION" as const,
    endOfSpeechSensitivity: "END_SENSITIVITY_LOW" as const,
    silenceDurationMs: 2_000,
  },
};

/** A second of 24 kHz PCM16. */
const second = () => new Uint8Array(48_000);

/**
 * The 20 ms frames of the media session's 60 ms cushion, which leave as a stretch of audio is
 * written: those that start playing within it.
 */
const cushion = Array.from({ length: 4 }, () => 960);

function driven() {
  let now = 10_000;
  const delivered: GeminiLiveRaw[] = [];
  const provider = gemini();
  const attachment = page();

  const driver = geminiLiveDriver(
    provider.connection,
    {
      deliver: (raw) => delivered.push(raw),
      queue: (raw) => delivered.push(raw),
      now: () => now,
      // The clock never moves on by itself: only the media session's cushion leaves.
      after: () => undefined,
      strategy: () => "graceful_agent_completion",
      observeFrame: () => undefined,
      observeTurn: () => undefined,
      observePlayed: () => undefined,
      observeLost: () => undefined,
    },
    () => "session-1",
  );

  Effect.runSync(
    driver.open({ instructions: "<i>" }, settings, Redacted.make("key"), Number.MAX_SAFE_INTEGER),
  );

  return {
    driver,
    provider,
    attachment,
    delivered,
    at: (ms: number) => {
      now = ms;
    },
  };
}

describe("Gemini Live's driver", () => {
  it("sends the setup, and reports the session ready once Gemini completed it and the page attached", () => {
    const { driver, provider, attachment, delivered } = driven();

    expect(Object.keys(provider.sent[0] ?? {})).toEqual(["setup"]);
    provider.events({ kind: "setup_complete" });
    expect(delivered).toEqual([]);
    expect(driver.attach(attachment.socket)).toBe(true);
    expect(attachment.socket.binaryType).toBe("arraybuffer");
    expect(delivered).toEqual([{ type: "session.ready", sessionId: "session-1" }]);
    expect(driver.attach(page().socket)).toBe(false);
  });

  it("drops the page's audio until the Run is live, then sends each frame to Gemini", () => {
    const { driver, provider, attachment } = driven();
    driver.attach(attachment.socket);
    attachment.frame(new ArrayBuffer(640));
    expect(provider.sent.length).toBe(1);

    driver.command({ op: "listen", on: true });
    attachment.frame(new ArrayBuffer(640));
    expect(provider.sent.slice(1).map((message) => Object.keys(message))).toEqual([
      ["realtimeInput"],
    ]);
  });

  it("gives Gemini the tools, and removes them, when told to", () => {
    const { driver, provider } = driven();
    driver.command({ op: "tools_on", tools: [{ name: "finish", description: "<finish>" }] });
    driver.command({ op: "tools_off" });

    expect(provider.sent.slice(1)).toEqual([
      {
        contextUpdate: {
          tools: {
            tools: [
              {
                functionDeclarations: [
                  { name: "finish", description: "<finish>", behavior: "BLOCKING" },
                ],
              },
            ],
          },
        },
      },
      { contextUpdate: { tools: { tools: [] } } },
    ]);
  });

  it("numbers Gemini's turns, plays a turn's audio only once opened, and times its end on the playhead", () => {
    const { driver, provider, attachment, delivered, at } = driven();
    driver.attach(attachment.socket);
    delivered.length = 0;

    provider.events({ kind: "output_transcript", text: "Hello" }, { kind: "audio", pcm: second() });
    driver.command({ op: "open_output", outputId: "reply-1", turn: 1 });
    at(10_200);
    provider.events(
      { kind: "output_transcript", text: " there" },
      { kind: "audio", pcm: second() },
    );
    provider.events({ kind: "turn_complete", usage: null });

    expect(delivered).toEqual([
      { type: "model.turn", turn: 1 },
      { type: "model.transcript", turn: 1, text: "Hello", audioMs: 0 },
      { type: "model.transcript", turn: 1, text: " there", audioMs: 1_000 },
      { type: "model.audio", turn: 1, startsAt: 10_200 },
      {
        type: "model.turn_complete",
        turn: 1,
        audioMs: 2_000,
        playbackEndsAt: 11_200,
        usage: { status: "invalid" },
        outputTokens: null,
      },
    ]);
    // The page got the output's start and its second second's first frames: the first came
    // before it opened.
    expect(attachment.sent).toEqual([
      JSON.stringify({ type: "output.started", outputId: "reply-1" }),
      ...cushion,
    ]);
  });

  it("plays the next turn's output after a turn that ended with no audio, as a finish call's does", () => {
    const { driver, provider, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    provider.events({ kind: "tool_call", id: "call-1", name: "finish" });
    driver.command({ op: "open_output", outputId: "turn-1", turn: 1 });
    provider.events({ kind: "turn_complete", usage: null });
    provider.events({ kind: "audio", pcm: second() });
    driver.command({ op: "open_output", outputId: "closing", turn: 2 });
    provider.events({ kind: "audio", pcm: second() });
    provider.events({ kind: "turn_complete", usage: null });

    expect(delivered.filter((raw) => raw.type === "model.turn_complete")).toEqual([
      expect.objectContaining({ turn: 1, playbackEndsAt: null }),
      expect.objectContaining({ turn: 2, audioMs: 2_000, playbackEndsAt: 11_000 }),
    ]);
    expect(attachment.sent).toEqual([
      JSON.stringify({ type: "output.started", outputId: "turn-1" }),
      JSON.stringify({ type: "output.started", outputId: "closing" }),
      ...cushion,
    ]);
  });

  it("clears a cancelled output at the page and drops the rest of its audio", () => {
    const { driver, provider, attachment } = driven();
    driver.attach(attachment.socket);
    provider.events({ kind: "audio", pcm: second() });
    driver.command({ op: "open_output", outputId: "turn-1", turn: 1 });
    provider.events({ kind: "audio", pcm: second() });
    driver.command({ op: "cancel_output", outputId: "turn-1" });
    provider.events({ kind: "audio", pcm: second() });

    expect(attachment.sent).toEqual([
      JSON.stringify({ type: "output.started", outputId: "turn-1" }),
      ...cushion,
      JSON.stringify({ type: "output.cancelled", outputId: "turn-1" }),
    ]);
  });

  it("answers each Ending operation at once, and its release tells the page how the media ends before closing both sockets", () => {
    const { driver, provider, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    delivered.length = 0;
    driver.command({
      op: "ending",
      directiveId: "ending:release_session#1",
      operation: "release_session",
      outputId: null,
    });

    expect(delivered).toEqual([
      { type: "ending.answered", directiveId: "ending:release_session#1" },
    ]);
    expect(attachment.sent).toEqual([
      JSON.stringify({ type: "media.ending", strategy: "graceful_agent_completion" }),
    ]);
    expect(attachment.closedWith()).toBe(1000);
    expect(provider.closed()).toBe(true);
  });

  it("reports Gemini's goAway as the session lost", () => {
    const { driver, provider, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    delivered.length = 0;
    provider.events({ kind: "go_away" });

    expect(delivered).toEqual([{ type: "session.lost", code: "gemini_go_away" }]);
  });
});
