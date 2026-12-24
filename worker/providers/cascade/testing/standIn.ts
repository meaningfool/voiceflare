/**
 * Cascade's stand-in at its providers' edge, for the stack's harness tests: recognition, the model
 * and speech in memory, whichever provider each part's settings name, reading no key, not even the
 * placeholders its stage binds (`stack/environment.ts`), and calling no provider. Only a local
 * build selects it, through the build constant `LOCAL_CASCADE_STAND_IN`
 * (`worker/runtimeLocalConfiguration.ts`); `pnpm dev`, the Lab smoke test and the live voice suite
 * never do. Everything above it, from the driver and the media session to Lab, runs as in a real
 * Run.
 *
 * - Recognition hears one built-in turn, once per Run: the first stream sent 400 ms of the page's
 *   audio hears "An answer the stand-in heard." and the turn's end. A finalization is answered at
 *   once.
 * - Opt-in, when a reply's instructions hold `[stand-in:turns=<first>|<second>|…]`, recognition
 *   hears those turns in order instead, one per stream, each once the stream was sent 400 ms of the
 *   page's audio, and nothing more once the script is spoken: a multi-turn conversation, such as
 *   ordered steps' progression through its steps. The opening's request, sent as the Run goes live,
 *   comes before any stream can hear 400 ms.
 * - The model opens with a greeting, then answers each turn; when the instructions hold
 *   `[stand-in:finish]`, it calls `finish` with any reply whose request offers it, as a real model
 *   may, so the opening, which Runtime offers no tools, never calls it.
 * - The decision model answers each observation, after a round trip, from the participant's last
 *   turn alone: `stepComplete` is true when it holds "done", and `wantsToStop` when it holds
 *   "stop", whatever their case; any other question is false. On TypeSafe's Jev, as Jev answers,
 *   each question also has its probability of true, 0.875 when the word is there and 0.125 when it
 *   is not, and is true when that reaches the settings' threshold. Each answer reports tokens on
 *   the decision model's settings: 10 input tokens for each turn of the conversation it was sent,
 *   so that what it was sent shows, and 4 output tokens. When that last turn holds "silent", it
 *   never answers, as a provider that hangs, until the Run stops asking.
 * - Speech says each word as 200 ms of a quiet tone, sent faster than real time, as Soniox and
 *   Gradium do, with each word's timestamps, then ends.
 *
 * Its answers come after the call that asked for them, never within it, as a provider's would.
 *
 * Piece: providers/cascade (test support)
 * Implements: none
 */
import { Effect, Layer, Stream } from "effect";
import { CascadeConnector, type CascadeConnectorLayer } from "../connection.ts";
import type { DecisionModelAnswered, DecisionModelRequest } from "../decisionModel.ts";
import type { DecisionModelSettings } from "../settings.ts";
import type { LanguageModelEvent } from "../languageModel.ts";
import type {
  RecognitionLink,
  RecognitionListener,
  SpokenWord,
  SynthesisLink,
  SynthesisListener,
} from "../speech.ts";

/** The marker in the instructions that has the model call `finish` with its answer. */
const finishMarker = "[stand-in:finish]";

/** What the stand-in hears the participant say, once, unless a script says otherwise. */
const standInAnswer = "An answer the stand-in heard.";

/** The marker in a reply's instructions that scripts the turns recognition hears, in order. */
const turnsMarker = /\[stand-in:turns=([^\]]*)\]/u;

/** The model's opening, and its answer to a turn. */
const standInOpening = "Hello from the Cascade stand-in.";
const standInReply = "Thank you for your answer.";

/** How much of the page's audio a recognition stream is sent before it hears the built-in turn. */
const hearAfterMs = 400;

/** How long each word's tone lasts, and how many words each chunk of speech carries. */
const wordMs = 200;
const wordsPerChunk = 2;
const sampleRate = 24_000;

/** Runs `run` after `ms`, unless the stream it belongs to closed by then. */
function later(ms: number, closed: () => boolean, run: () => void): void {
  setTimeout(() => {
    if (!closed()) run();
  }, ms);
}

/** One word's tone: 200 ms of a quiet 440 Hz sine, PCM16 LE. */
function tone(): Uint8Array {
  const samples = (sampleRate * wordMs) / 1000;
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);

  for (let sample = 0; sample < samples; sample += 1)
    view.setInt16(
      sample * 2,
      Math.round(Math.sin((2 * Math.PI * 440 * sample) / sampleRate) * 2_000),
      true,
    );

  return bytes;
}

/**
 * One recognition stream: it hears the next turn `nextTurn` gives once it was sent 400 ms of the
 * page's audio, at most once; none when no turn is left.
 */
function recognition(
  listener: RecognitionListener,
  nextTurn: () => string | null,
): RecognitionLink {
  let closed = false;
  let sentMs = 0;
  let heard = false;

  return {
    send: (pcm) => {
      if (closed) return false;
      sentMs += (pcm.byteLength / 2 / 16_000) * 1000;

      if (sentMs >= hearAfterMs && !heard) {
        heard = true;
        const text = nextTurn();

        if (text !== null)
          later(
            0,
            () => closed,
            () => listener.heard([{ kind: "final", text }, { kind: "endpoint" }]),
          );
      }

      return true;
    },
    finalize: () => {
      if (closed) return false;
      later(
        0,
        () => closed,
        () => listener.heard([{ kind: "finalized" }]),
      );

      return true;
    },
    close: () => {
      closed = true;
    },
  };
}

