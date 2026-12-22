/**
 * Cascade's driver between the page's attachment, in memory, and Cascade's providers, at their
 * edge: streams in memory that record what they were sent and answer as each provider would. The
 * clock is the test's, and the driver's fibers run on Effect's own runtime.
 */
import { Deferred, Effect, Fiber, Redacted, Stream } from "effect";
import { describe, expect, it } from "vitest";
import type { CascadeConnection } from "../../../providers/cascade/connection.ts";
import type { LanguageModelEvent } from "../../../providers/cascade/languageModel.ts";
import { cascadeRecommendedSettings } from "../../../providers/cascade/settings.ts";
import type { Opening } from "../../../providers/cascade/socket.ts";
import type {
  RecognitionLink,
  RecognitionListener,
  RecognitionPiece,
  SynthesisLink,
  SynthesisListener,
} from "../../../providers/cascade/speech.ts";
import { readObjectControl } from "../../../shared/contracts/wsMedia.ts";
import type { AttachmentSocket } from "../../../media/mediaSession.ts";
import { withFarewell } from "../../designs/api/inputSamples.testing.ts";
import { providerLedDesign } from "../../designs/providerLed/design.ts";
import { cascadeLabel, onCascade } from "../../run/cascade.testing.ts";
import type { Interruption } from "../contract/interruption.ts";
import { cascadeDriver, type DriverPort } from "./driver.ts";
import type { CascadeRaw } from "./messages.ts";

type Recognition = {
  readonly listener: RecognitionListener;
  readonly language: string;
  readonly sent: number[];
  finalized: number;
  closed: boolean;
};

type Synthesis = {
  readonly listener: SynthesisListener;
  readonly texts: string[];
  ended: boolean;
  cancelled: boolean;
};

/** Cascade's providers in memory: each stream opens once the test lets it. */
function providers(script: () => Stream.Stream<LanguageModelEvent, never>) {
  const recognitions: Recognition[] = [];
  const syntheses: Synthesis[] = [];
  const openings: Deferred.Deferred<void>[] = [];
  const requests: unknown[] = [];

  const opened = <Link>(link: Link): Effect.Effect<Opening<Link>> =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      openings.push(gate);
      yield* Deferred.await(gate);

      return { ok: true, link };
    });

  const connection: CascadeConnection = {
    openRecognition: (input) => {
      const recognition: Recognition = {
        listener: input.listener,
        language: input.language,
        sent: [],
        finalized: 0,
        closed: false,
      };
      recognitions.push(recognition);
      const link: RecognitionLink = {
        send: (pcm) => {
          recognition.sent.push(pcm.byteLength);

          return true;
        },
        finalize: () => {
          recognition.finalized += 1;

          return true;
        },
        close: () => {
          recognition.closed = true;
        },
      };

      return opened(link);
    },
    openSynthesis: (input) => {
      const synthesis: Synthesis = {
        listener: input.listener,
        texts: [],
        ended: false,
        cancelled: false,
      };
      syntheses.push(synthesis);
      const link: SynthesisLink = {
        text: (piece) => {
          synthesis.texts.push(piece);

          return true;
        },
        end: () => {
          synthesis.ended = true;

          return true;
        },
        cancel: () => {
          synthesis.cancelled = true;
        },
      };

      return opened(link);
    },
    respond: (input) => {
      requests.push(input.request);

      return script();
    },
  };

  return {
    connection,
    recognitions,
    syntheses,
    requests,
    /** Lets every stream waiting to open open. */
    open: () => {
      for (const gate of openings.splice(0)) Effect.runSync(Deferred.succeed(gate, undefined));
    },
  };
}

