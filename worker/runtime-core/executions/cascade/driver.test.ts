/**
 * Cascade's driver between the page's attachment, in memory, and Cascade's providers, at their
 * edge: streams in memory that record what they were sent and answer as each provider would. The
 * clock is the test's, and the driver's fibers run on Effect's own runtime.
 */
import { Clock, Deferred, Effect, Fiber, Redacted, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import type { CascadeConnection } from "../../../providers/cascade/connection.ts";
import {
  DecisionModelFailed,
  type DecisionModelAnswered,
  type DecisionModelRequest,
} from "../../../providers/cascade/decisionModel.ts";
import type { LanguageModelEvent } from "../../../providers/cascade/languageModel.ts";
import {
  cascadeRecommendedSettings,
  openaiDecisionRecommended,
} from "../../../providers/cascade/settings.ts";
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
import type { UsageReading } from "../contract/usage.ts";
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

/** One request to the decision model: what it was asked, and whether it was aborted. */
type Observation = {
  readonly request: DecisionModelRequest;
  readonly key: string;
  readonly answer: Deferred.Deferred<DecisionModelAnswered, DecisionModelFailed>;
  aborted: boolean;
};

/** Cascade's providers in memory: each stream opens once the test lets it. */
function providers(script: () => Stream.Stream<LanguageModelEvent, never>) {
  const recognitions: Recognition[] = [];
  const syntheses: Synthesis[] = [];
  const openings: Deferred.Deferred<void>[] = [];
  const requests: unknown[] = [];
  const observations: Observation[] = [];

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
    // Each request answers once the test settles it; interrupting it aborts it.
    observe: (input) =>
      Effect.gen(function* () {
        const observation: Observation = {
          request: input.request,
          key: Redacted.value(input.apiKey),
          answer: yield* Deferred.make<DecisionModelAnswered, DecisionModelFailed>(),
          aborted: false,
        };
        observations.push(observation);

        return yield* Deferred.await(observation.answer).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              observation.aborted = true;
            }),
          ),
        );
      }),
  };

  return {
    connection,
    recognitions,
    syntheses,
    requests,
    observations,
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

/** The diagnostics the driver recorded, each as its arguments. */
type Recorded = { lost: unknown[][]; retried: unknown[][] };

/**
 * The driver at its providers' edge, for the Run `run` stands for: its inbox and its clock; with
 * OpenAI's decision model when its conversation observes; its own work on `clock` when one is
 * given, such as the wait before an observation is asked again.
 */
function drivenFor(
  run: Pick<DriverPort, "deliver" | "queue" | "now">,
  script: () => Stream.Stream<LanguageModelEvent, never>,
  observing = false,
  clock: TestClock.TestClock | null = null,
) {
  const edge = providers(script);
  const attachment = page();
  const recorded: Recorded = { lost: [], retried: [] };

  const driver = cascadeDriver(
    edge.connection,
    {
      ...run,
      // The clock never moves on by itself: only the media session's cushion leaves.
      after: () => undefined,
      fork: (task) => {
        const fiber = Effect.runFork(
          clock === null ? task : Effect.provideService(task, Clock.Clock, clock),
        );

        return () => {
          Effect.runFork(Fiber.interrupt(fiber));
        };
      },
      strategy: () => "graceful_agent_completion",
      observeRecognitionOpened: () => undefined,
      observeRecognitionClosed: () => undefined,
      observeLost: (...lost) => {
        recorded.lost.push(lost);
      },
      observeRetry: (...retried) => {
        recorded.retried.push(retried);
      },
      observeOutputAudio: () => undefined,
      observePlayed: () => undefined,
    },
    () => "session-1",
  );

  driver.configure({
    keys: {
      speechInput: Redacted.make("soniox-key"),
      languageModel: Redacted.make("cerebras-key"),
      decisionModel: observing ? Redacted.make("openai-key") : null,
      speechOutput: Redacted.make("soniox-key"),
    },
    settings: observing
      ? { ...cascadeRecommendedSettings, decisionModel: openaiDecisionRecommended }
      : cascadeRecommendedSettings,
    language: "fr",
  });

  return { driver, edge, attachment, recorded };
}

function driven(
  script: () => Stream.Stream<LanguageModelEvent, never> = () => Stream.empty,
  observing = false,
  clock: TestClock.TestClock | null = null,
) {
  const delivered: CascadeRaw[] = [];

  return {
    ...drivenFor(
      {
        deliver: (raw) => delivered.push(raw),
        queue: (raw) => delivered.push(raw),
        now: () => 10_000,
      },
      script,
      observing,
      clock,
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

  /** An observation of whether the step is complete, after one answer. */
  const observation = (observationId: string) =>
    ({
      op: "observe",
      observationId,
      request: {
        instructions: "<step instructions>",
        history: [
          { role: "agent", text: "Question?" },
          { role: "participant", text: "Answer." },
        ],
        questions: { stepComplete: { kind: "boolean", description: "<complete>" } },
      },
    }) as const;

  /** The decision model's usage for an observation, as the driver settles it. */
  const decisionUsage = (observationId: string, usage: UsageReading): CascadeRaw => ({
    type: "usage",
    componentRole: "decision_model",
    key: `decision_model:${observationId}`,
    usage,
  });

  it("has no decision model when its conversation does not observe: an observation fails at once, reaching no provider, and cancelling one does nothing", () => {
    const { driver, edge, delivered } = driven();

    driver.command(observation("observation-1"));
    driver.command({ op: "cancel_observation", observationId: "observation-1" });

    expect({ delivered, observations: edge.observations }).toEqual({
      delivered: [
        {
          type: "observation.failed",
          observationId: "observation-1",
          code: "decision_model_unavailable",
        },
      ],
      observations: [],
    });
  });

  it("asks the decision model silently, with its own key, then reports its start, its usage and its answers", async () => {
    const { driver, edge, attachment, delivered } = driven(() => Stream.empty, true);
    driver.attach(attachment.socket);
    delivered.length = 0;

    driver.command(observation("observation-1"));
    // The request starts once the command returned.
    expect(edge.observations).toEqual([]);
    await settle();
    const [asked] = edge.observations;
    expect({ request: asked?.request, key: asked?.key }).toEqual({
      request: observation("observation-1").request,
      key: "openai-key",
    });

    if (asked !== undefined)
      Effect.runSync(
        Deferred.succeed(asked.answer, {
          answers: { stepComplete: { kind: "boolean", value: true } },
          usage: { model: "gpt-5.4-mini-2026-03-17", inputTokens: 80, outputTokens: 7 },
        }),
      );
    await settle();
    await settle();

    expect(delivered).toEqual([
      { type: "observation.started", observationId: "observation-1" },
      decisionUsage("observation-1", {
        status: "valid",
        observations: [
          {
            componentRole: "decision_model",
            provider: "openai",
            model: "gpt-5.4-mini-2026-03-17",
            measure: "input_text",
            unit: "token",
            quantity: 80,
          },
          {
            componentRole: "decision_model",
            provider: "openai",
            model: "gpt-5.4-mini-2026-03-17",
            measure: "output_text",
            unit: "token",
            quantity: 7,
          },
        ],
      }),
      {
        type: "observation.completed",
        observationId: "observation-1",
        answers: { stepComplete: { kind: "boolean", value: true } },
      },
    ]);
    // Nothing reached the page or the model: the observation is silent.
    expect({ heard: attachment.heard, requests: edge.requests }).toEqual({
      heard: [],
      requests: [],
    });
  });

  it("cancelled, aborts its request and settles its usage as unknown at once; its late answer is never read", async () => {
    const { driver, edge, delivered } = driven(() => Stream.empty, true);
    driver.command(observation("observation-1"));
    await settle();
    driver.command({ op: "cancel_observation", observationId: "observation-1" });

    expect(delivered).toEqual([
      { type: "observation.started", observationId: "observation-1" },
      decisionUsage("observation-1", { status: "invalid" }),
    ]);
    await settle();
    expect(edge.observations.map(({ aborted }) => aborted)).toEqual([true]);

    // Cancelling another observation, or this one again, does nothing more.
    driver.command({ op: "cancel_observation", observationId: "observation-2" });
    driver.command({ op: "cancel_observation", observationId: "observation-1" });
    expect(delivered).toHaveLength(2);
  });

  it("fails as the decision model failed, its usage unknown, and records the loss", async () => {
    const { driver, edge, delivered, recorded } = driven(() => Stream.empty, true);
    driver.command(observation("observation-1"));
    await settle();
    const [asked] = edge.observations;

    if (asked !== undefined)
      Effect.runSync(
        Deferred.fail(
          asked.answer,
          new DecisionModelFailed({ code: "openai_observation_refused", transient: false }),
        ),
      );
    await settle();
    await settle();

    expect(delivered).toEqual([
      { type: "observation.started", observationId: "observation-1" },
      decisionUsage("observation-1", { status: "invalid" }),
      {
        type: "observation.failed",
        observationId: "observation-1",
        code: "openai_observation_refused",
      },
    ]);
    expect(recorded.lost).toEqual([
      [
        "decision_model",
        { outputId: null, observationId: "observation-1" },
        "openai_observation_refused",
        "",
      ],
    ]);
  });

  it("aborts the observation in flight on the release, which an expired observation leaves to it, and settles its usage before the release answers", async () => {
    const { driver, edge, delivered } = driven(() => Stream.empty, true);
    driver.command(observation("observation-1"));
    await settle();
    delivered.length = 0;

    driver.command({
      op: "ending",
      directiveId: "release",
      operation: "release_session",
      outputId: null,
    });

    expect(delivered).toEqual([
      decisionUsage("observation-1", { status: "invalid" }),
      { type: "ending.answered", directiveId: "release" },
    ]);
    await settle();
    expect(edge.observations.map(({ aborted }) => aborted)).toEqual([true]);
  });

  it("released while it waits to ask again after a passing failure, as once the Run's wait for it expired, asks no second time and settles its usage as unknown at once", async () => {
    /** An observation refused once with a `503`, on a clock of its own, released or not. */
    const refusedOnce = async (released: boolean) => {
      const clock = Effect.runSync(Effect.scoped(TestClock.make()));
      const { driver, edge, delivered, recorded } = driven(() => Stream.empty, true, clock);
      driver.command(observation("observation-1"));
      await settle();
      const [asked] = edge.observations;

      if (asked !== undefined)
        Effect.runSync(
          Deferred.fail(
            asked.answer,
            new DecisionModelFailed({ code: "openai_http_503", transient: true }),
          ),
        );
      await settle();
      await settle();
      delivered.length = 0;

      if (released)
        driver.command({
          op: "ending",
          directiveId: "release",
          operation: "release_session",
          outputId: null,
        });
      await Effect.runPromise(clock.adjust(150));
      await settle();

      return { delivered, asked: edge.observations.length, retried: recorded.retried };
    };

    const retried = [
      [
        "decision_model",
        { outputId: null, observationId: "observation-1" },
        "openai_http_503",
        1,
        150,
      ],
    ];

    expect({ kept: await refusedOnce(false), released: await refusedOnce(true) }).toEqual({
      // Nothing released it: the second attempt is asked 150 ms after the refusal.
      kept: { delivered: [], asked: 2, retried },
      released: {
        delivered: [
          decisionUsage("observation-1", { status: "invalid" }),
          { type: "ending.answered", directiveId: "release" },
        ],
        asked: 1,
        retried,
      },
    });
  });

  it("keeps one observation in flight: a new one stops the last, whose usage settles once", async () => {
    const { driver, edge, delivered } = driven(() => Stream.empty, true);
    driver.command(observation("observation-1"));
    await settle();
    driver.command(observation("observation-2"));
    await settle();

    expect(delivered).toEqual([
      { type: "observation.started", observationId: "observation-1" },
      decisionUsage("observation-1", { status: "invalid" }),
      { type: "observation.started", observationId: "observation-2" },
    ]);
    expect(edge.observations.map(({ aborted }) => aborted)).toEqual([true, false]);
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