function synthesis(listener: SynthesisListener): SynthesisLink {
  let closed = false;
  let text = "";

  const speak = () => {
    const words = text.split(/\s+/u).filter((word) => word !== "");

    for (let chunk = 0; chunk * wordsPerChunk < words.length; chunk += 1) {
      const said = words.slice(chunk * wordsPerChunk, (chunk + 1) * wordsPerChunk);
      const timed: SpokenWord[] = said.map((word, index) => {
        const startMs = (chunk * wordsPerChunk + index) * wordMs;

        return { text: word, startMs, endMs: startMs + wordMs };
      });

      later(
        10 * (chunk + 1),
        () => closed,
        () => {
          for (const _word of said) listener.audio(tone());
          listener.words(timed);
        },
      );
    }

    later(
      10 * (Math.ceil(words.length / wordsPerChunk) + 1),
      () => closed,
      () => {
        closed = true;
        listener.ended();
      },
    );
  };

  return {
    text: (piece) => {
      if (closed) return false;
      text += piece;

      return true;
    },
    end: () => {
      if (closed) return false;
      later(10, () => closed, speak);

      return true;
    },
    cancel: () => {
      closed = true;
    },
  };
}

/**
 * The model's events for a reply: the opening, or the answer to a turn, with `finish` whenever the
 * marker asks for it and the request offers it.
 */
function reply(
  request: Parameters<typeof CascadeConnector.Service.respond>[0]["request"],
): readonly LanguageModelEvent[] {
  const opening = request.history.every((turn) => turn.role !== "participant");
  const finishes =
    request.instructions.includes(finishMarker) &&
    request.tools.some((tool) => tool.name === "finish");

  return [
    { kind: "text", text: opening ? standInOpening : standInReply },
    ...(finishes
      ? [{ kind: "tool_call" as const, callId: "stand-in-finish-1", name: "finish" }]
      : []),
    { kind: "usage", model: "qwen-3.8-27b", inputTokens: 12, outputTokens: 6 },
  ];
}

/** The participant's last turn in an observation's conversation, in lower case. */
const lastWords = (request: DecisionModelRequest) =>
  (request.history.findLast((turn) => turn.role === "participant")?.text ?? "").toLowerCase();

/**
 * The decision model's answers to an observation: each question from the participant's last turn,
 * `stepComplete` true when it holds "done" and `wantsToStop` when it holds "stop"; on TypeSafe's
 * Jev, with its probability of true, the answer true when it reaches the threshold.
 */
function decide(
  request: DecisionModelRequest,
  settings: DecisionModelSettings,
): DecisionModelAnswered["answers"] {
  const said = (word: string) => lastWords(request).includes(word);

  return Object.fromEntries(
    Object.keys(request.questions).map((name) => {
      const value =
        (name === "stepComplete" && said("done")) || (name === "wantsToStop" && said("stop"));

      if (settings.provider !== "typesafe") return [name, { kind: "boolean" as const, value }];
      const probability = value ? 0.875 : 0.125;

      return [
        name,
        { kind: "boolean" as const, value: probability >= settings.threshold, probability },
      ];
    }),
  );
}

/** Cascade's providers in memory, made once per Durable Object: one Run's. */
export const cascadeStandIn: CascadeConnectorLayer = Layer.effect(
  CascadeConnector,
  Effect.sync(() => {
    /** The turns recognition hears, in order: the built-in one unless a reply scripted others. */
    let script: readonly string[] = [standInAnswer];
    /** How many of them were heard. */
    let heard = 0;

    const nextTurn = () => {
      const text = script[heard];

      if (text === undefined) return null;
      heard += 1;

      return text;
    };

    return CascadeConnector.of({
      openRecognition: ({ listener }) =>
        Effect.succeed({ ok: true, link: recognition(listener, nextTurn) }),
      openSynthesis: ({ listener }) => Effect.succeed({ ok: true, link: synthesis(listener) }),
      respond: ({ request }) => {
        const scripted = turnsMarker.exec(request.instructions)?.[1];

        // The opening's request scripts the turns before any is heard.
        if (scripted !== undefined && heard === 0)
          script = scripted.split("|").filter((turn) => turn.trim() !== "");

        return Stream.concat(
          // A model answers after a round trip.
          Stream.drain(Stream.fromEffect(Effect.sleep(30))),
          Stream.fromIterable(reply(request)),
        );
      },
      observe: ({ settings, request }) =>
        lastWords(request).includes("silent")
          ? Effect.never
          : // A decision model answers after a round trip.
            Effect.andThen(
              Effect.sleep(30),
              Effect.succeed({
                answers: decide(request, settings),
                usage: {
                  model: settings.model,
                  inputTokens: 10 * request.history.length,
                  outputTokens: 4,
                },
              }),
            ),
    });
  }),
);