/** The page's attachment in memory: what it heard, and a way to send it frames. */
function page() {
  const heard: (string | number)[] = [];
  let onMessage: ((event: MessageEvent) => void) | null = null;

  const socket: AttachmentSocket = {
    binaryType: "blob",
    accept: () => undefined,
    send: (data) => {
      heard.push(
        typeof data === "string" ? (readObjectControl(data)?.type ?? "unknown") : data.byteLength,
      );
    },
    close: () => undefined,
    addEventListener: (_type, listener) => {
      onMessage = listener;
    },
  };

  return {
    socket,
    heard,
    frame: () => onMessage?.(new MessageEvent("message", { data: new ArrayBuffer(640) })),
  };
}

/** Half a second of 24 kHz PCM16. */
const halfSecond = () => new Uint8Array(24_000);

/** Lets the driver's fibers run as far as they can. */
const settle = () => Effect.runPromise(Effect.yieldNow);

/** The driver at its providers' edge, for the Run `run` stands for: its inbox and its clock. */
function drivenFor(
  run: Pick<DriverPort, "deliver" | "queue" | "now">,
  script: () => Stream.Stream<LanguageModelEvent, never>,
) {
  const edge = providers(script);
  const attachment = page();

  const driver = cascadeDriver(
    edge.connection,
    {
      ...run,
      // The clock never moves on by itself: only the media session's cushion leaves.
      after: () => undefined,
      fork: (task) => {
        const fiber = Effect.runFork(task);

        return () => {
          Effect.runFork(Fiber.interrupt(fiber));
        };
      },
      strategy: () => "graceful_agent_completion",
      observeRecognitionOpened: () => undefined,
      observeRecognitionClosed: () => undefined,
      observeLost: () => undefined,
      observeRetry: () => undefined,
      observeOutputAudio: () => undefined,
      observePlayed: () => undefined,
    },
    () => "session-1",
  );

  driver.configure({
    keys: {
      speechInput: Redacted.make("soniox-key"),
      languageModel: Redacted.make("cerebras-key"),
      speechOutput: Redacted.make("soniox-key"),
    },
    settings: cascadeRecommendedSettings,
    language: "fr",
  });

  return { driver, edge, attachment };
}

function driven(script: () => Stream.Stream<LanguageModelEvent, never> = () => Stream.empty) {
  const delivered: CascadeRaw[] = [];

  return {
    ...drivenFor(
      {
        deliver: (raw) => delivered.push(raw),
        queue: (raw) => delivered.push(raw),
        now: () => 10_000,
      },
      script,
    ),
    delivered,
  };
}

const reply = (text: string): Stream.Stream<LanguageModelEvent, never> =>
  Stream.fromIterable<LanguageModelEvent>([
    { kind: "text", text },
    { kind: "tool_call", callId: "call-1", name: "finish" },
    { kind: "usage", model: "qwen-3.8-27b", inputTokens: 20, outputTokens: 4 },
  ]);

describe("Cascade's driver", () => {
  it("reports the session ready once the page attached, and accepts one attachment", () => {
    const { driver, attachment, delivered } = driven();

    expect(driver.attach(attachment.socket)).toBe(true);
    expect(delivered).toEqual([{ type: "session.ready", sessionId: "session-1" }]);
    expect(driver.attach(page().socket)).toBe(false);
  });

  it("holds the page's audio while a fresh recognition stream opens, then sends it in order, in the Run's language", async () => {
    const { driver, edge, attachment } = driven();
    driver.attach(attachment.socket);
    attachment.frame();
    driver.command({ op: "listen" });
    attachment.frame();
    attachment.frame();
    await settle();
    expect(edge.recognitions[0]?.sent).toEqual([]);

    edge.open();
    await settle();
    attachment.frame();

    expect(edge.recognitions[0]).toMatchObject({ language: "fr", sent: [640, 640, 640] });
  });

  it("reports the participant's turn from the recognition stream's words, and a finalization's words", async () => {
    const { driver, edge, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    driver.command({ op: "listen" });
    edge.open();
    await settle();
    const listener = edge.recognitions[0]?.listener;
    delivered.length = 0;

    listener?.heard([{ kind: "provisional", text: "Bon" }]);
    listener?.heard([{ kind: "final", text: "Bonjour." }, { kind: "endpoint" }]);
    listener?.heard([{ kind: "final", text: " Je" }]);
    driver.command({
      op: "ending",
      directiveId: "ending:settle_last_answer#1",
      operation: "settle_last_answer",
      outputId: null,
    });
    listener?.heard([{ kind: "final", text: " pense" }, { kind: "finalized" }]);

    expect(edge.recognitions[0]?.finalized).toBe(1);
    expect(delivered).toEqual([
      { type: "input.started" },
      { type: "input.ended", text: "Bonjour." },
      { type: "input.started" },
      { type: "input.finalized", directiveId: "ending:settle_last_answer#1", text: "Je pense" },
    ]);
  });

  it("closes the recognition stream when deafened, settling the audio it was sent", async () => {
    const { driver, edge, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    driver.command({ op: "listen" });
    edge.open();
    await settle();
    attachment.frame();
    delivered.length = 0;
    driver.command({ op: "deafen" });
    attachment.frame();

    expect(edge.recognitions[0]).toMatchObject({ closed: true, sent: [640] });
    expect(delivered).toEqual([
      {
        type: "usage",
        componentRole: "speech_to_text",
        key: "speech_to_text:stream-1",
        usage: {
          status: "valid",
          observations: [
            {
              componentRole: "speech_to_text",
              provider: "soniox",
              model: "stt-rt-v6",
              measure: "input_audio",
              unit: "audio_millisecond",
              quantity: 20,
            },
          ],
        },
      },
    ]);
  });

  it("streams a reply's text to its speech as it comes, plays its audio at the page and reports its end", async () => {
    const { driver, edge, attachment, delivered } = driven(() => reply("Bonjour."));
    driver.attach(attachment.socket);
    delivered.length = 0;
    driver.command({
      op: "respond",
      outputId: "reply-1",
      request: { instructions: "<i>", history: [], tools: [] },
    });
    await settle();
    // The model answered before the speech stream opened: its text waited for it.
    edge.open();
    await settle();
    const synthesis = edge.syntheses[0];
    synthesis?.listener.audio(halfSecond());
    synthesis?.listener.words([{ text: "Bonjour.", startMs: 0, endMs: 400 }]);
    synthesis?.listener.ended();

    expect(edge.requests).toEqual([{ instructions: "<i>", history: [], tools: [] }]);
    expect(synthesis).toMatchObject({ texts: ["Bonjour."], ended: true });
    expect(delivered.map((raw) => raw.type)).toEqual([
      "reply.started",
      "reply.text",
      "reply.tool_call",
      "reply.completed",
      "speech.audio",
      "speech.words",
      "speech.ended",
    ]);
    expect(delivered.at(-1)).toMatchObject({ playbackEndsAt: 10_500 });
    expect(attachment.heard.slice(0, 2)).toEqual(["output.started", 960]);

    driver.command({ op: "end_output", outputId: "reply-1" });
    expect(attachment.heard.filter((heard) => heard === "output.ended")).toEqual([]);
  });

  it("cancels an output wherever it got: the reply stops, the speech is cancelled, the page clears it, and the reply's usage settles unknown", async () => {
    const { driver, edge, attachment, delivered } = driven(() =>
      Stream.concat(Stream.succeed<LanguageModelEvent>({ kind: "text", text: "Un" }), Stream.never),
    );
    driver.attach(attachment.socket);
    driver.command({
      op: "respond",
      outputId: "reply-1",
      request: { instructions: "<i>", history: [], tools: [] },
    });
    edge.open();
    await settle();
    edge.syntheses[0]?.listener.audio(halfSecond());
    delivered.length = 0;
    driver.command({ op: "cancel_output", outputId: "reply-1" });
    edge.syntheses[0]?.listener.audio(halfSecond());

    expect(edge.syntheses[0]?.cancelled).toBe(true);
    expect(attachment.heard.at(-1)).toBe("output.cancelled");
    expect(delivered).toEqual([
      {
        type: "usage",
        componentRole: "language_model",
        key: "language_model:reply-1",
        usage: { status: "invalid" },
      },
      expect.objectContaining({ type: "usage", key: "text_to_speech:reply-1" }),
    ]);
  });

  it("has no decision model yet: an observation fails at once, reaching no provider, and cancelling one does nothing", () => {
    const { driver, edge, delivered } = driven();

    driver.command({
      op: "observe",
      observationId: "observation-1",
      request: {
        instructions: "<instructions>",
        history: [],
        questions: { stepComplete: { kind: "boolean", description: "<complete>" } },
      },
    });
    driver.command({ op: "cancel_observation", observationId: "observation-1" });

    expect({ delivered, requests: edge.requests }).toEqual({
      delivered: [
        {
          type: "observation.failed",
          observationId: "observation-1",
          code: "decision_model_unavailable",
        },
      ],
      requests: [],
    });
  });

  it("says the farewell straight to speech, with no model", async () => {
    const { driver, edge, attachment } = driven();
    driver.attach(attachment.socket);
    driver.command({ op: "say", outputId: "closing", text: "Au revoir." });
    edge.open();
    await settle();

    expect(edge.requests).toEqual([]);
    expect(edge.syntheses[0]).toMatchObject({ texts: ["Au revoir."], ended: true });
  });

  it("answers the release at once, closing every stream and telling the page how the media ends", async () => {
    const { driver, edge, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    driver.command({ op: "listen" });
    edge.open();
    await settle();
    delivered.length = 0;
    driver.command({
      op: "ending",
      directiveId: "ending:release_session#1",
      operation: "release_session",
      outputId: null,
    });

    expect(edge.recognitions[0]?.closed).toBe(true);
    expect(attachment.heard.at(-1)).toBe("media.ending");
    expect(delivered.map((raw) => raw.type)).toEqual(["usage", "ending.answered"]);
  });

  it("answers a settlement at once with no words when no recognition stream is open", () => {
    const { driver, attachment, delivered } = driven();
    driver.attach(attachment.socket);
    delivered.length = 0;
    driver.command({
      op: "ending",
      directiveId: "ending:settle_last_answer#1",
      operation: "settle_last_answer",
      outputId: null,
    });

    expect(delivered).toEqual([
      { type: "input.finalized", directiveId: "ending:settle_last_answer#1", text: null },
    ]);
  });
});

/**
 * The driver and its Run together, as the host joins them: a message's pass runs before `deliver`
 * returns, and so do the commands it sends, which may close the stream that reported it. Each
 * reply is the same short sentence, and the opening has played: a recognition stream hears the
 * participant.
 */
async function conversing(interruption: Interruption) {
  const sim = onCascade(providerLedDesign, withFarewell, interruption);
  const pending: CascadeRaw[] = [];
  let carriedOut = 0;
  let draining = false;

  const drain = () => {
    if (draining) return;
    draining = true;

    for (;;) {
      const command = sim.commands()[carriedOut];

      if (command !== undefined) {
        carriedOut += 1;
        driver.command(command);
        continue;
      }

      const raw = pending.shift();

      if (raw === undefined) break;
      sim.raw(raw);
    }

    draining = false;
  };

  const { driver, edge, attachment } = drivenFor(
    {
      deliver: (raw) => {
        pending.push(raw);
        drain();
      },
      queue: (raw) => pending.push(raw),
      now: sim.now,
    },
    () =>
      Stream.fromIterable<LanguageModelEvent>([
        { kind: "text", text: "Go on." },
        { kind: "usage", model: "qwen-3.8-27b", inputTokens: 20, outputTokens: 4 },
      ]),
  );

  const openStreams = async () => {
    await settle();
    edge.open();
    await settle();
  };

  /** The last reply asked for is spoken and plays to its end, and the participant is heard again. */
  const replyPlays = async () => {
    await openStreams();
    const speech = edge.syntheses.at(-1)?.listener;
    speech?.audio(halfSecond());
    speech?.ended();
    sim.advance(1_000);
    drain();
    await openStreams();
  };

  driver.attach(attachment.socket);
  sim.send({ source: "browser", kind: "browser_audio_ready" });
  drain();
  await replyPlays();

  return {
    edge,
    replyPlays,
    /** One message of the recognition stream open now. */
    hears: (...pieces: readonly RecognitionPiece[]) =>
      edge.recognitions.at(-1)?.listener.heard(pieces),
    /** The participant's turns as the Record keeps them: their words, and whether ignored. */
    turns: () =>
      sim
        .stored()
        .record.transcript.flatMap((entry) =>
          entry.role === "participant" ? [[entry.text, entry.ignored]] : [],
        ),
    /** What each reply asked the model with, of the participant's. */
    answered: () =>
      sim
        .commands()
        .flatMap((command) =>
          command.op === "respond"
            ? [
                command.request.history.flatMap((turn) =>
                  turn.role === "participant" ? [turn.text] : [],
                ),
              ]
            : [],
        ),
    cancelled: () =>
      sim
        .commands()
        .filter((command) => command.op === "cancel_output")
        .map(cascadeLabel),
  };
}

describe("Cascade's driver with its Run, when a turn's end closes the stream that heard it", () => {
  const trailing: readonly (readonly [string, readonly RecognitionPiece[]])[] = [
    ["words it may still revise", [{ kind: "provisional", text: " And" }]],
    ["final words", [{ kind: "final", text: " And" }]],
    ["final words and a second end", [{ kind: "final", text: " And then." }, { kind: "endpoint" }]],
  ];

  const settings: readonly Interruption[] = ["not_allowed", "allowed"];

  it.each(
    settings.flatMap((interruption) =>
      trailing.map(([what, pieces]) => [interruption, what, pieces] as const),
    ),
  )(
    "%s: reads nothing after the end in the same message, %s: the reply plays uncut and the next answer gets its own",
    async (interruption, _what, pieces) => {
      const { hears, replyPlays, turns, answered, cancelled } = await conversing(interruption);

      hears({ kind: "final", text: "Fine, thanks." }, { kind: "endpoint" }, ...pieces);
      await replyPlays();
      hears({ kind: "provisional", text: "I work" });
      hears({ kind: "final", text: "I work nights." }, { kind: "endpoint" });

      expect(cancelled()).toEqual([]);
      expect(answered()).toEqual([[], ["Fine, thanks."], ["Fine, thanks.", "I work nights."]]);
      expect(turns()).toEqual([
        ["Fine, thanks.", false],
        ["I work nights.", false],
      ]);
    },
  );

  it.each(settings)(
    "%s: an end that arrives alone, as Gradium's does, ends the turn, and each answer gets its reply",
    async (interruption) => {
      const { edge, hears, replyPlays, turns, answered, cancelled } =
        await conversing(interruption);

      hears({ kind: "final", text: "Fine," });
      hears({ kind: "final", text: " thanks." });
      hears({ kind: "endpoint" });
      const ended = edge.recognitions.at(interruption === "allowed" ? -2 : -1);
      expect(ended?.closed).toBe(true);
      await replyPlays();
      hears({ kind: "final", text: "I work nights." });
      hears({ kind: "endpoint" });

      expect(cancelled()).toEqual([]);
      expect(turns()).toEqual([
        ["Fine, thanks.", false],
        ["I work nights.", false],
      ]);
      expect(answered()).toEqual([[], ["Fine, thanks."], ["Fine, thanks.", "I work nights."]]);
    },
  );
});
